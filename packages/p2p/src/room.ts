import { Buffer } from 'node:buffer'
import { randomBytes, createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import Autobase from 'autobase'
import c from 'compact-encoding'
import Corestore from 'corestore'
import Hyperswarm from 'hyperswarm'
import Protomux from 'protomux'
import { z } from 'zod'
import {
  FixtureSchema,
  MatchEventSchema,
  MatchRoleSchema,
  canonicalBytes,
  emptyFixtureState,
  normalizeSignerIdentity,
  type Fixture,
  type MatchEvent,
  type MatchReport,
  type MatchRole
} from '@matchseal/domain'
import {
  createAdmissionRequest,
  createInvite,
  InviteError,
  parseAdmissionRequest,
  readInvite,
  verifyAdmissionRequest,
  type AdmissionRequest
} from './invite.js'
import { signEvent, type SigningIdentity } from './crypto.js'
import {
  applyRoomCommands,
  deserializeFixture,
  openMatchView,
  serializeFixture,
  type AdmittedWriter,
  type MatchView,
  type MaterializedState,
  type PeerAcknowledgment,
  type QuarantineRecord,
} from './view.js'
import { digestUnknown, isBoundedJson } from './safe.js'
import { RecoveringSerialQueue } from './queue.js'

const RoleOrder: readonly MatchRole[] = ['organizer', 'referee', 'homeCaptain', 'awayCaptain']
const MetadataFilename = '.matchseal-room.json'

interface HostMetadata {
  readonly version: 1
  readonly bootstrapKey: string
  readonly capabilitySecret: string
  readonly swarmIdentity: string
}

const HostMetadataSchema = z.object({
  version: z.literal(1),
  bootstrapKey: z.string().regex(/^[0-9a-f]{64}$/),
  capabilitySecret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  swarmIdentity: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
}).strict()

export interface CreateRoomOptions {
  readonly bootstrap?: readonly string[]
  readonly fixture: Fixture
  readonly role: 'organizer'
  readonly signingIdentity: SigningIdentity
  readonly storage: string
  readonly testHooks?: {
    readonly afterMetadata?: () => void | Promise<void>
    readonly afterInitialize?: () => void | Promise<void>
    readonly beforeReconnect?: () => void | Promise<void>
  }
}

export interface JoinRoomOptions {
  readonly invite: string
  readonly signingIdentity: SigningIdentity
  readonly storage: string
  readonly timeoutMs?: number
}

export interface InviteOptions { readonly role: Exclude<MatchRole, 'organizer'>; readonly expiresAt: number }

export interface RoomSnapshot {
  readonly fixtureId: string
  readonly peerId: string
  readonly writerId: string
  readonly admittedWriters: readonly AdmittedWriter[]
  readonly eventCount: number
  readonly quarantineCount: number
  readonly quarantineReasons: Readonly<Record<string, number>>
  readonly convergenceHash: string
  readonly events: readonly MatchEvent[]
  readonly quarantine: readonly QuarantineRecord[]
  readonly report: MatchReport | null
  readonly reportHash: string | null
  readonly peerAcknowledgments: readonly PeerAcknowledgment[]
  readonly peerAckCount: number
  readonly converged: boolean
}

type EventDraft = MatchEvent extends infer Event
  ? Event extends MatchEvent
    ? Omit<Event, 'fixtureId' | 'signature' | 'writerPublicKey' | 'writerRole'>
    : never
  : never

export interface ConvergenceExpectation {
  readonly convergenceHash?: string
  readonly eventCount?: number
  readonly quarantineCount?: number
  readonly reportHash?: string
  readonly peerAckCount?: number
  readonly timeoutMs?: number
}

export class MatchRoomTimeoutError extends Error {
  readonly code = 'CONVERGENCE_TIMEOUT'
  constructor() { super('CONVERGENCE_TIMEOUT'); this.name = 'MatchRoomTimeoutError' }
}

export class MatchRoom {
  readonly #store: Corestore
  readonly #base: Autobase<unknown, MatchView>
  readonly role: MatchRole
  readonly signingPublicKey: string
  readonly #signingIdentity: SigningIdentity
  readonly #fixtureId: string
  readonly #capabilitySecret: Buffer | null
  readonly #bootstrap: readonly string[]
  readonly #joinPeers: readonly string[]
  readonly #swarmIdentity: Buffer
  #swarm: Hyperswarm | null = null
  #closed = false
  #networkError: Error | null = null
  #pendingAdmission: AdmissionRequest | null
  readonly #admissionQueue = new RecoveringSerialQueue()
  #closePromise: Promise<void> | null = null

  private constructor(options: {
    store: Corestore
    base: Autobase<unknown, MatchView>
    role: MatchRole
    signingIdentity: SigningIdentity
    capabilitySecret: Buffer | null
    bootstrap: readonly string[]
    joinPeers: readonly string[]
    pendingAdmission: AdmissionRequest | null
    fixtureId: string
    swarmIdentity: Buffer
  }) {
    this.#store = options.store
    this.#base = options.base
    this.role = options.role
    this.signingPublicKey = options.signingIdentity.publicKey
    this.#signingIdentity = options.signingIdentity
    this.#capabilitySecret = options.capabilitySecret
    this.#bootstrap = options.bootstrap
    this.#joinPeers = options.joinPeers
    this.#pendingAdmission = options.pendingAdmission
    this.#fixtureId = options.fixtureId
    this.#swarmIdentity = options.swarmIdentity
  }

  static async create(options: CreateRoomOptions): Promise<MatchRoom> {
    FixtureSchema.parse(options.fixture)
    if (options.role !== 'organizer' || normalizeSignerIdentity(options.signingIdentity.publicKey) !==
      normalizeSignerIdentity(options.fixture.organizerPublicKey)) {
      throw new Error('HOST_IDENTITY_MISMATCH')
    }
    emptyFixtureState(options.fixture)
    await mkdir(options.storage, { recursive: true })
    const store = new Corestore(options.storage)
    const base = new Autobase<unknown, MatchView>(store, null, {
      valueEncoding: c.json,
      ackInterval: 500,
      open: openMatchView,
      apply: applyRoomCommands
    })
    let room: MatchRoom | null = null
    try {
      await base.ready()
      await refreshBaseView(base)
      const metadataPath = join(options.storage, MetadataFilename)
      let metadata: HostMetadata
      let encodedMetadata: string | null = null
      try {
        encodedMetadata = await readFile(metadataPath, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('ROOM_METADATA_READ_FAILED')
      }
      if (encodedMetadata === null) {
        metadata = {
          version: 1,
          bootstrapKey: base.key.toString('hex'),
          capabilitySecret: randomBytes(32).toString('base64url'),
          swarmIdentity: randomBytes(32).toString('base64url')
        }
        await writeFile(metadataPath, JSON.stringify(metadata), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      } else {
        let decoded: unknown
        try { decoded = JSON.parse(encodedMetadata) } catch { throw new Error('ROOM_METADATA_INVALID') }
        if (!isBoundedJson(decoded)) throw new Error('ROOM_METADATA_INVALID')
        const parsed = HostMetadataSchema.safeParse(decoded)
        if (!parsed.success) throw new Error('ROOM_METADATA_INVALID')
        metadata = parsed.data
      }
      if (metadata.bootstrapKey !== base.key.toString('hex')) throw new Error('STORAGE_ROOM_MISMATCH')
      await options.testHooks?.afterMetadata?.()
      room = new MatchRoom({
        store,
        base,
        role: options.role,
        signingIdentity: options.signingIdentity,
        capabilitySecret: Buffer.from(metadata.capabilitySecret, 'base64url'),
        bootstrap: options.bootstrap ?? [],
        joinPeers: [],
        pendingAdmission: null,
        fixtureId: options.fixture.fixtureId,
        swarmIdentity: Buffer.from(metadata.swarmIdentity, 'base64url')
      })
      if ((await base.view.get('meta/init')) === null) {
        await base.append({
          kind: 'init',
          fixture: serializeFixture(options.fixture),
          hostWriterKey: base.local.key.toString('hex')
        })
        await waitFor(async () => {
          await refreshBaseView(base)
          return (await base.view.get('meta/init')) !== null
        }, 5_000)
      }
      await options.testHooks?.afterInitialize?.()
      await options.testHooks?.beforeReconnect?.()
      await room.reconnect()
      return room
    } catch (error) {
      if (room !== null) await Promise.allSettled([room.close()])
      else await closeAllocated(base, store)
      throw error
    }
  }

  static async join(options: JoinRoomOptions): Promise<MatchRoom> {
    const opened = readInvite(options.invite)
    if (Date.now() > opened.expiresAt) throw new InviteError('INVITE_EXPIRED')
    if (normalizeSignerIdentity(options.signingIdentity.publicKey) !==
      normalizeSignerIdentity(roleKey(opened.fixture, opened.role))) {
      throw new Error('JOIN_IDENTITY_MISMATCH')
    }
    await mkdir(options.storage, { recursive: true })
    const store = new Corestore(options.storage)
    const base = new Autobase<unknown, MatchView>(store, Buffer.from(opened.bootstrapKey, 'hex'), {
      valueEncoding: c.json,
      ackInterval: 500,
      open: openMatchView,
      apply: applyRoomCommands
    })
    let room: MatchRoom | null = null
    try {
      await base.ready()
      const pendingAdmission = base.writable
        ? null
        : createAdmissionRequest(options.invite, base.local.key.toString('hex'), options.signingIdentity)
      room = new MatchRoom({
        store,
        base,
        role: opened.role,
        signingIdentity: options.signingIdentity,
        capabilitySecret: null,
        bootstrap: opened.bootstrapNodes,
        joinPeers: opened.hostPeerKey === null ? [] : [opened.hostPeerKey],
        pendingAdmission,
        fixtureId: opened.fixture.fixtureId,
        swarmIdentity: randomBytes(32)
      })
      await room.reconnect()
      if (!base.writable) {
        await waitFor(async () => {
          await refreshBaseView(base)
          return base.writable
        }, options.timeoutMs ?? 15_000)
        room.#pendingAdmission = null
      }
      return room
    } catch (error) {
      if (room !== null) await Promise.allSettled([room.close()])
      else await closeAllocated(base, store)
      throw error
    }
  }

  async invite(options: InviteOptions): Promise<string> {
    this.#assertOpen()
    await refreshBaseView(this.#base)
    if (this.#capabilitySecret === null) throw new Error('INVITE_HOST_ONLY')
    const role = MatchRoleSchema.parse(options.role)
    if (role === 'organizer') throw new Error('INVITE_ROLE_FORBIDDEN')
    if (await this.#base.view.get(`admission/${role}`) !== null) throw new Error('ROLE_ALREADY_ADMITTED')
    const init = await this.#base.view.get('meta/init')
    if (init === null) throw new Error('ROOM_NOT_INITIALIZED')
    const fixture = deserializeFixture((init.value as { fixture: ReturnType<typeof serializeFixture> }).fixture)
    return createInvite({
      bootstrapKey: this.#base.key.toString('hex'),
      bootstrapNodes: this.#bootstrap,
      hostPeerKey: this.#swarm?.keyPair.publicKey.toString('hex') ?? null,
      capabilitySecret: this.#capabilitySecret,
      expiresAt: options.expiresAt,
      fixture,
      nonce: randomBytes(16).toString('hex'),
      role
    })
  }

  async snapshot(): Promise<RoomSnapshot> {
    this.#assertOpen()
    await refreshBaseView(this.#base)
    let snapshot = await this.#readSnapshot()
    const localWriter = snapshot.admittedWriters.find(({ writerKey }) => writerKey === snapshot.writerId)
    const localAck = snapshot.peerAcknowledgments.find(({ writerKey }) => writerKey === snapshot.writerId)
    if (localWriter !== undefined && localAck === undefined) {
      await this.#base.append({ kind: 'ack', convergenceHash: snapshot.convergenceHash })
      await refreshBaseView(this.#base)
      snapshot = await this.#readSnapshot()
    }
    return snapshot
  }

  async #readSnapshot(): Promise<RoomSnapshot> {
    const init = await this.#base.view.get('meta/init')
    if (init === null) throw new Error('ROOM_NOT_INITIALIZED')
    const fixture = deserializeFixture((init.value as { fixture: ReturnType<typeof serializeFixture> }).fixture)
    const admittedWriters: AdmittedWriter[] = []
    for (const role of RoleOrder) {
      const entry = await this.#base.view.get(`admission/${role}`)
      if (entry !== null) admittedWriters.push(entry.value as AdmittedWriter)
    }
    const materializedEntry = await this.#base.view.get('meta/materialized')
    const materialized: MaterializedState = materializedEntry === null
      ? { events: [], quarantine: [], quarantineReasons: {}, report: null, reportHash: null }
      : materializedEntry.value as MaterializedState
    const convergenceHash = createHash('sha256').update(canonicalBytes({
      admittedWriters,
      events: materialized.events,
      fixtureId: fixture.fixtureId,
      quarantine: materialized.quarantine,
      reportHash: materialized.reportHash
    })).digest('hex')
    const admittedKeys = new Set(admittedWriters.map(({ writerKey }) => writerKey))
    const peerAcknowledgments: PeerAcknowledgment[] = []
    for await (const entry of this.#base.view.createReadStream({
      gte: `ack/${convergenceHash}/`,
      lt: `ack/${convergenceHash}0`
    })) {
      const parsed = entry.value as PeerAcknowledgment
      if (parsed.convergenceHash === convergenceHash && admittedKeys.has(parsed.writerKey)) peerAcknowledgments.push(parsed)
    }
    peerAcknowledgments.sort((left, right) => Buffer.compare(Buffer.from(left.writerKey, 'hex'), Buffer.from(right.writerKey, 'hex')))
    const peerAckCount = new Set(peerAcknowledgments.map(({ writerKey }) => writerKey)).size
    return {
      fixtureId: fixture.fixtureId,
      peerId: this.#swarm?.keyPair.publicKey.toString('hex') ?? 'disconnected',
      writerId: this.#base.local.key.toString('hex'),
      admittedWriters,
      eventCount: materialized.events.length,
      quarantineCount: materialized.quarantine.length,
      quarantineReasons: materialized.quarantineReasons,
      convergenceHash,
      events: materialized.events,
      quarantine: materialized.quarantine,
      report: materialized.report,
      reportHash: materialized.reportHash,
      peerAcknowledgments,
      peerAckCount,
      converged: admittedWriters.length > 0 && peerAckCount >= admittedWriters.length
    }
  }

  sign(draft: EventDraft): MatchEvent {
    this.#assertOpen()
    return signEvent({
      ...draft,
      fixtureId: this.#fixtureId,
      writerPublicKey: this.signingPublicKey,
      writerRole: this.role
    } as Omit<MatchEvent, 'signature'>, this.#signingIdentity)
  }

  eventHash(event: MatchEvent): string {
    return `0x${createHash('sha256').update(canonicalBytes(event)).digest('hex')}`
  }

  async append(event: unknown): Promise<void> {
    this.#assertOpen()
    let parsed: ReturnType<typeof MatchEventSchema.safeParse> | null = null
    if (isBoundedJson(event)) {
      try { parsed = MatchEventSchema.safeParse(event) } catch { parsed = null }
    }
    if (parsed?.success === true) {
      await this.#base.append({ kind: 'event', event: parsed.data })
    } else {
      await this.#base.append({
        kind: 'quarantine',
        inputHash: digestUnknown(event),
        reason: 'SCHEMA_INVALID'
      })
    }
    await refreshBaseView(this.#base)
  }

  async waitForConvergence(expectation: ConvergenceExpectation): Promise<RoomSnapshot> {
    let result: RoomSnapshot | null = null
    await waitFor(async () => {
      const snapshot = await this.snapshot()
      result = snapshot
      const expectedAcks = expectation.peerAckCount ?? snapshot.admittedWriters.length
      return matchesExpectation(snapshot, expectation) && snapshot.peerAckCount >= expectedAcks
    }, expectation.timeoutMs ?? 10_000)
    if (result === null) throw new MatchRoomTimeoutError()
    return result
  }

  async waitForLocalStability(expectation: Omit<ConvergenceExpectation, 'peerAckCount'>): Promise<RoomSnapshot> {
    let stableHash: string | null = null
    let stableSamples = 0
    let result: RoomSnapshot | null = null
    await waitFor(async () => {
      const snapshot = await this.snapshot()
      result = snapshot
      const matches = matchesExpectation(snapshot, expectation)
      if (!matches) {
        stableHash = null
        stableSamples = 0
        return false
      }
      if (stableHash === snapshot.convergenceHash) stableSamples += 1
      else { stableHash = snapshot.convergenceHash; stableSamples = 1 }
      return stableSamples >= 3
    }, expectation.timeoutMs ?? 10_000)
    if (result === null) throw new MatchRoomTimeoutError()
    return { ...(result as RoomSnapshot), converged: false }
  }

  async disconnect(): Promise<void> {
    const swarm = this.#swarm
    this.#swarm = null
    if (swarm !== null) await swarm.destroy()
    this.#networkError = null
  }

  async reconnect(): Promise<void> {
    this.#assertOpen()
    if (this.#swarm !== null) return
    const swarm = new Hyperswarm({
      ...(this.#bootstrap.length === 0 ? {} : { bootstrap: this.#bootstrap }),
      seed: this.#swarmIdentity
    })
    this.#networkError = null
    swarm.on('error', (error) => { this.#networkError = error })
    swarm.on('connection', (connection) => {
      connection.on('error', () => {})
      let admissionMessage: { send(request: unknown): boolean } | undefined
      const channel = Protomux.from(connection).createChannel({
        protocol: 'matchseal/admission/1',
        id: this.#base.discoveryKey,
        onopen: () => {
          if (this.#pendingAdmission !== null) admissionMessage?.send(this.#pendingAdmission)
        }
      })
      admissionMessage = channel?.addMessage<unknown>({
        encoding: c.json,
        onmessage: (request) => {
          void this.#admissionQueue.enqueue(async () => { await this.#admitRequest(request) }).catch(() => undefined)
        }
      })
      channel?.open()
      this.#store.replicate(connection)
    })
    this.#swarm = swarm
    const discovery = swarm.join(this.#base.discoveryKey, { server: true, client: true })
    for (const peerKey of this.#joinPeers) swarm.joinPeer(Buffer.from(peerKey, 'hex'))
    await discovery.flushed()
  }

  async close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise
    this.#closed = true
    this.#closePromise = (async () => {
      const swarm = this.#swarm
      this.#swarm = null
      if (swarm !== null) await Promise.allSettled([swarm.destroy()])
      await Promise.allSettled([this.#base.close()])
      await Promise.allSettled([this.#store.close()])
      this.#networkError = null
    })()
    return this.#closePromise
  }

  async #admitRequest(value: unknown): Promise<void> {
    if (this.#capabilitySecret === null || this.#closed) return
    const request = parseAdmissionRequest(value)
    if (request === null) return
    try {
      await refreshBaseView(this.#base)
      const initEntry = await this.#base.view.get('meta/init')
      if (initEntry === null || await this.#base.view.get(`nonce/${request.nonce}`) !== null ||
        await this.#base.view.get(`admission/${request.role}`) !== null) return
      const fixture = deserializeFixture((initEntry.value as { fixture: ReturnType<typeof serializeFixture> }).fixture)
      verifyAdmissionRequest(request, {
        capabilitySecret: this.#capabilitySecret,
        expectedFixtureId: fixture.fixtureId,
        expectedRole: request.role,
        now: Date.now()
      })
      if (normalizeSignerIdentity(request.signingPublicKey) !==
        normalizeSignerIdentity(roleKey(fixture, request.role))) return
      await this.#base.append({
        kind: 'admission',
        nonce: request.nonce,
        role: request.role,
        signingPublicKey: request.signingPublicKey,
        writerKey: request.writerKey
      })
    } catch {
      return
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('ROOM_CLOSED')
    if (this.#networkError !== null) throw new Error('P2P_NETWORK_ERROR', { cause: this.#networkError })
  }

}

function roleKey(fixture: Fixture, role: MatchRole): string {
  switch (role) {
    case 'organizer': return fixture.organizerPublicKey
    case 'referee': return fixture.refereePublicKey
    case 'homeCaptain': return fixture.homeCaptainPublicKey
    case 'awayCaptain': return fixture.awayCaptainPublicKey
  }
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() <= deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new MatchRoomTimeoutError()
}

function matchesExpectation(snapshot: RoomSnapshot, expectation: Omit<ConvergenceExpectation, 'peerAckCount'>): boolean {
  return (expectation.convergenceHash === undefined || snapshot.convergenceHash === expectation.convergenceHash) &&
    (expectation.eventCount === undefined || snapshot.eventCount === expectation.eventCount) &&
    (expectation.quarantineCount === undefined || snapshot.quarantineCount === expectation.quarantineCount) &&
    (expectation.reportHash === undefined || snapshot.reportHash === expectation.reportHash)
}

async function closeAllocated(base: Autobase<unknown, MatchView>, store: Corestore): Promise<void> {
  await Promise.allSettled([base.close()])
  await Promise.allSettled([store.close()])
}

async function refreshBaseView(base: Autobase<unknown, MatchView>): Promise<void> {
  await base.update()
  await base.view.core.update()
}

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
import {
  signCanonicalValue,
  signEvent,
  verifyCanonicalValue,
  type SigningIdentity
} from './crypto.js'
import {
  applyRoomCommands,
  deserializeFixture,
  emptyMaterializedState,
  openMatchView,
  readMaterializedState,
  serializeFixture,
  type AdmittedWriter,
  type MatchView,
  type MaterializedState,
  type PeerAcknowledgment,
  type QuarantineRecord,
  type WriterChainHead
} from './view.js'
import { digestUnknown, isBoundedJson } from './safe.js'
import { RecoveringSerialQueue } from './queue.js'

const RoleOrder: readonly MatchRole[] = ['organizer', 'referee', 'homeCaptain', 'awayCaptain']
const MetadataFilename = '.matchseal-room.json'
const JoinMetadataFilename = '.matchseal-join.json'
const DefaultLocalAppendTimeoutMs = 5_000
const MaxLocalAppendTimeoutMs = 60_000
const FinalLocalAppendObservationTimeoutMs = 1_000

class LocalAppendObservationTimeout extends Error {}

async function withinLocalAppendBudget<T>(operation: Promise<T>, budgetMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new LocalAppendObservationTimeout()), budgetMs)
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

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

interface JoinMetadata {
  readonly version: 1
  readonly bootstrapKey: string
  readonly fixtureHash: string
  readonly inviteHash: string
  readonly role: MatchRole
  readonly signingPublicKey: string
  readonly writerKey: string
}

const JoinMetadataSchema = z.object({
  version: z.literal(1),
  bootstrapKey: z.string().regex(/^[0-9a-f]{64}$/),
  fixtureHash: z.string().regex(/^[0-9a-f]{64}$/),
  inviteHash: z.string().regex(/^[0-9a-f]{64}$/),
  role: MatchRoleSchema,
  signingPublicKey: z.string().regex(/^0x[0-9a-fA-F]{88}$/),
  writerKey: z.string().regex(/^[0-9a-f]{64}$/)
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
    readonly beforeReconnect?: (context: { readonly base: Autobase<unknown, MatchView> }) => void | Promise<void>
    readonly localAppendNow?: () => number
    readonly localAppendSleep?: (durationMs: number) => void | Promise<void>
    readonly observeLocalAppendSnapshot?: (
      snapshot: RoomSnapshot,
      context: { readonly event: MatchEvent; readonly sample: number }
    ) => RoomSnapshot | Promise<RoomSnapshot>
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
  readonly writerChainHeads: readonly WriterChainHead[]
  readonly maxLamportTime: number
  readonly peerAcknowledgments: readonly PeerAcknowledgment[]
  readonly peerAckCount: number
  readonly converged: boolean
}

type EventDraft = MatchEvent extends infer Event
  ? Event extends MatchEvent
    ? Omit<Event, 'fixtureId' | 'signature' | 'writerPublicKey' | 'writerRole'>
    : never
  : never

export type LocalEventDraft = MatchEvent extends infer Event
  ? Event extends MatchEvent
    ? Omit<Event, 'fixtureId' | 'signature' | 'writerPublicKey' | 'writerRole' | 'lamportTime' | 'previousEventHash'>
    : never
  : never

export interface AppendLocalEventOptions {
  readonly timeoutMs?: number
}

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

export class MatchRoomConvergenceError extends Error {
  readonly code = 'PEER_ACK_THRESHOLD_TOO_LOW'
  constructor() { super('PEER_ACK_THRESHOLD_TOO_LOW'); this.name = 'MatchRoomConvergenceError' }
}

export type MatchRoomLocalAppendErrorCode =
  | 'LOCAL_APPEND_CONFLICT'
  | 'LOCAL_APPEND_INVALID_TIMEOUT'
  | 'LOCAL_APPEND_LAMPORT_EXHAUSTED'
  | 'LOCAL_APPEND_MISSING'
  | 'LOCAL_APPEND_QUARANTINED'
  | 'LOCAL_APPEND_TIMEOUT'

export class MatchRoomLocalAppendError extends Error {
  readonly code: MatchRoomLocalAppendErrorCode
  readonly eventId: string
  readonly reason?: string

  constructor(
    code: MatchRoomLocalAppendErrorCode,
    options: { readonly eventId: string; readonly reason?: string }
  ) {
    super(code)
    this.name = 'MatchRoomLocalAppendError'
    this.code = code
    this.eventId = options.eventId
    if (options.reason !== undefined) this.reason = options.reason
  }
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
  readonly #testHooks: CreateRoomOptions['testHooks']
  #swarm: Hyperswarm | null = null
  #closed = false
  #networkError: Error | null = null
  #pendingAdmission: AdmissionRequest | null
  readonly #admissionQueue = new RecoveringSerialQueue()
  readonly #localAppendQueue = new RecoveringSerialQueue()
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
    testHooks?: CreateRoomOptions['testHooks']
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
    this.#testHooks = options.testHooks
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
        swarmIdentity: Buffer.from(metadata.swarmIdentity, 'base64url'),
        testHooks: options.testHooks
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
      await options.testHooks?.beforeReconnect?.({ base })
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
    emptyFixtureState(opened.fixture)
    if (normalizeSignerIdentity(options.signingIdentity.publicKey) !==
      normalizeSignerIdentity(roleKey(opened.fixture, opened.role))) {
      throw new Error('JOIN_IDENTITY_MISMATCH')
    }
    assertSigningIdentity(options.signingIdentity)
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
      await refreshBaseView(base)
      const metadataPath = join(options.storage, JoinMetadataFilename)
      const metadata = await readJoinMetadata(metadataPath)
      const expired = Date.now() > opened.expiresAt
      if (expired && metadata === null) throw new InviteError('INVITE_EXPIRED')
      if (metadata !== null) {
        await verifyReopenState(base, opened, options.invite, options.signingIdentity, metadata)
      }
      const pendingAdmission = base.writable || metadata !== null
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
      const admitted = await admissionMetadata(base, opened, options.invite, options.signingIdentity)
      if (metadata === null) {
        await writeFile(metadataPath, JSON.stringify(admitted), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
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
    return this.#snapshot()
  }

  async #snapshot(options: { readonly refresh?: boolean; readonly acknowledgeLocalWriter?: boolean } = {}): Promise<RoomSnapshot> {
    this.#assertOpen()
    if (options.refresh !== false) await refreshBaseView(this.#base)
    let snapshot = await this.#readSnapshot()
    if (options.acknowledgeLocalWriter === false) return snapshot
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
    const materialized: MaterializedState = (await readMaterializedState(this.#base.view)) ?? emptyMaterializedState()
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
    const distinctWriterCount = admittedKeys.size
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
      writerChainHeads: materialized.writerChainHeads,
      maxLamportTime: materialized.maxLamportTime,
      peerAcknowledgments,
      peerAckCount,
      converged: distinctWriterCount >= 2 && peerAckCount >= 2 && peerAckCount >= distinctWriterCount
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

  async appendLocalEvent(draft: LocalEventDraft, options: AppendLocalEventOptions = {}): Promise<MatchEvent> {
    this.#assertOpen()
    const timeoutMs = options.timeoutMs ?? DefaultLocalAppendTimeoutMs
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MaxLocalAppendTimeoutMs) {
      throw new MatchRoomLocalAppendError('LOCAL_APPEND_INVALID_TIMEOUT', {
        eventId: draft.eventId,
        reason: 'INVALID_TIMEOUT'
      })
    }
    return this.#localAppendQueue.enqueue(async () => {
      const context = await this.#deriveLocalAppendContext()
      if (context.maxLamportTime === Number.MAX_SAFE_INTEGER) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_LAMPORT_EXHAUSTED', { eventId: draft.eventId })
      }
      const event = this.sign({
        ...draft,
        lamportTime: context.maxLamportTime + 1,
        previousEventHash: context.previousEventHash
      } as EventDraft)
      await this.append(event)
      return this.#waitForAcceptedLocalEvent(event, timeoutMs)
    })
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
    if (expectation.peerAckCount !== undefined && expectation.peerAckCount < 2) {
      throw new MatchRoomConvergenceError()
    }
    let result: RoomSnapshot | null = null
    await waitFor(async () => {
      const snapshot = await this.snapshot()
      result = snapshot
      const distinctWriterCount = new Set(snapshot.admittedWriters.map(({ writerKey }) => writerKey)).size
      const expectedAcks = expectation.peerAckCount ?? Math.max(2, distinctWriterCount)
      return snapshot.converged && matchesExpectation(snapshot, expectation) && snapshot.peerAckCount >= expectedAcks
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

  async #deriveLocalAppendContext(): Promise<{ previousEventHash: string | null; maxLamportTime: number }> {
    const snapshot = await this.#snapshot({ acknowledgeLocalWriter: false })
    const writerChain = snapshot.writerChainHeads.find(({ writerKey }) => writerKey === snapshot.writerId)
    return {
      previousEventHash: writerChain?.headEventHash ?? null,
      maxLamportTime: snapshot.maxLamportTime
    }
  }

  async #waitForAcceptedLocalEvent(event: MatchEvent, timeoutMs: number): Promise<MatchEvent> {
    const now = this.#testHooks?.localAppendNow ?? Date.now
    const sleep = this.#testHooks?.localAppendSleep ?? ((durationMs: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, durationMs)))
    const deadline = now() + timeoutMs
    const eventHash = this.eventHash(event)
    const inputHash = digestUnknown(event)
    let stableHash: string | null = null
    let stableSamples = 0
    let sample = 0

    const observe = async (budgetMs: number): Promise<MatchEvent | null> => {
      const currentSample = ++sample
      const snapshot = await withinLocalAppendBudget((async () => {
        const observed = await this.#snapshot({ acknowledgeLocalWriter: false })
        return this.#testHooks?.observeLocalAppendSnapshot === undefined
          ? observed
          : this.#testHooks.observeLocalAppendSnapshot(observed, { event, sample: currentSample })
      })(), budgetMs)
      const accepted = snapshot.events.find((candidate) => this.eventHash(candidate) === eventHash)
      if (accepted !== undefined) return accepted
      const quarantineRecord = snapshot.quarantine.find((record) => record.inputHash === inputHash)
      if (quarantineRecord !== undefined) {
        if (quarantineRecord.reason === 'DUPLICATE_EVENT_ID_CONFLICT') {
          throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
            eventId: event.eventId,
            reason: quarantineRecord.reason
          })
        }
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_QUARANTINED', {
          eventId: event.eventId,
          reason: quarantineRecord.reason
        })
      }
      const conflictingAccepted = snapshot.events.find((candidate) =>
        candidate.eventId === event.eventId && this.eventHash(candidate) !== eventHash
      )
      if (conflictingAccepted !== undefined || snapshot.quarantine.some((record) =>
        record.eventId === event.eventId && record.reason === 'DUPLICATE_EVENT_ID_CONFLICT'
      )) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
          eventId: event.eventId,
          reason: 'DUPLICATE_EVENT_ID_CONFLICT'
        })
      }
      if (stableHash === snapshot.convergenceHash) stableSamples += 1
      else {
        stableHash = snapshot.convergenceHash
        stableSamples = 1
      }
      return null
    }

    while (now() < deadline) {
      const remaining = deadline - now()
      if (remaining <= 0) break
      try {
        const accepted = await observe(Math.max(1, remaining))
        if (accepted !== null) return accepted
      } catch (error) {
        if (!(error instanceof LocalAppendObservationTimeout)) throw error
        break
      }
      const sleepRemaining = deadline - now()
      if (sleepRemaining <= 0) break
      await sleep(Math.min(50, sleepRemaining))
    }

    const beforeFinal = deadline - now()
    if (beforeFinal > 0) await sleep(beforeFinal)
    try {
      const accepted = await observe(FinalLocalAppendObservationTimeoutMs)
      if (accepted !== null) return accepted
    } catch (error) {
      if (!(error instanceof LocalAppendObservationTimeout)) throw error
      throw new MatchRoomLocalAppendError('LOCAL_APPEND_TIMEOUT', { eventId: event.eventId })
    }
    if (stableSamples >= 3) throw new MatchRoomLocalAppendError('LOCAL_APPEND_MISSING', { eventId: event.eventId })
    throw new MatchRoomLocalAppendError('LOCAL_APPEND_TIMEOUT', { eventId: event.eventId })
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

async function readJoinMetadata(path: string): Promise<JoinMetadata | null> {
  let encoded: string
  try {
    encoded = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new InviteError('JOIN_METADATA_READ_FAILED')
  }
  try {
    const decoded: unknown = JSON.parse(encoded)
    if (!isBoundedJson(decoded)) throw new Error('invalid')
    const parsed = JoinMetadataSchema.safeParse(decoded)
    if (!parsed.success) throw new Error('invalid')
    return parsed.data
  } catch {
    throw new InviteError('JOIN_METADATA_INVALID')
  }
}

function hashCanonical(value: unknown): string {
  return createHash('sha256').update(canonicalBytes(value)).digest('hex')
}

function hashInvite(invite: string): string {
  return createHash('sha256').update(invite, 'utf8').digest('hex')
}

function fixtureHash(fixture: Fixture): string {
  return hashCanonical(serializeFixture(fixture))
}

function assertSigningIdentity(identity: SigningIdentity): void {
  const claim = { purpose: 'matchseal/join-identity/1', signingPublicKey: identity.publicKey }
  try {
    const signature = signCanonicalValue(claim, identity)
    if (verifyCanonicalValue(claim, signature, identity.publicKey)) return
  } catch {
    // Normalize key parsing and mismatch failures to the public join error.
  }
  throw new Error('JOIN_IDENTITY_MISMATCH')
}

async function admissionMetadata(
  base: Autobase<unknown, MatchView>,
  opened: ReturnType<typeof readInvite>,
  invite: string,
  identity: SigningIdentity
): Promise<JoinMetadata> {
  await refreshBaseView(base)
  if (!base.writable) throw new InviteError('JOIN_ADMISSION_MISSING')
  if (base.key.toString('hex') !== opened.bootstrapKey) throw new InviteError('JOIN_ROOM_MISMATCH')
  const initEntry = await base.view.get('meta/init')
  if (initEntry === null) throw new InviteError('JOIN_ADMISSION_MISSING')
  const init = initEntry.value as { fixture: ReturnType<typeof serializeFixture> }
  const replicatedFixture = deserializeFixture(init.fixture)
  emptyFixtureState(replicatedFixture)
  if (fixtureHash(replicatedFixture) !== fixtureHash(opened.fixture)) throw new InviteError('JOIN_FIXTURE_MISMATCH')
  const admissionEntry = await base.view.get(`admission/${opened.role}`)
  if (admissionEntry === null) throw new InviteError('JOIN_ADMISSION_MISSING')
  const admission = admissionEntry.value as AdmittedWriter
  const writerKey = base.local.key.toString('hex')
  if (admission.role !== opened.role || admission.writerKey !== writerKey) throw new InviteError('JOIN_WRITER_MISMATCH')
  if (normalizeSignerIdentity(admission.signingPublicKey) !== normalizeSignerIdentity(identity.publicKey)) {
    throw new InviteError('JOIN_IDENTITY_MISMATCH')
  }
  return {
    version: 1,
    bootstrapKey: opened.bootstrapKey,
    fixtureHash: fixtureHash(replicatedFixture),
    inviteHash: hashInvite(invite),
    role: opened.role,
    signingPublicKey: identity.publicKey,
    writerKey
  }
}

async function verifyReopenState(
  base: Autobase<unknown, MatchView>,
  opened: ReturnType<typeof readInvite>,
  invite: string,
  identity: SigningIdentity,
  metadata: JoinMetadata
): Promise<void> {
  const actual = await admissionMetadata(base, opened, invite, identity)
  if (metadata.bootstrapKey !== actual.bootstrapKey ||
    metadata.fixtureHash !== actual.fixtureHash ||
    metadata.inviteHash !== actual.inviteHash ||
    metadata.role !== actual.role ||
    metadata.writerKey !== actual.writerKey ||
    normalizeSignerIdentity(metadata.signingPublicKey) !== normalizeSignerIdentity(actual.signingPublicKey)) {
    throw new InviteError('JOIN_METADATA_MISMATCH')
  }
}

async function closeAllocated(base: Autobase<unknown, MatchView>, store: Corestore): Promise<void> {
  await Promise.allSettled([base.close()])
  await Promise.allSettled([store.close()])
}

async function refreshBaseView(base: Autobase<unknown, MatchView>): Promise<void> {
  await base.update()
  await base.view.core.update()
}

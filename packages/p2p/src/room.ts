import { Buffer } from 'node:buffer'
import { randomBytes, createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import Autobase from 'autobase'
import c from 'compact-encoding'
import Corestore from 'corestore'
import Hyperswarm from 'hyperswarm'
import Protomux from 'protomux'
import {
  FixtureSchema,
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
  type QuarantineRecord,
  type RoomCommand
} from './view.js'

const RoleOrder: readonly MatchRole[] = ['organizer', 'referee', 'homeCaptain', 'awayCaptain']
const MetadataFilename = '.matchseal-room.json'

interface HostMetadata {
  readonly version: 1
  readonly bootstrapKey: string
  readonly capabilitySecret: string
  readonly swarmSeed: string
}

export interface CreateRoomOptions {
  readonly bootstrap?: readonly string[]
  readonly fixture: Fixture
  readonly role: 'organizer'
  readonly signingIdentity: SigningIdentity
  readonly storage: string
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
  readonly timeoutMs?: number
}

export class MatchRoomTimeoutError extends Error {
  readonly code = 'CONVERGENCE_TIMEOUT'
  constructor() { super('CONVERGENCE_TIMEOUT'); this.name = 'MatchRoomTimeoutError' }
}

export class MatchRoom {
  readonly #store: Corestore
  readonly #base: Autobase<RoomCommand, MatchView>
  readonly role: MatchRole
  readonly signingPublicKey: string
  readonly #signingIdentity: SigningIdentity
  readonly #fixtureId: string
  readonly #capabilitySecret: Buffer | null
  readonly #bootstrap: readonly string[]
  readonly #joinPeers: readonly string[]
  readonly #swarmSeed: Buffer
  #swarm: Hyperswarm | null = null
  #closed = false
  #networkError: Error | null = null
  #pendingAdmission: AdmissionRequest | null
  #admissionQueue: Promise<void> = Promise.resolve()

  private constructor(options: {
    store: Corestore
    base: Autobase<RoomCommand, MatchView>
    role: MatchRole
    signingIdentity: SigningIdentity
    capabilitySecret: Buffer | null
    bootstrap: readonly string[]
    joinPeers: readonly string[]
    pendingAdmission: AdmissionRequest | null
    fixtureId: string
    swarmSeed: Buffer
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
    this.#swarmSeed = options.swarmSeed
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
    const base = new Autobase<RoomCommand, MatchView>(store, null, {
      valueEncoding: c.json,
      ackInterval: 500,
      open: openMatchView,
      apply: applyRoomCommands
    })
    await base.ready()
    await refreshBaseView(base)
    const metadataPath = join(options.storage, MetadataFilename)
    let metadata: HostMetadata
    try {
      metadata = JSON.parse(await readFile(metadataPath, 'utf8')) as HostMetadata
      if (metadata.bootstrapKey !== base.key.toString('hex')) throw new Error('STORAGE_ROOM_MISMATCH')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      metadata = {
        version: 1,
        bootstrapKey: base.key.toString('hex'),
        capabilitySecret: randomBytes(32).toString('base64url'),
        swarmSeed: randomBytes(32).toString('base64url')
      }
      await writeFile(metadataPath, JSON.stringify(metadata), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    }
    const room = new MatchRoom({
      store,
      base,
      role: options.role,
      signingIdentity: options.signingIdentity,
      capabilitySecret: Buffer.from(metadata.capabilitySecret, 'base64url'),
      bootstrap: options.bootstrap ?? [],
      joinPeers: [],
      pendingAdmission: null,
      fixtureId: options.fixture.fixtureId,
      swarmSeed: Buffer.from(metadata.swarmSeed, 'base64url')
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
    await room.reconnect()
    return room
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
    const base = new Autobase<RoomCommand, MatchView>(store, Buffer.from(opened.bootstrapKey, 'hex'), {
      valueEncoding: c.json,
      ackInterval: 500,
      open: openMatchView,
      apply: applyRoomCommands
    })
    await base.ready()
    const pendingAdmission = base.writable
      ? null
      : createAdmissionRequest(options.invite, base.local.key.toString('hex'), options.signingIdentity)
    const room = new MatchRoom({
      store,
      base,
      role: opened.role,
      signingIdentity: options.signingIdentity,
      capabilitySecret: null,
      bootstrap: opened.bootstrapNodes,
      joinPeers: opened.hostPeerKey === null ? [] : [opened.hostPeerKey],
      pendingAdmission,
      fixtureId: opened.fixture.fixtureId,
      swarmSeed: randomBytes(32)
    })
    try {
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
      await room.close()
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
      reportHash: materialized.reportHash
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
    await this.#base.append({ kind: 'event', event })
    await refreshBaseView(this.#base)
  }

  async waitForConvergence(expectation: ConvergenceExpectation): Promise<RoomSnapshot> {
    let stableHash: string | null = null
    let stableSamples = 0
    let result: RoomSnapshot | null = null
    await waitFor(async () => {
      const snapshot = await this.snapshot()
      result = snapshot
      const matches = (expectation.convergenceHash === undefined || snapshot.convergenceHash === expectation.convergenceHash) &&
        (expectation.eventCount === undefined || snapshot.eventCount === expectation.eventCount) &&
        (expectation.quarantineCount === undefined || snapshot.quarantineCount === expectation.quarantineCount) &&
        (expectation.reportHash === undefined || snapshot.reportHash === expectation.reportHash)
      if (!matches) {
        stableHash = null
        stableSamples = 0
        return false
      }
      if (expectation.convergenceHash !== undefined) return true
      if (snapshot.admittedWriters.length > 1 && (this.#swarm === null || this.#swarm.connections.size === 0)) {
        stableHash = null
        stableSamples = 0
        return false
      }
      if (stableHash === snapshot.convergenceHash) stableSamples += 1
      else { stableHash = snapshot.convergenceHash; stableSamples = 1 }
      return stableSamples >= 3
    }, expectation.timeoutMs ?? 10_000)
    if (result === null) throw new MatchRoomTimeoutError()
    return result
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
      seed: this.#swarmSeed
    })
    this.#networkError = null
    swarm.on('error', (error) => { this.#networkError = error })
    swarm.on('connection', (connection) => {
      connection.on('error', () => {})
      let admissionMessage: { send(request: AdmissionRequest): boolean } | undefined
      const channel = Protomux.from(connection).createChannel({
        protocol: 'matchseal/admission/1',
        id: this.#base.discoveryKey,
        onopen: () => {
          if (this.#pendingAdmission !== null) admissionMessage?.send(this.#pendingAdmission)
        }
      })
      admissionMessage = channel?.addMessage<AdmissionRequest>({
        encoding: c.json,
        onmessage: async (request) => {
          this.#admissionQueue = this.#admissionQueue.then(async () => this.#admitRequest(request))
          await this.#admissionQueue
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
    if (this.#closed) return
    this.#closed = true
    await this.disconnect()
    await this.#base.close()
    await this.#store.close()
  }

  async #admitRequest(request: AdmissionRequest): Promise<void> {
    if (this.#capabilitySecret === null || this.#closed) return
    await refreshBaseView(this.#base)
    const initEntry = await this.#base.view.get('meta/init')
    if (initEntry === null || await this.#base.view.get(`nonce/${request.nonce}`) !== null ||
      await this.#base.view.get(`admission/${request.role}`) !== null) return
    const fixture = deserializeFixture((initEntry.value as { fixture: ReturnType<typeof serializeFixture> }).fixture)
    try {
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

async function refreshBaseView(base: Autobase<RoomCommand, MatchView>): Promise<void> {
  await base.update()
  await base.view.core.update()
}

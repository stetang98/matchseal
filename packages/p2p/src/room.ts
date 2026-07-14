import { Buffer } from 'node:buffer'
import { randomBytes, createHash } from 'node:crypto'
import { link, mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import Autobase from 'autobase'
import c from 'compact-encoding'
import Corestore from 'corestore'
import Hyperswarm from 'hyperswarm'
import Protomux from 'protomux'
import { z } from 'zod'
import {
  FixtureSchema,
  MatchEventSchema,
  MatchEventTypeSchema,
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
  PeerAcknowledgmentSchema,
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
const LocalAppendOutboxDirectory = '.matchseal-local-append-outbox'
const DefaultLocalAppendTimeoutMs = 5_000
const MaxLocalAppendTimeoutMs = 60_000
const FinalLocalAppendObservationTimeoutMs = 1_000

class LocalAppendObservationTimeout extends Error {}

async function roomAbortable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return operation
  if (signal.aborted) throw new Error('ROOM_INITIALIZATION_ABORTED')
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(new Error('ROOM_INITIALIZATION_ABORTED'))
    signal.addEventListener('abort', abort, { once: true })
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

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
  readonly lifecycle?: RoomAllocationLifecycle
  readonly testHooks?: {
    readonly afterMetadata?: () => void | Promise<void>
    readonly afterAllocation?: () => void | Promise<void>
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
  readonly lifecycle?: RoomAllocationLifecycle
}

export interface RoomAllocationLifecycle {
  readonly signal?: AbortSignal
  readonly onAllocated?: (resource: { close(): Promise<void> }) => void
}

export interface InviteOptions { readonly role: Exclude<MatchRole, 'organizer'>; readonly expiresAt: number }

export type RoomNetworkStatus = 'connecting' | 'online' | 'offline'

export interface RoomSnapshot {
  readonly fixtureId: string
  readonly peerId: string
  readonly networkStatus: RoomNetworkStatus
  readonly connectedPeerCount: number
  readonly connectionEpoch: string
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
  readonly freshPeerAckCount: number
  readonly converged: boolean
}

interface AckFreshnessBaseline {
  readonly nonces: ReadonlyMap<string, string>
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

export interface LocalEventReservationDraft {
  readonly eventType: MatchEvent['eventType']
  readonly staticPayload?: Readonly<Record<string, unknown>>
  readonly dynamicTransactionHash?: boolean
}

export interface LocalAppendOperationDraft {
  readonly operationKey: string
  readonly operationBaseKey?: string
  readonly attemptGeneration?: number
  readonly walletAction?: Readonly<Record<string, unknown>>
  readonly actionFingerprint: string
  readonly events: readonly LocalEventReservationDraft[]
}

export interface LocalAppendOperationStatus {
  readonly operationKey: string
  readonly operationBaseKey: string
  readonly attemptGeneration: number
  readonly walletAction: Readonly<Record<string, unknown>>
  readonly actionFingerprint: string
  readonly status: 'pending' | 'completed' | 'cancelled' | 'reverted'
  readonly reservations: readonly LocalAppendReservation[]
}

export interface LocalAppendReservation {
  readonly eventId: string
  readonly eventType: MatchEvent['eventType']
  readonly createdAt: string
  readonly lamportTime: number
  readonly previousEventHash: string | null
  materialize(dynamicPayload?: { readonly transactionHash: string }, options?: AppendLocalEventOptions): Promise<MatchEvent>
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
  | 'LOCAL_APPEND_RESERVATION_PENDING'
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

const OperationKeySchema = z.string().min(1).max(256).regex(/^[\x21-\x7e]+$/)
const ActionFingerprintSchema = z.string().regex(/^0x[0-9a-f]{64}$/)
const StaticPayloadSchema = z.record(z.string(), z.unknown()).optional()
const LocalAppendOperationDraftSchema = z.object({
  operationKey: OperationKeySchema,
  operationBaseKey: OperationKeySchema,
  attemptGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  walletAction: z.record(z.string(), z.unknown()).refine(isBoundedJson),
  actionFingerprint: ActionFingerprintSchema,
  events: z.array(z.object({
    eventType: MatchEventTypeSchema,
    staticPayload: StaticPayloadSchema,
    dynamicTransactionHash: z.boolean().optional().default(false)
  }).strict()).min(1).max(4)
}).strict()
const LocalAppendReservationRecordSchema = z.object({
  index: z.number().int().min(0).max(3),
  eventId: MatchEventSchema.options[0].shape.eventId,
  eventType: MatchEventTypeSchema,
  createdAt: z.string().min(1).max(128),
  staticPayload: StaticPayloadSchema,
  dynamicTransactionHash: z.boolean(),
  event: MatchEventSchema.optional(),
  lamportTime: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  previousEventHash: z.string().regex(/^0x[0-9a-f]{64}$/).nullable(),
  writerPublicKey: z.string().min(1).max(512),
  writerRole: MatchRoleSchema
}).strict()

type LocalAppendReservationRecord = z.infer<typeof LocalAppendReservationRecordSchema>

const LocalAppendReservationFileSchema = z.object({
  version: z.literal(3),
  operationKey: OperationKeySchema,
  operationBaseKey: OperationKeySchema,
  attemptGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  walletAction: z.record(z.string(), z.unknown()).refine(isBoundedJson),
  actionFingerprint: ActionFingerprintSchema,
  requestFingerprint: ActionFingerprintSchema,
  reservations: z.array(LocalAppendReservationRecordSchema).max(16)
}).strict()

type LocalAppendReservationFile = z.infer<typeof LocalAppendReservationFileSchema>

const LocalAppendCancellationSchema = z.object({
  version: z.literal(2),
  headIndex: z.number().int().min(0),
  operationKey: OperationKeySchema,
  operationBaseKey: OperationKeySchema,
  attemptGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  actionFingerprint: ActionFingerprintSchema,
  walletProof: z.object({
    actionId: z.string().regex(/^0x[0-9a-f]{64}$/),
    operationFingerprint: ActionFingerprintSchema,
    state: z.literal('cancelled')
  }).strict()
}).strict()

const LocalAppendFailureSchema = z.object({
  version: z.literal(1),
  headIndex: z.number().int().min(0),
  operationKey: OperationKeySchema,
  operationBaseKey: OperationKeySchema,
  attemptGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  actionFingerprint: ActionFingerprintSchema,
  walletProof: z.object({
    actionId: z.string().regex(/^0x[0-9a-f]{64}$/),
    operationFingerprint: ActionFingerprintSchema,
    state: z.literal('reverted'),
    transactionHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/)
  }).strict()
}).strict()

const LocalAppendStepSchema = z.object({
  version: z.literal(2),
  headIndex: z.number().int().min(0),
  stepIndex: z.number().int().min(0).max(3),
  operationKey: OperationKeySchema,
  operationBaseKey: OperationKeySchema,
  attemptGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  actionFingerprint: ActionFingerprintSchema,
  eventId: MatchEventSchema.options[0].shape.eventId,
  eventHash: ActionFingerprintSchema
}).strict()

export class MatchRoom {
  readonly #store: Corestore
  readonly #base: Autobase<unknown, MatchView>
  readonly #storage: string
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
  #networkStatus: RoomNetworkStatus = 'offline'
  #ackNonce = randomBytes(16).toString('hex')
  #connectionEpoch = randomBytes(16).toString('hex')
  #ackFreshnessBaseline: AckFreshnessBaseline | null = null
  #lastAckState: { readonly convergenceHash: string; readonly acknowledgments: readonly PeerAcknowledgment[] } | null = null
  #closed = false
  #networkError: Error | null = null
  #pendingAdmission: AdmissionRequest | null
  readonly #admissionQueue = new RecoveringSerialQueue()
  readonly #localAppendQueue = new RecoveringSerialQueue()
  #closePromise: Promise<void> | null = null

  private constructor(options: {
    store: Corestore
    base: Autobase<unknown, MatchView>
    storage: string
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
    this.#storage = options.storage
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
    let allocatedClose: Promise<void> | null = null
    const allocated = {
      close: () => {
        allocatedClose ??= closeAllocated(base, store)
        return allocatedClose
      }
    }
    try {
      options.lifecycle?.onAllocated?.(allocated)
      await roomAbortable(Promise.resolve(options.testHooks?.afterAllocation?.()), options.lifecycle?.signal)
      await roomAbortable(base.ready(), options.lifecycle?.signal)
      await roomAbortable(refreshBaseView(base), options.lifecycle?.signal)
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
      await roomAbortable(Promise.resolve(options.testHooks?.afterMetadata?.()), options.lifecycle?.signal)
      room = new MatchRoom({
        store,
        base,
        storage: options.storage,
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
        await roomAbortable(waitFor(async () => {
          await refreshBaseView(base)
          return (await base.view.get('meta/init')) !== null
        }, 5_000), options.lifecycle?.signal)
      }
      await roomAbortable(Promise.resolve(options.testHooks?.afterInitialize?.()), options.lifecycle?.signal)
      await roomAbortable(Promise.resolve(options.testHooks?.beforeReconnect?.({ base })), options.lifecycle?.signal)
      await roomAbortable(room.reconnect(), options.lifecycle?.signal)
      return room
    } catch (error) {
      if (room !== null) await Promise.allSettled([room.close()])
      else await allocated.close()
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
    let allocatedClose: Promise<void> | null = null
    const allocated = {
      close: () => {
        allocatedClose ??= closeAllocated(base, store)
        return allocatedClose
      }
    }
    try {
      options.lifecycle?.onAllocated?.(allocated)
      await roomAbortable(base.ready(), options.lifecycle?.signal)
      await roomAbortable(refreshBaseView(base), options.lifecycle?.signal)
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
        storage: options.storage,
        role: opened.role,
        signingIdentity: options.signingIdentity,
        capabilitySecret: null,
        bootstrap: opened.bootstrapNodes,
        joinPeers: opened.hostPeerKey === null ? [] : [opened.hostPeerKey],
        pendingAdmission,
        fixtureId: opened.fixture.fixtureId,
        swarmIdentity: randomBytes(32)
      })
      await roomAbortable(room.reconnect(), options.lifecycle?.signal)
      if (!base.writable) {
        await roomAbortable(waitFor(async () => {
          await refreshBaseView(base)
          return base.writable
        }, options.timeoutMs ?? 15_000), options.lifecycle?.signal)
        room.#pendingAdmission = null
      }
      const admitted = await admissionMetadata(base, opened, options.invite, options.signingIdentity)
      if (metadata === null) {
        await writeFile(metadataPath, JSON.stringify(admitted), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      }
      return room
    } catch (error) {
      if (room !== null) await Promise.allSettled([room.close()])
      else await allocated.close()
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
    if (localWriter !== undefined && localAck?.nonce !== this.#ackNonce) {
      await this.#base.append({ kind: 'ack', convergenceHash: snapshot.convergenceHash, nonce: this.#ackNonce })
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
      const parsed = PeerAcknowledgmentSchema.safeParse(entry.value)
      if (parsed.success && parsed.data.convergenceHash === convergenceHash && admittedKeys.has(parsed.data.writerKey)) {
        peerAcknowledgments.push(parsed.data)
      }
    }
    peerAcknowledgments.sort((left, right) => Buffer.compare(Buffer.from(left.writerKey, 'hex'), Buffer.from(right.writerKey, 'hex')))
    const distinctWriterCount = admittedKeys.size
    const peerAckCount = new Set(peerAcknowledgments.map(({ writerKey }) => writerKey)).size
    const connectedPeerCount = this.#swarm?.connections.size ?? 0
    if (this.#swarm !== null) {
      if (connectedPeerCount > 0) this.#networkStatus = 'online'
      else if (this.#networkStatus === 'online') {
        this.#captureAckBaseline(convergenceHash, peerAcknowledgments)
        this.#networkStatus = 'offline'
      }
    }
    const baseline = this.#ackFreshnessBaseline
    const freshPeerAckCount = baseline === null
      ? peerAckCount
      : new Set(peerAcknowledgments
          .filter((acknowledgment) => baseline.nonces.get(
            `${acknowledgment.convergenceHash}/${acknowledgment.writerKey}`
          ) !== acknowledgment.nonce)
          .map((acknowledgment) => acknowledgment.writerKey)).size
    this.#lastAckState = { convergenceHash, acknowledgments: peerAcknowledgments }
    return {
      fixtureId: fixture.fixtureId,
      peerId: this.#swarm?.keyPair.publicKey.toString('hex') ?? 'disconnected',
      networkStatus: this.#networkStatus,
      connectedPeerCount,
      connectionEpoch: this.#connectionEpoch,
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
      freshPeerAckCount,
      converged: this.#networkStatus === 'online' && distinctWriterCount >= 2 && peerAckCount >= 2 &&
        peerAckCount >= distinctWriterCount && freshPeerAckCount >= distinctWriterCount
    }
  }

  #captureAckBaseline(convergenceHash: string, acknowledgments: readonly PeerAcknowledgment[]): void {
    this.#ackFreshnessBaseline = {
      nonces: new Map(acknowledgments.map(({ writerKey, nonce }) => [`${convergenceHash}/${writerKey}`, nonce]))
    }
  }

  async #capturePersistedAckBaseline(): Promise<void> {
    const nonces = new Map<string, string>()
    for await (const entry of this.#base.view.createReadStream({ gte: 'ack/', lt: 'ack0' })) {
      const parsed = PeerAcknowledgmentSchema.safeParse(entry.value)
      if (parsed.success) {
        nonces.set(`${parsed.data.convergenceHash}/${parsed.data.writerKey}`, parsed.data.nonce)
      }
    }
    this.#ackFreshnessBaseline = { nonces }
  }

  #captureLastAckBaseline(): void {
    if (this.#lastAckState !== null) {
      this.#captureAckBaseline(this.#lastAckState.convergenceHash, this.#lastAckState.acknowledgments)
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
      const pending = await this.#activeLocalAppendOperation()
      if (pending !== null) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_RESERVATION_PENDING', {
          eventId: draft.eventId,
          reason: pending.operation.operationKey
        })
      }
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

  async reserveLocalEvents(request: LocalAppendOperationDraft): Promise<readonly LocalAppendReservation[]> {
    this.#assertOpen()
    if (request.events.length < 1 || request.events.length > 4) {
      throw new MatchRoomLocalAppendError('LOCAL_APPEND_INVALID_TIMEOUT', {
        eventId: 'local-append-reservation',
        reason: 'INVALID_RESERVATION_COUNT'
      })
    }
    return this.#localAppendQueue.enqueue(async () => {
      const normalized = LocalAppendOperationDraftSchema.parse({
        ...request,
        operationBaseKey: request.operationBaseKey ?? request.operationKey,
        attemptGeneration: request.attemptGeneration ?? 0,
        walletAction: request.walletAction ?? { kind: 'legacy', operationKey: request.operationKey }
      })
      const isLegacy = normalized.walletAction['kind'] === 'legacy'
      if (!isLegacy && normalized.operationKey !==
        `${normalized.operationBaseKey}:attempt:${normalized.attemptGeneration}`) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
          eventId: normalized.operationKey,
          reason: 'ATTEMPT_KEY_MISMATCH'
        })
      }
      const requestFingerprint = `0x${createHash('sha256').update(canonicalBytes(normalized)).digest('hex')}`
      const heads = await this.#readLocalAppendOperations()
      const prior = heads.find(({ operation }) => operation.operationKey === normalized.operationKey)
      if (prior !== undefined) {
        if (prior.operation.actionFingerprint !== normalized.actionFingerprint ||
          prior.operation.requestFingerprint !== requestFingerprint) {
          throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
            eventId: normalized.operationKey,
            reason: 'OPERATION_REUSE_MISMATCH'
          })
        }
        return prior.operation.reservations.map((record) => this.#reservationFacade(prior.index, prior.operation, record))
      }
      const priorAttempts = heads.filter(({ operation }) =>
        operation.operationBaseKey === normalized.operationBaseKey)
      const latestAttempt = priorAttempts.at(-1)
      if (!isLegacy && (latestAttempt === undefined
        ? normalized.attemptGeneration !== 0
        : normalized.attemptGeneration !== latestAttempt.operation.attemptGeneration + 1)) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
          eventId: normalized.operationKey,
          reason: 'ATTEMPT_GENERATION_MISMATCH'
        })
      }
      if (latestAttempt !== undefined && await this.#operationStatus(latestAttempt) === 'pending') {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_RESERVATION_PENDING', {
          eventId: normalized.operationKey,
          reason: latestAttempt.operation.operationKey
        })
      }
      const active = await this.#activeLocalAppendOperation(heads)
      if (active !== null) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_RESERVATION_PENDING', {
          eventId: normalized.operationKey,
          reason: active.operation.operationKey
        })
      }

      const context = await this.#deriveLocalAppendContext()
      let maxLamportTime = context.maxLamportTime
      let previousEventHash = context.previousEventHash
      const records: LocalAppendReservationRecord[] = []
      for (const [index, draft] of normalized.events.entries()) {
        if (maxLamportTime === Number.MAX_SAFE_INTEGER) {
          throw new MatchRoomLocalAppendError('LOCAL_APPEND_LAMPORT_EXHAUSTED', { eventId: normalized.operationKey })
        }
        if (draft.dynamicTransactionHash && index !== normalized.events.length - 1) {
          throw new MatchRoomLocalAppendError('LOCAL_APPEND_RESERVATION_PENDING', {
            eventId: normalized.operationKey,
            reason: 'UNHASHABLE_RESERVED_PREDECESSOR'
          })
        }
        const staticPayload = draft.staticPayload ?? {}
        if (draft.dynamicTransactionHash && Object.hasOwn(staticPayload, 'transactionHash')) {
          throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
            eventId: normalized.operationKey,
            reason: 'DYNAMIC_FIELD_ALREADY_STATIC'
          })
        }
        const eventId = `outbox-${createHash('sha256')
          .update(`${this.#fixtureId}:${this.role}:${normalized.operationKey}:${index}`)
          .digest('hex')}`
        const createdAt = new Date().toISOString()
        const lamportTime = maxLamportTime + 1
        const event = draft.dynamicTransactionHash
          ? undefined
          : this.sign({
            eventId,
            eventType: draft.eventType,
            createdAt,
            payload: staticPayload,
            lamportTime,
            previousEventHash
          } as EventDraft)
        const record = LocalAppendReservationRecordSchema.parse({
          index,
          eventId,
          eventType: draft.eventType,
          createdAt,
          ...(Object.keys(staticPayload).length === 0 ? {} : { staticPayload }),
          dynamicTransactionHash: draft.dynamicTransactionHash,
          ...(event === undefined ? {} : { event }),
          lamportTime,
          previousEventHash,
          writerPublicKey: this.signingPublicKey,
          writerRole: this.role
        })
        records.push(record)
        maxLamportTime = lamportTime
        if (event !== undefined) previousEventHash = this.eventHash(event)
      }
      const operation = LocalAppendReservationFileSchema.parse({
        version: 3,
        operationKey: normalized.operationKey,
        operationBaseKey: normalized.operationBaseKey,
        attemptGeneration: normalized.attemptGeneration,
        walletAction: normalized.walletAction,
        actionFingerprint: normalized.actionFingerprint,
        requestFingerprint,
        reservations: records
      })
      const index = heads.length
      const admission = await this.#writeImmutableOutboxFile(this.#operationFilename(index), operation)
      if (admission === 'exists') {
        const raced = (await this.#readLocalAppendOperations()).find(({ operation: candidate }) =>
          candidate.operationKey === normalized.operationKey)
        if (raced !== undefined && raced.operation.actionFingerprint === normalized.actionFingerprint &&
          raced.operation.requestFingerprint === requestFingerprint) {
          return raced.operation.reservations.map((record) => this.#reservationFacade(raced.index, raced.operation, record))
        }
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_RESERVATION_PENDING', {
          eventId: normalized.operationKey,
          reason: 'COMPETING_OPERATION'
        })
      }
      return records.map((record) => this.#reservationFacade(index, operation, record))
    })
  }

  async cancelLocalEvents(
    operationKey: string,
    actionFingerprint: string,
    walletProof: {
      readonly actionId: string
      readonly operationFingerprint?: string
      readonly state: 'cancelled'
    }
  ): Promise<void> {
    this.#assertOpen()
    await this.#localAppendQueue.enqueue(async () => {
      const existingHead = (await this.#readLocalAppendOperations()).find(({ operation }) =>
        operation.operationKey === operationKey)
      if (existingHead !== undefined && await this.#operationStatus(existingHead) === 'cancelled') {
        const existing = await this.#readAndValidateCancellation(existingHead)
        if (existing?.actionFingerprint === actionFingerprint && existing.walletProof.actionId === walletProof.actionId &&
          existing.walletProof.operationFingerprint === (walletProof.operationFingerprint ?? actionFingerprint)) return
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
          eventId: operationKey,
          reason: 'CANCELLATION_CONFLICT'
        })
      }
      const active = await this.#activeLocalAppendOperation()
      if (active === null || active.operation.operationKey !== operationKey ||
        active.operation.actionFingerprint !== actionFingerprint) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
          eventId: operationKey,
          reason: 'CANCELLATION_OPERATION_MISMATCH'
        })
      }
      const firstIncomplete = await this.#firstIncompleteReservation(active)
      if (firstIncomplete !== 0) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
          eventId: operationKey,
          reason: 'CANCELLATION_AFTER_MATERIALIZATION'
        })
      }
      const cancellation = LocalAppendCancellationSchema.parse({
        version: 2,
        headIndex: active.index,
        operationKey,
        operationBaseKey: active.operation.operationBaseKey,
        attemptGeneration: active.operation.attemptGeneration,
        actionFingerprint,
        walletProof: {
          ...walletProof,
          operationFingerprint: walletProof.operationFingerprint ?? actionFingerprint
        }
      })
      if (cancellation.walletProof.operationFingerprint !== actionFingerprint) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
          eventId: operationKey,
          reason: 'CANCELLATION_FINGERPRINT_MISMATCH'
        })
      }
      const filename = this.#cancellationFilename(active.index)
      const admission = await this.#writeImmutableOutboxFile(filename, cancellation)
      if (admission === 'exists') {
        const existing = await this.#readOutboxFile(filename)
        if (existing === null || JSON.stringify(LocalAppendCancellationSchema.parse(JSON.parse(existing))) !==
          JSON.stringify(cancellation)) {
          throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
            eventId: operationKey,
            reason: 'CANCELLATION_CONFLICT'
          })
        }
      }
    })
  }

  async failLocalEvents(
    operationKey: string,
    actionFingerprint: string,
    walletProof: {
      readonly actionId: string
      readonly operationFingerprint: string
      readonly state: 'reverted'
      readonly transactionHash: string
    }
  ): Promise<void> {
    this.#assertOpen()
    await this.#localAppendQueue.enqueue(async () => {
      const existingHead = (await this.#readLocalAppendOperations()).find(({ operation }) =>
        operation.operationKey === operationKey)
      if (existingHead !== undefined && await this.#operationStatus(existingHead) === 'reverted') {
        const existing = await this.#readAndValidateFailure(existingHead)
        if (existing?.actionFingerprint === actionFingerprint && existing.walletProof.actionId === walletProof.actionId &&
          existing.walletProof.operationFingerprint === walletProof.operationFingerprint &&
          existing.walletProof.transactionHash.toLowerCase() === walletProof.transactionHash.toLowerCase()) return
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
          eventId: operationKey,
          reason: 'FAILURE_CONFLICT'
        })
      }
      const active = await this.#activeLocalAppendOperation()
      if (active === null || active.operation.operationKey !== operationKey ||
        active.operation.actionFingerprint !== actionFingerprint ||
        walletProof.operationFingerprint !== actionFingerprint) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
          eventId: operationKey,
          reason: 'FAILURE_OPERATION_MISMATCH'
        })
      }
      if (await this.#firstIncompleteReservation(active) !== 0) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
          eventId: operationKey,
          reason: 'FAILURE_AFTER_MATERIALIZATION'
        })
      }
      const failure = LocalAppendFailureSchema.parse({
        version: 1,
        headIndex: active.index,
        operationKey,
        operationBaseKey: active.operation.operationBaseKey,
        attemptGeneration: active.operation.attemptGeneration,
        actionFingerprint,
        walletProof
      })
      const filename = this.#failureFilename(active.index)
      const admission = await this.#writeImmutableOutboxFile(filename, failure)
      if (admission === 'exists') {
        const existing = await this.#readAndValidateFailure(active)
        if (JSON.stringify(existing) !== JSON.stringify(failure)) {
          throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
            eventId: operationKey,
            reason: 'FAILURE_CONFLICT'
          })
        }
      }
    })
  }

  async loadLocalEventOperation(operationBaseKey: string): Promise<LocalAppendOperationStatus | null> {
    this.#assertOpen()
    return this.#localAppendQueue.enqueue(async () => {
      OperationKeySchema.parse(operationBaseKey)
      const matches = (await this.#readLocalAppendOperations()).filter(({ operation }) =>
        operation.operationBaseKey === operationBaseKey)
      const latest = matches.at(-1)
      if (latest === undefined) return null
      return Object.freeze({
        operationKey: latest.operation.operationKey,
        operationBaseKey: latest.operation.operationBaseKey,
        attemptGeneration: latest.operation.attemptGeneration,
        walletAction: latest.operation.walletAction,
        actionFingerprint: latest.operation.actionFingerprint,
        status: await this.#operationStatus(latest),
        reservations: latest.operation.reservations.map((record) =>
          this.#reservationFacade(latest.index, latest.operation, record))
      })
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
    this.#captureLastAckBaseline()
    const swarm = this.#swarm
    this.#swarm = null
    this.#networkStatus = 'offline'
    if (swarm !== null) await swarm.destroy()
    this.#networkError = null
  }

  async reconnect(): Promise<void> {
    this.#assertOpen()
    if (this.#swarm !== null) return
    await refreshBaseView(this.#base)
    await this.#capturePersistedAckBaseline()
    const swarm = new Hyperswarm({
      ...(this.#bootstrap.length === 0 ? {} : { bootstrap: this.#bootstrap }),
      seed: this.#swarmIdentity
    })
    this.#networkStatus = 'connecting'
    this.#networkError = null
    swarm.on('error', (error) => {
      this.#networkError = error
      if (this.#swarm === swarm && swarm.connections.size === 0) this.#networkStatus = 'offline'
    })
    swarm.on('connection', (connection) => {
      if (this.#swarm !== swarm) return
      if (swarm.connections.size === 1) {
        this.#captureLastAckBaseline()
        this.#connectionEpoch = randomBytes(16).toString('hex')
      }
      this.#ackNonce = randomBytes(16).toString('hex')
      this.#networkStatus = 'online'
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
      this.#networkStatus = 'offline'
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

  #outboxPath(): string {
    return join(this.#storage, LocalAppendOutboxDirectory)
  }

  #operationFilename(index: number): string {
    return `head-${index.toString(10).padStart(6, '0')}.json`
  }

  #stepFilename(index: number, step: number): string {
    return `head-${index.toString(10).padStart(6, '0')}-step-${step.toString(10).padStart(2, '0')}.json`
  }

  #cancellationFilename(index: number): string {
    return `head-${index.toString(10).padStart(6, '0')}-cancel.json`
  }

  #failureFilename(index: number): string {
    return `head-${index.toString(10).padStart(6, '0')}-failed.json`
  }

  async #readOutboxFile(filename: string): Promise<string | null> {
    try {
      return await readFile(join(this.#outboxPath(), filename), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw new MatchRoomLocalAppendError('LOCAL_APPEND_RESERVATION_PENDING', {
        eventId: 'local-append-outbox',
        reason: 'OUTBOX_READ_FAILED'
      })
    }
  }

  async #writeImmutableOutboxFile(filename: string, value: unknown): Promise<'inserted' | 'exists'> {
    const outbox = this.#outboxPath()
    const created = await mkdir(outbox, { recursive: true, mode: 0o700 })
    if (created !== undefined) {
      const parent = await open(dirname(outbox), 'r')
      try { await parent.sync() } finally { await parent.close() }
    }
    const temporaryPath = join(outbox, `.${filename}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
    const finalPath = join(outbox, filename)
    const contents = `${JSON.stringify(value)}\n`
    let directory: import('node:fs/promises').FileHandle | null = null
    let temporaryCreated = false
    try {
      await writeFile(temporaryPath, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      temporaryCreated = true
      const handle = await open(temporaryPath, 'r')
      try { await handle.sync() } finally { await handle.close() }
      try {
        await link(temporaryPath, finalPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'exists'
        throw error
      }
      directory = await open(outbox, 'r')
      await directory.sync()
      return 'inserted'
    } finally {
      let cleanupError: unknown
      if (temporaryCreated) {
        try {
          await rm(temporaryPath)
          directory ??= await open(outbox, 'r')
          await directory.sync()
        } catch (error) {
          cleanupError = error
        }
      }
      try {
        await directory?.close()
      } catch (error) {
        cleanupError ??= error
      }
      if (cleanupError !== undefined) throw cleanupError
    }
  }

  async #readLocalAppendOperations(): Promise<Array<{ readonly index: number; readonly operation: LocalAppendReservationFile }>> {
    let entries: string[]
    try {
      entries = await readdir(this.#outboxPath())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const heads = entries.filter((entry) => /^head-[0-9]{6}\.json$/.test(entry)).toSorted()
    const operations: Array<{ readonly index: number; readonly operation: LocalAppendReservationFile }> = []
    for (const [expectedIndex, filename] of heads.entries()) {
      const index = Number(filename.slice(5, 11))
      if (index !== expectedIndex) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_RESERVATION_PENDING', {
          eventId: 'local-append-outbox',
          reason: 'OUTBOX_SEQUENCE_GAP'
        })
      }
      const encoded = await this.#readOutboxFile(filename)
      try {
        const decoded: unknown = JSON.parse(encoded ?? '')
        if (!isBoundedJson(decoded)) throw new Error('invalid')
        operations.push({ index, operation: LocalAppendReservationFileSchema.parse(decoded) })
      } catch {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_RESERVATION_PENDING', {
          eventId: filename,
          reason: 'OUTBOX_INVALID'
        })
      }
    }
    return operations
  }

  async #firstIncompleteReservation(head: { readonly index: number; readonly operation: LocalAppendReservationFile }): Promise<number> {
    for (let index = 0; index < head.operation.reservations.length; index += 1) {
      const encoded = await this.#readOutboxFile(this.#stepFilename(head.index, index))
      if (encoded === null) return index
      let marker: z.infer<typeof LocalAppendStepSchema>
      try {
        marker = LocalAppendStepSchema.parse(JSON.parse(encoded))
      } catch {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
          eventId: head.operation.operationKey,
          reason: 'STEP_MARKER_INVALID'
        })
      }
      const reservation = head.operation.reservations[index]
      if (reservation === undefined || marker.headIndex !== head.index || marker.stepIndex !== index ||
        marker.operationKey !== head.operation.operationKey ||
        marker.operationBaseKey !== head.operation.operationBaseKey ||
        marker.attemptGeneration !== head.operation.attemptGeneration ||
        marker.actionFingerprint !== head.operation.actionFingerprint || marker.eventId !== reservation.eventId) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
          eventId: head.operation.operationKey,
          reason: 'STEP_MARKER_INVALID'
        })
      }
      const snapshot = await this.#snapshot({ acknowledgeLocalWriter: false })
      const accepted = snapshot.events.find((event) => event.eventId === marker.eventId)
      if (accepted === undefined || this.eventHash(accepted) !== marker.eventHash) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
          eventId: marker.eventId,
          reason: 'STEP_MARKER_EVENT_MISMATCH'
        })
      }
    }
    return head.operation.reservations.length
  }

  async #readAndValidateCancellation(
    head: { readonly index: number; readonly operation: LocalAppendReservationFile }
  ): Promise<z.infer<typeof LocalAppendCancellationSchema> | null> {
    const encoded = await this.#readOutboxFile(this.#cancellationFilename(head.index))
    if (encoded === null) return null
    try {
      const marker = LocalAppendCancellationSchema.parse(JSON.parse(encoded))
      if (marker.headIndex !== head.index || marker.operationKey !== head.operation.operationKey ||
        marker.operationBaseKey !== head.operation.operationBaseKey ||
        marker.attemptGeneration !== head.operation.attemptGeneration ||
        marker.actionFingerprint !== head.operation.actionFingerprint ||
        marker.walletProof.operationFingerprint !== head.operation.actionFingerprint) throw new Error('mismatch')
      return marker
    } catch {
      throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
        eventId: head.operation.operationKey,
        reason: 'CANCELLATION_MARKER_INVALID'
      })
    }
  }

  async #readAndValidateFailure(
    head: { readonly index: number; readonly operation: LocalAppendReservationFile }
  ): Promise<z.infer<typeof LocalAppendFailureSchema> | null> {
    const encoded = await this.#readOutboxFile(this.#failureFilename(head.index))
    if (encoded === null) return null
    try {
      const marker = LocalAppendFailureSchema.parse(JSON.parse(encoded))
      if (marker.headIndex !== head.index || marker.operationKey !== head.operation.operationKey ||
        marker.operationBaseKey !== head.operation.operationBaseKey ||
        marker.attemptGeneration !== head.operation.attemptGeneration ||
        marker.actionFingerprint !== head.operation.actionFingerprint ||
        marker.walletProof.operationFingerprint !== head.operation.actionFingerprint) throw new Error('mismatch')
      return marker
    } catch {
      throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
        eventId: head.operation.operationKey,
        reason: 'FAILURE_MARKER_INVALID'
      })
    }
  }

  async #operationStatus(
    head: { readonly index: number; readonly operation: LocalAppendReservationFile }
  ): Promise<LocalAppendOperationStatus['status']> {
    if (await this.#readAndValidateCancellation(head) !== null) return 'cancelled'
    if (await this.#readAndValidateFailure(head) !== null) return 'reverted'
    return await this.#firstIncompleteReservation(head) === head.operation.reservations.length
      ? 'completed'
      : 'pending'
  }

  async #activeLocalAppendOperation(
    heads: Array<{ readonly index: number; readonly operation: LocalAppendReservationFile }> = []
  ): Promise<{ readonly index: number; readonly operation: LocalAppendReservationFile } | null> {
    const operations = heads.length === 0 ? await this.#readLocalAppendOperations() : heads
    let active: { readonly index: number; readonly operation: LocalAppendReservationFile } | null = null
    for (const operation of operations) {
      if (await this.#operationStatus(operation) !== 'pending') continue
      if (active !== null || operation.index !== operations.length - 1) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_RESERVATION_PENDING', {
          eventId: operation.operation.operationKey,
          reason: 'OUTBOX_NON_HEAD_ACTIVE'
        })
      }
      active = operation
    }
    return active
  }

  #reservationFacade(
    headIndex: number,
    operation: LocalAppendReservationFile,
    record: LocalAppendReservationRecord
  ): LocalAppendReservation {
    return Object.freeze({
      eventId: record.eventId,
      eventType: record.eventType,
      createdAt: record.createdAt,
      lamportTime: record.lamportTime,
      previousEventHash: record.previousEventHash,
      materialize: async (payload?: { readonly transactionHash: string }, options: AppendLocalEventOptions = {}) =>
        this.#materializeLocalAppendReservation(headIndex, operation, record.index, payload, options)
    })
  }

  async #materializeLocalAppendReservation(
    headIndex: number,
    operation: LocalAppendReservationFile,
    reservationIndex: number,
    payload: { readonly transactionHash: string } | undefined,
    options: AppendLocalEventOptions
  ): Promise<MatchEvent> {
    this.#assertOpen()
    const eventId = operation.reservations[reservationIndex]?.eventId ?? operation.operationKey
    const timeoutMs = options.timeoutMs ?? DefaultLocalAppendTimeoutMs
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MaxLocalAppendTimeoutMs) {
      throw new MatchRoomLocalAppendError('LOCAL_APPEND_INVALID_TIMEOUT', { eventId, reason: 'INVALID_TIMEOUT' })
    }
    return this.#localAppendQueue.enqueue(async () => {
      const heads = await this.#readLocalAppendOperations()
      const head = heads[headIndex]
      if (head === undefined || head.operation.operationKey !== operation.operationKey ||
        head.operation.actionFingerprint !== operation.actionFingerprint ||
        head.operation.requestFingerprint !== operation.requestFingerprint) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', { eventId, reason: 'OPERATION_MISMATCH' })
      }
      const status = await this.#operationStatus(head)
      if (status === 'cancelled' || status === 'reverted') {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', {
          eventId,
          reason: 'OPERATION_TERMINAL'
        })
      }
      const record = head.operation.reservations[reservationIndex]
      if (record === undefined) {
        const snapshot = await this.snapshot()
        const accepted = snapshot.events.find((event) => event.eventId === eventId)
        if (accepted !== undefined) return accepted
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_MISSING', { eventId, reason: 'RESERVATION_MISSING' })
      }
      const firstIncomplete = await this.#firstIncompleteReservation(head)
      if (firstIncomplete !== reservationIndex) {
        if (firstIncomplete > reservationIndex) {
          const snapshot = await this.snapshot()
          const accepted = snapshot.events.find((event) => event.eventId === eventId)
          if (accepted !== undefined) return accepted
        }
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_RESERVATION_PENDING', {
          eventId,
          reason: 'NON_HEAD_MATERIALIZATION'
        })
      }
      if (record.dynamicTransactionHash) {
        if (payload === undefined || Object.keys(payload).toSorted().join(',') !== 'transactionHash') {
          throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', { eventId, reason: 'DYNAMIC_PAYLOAD_MISMATCH' })
        }
      } else if (payload !== undefined) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', { eventId, reason: 'UNEXPECTED_DYNAMIC_PAYLOAD' })
      }
      const finalPayload = record.dynamicTransactionHash
        ? { ...(record.staticPayload ?? {}), transactionHash: payload!.transactionHash }
        : (record.staticPayload ?? {})
      const event = record.event ?? this.sign({
        eventId: record.eventId,
        eventType: record.eventType,
        createdAt: record.createdAt,
        payload: finalPayload,
        lamportTime: record.lamportTime,
        previousEventHash: record.previousEventHash
      } as EventDraft)
      const parsed = MatchEventSchema.parse(event)
      if (parsed.eventId !== record.eventId || parsed.eventType !== record.eventType ||
        parsed.lamportTime !== record.lamportTime || parsed.previousEventHash !== record.previousEventHash ||
        parsed.writerRole !== record.writerRole || normalizeSignerIdentity(parsed.writerPublicKey) !==
          normalizeSignerIdentity(record.writerPublicKey)) {
        throw new MatchRoomLocalAppendError('LOCAL_APPEND_CONFLICT', { eventId, reason: 'RESERVATION_EVENT_MISMATCH' })
      }
      await this.append(parsed)
      const accepted = await this.#waitForAcceptedLocalEvent(parsed, timeoutMs)
      await this.#writeImmutableOutboxFile(this.#stepFilename(headIndex, reservationIndex), {
        version: 2,
        headIndex,
        stepIndex: reservationIndex,
        operationKey: operation.operationKey,
        operationBaseKey: operation.operationBaseKey,
        attemptGeneration: operation.attemptGeneration,
        actionFingerprint: operation.actionFingerprint,
        eventId,
        eventHash: this.eventHash(accepted)
      })
      return accepted
    })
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

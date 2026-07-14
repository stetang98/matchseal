import { MatchRoleSchema } from '@matchseal/domain/events'
import { z } from 'zod'

export const IPC_CHANNELS = {
  createProfile: 'matchseal:create-profile',
  getProfile: 'matchseal:get-profile',
  createFixture: 'matchseal:create-fixture',
  createRoleInvite: 'matchseal:create-role-invite',
  joinFixture: 'matchseal:join-fixture',
  appendEvent: 'matchseal:append-event',
  getSnapshot: 'matchseal:get-snapshot',
  draftIncident: 'matchseal:draft-incident',
  proposeReport: 'matchseal:propose-report',
  acceptReport: 'matchseal:accept-report',
  openDispute: 'matchseal:open-dispute',
  resolveDispute: 'matchseal:resolve-dispute',
  refundFixture: 'matchseal:refund-fixture',
  finalizeDisputeTimeout: 'matchseal:finalize-dispute-timeout',
  fundFixture: 'matchseal:fund-fixture',
  settleFixture: 'matchseal:settle-fixture',
  exportProof: 'matchseal:export-proof',
  subscribe: 'matchseal:subscribe',
  releaseSubscription: 'matchseal:release-subscription',
  event: 'matchseal:event'
} as const

export type CommandChannel = Exclude<(typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS], 'matchseal:event'>

const IdentifierSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
const PersonNameSchema = z.string().trim().min(1).max(120).regex(/^[\x20-\x7E]+$/)
const BoundedTextSchema = z.string().trim().min(1).max(512).regex(/^[\x20-\x7E]+$/)
const SummarySchema = z.string().trim().min(1).max(400).regex(/^[\x20-\x7E]+$/)
const DecimalUnitsSchema = z.string().regex(/^(?:0|[1-9][0-9]{0,77})$/)
  .refine((value) => BigInt(value) <= (1n << 256n) - 1n, 'Expected uint256 range')
const HashSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/)
const AddressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/)
  .refine((value) => !/^0x0{40}$/i.test(value), 'Expected a nonzero address')
const SigningPublicKeySchema = z.string().regex(/^0x[0-9a-fA-F]{88}$/)
const MinuteSchema = z.number().int().min(0).max(130)
const SideSchema = z.enum(['home', 'away'])

const FixtureIdSchema = z.object({ fixtureId: IdentifierSchema }).strict()
const ReviewedFixtureIdSchema = z.object({ fixtureId: IdentifierSchema, capabilityVersion: HashSchema }).strict()
const PublicRoleSchema = z.enum(['referee', 'homeCaptain', 'awayCaptain'])

export const RoleProfileSchema = z.object({
  role: MatchRoleSchema,
  signingPublicKey: SigningPublicKeySchema,
  walletAddress: AddressSchema
}).strict()

export type RoleProfile = z.infer<typeof RoleProfileSchema>

export const EventDraftSchema = z.discriminatedUnion('eventType', [
  z.object({ eventType: z.literal('kickoff'), payload: z.object({ minute: MinuteSchema }).strict() }).strict(),
  z.object({ eventType: z.literal('fullTime'), payload: z.object({ minute: MinuteSchema }).strict() }).strict(),
  z.object({
    eventType: z.literal('goal'),
    payload: z.object({ minute: MinuteSchema, side: SideSchema, scorer: PersonNameSchema }).strict()
  }).strict(),
  z.object({
    eventType: z.literal('yellowCard'),
    payload: z.object({ minute: MinuteSchema, side: SideSchema, player: PersonNameSchema }).strict()
  }).strict(),
  z.object({
    eventType: z.literal('redCard'),
    payload: z.object({ minute: MinuteSchema, side: SideSchema, player: PersonNameSchema }).strict()
  }).strict(),
  z.object({
    eventType: z.literal('substitution'),
    payload: z.object({
      minute: MinuteSchema,
      side: SideSchema,
      playerOut: PersonNameSchema,
      playerIn: PersonNameSchema
    }).strict()
  }).strict(),
  z.object({
    eventType: z.literal('incident'),
    payload: z.object({
      minute: MinuteSchema,
      summary: SummarySchema,
      people: z.array(PersonNameSchema).max(16)
    }).strict()
  }).strict(),
  z.object({
    eventType: z.literal('correction'),
    payload: z.object({ targetEventId: IdentifierSchema, reason: BoundedTextSchema }).strict()
  }).strict(),
  z.object({
    eventType: z.literal('correctionRequest'),
    payload: z.object({ targetEventId: IdentifierSchema, reason: BoundedTextSchema }).strict()
  }).strict()
])

export type EventDraft = z.infer<typeof EventDraftSchema>

export const RequestSchemas = {
  [IPC_CHANNELS.createProfile]: z.object({
    role: MatchRoleSchema
  }).strict(),
  [IPC_CHANNELS.getProfile]: z.object({ role: MatchRoleSchema }).strict(),
  [IPC_CHANNELS.createFixture]: z.object({
    fixtureId: IdentifierSchema,
    homeTeamName: z.string().trim().min(1).max(120),
    awayTeamName: z.string().trim().min(1).max(120),
    refereeFeeUnits: DecimalUnitsSchema,
    refereeProfile: RoleProfileSchema.extend({ role: z.literal('referee') }),
    homeCaptainProfile: RoleProfileSchema.extend({ role: z.literal('homeCaptain') }),
    awayCaptainProfile: RoleProfileSchema.extend({ role: z.literal('awayCaptain') })
  }).strict(),
  [IPC_CHANNELS.createRoleInvite]: z.object({
    fixtureId: IdentifierSchema,
    role: PublicRoleSchema
  }).strict(),
  [IPC_CHANNELS.joinFixture]: z.object({
    fixtureId: IdentifierSchema,
    invite: z.string().min(1).max(8_192),
    role: PublicRoleSchema
  }).strict(),
  [IPC_CHANNELS.appendEvent]: z.object({ fixtureId: IdentifierSchema, draft: EventDraftSchema }).strict(),
  [IPC_CHANNELS.getSnapshot]: FixtureIdSchema,
  [IPC_CHANNELS.draftIncident]: z.object({ fixtureId: IdentifierSchema, note: BoundedTextSchema }).strict(),
  [IPC_CHANNELS.proposeReport]: ReviewedFixtureIdSchema,
  [IPC_CHANNELS.acceptReport]: z.object({
    fixtureId: IdentifierSchema,
    captain: z.enum(['home', 'away']),
    capabilityVersion: HashSchema
  }).strict(),
  [IPC_CHANNELS.openDispute]: z.object({
    fixtureId: IdentifierSchema,
    captain: z.enum(['home', 'away']),
    reason: BoundedTextSchema,
    capabilityVersion: HashSchema
  }).strict(),
  [IPC_CHANNELS.resolveDispute]: z.object({
    fixtureId: IdentifierSchema,
    outcome: z.enum(['PAY_REFEREE', 'REFUND_ORGANIZER']),
    reason: BoundedTextSchema,
    capabilityVersion: HashSchema
  }).strict(),
  [IPC_CHANNELS.refundFixture]: ReviewedFixtureIdSchema,
  [IPC_CHANNELS.finalizeDisputeTimeout]: ReviewedFixtureIdSchema,
  [IPC_CHANNELS.fundFixture]: ReviewedFixtureIdSchema,
  [IPC_CHANNELS.settleFixture]: ReviewedFixtureIdSchema,
  [IPC_CHANNELS.exportProof]: FixtureIdSchema,
  [IPC_CHANNELS.subscribe]: z.object({}).strict(),
  [IPC_CHANNELS.releaseSubscription]: z.object({ subscriptionId: IdentifierSchema }).strict()
} satisfies Record<CommandChannel, z.ZodType>

export type RequestFor<Channel extends CommandChannel> = z.infer<(typeof RequestSchemas)[Channel]>

const ReadinessValueSchema = z.enum(['ready', 'initializing', 'missing', 'unavailable', 'error', 'closed'])
export const ReadinessSchema = z.object({
  room: ReadinessValueSchema,
  model: ReadinessValueSchema,
  rules: ReadinessValueSchema,
  wallet: ReadinessValueSchema,
  rpc: ReadinessValueSchema
}).strict()

export const RendererEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('readiness'),
    fixtureId: IdentifierSchema,
    status: ReadinessValueSchema
  }).strict(),
  z.object({
    type: z.literal('snapshot-changed'),
    fixtureId: IdentifierSchema,
    eventCount: z.number().int().nonnegative().max(1_000_000)
  }).strict()
])

export const SubscriptionAckSchema = z.object({
  subscriptionId: IdentifierSchema
}).strict()

const PublicEventSchema = z.object({
  eventId: IdentifierSchema,
  writerRole: MatchRoleSchema,
  lamportTime: z.number().int().nonnegative(),
  eventType: z.enum([
    'fixtureCreated', 'fixtureFunded', 'kickoff', 'fullTime', 'goal', 'yellowCard', 'redCard',
    'substitution', 'incident', 'correction', 'correctionRequest', 'reportProposal', 'reportAcceptance',
    'reportDispute', 'disputeResolution', 'settlementReceipt', 'organizerRefundReceipt', 'disputeTimeoutReceipt'
  ]),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string().min(1).max(64)
}).strict()

export const CommandNameSchema = z.enum([
  'fundFixture',
  'proposeReport',
  'acceptReport:home',
  'acceptReport:away',
  'openDispute:home',
  'openDispute:away',
  'resolveDispute:PAY_REFEREE',
  'resolveDispute:REFUND_ORGANIZER',
  'refundFixture',
  'finalizeDisputeTimeout',
  'settleFixture'
])

export type CommandName = z.infer<typeof CommandNameSchema>

const DisableReasonSchema = z.enum([
  'NO_FIXTURE', 'CONNECTING', 'OFFLINE_UNSYNCED', 'NOT_CONVERGED', 'STALE_SNAPSHOT', 'WRONG_ROLE',
  'TRANSACTION_ACTIVE', 'WALLET_UNAVAILABLE', 'RPC_UNAVAILABLE', 'TEST_FUNDS_REQUIRED',
  'INVALID_CANONICAL_STATE', 'REPORT_REQUIRED', 'REPORT_STALE', 'APPROVAL_ALREADY_RECORDED',
  'DISPUTE_OPEN', 'WINDOW_CLOSED', 'TERMINAL'
])

const TransactionReviewSchema = z.object({
  kind: z.literal('transaction'),
  role: MatchRoleSchema,
  fixtureId: IdentifierSchema,
  chainId: z.literal(11_155_111),
  chainName: z.literal('Sepolia'),
  contractAddress: AddressSchema,
  recipientAddress: AddressSchema,
  assetAddress: AddressSchema,
  amountUnits: DecimalUnitsSchema,
  maxNetworkFeeUnits: DecimalUnitsSchema
}).strict()

const SignatureReviewSchema = z.object({
  kind: z.literal('signature'),
  role: z.enum(['homeCaptain', 'awayCaptain']),
  fixtureId: IdentifierSchema,
  chainId: z.literal(11_155_111),
  contractAddress: AddressSchema,
  reportHash: HashSchema,
  nonce: DecimalUnitsSchema,
  deadline: DecimalUnitsSchema
}).strict()

export const CommandCapabilitySchema = z.discriminatedUnion('allowed', [
  z.object({ allowed: z.literal(false), reason: DisableReasonSchema }).strict(),
  z.object({
    allowed: z.literal(true),
    review: z.union([TransactionReviewSchema, SignatureReviewSchema]).nullable()
  }).strict()
])

export const WorkspaceSnapshotSchema = z.object({
  fixture: z.object({
    fixtureId: IdentifierSchema,
    homeTeamName: z.string().trim().min(1).max(120),
    awayTeamName: z.string().trim().min(1).max(120),
    refereeFeeUnits: DecimalUnitsSchema,
    localRole: MatchRoleSchema
  }).strict(),
  canonical: z.object({
    eventCount: z.number().int().nonnegative(),
    quarantineCount: z.number().int().nonnegative(),
    score: z.object({ home: z.number().int().nonnegative(), away: z.number().int().nonnegative() }).strict(),
    created: z.boolean(),
    funded: z.boolean(),
    kickoffEventId: IdentifierSchema.nullable(),
    fullTimeEventId: IdentifierSchema.nullable(),
    canonicalReportHash: HashSchema.nullable(),
    proposedReportHash: HashSchema.nullable(),
    currentContentRevisionHash: HashSchema,
    proposedContentRevisionHash: HashSchema.nullable(),
    reportAcceptances: z.object({ home: HashSchema.nullable(), away: HashSchema.nullable() }).strict(),
    unresolvedDisputes: z.array(z.object({
      eventId: IdentifierSchema,
      raisedBy: z.enum(['home', 'away']),
      reasonHash: HashSchema
    }).strict()).max(32),
    disputeOutcome: z.object({
      reportHash: HashSchema,
      settlementApproved: z.boolean(),
      outcome: z.enum(['PAY_REFEREE', 'REFUND_ORGANIZER']),
      resolutionEventId: IdentifierSchema
    }).strict().nullable(),
    settlement: z.object({ eventId: IdentifierSchema, transactionHash: HashSchema }).strict().nullable()
  }).strict(),
  events: z.array(PublicEventSchema).max(1_000),
  sync: z.object({
    phase: z.enum(['connecting', 'offline-unsynced', 'online-unconverged', 'converged', 'closed']),
    convergenceHash: z.string().min(1).max(128).nullable(),
    peerAckCount: z.number().int().nonnegative(),
    localPendingEventCount: z.number().int().nonnegative()
  }).strict(),
  qvac: z.object({
    phase: z.enum(['absent', 'downloading', 'ready', 'error']),
    modelId: z.string().min(1).max(256).nullable(),
    progressPercent: z.number().min(0).max(100).nullable(),
    errorCode: z.string().max(80).nullable()
  }).strict(),
  wallet: z.object({
    phase: z.enum(['unavailable', 'initializing', 'needs-test-funds', 'ready']),
    address: AddressSchema.nullable(),
    chainId: z.literal(11_155_111),
    chainName: z.literal('Sepolia'),
    vaultAddress: AddressSchema,
    assetAddress: AddressSchema,
    nativeUnits: DecimalUnitsSchema.nullable(),
    tokenUnits: DecimalUnitsSchema.nullable(),
    hasTransactionGas: z.boolean(),
    hasFixtureTokens: z.boolean()
  }).strict(),
  transaction: z.object({
    command: z.enum([
      'fundFixture', 'proposeReport', 'openDispute', 'resolveDispute', 'refundFixture',
      'finalizeDisputeTimeout', 'settleFixture'
    ]).nullable(),
    phase: z.enum(['idle', 'submitting', 'pending', 'confirmed', 'reverted', 'unknown', 'cancelled']),
    transactionHash: HashSchema.nullable()
  }).strict(),
  proof: z.object({
    verifiedReceiptCount: z.number().int().nonnegative(),
    settlementReceiptVerified: z.boolean()
  }).strict(),
  capabilities: z.object({
    version: HashSchema,
    commands: z.record(CommandNameSchema, CommandCapabilitySchema)
  }).strict()
}).strict()

export type WorkspaceSnapshot = z.infer<typeof WorkspaceSnapshotSchema>

export const IncidentDraftSchema = z.object({
  eventType: z.enum(['incident', 'correction']),
  minute: z.number().int().min(0).max(150).nullable(),
  category: z.enum(['safety', 'discipline', 'procedure', 'medical', 'other']),
  summary: z.string().trim().min(1).max(500),
  people: z.array(z.string().trim().min(1).max(80)).max(12),
  ruleCardIds: z.array(z.string().min(1).max(80)).max(8),
  confidence: z.number().min(0).max(1),
  needsHumanReview: z.literal(true),
  source: z.literal('qvac-local'),
  modelId: z.string().min(1).max(256)
}).strict()

export type IncidentDraft = z.infer<typeof IncidentDraftSchema>

export const ActionResultSchema = z.object({
  state: z.enum(['submitted', 'pending', 'confirmed', 'reverted', 'unknown', 'cancelled']),
  hash: HashSchema.optional()
}).strict()

const ApprovalResultSchema = z.object({
  captain: z.enum(['home', 'away']),
  digest: HashSchema
}).strict()

const OpenDisputeResultSchema = ActionResultSchema.extend({ reportHash: HashSchema }).strict()
const RoleInviteSchema = z.object({
  fixtureId: IdentifierSchema,
  role: PublicRoleSchema,
  invite: z.string().min(1).max(8_192),
  expiresAt: z.iso.datetime({ offset: true })
}).strict()
const ExportProofResultSchema = z.discriminatedUnion('canceled', [
  z.object({ canceled: z.literal(true) }).strict(),
  z.object({
    canceled: z.literal(false),
    fileName: z.string().min(1).max(255),
    verifiedReceiptCount: z.number().int().nonnegative()
  }).strict()
])

const ReleasedSchema = z.object({ released: z.literal(true) }).strict()

export const ResponseSchemas = {
  [IPC_CHANNELS.createProfile]: RoleProfileSchema,
  [IPC_CHANNELS.getProfile]: RoleProfileSchema.nullable(),
  [IPC_CHANNELS.createFixture]: WorkspaceSnapshotSchema,
  [IPC_CHANNELS.createRoleInvite]: RoleInviteSchema,
  [IPC_CHANNELS.joinFixture]: WorkspaceSnapshotSchema,
  [IPC_CHANNELS.appendEvent]: WorkspaceSnapshotSchema,
  [IPC_CHANNELS.getSnapshot]: WorkspaceSnapshotSchema,
  [IPC_CHANNELS.draftIncident]: IncidentDraftSchema,
  [IPC_CHANNELS.proposeReport]: ActionResultSchema,
  [IPC_CHANNELS.acceptReport]: ApprovalResultSchema,
  [IPC_CHANNELS.openDispute]: OpenDisputeResultSchema,
  [IPC_CHANNELS.resolveDispute]: ActionResultSchema,
  [IPC_CHANNELS.refundFixture]: ActionResultSchema,
  [IPC_CHANNELS.finalizeDisputeTimeout]: ActionResultSchema,
  [IPC_CHANNELS.fundFixture]: ActionResultSchema,
  [IPC_CHANNELS.settleFixture]: ActionResultSchema,
  [IPC_CHANNELS.exportProof]: ExportProofResultSchema,
  [IPC_CHANNELS.subscribe]: SubscriptionAckSchema,
  [IPC_CHANNELS.releaseSubscription]: ReleasedSchema
} satisfies Record<CommandChannel, z.ZodType>

export type ResponseFor<Channel extends CommandChannel> = z.infer<(typeof ResponseSchemas)[Channel]>

export type RendererEvent = z.infer<typeof RendererEventSchema>

export const DESKTOP_ERROR_CODES = [
  'INVALID_IPC_PAYLOAD',
  'PROTECTED_STORAGE_UNAVAILABLE',
  'PROTECTED_STORAGE_PATH_INVALID',
  'PROTECTED_STORAGE_FAILED',
  'SERVICE_INITIALIZATION_FAILED',
  'SERVICE_CLOSE_TIMEOUT',
  'ROOM_UNAVAILABLE',
  'PROFILE_UNAVAILABLE',
  'AUTHORIZATION_FAILED',
  'MODEL_UNAVAILABLE',
  'RULES_UNAVAILABLE',
  'WALLET_UNAVAILABLE',
  'RPC_UNAVAILABLE',
  'PROOF_EXPORT_FAILED',
  'INTERNAL_ERROR'
] as const

export type DesktopErrorCode = (typeof DESKTOP_ERROR_CODES)[number]

const SAFE_MESSAGES: Record<DesktopErrorCode, string> = {
  INVALID_IPC_PAYLOAD: 'The request payload is invalid.',
  PROTECTED_STORAGE_UNAVAILABLE: 'Protected storage is unavailable.',
  PROTECTED_STORAGE_PATH_INVALID: 'The protected storage path is invalid.',
  PROTECTED_STORAGE_FAILED: 'Protected storage could not complete the operation.',
  SERVICE_INITIALIZATION_FAILED: 'Desktop services could not be initialized.',
  SERVICE_CLOSE_TIMEOUT: 'A desktop service did not close in time.',
  ROOM_UNAVAILABLE: 'Room is unavailable.',
  PROFILE_UNAVAILABLE: 'A local profile is unavailable.',
  AUTHORIZATION_FAILED: 'The operation is not authorized for this role.',
  MODEL_UNAVAILABLE: 'The local model is unavailable.',
  RULES_UNAVAILABLE: 'Local rule cards are unavailable.',
  WALLET_UNAVAILABLE: 'The wallet is unavailable.',
  RPC_UNAVAILABLE: 'The testnet RPC is unavailable.',
  PROOF_EXPORT_FAILED: 'The public proof could not be exported.',
  INTERNAL_ERROR: 'The operation could not be completed.'
}

export class DesktopError extends Error {
  readonly code: DesktopErrorCode
  readonly status?: string

  constructor(code: DesktopErrorCode, message = SAFE_MESSAGES[code], status?: string) {
    super(message)
    this.name = 'DesktopError'
    this.code = code
    if (status !== undefined) this.status = status
  }
}

const TEXT_ENCODER = new TextEncoder()

function inspectedByteLength(value: string): number {
  return TEXT_ENCODER.encode(value).byteLength
}

function isArrayIndexKey(key: string): boolean {
  return /^(?:0|[1-9][0-9]*)$/.test(key)
}

interface PlainDataLimits {
  readonly maxArrayLength: number
  readonly maxDepth: number
  readonly maxNodes: number
  readonly maxObjectKeys: number
  readonly maxStringBytes: number
  readonly maxTotalBytes: number
}

const DEFAULT_PLAIN_DATA_LIMITS: PlainDataLimits = {
  maxArrayLength: 128,
  maxDepth: 10,
  maxNodes: 2_048,
  maxObjectKeys: 256,
  maxStringBytes: 8_192,
  maxTotalBytes: 131_072
}

const WORKSPACE_RESPONSE_LIMITS: PlainDataLimits = {
  maxArrayLength: 1_000,
  maxDepth: 10,
  maxNodes: 262_144,
  maxObjectKeys: 256,
  maxStringBytes: 8_192,
  maxTotalBytes: 8 * 1_024 * 1_024
}

const WORKSPACE_RESPONSE_CHANNELS = new Set<CommandChannel>([
  IPC_CHANNELS.createFixture,
  IPC_CHANNELS.joinFixture,
  IPC_CHANNELS.appendEvent,
  IPC_CHANNELS.getSnapshot
])

function isPlainData(value: unknown, limits: PlainDataLimits = DEFAULT_PLAIN_DATA_LIMITS): boolean {
  const activeAncestors = new Set<object>()
  const queue: Array<
    | { readonly kind: 'enter'; readonly value: unknown; readonly depth: number }
    | { readonly kind: 'leave'; readonly value: object }
  > = [{ kind: 'enter', value, depth: 0 }]
  let totalBytes = 0
  let totalNodes = 0

  while (queue.length > 0) {
    const current = queue.pop()!
    if (current.kind === 'leave') {
      activeAncestors.delete(current.value)
      continue
    }
    totalNodes += 1
    if (totalNodes > limits.maxNodes || current.depth > limits.maxDepth) return false

    const entry = current.value
    if (entry === null || typeof entry === 'boolean') continue
    if (typeof entry === 'number') {
      if (!Number.isFinite(entry)) return false
      totalBytes += 8
      if (totalBytes > limits.maxTotalBytes) return false
      continue
    }
    if (typeof entry === 'string') {
      const size = inspectedByteLength(entry)
      if (size > limits.maxStringBytes) return false
      totalBytes += size
      if (totalBytes > limits.maxTotalBytes) return false
      continue
    }
    if (typeof entry !== 'object') return false
    if (activeAncestors.has(entry)) return false
    activeAncestors.add(entry)
    queue.push({ kind: 'leave', value: entry })

    const prototype = Object.getPrototypeOf(entry)
    if (prototype !== Object.prototype && prototype !== null && prototype !== Array.prototype) return false
    const descriptors = Object.getOwnPropertyDescriptors(entry)
    const keys = Reflect.ownKeys(descriptors)
    if (keys.some((key) => typeof key !== 'string')) return false

    if (Array.isArray(entry)) {
      if (entry.length > limits.maxArrayLength || keys.length > limits.maxArrayLength + 1) return false
      for (const key of keys) {
        if (typeof key !== 'string') return false
        if (key === 'length') continue
        if (key === '__proto__' || key === 'constructor' || key === 'prototype' || !isArrayIndexKey(key)) return false
        const descriptor = descriptors[key]
        if (descriptor === undefined || 'get' in descriptor || 'set' in descriptor) return false
        queue.push({ kind: 'enter', value: descriptor.value, depth: current.depth + 1 })
      }
      continue
    }

    if (keys.length > limits.maxObjectKeys) return false
    for (const key of keys) {
      if (typeof key !== 'string') return false
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return false
      totalBytes += inspectedByteLength(key)
      if (totalBytes > limits.maxTotalBytes) return false
      const descriptor = descriptors[key]
      if (descriptor === undefined || 'get' in descriptor || 'set' in descriptor) return false
      queue.push({ kind: 'enter', value: descriptor.value, depth: current.depth + 1 })
    }
  }

  return true
}

export function parseIpcRequest<Channel extends CommandChannel>(channel: Channel, payload: unknown): RequestFor<Channel> {
  if (!isPlainData(payload) || Array.isArray(payload) || payload === null) {
    throw new DesktopError('INVALID_IPC_PAYLOAD')
  }
  const result = RequestSchemas[channel].safeParse(payload)
  if (!result.success) throw new DesktopError('INVALID_IPC_PAYLOAD')
  return result.data as RequestFor<Channel>
}

export function parseIpcResponse<Channel extends CommandChannel>(channel: Channel, value: unknown): ResponseFor<Channel> {
  const limits = WORKSPACE_RESPONSE_CHANNELS.has(channel) ? WORKSPACE_RESPONSE_LIMITS : DEFAULT_PLAIN_DATA_LIMITS
  if (!isPlainData(value, limits)) throw new DesktopError('INTERNAL_ERROR')
  const result = ResponseSchemas[channel].safeParse(value)
  if (!result.success) throw new DesktopError('INTERNAL_ERROR')
  return result.data as ResponseFor<Channel>
}

export interface PublicError {
  readonly code: DesktopErrorCode
  readonly message: string
  readonly status?: string
}

export function sanitizeError(error: unknown): PublicError {
  if (error instanceof DesktopError && DESKTOP_ERROR_CODES.includes(error.code)) {
    return Object.freeze({
      code: error.code,
      message: SAFE_MESSAGES[error.code],
      ...(error.status === undefined ? {} : { status: error.status.slice(0, 40) })
    })
  }
  const nativeCode = typeof error === 'object' && error !== null && 'code' in error &&
    typeof (error as { readonly code?: unknown }).code === 'string'
    ? (error as { readonly code: string }).code
    : ''
  if (nativeCode.startsWith('QVAC_RULE')) {
    return Object.freeze({ code: 'RULES_UNAVAILABLE', message: SAFE_MESSAGES.RULES_UNAVAILABLE })
  }
  if (nativeCode.startsWith('QVAC_')) {
    return Object.freeze({ code: 'MODEL_UNAVAILABLE', message: SAFE_MESSAGES.MODEL_UNAVAILABLE })
  }
  if (nativeCode.includes('RPC') || nativeCode === 'NETWORK_MISMATCH') {
    return Object.freeze({ code: 'RPC_UNAVAILABLE', message: SAFE_MESSAGES.RPC_UNAVAILABLE })
  }
  if (nativeCode.startsWith('INVITE_') || nativeCode.startsWith('ROOM_') ||
    nativeCode.startsWith('P2P_') || nativeCode.includes('CONVERGENCE')) {
    return Object.freeze({ code: 'ROOM_UNAVAILABLE', message: SAFE_MESSAGES.ROOM_UNAVAILABLE })
  }
  if (nativeCode === 'ROLE_FORBIDDEN' || nativeCode === 'WRITER_KEY_MISMATCH') {
    return Object.freeze({ code: 'AUTHORIZATION_FAILED', message: SAFE_MESSAGES.AUTHORIZATION_FAILED })
  }
  if (nativeCode !== '') {
    return Object.freeze({ code: 'WALLET_UNAVAILABLE', message: SAFE_MESSAGES.WALLET_UNAVAILABLE })
  }
  return Object.freeze({ code: 'INTERNAL_ERROR', message: SAFE_MESSAGES.INTERNAL_ERROR })
}

export type IpcResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: PublicError }

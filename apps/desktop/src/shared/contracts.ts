import { MatchRoleSchema } from '@matchseal/domain'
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
  [IPC_CHANNELS.proposeReport]: z.object({
    fixtureId: IdentifierSchema,
    reportHash: HashSchema,
    contentRevisionHash: HashSchema
  }).strict(),
  [IPC_CHANNELS.acceptReport]: z.object({
    fixtureId: IdentifierSchema,
    captain: z.enum(['home', 'away']),
    reportHash: HashSchema,
    nonce: DecimalUnitsSchema,
    deadline: DecimalUnitsSchema
  }).strict(),
  [IPC_CHANNELS.openDispute]: z.object({
    fixtureId: IdentifierSchema,
    captain: z.enum(['home', 'away']),
    reportHash: HashSchema,
    reason: BoundedTextSchema
  }).strict(),
  [IPC_CHANNELS.resolveDispute]: z.object({
    fixtureId: IdentifierSchema,
    outcome: z.enum(['PAY_REFEREE', 'REFUND_ORGANIZER']),
    reason: BoundedTextSchema
  }).strict(),
  [IPC_CHANNELS.refundFixture]: FixtureIdSchema,
  [IPC_CHANNELS.finalizeDisputeTimeout]: FixtureIdSchema,
  [IPC_CHANNELS.fundFixture]: FixtureIdSchema,
  [IPC_CHANNELS.settleFixture]: FixtureIdSchema,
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

function isPlainData(value: unknown): boolean {
  const seen = new Set<object>()
  const queue: Array<{ readonly value: unknown; readonly depth: number }> = [{ value, depth: 0 }]
  let totalBytes = 0
  let totalNodes = 0

  while (queue.length > 0) {
    const current = queue.pop()!
    totalNodes += 1
    if (totalNodes > 2_048 || current.depth > 10) return false

    const entry = current.value
    if (entry === null || typeof entry === 'boolean') continue
    if (typeof entry === 'number') {
      if (!Number.isFinite(entry)) return false
      totalBytes += 8
      continue
    }
    if (typeof entry === 'string') {
      const size = inspectedByteLength(entry)
      if (size > 8_192) return false
      totalBytes += size
      if (totalBytes > 131_072) return false
      continue
    }
    if (typeof entry !== 'object') return false
    if (seen.has(entry)) return false
    seen.add(entry)

    const prototype = Object.getPrototypeOf(entry)
    if (prototype !== Object.prototype && prototype !== null && prototype !== Array.prototype) return false
    const descriptors = Object.getOwnPropertyDescriptors(entry)
    const keys = Reflect.ownKeys(descriptors)
    if (keys.length > 256 || keys.some((key) => typeof key !== 'string')) return false

    if (Array.isArray(entry)) {
      if (entry.length > 128) return false
      for (const key of keys) {
        if (typeof key !== 'string') return false
        if (key === 'length') continue
        if (key === '__proto__' || key === 'constructor' || key === 'prototype' || !isArrayIndexKey(key)) return false
        const descriptor = descriptors[key]
        if (descriptor === undefined || 'get' in descriptor || 'set' in descriptor) return false
        queue.push({ value: descriptor.value, depth: current.depth + 1 })
      }
      continue
    }

    for (const key of keys) {
      if (typeof key !== 'string') return false
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return false
      totalBytes += inspectedByteLength(key)
      if (totalBytes > 131_072) return false
      const descriptor = descriptors[key]
      if (descriptor === undefined || 'get' in descriptor || 'set' in descriptor) return false
      queue.push({ value: descriptor.value, depth: current.depth + 1 })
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

import { MatchEventSchema } from '@matchseal/domain'
import { z } from 'zod'

export const IPC_CHANNELS = {
  createFixture: 'matchseal:create-fixture',
  joinFixture: 'matchseal:join-fixture',
  appendEvent: 'matchseal:append-event',
  getSnapshot: 'matchseal:get-snapshot',
  draftIncident: 'matchseal:draft-incident',
  proposeReport: 'matchseal:propose-report',
  acceptReport: 'matchseal:accept-report',
  fundFixture: 'matchseal:fund-fixture',
  settleFixture: 'matchseal:settle-fixture',
  exportProof: 'matchseal:export-proof',
  subscribe: 'matchseal:subscribe',
  event: 'matchseal:event'
} as const

export type CommandChannel = Exclude<(typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS], 'matchseal:event'>

const IdentifierSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
const BoundedTextSchema = z.string().trim().min(1).max(4_000)
const DecimalUnitsSchema = z.string().regex(/^(?:0|[1-9][0-9]{0,77})$/)
const HashSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/)

const FixtureIdSchema = z.object({ fixtureId: IdentifierSchema }).strict()

export const RequestSchemas = {
  [IPC_CHANNELS.createFixture]: z.object({
    fixtureId: IdentifierSchema,
    homeTeamName: z.string().trim().min(1).max(120),
    awayTeamName: z.string().trim().min(1).max(120),
    refereeFeeUnits: DecimalUnitsSchema
  }).strict(),
  [IPC_CHANNELS.joinFixture]: z.object({
    fixtureId: IdentifierSchema,
    invite: z.string().min(1).max(8_192),
    role: z.enum(['referee', 'homeCaptain', 'awayCaptain'])
  }).strict(),
  [IPC_CHANNELS.appendEvent]: z.object({ fixtureId: IdentifierSchema, event: MatchEventSchema }).strict(),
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
  [IPC_CHANNELS.fundFixture]: FixtureIdSchema,
  [IPC_CHANNELS.settleFixture]: FixtureIdSchema,
  [IPC_CHANNELS.exportProof]: FixtureIdSchema,
  [IPC_CHANNELS.subscribe]: z.object({}).strict()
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

export type RendererEvent = z.infer<typeof RendererEventSchema>

export const DESKTOP_ERROR_CODES = [
  'INVALID_IPC_PAYLOAD',
  'PROTECTED_STORAGE_UNAVAILABLE',
  'PROTECTED_STORAGE_PATH_INVALID',
  'PROTECTED_STORAGE_FAILED',
  'SERVICE_INITIALIZATION_FAILED',
  'SERVICE_CLOSE_TIMEOUT',
  'ROOM_UNAVAILABLE',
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

function isPlainData(value: unknown, depth = 0): boolean {
  if (depth > 12) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object') return false
  if (Array.isArray(value)) return value.length <= 1_000 && value.every((item) => isPlainData(item, depth + 1))
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  const keys = Object.keys(value)
  if (keys.length > 100 || keys.some((key) => key === '__proto__' || key === 'constructor' || key === 'prototype')) return false
  return keys.every((key) => isPlainData((value as Record<string, unknown>)[key], depth + 1))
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
    return {
      code: error.code,
      message: SAFE_MESSAGES[error.code],
      ...(error.status === undefined ? {} : { status: error.status.slice(0, 40) })
    }
  }
  const nativeCode = typeof error === 'object' && error !== null && 'code' in error &&
    typeof (error as { readonly code?: unknown }).code === 'string'
    ? (error as { readonly code: string }).code
    : ''
  if (nativeCode.startsWith('QVAC_RULE')) {
    return { code: 'RULES_UNAVAILABLE', message: SAFE_MESSAGES.RULES_UNAVAILABLE }
  }
  if (nativeCode.startsWith('QVAC_')) {
    return { code: 'MODEL_UNAVAILABLE', message: SAFE_MESSAGES.MODEL_UNAVAILABLE }
  }
  if (nativeCode.includes('RPC') || nativeCode === 'NETWORK_MISMATCH') {
    return { code: 'RPC_UNAVAILABLE', message: SAFE_MESSAGES.RPC_UNAVAILABLE }
  }
  if (nativeCode.startsWith('INVITE_') || nativeCode.startsWith('ROOM_') ||
    nativeCode.startsWith('P2P_') || nativeCode.includes('CONVERGENCE')) {
    return { code: 'ROOM_UNAVAILABLE', message: SAFE_MESSAGES.ROOM_UNAVAILABLE }
  }
  if (nativeCode !== '') {
    return { code: 'WALLET_UNAVAILABLE', message: SAFE_MESSAGES.WALLET_UNAVAILABLE }
  }
  return { code: 'INTERNAL_ERROR', message: SAFE_MESSAGES.INTERNAL_ERROR }
}

export type IpcResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: PublicError }

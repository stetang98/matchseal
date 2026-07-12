import { Buffer } from 'node:buffer'
import { createHmac } from 'node:crypto'
import { FixtureSchema, MatchRoleSchema, canonicalBytes, type Fixture, type MatchRole } from '@matchseal/domain'
import { z } from 'zod'
import {
  constantTimeEqual,
  signCanonicalValue,
  verifyCanonicalValue,
  type SigningIdentity
} from './crypto.js'
import { isBoundedJson } from './safe.js'

const HexKeySchema = z.string().regex(/^[0-9a-f]{64}$/)
const SerializedFixtureSchema = z.object({
  fixtureId: z.string().min(1),
  homeTeamName: z.string().min(1),
  awayTeamName: z.string().min(1),
  organizerPublicKey: z.string().min(1),
  refereePublicKey: z.string().min(1),
  homeCaptainPublicKey: z.string().min(1),
  awayCaptainPublicKey: z.string().min(1),
  refereeFeeUnits: z.string().regex(/^(0|[1-9]\d*)$/)
}).strict()
const InvitePayloadSchema = z.object({
  version: z.literal(1),
  bootstrapKey: HexKeySchema,
  bootstrapNodes: z.array(z.string().min(1)).max(8),
  hostPeerKey: HexKeySchema.nullable(),
  expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  fixture: SerializedFixtureSchema,
  nonce: z.string().min(1).max(128).regex(/^[\x21-\x7e]+$/),
  role: MatchRoleSchema
}).strict()

export interface CreateInviteOptions {
  readonly bootstrapKey: string
  readonly bootstrapNodes?: readonly string[]
  readonly hostPeerKey?: string | null
  readonly capabilitySecret: Uint8Array
  readonly expiresAt: number
  readonly fixture: Fixture
  readonly nonce: string
  readonly role: MatchRole
}

export interface OpenInviteOptions {
  readonly capabilitySecret: Uint8Array
  readonly expectedFixtureId: string
  readonly expectedRole: MatchRole
  readonly now?: number
}

export interface OpenedInvite {
  readonly version: 1
  readonly bootstrapKey: string
  readonly bootstrapNodes: readonly string[]
  readonly hostPeerKey: string | null
  readonly expiresAt: number
  readonly fixture: Fixture
  readonly nonce: string
  readonly role: MatchRole
}

function serializedFixture(fixture: Fixture) {
  const parsed = FixtureSchema.parse(fixture)
  return { ...parsed, refereeFeeUnits: parsed.refereeFeeUnits.toString(10) }
}

function inviteMac(payloadBytes: Uint8Array, secret: Uint8Array): Buffer {
  if (secret.byteLength < 32) throw new InviteError('INVITE_SECRET_INVALID')
  return createHmac('sha256', secret).update(payloadBytes).digest()
}

export function createInvite(options: CreateInviteOptions): string {
  const payload = InvitePayloadSchema.parse({
    version: 1,
    bootstrapKey: options.bootstrapKey,
    bootstrapNodes: options.bootstrapNodes ?? [],
    hostPeerKey: options.hostPeerKey ?? null,
    expiresAt: options.expiresAt,
    fixture: serializedFixture(options.fixture),
    nonce: options.nonce,
    role: options.role
  })
  const payloadBytes = canonicalBytes(payload)
  return `${Buffer.from(payloadBytes).toString('base64url')}.${inviteMac(payloadBytes, options.capabilitySecret).toString('base64url')}`
}

export function openInvite(token: string, options: OpenInviteOptions): OpenedInvite {
  const [encodedPayload, encodedMac, extra] = token.split('.')
  if (encodedPayload === undefined || encodedMac === undefined || extra !== undefined) {
    throw new InviteError('INVITE_INTEGRITY')
  }

  try {
    const payloadBytes = Buffer.from(encodedPayload, 'base64url')
    const suppliedMac = Buffer.from(encodedMac, 'base64url')
    if (!constantTimeEqual(suppliedMac, inviteMac(payloadBytes, options.capabilitySecret))) {
      throw new InviteError('INVITE_INTEGRITY')
    }
    const payload = InvitePayloadSchema.parse(JSON.parse(payloadBytes.toString('utf8')))
    if (payload.fixture.fixtureId !== options.expectedFixtureId) {
      throw new InviteError('INVITE_FIXTURE_MISMATCH')
    }
    if (payload.role !== options.expectedRole) throw new InviteError('INVITE_ROLE_MISMATCH')
    if ((options.now ?? Date.now()) > payload.expiresAt) throw new InviteError('INVITE_EXPIRED')
    return {
      ...payload,
      fixture: FixtureSchema.parse({
        ...payload.fixture,
        refereeFeeUnits: BigInt(payload.fixture.refereeFeeUnits)
      })
    }
  } catch (error) {
    if (error instanceof InviteError) throw error
    throw new InviteError('INVITE_INTEGRITY')
  }
}

export function readInvite(token: string): Omit<OpenedInvite, 'fixture'> & { readonly fixture: Fixture } {
  const [encodedPayload, encodedMac, extra] = token.split('.')
  if (encodedPayload === undefined || encodedMac === undefined || extra !== undefined) {
    throw new InviteError('INVITE_FORMAT')
  }
  try {
    const payload = InvitePayloadSchema.parse(JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')))
    return {
      ...payload,
      fixture: FixtureSchema.parse({
        ...payload.fixture,
        refereeFeeUnits: BigInt(payload.fixture.refereeFeeUnits)
      })
    }
  } catch {
    throw new InviteError('INVITE_FORMAT')
  }
}

export class InviteError extends Error {
  readonly code: string

  constructor(code: string) {
    super(code)
    this.name = 'InviteError'
    this.code = code
  }
}

export interface AdmissionRequest {
  readonly version: 1
  readonly invitePayload: string
  readonly inviteProof: string
  readonly nonce: string
  readonly role: MatchRole
  readonly signingPublicKey: string
  readonly writerKey: string
  readonly writerProof: string
}

export const AdmissionRequestSchema = z.object({
  version: z.literal(1),
  invitePayload: z.string().min(1).max(16_384).regex(/^[A-Za-z0-9_-]+$/),
  inviteProof: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
  nonce: z.string().min(1).max(128).regex(/^[\x21-\x7e]+$/),
  role: MatchRoleSchema,
  signingPublicKey: z.string().regex(/^0x[0-9a-fA-F]{88}$/),
  writerKey: HexKeySchema,
  writerProof: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/)
}).strict()

export function parseAdmissionRequest(value: unknown): AdmissionRequest | null {
  if (!isBoundedJson(value)) return null
  try {
    const parsed = AdmissionRequestSchema.safeParse(value)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function admissionClaims(request: Omit<AdmissionRequest, 'writerProof'>) {
  return {
    version: request.version,
    invitePayload: request.invitePayload,
    inviteProof: request.inviteProof,
    nonce: request.nonce,
    role: request.role,
    signingPublicKey: request.signingPublicKey,
    writerKey: request.writerKey
  }
}

export function createAdmissionRequest(
  token: string,
  writerKey: string,
  identity: SigningIdentity
): AdmissionRequest {
  const [invitePayload, inviteMac, extra] = token.split('.')
  if (invitePayload === undefined || inviteMac === undefined || extra !== undefined) {
    throw new InviteError('INVITE_FORMAT')
  }
  const opened = readInvite(token)
  const unsigned = {
    version: 1 as const,
    invitePayload,
    inviteProof: createHmac('sha256', Buffer.from(inviteMac, 'base64url'))
      .update(canonicalBytes({ writerKey, signingPublicKey: identity.publicKey, role: opened.role, nonce: opened.nonce }))
      .digest('base64url'),
    nonce: opened.nonce,
    role: opened.role,
    signingPublicKey: identity.publicKey,
    writerKey
  }
  return { ...unsigned, writerProof: signCanonicalValue(unsigned, identity) }
}

export function verifyAdmissionRequestIdentity(value: unknown): boolean {
  const request = parseAdmissionRequest(value)
  return request !== null && verifyCanonicalValue(admissionClaims(request), request.writerProof, request.signingPublicKey)
}

export function verifyAdmissionRequest(
  value: unknown,
  options: OpenInviteOptions
): OpenedInvite {
  const request = parseAdmissionRequest(value)
  if (request === null) throw new InviteError('ADMISSION_FORMAT')
  const payloadBytes = Buffer.from(request.invitePayload, 'base64url')
  const expectedMac = inviteMac(payloadBytes, options.capabilitySecret)
  const expectedProof = createHmac('sha256', expectedMac)
    .update(canonicalBytes({
      writerKey: request.writerKey,
      signingPublicKey: request.signingPublicKey,
      role: request.role,
      nonce: request.nonce
    }))
    .digest()
  if (!constantTimeEqual(Buffer.from(request.inviteProof, 'base64url'), expectedProof)) {
    throw new InviteError('INVITE_PROOF_INVALID')
  }
  const token = `${request.invitePayload}.${expectedMac.toString('base64url')}`
  const opened = openInvite(token, options)
  if (opened.nonce !== request.nonce || opened.role !== request.role) {
    throw new InviteError('INVITE_PROOF_INVALID')
  }
  if (!verifyAdmissionRequestIdentity(request)) throw new InviteError('WRITER_PROOF_INVALID')
  return opened
}

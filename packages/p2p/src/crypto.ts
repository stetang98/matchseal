import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  timingSafeEqual,
  verify
} from 'node:crypto'
import { Buffer } from 'node:buffer'
import { MatchEventSchema, canonicalBytes, normalizeSignerIdentity, type MatchEvent } from '@matchseal/domain'

const Base64UrlSchema = /^[A-Za-z0-9_-]+$/

export interface SigningIdentity {
  readonly publicKey: string
  readonly privateKey: string
}

export function createSigningIdentity(): SigningIdentity {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    publicKey: `0x${publicKey.export({ format: 'der', type: 'spki' }).toString('hex')}`,
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
  }
}

export function eventSigningBytes(event: MatchEvent | (Omit<MatchEvent, 'signature'> & { signature?: string })): Uint8Array {
  const { signature: _signature, ...unsigned } = event
  return canonicalBytes(unsigned)
}

export function signEvent(event: Omit<MatchEvent, 'signature'>, identity: SigningIdentity): MatchEvent {
  if (normalizeSignerIdentity(event.writerPublicKey) !== normalizeSignerIdentity(identity.publicKey)) {
    throw new EventSignatureError('SIGNER_KEY_MISMATCH')
  }
  const privateKey = createPrivateKey({
    key: Buffer.from(identity.privateKey, 'base64url'),
    format: 'der',
    type: 'pkcs8'
  })
  return MatchEventSchema.parse({
    ...event,
    signature: sign(null, eventSigningBytes(event), privateKey).toString('base64url')
  })
}

export function verifyEventSignature(event: MatchEvent): boolean {
  try {
    const parsed = MatchEventSchema.parse(event)
    const publicKeyBytes = Buffer.from(parsed.writerPublicKey.replace(/^0[xX]/, ''), 'hex')
    const signatureBytes = Base64UrlSchema.test(parsed.signature)
      ? Buffer.from(parsed.signature, 'base64url')
      : Buffer.alloc(0)
    if (publicKeyBytes.length === 0 || signatureBytes.length !== 64) return false
    const publicKey = createPublicKey({ key: publicKeyBytes, format: 'der', type: 'spki' })
    return verify(null, eventSigningBytes(parsed), publicKey, signatureBytes)
  } catch {
    return false
  }
}

export function signCanonicalValue(value: unknown, identity: SigningIdentity): string {
  const privateKey = createPrivateKey({
    key: Buffer.from(identity.privateKey, 'base64url'),
    format: 'der',
    type: 'pkcs8'
  })
  return sign(null, canonicalBytes(value), privateKey).toString('base64url')
}

export function verifyCanonicalValue(value: unknown, signature: string, publicKeyHex: string): boolean {
  try {
    const publicKeyBytes = Buffer.from(publicKeyHex.replace(/^0[xX]/, ''), 'hex')
    const signatureBytes = Base64UrlSchema.test(signature) ? Buffer.from(signature, 'base64url') : Buffer.alloc(0)
    if (publicKeyBytes.length === 0 || signatureBytes.length !== 64) return false
    const publicKey = createPublicKey({ key: publicKeyBytes, format: 'der', type: 'spki' })
    return verify(null, canonicalBytes(value), publicKey, signatureBytes)
  } catch {
    return false
  }
}

export function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && timingSafeEqual(left, right)
}

export class EventSignatureError extends Error {
  readonly code: string

  constructor(code: string) {
    super(code)
    this.name = 'EventSignatureError'
    this.code = code
  }
}

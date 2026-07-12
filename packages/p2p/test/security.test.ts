import { describe, expect, it } from 'vitest'
import type { Fixture, MatchEvent } from '@matchseal/domain'
import {
  InviteError,
  createInvite,
  createSigningIdentity,
  eventSigningBytes,
  openInvite,
  signEvent,
  verifyEventSignature
} from '../src/index.js'

function fixture(publicKey: string): Fixture {
  return {
    fixtureId: 'fixture-security',
    homeTeamName: 'Home',
    awayTeamName: 'Away',
    organizerPublicKey: publicKey,
    refereePublicKey: 'referee-key',
    homeCaptainPublicKey: 'home-key',
    awayCaptainPublicKey: 'away-key',
    refereeFeeUnits: 1n
  }
}

function unsignedEvent(writerPublicKey: string): Omit<MatchEvent, 'signature'> {
  return {
    eventId: 'event-security',
    fixtureId: 'fixture-security',
    writerPublicKey,
    writerRole: 'organizer',
    lamportTime: 0,
    previousEventHash: null,
    createdAt: '2026-07-12T00:00:00.000Z',
    eventType: 'fixtureCreated',
    payload: { configurationHash: 'configuration-hash' }
  }
}

describe('event authenticity', () => {
  it('signs stable canonical event bytes and verifies the detached Ed25519 signature', () => {
    const identity = createSigningIdentity()
    const event = signEvent(unsignedEvent(identity.publicKey), identity)

    expect(eventSigningBytes(event)).toEqual(eventSigningBytes({ ...event, signature: 'changed' }))
    expect(verifyEventSignature(event)).toBe(true)
    expect(verifyEventSignature({ ...event, eventId: 'altered' })).toBe(false)
    expect(identity.signingMaterial).not.toBe(identity.publicKey)
  })
})

describe('room invitations', () => {
  it('binds an integrity-protected invite to one fixture, role, expiry, nonce, and writer identity', () => {
    const host = createSigningIdentity()
    const secret = Buffer.alloc(32, 7)
    const token = createInvite({
      bootstrapKey: 'ab'.repeat(32),
      capabilitySecret: secret,
      expiresAt: 2_000,
      fixture: fixture(host.publicKey),
      nonce: 'nonce-1',
      role: 'organizer'
    })

    const opened = openInvite(token, {
      capabilitySecret: secret,
      expectedFixtureId: 'fixture-security',
      expectedRole: 'organizer',
      now: 1_000
    })

    expect(opened.version).toBe(1)
    expect(opened.nonce).toBe('nonce-1')
    expect(opened.bootstrapKey).toBe('ab'.repeat(32))
    const publicJson = JSON.stringify(opened, (_key, value) => typeof value === 'bigint' ? value.toString(10) : value)
    expect(publicJson).not.toContain(secret.toString('hex'))
    expect(publicJson).not.toContain(host.signingMaterial)
  })

  it.each([
    ['expired', { now: 2_001 }, 'INVITE_EXPIRED'],
    ['wrong fixture', { expectedFixtureId: 'other' }, 'INVITE_FIXTURE_MISMATCH'],
    ['wrong role', { expectedRole: 'referee' as const }, 'INVITE_ROLE_MISMATCH']
  ])('rejects %s invites with a stable code', (_name, override, code) => {
    const secret = Buffer.alloc(32, 9)
    const host = createSigningIdentity()
    const token = createInvite({
      bootstrapKey: 'cd'.repeat(32),
      capabilitySecret: secret,
      expiresAt: 2_000,
      fixture: fixture(host.publicKey),
      nonce: 'nonce-2',
      role: 'organizer'
    })

    expect(() => openInvite(token, {
      capabilitySecret: secret,
      expectedFixtureId: 'fixture-security',
      expectedRole: 'organizer',
      now: 1_000,
      ...override
    })).toThrowError(expect.objectContaining<Partial<InviteError>>({ code }))
  })

  it('rejects altered invite bytes without exposing the capability secret', () => {
    const secret = Buffer.alloc(32, 11)
    const host = createSigningIdentity()
    const token = createInvite({
      bootstrapKey: 'ef'.repeat(32),
      capabilitySecret: secret,
      expiresAt: 2_000,
      fixture: fixture(host.publicKey),
      nonce: 'nonce-3',
      role: 'organizer'
    })
    const [payload, mac] = token.split('.')
    const alteredMac = `${mac?.[0] === 'A' ? 'B' : 'A'}${mac?.slice(1)}`
    const altered = `${payload}.${alteredMac}`

    try {
      openInvite(altered, {
        capabilitySecret: secret,
        expectedFixtureId: 'fixture-security',
        expectedRole: 'organizer',
        now: 1_000
      })
      expect.fail('expected invite verification to fail')
    } catch (error) {
      expect(error).toMatchObject({ code: 'INVITE_INTEGRITY' })
      expect(String(error)).not.toContain(secret.toString('hex'))
    }
  })
})

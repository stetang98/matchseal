import { describe, expect, it } from 'vitest'

import {
  IPC_CHANNELS,
  parseIpcRequest,
  parseIpcResponse
} from '../src/shared/contracts.js'
import { fixtureSnapshot } from '../src/renderer/src/test/fixtureBridge.js'

const hash = `0x${'a'.repeat(64)}`

describe('typed desktop bridge contracts', () => {
  it('rejects report and approval security inputs supplied by the renderer', () => {
    expect(() => parseIpcRequest(IPC_CHANNELS.proposeReport, {
      fixtureId: 'fixture-1',
      reportHash: hash,
      contentRevisionHash: hash
    })).toThrowError(expect.objectContaining({ code: 'INVALID_IPC_PAYLOAD' }))
    expect(() => parseIpcRequest(IPC_CHANNELS.acceptReport, {
      fixtureId: 'fixture-1',
      captain: 'home',
      reportHash: hash,
      nonce: '0',
      deadline: '1'
    })).toThrowError(expect.objectContaining({ code: 'INVALID_IPC_PAYLOAD' }))
    expect(() => parseIpcRequest(IPC_CHANNELS.openDispute, {
      fixtureId: 'fixture-1',
      captain: 'away',
      reportHash: hash,
      reason: 'Review this report.'
    })).toThrowError(expect.objectContaining({ code: 'INVALID_IPC_PAYLOAD' }))

    expect(() => parseIpcRequest(IPC_CHANNELS.proposeReport, { fixtureId: 'fixture-1' }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_IPC_PAYLOAD' }))
    expect(parseIpcRequest(IPC_CHANNELS.proposeReport, { fixtureId: 'fixture-1', capabilityVersion: hash }))
      .toEqual({ fixtureId: 'fixture-1', capabilityVersion: hash })
    expect(parseIpcRequest(IPC_CHANNELS.acceptReport, { fixtureId: 'fixture-1', captain: 'home', capabilityVersion: hash }))
      .toEqual({ fixtureId: 'fixture-1', captain: 'home', capabilityVersion: hash })
    expect(parseIpcRequest(IPC_CHANNELS.openDispute, {
      fixtureId: 'fixture-1', captain: 'away', reason: 'Review this report.', capabilityVersion: hash
    })).toEqual({ fixtureId: 'fixture-1', captain: 'away', reason: 'Review this report.', capabilityVersion: hash })
  })

  it('strictly parses successful responses before they cross the bridge', () => {
    expect(parseIpcResponse(IPC_CHANNELS.createProfile, {
      role: 'organizer',
      signingPublicKey: `0x${'11'.repeat(44)}`,
      walletAddress: '0x1111111111111111111111111111111111111111'
    })).toEqual(expect.objectContaining({ role: 'organizer' }))

    expect(() => parseIpcResponse(IPC_CHANNELS.createProfile, {
      role: 'organizer',
      signingPublicKey: 'secret words',
      walletAddress: '0x1111111111111111111111111111111111111111'
    })).toThrowError(expect.objectContaining({ code: 'INTERNAL_ERROR' }))
  })

  it.each([129, 1_000])('accepts a schema-valid workspace response containing %i events', (eventCount) => {
    const seed = fixtureSnapshot().events[0]!
    const events = Array.from({ length: eventCount }, (_, index) => ({
      ...seed,
      eventId: `event-${index}`,
      lamportTime: index,
      payload: { ...seed.payload }
    }))
    const snapshot = fixtureSnapshot({
      canonical: { ...fixtureSnapshot().canonical, eventCount },
      events
    })

    expect(parseIpcResponse(IPC_CHANNELS.getSnapshot, snapshot).events).toHaveLength(eventCount)
  })

  it('rejects a workspace response beyond the schema event limit', () => {
    const seed = fixtureSnapshot().events[0]!
    const events = Array.from({ length: 1_001 }, (_, index) => ({
      ...seed,
      eventId: `event-${index}`,
      lamportTime: index,
      payload: { ...seed.payload }
    }))

    expect(() => parseIpcResponse(IPC_CHANNELS.getSnapshot, fixtureSnapshot({ events })))
      .toThrowError(expect.objectContaining({ code: 'INTERNAL_ERROR' }))
  })

  it('accepts repeated references to the same plain capability object', () => {
    const base = fixtureSnapshot()
    const sharedDenial = { allowed: false as const, reason: 'WRONG_ROLE' as const }
    const snapshot = fixtureSnapshot({
      capabilities: {
        ...base.capabilities,
        commands: {
          ...base.capabilities.commands,
          'resolveDispute:PAY_REFEREE': sharedDenial,
          'resolveDispute:REFUND_ORGANIZER': sharedDenial
        }
      }
    })

    expect(parseIpcResponse(IPC_CHANNELS.getSnapshot, snapshot).capabilities.commands)
      .toEqual(expect.objectContaining({
        'resolveDispute:PAY_REFEREE': sharedDenial,
        'resolveDispute:REFUND_ORGANIZER': sharedDenial
      }))
  })

  it('rejects a true cycle in an otherwise schema-shaped workspace response', () => {
    const seed = fixtureSnapshot().events[0]!
    const cyclicPayload: Record<string, unknown> = {}
    cyclicPayload.self = cyclicPayload
    const snapshot = fixtureSnapshot({ events: [{ ...seed, payload: cyclicPayload }] })

    expect(() => parseIpcResponse(IPC_CHANNELS.getSnapshot, snapshot))
      .toThrowError(expect.objectContaining({ code: 'INTERNAL_ERROR' }))
  })
})

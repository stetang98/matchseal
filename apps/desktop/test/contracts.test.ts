import { describe, expect, it } from 'vitest'

import { DesktopError, IPC_CHANNELS, parseIpcRequest, sanitizeError } from '../src/shared/contracts.js'

const validSnapshot = { fixtureId: 'fixture-1' }

describe('IPC contracts', () => {
  it.each([
    ['unknown field', { ...validSnapshot, unknown: true }],
    ['constructor field', JSON.parse('{"fixtureId":"fixture-1","constructor":{"polluted":true}}')],
    ['prototype key', JSON.parse('{"fixtureId":"fixture-1","__proto__":{"polluted":true}}')],
    ['polluted prototype', Object.assign(Object.create({ polluted: true }), validSnapshot)],
    ['oversized identifier', { fixtureId: 'x'.repeat(129) }],
    ['array payload', [validSnapshot]],
    ['null payload', null]
  ])('blocks %s before service invocation', (_label, payload) => {
    expect(() => parseIpcRequest('matchseal:get-snapshot', payload)).toThrowError(
      expect.objectContaining({ code: 'INVALID_IPC_PAYLOAD' })
    )
  })

  it('rejects malformed nested event fields and unsafe bigint representations', () => {
    expect(() => parseIpcRequest('matchseal:append-event', {
      fixtureId: 'fixture-1',
      event: { eventType: '__proto__' }
    })).toThrowError(expect.objectContaining({ code: 'INVALID_IPC_PAYLOAD' }))
    expect(() => parseIpcRequest('matchseal:create-fixture', {
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: 1n
    })).toThrowError(expect.objectContaining({ code: 'INVALID_IPC_PAYLOAD' }))
  })

  it('keeps settlement evidence in main and rejects renderer-supplied approvals', () => {
    expect(parseIpcRequest('matchseal:settle-fixture', { fixtureId: 'fixture-1' }))
      .toEqual({ fixtureId: 'fixture-1' })
    expect(() => parseIpcRequest('matchseal:settle-fixture', {
      fixtureId: 'fixture-1', homeApproval: {}, awayApproval: {}
    })).toThrowError(expect.objectContaining({ code: 'INVALID_IPC_PAYLOAD' }))
  })

  it('sanitizes native errors to an allowlisted code and safe status only', () => {
    const marker = 'canary-material-7Qf3'
    const error = new Error(`failed at /Users/demo/private?token=${marker}`, {
      cause: { marker, signature: `0x${'a'.repeat(130)}` }
    })
    error.stack = `stack ${marker}`

    const sanitized = sanitizeError(error)

    expect(sanitized).toEqual({ code: 'INTERNAL_ERROR', message: 'The operation could not be completed.' })
    expect(JSON.stringify(sanitized)).not.toContain(marker)
    expect(sanitized).not.toHaveProperty('stack')
    expect(sanitized).not.toHaveProperty('cause')
  })

  it('preserves only stable public desktop errors', () => {
    expect(sanitizeError(new DesktopError('ROOM_UNAVAILABLE', 'Room is unavailable.', 'offline')))
      .toEqual({ code: 'ROOM_UNAVAILABLE', message: 'Room is unavailable.', status: 'offline' })
  })

  it('maps native subsystem codes without forwarding native messages', () => {
    const error = Object.assign(new Error('/Users/demo/private-model'), { code: 'QVAC_LOAD_FAILED' })
    expect(sanitizeError(error)).toEqual({ code: 'MODEL_UNAVAILABLE', message: 'The local model is unavailable.' })
  })

  it.each([
    [IPC_CHANNELS.createFixture, { fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '1' }],
    [IPC_CHANNELS.joinFixture, { fixtureId: 'fixture-1', invite: 'invite', role: 'referee' }],
    [IPC_CHANNELS.getSnapshot, { fixtureId: 'fixture-1' }],
    [IPC_CHANNELS.draftIncident, { fixtureId: 'fixture-1', note: 'note' }],
    [IPC_CHANNELS.proposeReport, { fixtureId: 'fixture-1', reportHash: `0x${'a'.repeat(64)}`, contentRevisionHash: `0x${'b'.repeat(64)}` }],
    [IPC_CHANNELS.acceptReport, { fixtureId: 'fixture-1', captain: 'home', reportHash: `0x${'a'.repeat(64)}`, nonce: '0', deadline: '1' }],
    [IPC_CHANNELS.fundFixture, { fixtureId: 'fixture-1' }],
    [IPC_CHANNELS.settleFixture, { fixtureId: 'fixture-1' }],
    [IPC_CHANNELS.exportProof, { fixtureId: 'fixture-1' }],
    [IPC_CHANNELS.subscribe, {}]
  ] as const)('rejects unknown fields on %s', (channel, payload) => {
    expect(() => parseIpcRequest(channel, { ...payload, unexpected: true }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_IPC_PAYLOAD' }))
  })
})

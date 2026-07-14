import { describe, expect, it, vi } from 'vitest'

import { registerMatchSealIpc } from '../src/main/ipc.js'
import { IPC_CHANNELS } from '../src/shared/contracts.js'

function harness() {
  const handlers = new Map<string, (event: FakeEvent, payload: unknown) => Promise<unknown>>()
  const ipcMain = {
    handle: vi.fn((channel: string, handler: (event: FakeEvent, payload: unknown) => Promise<unknown>) => handlers.set(channel, handler)),
    removeHandler: vi.fn((channel: string) => handlers.delete(channel))
  }
  const destructionListeners = new Set<() => void>()
  const mainFrame = { routingId: 1 }
  const sender = {
    id: 7,
    mainFrame,
    isDestroyed: () => false,
    send: vi.fn(),
    once: vi.fn((_name: string, listener: () => void) => destructionListeners.add(listener)),
    removeListener: vi.fn((_name: string, listener: () => void) => {
      destructionListeners.delete(listener)
    })
  }
  const event: FakeEvent = { sender, senderFrame: mainFrame }
  return { handlers, ipcMain, event, sender, destructionListeners, mainFrame }
}

interface FakeEvent {
  readonly sender: {
    readonly id: number
    readonly mainFrame: { readonly routingId: number }
    removeListener(name: 'destroyed', listener: () => void): void
  }
  readonly senderFrame: { readonly routingId: number } | null
}

function services() {
  return {
    createProfile: vi.fn(async () => ({ role: 'referee' })),
    getProfile: vi.fn(async () => ({ role: 'referee' })),
    createFixture: vi.fn(async () => ({ fixtureId: 'fixture-1' })),
    createRoleInvite: vi.fn(async () => ({
      fixtureId: 'fixture-1',
      role: 'referee' as const,
      invite: 'invite-referee',
      expiresAt: '2026-07-13T00:00:00.000Z'
    })),
    joinFixture: vi.fn(async () => ({ fixtureId: 'fixture-1' })),
    appendEvent: vi.fn(async () => ({ fixtureId: 'fixture-1' })),
    getSnapshot: vi.fn(async () => ({ fixtureId: 'fixture-1' })),
    draftIncident: vi.fn(async () => ({ needsHumanReview: true })),
    proposeReport: vi.fn(async () => ({ state: 'submitted' })),
    acceptReport: vi.fn(async () => ({ captain: 'home' })),
    openDispute: vi.fn(async () => ({ reportHash: `0x${'a'.repeat(64)}` })),
    resolveDispute: vi.fn(async () => ({ state: 'confirmed' })),
    refundFixture: vi.fn(async () => ({ state: 'confirmed' })),
    finalizeDisputeTimeout: vi.fn(async () => ({ state: 'confirmed' })),
    fundFixture: vi.fn(async () => ({ state: 'submitted' })),
    settleFixture: vi.fn(async () => ({ state: 'submitted' })),
    exportProof: vi.fn(async () => ({ canceled: false, fileName: 'matchseal-proof.json', verifiedReceiptCount: 0 })),
    readiness: vi.fn(() => ({ room: 'ready', model: 'missing', rules: 'missing', wallet: 'ready', rpc: 'unavailable' })),
    subscribe: vi.fn(() => () => undefined)
  }
}

describe('main IPC', () => {
  it('registers only the fixed command allowlist', () => {
    const test = harness()
    const unregister = registerMatchSealIpc(test.ipcMain, test.sender as never, services())

    expect([...test.handlers.keys()].toSorted()).toEqual(Object.values(IPC_CHANNELS).filter((channel) => channel !== IPC_CHANNELS.event).toSorted())
    unregister()
    expect(test.handlers.size).toBe(0)
  })

  it.each([
    { fixtureId: 'fixture-1', unexpected: true },
    JSON.parse('{"fixtureId":"fixture-1","__proto__":{"polluted":true}}'),
    Object.assign(Object.create({ polluted: true }), { fixtureId: 'fixture-1' })
  ])('blocks malformed payload before service call', async (payload) => {
    const test = harness()
    const api = services()
    registerMatchSealIpc(test.ipcMain, test.sender as never, api)

    const result = await test.handlers.get(IPC_CHANNELS.getSnapshot)?.(test.event, payload)

    expect(result).toEqual({ ok: false, error: { code: 'INVALID_IPC_PAYLOAD', message: 'The request payload is invalid.' } })
    expect(api.getSnapshot).not.toHaveBeenCalled()
  })

  it('rejects a financial command without a capability version before the service call', async () => {
    const test = harness()
    const api = services()
    registerMatchSealIpc(test.ipcMain, test.sender as never, api)

    const result = await test.handlers.get(IPC_CHANNELS.fundFixture)?.(test.event, { fixtureId: 'fixture-1' })

    expect(result).toEqual({ ok: false, error: { code: 'INVALID_IPC_PAYLOAD', message: 'The request payload is invalid.' } })
    expect(api.fundFixture).not.toHaveBeenCalled()
  })

  it('validates the complete signed role invite response at the IPC boundary', async () => {
    const test = harness()
    const api = services()
    registerMatchSealIpc(test.ipcMain, test.sender as never, api)

    const result = await test.handlers.get(IPC_CHANNELS.createRoleInvite)?.(test.event, {
      fixtureId: 'fixture-1',
      role: 'referee'
    })

    expect(result).toEqual({
      ok: true,
      value: {
        fixtureId: 'fixture-1',
        role: 'referee',
        invite: 'invite-referee',
        expiresAt: '2026-07-13T00:00:00.000Z'
      }
    })
  })

  it('rejects an incomplete signed role invite response at the IPC boundary', async () => {
    const test = harness()
    const api = services()
    api.createRoleInvite.mockResolvedValueOnce({ invite: 'invite-referee' } as never)
    registerMatchSealIpc(test.ipcMain, test.sender as never, api)

    const result = await test.handlers.get(IPC_CHANNELS.createRoleInvite)?.(test.event, {
      fixtureId: 'fixture-1',
      role: 'referee'
    })

    expect(result).toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'The operation could not be completed.' } })
  })

  it('rejects subframes and other webContents before parsing payload', async () => {
    const test = harness()
    const api = services()
    registerMatchSealIpc(test.ipcMain, test.sender as never, api)

    const subframe = await test.handlers.get(IPC_CHANNELS.getSnapshot)?.({ sender: test.sender, senderFrame: { routingId: 9 } }, { fixtureId: 'fixture-1' })
    const otherWindow = await test.handlers.get(IPC_CHANNELS.getSnapshot)?.({
      sender: { ...test.sender, mainFrame: test.mainFrame },
      senderFrame: test.mainFrame
    }, { fixtureId: 'fixture-1' })

    expect(subframe).toEqual({ ok: false, error: { code: 'ROOM_UNAVAILABLE', message: 'Room is unavailable.' } })
    expect(otherWindow).toEqual({ ok: false, error: { code: 'ROOM_UNAVAILABLE', message: 'Room is unavailable.' } })
    expect(api.getSnapshot).not.toHaveBeenCalled()
  })

  it('issues unique lease IDs while sharing one backing subscription until the final release', async () => {
    const test = harness()
    let publish: ((event: Parameters<ReturnType<typeof services>['subscribe']>[0]) => void) | undefined
    const unsubscribe = vi.fn()
    const api = services()
    api.subscribe.mockImplementation((callback) => {
      publish = callback
      return unsubscribe
    })
    registerMatchSealIpc(test.ipcMain, test.sender as never, api)

    const first = await test.handlers.get(IPC_CHANNELS.subscribe)?.(test.event, {})
    const second = await test.handlers.get(IPC_CHANNELS.subscribe)?.(test.event, {})
    expect(first).toEqual({ ok: true, value: { subscriptionId: 'subscription-1' } })
    expect(second).toEqual({ ok: true, value: { subscriptionId: 'subscription-2' } })
    expect(api.subscribe).toHaveBeenCalledOnce()
    expect(test.destructionListeners.size).toBe(1)

    publish?.({ type: 'readiness', fixtureId: 'fixture-1', status: 'ready' })
    expect(test.sender.send).toHaveBeenCalledOnce()

    const released = await test.handlers.get(IPC_CHANNELS.releaseSubscription)?.(test.event, { subscriptionId: 'subscription-1' })
    expect(released).toEqual({ ok: true, value: { released: true } })
    expect(unsubscribe).not.toHaveBeenCalled()
    expect(test.destructionListeners.size).toBe(1)

    publish?.({ type: 'readiness', fixtureId: 'fixture-1', status: 'ready' })
    expect(test.sender.send).toHaveBeenCalledTimes(2)

    const unknownRelease = await test.handlers.get(IPC_CHANNELS.releaseSubscription)?.(test.event, { subscriptionId: 'subscription-999' })
    expect(unknownRelease).toEqual({ ok: true, value: { released: true } })
    expect(unsubscribe).not.toHaveBeenCalled()

    const repeatedFirstRelease = await test.handlers.get(IPC_CHANNELS.releaseSubscription)?.(test.event, { subscriptionId: 'subscription-1' })
    expect(repeatedFirstRelease).toEqual({ ok: true, value: { released: true } })
    expect(unsubscribe).not.toHaveBeenCalled()

    const finalRelease = await test.handlers.get(IPC_CHANNELS.releaseSubscription)?.(test.event, { subscriptionId: 'subscription-2' })
    expect(finalRelease).toEqual({ ok: true, value: { released: true } })
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(test.destructionListeners.size).toBe(0)

    publish?.({ type: 'readiness', fixtureId: 'fixture-1', status: 'ready' })
    expect(test.sender.send).toHaveBeenCalledTimes(2)
  })

  it('releases all leases on destruction exactly once and keeps later releases idempotent', async () => {
    const test = harness()
    let publish: ((event: Parameters<ReturnType<typeof services>['subscribe']>[0]) => void) | undefined
    const unsubscribe = vi.fn()
    const api = services()
    api.subscribe.mockImplementation((callback) => {
      publish = callback
      return unsubscribe
    })
    registerMatchSealIpc(test.ipcMain, test.sender as never, api)

    const first = await test.handlers.get(IPC_CHANNELS.subscribe)?.(test.event, {})
    const second = await test.handlers.get(IPC_CHANNELS.subscribe)?.(test.event, {})
    expect(first).toEqual({ ok: true, value: { subscriptionId: 'subscription-1' } })
    expect(second).toEqual({ ok: true, value: { subscriptionId: 'subscription-2' } })
    const [destroyed] = [...test.destructionListeners]

    destroyed?.()
    destroyed?.()
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(test.destructionListeners.size).toBe(0)

    publish?.({ type: 'readiness', fixtureId: 'fixture-1', status: 'ready' })
    expect(test.sender.send).not.toHaveBeenCalled()

    const released = await test.handlers.get(IPC_CHANNELS.releaseSubscription)?.(test.event, { subscriptionId: 'subscription-1' })
    const releasedAgain = await test.handlers.get(IPC_CHANNELS.releaseSubscription)?.(test.event, { subscriptionId: 'subscription-2' })
    expect(released).toEqual({ ok: true, value: { released: true } })
    expect(releasedAgain).toEqual({ ok: true, value: { released: true } })
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('isolates a destroyed-sender send race and removes the bad subscriber', async () => {
    const test = harness()
    let publish: ((event: Parameters<ReturnType<typeof services>['subscribe']>[0]) => void) | undefined
    const unsubscribe = vi.fn()
    const api = services()
    api.subscribe.mockImplementation((callback) => {
      publish = callback
      return unsubscribe
    })
    test.sender.send.mockImplementationOnce(() => { throw new Error('destroyed during send') })
    registerMatchSealIpc(test.ipcMain, test.sender as never, api)
    await test.handlers.get(IPC_CHANNELS.subscribe)?.(test.event, {})

    expect(() => publish?.({ type: 'snapshot-changed', fixtureId: 'fixture-1', eventCount: 2 })).not.toThrow()
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(test.destructionListeners.size).toBe(0)
  })

  it('returns readiness detail without exposing native error data', async () => {
    const test = harness()
    const api = services()
    api.getSnapshot.mockRejectedValue(new Error('/Users/demo/model.gguf?token=private'))
    registerMatchSealIpc(test.ipcMain, test.sender as never, api)

    const response = await test.handlers.get(IPC_CHANNELS.getSnapshot)?.(test.event, { fixtureId: 'fixture-1' })

    expect(response).toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'The operation could not be completed.' } })
    expect(JSON.stringify(response)).not.toContain('/Users')
  })
})

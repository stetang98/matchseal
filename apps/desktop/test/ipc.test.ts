import { describe, expect, it, vi } from 'vitest'

import { registerMatchSealIpc } from '../src/main/ipc.js'
import { IPC_CHANNELS } from '../src/shared/contracts.js'

function harness() {
  const handlers = new Map<string, (event: FakeEvent, payload: unknown) => Promise<unknown>>()
  const ipcMain = {
    handle: vi.fn((channel: string, handler: (event: FakeEvent, payload: unknown) => Promise<unknown>) => handlers.set(channel, handler)),
    removeHandler: vi.fn((channel: string) => handlers.delete(channel))
  }
  const destructionListeners: Array<() => void> = []
  const sender = {
    id: 7,
    isDestroyed: () => false,
    send: vi.fn(),
    once: vi.fn((_name: string, listener: () => void) => destructionListeners.push(listener))
  }
  type MutableEvent = { sender: typeof sender }
  const event: FakeEvent = { sender } as MutableEvent
  return { handlers, ipcMain, event, sender, destructionListeners }
}

interface FakeEvent { readonly sender: { readonly id: number } }

function services() {
  return {
    createFixture: vi.fn(async () => ({ fixtureId: 'fixture-1' })),
    joinFixture: vi.fn(async () => ({ fixtureId: 'fixture-1' })),
    appendEvent: vi.fn(async () => ({ fixtureId: 'fixture-1' })),
    getSnapshot: vi.fn(async () => ({ fixtureId: 'fixture-1' })),
    draftIncident: vi.fn(async () => ({ needsHumanReview: true })),
    proposeReport: vi.fn(async () => ({ state: 'submitted' })),
    acceptReport: vi.fn(async () => ({ captain: 'home' })),
    fundFixture: vi.fn(async () => ({ state: 'submitted' })),
    settleFixture: vi.fn(async () => ({ state: 'submitted' })),
    exportProof: vi.fn(async () => ({ canceled: false, fileName: 'matchseal-proof.json' })),
    readiness: vi.fn(() => ({ room: 'ready', model: 'missing', rules: 'missing', wallet: 'ready', rpc: 'unavailable' })),
    subscribe: vi.fn(() => () => undefined)
  }
}

describe('main IPC', () => {
  it('registers only the fixed command allowlist', () => {
    const test = harness()
    const unregister = registerMatchSealIpc(test.ipcMain, services())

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
    registerMatchSealIpc(test.ipcMain, api)

    const result = await test.handlers.get(IPC_CHANNELS.getSnapshot)?.(test.event, payload)

    expect(result).toEqual({ ok: false, error: { code: 'INVALID_IPC_PAYLOAD', message: 'The request payload is invalid.' } })
    expect(api.getSnapshot).not.toHaveBeenCalled()
  })

  it('removes main subscribers when webContents is destroyed', async () => {
    const test = harness()
    const unsubscribe = vi.fn()
    const api = services()
    api.subscribe.mockReturnValue(unsubscribe)
    registerMatchSealIpc(test.ipcMain, api)

    const response = await test.handlers.get(IPC_CHANNELS.subscribe)?.(test.event, {})
    expect(response).toEqual({ ok: true, value: { subscribed: true } })
    expect(test.destructionListeners).toHaveLength(1)

    test.destructionListeners[0]?.()
    test.destructionListeners[0]?.()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('returns readiness detail without exposing native error data', async () => {
    const test = harness()
    const api = services()
    api.getSnapshot.mockRejectedValue(new Error('/Users/demo/model.gguf?token=private'))
    registerMatchSealIpc(test.ipcMain, api)

    const response = await test.handlers.get(IPC_CHANNELS.getSnapshot)?.(test.event, { fixtureId: 'fixture-1' })

    expect(response).toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'The operation could not be completed.' } })
    expect(JSON.stringify(response)).not.toContain('/Users')
  })
})

import { describe, expect, it, vi } from 'vitest'

import { createPreloadApi } from '../src/preload/api.js'
import { IPC_CHANNELS } from '../src/shared/contracts.js'

describe('preload API', () => {
  it('exposes exactly the named MatchSeal methods and no generic IPC primitive', () => {
    const api = createPreloadApi({ invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() })

    expect(Object.keys(api).toSorted()).toEqual([
      'acceptReport', 'appendEvent', 'createFixture', 'createProfile',
      'createRoleInvite', 'draftIncident', 'exportProof', 'fundFixture',
      'getProfile', 'getSnapshot', 'joinFixture', 'proposeReport',
      'settleFixture', 'subscribe'
    ])
    expect(api).not.toHaveProperty('invoke')
    expect(api).not.toHaveProperty('send')
  })

  it('removes the exact subscription listener and does not leak on repetition', async () => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const bridge = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === IPC_CHANNELS.subscribe) return { ok: true, value: { subscriptionId: 'subscription-1' } }
        if (channel === IPC_CHANNELS.releaseSubscription) return { ok: true, value: { released: true } }
        return { ok: true, value: null }
      }),
      on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
        const channelListeners = listeners.get(channel) ?? new Set()
        channelListeners.add(listener)
        listeners.set(channel, channelListeners)
      }),
      removeListener: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
        listeners.get(channel)?.delete(listener)
      })
    }
    const api = createPreloadApi(bridge)
    const callback = vi.fn()

    for (let index = 0; index < 3; index += 1) {
      const unsubscribe = api.subscribe(callback)
      expect(listeners.get(IPC_CHANNELS.event)?.size).toBe(1)
      await Promise.resolve()
      unsubscribe()
      unsubscribe()
      expect(listeners.get(IPC_CHANNELS.event)?.size).toBe(0)
    }
    expect(bridge.removeListener).toHaveBeenCalledTimes(3)
    expect(bridge.invoke).toHaveBeenCalledWith(IPC_CHANNELS.releaseSubscription, { subscriptionId: 'subscription-1' })
  })

  it('drops malformed and sensitive event payloads before renderer delivery', () => {
    let listener: ((event: unknown, payload: unknown) => void) | undefined
    const api = createPreloadApi({
      invoke: vi.fn(),
      on: vi.fn((_channel, registered) => { listener = registered }),
      removeListener: vi.fn()
    })
    const callback = vi.fn()
    api.subscribe(callback)

    listener?.({}, { type: 'readiness', fixtureId: 'fixture-1', status: 'ready', extra: 'blocked' })
    listener?.({}, { type: 'readiness', fixtureId: 'fixture-1', status: 'ready' })

    expect(callback).toHaveBeenCalledOnce()
    expect(JSON.stringify(callback.mock.calls)).not.toContain('blocked')
  })

  it('rejects transport failures with a frozen plain public error', async () => {
    const api = createPreloadApi({
      invoke: vi.fn(async () => { throw new Error('/Users/demo/private') }),
      on: vi.fn(),
      removeListener: vi.fn()
    })

    await expect(api.getSnapshot({ fixtureId: 'fixture-1' })).rejects.toEqual({
      code: 'INTERNAL_ERROR',
      message: 'The operation could not be completed.'
    })
  })
})

import { describe, expect, it, vi } from 'vitest'

import { createPreloadApi } from '../src/preload/api.js'
import { IPC_CHANNELS } from '../src/shared/contracts.js'

describe('preload API', () => {
  it('exposes exactly the named MatchSeal methods and no generic IPC primitive', () => {
    const api = createPreloadApi({ invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() })

    expect(Object.keys(api).toSorted()).toEqual([
      'acceptReport', 'appendEvent', 'createFixture', 'draftIncident',
      'exportProof', 'fundFixture', 'getSnapshot', 'joinFixture',
      'proposeReport', 'settleFixture', 'subscribe'
    ])
    expect(api).not.toHaveProperty('invoke')
    expect(api).not.toHaveProperty('send')
  })

  it('removes the exact subscription listener and does not leak on repetition', () => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const bridge = {
      invoke: vi.fn(),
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
      unsubscribe()
      unsubscribe()
      expect(listeners.get(IPC_CHANNELS.event)?.size).toBe(0)
    }
    expect(bridge.removeListener).toHaveBeenCalledTimes(3)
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
})

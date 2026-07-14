import { describe, expect, it, vi } from 'vitest'

import { createPreloadApi } from '../src/preload/api.js'
import { IPC_CHANNELS } from '../src/shared/contracts.js'

describe('preload API', () => {
  it('exposes exactly the named MatchSeal methods and no generic IPC primitive', () => {
    const api = createPreloadApi({ invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() })

    expect(Object.keys(api).toSorted()).toEqual([
      'acceptReport', 'appendEvent', 'createFixture', 'createProfile',
      'createRoleInvite', 'draftIncident', 'exportProof', 'finalizeDisputeTimeout',
      'fundFixture', 'getProfile', 'getSnapshot', 'joinFixture', 'openDispute',
      'proposeReport', 'refundFixture', 'resolveDispute', 'settleFixture',
      'subscribe'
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
      await Promise.resolve()
      await Promise.resolve()
    }
    expect(bridge.removeListener).toHaveBeenCalledTimes(3)
    expect(bridge.invoke).toHaveBeenCalledWith(IPC_CHANNELS.releaseSubscription, { subscriptionId: 'subscription-1' })
  })

  it('multiplexes many renderer callbacks over one IPC listener and one main lease', async () => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    let subscriptionSequence = 0
    const bridge = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === IPC_CHANNELS.subscribe) return { ok: true, value: { subscriptionId: `subscription-${++subscriptionSequence}` } }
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
    const first = vi.fn()
    const second = vi.fn()

    const unsubscribeFirst = api.subscribe(first)
    const unsubscribeSecond = api.subscribe(second)
    await Promise.resolve()
    const listener = [...(listeners.get(IPC_CHANNELS.event) ?? [])][0]
    listener?.({}, { type: 'snapshot-changed', fixtureId: 'fixture-1', eventCount: 2 })
    unsubscribeFirst()
    expect(listeners.get(IPC_CHANNELS.event)?.size).toBe(1)
    unsubscribeSecond()
    await Promise.resolve()
    await Promise.resolve()

    expect(first).toHaveBeenCalledOnce()
    expect(second).toHaveBeenCalledOnce()
    expect(bridge.on).toHaveBeenCalledTimes(1)
    expect(bridge.invoke.mock.calls.filter(([channel]) => channel === IPC_CHANNELS.subscribe)).toHaveLength(1)
    expect(bridge.invoke.mock.calls.filter(([channel]) => channel === IPC_CHANNELS.releaseSubscription)).toEqual([
      [IPC_CHANNELS.releaseSubscription, { subscriptionId: 'subscription-1' }]
    ])
    expect(listeners.get(IPC_CHANNELS.event)?.size).toBe(0)
  })

  it('keeps duplicate callback subscriptions alive until both call leases release', async () => {
    let listener: ((event: unknown, payload: unknown) => void) | undefined
    const bridge = {
      invoke: vi.fn(async (channel: string) => channel === IPC_CHANNELS.subscribe
        ? { ok: true, value: { subscriptionId: 'subscription-1' } }
        : { ok: true, value: { released: true } }),
      on: vi.fn((_channel: string, registered: (event: unknown, payload: unknown) => void) => { listener = registered }),
      removeListener: vi.fn()
    }
    const api = createPreloadApi(bridge)
    const callback = vi.fn()
    const first = api.subscribe(callback)
    const second = api.subscribe(callback)
    await Promise.resolve()

    first()
    listener?.({}, { type: 'snapshot-changed', fixtureId: 'fixture-1', eventCount: 2 })
    expect(callback).toHaveBeenCalledOnce()
    expect(bridge.invoke.mock.calls.filter(([channel]) => channel === IPC_CHANNELS.releaseSubscription)).toHaveLength(0)

    second()
    await Promise.resolve()
    await Promise.resolve()
    expect(bridge.invoke.mock.calls.filter(([channel]) => channel === IPC_CHANNELS.releaseSubscription)).toHaveLength(1)
  })

  it('serializes release then reacquire and never overlaps main leases', async () => {
    let release!: () => void
    const releaseGate = new Promise<void>((resolve) => { release = resolve })
    let sequence = 0
    let activeLeases = 0
    let maxActiveLeases = 0
    const bridge = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === IPC_CHANNELS.subscribe) {
          activeLeases += 1
          maxActiveLeases = Math.max(maxActiveLeases, activeLeases)
          return { ok: true, value: { subscriptionId: `subscription-${++sequence}` } }
        }
        if (channel === IPC_CHANNELS.releaseSubscription) {
          await releaseGate
          activeLeases -= 1
          return { ok: true, value: { released: true } }
        }
        return { ok: true, value: null }
      }),
      on: vi.fn(),
      removeListener: vi.fn()
    }
    const api = createPreloadApi(bridge)
    const first = api.subscribe(vi.fn())
    await Promise.resolve()
    await Promise.resolve()
    first()
    await Promise.resolve()
    api.subscribe(vi.fn())
    await Promise.resolve()

    expect(bridge.invoke.mock.calls.filter(([channel]) => channel === IPC_CHANNELS.subscribe)).toHaveLength(1)
    release()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(bridge.invoke.mock.calls.filter(([channel]) => channel === IPC_CHANNELS.subscribe)).toHaveLength(2)
    expect(maxActiveLeases).toBe(1)
  })

  it('retries a failed acquire while renderer callbacks remain subscribed', async () => {
    vi.useFakeTimers()
    let attempts = 0
    const bridge = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === IPC_CHANNELS.subscribe) {
          attempts += 1
          if (attempts === 1) throw new Error('temporary acquire failure')
          return { ok: true, value: { subscriptionId: 'subscription-recovered' } }
        }
        return { ok: true, value: { released: true } }
      }),
      on: vi.fn(),
      removeListener: vi.fn()
    }
    const api = createPreloadApi(bridge)
    api.subscribe(vi.fn())
    await vi.runAllTimersAsync()

    expect(bridge.invoke.mock.calls.filter(([channel]) => channel === IPC_CHANNELS.subscribe)).toHaveLength(2)
    vi.useRealTimers()
  })

  it('retains an uncertain release lease and does not reacquire until release is acknowledged', async () => {
    vi.useFakeTimers()
    const calls: string[] = []
    let releases = 0
    let subscriptions = 0
    const bridge = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === IPC_CHANNELS.subscribe) {
          calls.push(`subscribe-${++subscriptions}`)
          return { ok: true, value: { subscriptionId: `subscription-${subscriptions}` } }
        }
        if (channel === IPC_CHANNELS.releaseSubscription) {
          calls.push(`release-${++releases}`)
          if (releases === 1) throw new Error('response lost')
          return { ok: true, value: { released: true } }
        }
        return { ok: true, value: null }
      }),
      on: vi.fn(),
      removeListener: vi.fn()
    }
    const api = createPreloadApi(bridge)
    const first = api.subscribe(vi.fn())
    await Promise.resolve()
    await Promise.resolve()
    first()
    await Promise.resolve()
    api.subscribe(vi.fn())
    await Promise.resolve()

    expect(calls).toEqual(['subscribe-1', 'release-1'])
    await vi.runAllTimersAsync()
    expect(calls).toEqual(['subscribe-1', 'release-1', 'release-2', 'subscribe-2'])
    vi.useRealTimers()
  })

  it('restarts release recovery when a new callback arrives after the retry burst is exhausted', async () => {
    vi.useFakeTimers()
    let releases = 0
    let subscriptions = 0
    const bridge = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === IPC_CHANNELS.subscribe) {
          subscriptions += 1
          return { ok: true, value: { subscriptionId: `subscription-${subscriptions}` } }
        }
        if (channel === IPC_CHANNELS.releaseSubscription) {
          releases += 1
          if (releases <= 4) throw new Error('release acknowledgement lost')
          return { ok: true, value: { released: true } }
        }
        return { ok: true, value: null }
      }),
      on: vi.fn(),
      removeListener: vi.fn()
    }
    const api = createPreloadApi(bridge)
    const first = api.subscribe(vi.fn())
    await Promise.resolve()
    await Promise.resolve()
    first()
    await vi.runAllTimersAsync()
    expect(releases).toBe(4)

    api.subscribe(vi.fn())
    await vi.runAllTimersAsync()

    expect(releases).toBe(5)
    expect(subscriptions).toBe(2)
    vi.useRealTimers()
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

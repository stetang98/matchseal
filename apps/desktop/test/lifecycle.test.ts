import { describe, expect, it, vi } from 'vitest'

import { createQuitCoordinator, createShutdownCoordinator } from '../src/main/lifecycle.js'
import { ServiceContainer } from '../src/main/services.js'

describe('service lifecycle', () => {
  it('closes partially initialized services in reverse creation order', async () => {
    const order: string[] = []
    const container = new ServiceContainer({
      createRoom: async () => ({ close: async () => { order.push('room') } }),
      createAssistant: async () => ({ close: async () => { order.push('assistant') } }),
      createWallet: async () => { throw new Error('native /Users/demo failure') },
      createProofExporter: async () => ({ close: async () => { order.push('proof') } })
    }, { closeTimeoutMs: 50 })

    await expect(container.initialize({ room: {}, assistant: {}, wallet: {}, proof: {} }))
      .rejects.toMatchObject({ code: 'SERVICE_INITIALIZATION_FAILED' })
    expect(order).toEqual(['assistant', 'room'])
    await container.close()
    expect(order).toEqual(['assistant', 'room'])
  })

  it('closes once, in reverse order, and bounds a stuck close', async () => {
    const order: string[] = []
    const container = new ServiceContainer({
      createRoom: async () => ({ close: async () => { order.push('room') } }),
      createAssistant: async () => ({ close: async () => { order.push('assistant') } }),
      createWallet: async () => ({ close: async () => { order.push('wallet'); await new Promise(() => {}) } }),
      createProofExporter: async () => ({ close: async () => { order.push('proof') } })
    }, { closeTimeoutMs: 10 })
    await container.initialize({ room: {}, assistant: {}, wallet: {}, proof: {} })

    await Promise.all([container.close(), container.close()])

    expect(order).toEqual(['proof', 'wallet', 'assistant', 'room'])
  })

  it('guards repeated before-quit events and exits after failing teardown', async () => {
    let beforeQuit: ((event: { preventDefault(): void }) => void) | undefined
    const app = { on: vi.fn((_name: string, listener: typeof beforeQuit) => { beforeQuit = listener }), exit: vi.fn() }
    const close = vi.fn().mockRejectedValue(new Error('close failed'))
    createQuitCoordinator(app, close)
    const first = { preventDefault: vi.fn() }
    const second = { preventDefault: vi.fn() }

    beforeQuit?.(first)
    beforeQuit?.(second)
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledOnce())

    expect(first.preventDefault).toHaveBeenCalledOnce()
    expect(second.preventDefault).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  it('shares one teardown between window destruction and app quit', async () => {
    let beforeQuit: ((event: { preventDefault(): void }) => void) | undefined
    let closed: (() => void) | undefined
    const app = { on: vi.fn((_name: string, listener: typeof beforeQuit) => { beforeQuit = listener }), exit: vi.fn() }
    const window = { once: vi.fn((_name: string, listener: () => void) => { closed = listener }) }
    const close = vi.fn(async () => undefined)
    const shutdown = createShutdownCoordinator(app, close)
    shutdown.attachWindow(window)

    closed?.()
    beforeQuit?.({ preventDefault: vi.fn() })
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledOnce())

    expect(close).toHaveBeenCalledOnce()
  })
})

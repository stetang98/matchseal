import { describe, expect, it, vi } from 'vitest'

import {
  browserWindowOptions,
  developmentRendererUrl,
  installNavigationPolicy,
  installPermissionPolicy
} from '../src/main/window.js'

describe('desktop window policy', () => {
  it('pins the renderer privilege flags and preload path', () => {
    expect(browserWindowOptions('/app/preload.js')).toMatchObject({
      webPreferences: {
        preload: '/app/preload.js',
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true
      }
    })
  })

  it('denies navigation and every window.open request', () => {
    const listeners = new Map<string, (event: { preventDefault(): void }, url: string) => void>()
    const contents = {
      on: vi.fn((name: string, listener: (event: { preventDefault(): void }, url: string) => void) => { listeners.set(name, listener) }),
      setWindowOpenHandler: vi.fn()
    }
    installNavigationPolicy(contents, 'http://127.0.0.1:5173/')
    const event = { preventDefault: vi.fn() }

    listeners.get('will-navigate')?.(event, 'https://example.com')
    const handler = contents.setWindowOpenHandler.mock.calls[0]?.[0] as (() => { action: string })

    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(handler()).toEqual({ action: 'deny' })
  })

  it('denies permission checks and requests by default', () => {
    const session = {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn()
    }

    installPermissionPolicy(session)

    const requestHandler = session.setPermissionRequestHandler.mock.calls[0]?.[0] as (
      webContents: unknown,
      permission: string,
      callback: (allowed: boolean) => void
    ) => void
    const callback = vi.fn()

    expect(requestHandler({}, 'media', callback)).toBeUndefined()
    expect(callback).toHaveBeenCalledOnce()
    expect(callback).toHaveBeenCalledWith(false)
    expect(session.setPermissionCheckHandler.mock.calls[0]?.[0]()).toBe(false)
  })

  it('accepts only a loopback development renderer origin', () => {
    expect(developmentRendererUrl('http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173/')
    expect(developmentRendererUrl('http://localhost:5173')).toBe('http://localhost:5173/')
    expect(() => developmentRendererUrl('https://example.com')).toThrowError('INVALID_RENDERER_URL')
    expect(() => developmentRendererUrl('http://user:pass@localhost:5173')).toThrowError('INVALID_RENDERER_URL')
    expect(() => developmentRendererUrl('http://localhost:5173/?target=https://example.com')).toThrowError('INVALID_RENDERER_URL')
  })
})

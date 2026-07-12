import { describe, expect, it, vi } from 'vitest'

import { browserWindowOptions, developmentRendererUrl, installNavigationPolicy } from '../src/main/window.js'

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
    let navigate: ((event: { preventDefault(): void }) => void) | undefined
    const contents = {
      on: vi.fn((_name: string, listener: typeof navigate) => { navigate = listener }),
      setWindowOpenHandler: vi.fn()
    }
    installNavigationPolicy(contents)
    const event = { preventDefault: vi.fn() }

    navigate?.(event)
    const handler = contents.setWindowOpenHandler.mock.calls[0]?.[0] as (() => { action: string })

    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(handler()).toEqual({ action: 'deny' })
  })

  it('accepts only a loopback development renderer origin', () => {
    expect(developmentRendererUrl('http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173/')
    expect(developmentRendererUrl('http://localhost:5173')).toBe('http://localhost:5173/')
    expect(() => developmentRendererUrl('https://example.com')).toThrowError('INVALID_RENDERER_URL')
    expect(() => developmentRendererUrl('http://user:pass@localhost:5173')).toThrowError('INVALID_RENDERER_URL')
    expect(() => developmentRendererUrl('http://localhost:5173/?target=https://example.com')).toThrowError('INVALID_RENDERER_URL')
  })
})

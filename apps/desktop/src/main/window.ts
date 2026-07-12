export function browserWindowOptions(preload: string) {
  return {
    width: 1280,
    height: 800,
    show: false,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  } as const
}

export function developmentRendererUrl(value: string): string {
  let parsed: URL
  try { parsed = new URL(value) } catch { throw new Error('INVALID_RENDERER_URL') }
  if (parsed.protocol !== 'http:' || (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') ||
    parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '' || parsed.pathname !== '/') {
    throw new Error('INVALID_RENDERER_URL')
  }
  return parsed.href
}

export interface NavigationContentsFacade {
  on(name: 'will-navigate', listener: (event: { preventDefault(): void }) => void): void
  setWindowOpenHandler(handler: () => { readonly action: 'deny' }): void
}

export function installNavigationPolicy(contents: NavigationContentsFacade): void {
  contents.on('will-navigate', (event) => { event.preventDefault() })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
}

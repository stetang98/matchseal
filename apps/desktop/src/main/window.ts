export function browserWindowOptions(preload: string, show = false) {
  return {
    width: 1280,
    height: 800,
    show,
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
    parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error('INVALID_RENDERER_URL')
  }
  return parsed.href
}

export interface PermissionSessionFacade {
  setPermissionRequestHandler(handler: (
    webContents: unknown,
    permission: string,
    callback: (allowed: boolean) => void
  ) => void): void
  setPermissionCheckHandler(handler: () => boolean): void
}

export function installPermissionPolicy(session: PermissionSessionFacade): void {
  session.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false)
  })
  session.setPermissionCheckHandler(() => false)
}

export interface NavigationEventFacade { preventDefault(): void }

export interface NavigationContentsFacade {
  on(name: 'will-navigate' | 'will-frame-navigate' | 'will-redirect', listener: (event: NavigationEventFacade, url: string) => void): void
  setWindowOpenHandler(handler: () => { readonly action: 'deny' }): void
}

function approvedLocation(url: string, approvedRenderer: string): boolean {
  if (approvedRenderer.startsWith('file://')) return url === approvedRenderer
  return new URL(url).origin === new URL(approvedRenderer).origin
}

export function installNavigationPolicy(contents: NavigationContentsFacade, approvedRenderer = 'file:///'): void {
  const denyUnexpected = (event: NavigationEventFacade, url: string): void => {
    if (!approvedLocation(url, approvedRenderer)) event.preventDefault()
  }
  contents.on('will-navigate', denyUnexpected)
  contents.on('will-frame-navigate', (event, url) => { event.preventDefault(); denyUnexpected(event, url) })
  contents.on('will-redirect', denyUnexpected)
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
}

export interface QuitAppFacade {
  on(name: 'before-quit', listener: (event: { preventDefault(): void }) => void): void
  exit(code?: number): void
}

export interface CloseWindowFacade {
  once(name: 'closed', listener: () => void): void
}

export function createShutdownCoordinator(app: QuitAppFacade, close: () => Promise<void>) {
  let closing: Promise<void> | null = null
  const begin = (): Promise<void> => {
    closing ??= close().catch(() => undefined).then(() => { app.exit(0) })
    return closing
  }
  app.on('before-quit', (event) => {
    event.preventDefault()
    void begin()
  })
  return {
    attachWindow(window: CloseWindowFacade): void {
      window.once('closed', () => { void begin() })
    }
  }
}

export function createQuitCoordinator(app: QuitAppFacade, close: () => Promise<void>): void {
  createShutdownCoordinator(app, close)
}

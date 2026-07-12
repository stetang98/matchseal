import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DesktopMainDependencies } from '../src/main/index.js'

describe('desktop main bootstrap', () => {
  afterEach(() => {
    delete process.env['MATCHSEAL_MAIN_AUTORUN']
    delete process.env['ELECTRON_RENDERER_URL']
    delete process.env['MATCHSEAL_PRELOAD_SMOKE']
    vi.resetModules()
  })

  function createDependencies(overrides: Partial<DesktopMainDependencies> = {}) {
    const webContents = {
      executeJavaScript: vi.fn(),
      on: vi.fn(),
      setWindowOpenHandler: vi.fn()
    }
    const window = {
      webContents,
      loadFile: vi.fn(async () => undefined),
      loadURL: vi.fn(async () => undefined),
      show: vi.fn()
    }
    const services = { close: vi.fn(async () => undefined) }
    const app = {
      requestSingleInstanceLock: vi.fn(() => true),
      whenReady: vi.fn(async () => undefined),
      getPath: vi.fn(() => '/tmp/matchseal-user-data'),
      exit: vi.fn()
    }
    const createProductionDependencies = vi.fn(() => ({ production: true }))
    const createServiceManager = vi.fn(() => services)
    const createShutdownCoordinator = vi.fn(() => ({ attachWindow: vi.fn() }))
    const BrowserWindow = vi.fn(function BrowserWindow() {
      return window
    })
    const installPermissionPolicy = vi.fn()
    const installNavigationPolicy = vi.fn()
    const registerMatchSealIpc = vi.fn()
    const browserWindowOptions = vi.fn(() => ({ webPreferences: {} }))
    const developmentRendererUrl = vi.fn((url: string) => `${url}/approved`)
    const base: DesktopMainDependencies = {
      app,
      safeStorage: {} as never,
      dialog: {} as never,
      session: { defaultSession: {} as never },
      ipcMain: {} as never,
      BrowserWindow: BrowserWindow as never,
      createShutdownCoordinator: createShutdownCoordinator as never,
      createProductionDependencies: createProductionDependencies as never,
      createServiceManager: createServiceManager as never,
      registerMatchSealIpc: registerMatchSealIpc as never,
      installPermissionPolicy: installPermissionPolicy as never,
      installNavigationPolicy: installNavigationPolicy as never,
      browserWindowOptions: browserWindowOptions as never,
      developmentRendererUrl: developmentRendererUrl as never,
      joinPath: join,
      resolveMainDirectory: () => '/tmp/matchseal-app'
    }

    return {
      dependencies: { ...base, ...overrides },
      app,
      window,
      webContents,
      services,
      createProductionDependencies,
      createServiceManager,
      createShutdownCoordinator,
      BrowserWindow,
      installPermissionPolicy,
      installNavigationPolicy,
      registerMatchSealIpc,
      browserWindowOptions,
      developmentRendererUrl
    }
  }

  it('uses the encoded renderer file URL for reserved-character production paths', async () => {
    process.env['MATCHSEAL_MAIN_AUTORUN'] = '0'
    const { bootstrapDesktopMain } = await import('../src/main/index.js')
    const mainDirectory = '/tmp/Match Seal #1/50%/what?'
    const test = createDependencies({
      resolveMainDirectory: () => mainDirectory
    })

    await bootstrapDesktopMain(test.dependencies)

    const rendererPath = join(mainDirectory, '../renderer/index.html')
    expect(test.installNavigationPolicy).toHaveBeenCalledWith(
      test.webContents,
      pathToFileURL(rendererPath).href
    )
    expect(test.window.loadFile).toHaveBeenCalledWith(rendererPath)
    expect(test.window.loadURL).not.toHaveBeenCalled()
    expect(test.window.show).toHaveBeenCalledOnce()
  })

  it('exits before readiness when the single-instance lock is denied', async () => {
    process.env['MATCHSEAL_MAIN_AUTORUN'] = '0'
    const { bootstrapDesktopMain } = await import('../src/main/index.js')
    const test = createDependencies()
    test.app.requestSingleInstanceLock.mockReturnValue(false)

    await bootstrapDesktopMain(test.dependencies)

    expect(test.app.requestSingleInstanceLock).toHaveBeenCalledOnce()
    expect(test.app.whenReady).not.toHaveBeenCalled()
    expect(test.app.exit).toHaveBeenCalledWith(0)
    expect(test.createProductionDependencies).not.toHaveBeenCalled()
    expect(test.createServiceManager).not.toHaveBeenCalled()
    expect(test.BrowserWindow).not.toHaveBeenCalled()
    expect(test.installPermissionPolicy).not.toHaveBeenCalled()
    expect(test.registerMatchSealIpc).not.toHaveBeenCalled()
  })
})

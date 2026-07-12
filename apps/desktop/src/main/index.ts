import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { app, BrowserWindow, dialog, ipcMain, safeStorage, session } from 'electron'

import { type DesktopHandlers, type IpcMainFacade, registerMatchSealIpc, type WebContentsFacade } from './ipc.js'
import { createShutdownCoordinator, type CloseWindowFacade, type QuitAppFacade } from './lifecycle.js'
import { createProductionDependencies } from './production.js'
import { DesktopServiceManager } from './service-manager.js'
import {
  browserWindowOptions,
  developmentRendererUrl,
  installNavigationPolicy,
  installPermissionPolicy,
  type NavigationContentsFacade,
  type PermissionSessionFacade
} from './window.js'

type DesktopService = DesktopHandlers & { close(): Promise<void> }

interface DesktopAppFacade extends QuitAppFacade {
  requestSingleInstanceLock(): boolean
  whenReady(): Promise<void>
  getPath(name: 'userData'): string
}

interface BrowserWindowFacade extends CloseWindowFacade {
  readonly webContents: WebContentsFacade & NavigationContentsFacade & {
    executeJavaScript(script: string): Promise<unknown>
  }
  loadFile(path: string): Promise<void>
  loadURL(url: string): Promise<void>
  show(): void
}

interface ShutdownCoordinatorFacade {
  attachWindow(window: BrowserWindowFacade): void
}

export interface DesktopMainDependencies {
  app: DesktopAppFacade
  safeStorage: typeof safeStorage
  dialog: typeof dialog
  session: { readonly defaultSession: PermissionSessionFacade }
  ipcMain: IpcMainFacade
  BrowserWindow: new (options: ReturnType<typeof browserWindowOptions>) => BrowserWindowFacade
  createShutdownCoordinator: typeof createShutdownCoordinator
  createProductionDependencies: typeof createProductionDependencies
  createServiceManager(dependencies: ReturnType<typeof createProductionDependencies>): DesktopService
  registerMatchSealIpc: typeof registerMatchSealIpc
  installPermissionPolicy: typeof installPermissionPolicy
  installNavigationPolicy: typeof installNavigationPolicy
  browserWindowOptions: typeof browserWindowOptions
  developmentRendererUrl: typeof developmentRendererUrl
  joinPath: typeof join
  resolveMainDirectory(): string
}

function defaultDesktopMainDependencies(): DesktopMainDependencies {
  return {
    app,
    safeStorage,
    dialog,
    session,
    ipcMain,
    BrowserWindow,
    createShutdownCoordinator,
    createProductionDependencies,
    createServiceManager: (dependencies) => new DesktopServiceManager(dependencies),
    registerMatchSealIpc,
    installPermissionPolicy,
    installNavigationPolicy,
    browserWindowOptions,
    developmentRendererUrl,
    joinPath: join,
    resolveMainDirectory: () => fileURLToPath(new URL('.', import.meta.url))
  }
}

export async function bootstrapDesktopMain(
  dependencies: DesktopMainDependencies = defaultDesktopMainDependencies()
): Promise<void> {
  if (!dependencies.app.requestSingleInstanceLock()) {
    dependencies.app.exit(0)
    return
  }

  let services: DesktopService | null = null
  try {
    await dependencies.app.whenReady()

    services = dependencies.createServiceManager(dependencies.createProductionDependencies({
      userData: dependencies.app.getPath('userData'),
      safeStorage: dependencies.safeStorage,
      dialog: dependencies.dialog
    }))
    dependencies.installPermissionPolicy(dependencies.session.defaultSession)
    const shutdown: ShutdownCoordinatorFacade = dependencies.createShutdownCoordinator(
      dependencies.app,
      () => services?.close() ?? Promise.resolve()
    )
    const developmentUrl = process.env['ELECTRON_RENDERER_URL']
    const mainDirectory = dependencies.resolveMainDirectory()
    const rendererPath = dependencies.joinPath(mainDirectory, '../renderer/index.html')
    const approvedRenderer = developmentUrl === undefined
      ? pathToFileURL(rendererPath).href
      : dependencies.developmentRendererUrl(developmentUrl)
    const window = new dependencies.BrowserWindow(dependencies.browserWindowOptions(
      dependencies.joinPath(mainDirectory, '../preload/index.cjs'),
      process.env['MATCHSEAL_PRELOAD_SMOKE'] !== '1'
    ))
    dependencies.installNavigationPolicy(window.webContents, approvedRenderer)
    dependencies.registerMatchSealIpc(dependencies.ipcMain, window.webContents, services)
    shutdown.attachWindow(window)

    if (developmentUrl === undefined) await window.loadFile(rendererPath)
    else await window.loadURL(approvedRenderer)
    if (process.env['MATCHSEAL_PRELOAD_SMOKE'] === '1') {
      const smoke = await window.webContents.executeJavaScript(
        'Object.freeze({hasMatchseal: typeof window.matchseal === "object", keys: Object.keys(window.matchseal ?? {})})'
      )
      console.log(JSON.stringify(smoke))
      await services.close()
      dependencies.app.exit((smoke as { hasMatchseal?: boolean } | null)?.hasMatchseal === true ? 0 : 1)
      return
    }
    window.show()
  } catch {
    await services?.close().catch(() => undefined)
    dependencies.app.exit(1)
  }
}

if (process.env['MATCHSEAL_MAIN_AUTORUN'] !== '0') {
  void bootstrapDesktopMain()
}

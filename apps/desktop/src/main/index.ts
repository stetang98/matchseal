import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { app, BrowserWindow, dialog, ipcMain, safeStorage, session } from 'electron'

import { registerMatchSealIpc } from './ipc.js'
import { createShutdownCoordinator } from './lifecycle.js'
import { createProductionDependencies } from './production.js'
import { DesktopServiceManager } from './service-manager.js'
import {
  browserWindowOptions,
  developmentRendererUrl,
  installNavigationPolicy,
  installPermissionPolicy
} from './window.js'

const mainDirectory = fileURLToPath(new URL('.', import.meta.url))

void app.whenReady().then(async () => {
  let services: DesktopServiceManager | null = null
  try {
    services = new DesktopServiceManager(createProductionDependencies({
      userData: app.getPath('userData'),
      safeStorage,
      dialog
    }))
    installPermissionPolicy(session.defaultSession)
    const shutdown = createShutdownCoordinator(app, () => services?.close() ?? Promise.resolve())
    const developmentUrl = process.env['ELECTRON_RENDERER_URL']
    const approvedRenderer = developmentUrl === undefined
      ? new URL(`file://${join(mainDirectory, '../renderer/index.html')}`).href
      : developmentRendererUrl(developmentUrl)
    const window = new BrowserWindow(browserWindowOptions(
      join(mainDirectory, '../preload/index.cjs'),
      process.env['MATCHSEAL_PRELOAD_SMOKE'] !== '1'
    ))
    installNavigationPolicy(window.webContents, approvedRenderer)
    registerMatchSealIpc(ipcMain, window.webContents, services)
    shutdown.attachWindow(window)

    if (developmentUrl === undefined) await window.loadFile(join(mainDirectory, '../renderer/index.html'))
    else await window.loadURL(approvedRenderer)
    if (process.env['MATCHSEAL_PRELOAD_SMOKE'] === '1') {
      const smoke = await window.webContents.executeJavaScript(
        'Object.freeze({hasMatchseal: typeof window.matchseal === "object", keys: Object.keys(window.matchseal ?? {})})'
      )
      console.log(JSON.stringify(smoke))
      await services.close()
      app.exit(smoke?.hasMatchseal === true ? 0 : 1)
      return
    }
    window.show()
  } catch {
    await services?.close().catch(() => undefined)
    app.exit(1)
  }
})

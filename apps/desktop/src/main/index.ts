import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { app, BrowserWindow, dialog, ipcMain, safeStorage } from 'electron'

import { registerMatchSealIpc } from './ipc.js'
import { createShutdownCoordinator } from './lifecycle.js'
import { createProductionDependencies } from './production.js'
import { DesktopServiceManager } from './service-manager.js'
import { browserWindowOptions, developmentRendererUrl, installNavigationPolicy } from './window.js'

const mainDirectory = fileURLToPath(new URL('.', import.meta.url))

void app.whenReady().then(async () => {
  const services = new DesktopServiceManager(createProductionDependencies({
    userData: app.getPath('userData'),
    safeStorage,
    dialog
  }))
  registerMatchSealIpc(ipcMain, services)
  const shutdown = createShutdownCoordinator(app, () => services.close())
  const window = new BrowserWindow(browserWindowOptions(join(mainDirectory, '../preload/index.cjs')))
  installNavigationPolicy(window.webContents)
  shutdown.attachWindow(window)

  const developmentUrl = process.env['ELECTRON_RENDERER_URL']
  if (developmentUrl === undefined) await window.loadFile(join(mainDirectory, '../renderer/index.html'))
  else await window.loadURL(developmentRendererUrl(developmentUrl))
  window.show()
})

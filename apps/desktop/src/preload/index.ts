import { contextBridge, ipcRenderer } from 'electron'

import { createPreloadApi } from './api.js'

contextBridge.exposeInMainWorld('matchseal', createPreloadApi(ipcRenderer))

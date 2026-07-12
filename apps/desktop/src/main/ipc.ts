import {
  IPC_CHANNELS,
  RendererEventSchema,
  parseIpcRequest,
  sanitizeError,
  type CommandChannel,
  type IpcResult,
  type RendererEvent
} from '../shared/contracts.js'

interface WebContentsFacade {
  readonly id: number
  isDestroyed(): boolean
  send(channel: string, payload: RendererEvent): void
  once(name: 'destroyed', listener: () => void): void
}

interface IpcEventFacade { readonly sender: WebContentsFacade }

export interface IpcMainFacade {
  handle(channel: string, handler: (event: IpcEventFacade, payload: unknown) => Promise<IpcResult>): void
  removeHandler(channel: string): void
}

export interface DesktopHandlers {
  createFixture(payload: unknown): Promise<unknown>
  joinFixture(payload: unknown): Promise<unknown>
  appendEvent(payload: unknown): Promise<unknown>
  getSnapshot(payload: unknown): Promise<unknown>
  draftIncident(payload: unknown): Promise<unknown>
  proposeReport(payload: unknown): Promise<unknown>
  acceptReport(payload: unknown): Promise<unknown>
  fundFixture(payload: unknown): Promise<unknown>
  settleFixture(payload: unknown): Promise<unknown>
  exportProof(payload: unknown): Promise<unknown>
  readiness(): unknown
  subscribe(callback: (event: RendererEvent) => void): () => void
}

const METHOD_BY_CHANNEL = {
  [IPC_CHANNELS.createFixture]: 'createFixture',
  [IPC_CHANNELS.joinFixture]: 'joinFixture',
  [IPC_CHANNELS.appendEvent]: 'appendEvent',
  [IPC_CHANNELS.getSnapshot]: 'getSnapshot',
  [IPC_CHANNELS.draftIncident]: 'draftIncident',
  [IPC_CHANNELS.proposeReport]: 'proposeReport',
  [IPC_CHANNELS.acceptReport]: 'acceptReport',
  [IPC_CHANNELS.fundFixture]: 'fundFixture',
  [IPC_CHANNELS.settleFixture]: 'settleFixture',
  [IPC_CHANNELS.exportProof]: 'exportProof'
} as const satisfies Partial<Record<CommandChannel, keyof DesktopHandlers>>

export function registerMatchSealIpc(ipcMain: IpcMainFacade, services: DesktopHandlers): () => void {
  const channels = Object.keys(METHOD_BY_CHANNEL) as Array<keyof typeof METHOD_BY_CHANNEL>
  for (const channel of channels) {
    const method = METHOD_BY_CHANNEL[channel]
    ipcMain.handle(channel, async (_event, payload) => {
      try {
        const parsed = parseIpcRequest(channel, payload)
        const value = await services[method](parsed)
        return { ok: true, value }
      } catch (error) {
        return { ok: false, error: sanitizeError(error) }
      }
    })
  }

  const subscriptions = new Map<number, () => void>()
  ipcMain.handle(IPC_CHANNELS.subscribe, async (event, payload) => {
    try {
      parseIpcRequest(IPC_CHANNELS.subscribe, payload)
      subscriptions.get(event.sender.id)?.()
      let active = true
      const unsubscribeService = services.subscribe((message) => {
        const parsed = RendererEventSchema.safeParse(message)
        if (active && parsed.success && !event.sender.isDestroyed()) {
          event.sender.send(IPC_CHANNELS.event, parsed.data)
        }
      })
      const unsubscribe = (): void => {
        if (!active) return
        active = false
        unsubscribeService()
        subscriptions.delete(event.sender.id)
      }
      subscriptions.set(event.sender.id, unsubscribe)
      event.sender.once('destroyed', unsubscribe)
      return { ok: true, value: { subscribed: true } }
    } catch (error) {
      return { ok: false, error: sanitizeError(error) }
    }
  })

  return () => {
    for (const unsubscribe of subscriptions.values()) unsubscribe()
    for (const channel of [...channels, IPC_CHANNELS.subscribe]) ipcMain.removeHandler(channel)
  }
}

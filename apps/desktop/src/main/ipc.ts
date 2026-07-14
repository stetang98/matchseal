import {
  IPC_CHANNELS,
  RendererEventSchema,
  parseIpcRequest,
  parseIpcResponse,
  sanitizeError,
  type CommandChannel,
  type IpcResult,
  type RendererEvent
} from '../shared/contracts.js'

interface WebFrameFacade { readonly routingId: number }

export interface WebContentsFacade {
  readonly id: number
  readonly mainFrame: WebFrameFacade
  isDestroyed(): boolean
  send(channel: string, payload: RendererEvent): void
  once(name: 'destroyed', listener: () => void): void
  removeListener(name: 'destroyed', listener: () => void): void
}

interface IpcEventFacade {
  readonly sender: WebContentsFacade
  readonly senderFrame: WebFrameFacade | null
}

export interface IpcMainFacade {
  handle(channel: string, handler: (event: IpcEventFacade, payload: unknown) => Promise<IpcResult>): void
  removeHandler(channel: string): void
}

export interface DesktopHandlers {
  createProfile(payload: unknown): Promise<unknown>
  getProfile(payload: unknown): Promise<unknown>
  createFixture(payload: unknown): Promise<unknown>
  createRoleInvite(payload: unknown): Promise<unknown>
  joinFixture(payload: unknown): Promise<unknown>
  appendEvent(payload: unknown): Promise<unknown>
  getSnapshot(payload: unknown): Promise<unknown>
  draftIncident(payload: unknown): Promise<unknown>
  proposeReport(payload: unknown): Promise<unknown>
  acceptReport(payload: unknown): Promise<unknown>
  openDispute(payload: unknown): Promise<unknown>
  resolveDispute(payload: unknown): Promise<unknown>
  refundFixture(payload: unknown): Promise<unknown>
  finalizeDisputeTimeout(payload: unknown): Promise<unknown>
  fundFixture(payload: unknown): Promise<unknown>
  settleFixture(payload: unknown): Promise<unknown>
  exportProof(payload: unknown): Promise<unknown>
  readiness(): unknown
  subscribe(callback: (event: RendererEvent) => void): () => void
}

const METHOD_BY_CHANNEL = {
  [IPC_CHANNELS.createProfile]: 'createProfile',
  [IPC_CHANNELS.getProfile]: 'getProfile',
  [IPC_CHANNELS.createFixture]: 'createFixture',
  [IPC_CHANNELS.createRoleInvite]: 'createRoleInvite',
  [IPC_CHANNELS.joinFixture]: 'joinFixture',
  [IPC_CHANNELS.appendEvent]: 'appendEvent',
  [IPC_CHANNELS.getSnapshot]: 'getSnapshot',
  [IPC_CHANNELS.draftIncident]: 'draftIncident',
  [IPC_CHANNELS.proposeReport]: 'proposeReport',
  [IPC_CHANNELS.acceptReport]: 'acceptReport',
  [IPC_CHANNELS.openDispute]: 'openDispute',
  [IPC_CHANNELS.resolveDispute]: 'resolveDispute',
  [IPC_CHANNELS.refundFixture]: 'refundFixture',
  [IPC_CHANNELS.finalizeDisputeTimeout]: 'finalizeDisputeTimeout',
  [IPC_CHANNELS.fundFixture]: 'fundFixture',
  [IPC_CHANNELS.settleFixture]: 'settleFixture',
  [IPC_CHANNELS.exportProof]: 'exportProof'
} as const satisfies Partial<Record<CommandChannel, keyof DesktopHandlers>>

function isTrustedSender(event: IpcEventFacade, trusted: WebContentsFacade): boolean {
  return event.sender === trusted &&
    event.senderFrame !== null &&
    event.senderFrame === trusted.mainFrame
}

export function registerMatchSealIpc(
  ipcMain: IpcMainFacade,
  trustedSender: WebContentsFacade,
  services: DesktopHandlers
): () => void {
  const channels = Object.keys(METHOD_BY_CHANNEL) as Array<keyof typeof METHOD_BY_CHANNEL>
  for (const channel of channels) {
    const method = METHOD_BY_CHANNEL[channel]
    ipcMain.handle(channel, async (event, payload) => {
      if (!isTrustedSender(event, trustedSender)) {
        return { ok: false, error: sanitizeError({ code: 'ROOM_UNAVAILABLE' }) }
      }
      try {
        const parsed = parseIpcRequest(channel, payload)
        const value = await services[method](parsed)
        return { ok: true, value: parseIpcResponse(channel, value) }
      } catch (error) {
        return { ok: false, error: sanitizeError(error) }
      }
    })
  }

  let subscription: {
    readonly leases: Set<string>
    release(leaseId: string): void
    releaseAll(): void
  } | null = null
  let sequence = 0
  ipcMain.handle(IPC_CHANNELS.subscribe, async (event, payload) => {
    if (!isTrustedSender(event, trustedSender)) {
      return { ok: false, error: sanitizeError({ code: 'ROOM_UNAVAILABLE' }) }
    }
    try {
      parseIpcRequest(IPC_CHANNELS.subscribe, payload)
      const subscriptionId = `subscription-${++sequence}`

      if (subscription === null) {
        const leases = new Set<string>()
        let active = true
        const releaseAll = (): void => {
          if (!active) return
          active = false
          trustedSender.removeListener('destroyed', releaseAll)
          unsubscribeService()
          leases.clear()
          subscription = null
        }
        const unsubscribeService = services.subscribe((message) => {
          const parsed = RendererEventSchema.safeParse(message)
          if (active && parsed.success && !trustedSender.isDestroyed()) {
            try {
              trustedSender.send(IPC_CHANNELS.event, parsed.data)
            } catch {
              releaseAll()
            }
          }
        })
        subscription = {
          leases,
          release(leaseId: string): void {
            if (!active || !leases.delete(leaseId)) return
            if (leases.size === 0) releaseAll()
          },
          releaseAll
        }
        trustedSender.once('destroyed', releaseAll)
      }

      subscription.leases.add(subscriptionId)
      return { ok: true, value: parseIpcResponse(IPC_CHANNELS.subscribe, { subscriptionId }) }
    } catch (error) {
      return { ok: false, error: sanitizeError(error) }
    }
  })

  ipcMain.handle(IPC_CHANNELS.releaseSubscription, async (event, payload) => {
    if (!isTrustedSender(event, trustedSender)) {
      return { ok: false, error: sanitizeError({ code: 'ROOM_UNAVAILABLE' }) }
    }
    try {
      const parsed = parseIpcRequest(IPC_CHANNELS.releaseSubscription, payload)
      subscription?.release(parsed.subscriptionId)
      return { ok: true, value: parseIpcResponse(IPC_CHANNELS.releaseSubscription, { released: true }) }
    } catch (error) {
      return { ok: false, error: sanitizeError(error) }
    }
  })

  return () => {
    subscription?.releaseAll()
    for (const channel of [...channels, IPC_CHANNELS.subscribe, IPC_CHANNELS.releaseSubscription]) {
      ipcMain.removeHandler(channel)
    }
  }
}

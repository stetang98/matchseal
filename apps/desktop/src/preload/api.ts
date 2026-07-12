import {
  IPC_CHANNELS,
  RendererEventSchema,
  type IpcResult,
  type RendererEvent
} from '../shared/contracts.js'

export interface IpcRendererFacade {
  invoke(channel: string, payload: unknown): Promise<unknown>
  on(channel: string, listener: (event: unknown, payload: unknown) => void): void
  removeListener(channel: string, listener: (event: unknown, payload: unknown) => void): void
}

async function invoke(bridge: IpcRendererFacade, channel: string, payload: unknown): Promise<unknown> {
  const result = await bridge.invoke(channel, payload) as IpcResult
  if (result?.ok === true) return result.value
  const publicError: { readonly code: string; readonly message: string; readonly status?: string } = result?.ok === false ? result.error : {
    code: 'INTERNAL_ERROR', message: 'The operation could not be completed.'
  }
  throw Object.assign(new Error(publicError.message), { code: publicError.code, status: publicError.status })
}

export function createPreloadApi(bridge: IpcRendererFacade) {
  return Object.freeze({
    createFixture: (payload: unknown) => invoke(bridge, IPC_CHANNELS.createFixture, payload),
    joinFixture: (payload: unknown) => invoke(bridge, IPC_CHANNELS.joinFixture, payload),
    appendEvent: (payload: unknown) => invoke(bridge, IPC_CHANNELS.appendEvent, payload),
    getSnapshot: (payload: unknown) => invoke(bridge, IPC_CHANNELS.getSnapshot, payload),
    draftIncident: (payload: unknown) => invoke(bridge, IPC_CHANNELS.draftIncident, payload),
    proposeReport: (payload: unknown) => invoke(bridge, IPC_CHANNELS.proposeReport, payload),
    acceptReport: (payload: unknown) => invoke(bridge, IPC_CHANNELS.acceptReport, payload),
    fundFixture: (payload: unknown) => invoke(bridge, IPC_CHANNELS.fundFixture, payload),
    settleFixture: (payload: unknown) => invoke(bridge, IPC_CHANNELS.settleFixture, payload),
    exportProof: (payload: unknown) => invoke(bridge, IPC_CHANNELS.exportProof, payload),
    subscribe(callback: (event: RendererEvent) => void): () => void {
      const listener = (_event: unknown, payload: unknown): void => {
        const parsed = RendererEventSchema.safeParse(payload)
        if (parsed.success) callback(parsed.data)
      }
      bridge.on(IPC_CHANNELS.event, listener)
      void invoke(bridge, IPC_CHANNELS.subscribe, {}).catch(() => undefined)
      let active = true
      return () => {
        if (!active) return
        active = false
        bridge.removeListener(IPC_CHANNELS.event, listener)
      }
    }
  })
}

export type MatchSealApi = ReturnType<typeof createPreloadApi>

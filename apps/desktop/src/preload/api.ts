import type { IpcResult, PublicError, RendererEvent } from '../shared/contracts.js'

export interface IpcRendererFacade {
  invoke(channel: string, payload: unknown): Promise<unknown>
  on(channel: string, listener: (event: unknown, payload: unknown) => void): void
  removeListener(channel: string, listener: (event: unknown, payload: unknown) => void): void
}

const IPC_CHANNELS = {
  createProfile: 'matchseal:create-profile',
  getProfile: 'matchseal:get-profile',
  createFixture: 'matchseal:create-fixture',
  createRoleInvite: 'matchseal:create-role-invite',
  joinFixture: 'matchseal:join-fixture',
  appendEvent: 'matchseal:append-event',
  getSnapshot: 'matchseal:get-snapshot',
  draftIncident: 'matchseal:draft-incident',
  proposeReport: 'matchseal:propose-report',
  acceptReport: 'matchseal:accept-report',
  fundFixture: 'matchseal:fund-fixture',
  settleFixture: 'matchseal:settle-fixture',
  exportProof: 'matchseal:export-proof',
  subscribe: 'matchseal:subscribe',
  releaseSubscription: 'matchseal:release-subscription',
  event: 'matchseal:event'
} as const

function frozenPublicError(error: unknown): PublicError {
  if (typeof error === 'object' && error !== null &&
    typeof (error as { readonly code?: unknown }).code === 'string' &&
    typeof (error as { readonly message?: unknown }).message === 'string') {
    return Object.freeze({
      code: (error as { readonly code: PublicError['code'] }).code,
      message: (error as { readonly message: string }).message,
      ...(
        typeof (error as { readonly status?: unknown }).status === 'string'
          ? { status: (error as { readonly status: string }).status.slice(0, 40) }
          : {}
      )
    })
  }
  return Object.freeze({
    code: 'INTERNAL_ERROR' as const,
    message: 'The operation could not be completed.'
  })
}

async function invoke(bridge: IpcRendererFacade, channel: string, payload: unknown): Promise<unknown> {
  let result: unknown
  try {
    result = await bridge.invoke(channel, payload)
  } catch (error) {
    return Promise.reject(frozenPublicError(error))
  }
  const typed = result as IpcResult
  if (typed?.ok === true) return typed.value
  if (typed?.ok === false) return Promise.reject(frozenPublicError(typed.error))
  return Promise.reject(frozenPublicError(null))
}

function isRendererEvent(payload: unknown): payload is RendererEvent {
  if (typeof payload !== 'object' || payload === null) return false
  const event = payload as Record<string, unknown>
  if (event['type'] === 'readiness') {
    return typeof event['fixtureId'] === 'string' && typeof event['status'] === 'string' && Object.keys(event).length === 3
  }
  if (event['type'] === 'snapshot-changed') {
    return typeof event['fixtureId'] === 'string' &&
      typeof event['eventCount'] === 'number' &&
      Number.isInteger(event['eventCount']) &&
      Object.keys(event).length === 3
  }
  return false
}

function isSubscriptionAck(value: unknown): value is { readonly subscriptionId: string } {
  return typeof value === 'object' && value !== null &&
    typeof (value as { readonly subscriptionId?: unknown }).subscriptionId === 'string' &&
    Object.keys(value as Record<string, unknown>).length === 1
}

export function createPreloadApi(bridge: IpcRendererFacade) {
  return Object.freeze({
    createProfile: (payload: unknown) => invoke(bridge, IPC_CHANNELS.createProfile, payload),
    getProfile: (payload: unknown) => invoke(bridge, IPC_CHANNELS.getProfile, payload),
    createFixture: (payload: unknown) => invoke(bridge, IPC_CHANNELS.createFixture, payload),
    createRoleInvite: (payload: unknown) => invoke(bridge, IPC_CHANNELS.createRoleInvite, payload),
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
        if (isRendererEvent(payload)) callback(payload)
      }
      bridge.on(IPC_CHANNELS.event, listener)

      let active = true
      let subscriptionId: string | null = null
      const subscribed = invoke(bridge, IPC_CHANNELS.subscribe, {})
        .then((value) => {
          if (!isSubscriptionAck(value)) throw new Error('INVALID_SUBSCRIPTION_ACK')
          subscriptionId = value.subscriptionId
          if (!active) {
            void invoke(bridge, IPC_CHANNELS.releaseSubscription, { subscriptionId: value.subscriptionId }).catch(() => undefined)
          }
        })
        .catch(() => undefined)

      return () => {
        if (!active) return
        active = false
        bridge.removeListener(IPC_CHANNELS.event, listener)
        if (subscriptionId !== null) {
          void invoke(bridge, IPC_CHANNELS.releaseSubscription, { subscriptionId }).catch(() => undefined)
          return
        }
        void subscribed.then(() => {
          if (subscriptionId !== null) {
            void invoke(bridge, IPC_CHANNELS.releaseSubscription, { subscriptionId }).catch(() => undefined)
          }
        })
      }
    }
  })
}

export type MatchSealApi = ReturnType<typeof createPreloadApi>

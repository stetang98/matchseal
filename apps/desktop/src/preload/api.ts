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
  openDispute: 'matchseal:open-dispute',
  resolveDispute: 'matchseal:resolve-dispute',
  refundFixture: 'matchseal:refund-fixture',
  finalizeDisputeTimeout: 'matchseal:finalize-dispute-timeout',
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
  const callbacks = new Map<number, (event: RendererEvent) => void>()
  let callbackSequence = 0
  let listenerInstalled = false
  type LeaseState =
    | { readonly kind: 'idle' }
    | { readonly kind: 'acquiring' }
    | { readonly kind: 'active'; readonly subscriptionId: string }
    | { readonly kind: 'releasing'; readonly subscriptionId: string; readonly retryCount: number }
    | { readonly kind: 'uncertain'; readonly subscriptionId: string; readonly retryCount: number }
  let leaseState: LeaseState = { kind: 'idle' }
  let transition = Promise.resolve()
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryAuthorized = false
  let acquireRetryCount = 0
  const MAX_LEASE_RETRIES = 3
  const LEASE_RETRY_DELAY_MS = 10
  const listener = (_event: unknown, payload: unknown): void => {
    if (!isRendererEvent(payload)) return
    for (const callback of callbacks.values()) {
      try {
        callback(payload)
      } catch {
        // One renderer callback cannot block delivery to the remaining leases.
      }
    }
  }
  const installListener = (): void => {
    if (!listenerInstalled) {
      bridge.on(IPC_CHANNELS.event, listener)
      listenerInstalled = true
    }
  }
  const removeListenerIfIdle = (): void => {
    if (callbacks.size === 0 && listenerInstalled) {
      bridge.removeListener(IPC_CHANNELS.event, listener)
      listenerInstalled = false
    }
  }
  const scheduleRetry = (): void => {
    if (retryTimer !== null) return
    retryTimer = setTimeout(() => {
      retryTimer = null
      retryAuthorized = true
      scheduleReconcile()
    }, LEASE_RETRY_DELAY_MS)
  }
  const releaseUncertainLease = async (state: Extract<LeaseState, { kind: 'uncertain' }>): Promise<boolean> => {
    if (!retryAuthorized) {
      if (state.retryCount < MAX_LEASE_RETRIES) scheduleRetry()
      return false
    }
    retryAuthorized = false
    leaseState = { kind: 'releasing', subscriptionId: state.subscriptionId, retryCount: state.retryCount }
    try {
      await invoke(bridge, IPC_CHANNELS.releaseSubscription, { subscriptionId: state.subscriptionId })
      leaseState = { kind: 'idle' }
      return true
    } catch {
      const retryCount = state.retryCount + 1
      leaseState = { kind: 'uncertain', subscriptionId: state.subscriptionId, retryCount }
      if (retryCount < MAX_LEASE_RETRIES) scheduleRetry()
      return false
    }
  }
  const reconcileSubscription = async (): Promise<void> => {
    for (;;) {
      if (leaseState.kind === 'uncertain') {
        if (!await releaseUncertainLease(leaseState)) return
        continue
      }
      if (callbacks.size > 0) {
        installListener()
        if (leaseState.kind === 'active') return
        if (leaseState.kind !== 'idle') return
        retryAuthorized = false
        leaseState = { kind: 'acquiring' }
        let value: unknown
        try {
          value = await invoke(bridge, IPC_CHANNELS.subscribe, {})
        } catch {
          leaseState = { kind: 'idle' }
          acquireRetryCount += 1
          if (acquireRetryCount < MAX_LEASE_RETRIES && callbacks.size > 0) scheduleRetry()
          return
        }
        if (!isSubscriptionAck(value)) {
          leaseState = { kind: 'idle' }
          acquireRetryCount += 1
          if (acquireRetryCount < MAX_LEASE_RETRIES && callbacks.size > 0) scheduleRetry()
          return
        }
        acquireRetryCount = 0
        leaseState = { kind: 'active', subscriptionId: value.subscriptionId }
        continue
      }
      removeListenerIfIdle()
      if (leaseState.kind === 'idle') return
      if (leaseState.kind !== 'active') return
      const id = leaseState.subscriptionId
      leaseState = { kind: 'releasing', subscriptionId: id, retryCount: 0 }
      try {
        await invoke(bridge, IPC_CHANNELS.releaseSubscription, { subscriptionId: id })
      } catch {
        leaseState = { kind: 'uncertain', subscriptionId: id, retryCount: 0 }
        scheduleRetry()
        return
      }
      leaseState = { kind: 'idle' }
    }
  }
  const scheduleReconcile = (): void => {
    transition = transition.then(reconcileSubscription, reconcileSubscription).catch(() => undefined)
  }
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
    openDispute: (payload: unknown) => invoke(bridge, IPC_CHANNELS.openDispute, payload),
    resolveDispute: (payload: unknown) => invoke(bridge, IPC_CHANNELS.resolveDispute, payload),
    refundFixture: (payload: unknown) => invoke(bridge, IPC_CHANNELS.refundFixture, payload),
    finalizeDisputeTimeout: (payload: unknown) => invoke(bridge, IPC_CHANNELS.finalizeDisputeTimeout, payload),
    fundFixture: (payload: unknown) => invoke(bridge, IPC_CHANNELS.fundFixture, payload),
    settleFixture: (payload: unknown) => invoke(bridge, IPC_CHANNELS.settleFixture, payload),
    exportProof: (payload: unknown) => invoke(bridge, IPC_CHANNELS.exportProof, payload),
    subscribe(callback: (event: RendererEvent) => void): () => void {
      const token = ++callbackSequence
      callbacks.set(token, callback)
      installListener()
      scheduleReconcile()
      let active = true
      return () => {
        if (!active) return
        active = false
        callbacks.delete(token)
        removeListenerIfIdle()
        scheduleReconcile()
      }
    }
  })
}

export type MatchSealApi = ReturnType<typeof createPreloadApi>

import {
  IPC_CHANNELS,
  RendererEventSchema,
  parseIpcResponse,
  type CommandChannel,
  type IpcResult,
  type PublicError,
  type RendererEvent,
  type RequestFor,
  type ResponseFor
} from '../shared/contracts.js'

export interface IpcRendererFacade {
  invoke(channel: string, payload: unknown): Promise<unknown>
  on(channel: string, listener: (event: unknown, payload: unknown) => void): void
  removeListener(channel: string, listener: (event: unknown, payload: unknown) => void): void
}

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

async function invoke<Channel extends CommandChannel>(
  bridge: IpcRendererFacade,
  channel: Channel,
  payload: RequestFor<Channel>
): Promise<ResponseFor<Channel>> {
  let result: unknown
  try {
    result = await bridge.invoke(channel, payload)
  } catch (error) {
    return Promise.reject(frozenPublicError(error))
  }
  const typed = result as IpcResult
  if (typed?.ok === true) {
    try {
      return parseIpcResponse(channel, typed.value)
    } catch (error) {
      return Promise.reject(frozenPublicError(error))
    }
  }
  if (typed?.ok === false) return Promise.reject(frozenPublicError(typed.error))
  return Promise.reject(frozenPublicError(null))
}

function isRendererEvent(payload: unknown): payload is RendererEvent {
  return RendererEventSchema.safeParse(payload).success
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
  const LEASE_RECOVERY_DELAY_MS = 1_000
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
  const scheduleRetry = (delay = LEASE_RETRY_DELAY_MS): void => {
    if (retryTimer !== null) return
    retryTimer = setTimeout(() => {
      retryTimer = null
      retryAuthorized = true
      scheduleReconcile()
    }, delay)
  }
  const releaseUncertainLease = async (state: Extract<LeaseState, { kind: 'uncertain' }>): Promise<boolean> => {
    if (!retryAuthorized) {
      if (state.retryCount < MAX_LEASE_RETRIES) scheduleRetry()
      else if (callbacks.size > 0) scheduleRetry(LEASE_RECOVERY_DELAY_MS)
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
      else if (callbacks.size > 0) scheduleRetry(LEASE_RECOVERY_DELAY_MS)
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
        let value: ResponseFor<typeof IPC_CHANNELS.subscribe>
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
    createProfile: (payload: RequestFor<typeof IPC_CHANNELS.createProfile>) => invoke(bridge, IPC_CHANNELS.createProfile, payload),
    getProfile: (payload: RequestFor<typeof IPC_CHANNELS.getProfile>) => invoke(bridge, IPC_CHANNELS.getProfile, payload),
    createFixture: (payload: RequestFor<typeof IPC_CHANNELS.createFixture>) => invoke(bridge, IPC_CHANNELS.createFixture, payload),
    createRoleInvite: (payload: RequestFor<typeof IPC_CHANNELS.createRoleInvite>) => invoke(bridge, IPC_CHANNELS.createRoleInvite, payload),
    joinFixture: (payload: RequestFor<typeof IPC_CHANNELS.joinFixture>) => invoke(bridge, IPC_CHANNELS.joinFixture, payload),
    appendEvent: (payload: RequestFor<typeof IPC_CHANNELS.appendEvent>) => invoke(bridge, IPC_CHANNELS.appendEvent, payload),
    getSnapshot: (payload: RequestFor<typeof IPC_CHANNELS.getSnapshot>) => invoke(bridge, IPC_CHANNELS.getSnapshot, payload),
    draftIncident: (payload: RequestFor<typeof IPC_CHANNELS.draftIncident>) => invoke(bridge, IPC_CHANNELS.draftIncident, payload),
    proposeReport: (payload: RequestFor<typeof IPC_CHANNELS.proposeReport>) => invoke(bridge, IPC_CHANNELS.proposeReport, payload),
    acceptReport: (payload: RequestFor<typeof IPC_CHANNELS.acceptReport>) => invoke(bridge, IPC_CHANNELS.acceptReport, payload),
    openDispute: (payload: RequestFor<typeof IPC_CHANNELS.openDispute>) => invoke(bridge, IPC_CHANNELS.openDispute, payload),
    resolveDispute: (payload: RequestFor<typeof IPC_CHANNELS.resolveDispute>) => invoke(bridge, IPC_CHANNELS.resolveDispute, payload),
    refundFixture: (payload: RequestFor<typeof IPC_CHANNELS.refundFixture>) => invoke(bridge, IPC_CHANNELS.refundFixture, payload),
    finalizeDisputeTimeout: (payload: RequestFor<typeof IPC_CHANNELS.finalizeDisputeTimeout>) => invoke(bridge, IPC_CHANNELS.finalizeDisputeTimeout, payload),
    fundFixture: (payload: RequestFor<typeof IPC_CHANNELS.fundFixture>) => invoke(bridge, IPC_CHANNELS.fundFixture, payload),
    settleFixture: (payload: RequestFor<typeof IPC_CHANNELS.settleFixture>) => invoke(bridge, IPC_CHANNELS.settleFixture, payload),
    exportProof: (payload: RequestFor<typeof IPC_CHANNELS.exportProof>) => invoke(bridge, IPC_CHANNELS.exportProof, payload),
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

import { useCallback, useEffect, useRef, useState } from 'react'

import type { CommandName, PublicError, WorkspaceSnapshot } from '../../../shared/contracts.js'
import { runGuardedCommand } from './commandGate.js'
import type { MatchSealBridge } from './types.js'

interface RefreshRun {
  readonly bridge: MatchSealBridge
  readonly fixtureId: string
  readonly generation: number
  promise: Promise<void>
  queued: boolean
}

function publicMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null && typeof (error as PublicError).message === 'string') {
    return (error as PublicError).message
  }
  if (error instanceof Error) return error.message
  return 'The operation could not be completed.'
}

export function useMatchSeal(bridge: MatchSealBridge) {
  const [workspace, setWorkspace] = useState<WorkspaceSnapshot | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const contextGeneration = useRef(0)
  const requestSequence = useRef(0)
  const mutationSequence = useRef(0)
  const busyOwner = useRef<number | null>(null)
  const mounted = useRef(true)
  const bridgeRef = useRef(bridge)
  const workspaceRef = useRef<WorkspaceSnapshot | null>(null)
  const refreshInFlight = useRef<RefreshRun | null>(null)
  const announcedEventCount = useRef({ generation: 0, fixtureId: '', count: 0 })

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (bridgeRef.current === bridge) return
    bridgeRef.current = bridge
    contextGeneration.current += 1
    mutationSequence.current += 1
    busyOwner.current = null
    setBusy(false)
    announcedEventCount.current = { generation: contextGeneration.current, fixtureId: '', count: 0 }
  }, [bridge])

  const adoptWorkspace = useCallback((next: WorkspaceSnapshot) => {
    if (workspaceRef.current?.fixture.fixtureId !== next.fixture.fixtureId) contextGeneration.current += 1
    mutationSequence.current += 1
    busyOwner.current = null
    setBusy(false)
    announcedEventCount.current = {
      generation: contextGeneration.current,
      fixtureId: next.fixture.fixtureId,
      count: next.canonical.eventCount
    }
    workspaceRef.current = next
    setWorkspace(next)
    setError(null)
  }, [])

  const commitSnapshot = useCallback((next: WorkspaceSnapshot) => {
    workspaceRef.current = next
    setWorkspace(next)
  }, [])

  const refresh = useCallback(async () => {
    const fixtureId = workspace?.fixture.fixtureId
    if (fixtureId === undefined) return
    const activeGeneration = contextGeneration.current
    const existing = refreshInFlight.current
    if (existing !== null && existing.bridge === bridge && existing.fixtureId === fixtureId &&
      existing.generation === activeGeneration) {
      existing.queued = true
      return existing.promise
    }
    const sequence = ++requestSequence.current
    const run: RefreshRun = {
      bridge,
      fixtureId,
      generation: activeGeneration,
      promise: Promise.resolve(),
      queued: false
    }
    const task = (async () => {
      try {
        const next = await bridge.getSnapshot({ fixtureId })
        const hint = announcedEventCount.current
        if (hint.generation === activeGeneration && hint.fixtureId === fixtureId &&
          next.canonical.eventCount < hint.count) run.queued = true
        if (mounted.current && activeGeneration === contextGeneration.current && bridgeRef.current === bridge &&
          next.fixture.fixtureId === fixtureId && sequence === requestSequence.current) {
          commitSnapshot(next)
        }
      } catch (failure) {
        if (mounted.current && activeGeneration === contextGeneration.current && bridgeRef.current === bridge) {
          setError(publicMessage(failure))
        }
      } finally {
        if (refreshInFlight.current === run) refreshInFlight.current = null
        if (run.queued && mounted.current && run.generation === contextGeneration.current &&
          bridgeRef.current === run.bridge && workspace?.fixture.fixtureId === run.fixtureId) {
          setTimeout(() => { void refresh() }, 25)
        }
      }
    })()
    run.promise = task
    refreshInFlight.current = run
    return task
  }, [bridge, commitSnapshot, workspace?.fixture.fixtureId])

  useEffect(() => {
    const fixtureId = workspace?.fixture.fixtureId
    if (fixtureId === undefined) return
    const activeGeneration = contextGeneration.current
    const release = bridge.subscribe((event) => {
      if (event.fixtureId !== fixtureId || activeGeneration !== contextGeneration.current || bridgeRef.current !== bridge) return
      if (event.type === 'snapshot-changed') {
        const current = announcedEventCount.current
        announcedEventCount.current = {
          generation: activeGeneration,
          fixtureId,
          count: current.generation === activeGeneration && current.fixtureId === fixtureId
            ? Math.max(current.count, event.eventCount)
            : event.eventCount
        }
      }
      void refresh()
    })
    void refresh()
    return release
  }, [bridge, refresh, workspace?.fixture.fixtureId])

  const runSetup = useCallback(async (operation: () => Promise<WorkspaceSnapshot>) => {
    const activeBridge = bridgeRef.current
    const activeGeneration = contextGeneration.current
    const sequence = ++mutationSequence.current
    busyOwner.current = sequence
    setBusy(true)
    setError(null)
    try {
      const next = await operation()
      if (mounted.current && bridgeRef.current === activeBridge && contextGeneration.current === activeGeneration &&
        mutationSequence.current === sequence) {
        adoptWorkspace(next)
      }
    } catch (failure) {
      if (mounted.current && bridgeRef.current === activeBridge && contextGeneration.current === activeGeneration &&
        mutationSequence.current === sequence) setError(publicMessage(failure))
    } finally {
      if (mounted.current && busyOwner.current === sequence) {
        busyOwner.current = null
        setBusy(false)
      }
    }
  }, [adoptWorkspace])

  const runCommand = useCallback(async (
    command: CommandName,
    invoke: () => Promise<unknown>
  ) => {
    if (workspace === null) return false
    const activeBridge = bridge
    const activeWorkspace = workspace
    const activeGeneration = contextGeneration.current
    const sequence = ++mutationSequence.current
    busyOwner.current = sequence
    setBusy(true)
    setError(null)
    try {
      const next = await runGuardedCommand(activeBridge, activeWorkspace, command, invoke)
      if (mounted.current && bridgeRef.current === activeBridge && contextGeneration.current === activeGeneration &&
        mutationSequence.current === sequence && next.fixture.fixtureId === activeWorkspace.fixture.fixtureId) {
        adoptWorkspace(next)
        return true
      }
      return false
    } catch (failure) {
      if (mounted.current && bridgeRef.current === activeBridge && contextGeneration.current === activeGeneration &&
        mutationSequence.current === sequence) {
        setError(publicMessage(failure))
        await refresh()
      }
      return false
    } finally {
      if (mounted.current && busyOwner.current === sequence) {
        busyOwner.current = null
        setBusy(false)
      }
    }
  }, [adoptWorkspace, bridge, refresh, workspace])

  const runSafeAction = useCallback(async (
    invoke: () => Promise<unknown>,
    options: { readonly refreshWorkspace?: boolean } = {}
  ) => {
    if (workspace === null) return false
    const activeBridge = bridge
    const fixtureId = workspace.fixture.fixtureId
    const activeGeneration = contextGeneration.current
    const sequence = ++mutationSequence.current
    busyOwner.current = sequence
    setBusy(true)
    setError(null)
    try {
      await invoke()
      if (!mounted.current || bridgeRef.current !== activeBridge || contextGeneration.current !== activeGeneration ||
        mutationSequence.current !== sequence) return false
      if (options.refreshWorkspace === false) return true
      const next = await activeBridge.getSnapshot({ fixtureId })
      if (mounted.current && bridgeRef.current === activeBridge && contextGeneration.current === activeGeneration &&
        mutationSequence.current === sequence && next.fixture.fixtureId === fixtureId) {
        adoptWorkspace(next)
        return true
      }
      return false
    } catch (failure) {
      if (mounted.current && bridgeRef.current === activeBridge && contextGeneration.current === activeGeneration &&
        mutationSequence.current === sequence) setError(publicMessage(failure))
      return false
    } finally {
      if (mounted.current && busyOwner.current === sequence) {
        busyOwner.current = null
        setBusy(false)
      }
    }
  }, [adoptWorkspace, bridge, workspace])

  return {
    workspace,
    busy,
    error,
    setError,
    adoptWorkspace,
    runSetup,
    runCommand,
    runSafeAction,
    refresh
  }
}

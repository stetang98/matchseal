// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type { WorkspaceSnapshot } from '../../../shared/contracts.js'
import type { MatchSealBridge } from '../state/types.js'
import { useMatchSeal } from '../state/useMatchSeal.js'
import { fixtureBridge, fixtureSnapshot } from './fixtureBridge.js'

function HookView({ bridge, initial }: { readonly bridge: MatchSealBridge; readonly initial: WorkspaceSnapshot }) {
  const state = useMatchSeal(bridge)
  useEffect(() => { state.adoptWorkspace(initial) }, [initial, state.adoptWorkspace])
  return <output data-testid="workspace">{state.workspace === null ? 'none' : `${state.workspace.fixture.fixtureId}:${state.workspace.canonical.eventCount}`}</output>
}

function MutationView({
  bridge,
  initial,
  setupOperation,
  commandOperation,
  safeOperation
}: {
  readonly bridge: MatchSealBridge
  readonly initial: WorkspaceSnapshot
  readonly setupOperation: () => Promise<WorkspaceSnapshot>
  readonly commandOperation: () => Promise<unknown>
  readonly safeOperation: () => Promise<unknown>
}) {
  const state = useMatchSeal(bridge)
  useEffect(() => { state.adoptWorkspace(initial) }, [initial, state.adoptWorkspace])
  return <>
    <output data-testid="mutation-workspace">{state.workspace === null ? 'none' : `${state.workspace.fixture.fixtureId}:${state.workspace.canonical.eventCount}`}</output>
    <output data-testid="mutation-busy">{state.busy ? 'busy' : 'idle'}</output>
    <button onClick={() => void state.runSetup(setupOperation)}>Setup</button>
    <button onClick={() => void state.runCommand('fundFixture', commandOperation)}>Command</button>
    <button onClick={() => void state.runSafeAction(safeOperation)}>Safe action</button>
  </>
}

describe('useMatchSeal refresh ordering', () => {
  it('does not let an old bridge request overwrite a newly selected fixture', async () => {
    const fixtureA = fixtureSnapshot({ fixture: { ...fixtureSnapshot().fixture, fixtureId: 'fixture-a' } })
    const fixtureB = fixtureSnapshot({ fixture: { ...fixtureSnapshot().fixture, fixtureId: 'fixture-b' } })
    let resolveA!: (value: WorkspaceSnapshot) => void
    const staleRequest = new Promise<WorkspaceSnapshot>((resolve) => { resolveA = resolve })
    const first = fixtureBridge(fixtureA)
    const firstGetSnapshot = vi.spyOn(first.bridge, 'getSnapshot').mockImplementation(async () => staleRequest)
    const second = fixtureBridge(fixtureB)
    const view = render(<HookView bridge={first.bridge} initial={fixtureA} />)
    await waitFor(() => expect(firstGetSnapshot).toHaveBeenCalled())

    view.rerender(<HookView bridge={second.bridge} initial={fixtureB} />)
    await waitFor(() => expect(screen.getByTestId('workspace')).toHaveTextContent('fixture-b:3'))
    await act(async () => { resolveA(fixtureA); await staleRequest })

    expect(screen.getByTestId('workspace')).toHaveTextContent('fixture-b:3')
    expect(second.bridge.getSnapshot).toHaveBeenCalled()
  })

  it('refreshes again when an event-count hint is ahead of the first snapshot response', async () => {
    const one = fixtureSnapshot({ canonical: { ...fixtureSnapshot().canonical, eventCount: 1 }, events: fixtureSnapshot().events.slice(0, 1) })
    const two = fixtureSnapshot({ canonical: { ...fixtureSnapshot().canonical, eventCount: 2 }, events: fixtureSnapshot().events.slice(0, 2) })
    const three = fixtureSnapshot()
    const harness = fixtureBridge(one)
    let publish: Parameters<MatchSealBridge['subscribe']>[0] | null = null
    vi.spyOn(harness.bridge, 'subscribe').mockImplementation((callback) => { publish = callback; return () => undefined })
    const responses = [one, two, three]
    const getSnapshot = vi.spyOn(harness.bridge, 'getSnapshot').mockImplementation(async () => responses.shift() ?? three)
    render(<HookView bridge={harness.bridge} initial={one} />)
    await waitFor(() => expect(getSnapshot).toHaveBeenCalledOnce())

    act(() => { publish?.({ type: 'snapshot-changed', fixtureId: one.fixture.fixtureId, eventCount: 3 }) })

    await waitFor(() => expect(screen.getByTestId('workspace')).toHaveTextContent(`${one.fixture.fixtureId}:3`))
    expect(getSnapshot).toHaveBeenCalledTimes(3)
  })

  it('does not let a stale setup completion replace a newer fixture', async () => {
    const fixtureA = fixtureSnapshot({ fixture: { ...fixtureSnapshot().fixture, fixtureId: 'fixture-a' } })
    const fixtureB = fixtureSnapshot({ fixture: { ...fixtureSnapshot().fixture, fixtureId: 'fixture-b' } })
    const harness = fixtureBridge(fixtureA)
    let resolveSetup!: (value: WorkspaceSnapshot) => void
    const setupOperation = vi.fn(() => new Promise<WorkspaceSnapshot>((resolve) => { resolveSetup = resolve }))
    const view = render(<MutationView bridge={harness.bridge} initial={fixtureA} setupOperation={setupOperation}
      commandOperation={async () => undefined} safeOperation={async () => undefined} />)
    fireEvent.click(screen.getByRole('button', { name: 'Setup' }))
    await waitFor(() => expect(setupOperation).toHaveBeenCalledOnce())

    view.rerender(<MutationView bridge={harness.bridge} initial={fixtureB} setupOperation={setupOperation}
      commandOperation={async () => undefined} safeOperation={async () => undefined} />)
    await waitFor(() => expect(screen.getByTestId('mutation-workspace')).toHaveTextContent('fixture-b'))
    await act(async () => { resolveSetup(fixtureA) })

    expect(screen.getByTestId('mutation-workspace')).toHaveTextContent('fixture-b')
    expect(screen.getByTestId('mutation-busy')).toHaveTextContent('idle')
  })

  it('does not let stale command or safe-action completions overwrite a newer fixture', async () => {
    const base = fixtureSnapshot()
    const allowed = {
      allowed: true as const,
      review: null
    }
    const fixtureA = fixtureSnapshot({
      fixture: { ...base.fixture, fixtureId: 'fixture-a' },
      capabilities: { ...base.capabilities, commands: { ...base.capabilities.commands, fundFixture: allowed } }
    })
    const fixtureB = fixtureSnapshot({ fixture: { ...base.fixture, fixtureId: 'fixture-b' } })
    const harness = fixtureBridge(fixtureA)
    let resolveCommand!: () => void
    let resolveSafe!: () => void
    const commandOperation = vi.fn(() => new Promise<void>((resolve) => { resolveCommand = resolve }))
    const safeOperation = vi.fn(() => new Promise<void>((resolve) => { resolveSafe = resolve }))
    const stableSetup = async () => fixtureA
    const view = render(<MutationView bridge={harness.bridge} initial={fixtureA} setupOperation={stableSetup}
      commandOperation={commandOperation} safeOperation={safeOperation} />)

    fireEvent.click(screen.getByRole('button', { name: 'Command' }))
    await waitFor(() => expect(commandOperation).toHaveBeenCalledOnce())
    view.rerender(<MutationView bridge={harness.bridge} initial={fixtureB} setupOperation={stableSetup}
      commandOperation={commandOperation} safeOperation={safeOperation} />)
    await waitFor(() => expect(screen.getByTestId('mutation-workspace')).toHaveTextContent('fixture-b'))
    await act(async () => { resolveCommand() })
    expect(screen.getByTestId('mutation-workspace')).toHaveTextContent('fixture-b')
    expect(screen.getByTestId('mutation-busy')).toHaveTextContent('idle')

    view.rerender(<MutationView bridge={harness.bridge} initial={fixtureA} setupOperation={stableSetup}
      commandOperation={commandOperation} safeOperation={safeOperation} />)
    await waitFor(() => expect(screen.getByTestId('mutation-workspace')).toHaveTextContent('fixture-a'))
    fireEvent.click(screen.getByRole('button', { name: 'Safe action' }))
    await waitFor(() => expect(safeOperation).toHaveBeenCalledOnce())
    view.rerender(<MutationView bridge={harness.bridge} initial={fixtureB} setupOperation={stableSetup}
      commandOperation={commandOperation} safeOperation={safeOperation} />)
    await waitFor(() => expect(screen.getByTestId('mutation-workspace')).toHaveTextContent('fixture-b'))
    await act(async () => { resolveSafe() })
    expect(screen.getByTestId('mutation-workspace')).toHaveTextContent('fixture-b')
    expect(screen.getByTestId('mutation-busy')).toHaveTextContent('idle')
  })

  it('continues applying subscription updates after a same-fixture mutation commits', async () => {
    const base = fixtureSnapshot()
    const harness = fixtureBridge(base)
    render(<MutationView bridge={harness.bridge} initial={base} setupOperation={async () => base}
      commandOperation={async () => undefined} safeOperation={async () => undefined} />)
    fireEvent.click(screen.getByRole('button', { name: 'Safe action' }))
    await waitFor(() => expect(screen.getByTestId('mutation-busy')).toHaveTextContent('idle'))
    const changed = fixtureSnapshot({
      canonical: { ...base.canonical, eventCount: 4 },
      events: [...base.events, {
        eventId: 'incident-4', writerRole: 'referee', lamportTime: 4, eventType: 'incident',
        payload: { minute: 74, summary: 'Reviewed incident.', people: [] },
        createdAt: '2026-07-12T13:40:00.000Z'
      }]
    })

    act(() => { harness.publish(changed) })

    await waitFor(() => expect(screen.getByTestId('mutation-workspace')).toHaveTextContent('final-2026:4'))
  })
})

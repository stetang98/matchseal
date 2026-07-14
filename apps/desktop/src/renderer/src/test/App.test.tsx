// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { App } from '../App.js'
import { parsedMinute } from '../components/EventEditor.js'
import { fixtureBridge, fixtureSnapshot } from './fixtureBridge.js'

describe('MatchSeal official console', () => {
  it.each(['', '1.5', '1e-324', '42.000000000000001'])('rejects non-canonical minute text %j', (value) => {
    expect(parsedMinute(value)).toBeNull()
  })
  it('renders canonical operational state without overstating zero receipts', async () => {
    const { bridge } = fixtureBridge()
    render(<App bridge={bridge} initialWorkspace={fixtureSnapshot()} />)

    expect(await screen.findByText('Converged')).toBeVisible()
    expect(screen.getByText('Local model ready')).toBeVisible()
    expect(screen.getByText('Wallet ready')).toBeVisible()
    expect(screen.getByLabelText('Harbor United 1, Civic Athletic 0')).toBeVisible()
    expect(screen.getByText('0', { selector: '.summary-list dd' })).toBeVisible()
    expect(screen.queryByText('Settlement verified')).not.toBeInTheDocument()
  })

  it('keeps settlement blocked until both captains accept', async () => {
    const snapshot = fixtureSnapshot({
      canonical: {
        ...fixtureSnapshot().canonical,
        reportAcceptances: { home: `0x${'a'.repeat(64)}`, away: null }
      }
    })
    const { bridge } = fixtureBridge(snapshot)
    render(<App bridge={bridge} initialWorkspace={snapshot} />)

    expect(await screen.findByText('1 of 2 captain approvals')).toBeVisible()
    const settleButton = screen.getByRole('button', { name: /settle fee/i })
    expect(settleButton).toBeDisabled()

    const reasonId = settleButton.getAttribute('aria-describedby')
    expect(reasonId).toBeTruthy()
    expect(document.getElementById(reasonId!)).toBeVisible()
    expect(document.getElementById(reasonId!)).toHaveTextContent('Not available for this role')
  })

  it('rechecks capability state when a disabled command is forced clickable', async () => {
    const snapshot = fixtureSnapshot()
    const { bridge } = fixtureBridge(snapshot)
    render(<App bridge={bridge} initialWorkspace={snapshot} />)

    const button = await screen.findByRole('button', { name: /settle fee/i })
    button.removeAttribute('disabled')
    expect(button).not.toBeDisabled()
    fireEvent.click(button)

    await waitFor(() => expect(bridge.settleFixture).not.toHaveBeenCalled())
  })

  it('exposes keyboard-operable mobile workspace tabs', async () => {
    const user = userEvent.setup()
    const { bridge } = fixtureBridge()
    render(<App bridge={bridge} initialWorkspace={fixtureSnapshot()} />)

    const actions = screen.getByRole('tab', { name: 'Actions' })
    await user.click(actions)
    expect(actions).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel', { name: 'Actions' })).toBeVisible()
    await user.keyboard('{ArrowLeft}')
    expect(screen.getByRole('tab', { name: 'Timeline' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Timeline' })).toHaveFocus()
  })

  it('presents the match as a staged settlement console', async () => {
    const user = userEvent.setup()
    const { bridge } = fixtureBridge()
    render(<App bridge={bridge} initialWorkspace={fixtureSnapshot()} />)

    expect(await screen.findByRole('navigation', { name: 'Console sections' })).toBeVisible()
    expect(screen.getByText('Record', { selector: '.workflow-step b' })).toBeVisible()
    expect(screen.getByText('Reach consensus', { selector: '.workflow-step b' })).toBeVisible()
    expect(screen.getByText('Settle', { selector: '.workflow-step b' })).toBeVisible()
    expect(screen.getByText('Settle referee fee')).toBeVisible()
    expect(screen.getByText('Funding required')).toBeVisible()
    expect(screen.getByText('Open-mint demo token units')).toBeVisible()
    expect(screen.queryByText(/USDT units secured/i)).not.toBeInTheDocument()

    const settlement = screen.getByRole('button', { name: 'Report & settlement' })
    await user.click(settlement)
    expect(settlement).toHaveAttribute('aria-current', 'page')
  })

  it('uses the recorded full-time minute for extra-time fixtures', async () => {
    const base = fixtureSnapshot()
    const snapshot = fixtureSnapshot({
      events: base.events.map((event) => event.eventType === 'fullTime'
        ? { ...event, payload: { minute: 120 } }
        : event)
    })
    const { bridge } = fixtureBridge(snapshot)
    render(<App bridge={bridge} initialWorkspace={snapshot} />)

    expect(await screen.findByText("120'", { selector: '.fixture-score-state span' })).toBeVisible()
  })

  it('invalidates an open financial review when canonical capabilities change', async () => {
    const base = fixtureSnapshot()
    const ready = fixtureSnapshot({
      canonical: { ...base.canonical, reportAcceptances: { home: `0x${'a'.repeat(64)}`, away: `0x${'a'.repeat(64)}` } },
      capabilities: {
        ...base.capabilities,
        commands: {
          ...base.capabilities.commands,
          settleFixture: {
            allowed: true,
            review: {
              kind: 'transaction', role: 'organizer', fixtureId: 'final-2026', chainId: 11_155_111,
              chainName: 'Sepolia', contractAddress: `0x${'1'.repeat(40)}`, recipientAddress: `0x${'2'.repeat(40)}`,
              assetAddress: `0x${'3'.repeat(40)}`, amountUnits: '1000000', maxNetworkFeeUnits: '200000000000000'
            }
          }
        }
      }
    })
    const harness = fixtureBridge(ready)
    const user = userEvent.setup()
    render(<App bridge={harness.bridge} initialWorkspace={ready} />)

    await user.click(await screen.findByRole('button', { name: 'Settle fee' }))
    expect(screen.getByRole('dialog', { name: 'Settle referee fee' })).toBeVisible()

    const changed = fixtureSnapshot({
      capabilities: {
        ...base.capabilities,
        version: `0x${'c'.repeat(64)}`,
        commands: { ...base.capabilities.commands, settleFixture: { allowed: false, reason: 'DISPUTE_OPEN' } }
      }
    })
    await act(async () => { harness.publish(changed) })

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(harness.bridge.settleFixture).not.toHaveBeenCalled()
    expect(screen.getByText(/review expired/i)).toBeVisible()
  })

  it('identifies the dispute raiser and exposes report evidence comparison', async () => {
    const base = fixtureSnapshot()
    const disputed = fixtureSnapshot({
      canonical: {
        ...base.canonical,
        unresolvedDisputes: [{ eventId: 'dispute-1', raisedBy: 'away', reasonHash: `0x${'d'.repeat(64)}` }]
      }
    })
    const { bridge } = fixtureBridge(disputed)
    render(<App bridge={bridge} initialWorkspace={disputed} />)

    expect(await screen.findByText('Disputed by away captain')).toBeVisible()
    fireEvent.click(screen.getByText('Compare report evidence'))
    expect(screen.getByText('Current report')).toBeVisible()
    expect(screen.getByText('Proposed report')).toBeVisible()
  })

  it('does not label an unverified canonical receipt event as verified', async () => {
    const base = fixtureSnapshot()
    const receiptEvent = {
      eventId: 'settlement-receipt-1', writerRole: 'organizer' as const, lamportTime: 4,
      eventType: 'settlementReceipt' as const, payload: { transactionHash: `0x${'e'.repeat(64)}` },
      createdAt: '2026-07-12T14:00:00.000Z'
    }
    const unverified = fixtureSnapshot({
      events: [...base.events, receiptEvent],
      canonical: {
        ...base.canonical,
        eventCount: 4,
        settlement: { eventId: receiptEvent.eventId, transactionHash: receiptEvent.payload.transactionHash }
      },
      proof: { verifiedReceiptCount: 0, settlementReceiptVerified: false }
    })
    const { bridge } = fixtureBridge(unverified)
    render(<App bridge={bridge} initialWorkspace={unverified} />)

    expect(await screen.findByText('Settlement receipt recorded - verification pending')).toBeVisible()
    expect(screen.queryByText('Settlement receipt verified')).not.toBeInTheDocument()
  })

  it('requires human editing and a target before confirming a local correction draft', async () => {
    const referee = fixtureSnapshot({ fixture: { ...fixtureSnapshot().fixture, localRole: 'referee' } })
    const harness = fixtureBridge(referee)
    vi.spyOn(harness.bridge, 'draftIncident').mockResolvedValue({
      eventType: 'correction', minute: null, category: 'procedure', summary: 'Correct the recorded scorer.',
      people: [], ruleCardIds: ['law-10'], confidence: 0.72, needsHumanReview: true,
      source: 'qvac-local', modelId: 'qvac-local-match-official-v1'
    })
    const append = vi.spyOn(harness.bridge, 'appendEvent')
    const user = userEvent.setup()
    render(<App bridge={harness.bridge} initialWorkspace={referee} />)

    await user.type(await screen.findByLabelText('Official note'), 'The scorer was recorded incorrectly.')
    await user.click(screen.getByRole('button', { name: 'Draft locally' }))
    await user.selectOptions(await screen.findByLabelText('QVAC target event'), 'goal-1')
    const reviewed = screen.getByLabelText('Reviewed official text')
    await user.clear(reviewed)
    await user.type(reviewed, 'Replace the scorer after official review.')
    await user.click(screen.getByRole('button', { name: 'Confirm as event' }))

    expect(append).toHaveBeenCalledWith({
      fixtureId: referee.fixture.fixtureId,
      draft: { eventType: 'correction', payload: { targetEventId: 'goal-1', reason: 'Replace the scorer after official review.' } }
    })
  })

  it('requires a human-entered minute when a local incident draft has no minute', async () => {
    const referee = fixtureSnapshot({ fixture: { ...fixtureSnapshot().fixture, localRole: 'referee' } })
    const harness = fixtureBridge(referee)
    vi.spyOn(harness.bridge, 'draftIncident').mockResolvedValue({
      eventType: 'incident', minute: null, category: 'discipline', summary: 'Late challenge.',
      people: ['Player 7'], ruleCardIds: ['law-12'], confidence: 0.8, needsHumanReview: true,
      source: 'qvac-local', modelId: 'qvac-local-match-official-v1'
    })
    const append = vi.spyOn(harness.bridge, 'appendEvent')
    const user = userEvent.setup()
    render(<App bridge={harness.bridge} initialWorkspace={referee} />)

    await user.type(await screen.findByLabelText('Official note'), 'Review this incident.')
    await user.click(screen.getByRole('button', { name: 'Draft locally' }))
    await user.click(await screen.findByRole('button', { name: 'Confirm as event' }))

    expect(screen.getByRole('alert')).toHaveTextContent('Review the local draft fields')
    expect(append).not.toHaveBeenCalled()
  })

  it('offers only unsuperseded match content as correction targets', async () => {
    const base = fixtureSnapshot()
    const correction = {
      eventId: 'correction-1', writerRole: 'referee' as const, lamportTime: 4,
      eventType: 'correction' as const, payload: { targetEventId: 'goal-1', reason: 'Official correction' },
      createdAt: '2026-07-12T13:40:00.000Z'
    }
    const control = {
      eventId: 'receipt-1', writerRole: 'organizer' as const, lamportTime: 5,
      eventType: 'settlementReceipt' as const, payload: { transactionHash: `0x${'e'.repeat(64)}` },
      createdAt: '2026-07-12T13:41:00.000Z'
    }
    const currentGoal = {
      eventId: 'goal-2', writerRole: 'referee' as const, lamportTime: 6,
      eventType: 'goal' as const, payload: { minute: 70, side: 'away', scorer: 'Jamie Rivera' },
      createdAt: '2026-07-12T13:42:00.000Z'
    }
    const referee = fixtureSnapshot({
      fixture: { ...base.fixture, localRole: 'referee' },
      events: [...base.events, correction, control, currentGoal]
    })
    const { bridge } = fixtureBridge(referee)
    const user = userEvent.setup()
    render(<App bridge={bridge} initialWorkspace={referee} />)

    await user.selectOptions(await screen.findByLabelText('Event type'), 'correction')
    const targets = screen.getByLabelText('Target event')
    expect(targets).not.toHaveTextContent('goal - goal-1')
    expect(targets).not.toHaveTextContent('correction - correction-1')
    expect(targets).not.toHaveTextContent('settlementReceipt - receipt-1')
    expect(targets).not.toHaveTextContent('kickoff - kickoff-1')
    expect(targets).not.toHaveTextContent('fullTime - full-time-1')
    expect(targets).toHaveTextContent('goal - goal-2')
  })

  it('does not commit a QVAC response after switching fixture context', async () => {
    const base = fixtureSnapshot()
    const fixtureA = fixtureSnapshot({ fixture: { ...base.fixture, fixtureId: 'fixture-a', localRole: 'referee' } })
    const fixtureB = fixtureSnapshot({ fixture: { ...base.fixture, fixtureId: 'fixture-b', localRole: 'referee' } })
    const first = fixtureBridge(fixtureA)
    const second = fixtureBridge(fixtureB)
    let resolveDraft!: (value: Awaited<ReturnType<typeof first.bridge.draftIncident>>) => void
    const pending = new Promise<Awaited<ReturnType<typeof first.bridge.draftIncident>>>((resolve) => { resolveDraft = resolve })
    vi.spyOn(first.bridge, 'draftIncident').mockImplementation(async () => pending)
    const user = userEvent.setup()
    const view = render(<App bridge={first.bridge} initialWorkspace={fixtureA} />)
    await user.type(await screen.findByLabelText('Official note'), 'Review this incident.')
    await user.click(screen.getByRole('button', { name: 'Draft locally' }))
    await waitFor(() => expect(first.bridge.draftIncident).toHaveBeenCalledOnce())

    view.rerender(<App bridge={second.bridge} initialWorkspace={fixtureB} />)
    await act(async () => { resolveDraft({
      eventType: 'incident', minute: 52, category: 'discipline', summary: 'Old fixture draft.', people: [],
      ruleCardIds: ['law-12'], confidence: 0.8, needsHumanReview: true,
      source: 'qvac-local', modelId: 'qvac-local-match-official-v1'
    }) })

    expect(screen.queryByText('Human review required')).not.toBeInTheDocument()
  })

  it('rejects a correction target superseded before captain submission', async () => {
    const base = fixtureSnapshot()
    const captain = fixtureSnapshot({ fixture: { ...base.fixture, localRole: 'homeCaptain' } })
    const harness = fixtureBridge(captain)
    const append = vi.spyOn(harness.bridge, 'appendEvent')
    const user = userEvent.setup()
    render(<App bridge={harness.bridge} initialWorkspace={captain} />)
    await user.selectOptions(await screen.findByLabelText('Correction target'), 'goal-1')
    await user.type(screen.getByLabelText('Correction request reason'), 'Review scorer.')
    const changed = fixtureSnapshot({
      fixture: { ...captain.fixture, localRole: 'homeCaptain' },
      canonical: { ...captain.canonical, currentContentRevisionHash: `0x${'c'.repeat(64)}` },
      events: [...captain.events, {
        eventId: 'peer-correction', writerRole: 'referee', lamportTime: 4, eventType: 'correction',
        payload: { targetEventId: 'goal-1', reason: 'Corrected by referee.' },
        createdAt: '2026-07-12T13:40:00.000Z'
      }]
    })
    await act(async () => { harness.publish(changed) })
    await waitFor(() => expect(screen.getByLabelText('Correction target')).toHaveValue(''))
    await user.click(screen.getByRole('button', { name: 'Request correction' }))

    expect(screen.getByRole('alert')).toHaveTextContent('Choose an event')
    expect(append).not.toHaveBeenCalled()
  })

  it('lets a captain request a correction without exposing referee-only correction controls', async () => {
    const captain = fixtureSnapshot({ fixture: { ...fixtureSnapshot().fixture, localRole: 'homeCaptain' } })
    const harness = fixtureBridge(captain)
    const append = vi.spyOn(harness.bridge, 'appendEvent')
    const user = userEvent.setup()
    render(<App bridge={harness.bridge} initialWorkspace={captain} />)

    await user.selectOptions(await screen.findByLabelText('Correction target'), 'goal-1')
    await user.type(screen.getByLabelText('Correction request reason'), 'Please review the scorer identity.')
    await user.click(screen.getByRole('button', { name: 'Request correction' }))

    expect(append).toHaveBeenCalledWith({
      fixtureId: captain.fixture.fixtureId,
      draft: { eventType: 'correctionRequest', payload: { targetEventId: 'goal-1', reason: 'Please review the scorer identity.' } }
    })
    expect(screen.queryByRole('option', { name: 'Correction request' })).not.toBeInTheDocument()
  })

  it('lets the organizer generate and copy a bounded signed role invite', async () => {
    const harness = fixtureBridge()
    vi.spyOn(harness.bridge, 'createRoleInvite').mockResolvedValue({
      fixtureId: 'final-2026', role: 'referee', invite: 'signed-invite', expiresAt: '2099-01-01T00:00:00.000Z'
    })
    const user = userEvent.setup()
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    render(<App bridge={harness.bridge} initialWorkspace={fixtureSnapshot()} />)

    await user.click(await screen.findByRole('button', { name: 'Generate referee invite' }))

    expect(harness.bridge.createRoleInvite).toHaveBeenCalledWith({ fixtureId: 'final-2026', role: 'referee' })
    expect(screen.getByLabelText('Referee signed invite')).toHaveValue('signed-invite')
    expect(screen.getByText('Jan 1, 2099, 12:00 AM UTC')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Copy referee invite' }))
    expect(writeText).toHaveBeenCalledWith('signed-invite')
    expect(await screen.findByText('Referee invite copied.')).toBeVisible()
  })

  it('marks a role invite expired and prevents copying it', async () => {
    vi.useFakeTimers()
    vi.setSystemTime('2026-07-12T00:00:00.000Z')
    const harness = fixtureBridge()
    const view = render(<App bridge={harness.bridge} initialWorkspace={fixtureSnapshot()} />)
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Generate referee invite' }))
        await Promise.resolve()
      })
      await act(async () => { await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000 + 1) })

      expect(screen.getByText('Expired')).toBeVisible()
      expect(screen.getByRole('button', { name: 'Copy referee invite' })).toBeDisabled()
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it('keeps a newly issued invite when an unrelated snapshot refresh would fail', async () => {
    const harness = fixtureBridge()
    const getSnapshot = vi.spyOn(harness.bridge, 'getSnapshot')
    const user = userEvent.setup()
    render(<App bridge={harness.bridge} initialWorkspace={fixtureSnapshot()} />)
    await waitFor(() => expect(getSnapshot).toHaveBeenCalled())
    getSnapshot.mockClear()
    getSnapshot.mockRejectedValue(new Error('transient snapshot failure'))

    await user.click(await screen.findByRole('button', { name: 'Generate referee invite' }))

    expect(screen.getByLabelText('Referee signed invite')).toHaveValue('signed-invite')
    expect(getSnapshot).not.toHaveBeenCalled()
  })

  it('shows a sanitized create or join failure before a fixture exists', async () => {
    const harness = fixtureBridge()
    vi.spyOn(harness.bridge, 'joinFixture').mockRejectedValue({
      code: 'ROOM_UNAVAILABLE',
      message: 'Room is unavailable.'
    })
    const user = userEvent.setup()
    render(<App bridge={harness.bridge} />)

    await user.click(screen.getByRole('button', { name: /^Join$/ }))
    await user.type(screen.getByLabelText('Invite'), 'signed-invite')
    await user.click(screen.getByRole('button', { name: 'Join fixture' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Room is unavailable.')
  })
})

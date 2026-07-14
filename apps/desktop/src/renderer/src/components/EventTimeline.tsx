import { AlertTriangle, Check, ChevronDown, Circle, CircleDollarSign, Flag, Goal, RotateCcw, ShieldAlert, UserRoundX } from 'lucide-react'

import type { WorkspaceSnapshot } from '../../../shared/contracts.js'
import { groupedUnits } from '../format.js'

const iconFor = (type: string, receiptVerified: boolean) => {
  if (type === 'goal') return Goal
  if (type === 'yellowCard' || type === 'redCard') return ShieldAlert
  if (type === 'substitution') return RotateCcw
  if (type === 'incident' || type === 'reportDispute') return AlertTriangle
  if (type === 'fullTime' || type === 'kickoff') return Flag
  if (type === 'correctionRequest') return UserRoundX
  if (type.includes('Receipt')) return receiptVerified ? Check : Circle
  if (type === 'fixtureFunded') return Check
  return Circle
}

function eventMinute(payload: Record<string, unknown>): string {
  return typeof payload['minute'] === 'number' ? `${payload['minute']}'` : '--'
}

function settlementReceiptIsVerified(
  event: WorkspaceSnapshot['events'][number],
  workspace: WorkspaceSnapshot
): boolean {
  const recorded = workspace.canonical.settlement
  const transactionHash = event.payload['transactionHash']
  return event.eventType === 'settlementReceipt' &&
    workspace.proof.settlementReceiptVerified &&
    recorded?.eventId === event.eventId &&
    typeof transactionHash === 'string' &&
    recorded.transactionHash.toLowerCase() === transactionHash.toLowerCase()
}

function eventText(event: WorkspaceSnapshot['events'][number], receiptVerified: boolean): string {
  const payload = event.payload
  switch (event.eventType) {
    case 'goal': return `${String(payload['side'])} goal - ${String(payload['scorer'])}`
    case 'yellowCard': return `Yellow card - ${String(payload['player'])}`
    case 'redCard': return `Red card - ${String(payload['player'])}`
    case 'substitution': return `${String(payload['playerOut'])} out, ${String(payload['playerIn'])} in`
    case 'incident': return String(payload['summary'])
    case 'correctionRequest': return `Correction requested: ${String(payload['reason'])}`
    case 'reportProposal': return 'Official report proposed'
    case 'reportAcceptance': return `${event.writerRole} approved report`
    case 'reportDispute': return `${event.writerRole} opened a dispute`
    case 'fixtureCreated': return 'Fixture room created'
    case 'fixtureFunded': return 'Referee fee funded'
    case 'settlementReceipt': return receiptVerified
      ? 'Settlement receipt verified'
      : 'Settlement receipt recorded - verification pending'
    case 'organizerRefundReceipt': return 'Organizer refund receipt recorded - verification pending'
    case 'disputeTimeoutReceipt': return 'Dispute timeout receipt recorded - verification pending'
    case 'kickoff': return 'Kickoff'
    case 'fullTime': return 'Full time'
    default: return event.eventType
  }
}

export function EventTimeline({ workspace }: { readonly workspace: WorkspaceSnapshot }) {
  const fullTimeEvent = workspace.events.find((event) =>
    event.eventId === workspace.canonical.fullTimeEventId && event.eventType === 'fullTime'
  )
  const matchStatus = workspace.canonical.fullTimeEventId !== null
    ? 'Full time'
    : workspace.canonical.kickoffEventId !== null ? 'Live' : 'Pre-match'
  return (
    <section className="timeline-panel" aria-labelledby="timeline-heading">
      <header className="fixture-strip">
        <div className="fixture-team fixture-team-home">
          <span>Home</span>
          <b>{workspace.fixture.homeTeamName}</b>
          <strong>{workspace.canonical.score.home}</strong>
        </div>
        <div className="fixture-score-state">
          <b>{matchStatus}</b>
          <span>{fullTimeEvent === undefined ? '--' : eventMinute(fullTimeEvent.payload)}</span>
        </div>
        <div className="fixture-team fixture-team-away">
          <span>Away</span>
          <b>{workspace.fixture.awayTeamName}</b>
          <strong>{workspace.canonical.score.away}</strong>
        </div>
        <div className="fixture-escrow">
          <span><CircleDollarSign aria-hidden="true" size={15} /> Referee fee target</span>
          <b>{groupedUnits(workspace.fixture.refereeFeeUnits)}</b>
          <small>
            <span className={workspace.canonical.funded ? 'funding-funded' : 'funding-required'}>
              {workspace.canonical.funded ? 'Escrow funded' : 'Funding required'}
            </span>
            <span>Open-mint demo token units</span>
          </small>
        </div>
      </header>
      <div className="section-heading compact-heading timeline-heading">
        <div><p className="eyebrow">Canonical chronology</p><h2 id="timeline-heading">Event timeline</h2></div>
        <span className="event-count">{workspace.events.length} events</span>
      </div>
      <div className="timeline-columns" aria-hidden="true">
        <span>Seq</span><span>Event</span><span>Match time</span><span>Evidence / receipt</span>
      </div>
      <div className="timeline-list">
        {workspace.events.length === 0 ? (
          <div className="empty-state">No canonical events</div>
        ) : workspace.events.map((event, index) => {
          const receiptVerified = settlementReceiptIsVerified(event, workspace)
          const Icon = iconFor(event.eventType, receiptVerified)
          return (
            <article className={`event-card ${receiptVerified ? 'event-card-verified' : ''}`} key={event.eventId}>
              <span className="event-sequence">{index + 1}</span>
              <div className={`event-icon event-${event.eventType}`}><Icon aria-hidden="true" size={17} /></div>
              <div className="event-body">
                <div className="event-title"><b>{eventText(event, receiptVerified)}</b></div>
                <span>{event.writerRole} · Lamport {event.lamportTime}</span>
              </div>
              <time className="event-minute">{eventMinute(event.payload)}</time>
              <div className="event-evidence">
                <details>
                  <summary><ChevronDown aria-hidden="true" size={14} /> Evidence</summary>
                  <code>{event.eventId}</code>
                </details>
              </div>
            </article>
          )
        })}
      </div>
    </section>
  )
}

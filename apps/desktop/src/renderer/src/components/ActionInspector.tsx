import { AlertOctagon, BadgeCheck, CheckCircle2, CircleDollarSign, Clock3, FileCheck2, RotateCcw, ShieldAlert, UserRound } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import type { CommandName, EventDraft, IncidentDraft, WorkspaceSnapshot } from '../../../shared/contracts.js'
import type { MatchSealBridge } from '../state/types.js'
import { CommandReviewDialog, type CommandReview } from './CommandReviewDialog.js'
import { EventEditor } from './EventEditor.js'
import { RoleInvites } from './RoleInvites.js'
import { correctionTargets } from './eventTargets.js'

type PendingReview = {
  readonly command: CommandName
  readonly title: string
  readonly review: CommandReview
  readonly capabilityVersion: string
  readonly invoke: () => Promise<unknown>
}

const disabledLabels: Record<string, string> = {
  WRONG_ROLE: 'Not available for this role',
  NOT_CONVERGED: 'Wait for peer convergence',
  OFFLINE_UNSYNCED: 'Reconnect and synchronize first',
  TRANSACTION_ACTIVE: 'Another transaction is active',
  REPORT_REQUIRED: 'A current accepted report is required',
  APPROVAL_ALREADY_RECORDED: 'Approval already recorded',
  DISPUTE_OPEN: 'Resolve the open dispute first',
  WALLET_UNAVAILABLE: 'Wallet unavailable',
  RPC_UNAVAILABLE: 'Sepolia RPC unavailable',
  TEST_FUNDS_REQUIRED: 'Test funds required',
  TERMINAL: 'Fixture is already terminal'
}

function shortHash(value: string | null): string {
  return value === null ? 'Not available' : `${value.slice(0, 10)}...${value.slice(-8)}`
}

export function ActionInspector({
  workspace,
  bridge,
  busy,
  onCommand,
  onSafeAction
}: {
  readonly workspace: WorkspaceSnapshot
  readonly bridge: MatchSealBridge
  readonly busy: boolean
  readonly onCommand: (command: CommandName, invoke: () => Promise<unknown>) => Promise<boolean>
  readonly onSafeAction: (
    invoke: () => Promise<unknown>,
    options?: { readonly refreshWorkspace?: boolean }
  ) => Promise<boolean>
}) {
  const [pendingReview, setPendingReview] = useState<PendingReview | null>(null)
  const [reviewNotice, setReviewNotice] = useState<string | null>(null)
  const [disputeReason, setDisputeReason] = useState('')
  const [resolutionReason, setResolutionReason] = useState('Reviewed by the tournament organizer.')
  const [correctionTarget, setCorrectionTarget] = useState('')
  const [correctionReason, setCorrectionReason] = useState('')
  const [correctionError, setCorrectionError] = useState<string | null>(null)
  const approvals = Number(workspace.canonical.reportAcceptances.home !== null) + Number(workspace.canonical.reportAcceptances.away !== null)
  const validCorrectionTargets = useMemo(() => correctionTargets(workspace.events), [workspace.events])
  const validCorrectionTargetIds = useMemo(() => new Set(validCorrectionTargets.map((event) => event.eventId)), [validCorrectionTargets])

  useEffect(() => {
    if (pendingReview !== null && pendingReview.capabilityVersion !== workspace.capabilities.version) {
      setPendingReview(null)
      setReviewNotice('Review expired because the canonical match state changed.')
    }
  }, [pendingReview, workspace.capabilities.version])

  useEffect(() => {
    setCorrectionTarget('')
  }, [workspace.fixture.fixtureId, workspace.canonical.currentContentRevisionHash])

  const invokeFor = (command: CommandName): (() => Promise<unknown>) => {
    const fixtureId = workspace.fixture.fixtureId
    const capabilityVersion = workspace.capabilities.version
    switch (command) {
      case 'fundFixture': return () => bridge.fundFixture({ fixtureId, capabilityVersion })
      case 'proposeReport': return () => bridge.proposeReport({ fixtureId, capabilityVersion })
      case 'acceptReport:home': return () => bridge.acceptReport({ fixtureId, captain: 'home', capabilityVersion })
      case 'acceptReport:away': return () => bridge.acceptReport({ fixtureId, captain: 'away', capabilityVersion })
      case 'openDispute:home': return () => bridge.openDispute({ fixtureId, captain: 'home', reason: disputeReason, capabilityVersion })
      case 'openDispute:away': return () => bridge.openDispute({ fixtureId, captain: 'away', reason: disputeReason, capabilityVersion })
      case 'resolveDispute:PAY_REFEREE': return () => bridge.resolveDispute({ fixtureId, outcome: 'PAY_REFEREE', reason: resolutionReason, capabilityVersion })
      case 'resolveDispute:REFUND_ORGANIZER': return () => bridge.resolveDispute({ fixtureId, outcome: 'REFUND_ORGANIZER', reason: resolutionReason, capabilityVersion })
      case 'refundFixture': return () => bridge.refundFixture({ fixtureId, capabilityVersion })
      case 'finalizeDisputeTimeout': return () => bridge.finalizeDisputeTimeout({ fixtureId, capabilityVersion })
      case 'settleFixture': return () => bridge.settleFixture({ fixtureId, capabilityVersion })
    }
  }

  const titleFor = (command: CommandName): string => ({
    fundFixture: 'Fund referee fee', proposeReport: 'Propose official report', 'acceptReport:home': 'Approve report',
    'acceptReport:away': 'Approve report', 'openDispute:home': 'Open report dispute', 'openDispute:away': 'Open report dispute',
    'resolveDispute:PAY_REFEREE': 'Resolve and pay referee', 'resolveDispute:REFUND_ORGANIZER': 'Resolve and refund organizer',
    refundFixture: 'Refund fixture', finalizeDisputeTimeout: 'Finalize dispute timeout', settleFixture: 'Settle referee fee'
  })[command]

  const activate = async (command: CommandName) => {
    const capability = workspace.capabilities.commands[command]
    const invoke = invokeFor(command)
    if (!capability.allowed) {
      await onCommand(command, invoke)
      return
    }
    if (capability.review !== null) {
      setReviewNotice(null)
      setPendingReview({
        command,
        title: titleFor(command),
        review: capability.review,
        capabilityVersion: workspace.capabilities.version,
        invoke
      })
      return
    }
    await onCommand(command, invoke)
  }

  const commandButton = (command: CommandName, label: string, icon: React.ReactNode, tone = 'secondary-button') => {
    const capability = workspace.capabilities.commands[command]
    const reason = capability.allowed ? undefined : (disabledLabels[capability.reason] ?? capability.reason)
    const reasonId = `command-${command.replaceAll(':', '-')}-reason`
    return <div className="command-control">
      <button className={`${tone} full-button`} type="button" onClick={() => void activate(command)}
        disabled={busy || !capability.allowed} aria-describedby={reason === undefined ? undefined : reasonId}>
        {icon}{label}
      </button>
      {reason !== undefined && <span id={reasonId} className="command-denial">{reason}</span>}
    </div>
  }

  const draftIncident = async (note: string): Promise<IncidentDraft | null> => {
    let result: IncidentDraft | null = null
    const committed = await onSafeAction(async () => { result = await bridge.draftIncident({ fixtureId: workspace.fixture.fixtureId, note }) })
    return committed ? result : null
  }
  const append = (draft: EventDraft) => onSafeAction(() => bridge.appendEvent({ fixtureId: workspace.fixture.fixtureId, draft }))
  const requestCorrection = async () => {
    if (!validCorrectionTargetIds.has(correctionTarget) || correctionReason.trim().length === 0) {
      setCorrectionError('Choose an event and enter a correction reason.')
      return
    }
    const draft: EventDraft = {
      eventType: 'correctionRequest',
      payload: { targetEventId: correctionTarget, reason: correctionReason.trim() }
    }
    if (await append(draft)) {
      setCorrectionError(null)
      setCorrectionReason('')
    }
  }
  const localCaptain = workspace.fixture.localRole === 'homeCaptain' ? 'home' : workspace.fixture.localRole === 'awayCaptain' ? 'away' : null
  const disputed = workspace.canonical.unresolvedDisputes.length > 0
  const signatureStates = [
    { label: 'Home captain', signed: workspace.canonical.reportAcceptances.home !== null },
    { label: 'Away captain', signed: workspace.canonical.reportAcceptances.away !== null },
    { label: 'Referee report', signed: workspace.canonical.proposedReportHash !== null }
  ] as const
  const settlementCapability = workspace.capabilities.commands.settleFixture
  const settlementGuardrail = settlementCapability.allowed
    ? null
    : (disabledLabels[settlementCapability.reason] ?? settlementCapability.reason)

  const reportState = useMemo(() => {
    if (disputed) return `Disputed by ${workspace.canonical.unresolvedDisputes[0]?.raisedBy ?? 'unknown'} captain`
    if (workspace.canonical.settlement !== null && workspace.proof.settlementReceiptVerified) return 'Settlement verified'
    if (workspace.canonical.proposedReportHash === null) return 'Not proposed'
    return `${approvals} of 2 captain approvals`
  }, [approvals, disputed, workspace.canonical.proposedReportHash, workspace.canonical.settlement, workspace.proof.settlementReceiptVerified])

  const confirmReview = async () => {
    if (pendingReview === null) return
    if (pendingReview.capabilityVersion !== workspace.capabilities.version) {
      setPendingReview(null)
      setReviewNotice('Review expired because the canonical match state changed.')
      return
    }
    if (await onCommand(pendingReview.command, pendingReview.invoke)) setPendingReview(null)
  }

  return (
    <section className="actions-panel" aria-labelledby="actions-heading">
      <div className="section-heading compact-heading"><p className="eyebrow">Settlement</p><h2 id="actions-heading">Settlement workspace</h2></div>
      <div className={`report-state ${disputed ? 'report-state-danger' : ''}`}>
        <FileCheck2 aria-hidden="true" size={18} />
        <div><b>Official report</b><span>{reportState}</span></div>
        <progress aria-label="Captain approval progress" max={2} value={approvals}>{approvals} of 2</progress>
      </div>
      <div className="signature-status" aria-label="Signature status">
        <p className="eyebrow">Signature status</p>
        {signatureStates.map((signature) => (
          <div key={signature.label}>
            <span><UserRound aria-hidden="true" size={15} /> {signature.label}</span>
            <b data-state={signature.signed ? 'signed' : 'pending'}>
              {signature.signed ? <CheckCircle2 aria-hidden="true" size={14} /> : <Clock3 aria-hidden="true" size={14} />}
              {signature.signed ? 'Signed' : 'Pending'}
            </b>
          </div>
        ))}
      </div>
      <details className="report-evidence">
        <summary>Compare report evidence</summary>
        <dl>
          <div><dt>Current report</dt><dd title={workspace.canonical.canonicalReportHash ?? undefined}>{shortHash(workspace.canonical.canonicalReportHash)}</dd></div>
          <div><dt>Proposed report</dt><dd title={workspace.canonical.proposedReportHash ?? undefined}>{shortHash(workspace.canonical.proposedReportHash)}</dd></div>
          <div><dt>Current revision</dt><dd title={workspace.canonical.currentContentRevisionHash}>{shortHash(workspace.canonical.currentContentRevisionHash)}</dd></div>
          <div><dt>Proposed revision</dt><dd title={workspace.canonical.proposedContentRevisionHash ?? undefined}>{shortHash(workspace.canonical.proposedContentRevisionHash)}</dd></div>
        </dl>
        {workspace.canonical.proposedContentRevisionHash !== null && workspace.canonical.proposedContentRevisionHash !== workspace.canonical.currentContentRevisionHash && (
          <p className="inline-error">The proposal is stale and cannot be approved.</p>
        )}
      </details>
      {workspace.fixture.localRole === 'organizer' && settlementGuardrail !== null && (
        <div className="settlement-guardrail" role="status">
          <AlertOctagon aria-hidden="true" size={17} />
          <div><b>Settlement guardrails</b><span>{settlementGuardrail}</span></div>
        </div>
      )}
      {reviewNotice !== null && <p className="review-expired" role="status">{reviewNotice}</p>}

      {workspace.fixture.localRole === 'referee' && (
        <>
          <EventEditor workspace={workspace} busy={busy} onAppend={append} onDraftIncident={draftIncident} />
          {commandButton('proposeReport', 'Propose official report', <FileCheck2 aria-hidden="true" size={17} />, 'primary-button')}
        </>
      )}

      {localCaptain !== null && (
        <div className="action-stack">
          <form className="editor-tool" onSubmit={(event) => { event.preventDefault(); void requestCorrection() }}>
            <div className="tool-heading"><RotateCcw aria-hidden="true" size={17} /><b>Request event correction</b></div>
            <label>Correction target<select value={correctionTarget} onChange={(event) => setCorrectionTarget(event.target.value)}>
              <option value="">Select an event</option>
              {validCorrectionTargets.map((item) => <option key={item.eventId} value={item.eventId}>{item.eventType} - {item.eventId}</option>)}
            </select></label>
            <label>Correction request reason<textarea rows={2} value={correctionReason} onChange={(event) => setCorrectionReason(event.target.value)} /></label>
            {correctionError !== null && <p className="inline-error" role="alert">{correctionError}</p>}
            <button className="secondary-button full-button" type="submit" disabled={busy}><RotateCcw aria-hidden="true" size={17} /> Request correction</button>
          </form>
          {commandButton(`acceptReport:${localCaptain}`, 'Approve current report', <BadgeCheck aria-hidden="true" size={17} />, 'primary-button')}
          <label>Dispute reason<textarea rows={3} value={disputeReason} onChange={(event) => setDisputeReason(event.target.value)} /></label>
          {commandButton(`openDispute:${localCaptain}`, 'Open dispute', <ShieldAlert aria-hidden="true" size={17} />, 'danger-button')}
        </div>
      )}

      {workspace.fixture.localRole === 'organizer' && (
        <div className="action-stack">
          {!workspace.canonical.funded && commandButton('fundFixture', 'Fund referee fee', <CircleDollarSign aria-hidden="true" size={17} />, 'primary-button')}
          {disputed && <label>Resolution record<textarea rows={3} value={resolutionReason} onChange={(event) => setResolutionReason(event.target.value)} /></label>}
          {disputed && commandButton('resolveDispute:PAY_REFEREE', 'Resolve: pay referee', <BadgeCheck aria-hidden="true" size={17} />, 'primary-button')}
          {disputed && commandButton('resolveDispute:REFUND_ORGANIZER', 'Resolve: refund organizer', <RotateCcw aria-hidden="true" size={17} />, 'danger-button')}
          {commandButton('settleFixture', 'Settle fee', <CircleDollarSign aria-hidden="true" size={17} />, 'primary-button')}
          {commandButton('refundFixture', 'Refund fixture', <RotateCcw aria-hidden="true" size={17} />)}
          {commandButton('finalizeDisputeTimeout', 'Finalize timeout', <AlertOctagon aria-hidden="true" size={17} />)}
          <RoleInvites fixtureId={workspace.fixture.fixtureId} bridge={bridge} busy={busy} onSafeAction={onSafeAction} />
        </div>
      )}

      {workspace.canonical.quarantineCount > 0 && <p className="quarantine-warning" role="status"><AlertOctagon aria-hidden="true" size={17} /> {workspace.canonical.quarantineCount} quarantined event(s) require review.</p>}

      {pendingReview !== null && (
        <CommandReviewDialog
          title={pendingReview.title}
          review={pendingReview.review}
          busy={busy}
          onCancel={() => setPendingReview(null)}
          onConfirm={() => void confirmReview()}
        />
      )}
    </section>
  )
}

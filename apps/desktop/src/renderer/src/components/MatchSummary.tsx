import { Bot, CircleDollarSign, Radio, Shield, Users, WalletCards } from 'lucide-react'

import type { WorkspaceSnapshot } from '../../../shared/contracts.js'
import { groupedUnits } from '../format.js'
import { Status } from './Status.js'

function qvacLabel(phase: WorkspaceSnapshot['qvac']['phase']): string {
  return {
    absent: 'Local model unavailable',
    downloading: 'Downloading local model',
    ready: 'Local model ready',
    error: 'Local model error'
  }[phase]
}
function walletLabel(workspace: WorkspaceSnapshot): string {
  if (workspace.canonical.funded) return 'Fixture funded'
  if (workspace.wallet.phase === 'ready') return 'Wallet ready'
  if (workspace.wallet.phase === 'initializing') return 'Wallet initializing'
  return 'Wallet needs test funds'
}

export function MatchSummary({ workspace }: { readonly workspace: WorkspaceSnapshot }) {
  const matchStatus = workspace.canonical.fullTimeEventId !== null
    ? 'Full time'
    : workspace.canonical.kickoffEventId !== null ? 'Live' : 'Pre-match'
  return (
    <section className="summary-panel" aria-labelledby="summary-heading">
      <p className="desktop-summary-label">Integrity health</p>
      <div className="section-heading compact-heading">
        <p className="eyebrow">Match summary</p>
        <h2 id="summary-heading">{matchStatus}</h2>
      </div>
      <div className="scoreboard" aria-label={`${workspace.fixture.homeTeamName} ${workspace.canonical.score.home}, ${workspace.fixture.awayTeamName} ${workspace.canonical.score.away}`}>
        <div><span>{workspace.fixture.homeTeamName}</span><strong>{workspace.canonical.score.home}</strong></div>
        <span className="score-divider">:</span>
        <div><span>{workspace.fixture.awayTeamName}</span><strong>{workspace.canonical.score.away}</strong></div>
      </div>
      <dl className="summary-list">
        <div><dt><CircleDollarSign aria-hidden="true" size={17} /> Referee fee</dt><dd>{groupedUnits(workspace.fixture.refereeFeeUnits)} units</dd></div>
        <div><dt><Users aria-hidden="true" size={17} /> Peer acknowledgments</dt><dd>{workspace.sync.peerAckCount}</dd></div>
        <div><dt><Radio aria-hidden="true" size={17} /> Canonical events</dt><dd>{workspace.canonical.eventCount}</dd></div>
        <div><dt><WalletCards aria-hidden="true" size={17} /> Network</dt><dd>Sepolia</dd></div>
        <div><dt><Shield aria-hidden="true" size={17} /> Verified receipts</dt><dd>{workspace.proof.verifiedReceiptCount}</dd></div>
      </dl>
      <div className="status-stack">
        <Status label={walletLabel(workspace)} tone={workspace.canonical.funded ? 'healthy' : 'pending'} />
        <Status label={qvacLabel(workspace.qvac.phase)} tone={workspace.qvac.phase === 'ready' ? 'healthy' : workspace.qvac.phase === 'error' ? 'danger' : 'neutral'} />
        {workspace.transaction.phase !== 'idle' && (
          <Status label={`Transaction ${workspace.transaction.phase}`} tone={workspace.transaction.phase === 'reverted' ? 'danger' : workspace.transaction.phase === 'confirmed' ? 'healthy' : 'pending'} />
        )}
      </div>
      <div className="address-block">
        <Bot aria-hidden="true" size={16} />
        <span>{workspace.wallet.address ?? 'Wallet not initialized'}</span>
      </div>
    </section>
  )
}

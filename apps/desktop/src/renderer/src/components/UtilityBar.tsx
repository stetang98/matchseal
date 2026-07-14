import { Circle, FileOutput, Settings2 } from 'lucide-react'

import type { WorkspaceSnapshot } from '../../../shared/contracts.js'
import logo from '../assets/matchseal-logo-v1.png'
import { Status } from './Status.js'

function syncLabel(phase: WorkspaceSnapshot['sync']['phase']): string {
  return {
    connecting: 'Connecting',
    'offline-unsynced': 'Offline - changes pending',
    'online-unconverged': 'Synchronizing',
    converged: 'Converged',
    closed: 'Closed'
  }[phase]
}

export function UtilityBar({
  workspace,
  onExport,
  exportDisabled
}: {
  readonly workspace: WorkspaceSnapshot
  readonly onExport: () => void
  readonly exportDisabled: boolean
}) {
  const healthy = workspace.sync.phase === 'converged'
  return (
    <header className="utility-bar">
      <div className="brand-lockup">
        <img src={logo} alt="" />
        <strong>MatchSeal</strong>
      </div>
      <div className="fixture-identity">
        <span className="utility-label">Fixture</span>
        <b>{workspace.fixture.fixtureId}</b>
      </div>
      <div className="utility-spacer" />
      <div className="utility-meta utility-network">
        <span className="utility-label">Network</span>
        <b><Circle aria-hidden="true" fill="currentColor" size={8} /> Sepolia</b>
      </div>
      <Status label={syncLabel(workspace.sync.phase)} tone={healthy ? 'healthy' : 'pending'} />
      {workspace.sync.localPendingEventCount > 0 && (
        <span className="pending-count">{workspace.sync.localPendingEventCount} pending</span>
      )}
      <div className="utility-meta utility-role">
        <span className="utility-label">Role</span>
        <b className="role-label">{workspace.fixture.localRole}</b>
      </div>
      <button className="icon-button" type="button" onClick={onExport} disabled={exportDisabled} title="Export public proof" aria-label="Export public proof">
        <FileOutput aria-hidden="true" size={19} />
      </button>
      <button className="icon-button" type="button" disabled title="Settings" aria-label="Settings">
        <Settings2 aria-hidden="true" size={19} />
      </button>
    </header>
  )
}

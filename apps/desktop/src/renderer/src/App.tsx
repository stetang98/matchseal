import { Activity, CheckCircle2, CircleDot, List, SlidersHorizontal } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import type { WorkspaceSnapshot } from '../../shared/contracts.js'
import { ActionInspector } from './components/ActionInspector.js'
import { EventTimeline } from './components/EventTimeline.js'
import { FixtureEntry } from './components/FixtureEntry.js'
import { MatchSummary } from './components/MatchSummary.js'
import { UtilityBar } from './components/UtilityBar.js'
import type { MatchSealBridge } from './state/types.js'
import { useMatchSeal } from './state/useMatchSeal.js'

type Panel = 'summary' | 'timeline' | 'actions'
const panelOrder: readonly Panel[] = ['summary', 'timeline', 'actions']

export function App({
  bridge,
  initialWorkspace,
  provenance = 'live'
}: {
  readonly bridge: MatchSealBridge
  readonly initialWorkspace?: WorkspaceSnapshot
  readonly provenance?: 'live' | 'synthetic'
}) {
  const state = useMatchSeal(bridge)
  const [activePanel, setActivePanel] = useState<Panel>('timeline')
  const [exportNotice, setExportNotice] = useState<string | null>(null)
  const tabRefs = useRef<Record<Panel, HTMLButtonElement | null>>({ summary: null, timeline: null, actions: null })

  useEffect(() => {
    if (initialWorkspace !== undefined) state.adoptWorkspace(initialWorkspace)
  }, [initialWorkspace, state.adoptWorkspace])

  const workspace = state.workspace
  if (workspace === null) {
    return (
      <>
        <FixtureEntry bridge={bridge} busy={state.busy} onWorkspace={state.runSetup} />
        {state.error !== null && <div className="global-alert" role="alert">{state.error}</div>}
      </>
    )
  }

  const exportProof = async () => {
    let notice: string | null = null
    const completed = await state.runSafeAction(async () => {
      const result = await bridge.exportProof({ fixtureId: workspace.fixture.fixtureId })
      notice = result.canceled ? 'Proof export canceled.' : `Proof exported: ${result.fileName} - ${result.verifiedReceiptCount} verified receipt(s).`
    })
    if (completed) setExportNotice(notice)
  }

  const tabs: ReadonlyArray<{ readonly id: Panel; readonly label: string; readonly icon: React.ReactNode }> = [
    { id: 'summary', label: 'Summary', icon: <Activity aria-hidden="true" size={16} /> },
    { id: 'timeline', label: 'Timeline', icon: <List aria-hidden="true" size={16} /> },
    { id: 'actions', label: 'Actions', icon: <SlidersHorizontal aria-hidden="true" size={16} /> }
  ]
  const consoleSections: ReadonlyArray<{ readonly id: Panel; readonly label: string; readonly icon: React.ReactNode }> = [
    { id: 'summary', label: 'Summary', icon: <Activity aria-hidden="true" size={17} /> },
    { id: 'timeline', label: 'Event timeline', icon: <List aria-hidden="true" size={17} /> },
    { id: 'actions', label: 'Report & settlement', icon: <SlidersHorizontal aria-hidden="true" size={17} /> }
  ]
  const captainApprovals = Number(workspace.canonical.reportAcceptances.home !== null) + Number(workspace.canonical.reportAcceptances.away !== null)
  const workflowSteps = [
    {
      label: 'Record',
      detail: workspace.canonical.fullTimeEventId === null ? 'Match in progress' : 'Match completed',
      complete: workspace.canonical.fullTimeEventId !== null
    },
    {
      label: 'Reach consensus',
      detail: `${captainApprovals} of 2 approvals`,
      complete: captainApprovals === 2 && workspace.canonical.unresolvedDisputes.length === 0
    },
    {
      label: 'Settle',
      detail: 'Settle referee fee',
      complete: workspace.canonical.settlement !== null && workspace.proof.settlementReceiptVerified
    }
  ] as const
  const selectConsoleSection = (panel: Panel) => {
    setActivePanel(panel)
    if (window.matchMedia?.('(min-width: 761px) and (max-width: 1000px)').matches) {
      window.requestAnimationFrame(() => {
        document.getElementById(`panel-${panel}`)?.scrollIntoView({ block: 'start' })
      })
    }
  }
  const moveTab = (event: React.KeyboardEvent<HTMLButtonElement>, current: Panel) => {
    const currentIndex = panelOrder.indexOf(current)
    const nextIndex = event.key === 'ArrowRight' ? (currentIndex + 1) % panelOrder.length
      : event.key === 'ArrowLeft' ? (currentIndex - 1 + panelOrder.length) % panelOrder.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? panelOrder.length - 1 : -1
    if (nextIndex < 0) return
    event.preventDefault()
    const next = panelOrder[nextIndex]
    if (next === undefined) return
    setActivePanel(next)
    tabRefs.current[next]?.focus()
  }

  return (
    <div className="app-shell" data-provenance={provenance}>
      {provenance === 'synthetic' && <div className="demo-banner">DEMO DATA - NOT CHAIN PROOF</div>}
      <UtilityBar workspace={workspace} onExport={() => void exportProof()} exportDisabled={state.busy} />
      <div className="workflow-progress" aria-label="Settlement progress">
        {workflowSteps.map((step) => (
          <div className="workflow-step" data-state={step.complete ? 'complete' : 'pending'} key={step.label}>
            <span className="workflow-step-icon">
              {step.complete ? <CheckCircle2 aria-hidden="true" size={22} /> : <CircleDot aria-hidden="true" size={22} />}
            </span>
            <span><b>{step.label}</b><small>{step.detail}</small></span>
          </div>
        ))}
      </div>
      <nav className="mobile-tabs" role="tablist" aria-label="Match workspace">
        {tabs.map((tab) => <button
          key={tab.id}
          ref={(element) => { tabRefs.current[tab.id] = element }}
          type="button"
          role="tab"
          tabIndex={activePanel === tab.id ? 0 : -1}
          aria-selected={activePanel === tab.id}
          aria-controls={`panel-${tab.id}`}
          onClick={() => setActivePanel(tab.id)}
          onKeyDown={(event) => moveTab(event, tab.id)}
        >{tab.icon}{tab.label}</button>)}
      </nav>
      {state.error !== null && <div className="global-alert" role="alert">{state.error}</div>}
      {exportNotice !== null && <div className="export-notice" role="status">{exportNotice}</div>}
      <main className="workspace-grid" aria-label="Official match workspace">
        <div id="panel-summary" className={`workspace-panel panel-summary ${activePanel === 'summary' ? 'panel-active' : ''}`} role="tabpanel" aria-label="Summary">
          <nav className="console-nav" aria-label="Console sections">
            {consoleSections.map((section) => (
              <button
                key={section.id}
                type="button"
                aria-current={activePanel === section.id ? 'page' : undefined}
                onClick={() => selectConsoleSection(section.id)}
              >
                {section.icon}
                <span>{section.label}</span>
              </button>
            ))}
          </nav>
          <MatchSummary workspace={workspace} />
        </div>
        <div id="panel-timeline" className={`workspace-panel panel-timeline ${activePanel === 'timeline' ? 'panel-active' : ''}`} role="tabpanel" aria-label="Timeline">
          <EventTimeline workspace={workspace} />
        </div>
        <div id="panel-actions" className={`workspace-panel panel-actions ${activePanel === 'actions' ? 'panel-active' : ''}`} role="tabpanel" aria-label="Actions">
          <ActionInspector workspace={workspace} bridge={bridge} busy={state.busy} onCommand={state.runCommand} onSafeAction={state.runSafeAction} />
        </div>
      </main>
    </div>
  )
}

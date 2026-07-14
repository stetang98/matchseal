import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import { App } from '../../src/renderer/src/App.js'
import '../../src/renderer/src/styles.css'
import { createFixtureHarness } from './fixture.js'
import type { MatchSealE2eController } from './fixture.js'

declare global {
  interface Window {
    __MATCHSEAL_E2E__: MatchSealE2eController
  }
}

const root = document.getElementById('root')
if (root === null) throw new Error('Harness root is missing.')

const params = new URLSearchParams(window.location.search)
const requestedRole = params.get('role')
const role = requestedRole === 'referee' || requestedRole === 'homeCaptain' || requestedRole === 'awayCaptain'
  ? requestedRole
  : 'organizer'
const harness = createFixtureHarness(role, {
  settlementReady: params.get('settle') === 'ready',
  offline: params.get('sync') === 'offline',
  disputeOpen: params.get('dispute') === 'open'
})
window.__MATCHSEAL_E2E__ = harness.controller

createRoot(root).render(
  <StrictMode>
    <App bridge={harness.bridge} initialWorkspace={harness.snapshot()} provenance="synthetic" />
  </StrictMode>
)

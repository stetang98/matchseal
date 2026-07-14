import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

import { chromium } from '@playwright/test'

import { computeWorkspaceFingerprint } from './evidence-sources.mjs'
import {
  assertFreshWorkspace,
  assertMatchingBindings,
  assertMatchingTreeManifest,
  createProcessRegistry,
  createVerifiedDirectorySnapshot,
  cueTiming,
  hashDirectoryTree,
  sha256File
} from './demo-integrity.mjs'
import { ensureServer } from './demo-server.mjs'

const projectRoot = resolve(import.meta.dirname, '..')
const version = process.env.MATCHSEAL_DEMO_VERSION ?? 'v1'
if (!/^v[1-9][0-9]*$/.test(version)) throw new Error('MATCHSEAL_DEMO_VERSION must look like v1 or v2.')

const desktopUrl = 'http://127.0.0.1:4175'
const evidenceUrl = 'http://127.0.0.1:4173'
const artifactDir = join(projectRoot, 'artifacts', 'demo')
const workDir = join(artifactDir, `work-${version}`)
const recordingDir = join(workDir, 'playwright-recording')
const siteDistSnapshotDir = join(workDir, 'site-dist-snapshot')
const cuesPath = resolve(projectRoot, process.env.MATCHSEAL_DEMO_CUES ?? 'ops/demo-cues_v2.json')
const timelinePath = join(artifactDir, `matchseal-demo-timeline-${version}.json`)
const narrationPath = join(artifactDir, `matchseal-demo-narration-${version}.wav`)
const subtitlePath = join(artifactDir, `matchseal-demo-subtitles-${version}.srt`)
const audioQcPath = join(artifactDir, `matchseal-demo-audio-qc-${version}.json`)
const ttsSpecPath = join(workDir, 'mlx-spec.json')
const ttsProjectPath = join(projectRoot, 'ops', 'tts', 'pyproject.toml')
const ttsLockPath = join(projectRoot, 'ops', 'tts', 'uv.lock')
const capturePath = join(artifactDir, `matchseal-demo-screen-${version}.webm`)
const captureQcPath = join(artifactDir, `matchseal-demo-capture-qc-${version}.json`)
const coverPath = join(projectRoot, 'assets', 'cover', 'matchseal-submission-cover-background-v1.png')
const logoPath = join(projectRoot, 'assets', 'brand', 'matchseal-logo-480-v1.png')
const testProofPath = join(projectRoot, 'proof', 'test-run.json')
const publicProofPath = join(projectRoot, 'site', 'public', 'proof.json')
const distProofPath = join(projectRoot, 'site', 'dist', 'proof.json')
const distIndexPath = join(projectRoot, 'site', 'dist', 'index.html')
const siteDistDir = join(projectRoot, 'site', 'dist')
const consoleCapturePath = join(projectRoot, 'site', 'public', 'matchseal-console-v2.png')
const snapshotProofPath = join(siteDistSnapshotDir, 'proof.json')
const snapshotIndexPath = join(siteDistSnapshotDir, 'index.html')
const snapshotConsoleCapturePath = join(siteDistSnapshotDir, 'matchseal-console-v2.png')

function requiredFile(path) {
  if (!existsSync(path)) throw new Error(`Required demo input is missing: ${path}`)
  return path
}

function imageDataUrl(bytes) {
  return `data:image/png;base64,${bytes.toString('base64')}`
}

function titleCard(cover, logo, closing = false) {
  const eyebrow = closing ? 'PUBLIC PROOF READY FOR REVIEW' : 'OFFLINE-FIRST MATCH RECORD + TESTNET SETTLEMENT'
  const supporting = closing ? 'Sign the match. Settle the people.' : 'One signed record for organizers, referees, and captains.'
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}html,body{margin:0;width:100%;height:100%;overflow:hidden;font-family:Arial,sans-serif;background:#071d18;color:#fff}
    body:before{content:"";position:absolute;inset:0;background:linear-gradient(90deg,rgba(4,24,20,.94) 0%,rgba(4,24,20,.73) 47%,rgba(4,24,20,.12) 100%),url('${cover}') center/cover no-repeat}
    main{position:relative;width:100%;height:100%;padding:82px 104px;display:flex;flex-direction:column;justify-content:center;align-items:flex-start}
    img{width:116px;height:116px;object-fit:contain;margin-bottom:30px;filter:drop-shadow(0 12px 24px rgba(0,0,0,.25))}
    p{margin:0;color:#a9e6cd;font-weight:700;font-size:22px;letter-spacing:0;text-transform:uppercase}
    h1{font-size:92px;line-height:1;margin:18px 0 20px;letter-spacing:0}.support{max-width:760px;color:#fff;font-size:34px;line-height:1.35;text-transform:none;font-weight:500}
    .rule{width:86px;height:7px;background:#ffca3a;margin-top:38px}
  </style></head><body><main><img src="${logo}" alt=""><p>${eyebrow}</p><h1>MatchSeal</h1><p class="support">${supporting}</p><div class="rule"></div></main></body></html>`
}

async function scrollHeading(page, level, name) {
  const heading = page.getByRole('heading', { level, name, exact: true })
  await heading.scrollIntoViewIfNeeded()
  await page.waitForTimeout(350)
}

for (const path of [
  cuesPath, timelinePath, narrationPath, subtitlePath, audioQcPath, ttsSpecPath,
  ttsProjectPath, ttsLockPath, coverPath, logoPath,
  testProofPath, publicProofPath, distProofPath, distIndexPath, consoleCapturePath
]) requiredFile(path)
if (existsSync(capturePath) || existsSync(captureQcPath)) {
  throw new Error(`Demo capture ${version} already exists (${basename(capturePath)}). Use a new MATCHSEAL_DEMO_VERSION.`)
}

const timeline = JSON.parse(readFileSync(timelinePath, 'utf8'))
const audioQc = JSON.parse(readFileSync(audioQcPath, 'utf8'))
const testProof = JSON.parse(readFileSync(testProofPath, 'utf8'))
const publicProof = JSON.parse(readFileSync(publicProofPath, 'utf8'))
if (!Array.isArray(timeline.cues) || !Number.isFinite(timeline.durationSeconds)) {
  throw new Error('Demo timeline is invalid.')
}
const workspaceFingerprint = await computeWorkspaceFingerprint(projectRoot)
assertFreshWorkspace({
  currentFingerprint: workspaceFingerprint,
  recordedFingerprint: audioQc.workspaceFingerprint,
  testFingerprint: testProof.sourceFingerprint
})
if (timeline.workspaceFingerprint !== workspaceFingerprint) throw new Error('Demo timeline workspace fingerprint is stale.')
const siteDistTree = await hashDirectoryTree(siteDistDir, workspaceFingerprint)
assertMatchingTreeManifest(audioQc.siteDistTree, siteDistTree, 'Evidence site')
const snapshotTree = await createVerifiedDirectorySnapshot(siteDistDir, siteDistSnapshotDir, siteDistTree)
for (const path of [snapshotProofPath, snapshotIndexPath, snapshotConsoleCapturePath]) requiredFile(path)
const coverBytes = readFileSync(coverPath)
const logoBytes = readFileSync(logoPath)
const audioInputBindings = {
  cues: await sha256File(cuesPath),
  testProof: await sha256File(testProofPath),
  siteDistTree: siteDistTree.digest,
  ttsSpec: await sha256File(ttsSpecPath),
  ttsProject: await sha256File(ttsProjectPath),
  ttsLock: await sha256File(ttsLockPath)
}
const audioOutputBindings = {
  narration: await sha256File(narrationPath),
  subtitles: await sha256File(subtitlePath),
  timeline: await sha256File(timelinePath)
}
assertMatchingBindings(audioQc.inputBindings, audioInputBindings, 'Audio input')
assertMatchingBindings(audioQc.outputBindings, audioOutputBindings, 'Audio output')
const publicProofDigest = await sha256File(publicProofPath)
const distProofDigest = await sha256File(snapshotProofPath)
if (distProofDigest !== publicProofDigest) throw new Error('Built evidence proof does not match site/public/proof.json.')
if (publicProof.sourceEvidence?.tests?.sha256 !== `0x${audioInputBindings.testProof}`) {
  throw new Error('Public evidence site is not bound to the current test proof.')
}
const captureInputBindings = {
  ...audioInputBindings,
  ...audioOutputBindings,
  audioQc: await sha256File(audioQcPath),
  publicProof: publicProofDigest,
  distProof: distProofDigest,
  distIndex: await sha256File(snapshotIndexPath),
  consoleCapture: await sha256File(snapshotConsoleCapturePath),
  cover: createHash('sha256').update(coverBytes).digest('hex'),
  logo: createHash('sha256').update(logoBytes).digest('hex')
}
const cueById = new Map(timeline.cues.map((cue) => [cue.id, cue]))
const cue = (id) => {
  const value = cueById.get(id)
  if (value === undefined) throw new Error(`Demo cue ${id} is missing from the timeline.`)
  return value
}

rmSync(recordingDir, { recursive: true, force: true })
mkdirSync(recordingDir, { recursive: true })
const childProcesses = createProcessRegistry()
const actionLog = []
let browser
let context
let cleanupPromise

const cleanup = () => {
  if (cleanupPromise !== undefined) return cleanupPromise
  cleanupPromise = (async () => {
    const activeContext = context
    context = undefined
    if (activeContext !== undefined) await activeContext.close().catch(() => undefined)
    const activeBrowser = browser
    browser = undefined
    if (activeBrowser !== undefined) await activeBrowser.close().catch(() => undefined)
    await childProcesses.terminateAll()
  })()
  return cleanupPromise
}
const signalHandlers = new Map()
for (const [signal, exitCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  const handler = () => { void cleanup().finally(() => process.exit(exitCode)) }
  signalHandlers.set(signal, handler)
  process.once(signal, handler)
}

try {
  await ensureServer({
    url: desktopUrl,
    command: 'npx',
    args: ['vite', '--config', 'vite.e2e.config.ts'],
    cwd: join(projectRoot, 'apps', 'desktop'),
    label: 'desktop renderer',
    registry: childProcesses
  })
  await ensureServer({
    url: evidenceUrl,
    command: 'npx',
    args: ['vite', 'preview', '--host', '127.0.0.1', '--port', '4173', '--strictPort', '--outDir', siteDistSnapshotDir],
    cwd: join(projectRoot, 'site'),
    label: 'evidence site',
    registry: childProcesses
  })

  browser = await chromium.launch({ headless: true })
  context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    colorScheme: 'light',
    locale: 'en-US',
    recordVideo: { dir: recordingDir, size: { width: 1920, height: 1080 } }
  })
  const page = await context.newPage()
  page.setDefaultTimeout(7_500)
  const recordedVideo = page.video()
  const cover = imageDataUrl(coverBytes)
  const logo = imageDataUrl(logoBytes)
  await page.setContent(titleCard(cover, logo))
  await page.waitForTimeout(250)
  const captureStartedAt = Date.now()

  const waitUntil = async (seconds) => {
    const remaining = Math.round(seconds * 1_000 - (Date.now() - captureStartedAt))
    if (remaining > 0) await page.waitForTimeout(remaining)
  }
  const runCue = async (id, action) => {
    const timed = cue(id)
    await waitUntil(timed.startSeconds)
    const elapsedSeconds = () => (Date.now() - captureStartedAt) / 1_000
    const dispatchSeconds = elapsedSeconds()
    let readySeconds
    const markReady = () => { readySeconds ??= elapsedSeconds() }
    await action(timed, markReady)
    markReady()
    actionLog.push(cueTiming({
      id,
      plannedSeconds: timed.startSeconds,
      dispatchSeconds,
      readySeconds
    }))
  }

  await runCue('problem', async () => {})
  await runCue('disclosure', async () => {
    await page.goto(`${desktopUrl}/?role=organizer&settle=ready`, { waitUntil: 'networkidle' })
    await page.getByText('DEMO DATA - NOT CHAIN PROOF', { exact: true }).waitFor()
  })
  await runCue('operations', async () => {
    await page.getByText('Integrity health', { exact: true }).waitFor()
  })
  await runCue('pears', async () => {
    await scrollHeading(page, 2, 'Event timeline')
  })
  await runCue('offline-gate', async (timed, markReady) => {
    await page.evaluate(() => window.__MATCHSEAL_E2E__.disconnect())
    await page.getByText('Offline - changes pending', { exact: true }).waitFor()
    markReady()
    const visibleSeconds = Math.max(1.5, (timed.endSeconds - timed.startSeconds) * 0.55)
    await page.waitForTimeout(visibleSeconds * 1_000)
    await page.evaluate(() => window.__MATCHSEAL_E2E__.reconnect())
    await page.getByText('Converged', { exact: true }).first().waitFor()
  })
  await runCue('referee-events', async () => {
    await page.goto(`${desktopUrl}/?role=referee`, { waitUntil: 'networkidle' })
    const eventType = page.getByLabel('Event type')
    await eventType.scrollIntoViewIfNeeded()
    await eventType.selectOption('goal')
    await page.getByLabel('Minute').fill('74')
    await page.getByLabel('Scorer').fill('Jordan Lee')
    await page.getByRole('button', { name: 'Record event' }).click()
    await page.getByText('home goal - Jordan Lee', { exact: true }).scrollIntoViewIfNeeded()
  })
  await runCue('qvac', async () => {
    const note = page.getByLabel('Official note')
    await note.scrollIntoViewIfNeeded()
    await note.fill('At minute 77, two players argued near the touchline. No injury; play resumed after a warning.')
    await page.getByRole('button', { name: 'Draft locally' }).click()
    await page.getByText('Human review required', { exact: true }).waitFor()
  })
  await runCue('report-approval', async () => {
    await page.goto(`${desktopUrl}/?role=awayCaptain`, { waitUntil: 'networkidle' })
    const approve = page.getByRole('button', { name: 'Approve current report' })
    await approve.scrollIntoViewIfNeeded()
    await approve.click()
    await page.getByRole('dialog', { name: 'Approve report' }).waitFor()
  })
  await runCue('human-review', async () => {
    await page.goto(`${desktopUrl}/?role=organizer&settle=ready`, { waitUntil: 'networkidle' })
    const settle = page.getByRole('button', { name: 'Settle fee' })
    await settle.scrollIntoViewIfNeeded()
    await settle.click()
    await page.getByRole('dialog', { name: 'Settle referee fee' }).waitFor()
  })
  await runCue('wdk', async () => {
    await page.goto(evidenceUrl, { waitUntil: 'networkidle' })
    await scrollHeading(page, 2, 'Pears and Holepunch, local QVAC, and Tether WDK')
  })
  await runCue('sepolia-flow', async () => {
    await scrollHeading(page, 3, 'WDK and MatchVault')
  })
  await runCue('receipts', async () => {
    await scrollHeading(page, 3, 'On-chain receipts')
  })
  await runCue('test-token', async () => {
    await scrollHeading(page, 2, 'What is still pending or intentionally absent')
  })
  await runCue('source-bindings', async () => {
    await scrollHeading(page, 3, 'Raw public proof')
  })
  await runCue('honest-boundary', async () => {
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }))
    await page.getByText('Proof status: Partial', { exact: true }).waitFor()
    await page.waitForTimeout(500)
  })
  await runCue('verification', async () => {
    await scrollHeading(page, 3, 'Verified test evidence')
  })
  await runCue('close', async () => {
    await page.setContent(titleCard(cover, logo, true))
  })
  await waitUntil(timeline.durationSeconds)
  await page.waitForTimeout(250)

  await context.close()
  context = undefined
  const rawVideoPath = await recordedVideo.path()
  renameSync(rawVideoPath, capturePath)
  const captureDigest = await sha256File(capturePath)
  const maximumDispatchDriftSeconds = Math.max(...actionLog.map((entry) => Math.abs(entry.dispatchDriftSeconds)))
  const maximumSceneReadyDriftSeconds = Math.max(...actionLog.map((entry) => Math.abs(entry.sceneReadyDriftSeconds)))
  const postCaptureSnapshotTree = await hashDirectoryTree(siteDistSnapshotDir, workspaceFingerprint)
  assertMatchingTreeManifest(snapshotTree, postCaptureSnapshotTree, 'Post-capture evidence snapshot')
  writeFileSync(captureQcPath, `${JSON.stringify({
    version,
    workspaceFingerprint,
    siteDistTree: postCaptureSnapshotTree,
    siteDistSnapshot: `artifacts/demo/work-${version}/site-dist-snapshot`,
    inputBindings: captureInputBindings,
    outputBindings: { capture: captureDigest },
    viewport: { width: 1920, height: 1080 },
    plannedDurationSeconds: timeline.durationSeconds,
    maximumDispatchDriftSeconds,
    maximumSceneReadyDriftSeconds,
    cueActions: actionLog
  }, null, 2)}\n`)
  console.log(JSON.stringify({ capturePath, captureQcPath, cueCount: actionLog.length }, null, 2))
} finally {
  for (const [signal, handler] of signalHandlers) process.off(signal, handler)
  await cleanup()
}

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

import { computeWorkspaceFingerprint } from './evidence-sources.mjs'
import {
  assertFreshWorkspace,
  createProcessRegistry,
  hashDirectoryTree,
  runTrackedCommand,
  sha256File
} from './demo-integrity.mjs'
import { buildCueTimeline, renderSrt, validateDemoCues } from './demo-timeline.mjs'

const projectRoot = resolve(import.meta.dirname, '..')
const version = process.env.MATCHSEAL_DEMO_VERSION ?? 'v1'
if (!/^v[1-9][0-9]*$/.test(version)) throw new Error('MATCHSEAL_DEMO_VERSION must look like v1 or v2.')

const cuesPath = resolve(projectRoot, process.env.MATCHSEAL_DEMO_CUES ?? 'ops/demo-cues_v2.json')
const artifactDir = join(projectRoot, 'artifacts', 'demo')
const workDir = join(artifactDir, `work-${version}`)
const narrationPath = join(artifactDir, `matchseal-demo-narration-${version}.wav`)
const subtitlePath = join(artifactDir, `matchseal-demo-subtitles-${version}.srt`)
const timelinePath = join(artifactDir, `matchseal-demo-timeline-${version}.json`)
const qcPath = join(artifactDir, `matchseal-demo-audio-qc-${version}.json`)
const testProofPath = join(projectRoot, 'proof', 'test-run.json')
const siteDistDir = join(projectRoot, 'site', 'dist')
const voice = process.env.MATCHSEAL_DEMO_VOICE ?? 'Matilda (Premium)'
const speakingRate = Number(process.env.MATCHSEAL_DEMO_RATE ?? '172')

const childProcesses = createProcessRegistry()

async function run(command, args, options = {}) {
  try {
    return await runTrackedCommand(childProcesses, command, args, {
      cwd: options.cwd ?? projectRoot,
      encoding: options.encoding ?? 'utf8',
      stdio: options.stdio ?? ['ignore', 'pipe', 'pipe']
    })
  } catch (error) {
    const stderr = error?.stderr?.toString().trim()
    throw new Error(`${command} failed${stderr === undefined || stderr.length === 0 ? '' : `: ${stderr}`}`)
  }
}

function ensureFresh(paths) {
  const existing = paths.filter((path) => existsSync(path))
  if (existing.length > 0) {
    throw new Error(`Demo ${version} already exists (${existing.map(basename).join(', ')}). Use a new MATCHSEAL_DEMO_VERSION.`)
  }
}

function writeAtomic(path, content) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${process.pid}`
  writeFileSync(temporary, content)
  renameSync(temporary, path)
}

async function measuredDuration(path) {
  const value = Number((await run('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1', path
  ])).trim())
  if (!Number.isFinite(value) || value <= 0) throw new Error(`Could not measure audio duration for ${path}.`)
  return Math.round(value * 1_000) / 1_000
}

function concatEntry(path) {
  return `file '${path.replaceAll("'", "'\\''")}'`
}

let cleanupPromise
const cleanup = () => {
  cleanupPromise ??= childProcesses.terminateAll()
  return cleanupPromise
}
const signalHandlers = new Map()
for (const [signal, exitCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  const handler = () => { void cleanup().finally(() => process.exit(exitCode)) }
  signalHandlers.set(signal, handler)
  process.once(signal, handler)
}

try {
  if (!Number.isInteger(speakingRate) || speakingRate < 130 || speakingRate > 210) {
    throw new Error('MATCHSEAL_DEMO_RATE must be an integer from 130 to 210 words per minute.')
  }

  await run('ffmpeg', ['-version'])
  await run('ffprobe', ['-version'])
  const voices = await run('say', ['-v', '?'])
  if (!voices.includes(voice)) throw new Error(`macOS voice "${voice}" is not installed.`)

  const cues = validateDemoCues(JSON.parse(readFileSync(cuesPath, 'utf8')))
  const workspaceFingerprint = await computeWorkspaceFingerprint(projectRoot)
  const testProof = JSON.parse(readFileSync(testProofPath, 'utf8'))
  assertFreshWorkspace({
    currentFingerprint: workspaceFingerprint,
    recordedFingerprint: workspaceFingerprint,
    testFingerprint: testProof.sourceFingerprint
  })
  const siteDistTree = await hashDirectoryTree(siteDistDir, workspaceFingerprint)
  ensureFresh([narrationPath, subtitlePath, timelinePath, qcPath])
  rmSync(workDir, { recursive: true, force: true })
  mkdirSync(workDir, { recursive: true })

const normalizedCuePaths = []
const durations = []
for (const [index, cue] of cues.entries()) {
  const prefix = String(index + 1).padStart(2, '0')
  const sourcePath = join(workDir, `${prefix}-${cue.id}.aiff`)
  const normalizedPath = join(workDir, `${prefix}-${cue.id}.wav`)
  await run('say', ['-v', voice, '-r', String(speakingRate), '-o', sourcePath, cue.speech])
  await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', sourcePath,
    '-af', 'highpass=f=75,lowpass=f=15000,loudnorm=I=-18:TP=-2:LRA=9',
    '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', normalizedPath
  ])
  normalizedCuePaths.push(normalizedPath)
  durations.push(await measuredDuration(normalizedPath))
}

const timingOptions = { introSeconds: 0.75, gapSeconds: 0.45, outroSeconds: 0.9 }
const timeline = buildCueTimeline(cues, durations, timingOptions)
const introPath = join(workDir, 'silence-intro.wav')
const gapPath = join(workDir, 'silence-gap.wav')
const outroPath = join(workDir, 'silence-outro.wav')
for (const [path, seconds] of [
  [introPath, timingOptions.introSeconds],
  [gapPath, timingOptions.gapSeconds],
  [outroPath, timingOptions.outroSeconds]
]) {
  await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
    '-i', 'anullsrc=r=48000:cl=stereo', '-t', String(seconds),
    '-c:a', 'pcm_s16le', path
  ])
}

const concatPaths = [introPath]
for (const [index, cuePath] of normalizedCuePaths.entries()) {
  concatPaths.push(cuePath)
  if (index < normalizedCuePaths.length - 1) concatPaths.push(gapPath)
}
concatPaths.push(outroPath)
const concatPath = join(workDir, 'narration-concat.txt')
writeFileSync(concatPath, `${concatPaths.map(concatEntry).join('\n')}\n`)
await run('ffmpeg', [
  '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0',
  '-i', concatPath, '-c:a', 'pcm_s16le', narrationPath
])

const measuredNarrationSeconds = await measuredDuration(narrationPath)
if (Math.abs(measuredNarrationSeconds - timeline.durationSeconds) > 0.08) {
  throw new Error(`Narration duration ${measuredNarrationSeconds}s does not match timeline ${timeline.durationSeconds}s.`)
}

writeAtomic(subtitlePath, renderSrt(timeline))
writeAtomic(timelinePath, `${JSON.stringify({ ...timeline, voice, speakingRate, workspaceFingerprint }, null, 2)}\n`)
const inputBindings = {
  cues: await sha256File(cuesPath),
  testProof: await sha256File(testProofPath),
  siteDistTree: siteDistTree.digest
}
const outputBindings = {
  narration: await sha256File(narrationPath),
  subtitles: await sha256File(subtitlePath),
  timeline: await sha256File(timelinePath)
}
writeAtomic(qcPath, `${JSON.stringify({
  version,
  voice,
  speakingRate,
  workspaceFingerprint,
  siteDistTree,
  inputBindings,
  outputBindings,
  cueCount: cues.length,
  measuredCueSeconds: durations,
  measuredNarrationSeconds,
  hardLimitSeconds: 180,
  withinHardLimit: measuredNarrationSeconds <= 180
}, null, 2)}\n`)

console.log(JSON.stringify({
  narrationPath,
  subtitlePath,
  timelinePath,
  durationSeconds: measuredNarrationSeconds,
  voice,
  speakingRate
}, null, 2))
} finally {
  for (const [signal, handler] of signalHandlers) process.off(signal, handler)
  await cleanup()
}

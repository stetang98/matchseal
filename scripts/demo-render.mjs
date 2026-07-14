import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

import { computeWorkspaceFingerprint } from './evidence-sources.mjs'
import {
  assertFreshWorkspace,
  assertMatchingBindings,
  assertMatchingTreeManifest,
  createProcessRegistry,
  formatTrackedCommandError,
  hashDirectoryTree,
  runTrackedCommand,
  sha256File
} from './demo-integrity.mjs'

const projectRoot = resolve(import.meta.dirname, '..')
const version = process.env.MATCHSEAL_DEMO_VERSION ?? 'v1'
if (!/^v[1-9][0-9]*$/.test(version)) throw new Error('MATCHSEAL_DEMO_VERSION must look like v1 or v2.')

const artifactDir = join(projectRoot, 'artifacts', 'demo')
const workDir = join(artifactDir, `work-${version}`)
const siteDistSnapshotDir = join(workDir, 'site-dist-snapshot')
const screenName = `matchseal-demo-screen-${version}.webm`
const narrationName = `matchseal-demo-narration-${version}.wav`
const subtitleName = `matchseal-demo-subtitles-${version}.srt`
const timelineName = `matchseal-demo-timeline-${version}.json`
const audioQcName = `matchseal-demo-audio-qc-${version}.json`
const ttsSpecPath = join(workDir, 'mlx-spec.json')
const ttsProjectPath = join(projectRoot, 'ops', 'tts', 'pyproject.toml')
const ttsLockPath = join(projectRoot, 'ops', 'tts', 'uv.lock')
const captureQcName = `matchseal-demo-capture-qc-${version}.json`
const outputName = `matchseal-demo-${version}.mp4`
const qcName = `matchseal-demo-final-qc-${version}.json`
const cuesPath = resolve(projectRoot, process.env.MATCHSEAL_DEMO_CUES ?? 'ops/demo-cues_v2.json')
const testProofPath = join(projectRoot, 'proof', 'test-run.json')
const publicProofPath = join(projectRoot, 'site', 'public', 'proof.json')
const distProofPath = join(siteDistSnapshotDir, 'proof.json')
const distIndexPath = join(siteDistSnapshotDir, 'index.html')
const consoleCapturePath = join(siteDistSnapshotDir, 'matchseal-console-v2.png')
const coverPath = join(projectRoot, 'assets', 'cover', 'matchseal-submission-cover-background-v1.png')
const logoPath = join(projectRoot, 'assets', 'brand', 'matchseal-logo-480-v1.png')

const childProcesses = createProcessRegistry()

async function run(command, args, options = {}) {
  try {
    return await runTrackedCommand(childProcesses, command, args, {
      cwd: options.cwd ?? artifactDir,
      encoding: 'utf8',
      stdio: options.stdio ?? ['ignore', 'pipe', 'pipe']
    })
  } catch (error) {
    throw new Error(formatTrackedCommandError(command, error), { cause: error })
  }
}

function required(name) {
  const path = join(artifactDir, name)
  if (!existsSync(path)) throw new Error(`Required demo input is missing: ${path}`)
  return path
}

async function mediaProbe(name) {
  return JSON.parse(await run('ffprobe', [
    '-v', 'error', '-show_entries',
    'format=duration,size:stream=index,codec_name,codec_type,width,height,r_frame_rate,sample_rate,channels',
    '-of', 'json', name
  ]))
}

function durationOf(probe) {
  const duration = Number(probe.format?.duration)
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Media duration is unavailable.')
  return duration
}

async function main() {
for (const name of [screenName, narrationName, subtitleName, timelineName, audioQcName, captureQcName]) required(name)
for (const path of [
  cuesPath, testProofPath, publicProofPath, distProofPath, distIndexPath, ttsSpecPath,
  ttsProjectPath, ttsLockPath,
  consoleCapturePath, coverPath, logoPath
]) {
  if (!existsSync(path)) throw new Error(`Required demo input is missing: ${path}`)
}
const outputPath = join(artifactDir, outputName)
const qcPath = join(artifactDir, qcName)
if (existsSync(outputPath) || existsSync(qcPath)) {
  throw new Error(`Final demo ${version} already exists (${basename(outputPath)}). Use a new MATCHSEAL_DEMO_VERSION.`)
}

const timeline = JSON.parse(readFileSync(join(artifactDir, timelineName), 'utf8'))
const captureQc = JSON.parse(readFileSync(join(artifactDir, captureQcName), 'utf8'))
const testProof = JSON.parse(readFileSync(testProofPath, 'utf8'))
const workspaceFingerprint = await computeWorkspaceFingerprint(projectRoot)
assertFreshWorkspace({
  currentFingerprint: workspaceFingerprint,
  recordedFingerprint: captureQc.workspaceFingerprint,
  testFingerprint: testProof.sourceFingerprint
})
if (timeline.workspaceFingerprint !== workspaceFingerprint) throw new Error('Demo timeline workspace fingerprint is stale.')
const siteDistTree = await hashDirectoryTree(siteDistSnapshotDir, workspaceFingerprint)
assertMatchingTreeManifest(captureQc.siteDistTree, siteDistTree, 'Evidence site')
const captureInputBindings = {
  cues: await sha256File(cuesPath),
  testProof: await sha256File(testProofPath),
  siteDistTree: siteDistTree.digest,
  ttsSpec: await sha256File(ttsSpecPath),
  ttsProject: await sha256File(ttsProjectPath),
  ttsLock: await sha256File(ttsLockPath),
  narration: await sha256File(join(artifactDir, narrationName)),
  subtitles: await sha256File(join(artifactDir, subtitleName)),
  timeline: await sha256File(join(artifactDir, timelineName)),
  audioQc: await sha256File(join(artifactDir, audioQcName)),
  publicProof: await sha256File(publicProofPath),
  distProof: await sha256File(distProofPath),
  distIndex: await sha256File(distIndexPath),
  consoleCapture: await sha256File(consoleCapturePath),
  cover: await sha256File(coverPath),
  logo: await sha256File(logoPath)
}
assertMatchingBindings(captureQc.inputBindings, captureInputBindings, 'Capture input')
const captureOutputBindings = { capture: await sha256File(join(artifactDir, screenName)) }
assertMatchingBindings(captureQc.outputBindings, captureOutputBindings, 'Capture output')
const plannedDuration = Number(timeline.durationSeconds)
if (!Number.isFinite(plannedDuration) || plannedDuration <= 0 || plannedDuration > 180) {
  throw new Error(`Invalid demo timeline duration: ${timeline.durationSeconds}.`)
}
const sourceVideoProbe = await mediaProbe(screenName)
const sourceAudioProbe = await mediaProbe(narrationName)
const sourceVideoDuration = durationOf(sourceVideoProbe)
const sourceAudioDuration = durationOf(sourceAudioProbe)
if (sourceVideoDuration < plannedDuration - 0.1) throw new Error('Screen recording is shorter than the demo timeline.')
if (Math.abs(sourceAudioDuration - plannedDuration) > 0.1) throw new Error('Narration and demo timeline durations do not match.')

const subtitleFilter = `subtitles=${subtitleName}:force_style='FontName=Helvetica,FontSize=23,PrimaryColour=&H00FFFFFF,OutlineColour=&H00312A18,BackColour=&H90040E0C,BorderStyle=3,Outline=1,Shadow=0,MarginV=40,Alignment=2'`
const videoFilter = [
  `trim=duration=${plannedDuration}`,
  'setpts=PTS-STARTPTS',
  'fps=30',
  'scale=1920:1080:force_original_aspect_ratio=decrease:flags=lanczos',
  'pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=0x071d18',
  subtitleFilter
].join(',')
const fadeOutStart = Math.max(0, plannedDuration - 0.7)
await run('ffmpeg', [
  '-hide_banner', '-loglevel', 'error', '-y',
  '-i', screenName, '-i', narrationName,
  '-filter_complex', `[0:v]${videoFilter}[video];[1:a]afade=t=in:st=0:d=0.2,afade=t=out:st=${fadeOutStart}:d=0.7[audio]`,
  '-map', '[video]', '-map', '[audio]',
  '-t', String(plannedDuration),
  '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p',
  '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
  '-movflags', '+faststart', outputName
], { stdio: ['ignore', 'inherit', 'inherit'] })

const finalProbe = await mediaProbe(outputName)
const finalDuration = durationOf(finalProbe)
const videoStream = finalProbe.streams.find((stream) => stream.codec_type === 'video')
const audioStream = finalProbe.streams.find((stream) => stream.codec_type === 'audio')
const sha256 = await sha256File(outputPath)
const checks = {
  withinThreeMinutes: finalDuration <= 180,
  durationMatchesTimeline: Math.abs(finalDuration - plannedDuration) <= 0.1,
  fullHd: videoStream?.width === 1920 && videoStream?.height === 1080,
  h264: videoStream?.codec_name === 'h264',
  aac: audioStream?.codec_name === 'aac'
}
if (Object.values(checks).some((value) => value !== true)) {
  throw new Error(`Final demo media checks failed: ${JSON.stringify(checks)}`)
}

writeFileSync(qcPath, `${JSON.stringify({
  version,
  output: outputName,
  sha256,
  workspaceFingerprint,
  inputBindings: {
    ...captureInputBindings,
    ...captureOutputBindings,
    captureQc: await sha256File(join(artifactDir, captureQcName))
  },
  plannedDurationSeconds: plannedDuration,
  finalDurationSeconds: finalDuration,
  sourceVideoDurationSeconds: sourceVideoDuration,
  sourceAudioDurationSeconds: sourceAudioDuration,
  checks,
  streams: finalProbe.streams,
  format: finalProbe.format
}, null, 2)}\n`)
console.log(JSON.stringify({ outputPath, qcPath, sha256, finalDuration, checks }, null, 2))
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
  await main()
} finally {
  for (const [signal, handler] of signalHandlers) process.off(signal, handler)
  await cleanup()
}

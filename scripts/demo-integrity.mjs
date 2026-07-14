import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { cp, lstat, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

const digestPattern = /^[0-9a-f]{64}$/
const fingerprintPattern = /^0x[0-9a-f]{64}$/

function rounded(value) {
  return Math.round(value * 1_000) / 1_000
}

export function sha256File(path) {
  return new Promise((resolve, reject) => {
    const digest = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('error', reject)
    stream.on('data', (chunk) => digest.update(chunk))
    stream.on('end', () => resolve(digest.digest('hex')))
  })
}

export async function hashDirectoryTree(rootPath, workspaceFingerprint) {
  if (typeof workspaceFingerprint !== 'string' || !fingerprintPattern.test(workspaceFingerprint)) {
    throw new Error('Directory tree workspace fingerprint is invalid.')
  }
  const rootStat = await lstat(rootPath)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('Directory tree root must be a real directory.')
  const files = []
  const walk = async (directory, prefix = '') => {
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name, 'en'))
    for (const entry of entries) {
      const path = join(directory, entry.name)
      const relativePath = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
      const stat = await lstat(path)
      if (stat.isSymbolicLink()) throw new Error(`Directory tree contains a symbolic link: ${relativePath}`)
      if (stat.isDirectory()) {
        await walk(path, relativePath)
      } else if (stat.isFile()) {
        files.push({ path: relativePath, sha256: await sha256File(path) })
      } else {
        throw new Error(`Directory tree contains a non-regular file: ${relativePath}`)
      }
    }
  }
  await walk(rootPath)
  const canonical = `${JSON.stringify({ workspaceFingerprint, files })}\n`
  return {
    algorithm: 'sha256',
    workspaceFingerprint,
    files,
    digest: createHash('sha256').update(canonical).digest('hex')
  }
}

export function assertMatchingTreeManifest(expected, actual, label) {
  if (expected === null || typeof expected !== 'object' || actual === null || typeof actual !== 'object') {
    throw new Error(`${label} tree manifests must be objects.`)
  }
  if (expected.algorithm !== 'sha256' || actual.algorithm !== 'sha256') {
    throw new Error(`${label} tree manifest algorithm is invalid.`)
  }
  if (expected.workspaceFingerprint !== actual.workspaceFingerprint) {
    throw new Error(`${label} tree workspace fingerprint does not match.`)
  }
  if (!digestPattern.test(expected.digest) || !digestPattern.test(actual.digest) || expected.digest !== actual.digest) {
    throw new Error(`${label} tree digest does not match.`)
  }
  if (!Array.isArray(expected.files) || !Array.isArray(actual.files) || JSON.stringify(expected.files) !== JSON.stringify(actual.files)) {
    throw new Error(`${label} tree file manifest does not match.`)
  }
}

export async function createVerifiedDirectorySnapshot(sourcePath, destinationPath, expectedManifest) {
  const sourceManifest = await hashDirectoryTree(sourcePath, expectedManifest?.workspaceFingerprint)
  assertMatchingTreeManifest(expectedManifest, sourceManifest, 'Snapshot source')
  try {
    await lstat(destinationPath)
    throw new Error(`Snapshot destination already exists: ${destinationPath}`)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }

  const temporaryPath = `${destinationPath}.tmp-${process.pid}`
  await rm(temporaryPath, { recursive: true, force: true })
  try {
    await cp(sourcePath, temporaryPath, {
      recursive: true,
      dereference: false,
      errorOnExist: true,
      force: false
    })
    const copiedManifest = await hashDirectoryTree(temporaryPath, expectedManifest.workspaceFingerprint)
    assertMatchingTreeManifest(expectedManifest, copiedManifest, 'Snapshot copy')
    await rename(temporaryPath, destinationPath)
    const finalManifest = await hashDirectoryTree(destinationPath, expectedManifest.workspaceFingerprint)
    assertMatchingTreeManifest(expectedManifest, finalManifest, 'Snapshot final')
    return finalManifest
  } finally {
    await rm(temporaryPath, { recursive: true, force: true })
  }
}

export function assertMatchingBindings(expected, actual, label) {
  if (expected === null || typeof expected !== 'object' || actual === null || typeof actual !== 'object') {
    throw new Error(`${label} bindings must be objects.`)
  }
  const expectedNames = Object.keys(expected).sort()
  const actualNames = Object.keys(actual).sort()
  if (expectedNames.length !== actualNames.length || expectedNames.some((name, index) => name !== actualNames[index])) {
    throw new Error(`${label} binding names do not match.`)
  }
  for (const [name, expectedDigest] of Object.entries(expected)) {
    const actualDigest = actual[name]
    if (!digestPattern.test(expectedDigest) || !digestPattern.test(actualDigest) || actualDigest !== expectedDigest) {
      throw new Error(`${label} ${name} digest does not match.`)
    }
  }
}

export function assertFreshWorkspace({ currentFingerprint, recordedFingerprint, testFingerprint }) {
  for (const [label, fingerprint] of Object.entries({ currentFingerprint, recordedFingerprint, testFingerprint })) {
    if (typeof fingerprint !== 'string' || !fingerprintPattern.test(fingerprint)) {
      throw new Error(`${label} workspace fingerprint is invalid.`)
    }
  }
  if (currentFingerprint !== recordedFingerprint || currentFingerprint !== testFingerprint) {
    throw new Error('Demo workspace fingerprint does not match the recorded audio and test proof.')
  }
}

export function cueTiming({ id, plannedSeconds, dispatchSeconds, readySeconds }) {
  if (typeof id !== 'string' || id.length === 0) throw new Error('Cue timing requires an id.')
  for (const [label, value] of Object.entries({ plannedSeconds, dispatchSeconds, readySeconds })) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`${label} must be a non-negative number.`)
  }
  if (readySeconds < dispatchSeconds) throw new Error('Scene ready time cannot precede cue dispatch.')
  return {
    id,
    plannedStartSeconds: rounded(plannedSeconds),
    dispatchSeconds: rounded(dispatchSeconds),
    dispatchDriftSeconds: rounded(dispatchSeconds - plannedSeconds),
    sceneReadySeconds: rounded(readySeconds),
    sceneReadyDriftSeconds: rounded(readySeconds - plannedSeconds)
  }
}

function childExited(child) {
  return child.exitCode !== null || child.signalCode !== null
}

function processGroupExists(pid) {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    if (error?.code === 'EPERM') return true
    throw error
  }
}

function useProcessGroup(child, processGroup) {
  return processGroup && process.platform !== 'win32' && child.pid !== undefined
}

function treeExited(child, processGroup) {
  if (!childExited(child)) return false
  return !useProcessGroup(child, processGroup) || !processGroupExists(child.pid)
}

async function waitForTreeExit(child, timeoutMs, processGroup) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() <= deadline) {
    if (treeExited(child, processGroup)) return true
    await new Promise((resolve) => setTimeout(resolve, Math.min(20, Math.max(1, deadline - Date.now()))))
  }
  return treeExited(child, processGroup)
}

function signalChild(child, signal, processGroup) {
  if (useProcessGroup(child, processGroup)) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch (error) {
      if (error?.code !== 'ESRCH') throw error
    }
  }
  if (childExited(child)) return
  try {
    child.kill(signal)
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error
  }
}

export async function terminateProcessTree(child, { graceMs = 3_000, processGroup = true } = {}) {
  if (treeExited(child, processGroup)) return
  signalChild(child, 'SIGTERM', processGroup)
  if (await waitForTreeExit(child, graceMs, processGroup)) return
  signalChild(child, 'SIGKILL', processGroup)
  if (!(await waitForTreeExit(child, graceMs, processGroup))) {
    throw new Error(`Process tree ${child.pid ?? 'unknown'} did not exit.`)
  }
}

export function createProcessRegistry() {
  const entries = new Map()
  return {
    get size() {
      return entries.size
    },
    track(child, options = {}) {
      const processGroup = options.processGroup ?? true
      entries.set(child, { child, processGroup })
      child.once('exit', () => {
        if (treeExited(child, processGroup)) entries.delete(child)
      })
      return child
    },
    release(child) {
      entries.delete(child)
    },
    async terminateAll(options = {}) {
      const pending = [...entries.values()]
      const results = await Promise.allSettled(pending.map(async ({ child, processGroup }) => {
        await terminateProcessTree(child, { ...options, processGroup })
        entries.delete(child)
      }))
      const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason)
      if (errors.length > 0) throw new AggregateError(errors, 'One or more child process trees did not exit.')
    }
  }
}

export function formatTrackedCommandError(command, error) {
  const detail = error instanceof Error ? error.message : String(error)
  return `${command} failed: ${detail}`
}

export function runTrackedCommand(registry, command, args, options = {}) {
  const child = registry.track(spawn(command, args, {
    cwd: options.cwd,
    detached: process.platform !== 'win32',
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe']
  }))
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(options.encoding ?? 'utf8') })
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(options.encoding ?? 'utf8') })
    child.once('error', (error) => {
      if (settled) return
      settled = true
      registry.release(child)
      reject(error)
    })
    child.once('close', (code, signal) => {
      if (settled) return
      settled = true
      if (code === 0) {
        resolve(stdout)
      } else {
        const detail = stderr.trim()
        reject(new Error(`${command} exited with ${code === null ? `signal ${signal}` : `code ${code}`}${detail.length === 0 ? '' : `: ${detail}`}`))
      }
    })
  })
}

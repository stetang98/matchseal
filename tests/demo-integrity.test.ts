import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'

import {
  assertFreshWorkspace,
  assertMatchingTreeManifest,
  assertMatchingBindings,
  createProcessRegistry,
  createVerifiedDirectorySnapshot,
  cueTiming,
  formatTrackedCommandError,
  hashDirectoryTree,
  runTrackedCommand,
  sha256File,
  terminateProcessTree
} from '../scripts/demo-integrity.mjs'

const temporaryPaths: string[] = []

async function waitForText(path: string): Promise<string> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    try {
      return await readFile(path, 'utf8')
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  throw new Error(`Timed out waiting for ${path}`)
}

async function waitForProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Process ${pid} remained alive.`)
}

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('demo artifact integrity', () => {
  test('hashes artifact bytes with SHA-256', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'matchseal-demo-integrity-'))
    temporaryPaths.push(directory)
    const path = join(directory, 'artifact.txt')
    await writeFile(path, 'MatchSeal\n')

    await expect(sha256File(path)).resolves.toBe('2f34662fae17e4b7f2d2214c2f4c7f7969de4e1333e62c8aeb44d506edc86675')
  })

  test('binds every built-site file and rejects a changed bundled asset', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'matchseal-demo-site-tree-'))
    temporaryPaths.push(directory)
    await mkdir(join(directory, 'assets'))
    await writeFile(join(directory, 'index.html'), '<main>MatchSeal</main>\n')
    await writeFile(join(directory, 'assets', 'app.js'), 'console.log("v1")\n')
    const workspaceFingerprint = `0x${'f'.repeat(64)}`

    const expected = await hashDirectoryTree(directory, workspaceFingerprint)
    expect(expected.files.map((file) => file.path)).toEqual(['assets/app.js', 'index.html'])
    expect(expected.workspaceFingerprint).toBe(workspaceFingerprint)

    await writeFile(join(directory, 'assets', 'app.js'), 'console.log("tampered")\n')
    const actual = await hashDirectoryTree(directory, workspaceFingerprint)
    expect(actual.digest).not.toBe(expected.digest)
    expect(() => assertMatchingTreeManifest(expected, actual, 'Evidence site')).toThrow(/digest/i)
  })

  test('rejects symbolic links in a built-site tree', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'matchseal-demo-site-link-'))
    temporaryPaths.push(directory)
    const outside = join(directory, '..', `outside-${Date.now()}.txt`)
    temporaryPaths.push(outside)
    await writeFile(outside, 'outside\n')
    await symlink(outside, join(directory, 'linked.txt'))

    await expect(hashDirectoryTree(directory, `0x${'f'.repeat(64)}`)).rejects.toThrow(/symbolic link/i)
  })

  test('serves an immutable verified snapshot instead of a mutable build directory', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'matchseal-demo-site-snapshot-'))
    temporaryPaths.push(directory)
    const source = join(directory, 'source')
    const snapshot = join(directory, 'snapshot')
    await mkdir(join(source, 'assets'), { recursive: true })
    await writeFile(join(source, 'index.html'), '<main>source</main>\n')
    await writeFile(join(source, 'assets', 'app.js'), 'console.log("verified")\n')
    const workspaceFingerprint = `0x${'f'.repeat(64)}`
    const expected = await hashDirectoryTree(source, workspaceFingerprint)

    await expect(createVerifiedDirectorySnapshot(source, snapshot, expected)).resolves.toEqual(expected)
    await writeFile(join(source, 'assets', 'app.js'), 'console.log("source changed")\n')
    const unchangedSnapshot = await hashDirectoryTree(snapshot, workspaceFingerprint)
    expect(() => assertMatchingTreeManifest(expected, unchangedSnapshot, 'Evidence snapshot')).not.toThrow()

    await writeFile(join(snapshot, 'assets', 'app.js'), 'console.log("snapshot changed")\n')
    const changedSnapshot = await hashDirectoryTree(snapshot, workspaceFingerprint)
    expect(() => assertMatchingTreeManifest(expected, changedSnapshot, 'Evidence snapshot')).toThrow(/digest/i)
  })

  test('rejects stale or mixed artifact bindings', () => {
    const expected = { timeline: 'a'.repeat(64), narration: 'b'.repeat(64) }
    expect(() => assertMatchingBindings(expected, expected, 'capture input')).not.toThrow()
    expect(() => assertMatchingBindings(expected, { ...expected, narration: 'c'.repeat(64) }, 'capture input')).toThrow(/narration.*digest/i)
    expect(() => assertMatchingBindings(expected, { timeline: 'a'.repeat(64) }, 'capture input')).toThrow(/binding names/i)
    expect(() => assertMatchingBindings({ timeline: 'a'.repeat(64) }, expected, 'capture input')).toThrow(/binding names/i)
  })

  test('requires audio, test proof, and current source to share one workspace fingerprint', () => {
    const fingerprint = `0x${'d'.repeat(64)}`
    expect(() => assertFreshWorkspace({
      currentFingerprint: fingerprint,
      recordedFingerprint: fingerprint,
      testFingerprint: fingerprint
    })).not.toThrow()
    expect(() => assertFreshWorkspace({
      currentFingerprint: fingerprint,
      recordedFingerprint: `0x${'e'.repeat(64)}`,
      testFingerprint: fingerprint
    })).toThrow(/workspace fingerprint/i)
  })

  test('records both dispatch drift and scene-ready drift', () => {
    expect(cueTiming({ id: 'proof', plannedSeconds: 10, dispatchSeconds: 10.01, readySeconds: 10.42 })).toEqual({
      id: 'proof',
      plannedStartSeconds: 10,
      dispatchSeconds: 10.01,
      dispatchDriftSeconds: 0.01,
      sceneReadySeconds: 10.42,
      sceneReadyDriftSeconds: 0.42
    })
    expect(() => cueTiming({ id: 'proof', plannedSeconds: 10, dispatchSeconds: 10.2, readySeconds: 10.1 })).toThrow(/scene ready/i)
  })

  test('terminates descendants that outlive the direct child and ignore SIGTERM', async () => {
    if (process.platform === 'win32') return
    const directory = await mkdtemp(join(tmpdir(), 'matchseal-demo-process-tree-'))
    temporaryPaths.push(directory)
    const pidPath = join(directory, 'descendant.pid')
    const descendantScript = `
      process.on('SIGTERM', () => {})
      require('node:fs').writeFileSync(${JSON.stringify(pidPath)}, String(process.pid))
      setInterval(() => {}, 1000)
    `
    const parentScript = `
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendantScript)}], { stdio: 'ignore' })
      setInterval(() => {}, 1000)
    `
    const child = spawn(process.execPath, ['-e', parentScript], {
      detached: true,
      stdio: 'ignore'
    })
    const descendantPid = Number(await waitForText(pidPath))
    await terminateProcessTree(child, { graceMs: 100 })
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    await waitForProcessExit(descendantPid)
  })

  test('tracks and terminates a child before startup readiness completes', async () => {
    const registry = createProcessRegistry()
    const child = registry.track(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: process.platform !== 'win32',
      stdio: 'ignore'
    }))

    await registry.terminateAll({ graceMs: 100 })
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    expect(registry.size).toBe(0)
  })

  test('runs a finite command through the process registry', async () => {
    const registry = createProcessRegistry()
    await expect(runTrackedCommand(
      registry,
      process.execPath,
      ['-e', 'process.stdout.write("tracked-output")']
    )).resolves.toBe('tracked-output')
    expect(registry.size).toBe(0)
  })

  test('preserves tracked command diagnostics for render failures', async () => {
    const registry = createProcessRegistry()
    try {
      await expect(runTrackedCommand(
        registry,
        process.execPath,
        ['-e', "console.error('render-diagnostic-detail'); process.exit(9)"]
      )).rejects.toSatisfy((error) => {
        expect(formatTrackedCommandError('ffmpeg', error)).toMatch(/render-diagnostic-detail/)
        return true
      })
    } finally {
      await registry.terminateAll()
    }
  })

  test('releases a tracked command that fails to spawn', async () => {
    const registry = createProcessRegistry()
    await expect(runTrackedCommand(
      registry,
      `matchseal-command-that-does-not-exist-${process.pid}`,
      []
    )).rejects.toThrow(/ENOENT|not found/i)
    expect(registry.size).toBe(0)
  })
})

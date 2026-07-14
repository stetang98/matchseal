import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { describe, expect, test } from 'vitest'

import { createProcessRegistry } from '../scripts/demo-integrity.mjs'
import { ensureServer } from '../scripts/demo-server.mjs'

describe('demo server lifecycle', () => {
  test('cleans a failed spawn without bypassing cleanup of an earlier server', async () => {
    const registry = createProcessRegistry()
    const firstServer = registry.track(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: process.platform !== 'win32',
      stdio: 'ignore'
    }))
    await once(firstServer, 'spawn')

    await expect(ensureServer({
      url: 'http://127.0.0.1:1',
      command: `matchseal-server-that-does-not-exist-${process.pid}`,
      args: [],
      cwd: process.cwd(),
      label: 'missing test server',
      registry,
      timeoutMs: 500
    })).rejects.toThrow(/ENOENT|not found/i)

    expect(registry.size).toBe(1)
    await registry.terminateAll({ graceMs: 100 })
    expect(firstServer.exitCode !== null || firstServer.signalCode !== null).toBe(true)
    expect(registry.size).toBe(0)
  })

  test('keeps a live failed-start process tracked when its first cleanup attempt fails', async () => {
    const registry = createProcessRegistry()
    const cleanupFailure = new Error('injected cleanup failure')

    await expect(ensureServer({
      url: 'http://127.0.0.1:1',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
      label: 'never-ready test server',
      registry,
      timeoutMs: 50,
      terminateImplementation: async () => { throw cleanupFailure }
    })).rejects.toThrow(/cleanup failure/i)

    expect(registry.size).toBe(1)
    await registry.terminateAll({ graceMs: 100 })
    expect(registry.size).toBe(0)
  })
})

import { spawn } from 'node:child_process'

import { terminateProcessTree } from './demo-integrity.mjs'

export async function serverResponds(url, fetchImplementation = fetch) {
  try {
    const response = await fetchImplementation(url, { signal: AbortSignal.timeout(1_000) })
    return response.ok
  } catch {
    return false
  }
}

async function waitForServer(url, child, label, timeoutMs, fetchImplementation) {
  const deadline = Date.now() + timeoutMs
  let spawnError
  let exitState
  const onError = (error) => { spawnError = error }
  const onExit = (code, signal) => { exitState = { code, signal } }
  child.on('error', onError)
  child.on('exit', onExit)
  try {
    while (Date.now() < deadline) {
      if (spawnError !== undefined) throw spawnError
      if (exitState !== undefined) {
        throw new Error(`${label} server exited with ${exitState.code === null ? `signal ${exitState.signal}` : `code ${exitState.code}`}.`)
      }
      if (await serverResponds(url, fetchImplementation)) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error(`${label} server did not become ready at ${url}.`)
  } finally {
    child.off('error', onError)
    child.off('exit', onExit)
  }
}

export async function ensureServer({
  url,
  command,
  args,
  cwd,
  label,
  registry,
  timeoutMs = 30_000,
  fetchImplementation = fetch,
  terminateImplementation = terminateProcessTree
}) {
  if (await serverResponds(url, fetchImplementation)) throw new Error(`${label} port is already occupied at ${url}.`)
  const child = registry.track(spawn(command, args, {
    cwd,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe']
  }))
  let log = ''
  child.stdout?.on('data', (chunk) => { log += chunk.toString() })
  child.stderr?.on('data', (chunk) => { log += chunk.toString() })
  try {
    await waitForServer(url, child, label, timeoutMs, fetchImplementation)
    return child
  } catch (error) {
    if (child.pid === undefined) {
      registry.release(child)
    } else {
      try {
        await terminateImplementation(child)
        registry.release(child)
      } catch (cleanupError) {
        const startupDetail = error instanceof Error ? error.message : String(error)
        const cleanupDetail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
        throw new AggregateError(
          [error, cleanupError],
          `${startupDetail}; cleanup failed: ${cleanupDetail}`
        )
      }
    }
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`${detail}${log.trim().length === 0 ? '' : `\n${log.trim()}`}`, { cause: error })
  }
}

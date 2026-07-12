import { spawn, type ChildProcess } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProtectedStore } from '../src/main/protected-storage.js'

interface ClosableStore {
  close(): Promise<void>
}

const roots: string[] = []
const stores: ClosableStore[] = []
const spawnedChildren = new Map<ChildProcess, RunningChild>()
const require = createRequire(import.meta.url)
const tsxCli = require.resolve('tsx/cli')
const protectedStorageModuleUrl = new URL('../src/main/protected-storage.ts', import.meta.url).href
const CHILD_TERMINATION_GRACE_MS = 250
const CHILD_FORCE_CLOSE_TIMEOUT_MS = 1_000

afterEach(async () => {
  try {
    await cancelChildren([...spawnedChildren.values()])
  } finally {
    spawnedChildren.clear()
    try {
      await Promise.all(stores.splice(0).map((store) => store.close()))
    } finally {
      vi.restoreAllMocks()
      vi.doUnmock('node:fs/promises')
      vi.resetModules()
      await Promise.all(roots.splice(0).map(async (root) => {
        await import('node:fs/promises').then(({ rm }) => rm(root, { recursive: true, force: true }))
      }))
    }
  }
})

async function root(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'matchseal-desktop-'))
  roots.push(directory)
  return directory
}

function transform(value: Buffer): Buffer {
  return Buffer.from(Array.from(value, (byte) => byte ^ 0xa5))
}

function safeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => transform(Buffer.from(value, 'utf8')),
    decryptString: (value: Buffer) => transform(value).toString('utf8')
  }
}

function trackStore<T extends ClosableStore>(store: T): T {
  stores.push(store)
  return store
}

function createStore(directory: string): ProtectedStore {
  return trackStore(new ProtectedStore(directory, safeStorage()))
}

async function protectedEntries(directory: string): Promise<string[]> {
  return readdir(join(directory, 'protected')).catch(() => [])
}

interface ChildResult {
  readonly result: 'inserted' | 'exists' | 'replaced' | 'changed' | 'missing'
  readonly readBack: string | null
}

interface RunningChild {
  readonly ready: Promise<void>
  readonly result: Promise<ChildResult>
  readonly closed: Promise<void>
  start(): void
  cancel(): Promise<void>
}

async function cancelChildren(children: readonly RunningChild[]): Promise<void> {
  const outcomes = await Promise.allSettled(children.map((child) => child.cancel()))
  const failure = outcomes.find((outcome) => outcome.status === 'rejected')
  if (failure?.status === 'rejected') throw failure.reason
}

async function waitForChildrenReady(children: readonly RunningChild[]): Promise<void> {
  try {
    await Promise.all(children.map((child) => child.ready))
  } catch (error) {
    await cancelChildren(children)
    throw error
  }
}

async function closesWithin(closed: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      closed.then(() => true),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), timeoutMs)
      })
    ])
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
  }
}

async function startChildCreateIfAbsent(
  directory: string,
  recordId: string,
  value: string,
  failBeforeReady = false
): Promise<RunningChild> {
  const helperPath = join(directory, `child-create-${Math.random().toString(16).slice(2)}.ts`)
  await writeFile(helperPath, `
import { ProtectedStore } from ${JSON.stringify(protectedStorageModuleUrl)}
import { createInterface } from 'node:readline'

function transform(value: Buffer): Buffer {
  return Buffer.from(Array.from(value, (byte) => byte ^ 0xa5))
}

async function waitForStart(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of lines) {
    lines.close()
    if (line !== 'START') throw new Error('expected START')
    return
  }
  throw new Error('stdin closed before START')
}

async function main() {
  const [directory, recordId, value, startupMode] = process.argv.slice(2)
  if (startupMode === 'FAIL_BEFORE_READY') throw new Error('injected startup failure')
  const store = new ProtectedStore(directory, {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => transform(Buffer.from(plain, 'utf8')),
    decryptString: (encrypted) => transform(encrypted).toString('utf8')
  })

  let output
  try {
    process.stdout.write('READY\\n')
    await waitForStart()
    const result = await store.createIfAbsent(recordId, value)
    const readBack = await store.read(recordId)
    output = { result, readBack }
  } finally {
    await store.close()
  }
  process.stdout.write('RESULT ' + JSON.stringify(output) + '\\n')
}

main().catch((error) => {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : 'UNKNOWN'
  process.stderr.write(String(code))
  process.exit(1)
})
`, 'utf8')

  const child = spawn(process.execPath, [
    tsxCli,
    helperPath,
    directory,
    recordId,
    value,
    failBeforeReady ? 'FAIL_BEFORE_READY' : 'RUN'
  ], {
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let closedSeen = false
  let resolveClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })
  child.once('close', () => {
    closedSeen = true
    resolveClosed()
  })
  child.stdin.on('error', () => undefined)
  let stdout = ''
  let stderr = ''
  let readySeen = false
  let resolveReady!: () => void
  let rejectReady!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk
    if (!readySeen && stdout.split('\n').includes('READY')) {
      readySeen = true
      resolveReady()
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk
  })

  const result = new Promise<ChildResult>((resolve, reject) => {
    child.once('error', (error) => {
      if (!readySeen) rejectReady(error)
      reject(error)
    })
    child.once('close', (code, signal) => {
      if (!readySeen) {
        rejectReady(new Error(`child closed before READY: ${stderr}`))
      }
      if (code !== 0) {
        reject(new Error(`child closed ${code ?? signal ?? 'unknown'}: ${stderr}`))
        return
      }
      const resultLine = stdout.split('\n').find((line) => line.startsWith('RESULT '))
      if (resultLine === undefined) {
        reject(new Error(`child produced no result: ${stdout}`))
        return
      }
      resolve(JSON.parse(resultLine.slice('RESULT '.length)) as ChildResult)
    })
  })
  void ready.catch(() => undefined)
  void result.catch(() => undefined)

  let cancelPromise: Promise<void> | null = null
  const runningChild: RunningChild = {
    ready,
    result,
    closed,
    start: () => {
      if (!child.stdin.destroyed) child.stdin.end('START\n')
    },
    cancel: () => {
      if (cancelPromise !== null) return cancelPromise
      cancelPromise = (async () => {
        if (!child.stdin.destroyed) child.stdin.end()
        if (closedSeen) return
        child.kill('SIGTERM')
        if (await closesWithin(closed, CHILD_TERMINATION_GRACE_MS)) return
        child.kill('SIGKILL')
        if (!await closesWithin(closed, CHILD_FORCE_CLOSE_TIMEOUT_MS)) {
          throw new Error(`child did not close after SIGKILL: ${child.pid ?? 'unknown pid'}`)
        }
      })()
      return cancelPromise
    }
  }
  spawnedChildren.set(child, runningChild)
  return runningChild
}

async function startChildReplaceIfCurrent(
  directory: string,
  recordId: string,
  expectedValue: string,
  value: string
): Promise<RunningChild> {
  const helperPath = join(directory, `child-replace-${Math.random().toString(16).slice(2)}.ts`)
  await writeFile(helperPath, `
import { ProtectedStore } from ${JSON.stringify(protectedStorageModuleUrl)}
import { createInterface } from 'node:readline'

function transform(value: Buffer): Buffer {
  return Buffer.from(Array.from(value, (byte) => byte ^ 0xa5))
}

async function waitForStart(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of lines) {
    lines.close()
    if (line !== 'START') throw new Error('expected START')
    return
  }
  throw new Error('stdin closed before START')
}

async function main() {
  const [directory, recordId, expectedValue, value] = process.argv.slice(2)
  const store = new ProtectedStore(directory, {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => transform(Buffer.from(plain, 'utf8')),
    decryptString: (encrypted) => transform(encrypted).toString('utf8')
  })

  let output
  try {
    process.stdout.write('READY\\n')
    await waitForStart()
    const result = await store.replaceIfCurrent(recordId, expectedValue, value)
    const readBack = await store.read(recordId)
    output = { result, readBack }
  } finally {
    await store.close()
  }
  process.stdout.write('RESULT ' + JSON.stringify(output) + '\\n')
}

main().catch((error) => {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : 'UNKNOWN'
  process.stderr.write(String(code))
  process.exit(1)
})
`, 'utf8')

  const child = spawn(process.execPath, [
    tsxCli,
    helperPath,
    directory,
    recordId,
    expectedValue,
    value
  ], {
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let closedSeen = false
  let resolveClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })
  child.once('close', () => {
    closedSeen = true
    resolveClosed()
  })
  child.stdin.on('error', () => undefined)
  let stdout = ''
  let stderr = ''
  let readySeen = false
  let resolveReady!: () => void
  let rejectReady!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk
    if (!readySeen && stdout.split('\n').includes('READY')) {
      readySeen = true
      resolveReady()
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk
  })

  const result = new Promise<ChildResult>((resolve, reject) => {
    child.once('error', (error) => {
      if (!readySeen) rejectReady(error)
      reject(error)
    })
    child.once('close', (code, signal) => {
      if (!readySeen) {
        rejectReady(new Error(`child closed before READY: ${stderr}`))
      }
      if (code !== 0) {
        reject(new Error(`child closed ${code ?? signal ?? 'unknown'}: ${stderr}`))
        return
      }
      const resultLine = stdout.split('\n').find((line) => line.startsWith('RESULT '))
      if (resultLine === undefined) {
        reject(new Error(`child produced no result: ${stdout}`))
        return
      }
      resolve(JSON.parse(resultLine.slice('RESULT '.length)) as ChildResult)
    })
  })
  void ready.catch(() => undefined)
  void result.catch(() => undefined)

  let cancelPromise: Promise<void> | null = null
  const runningChild: RunningChild = {
    ready,
    result,
    closed,
    start: () => {
      if (!child.stdin.destroyed) child.stdin.end('START\n')
    },
    cancel: () => {
      if (cancelPromise !== null) return cancelPromise
      cancelPromise = (async () => {
        if (!child.stdin.destroyed) child.stdin.end()
        if (closedSeen) return
        child.kill('SIGTERM')
        if (await closesWithin(closed, CHILD_TERMINATION_GRACE_MS)) return
        child.kill('SIGKILL')
        if (!await closesWithin(closed, CHILD_FORCE_CLOSE_TIMEOUT_MS)) {
          throw new Error(`child did not close after SIGKILL: ${child.pid ?? 'unknown pid'}`)
        }
      })()
      return cancelPromise
    }
  }
  spawnedChildren.set(child, runningChild)
  return runningChild
}

describe('protected storage', () => {
  it('fails closed when OS encryption is unavailable and writes no plaintext', async () => {
    const directory = await root()
    const marker = 'canary-material-7Qf3'
    const store = trackStore(new ProtectedStore(directory, {
      isEncryptionAvailable: () => false,
      encryptString: vi.fn(),
      decryptString: vi.fn()
    }))

    await expect(store.write('identity', marker)).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_UNAVAILABLE' })
    expect(await import('node:fs/promises').then(({ readdir }) => readdir(directory))).toEqual([])
  })

  it('atomically writes encrypted bytes with restrictive permissions and reads them', async () => {
    const directory = await root()
    const marker = 'canary-material-7Qf3'
    const store = createStore(directory)

    await store.write('identity', marker)
    const path = join(directory, 'protected', 'identity.bin')
    const encoded = await readFile(path)

    expect(encoded.toString('utf8')).not.toContain(marker)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect((await lstat(path)).isSymbolicLink()).toBe(false)
    expect(await store.read('identity')).toBe(marker)
    expect(await protectedEntries(directory)).toEqual(['identity.bin'])
  })

  it('admits exactly one winner across concurrent store instances and leaves no temporary files', async () => {
    const directory = await root()
    const firstValue = 'alpha-'.repeat(16_384)
    const secondValue = 'omega-'.repeat(16_384)
    const first = createStore(directory)
    const second = createStore(directory)

    const [firstResult, secondResult] = await Promise.all([
      first.createIfAbsent('identity', firstValue),
      second.createIfAbsent('identity', secondValue)
    ])

    expect([firstResult, secondResult].toSorted()).toEqual(['exists', 'inserted'])
    const winner = await first.read('identity')
    expect(winner === firstValue || winner === secondValue).toBe(true)
    expect(await second.read('identity')).toBe(winner)
    expect(await protectedEntries(directory)).toEqual(['identity.bin'])
    expect((await stat(join(directory, 'protected', 'identity.bin'))).size).toBe(transform(Buffer.from(winner!, 'utf8')).byteLength)
  })

  it('admits exactly one winner across child processes and both read the same complete value', async () => {
    const directory = await root()
    const firstValue = 'child-alpha-'.repeat(4_096)
    const secondValue = 'child-omega-'.repeat(4_096)

    const [firstChild, secondChild] = await Promise.all([
      startChildCreateIfAbsent(directory, 'identity', firstValue),
      startChildCreateIfAbsent(directory, 'identity', secondValue)
    ])

    try {
      await waitForChildrenReady([firstChild, secondChild])
      firstChild.start()
      secondChild.start()
      const [firstResult, secondResult] = await Promise.all([firstChild.result, secondChild.result])

      expect([firstResult.result, secondResult.result].toSorted()).toEqual(['exists', 'inserted'])
      expect(firstResult.readBack).toBe(secondResult.readBack)
      expect([firstValue, secondValue]).toContain(firstResult.readBack)
      expect(await createStore(directory).read('identity')).toBe(firstResult.readBack)
      expect(await protectedEntries(directory)).toEqual(expect.arrayContaining(['identity.bin']))
      expect((await protectedEntries(directory)).filter((entry) => entry.endsWith('.lock'))).toEqual([])
    } finally {
      await cancelChildren([firstChild, secondChild])
    }
  })

  it('compare-and-swaps exactly one replacement across store instances and child processes', async () => {
    const directory = await root()
    const first = createStore(directory)
    const second = createStore(directory)
    await first.write('identity', 'base-value')

    await expect(first.replaceIfCurrent('missing', 'base-value', 'never')).resolves.toBe('missing')
    await expect(first.replaceIfCurrent('identity', 'stale-value', 'never')).resolves.toBe('changed')
    expect(await first.read('identity')).toBe('base-value')

    const [localFirst, localSecond] = await Promise.all([
      first.replaceIfCurrent('identity', 'base-value', 'local-alpha'),
      second.replaceIfCurrent('identity', 'base-value', 'local-omega')
    ])
    expect([localFirst, localSecond].toSorted()).toEqual(['changed', 'replaced'])
    const localWinner = await first.read('identity')
    expect(['local-alpha', 'local-omega']).toContain(localWinner)

    await first.write('identity', 'child-base')
    const [firstChild, secondChild] = await Promise.all([
      startChildReplaceIfCurrent(directory, 'identity', 'child-base', 'child-alpha'),
      startChildReplaceIfCurrent(directory, 'identity', 'child-base', 'child-omega')
    ])

    try {
      await waitForChildrenReady([firstChild, secondChild])
      firstChild.start()
      secondChild.start()
      const [firstResult, secondResult] = await Promise.all([firstChild.result, secondChild.result])

      expect([firstResult.result, secondResult.result].toSorted()).toEqual(['changed', 'replaced'])
      expect(firstResult.readBack).toBe(secondResult.readBack)
      expect(['child-alpha', 'child-omega']).toContain(firstResult.readBack)
      expect(await createStore(directory).read('identity')).toBe(firstResult.readBack)
      expect(await protectedEntries(directory)).toEqual(expect.arrayContaining(['identity.bin']))
      expect((await protectedEntries(directory)).filter((entry) => entry.endsWith('.lock'))).toEqual([])
    } finally {
      await cancelChildren([firstChild, secondChild])
    }
  })

  it('recovers without waiting on a crash-left legacy lock file', async () => {
    const directory = await root()
    const store = createStore(directory)
    await store.write('identity', 'base-value')
    await writeFile(join(directory, 'protected', 'identity.lock'), '999999\n', { mode: 0o600 })

    await expect(store.replaceIfCurrent('identity', 'base-value', 'recovered-value')).resolves.toBe('replaced')
    expect(await store.read('identity')).toBe('recovered-value')
    expect(await protectedEntries(directory)).not.toContain('identity.lock')
  })

  it('does not leave a sibling waiting when another child fails before READY', async () => {
    const directory = await root()
    const startedAt = Date.now()
    const [failingChild, waitingChild] = await Promise.all([
      startChildCreateIfAbsent(directory, 'identity', 'failing', true),
      startChildCreateIfAbsent(directory, 'identity', 'waiting')
    ])

    try {
      await expect(waitForChildrenReady([failingChild, waitingChild])).rejects.toThrow(/before READY/)
      const siblingClosed = await Promise.race([
        waitingChild.closed.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 100))
      ])
      expect(siblingClosed).toBe(true)
      expect(Date.now() - startedAt).toBeLessThan(2_000)
    } finally {
      await cancelChildren([failingChild, waitingChild])
    }
  })

  it('treats an existing symlink final leaf as exists without overwriting it or leaking temporary files', async () => {
    const directory = await root()
    await mkdir(join(directory, 'protected'), { recursive: true, mode: 0o700 })
    await writeFile(join(directory, 'target.bin'), 'target', 'utf8')
    await symlink(join(directory, 'target.bin'), join(directory, 'protected', 'identity.bin'))

    const store = createStore(directory)

    await expect(store.createIfAbsent('identity', 'value')).resolves.toBe('exists')
    expect((await lstat(join(directory, 'protected', 'identity.bin'))).isSymbolicLink()).toBe(true)
    expect(await protectedEntries(directory)).toEqual(['identity.bin'])
  })

  it('rejects symlinked roots and unsafe record identifiers', async () => {
    const directory = await root()
    const target = join(directory, 'target')
    const linked = join(directory, 'linked')
    await mkdir(target)
    await symlink(target, linked)
    const store = trackStore(new ProtectedStore(linked, safeStorage()))

    await expect(store.createIfAbsent('../escape', 'value')).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_PATH_INVALID' })
    await expect(store.createIfAbsent('identity', 'value')).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_PATH_INVALID' })
    await writeFile(join(target, 'untouched'), 'ok')
    expect(await readFile(join(target, 'untouched'), 'utf8')).toBe('ok')
  })

  it('fails closed on encryption failure and leaves no files behind', async () => {
    const directory = await root()
    const store = trackStore(new ProtectedStore(directory, {
      isEncryptionAvailable: () => true,
      encryptString: () => {
        throw new Error('boom')
      },
      decryptString: (value) => value.toString('utf8')
    }))

    await expect(store.createIfAbsent('identity', 'value')).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_FAILED' })
    expect(await import('node:fs/promises').then(({ readdir }) => readdir(directory))).toEqual([])
  })

  it.each(['write', 'createIfAbsent'] as const)(
    'zeroizes encrypted bytes when %s fails before temporary-file setup',
    async (operation) => {
      const directory = await root()
      const target = join(directory, 'target')
      const linked = join(directory, 'linked')
      await mkdir(target)
      await symlink(target, linked)
      const encrypted = Buffer.from('encrypted-canary')
      const store = trackStore(new ProtectedStore(linked, {
        isEncryptionAvailable: () => true,
        encryptString: () => encrypted,
        decryptString: (value) => value.toString('utf8')
      }))

      const pending = operation === 'write'
        ? store.write('identity', 'value')
        : store.createIfAbsent('identity', 'value')

      await expect(pending).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_PATH_INVALID' })
      expect(encrypted).toEqual(Buffer.alloc(encrypted.byteLength))
    }
  )

  it('closes idempotently and rejects every operation after close', async () => {
    const directory = await root()
    const store = createStore(directory)
    await store.write('identity', 'value')

    const firstClose = store.close()
    const secondClose = store.close()

    expect(secondClose).toBe(firstClose)
    await firstClose
    await expect(store.read('identity')).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_UNAVAILABLE' })
    await expect(store.write('identity', 'other')).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_UNAVAILABLE' })
    await expect(store.createIfAbsent('other', 'value')).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_UNAVAILABLE' })
  })

  it('waits for an in-flight operation before closing the directory handle', async () => {
    const directory = await root()
    let announceRename!: () => void
    let resumeRename!: () => void
    const renameStarted = new Promise<void>((resolve) => {
      announceRename = resolve
    })
    const renameAllowed = new Promise<void>((resolve) => {
      resumeRename = resolve
    })
    const renameMock = vi.fn()

    vi.resetModules()
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const original = await importOriginal<typeof import('node:fs/promises')>()
      renameMock.mockImplementation(async (...args: Parameters<typeof original.rename>) => {
        announceRename()
        await renameAllowed
        return original.rename(...args)
      })
      return { ...original, rename: renameMock }
    })

    const { ProtectedStore: MockedProtectedStore } = await import('../src/main/protected-storage.js')
    const store = trackStore(new MockedProtectedStore(directory, safeStorage()))
    const write = store.write('identity', 'value')
    await renameStarted

    try {
      const close = store.close()
      let closed = false
      void close.then(() => {
        closed = true
      })
      await new Promise((resolve) => setImmediate(resolve))
      expect(closed).toBe(false)
      resumeRename()
      await Promise.all([write, close])
      expect(renameMock).toHaveBeenCalledOnce()
    } finally {
      resumeRename()
    }
  })

  it('closes the protected-directory handle when stat rejects during initialization', async () => {
    const directory = await root()
    const protectedPath = join(directory, 'protected')
    const closeMock = vi.fn()
    const openedDirectory: {
      handle: Awaited<ReturnType<typeof import('node:fs/promises').open>> | null
    } = { handle: null }

    vi.resetModules()
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const original = await importOriginal<typeof import('node:fs/promises')>()
      return {
        ...original,
        open: async (...args: Parameters<typeof original.open>) => {
          const handle = await original.open(...args)
          if (args[0] === protectedPath) {
            openedDirectory.handle = handle
            const close = handle.close.bind(handle)
            vi.spyOn(handle, 'stat').mockRejectedValueOnce(new Error('injected stat failure'))
            vi.spyOn(handle, 'close').mockImplementation(async () => {
              closeMock()
              await close()
            })
          }
          return handle
        }
      }
    })

    const { ProtectedStore: MockedProtectedStore } = await import('../src/main/protected-storage.js')
    const store = trackStore(new MockedProtectedStore(directory, safeStorage()))

    try {
      await expect(store.write('identity', 'value')).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_FAILED' })
      expect(closeMock).toHaveBeenCalledOnce()
    } finally {
      if (closeMock.mock.calls.length === 0) await openedDirectory.handle?.close().catch(() => undefined)
    }
  })

  it('fails closed and cleans temporary files when hard-link publication fails', async () => {
    const directory = await root()
    const linkMock = vi.fn(async () => {
      const error = new Error('link failed') as NodeJS.ErrnoException
      error.code = 'EIO'
      throw error
    })

    vi.resetModules()
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const original = await importOriginal<typeof import('node:fs/promises')>()
      return {
        ...original,
        link: linkMock
      }
    })

    const { ProtectedStore: MockedProtectedStore } = await import('../src/main/protected-storage.js')
    const store = trackStore(new MockedProtectedStore(directory, safeStorage()))

    await expect(store.createIfAbsent('identity', 'value')).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_FAILED' })
    expect(linkMock).toHaveBeenCalledOnce()
    expect(await protectedEntries(directory)).toEqual([])
  })

  it('keeps existing write protections for symlinked roots', async () => {
    const directory = await root()
    const target = join(directory, 'target')
    const linked = join(directory, 'linked')
    await mkdir(target)
    await symlink(target, linked)
    const store = trackStore(new ProtectedStore(linked, safeStorage()))

    await expect(store.write('identity', 'value')).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_PATH_INVALID' })
  })
})

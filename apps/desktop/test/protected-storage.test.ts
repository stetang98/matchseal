import { lstat, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProtectedStore } from '../src/main/protected-storage.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(async (root) => {
    await import('node:fs/promises').then(({ rm }) => rm(root, { recursive: true, force: true }))
  }))
})

async function root(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'matchseal-desktop-'))
  roots.push(directory)
  return directory
}

describe('protected storage', () => {
  it('fails closed when OS encryption is unavailable and writes no plaintext', async () => {
    const directory = await root()
    const marker = 'canary-material-7Qf3'
    const store = new ProtectedStore(directory, {
      isEncryptionAvailable: () => false,
      encryptString: vi.fn(),
      decryptString: vi.fn()
    })

    await expect(store.write('identity', marker)).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_UNAVAILABLE' })
    expect(await import('node:fs/promises').then(({ readdir }) => readdir(directory))).toEqual([])
  })

  it('atomically writes encrypted bytes with restrictive permissions and reads them', async () => {
    const directory = await root()
    const marker = 'canary-material-7Qf3'
    const transform = (value: Buffer): Buffer => Buffer.from(Array.from(value, (byte) => byte ^ 0xa5))
    const safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => transform(Buffer.from(value, 'utf8')),
      decryptString: (value: Buffer) => transform(value).toString('utf8')
    }
    const store = new ProtectedStore(directory, safeStorage)

    await store.write('identity', marker)
    const path = join(directory, 'protected', 'identity.bin')
    const encoded = await readFile(path)

    expect(encoded.toString('utf8')).not.toContain(marker)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect((await lstat(path)).isSymbolicLink()).toBe(false)
    expect(await store.read('identity')).toBe(marker)
    expect((await import('node:fs/promises').then(({ readdir }) => readdir(join(directory, 'protected')))))
      .toEqual(['identity.bin'])
  })

  it('rejects symlinked roots and unsafe record identifiers', async () => {
    const directory = await root()
    const target = join(directory, 'target')
    const linked = join(directory, 'linked')
    await mkdir(target)
    await symlink(target, linked)
    const store = new ProtectedStore(linked, {
      isEncryptionAvailable: () => true,
      encryptString: (value) => Buffer.from(value),
      decryptString: (value) => value.toString()
    })

    await expect(store.write('../escape', 'value')).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_PATH_INVALID' })
    await expect(store.write('identity', 'value')).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_PATH_INVALID' })
    await writeFile(join(target, 'untouched'), 'ok')
    expect(await readFile(join(target, 'untouched'), 'utf8')).toBe('ok')
  })
})

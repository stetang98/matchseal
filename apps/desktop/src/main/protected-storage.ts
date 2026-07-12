import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'

import { DesktopError } from '../shared/contracts.js'

export interface SafeStorageFacade {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

const RecordIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

async function assertNotSymlink(path: string, allowMissing: boolean): Promise<void> {
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink()) throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
  } catch (error) {
    if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return
    if (error instanceof DesktopError) throw error
    throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
  }
}

export class ProtectedStore {
  readonly #userData: string
  readonly #safeStorage: SafeStorageFacade

  constructor(userData: string, safeStorage: SafeStorageFacade) {
    this.#userData = resolve(userData)
    this.#safeStorage = safeStorage
  }

  async #path(recordId: string): Promise<string> {
    if (!RecordIdPattern.test(recordId) || basename(this.#userData) === '') {
      throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
    }
    await assertNotSymlink(this.#userData, false)
    const directory = join(this.#userData, 'protected')
    await assertNotSymlink(directory, true)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await chmod(directory, 0o700)
    await assertNotSymlink(directory, false)
    const path = join(directory, `${recordId}.bin`)
    if (dirname(path) !== directory) throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
    await assertNotSymlink(path, true)
    return path
  }

  #assertAvailable(): void {
    if (!this.#safeStorage.isEncryptionAvailable()) {
      throw new DesktopError('PROTECTED_STORAGE_UNAVAILABLE')
    }
  }

  async write(recordId: string, protectedValue: string): Promise<void> {
    this.#assertAvailable()
    const path = await this.#path(recordId)
    let encrypted: Buffer
    try { encrypted = this.#safeStorage.encryptString(protectedValue) } catch {
      throw new DesktopError('PROTECTED_STORAGE_FAILED')
    }
    const temporaryPath = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    try {
      const handle = await open(temporaryPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
      try {
        await handle.writeFile(encrypted)
        await handle.sync()
      } finally {
        await handle.close()
      }
      await chmod(temporaryPath, 0o600)
      await assertNotSymlink(path, true)
      await rename(temporaryPath, path)
      await chmod(path, 0o600)
      const directoryHandle = await open(dirname(path), constants.O_RDONLY)
      try { await directoryHandle.sync() } finally { await directoryHandle.close() }
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined)
      if (error instanceof DesktopError) throw error
      throw new DesktopError('PROTECTED_STORAGE_FAILED')
    } finally {
      encrypted.fill(0)
    }
  }

  async read(recordId: string): Promise<string | null> {
    this.#assertAvailable()
    const path = await this.#path(recordId)
    let encrypted: Buffer
    try { encrypted = await readFile(path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw new DesktopError('PROTECTED_STORAGE_FAILED')
    }
    try { return this.#safeStorage.decryptString(encrypted) } catch {
      throw new DesktopError('PROTECTED_STORAGE_FAILED')
    } finally {
      encrypted.fill(0)
    }
  }
}

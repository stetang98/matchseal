import { constants } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'

import { DesktopError } from '../shared/contracts.js'

export interface SafeStorageFacade {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

const RecordIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const PROTECTED_DIRECTORY_MODE = 0o700
const PROTECTED_FILE_MODE = 0o600
const MAX_RECORD_BYTES = 256 * 1024

function ownerUid(): number {
  if (typeof process.getuid !== 'function') throw new DesktopError('PROTECTED_STORAGE_UNAVAILABLE')
  return process.getuid()
}

export class ProtectedStore {
  readonly #userData: string
  readonly #safeStorage: SafeStorageFacade
  #directoryPromise: Promise<import('node:fs/promises').FileHandle> | null = null
  #protectedPath: string | null = null
  #directoryIdentity: { readonly dev: number; readonly ino: number } | null = null

  constructor(userData: string, safeStorage: SafeStorageFacade) {
    this.#userData = resolve(userData)
    this.#safeStorage = safeStorage
  }

  #assertAvailable(): void {
    if (!this.#safeStorage.isEncryptionAvailable() || process.platform !== 'darwin') {
      throw new DesktopError('PROTECTED_STORAGE_UNAVAILABLE')
    }
    if (basename(this.#userData) === '') throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
  }

  async #directory() {
    this.#assertAvailable()
    if (this.#directoryPromise !== null) return this.#directoryPromise
    this.#directoryPromise = (async () => {
      let root
      try {
        root = await open(this.#userData, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      } catch {
        throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
      }
      try {
        const rootStat = await root.stat()
        if (!rootStat.isDirectory() || rootStat.uid !== ownerUid()) {
          throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
        }
        const protectedPath = join(this.#userData, 'protected')
        await mkdir(protectedPath, { mode: PROTECTED_DIRECTORY_MODE, recursive: true })
        let directory
        try {
          directory = await open(protectedPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        } catch {
          throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
        }
        const directoryStat = await directory.stat()
        if (!directoryStat.isDirectory() ||
          directoryStat.uid !== ownerUid() ||
          (directoryStat.mode & 0o777) !== PROTECTED_DIRECTORY_MODE) {
          await directory.close().catch(() => undefined)
          throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
        }
        this.#protectedPath = protectedPath
        this.#directoryIdentity = { dev: directoryStat.dev, ino: directoryStat.ino }
        return directory
      } finally {
        await root.close().catch(() => undefined)
      }
    })()
    return this.#directoryPromise
  }

  async #assertStablePath(): Promise<void> {
    const protectedPath = this.#protectedPath
    const identity = this.#directoryIdentity
    if (protectedPath === null || identity === null) throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
    try {
      const current = await open(protectedPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      try {
        const stat = await current.stat()
        if (!stat.isDirectory() || stat.dev !== identity.dev || stat.ino !== identity.ino ||
          stat.uid !== ownerUid() || (stat.mode & 0o777) !== PROTECTED_DIRECTORY_MODE) {
          throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
        }
      } finally {
        await current.close().catch(() => undefined)
      }
    } catch (error) {
      if (error instanceof DesktopError) throw error
      throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
    }
  }

  async #openLeaf(recordId: string, flags: number, mode?: number) {
    if (!RecordIdPattern.test(recordId)) throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
    await this.#directory()
    await this.#assertStablePath()
    return open(join(this.#protectedPath!, `${recordId}.bin`), flags | constants.O_NOFOLLOW, mode)
  }

  async #readLeaf(recordId: string): Promise<Buffer | null> {
    let handle
    try {
      handle = await this.#openLeaf(recordId, constants.O_RDONLY)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.uid !== ownerUid() || (info.mode & 0o777) !== PROTECTED_FILE_MODE || info.size > MAX_RECORD_BYTES) {
        throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
      }
      return await handle.readFile()
    } catch (error) {
      if (error instanceof DesktopError) throw error
      throw new DesktopError('PROTECTED_STORAGE_FAILED')
    } finally {
      await handle.close().catch(() => undefined)
    }
  }

  async write(recordId: string, protectedValue: string): Promise<void> {
    this.#assertAvailable()
    if (!RecordIdPattern.test(recordId)) throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
    let encrypted: Buffer
    try {
      encrypted = this.#safeStorage.encryptString(protectedValue)
    } catch {
      throw new DesktopError('PROTECTED_STORAGE_FAILED')
    }
    if (encrypted.byteLength > MAX_RECORD_BYTES) {
      encrypted.fill(0)
      throw new DesktopError('PROTECTED_STORAGE_FAILED')
    }
    const directory = await this.#directory()
    const temporaryLeaf = `${recordId}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    await this.#assertStablePath()
    const temporaryPath = join(this.#protectedPath!, temporaryLeaf)
    const finalPath = join(this.#protectedPath!, `${recordId}.bin`)
    try {
      const handle = await open(
        temporaryPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        PROTECTED_FILE_MODE
      )
      try {
        await handle.writeFile(encrypted)
        await handle.sync()
        const info = await handle.stat()
        if (!info.isFile() || info.uid !== ownerUid() || (info.mode & 0o777) !== PROTECTED_FILE_MODE) {
          throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
        }
      } finally {
        await handle.close()
      }
      await rename(temporaryPath, finalPath)
      await directory.sync()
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
    if (!RecordIdPattern.test(recordId)) throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
    const encrypted = await this.#readLeaf(recordId)
    if (encrypted === null) return null
    try {
      return this.#safeStorage.decryptString(encrypted)
    } catch {
      throw new DesktopError('PROTECTED_STORAGE_FAILED')
    } finally {
      encrypted.fill(0)
    }
  }
}

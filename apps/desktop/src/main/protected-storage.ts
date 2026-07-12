import { constants } from 'node:fs'
import { link, mkdir, open, rename, rm } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'

import { DesktopError } from '../shared/contracts.js'

export interface SafeStorageFacade {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

const RecordIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const LegacyRolePattern = /^(?:organizer|referee|homeCaptain|awayCaptain)$/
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
  #closed = false
  #activeOperations = 0
  #resolveOperationsDrained: (() => void) | null = null
  #closePromise: Promise<void> | null = null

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

  #beginOperation(): () => void {
    if (this.#closed) throw new DesktopError('PROTECTED_STORAGE_UNAVAILABLE')
    this.#activeOperations += 1
    let finished = false
    return () => {
      if (finished) return
      finished = true
      this.#activeOperations -= 1
      if (this.#activeOperations === 0) {
        const resolveOperationsDrained = this.#resolveOperationsDrained
        this.#resolveOperationsDrained = null
        resolveOperationsDrained?.()
      }
    }
  }

  #operationsDrained(): Promise<void> {
    if (this.#activeOperations === 0) return Promise.resolve()
    return new Promise((resolve) => {
      this.#resolveOperationsDrained = resolve
    })
  }

  close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise
    this.#closed = true
    this.#closePromise = (async () => {
      await this.#operationsDrained()
      const directoryPromise = this.#directoryPromise
      if (directoryPromise === null) return
      const directory = await directoryPromise.catch(() => null)
      if (directory === null) return
      try {
        await directory.close()
      } catch {
        throw new DesktopError('PROTECTED_STORAGE_FAILED')
      }
    })()
    return this.#closePromise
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
        try {
          const directoryStat = await directory.stat()
          if (!directoryStat.isDirectory() ||
            directoryStat.uid !== ownerUid() ||
            (directoryStat.mode & 0o777) !== PROTECTED_DIRECTORY_MODE) {
            throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
          }
          this.#protectedPath = protectedPath
          this.#directoryIdentity = { dev: directoryStat.dev, ino: directoryStat.ino }
          return directory
        } catch (error) {
          await directory.close().catch(() => undefined)
          throw error
        }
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

  async #readLeaf(recordId: string): Promise<Buffer | null> {
    if (!RecordIdPattern.test(recordId)) throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
    return this.#readTrustedFilename(`${recordId}.bin`)
  }

  async #readTrustedFilename(filename: string): Promise<Buffer | null> {
    let handle
    try {
      if (!/^[A-Za-z0-9._-]+\.bin$/.test(filename)) throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
      await this.#directory()
      await this.#assertStablePath()
      handle = await open(join(this.#protectedPath!, filename), constants.O_RDONLY | constants.O_NOFOLLOW)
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

  async readLegacyRoleProfile(role: string): Promise<string | null> {
    const finishOperation = this.#beginOperation()
    try {
      this.#assertAvailable()
      if (!LegacyRolePattern.test(role)) throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
      const legacyRecordId = `profile-${createHash('sha256').update(role).digest('hex')}`
      const encrypted = await this.#readTrustedFilename(`${legacyRecordId}.bin`)
      if (encrypted === null) return null
      try {
        return this.#safeStorage.decryptString(encrypted)
      } catch {
        throw new DesktopError('PROTECTED_STORAGE_FAILED')
      } finally {
        encrypted.fill(0)
      }
    } finally {
      finishOperation()
    }
  }

  async #writeLeaf(recordId: string, protectedValue: string): Promise<void> {
    if (!RecordIdPattern.test(recordId)) throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
    let encrypted: Buffer
    try {
      encrypted = this.#safeStorage.encryptString(protectedValue)
    } catch {
      throw new DesktopError('PROTECTED_STORAGE_FAILED')
    }
    let temporaryPath: string | null = null
    let temporaryCreated = false
    try {
      if (encrypted.byteLength > MAX_RECORD_BYTES) throw new DesktopError('PROTECTED_STORAGE_FAILED')
      const directory = await this.#directory()
      const temporaryLeaf = `${recordId}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
      await this.#assertStablePath()
      temporaryPath = join(this.#protectedPath!, temporaryLeaf)
      const finalPath = join(this.#protectedPath!, `${recordId}.bin`)
      const handle = await open(
        temporaryPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        PROTECTED_FILE_MODE
      )
      temporaryCreated = true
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
      if (temporaryCreated && temporaryPath !== null) {
        // A crash or failed rm can leave encrypted temp files. PID/age scans can race a live writer.
        await rm(temporaryPath, { force: true }).catch(() => undefined)
      }
      if (error instanceof DesktopError) throw error
      throw new DesktopError('PROTECTED_STORAGE_FAILED')
    } finally {
      encrypted.fill(0)
    }
  }

  async replaceIfCurrent(recordId: string, expectedValue: string, protectedValue: string): Promise<'replaced' | 'changed' | 'missing'> {
    const finishOperation = this.#beginOperation()
    try {
      this.#assertAvailable()
      if (!RecordIdPattern.test(recordId)) throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
      const directory = await this.#directory()
      await this.#assertStablePath()

      // Versions before the append-only CAS protocol could strand this file on crash.
      // Electron's single-instance lock makes one-time reclamation safe during upgrade.
      try {
        await rm(join(this.#protectedPath!, `${recordId}.lock`), { force: true })
        await directory.sync()
      } catch {
        throw new DesktopError('PROTECTED_STORAGE_FAILED')
      }

      const readCurrent = async (): Promise<string | null> => {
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

      const current = await readCurrent()
      if (current === null) return 'missing'
      if (current !== expectedValue) return 'changed'

      const expectedHash = createHash('sha256').update(expectedValue).digest('hex')
      const claimId = `cas-${createHash('sha256').update(`${recordId}\0${expectedHash}`).digest('base64url')}`
      const proposedClaim = JSON.stringify({
        version: 1,
        recordId,
        expectedHash,
        replacement: protectedValue
      })
      const admission = await this.createIfAbsent(claimId, proposedClaim)
      const encodedClaim = admission === 'inserted' ? proposedClaim : await this.read(claimId)
      if (encodedClaim === null) throw new DesktopError('PROTECTED_STORAGE_FAILED')

      let claim: unknown
      try {
        claim = JSON.parse(encodedClaim)
      } catch {
        throw new DesktopError('PROTECTED_STORAGE_FAILED')
      }
      if (typeof claim !== 'object' || claim === null ||
        Object.keys(claim).toSorted().join(',') !== 'expectedHash,recordId,replacement,version' ||
        (claim as { readonly version?: unknown }).version !== 1 ||
        (claim as { readonly recordId?: unknown }).recordId !== recordId ||
        (claim as { readonly expectedHash?: unknown }).expectedHash !== expectedHash ||
        typeof (claim as { readonly replacement?: unknown }).replacement !== 'string') {
        throw new DesktopError('PROTECTED_STORAGE_FAILED')
      }
      const replacement = (claim as { readonly replacement: string }).replacement
      const latest = await readCurrent()
      if (latest === expectedValue) await this.#writeLeaf(recordId, replacement)
      else if (latest !== replacement) return 'changed'
      return replacement === protectedValue ? 'replaced' : 'changed'
    } finally {
      finishOperation()
    }
  }

  async write(recordId: string, protectedValue: string): Promise<void> {
    const finishOperation = this.#beginOperation()
    try {
      this.#assertAvailable()
      await this.#writeLeaf(recordId, protectedValue)
    } finally {
      finishOperation()
    }
  }

  async createIfAbsent(recordId: string, protectedValue: string): Promise<'inserted' | 'exists'> {
    const finishOperation = this.#beginOperation()
    try {
      this.#assertAvailable()
      if (!RecordIdPattern.test(recordId)) throw new DesktopError('PROTECTED_STORAGE_PATH_INVALID')
      let encrypted: Buffer
      try {
        encrypted = this.#safeStorage.encryptString(protectedValue)
      } catch {
        throw new DesktopError('PROTECTED_STORAGE_FAILED')
      }
      let directory: import('node:fs/promises').FileHandle | null = null
      let temporaryPath: string | null = null
      let temporaryCreated = false
      try {
        if (encrypted.byteLength > MAX_RECORD_BYTES) throw new DesktopError('PROTECTED_STORAGE_FAILED')
        directory = await this.#directory()
        const temporaryLeaf = `${recordId}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
        await this.#assertStablePath()
        temporaryPath = join(this.#protectedPath!, temporaryLeaf)
        const finalPath = join(this.#protectedPath!, `${recordId}.bin`)
        const handle = await open(
          temporaryPath,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
          PROTECTED_FILE_MODE
        )
        temporaryCreated = true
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
        try {
          await link(temporaryPath, finalPath)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'exists'
          throw error
        }
        await directory.sync()
        return 'inserted'
      } catch (error) {
        if (error instanceof DesktopError) throw error
        throw new DesktopError('PROTECTED_STORAGE_FAILED')
      } finally {
        try {
          if (temporaryCreated && temporaryPath !== null) {
            // A crash or failed rm can leave encrypted temp files. PID/age scans can race a live writer.
            await rm(temporaryPath, { force: true }).catch(() => undefined)
            await directory?.sync().catch(() => undefined)
          }
        } finally {
          encrypted.fill(0)
        }
      }
    } finally {
      finishOperation()
    }
  }

  async read(recordId: string): Promise<string | null> {
    const finishOperation = this.#beginOperation()
    try {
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
    } finally {
      finishOperation()
    }
  }
}

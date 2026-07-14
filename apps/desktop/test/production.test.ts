import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

import {
  createProductionDependencies,
  createProfileRepository,
  createProtectedActionJournal,
  profileRpcUrl,
  safeFileUrlPath
} from '../src/main/production.js'

describe('production dependency adapters', () => {
  it('decodes file URLs safely for Unicode and reserved path characters', () => {
    const path = '/tmp/MatchSeal #% 证明/proof file.json'

    expect(safeFileUrlPath(pathToFileURL(path))).toBe(path)
  })

  it('allows profile bootstrapping with only a safe Sepolia RPC endpoint', () => {
    expect(profileRpcUrl({
      MATCHSEAL_SEPOLIA_RPC_URL: 'https://ethereum-sepolia-rpc.publicnode.com'
    })).toBe('https://ethereum-sepolia-rpc.publicnode.com/')

    expect(() => profileRpcUrl({
      MATCHSEAL_SEPOLIA_RPC_URL: 'http://127.0.0.1:8545'
    })).toThrowError(expect.objectContaining({ code: 'WALLET_UNAVAILABLE' }))
  })

  it('creates and persists a production profile with only the Sepolia RPC configured', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'matchseal-production-profile-'))
    const recoveryWords = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
    const walletAddress = '0x1111111111111111111111111111111111111111'
    const walletManagerEvm = { name: 'test-wallet-manager' }
    const registerWallet = vi.fn()
    const getAccount = vi.fn(async () => ({ getAddress: vi.fn(async () => walletAddress) }))
    const dispose = vi.fn()
    const createWdkRuntime = vi.fn(() => ({ registerWallet, getAccount, dispose }))
    const createRecoveryWords = vi.fn(() => recoveryWords)
    const createSigningIdentity = vi.fn(() => ({
      publicKey: '0x' + '1'.repeat(88),
      signingMaterial: 'production-signing-material'
    }))
    const options = {
      userData,
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (value: string) => Buffer.from(value, 'utf8'),
        decryptString: (value: Buffer) => value.toString('utf8')
      },
      dialog: { showSaveDialog: vi.fn() },
      environment: {
        MATCHSEAL_SEPOLIA_RPC_URL: 'https://ethereum-sepolia-rpc.publicnode.com'
      },
      profileBootstrap: {
        createSigningIdentity,
        createRecoveryWords,
        createWdkRuntime,
        walletManagerEvm
      }
    }

    try {
      const dependencies = createProductionDependencies(options)

      await expect(dependencies.createProfile('referee')).resolves.toEqual({
        role: 'referee',
        signingPublicKey: '0x' + '1'.repeat(88),
        walletAddress
      })
      await expect(dependencies.getProfile('referee')).resolves.toEqual({
        role: 'referee',
        signingPublicKey: '0x' + '1'.repeat(88),
        walletAddress
      })

      expect(createRecoveryWords).toHaveBeenCalledWith(12)
      expect(createWdkRuntime).toHaveBeenCalledWith(recoveryWords)
      expect(registerWallet).toHaveBeenCalledWith('sepolia', walletManagerEvm, {
        provider: 'https://ethereum-sepolia-rpc.publicnode.com/',
        chainId: 11_155_111,
        transferMaxFee: 5_000_000_000_000_000n
      })
      expect(getAccount).toHaveBeenCalledWith('sepolia')
      expect(dispose).toHaveBeenCalledOnce()
      expect(createSigningIdentity).toHaveBeenCalledOnce()

      const stored = JSON.parse(await readFile(join(userData, 'protected', 'role-profile-v2.bin'), 'utf8')) as Record<string, unknown>
      expect(stored).toMatchObject({
        version: 2,
        role: 'referee',
        recoveryWords,
        walletAddress
      })
    } finally {
      await rm(userData, { recursive: true, force: true })
    }
  })

  it('persists one immutable local role profile with a main-derived wallet address', async () => {
    let protectedRecord: string | null = null
    const protectedStore = {
      read: vi.fn(async () => protectedRecord),
      write: vi.fn(async (_recordId: string, value: string) => { protectedRecord = value }),
      createIfAbsent: vi.fn(async (_recordId: string, value: string) => {
        if (protectedRecord !== null) return 'exists' as const
        protectedRecord = value
        return 'inserted' as const
      })
    }
    const createIdentity = vi.fn(() => ({
      publicKey: '0x' + '1'.repeat(88),
      signingMaterial: 'material-1'
    }))
    const createWalletIdentity = vi.fn(async () => ({
      recoveryWords: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
      walletAddress: '0x1111111111111111111111111111111111111111'
    }))
    const repository = createProfileRepository(protectedStore, createIdentity, createWalletIdentity)

    const first = await repository.createProfile('referee')
    const second = await repository.getProfile('referee')
    const identity = await repository.loadSigningIdentity('referee')

    expect(first).toEqual(second)
    expect(first).toEqual({
      role: 'referee',
      signingPublicKey: '0x' + '1'.repeat(88),
      walletAddress: '0x1111111111111111111111111111111111111111'
    })
    expect(identity).toEqual({ publicKey: '0x' + '1'.repeat(88), signingMaterial: 'material-1' })
    expect(createIdentity).toHaveBeenCalledOnce()
    expect(createWalletIdentity).toHaveBeenCalledOnce()
    expect(protectedStore.createIfAbsent).toHaveBeenCalledOnce()
    expect(protectedStore.createIfAbsent.mock.calls[0]?.[0]).toBe('role-profile-v2')
    expect(protectedStore.write).not.toHaveBeenCalled()
  })

  it('fails closed instead of creating a second role profile in the same userData store', async () => {
    const protectedStore = {
      read: vi.fn(async () => JSON.stringify({
        version: 2,
        role: 'referee',
        publicKey: '0x' + '1'.repeat(88),
        signingMaterial: 'material-1',
        recoveryWords: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
        walletAddress: '0x1111111111111111111111111111111111111111'
      })),
      write: vi.fn(),
      createIfAbsent: vi.fn()
    }
    const repository = createProfileRepository(
      protectedStore,
      vi.fn(() => ({ publicKey: '0x' + '2'.repeat(88), signingMaterial: 'material-2' })),
      vi.fn(async () => ({
        recoveryWords: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
        walletAddress: '0x2222222222222222222222222222222222222222'
      }))
    )

    await expect(repository.createProfile('organizer')).rejects.toMatchObject({ code: 'PROFILE_UNAVAILABLE' })
    await expect(repository.getProfile('organizer')).resolves.toBeNull()
  })

  it('fails closed when a trusted legacy role-keyed profile probe finds an old record', async () => {
    const protectedStore = {
      read: vi.fn(async () => null),
      write: vi.fn(),
      createIfAbsent: vi.fn(),
      readLegacyRoleProfile: vi.fn(async (role: string) => role === 'organizer'
        ? JSON.stringify({
            role: 'organizer',
            publicKey: '0x' + '1'.repeat(88),
            signingMaterial: 'legacy-material'
          })
        : null)
    }
    const repository = createProfileRepository(
      protectedStore,
      vi.fn(() => ({ publicKey: '0x' + '2'.repeat(88), signingMaterial: 'material-2' })),
      vi.fn(async () => ({
        recoveryWords: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
        walletAddress: '0x2222222222222222222222222222222222222222'
      }))
    )

    await expect(repository.createProfile('referee')).rejects.toMatchObject({ code: 'PROFILE_UNAVAILABLE' })
    expect(protectedStore.createIfAbsent).not.toHaveBeenCalled()
    expect(protectedStore.readLegacyRoleProfile).toHaveBeenCalledTimes(4)
  })

  it('admits and updates durable journal records and nonce reservations through protected storage only', async () => {
    const records = new Map<string, string>()
    const protectedStore = {
      read: vi.fn(async (recordId: string) => records.get(recordId) ?? null),
      write: vi.fn(async (recordId: string, value: string) => { records.set(recordId, value) }),
      createIfAbsent: vi.fn(async (recordId: string, value: string) => {
        if (records.has(recordId)) return 'exists' as const
        records.set(recordId, value)
        return 'inserted' as const
      })
    }
    const journal = createProtectedActionJournal(protectedStore)
    const record = {
      actionId: `0x${'a'.repeat(64)}`,
      actionKind: 'fund' as const,
      account: '0x1111111111111111111111111111111111111111',
      chainId: 11155111,
      vault: '0x2222222222222222222222222222222222222222',
      contractFixtureId: `0x${'3'.repeat(64)}`,
      fixtureConfigHash: `0x${'4'.repeat(64)}`,
      destination: '0x2222222222222222222222222222222222222222',
      transactionValue: 0n,
      encodedDataHash: `0x${'b'.repeat(64)}`,
      actionFingerprint: `0x${'c'.repeat(64)}`,
      attemptGeneration: 0,
      state: 'intent' as const,
      revision: 0n,
      preBroadcastPendingNonce: 0n,
      preBroadcastBlockNumber: 100n,
      gasLimit: 21000n,
      maxFeePerGas: 100n,
      createdAt: 10n,
      updatedAt: 10n
    }
    const reservation = {
      account: record.account,
      chainId: record.chainId,
      vault: record.vault,
      nonce: 0n,
      actionId: record.actionId,
      actionFingerprint: `0x${'d'.repeat(64)}`,
      createdAt: 10n,
      updatedAt: 10n
    }

    const admitted = await journal.admit(record, reservation)
    await journal.update(record.actionId, {
      state: 'submitted',
      knownHash: `0x${'c'.repeat(64)}`,
      updatedAt: 12n
    })
    const loaded = await journal.get(record.actionId)
    const loadedReservation = await journal.getReservation({
      account: record.account,
      chainId: record.chainId,
      nonce: 0n
    })

    expect(admitted).toEqual({ inserted: true, record })
    expect(loadedReservation).toEqual(reservation)
    expect(loaded).toEqual({
      ...record,
      state: 'submitted',
      knownHash: `0x${'c'.repeat(64)}`,
      revision: 1n,
      updatedAt: 12n
    })
    expect([...records.keys()].every((id) => id.length <= 64)).toBe(true)
    expect(records.size).toBe(3)
  })

  it('rejects durable journal state regression', async () => {
    const records = new Map<string, string>()
    const protectedStore = {
      read: vi.fn(async (recordId: string) => records.get(recordId) ?? null),
      write: vi.fn(async (recordId: string, value: string) => { records.set(recordId, value) }),
      createIfAbsent: vi.fn(async (recordId: string, value: string) => {
        if (records.has(recordId)) return 'exists' as const
        records.set(recordId, value)
        return 'inserted' as const
      })
    }
    const journal = createProtectedActionJournal(protectedStore)
    const record = {
      actionId: `0x${'e'.repeat(64)}`,
      actionKind: 'fund' as const,
      account: '0x1111111111111111111111111111111111111111',
      chainId: 11155111,
      vault: '0x2222222222222222222222222222222222222222',
      contractFixtureId: `0x${'3'.repeat(64)}`,
      fixtureConfigHash: `0x${'4'.repeat(64)}`,
      destination: '0x2222222222222222222222222222222222222222',
      transactionValue: 0n,
      encodedDataHash: `0x${'b'.repeat(64)}`,
      actionFingerprint: `0x${'c'.repeat(64)}`,
      attemptGeneration: 0,
      state: 'intent' as const,
      revision: 0n,
      preBroadcastPendingNonce: 7n,
      preBroadcastBlockNumber: 100n,
      gasLimit: 21000n,
      maxFeePerGas: 100n,
      createdAt: 10n,
      updatedAt: 10n
    }
    await journal.admit(record, {
      account: record.account,
      chainId: record.chainId,
      vault: record.vault,
      nonce: record.preBroadcastPendingNonce,
      actionId: record.actionId,
      actionFingerprint: `0x${'f'.repeat(64)}`,
      createdAt: 10n,
      updatedAt: 10n
    })
    await journal.update(record.actionId, {
      state: 'confirmed',
      knownHash: `0x${'c'.repeat(64)}`,
      updatedAt: 12n
    })

    await expect(journal.update(record.actionId, {
      state: 'submitted',
      knownHash: `0x${'c'.repeat(64)}`,
      updatedAt: 13n
    })).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_FAILED' })
  })

  it('rejects terminal swaps, stale timestamps, and known hash mutation in journal updates', async () => {
    const records = new Map<string, string>()
    const protectedStore = {
      read: vi.fn(async (recordId: string) => records.get(recordId) ?? null),
      write: vi.fn(async (recordId: string, value: string) => { records.set(recordId, value) }),
      createIfAbsent: vi.fn(async (recordId: string, value: string) => {
        if (records.has(recordId)) return 'exists' as const
        records.set(recordId, value)
        return 'inserted' as const
      })
    }
    const journal = createProtectedActionJournal(protectedStore)
    const baseRecord = {
      actionId: `0x${'7'.repeat(64)}`,
      actionKind: 'fund' as const,
      account: '0x1111111111111111111111111111111111111111',
      chainId: 11155111,
      vault: '0x2222222222222222222222222222222222222222',
      contractFixtureId: `0x${'3'.repeat(64)}`,
      fixtureConfigHash: `0x${'4'.repeat(64)}`,
      destination: '0x2222222222222222222222222222222222222222',
      transactionValue: 0n,
      encodedDataHash: `0x${'b'.repeat(64)}`,
      actionFingerprint: `0x${'c'.repeat(64)}`,
      attemptGeneration: 0,
      state: 'intent' as const,
      revision: 0n,
      preBroadcastPendingNonce: 8n,
      preBroadcastBlockNumber: 100n,
      gasLimit: 21000n,
      maxFeePerGas: 100n,
      createdAt: 10n,
      updatedAt: 10n
    }
    await journal.admit(baseRecord, {
      account: baseRecord.account,
      chainId: baseRecord.chainId,
      vault: baseRecord.vault,
      nonce: baseRecord.preBroadcastPendingNonce,
      actionId: baseRecord.actionId,
      actionFingerprint: `0x${'6'.repeat(64)}`,
      createdAt: 10n,
      updatedAt: 10n
    })
    await journal.update(baseRecord.actionId, {
      state: 'confirmed',
      knownHash: `0x${'c'.repeat(64)}`,
      updatedAt: 12n
    })

    await expect(journal.update(baseRecord.actionId, {
      state: 'reverted',
      knownHash: `0x${'c'.repeat(64)}`,
      updatedAt: 13n
    })).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_FAILED' })
    await expect(journal.update(baseRecord.actionId, {
      state: 'confirmed',
      knownHash: `0x${'d'.repeat(64)}`,
      updatedAt: 14n
    })).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_FAILED' })
    await expect(journal.update(baseRecord.actionId, {
      state: 'confirmed',
      knownHash: `0x${'c'.repeat(64)}`,
      updatedAt: 11n
    })).resolves.toBeUndefined()

    expect(await journal.get(baseRecord.actionId)).toMatchObject({
      state: 'confirmed',
      knownHash: `0x${'c'.repeat(64)}`,
      revision: 1n,
      updatedAt: 12n
    })
  })

  it('recovers the reservation-to-record crash window by adopting immutable reservation fields', async () => {
    const records = new Map<string, string>()
    const protectedStore = {
      read: vi.fn(async (recordId: string) => records.get(recordId) ?? null),
      write: vi.fn(async (recordId: string, value: string) => { records.set(recordId, value) }),
      createIfAbsent: vi.fn(async (recordId: string, value: string) => {
        if (records.has(recordId)) return 'exists' as const
        records.set(recordId, value)
        return 'inserted' as const
      })
    }
    const journal = createProtectedActionJournal(protectedStore)
    const record = {
      actionId: `0x${'9'.repeat(64)}`,
      actionKind: 'fund' as const,
      account: '0x1111111111111111111111111111111111111111',
      chainId: 11155111,
      vault: '0x2222222222222222222222222222222222222222',
      contractFixtureId: `0x${'3'.repeat(64)}`,
      fixtureConfigHash: `0x${'4'.repeat(64)}`,
      destination: '0x2222222222222222222222222222222222222222',
      transactionValue: 0n,
      encodedDataHash: `0x${'b'.repeat(64)}`,
      actionFingerprint: `0x${'c'.repeat(64)}`,
      attemptGeneration: 0,
      state: 'intent' as const,
      revision: 0n,
      preBroadcastPendingNonce: 7n,
      preBroadcastBlockNumber: 100n,
      gasLimit: 21000n,
      maxFeePerGas: 100n,
      createdAt: 99n,
      updatedAt: 99n
    }
    const reservation = {
      account: record.account,
      chainId: record.chainId,
      vault: record.vault,
      nonce: record.preBroadcastPendingNonce,
      actionId: record.actionId,
      actionFingerprint: `0x${'8'.repeat(64)}`,
      createdAt: 10n,
      updatedAt: 10n
    }
    await journal.admit(record, reservation)
    records.delete([...records.keys()].find((key) => key.startsWith('journal-'))!)

    const recovered = await journal.admit({ ...record, createdAt: 99n, updatedAt: 99n }, reservation)

    expect(recovered.inserted).toBe(true)
    expect(recovered.record.createdAt).toBe(10n)
    expect(recovered.record.updatedAt).toBe(10n)
    expect(recovered.record.preBroadcastPendingNonce).toBe(7n)
  })

  it('uses durable revisions instead of wall time and makes repeated reconciliation idempotent', async () => {
    const records = new Map<string, string>()
    const protectedStore = {
      read: vi.fn(async (recordId: string) => records.get(recordId) ?? null),
      write: vi.fn(async (recordId: string, value: string) => { records.set(recordId, value) }),
      createIfAbsent: vi.fn(async (recordId: string, value: string) => {
        if (records.has(recordId)) return 'exists' as const
        records.set(recordId, value)
        return 'inserted' as const
      })
    }
    const journal = createProtectedActionJournal(protectedStore)
    const record = {
      actionId: `0x${'5'.repeat(64)}`,
      actionKind: 'fund' as const,
      account: '0x1111111111111111111111111111111111111111',
      chainId: 11155111,
      vault: '0x2222222222222222222222222222222222222222',
      contractFixtureId: `0x${'3'.repeat(64)}`,
      fixtureConfigHash: `0x${'4'.repeat(64)}`,
      destination: '0x2222222222222222222222222222222222222222',
      transactionValue: 0n,
      encodedDataHash: `0x${'b'.repeat(64)}`,
      actionFingerprint: `0x${'c'.repeat(64)}`,
      attemptGeneration: 0,
      state: 'intent' as const,
      revision: 0n,
      preBroadcastPendingNonce: 9n,
      preBroadcastBlockNumber: 100n,
      gasLimit: 21_000n,
      maxFeePerGas: 100n,
      createdAt: 10n,
      updatedAt: 10n
    }
    await journal.admit(record, {
      account: record.account,
      chainId: record.chainId,
      vault: record.vault,
      nonce: record.preBroadcastPendingNonce,
      actionId: record.actionId,
      actionFingerprint: `0x${'6'.repeat(64)}`,
      createdAt: 10n,
      updatedAt: 10n
    })

    const transition = {
      state: 'submitted' as const,
      knownHash: `0x${'c'.repeat(64)}` as const,
      updatedAt: 10n
    }
    await journal.update(record.actionId, transition)
    await journal.update(record.actionId, transition)

    expect(await journal.get(record.actionId)).toMatchObject({
      state: 'submitted',
      knownHash: transition.knownHash,
      revision: 1n,
      updatedAt: 10n
    })
    expect([...records.keys()].some((key) => key.includes('transition'))).toBe(true)
  })
})

import { describe, expect, it, vi } from 'vitest'

import { createProfileRepository, createProtectedActionJournal } from '../src/main/production.js'

describe('production dependency adapters', () => {
  it('persists one local role profile and reuses its signing identity without generating others', async () => {
    let protectedRecord: string | null = null
    const protectedStore = {
      read: vi.fn(async () => protectedRecord),
      write: vi.fn(async (_recordId: string, value: string) => { protectedRecord = value })
    }
    const createIdentity = vi.fn(() => ({
      publicKey: '0x' + '1'.repeat(88),
      signingMaterial: 'material-1'
    }))
    const repository = createProfileRepository(protectedStore, createIdentity)

    const first = await repository.createProfile('referee')
    const second = await repository.getProfile('referee')
    const identity = await repository.loadSigningIdentity('referee')

    expect(first).toEqual(second)
    expect(identity).toEqual({ publicKey: '0x' + '1'.repeat(88), signingMaterial: 'material-1' })
    expect(createIdentity).toHaveBeenCalledOnce()
    expect(protectedStore.write).toHaveBeenCalledOnce()
    expect(protectedStore.write.mock.calls[0]?.[0]).toMatch(/^profile-[0-9a-f]{64}$/)
  })

  it('admits and updates durable journal records through protected storage only', async () => {
    const records = new Map<string, string>()
    const protectedStore = {
      read: vi.fn(async (recordId: string) => records.get(recordId) ?? null),
      write: vi.fn(async (recordId: string, value: string) => { records.set(recordId, value) })
    }
    const journal = createProtectedActionJournal(protectedStore)
    const record = {
      actionId: `0x${'a'.repeat(64)}`,
      account: '0x1111111111111111111111111111111111111111',
      chainId: 11155111,
      vault: '0x2222222222222222222222222222222222222222',
      encodedDataHash: `0x${'b'.repeat(64)}`,
      state: 'intent' as const,
      preBroadcastPendingNonce: 0n,
      createdAt: 10n,
      updatedAt: 10n
    }

    const admitted = await journal.admit(record)
    await journal.update(record.actionId, {
      state: 'submitted',
      knownHash: `0x${'c'.repeat(64)}`,
      updatedAt: 12n
    })
    const loaded = await journal.get(record.actionId)

    expect(admitted).toEqual({ inserted: true, record })
    expect(loaded).toEqual({
      ...record,
      state: 'submitted',
      knownHash: `0x${'c'.repeat(64)}`,
      updatedAt: 12n
    })
    expect(records.size).toBe(1)
  })
})

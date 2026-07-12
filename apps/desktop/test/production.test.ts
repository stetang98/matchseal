import { describe, expect, it, vi } from 'vitest'

import { createIdentityRepository } from '../src/main/production.js'

describe('production dependency adapters', () => {
  it('persists generated signing identities only through protected storage and reuses them', async () => {
    let protectedRecord: string | null = null
    const protectedStore = {
      read: vi.fn(async () => protectedRecord),
      write: vi.fn(async (_recordId: string, value: string) => { protectedRecord = value })
    }
    let sequence = 0
    const createIdentity = vi.fn(() => ({
      publicKey: `public-${sequence}`,
      signingMaterial: `material-${sequence++}`
    }))
    const repository = createIdentityRepository(protectedStore, createIdentity)

    const first = await repository('fixture-1')
    const second = await repository('fixture-1')

    expect(first).toEqual(second)
    expect(createIdentity).toHaveBeenCalledTimes(4)
    expect(protectedStore.write).toHaveBeenCalledOnce()
    expect(protectedStore.write.mock.calls[0]?.[0]).toMatch(/^identity-[0-9a-f]{64}$/)
  })

  it('rejects malformed protected identity records without regenerating over them', async () => {
    const protectedStore = {
      read: vi.fn(async () => '{"organizer":{"publicKey":"x"}}'),
      write: vi.fn()
    }
    const createIdentity = vi.fn()
    const repository = createIdentityRepository(protectedStore, createIdentity)

    await expect(repository('fixture-1')).rejects.toMatchObject({ code: 'PROTECTED_STORAGE_FAILED' })
    expect(createIdentity).not.toHaveBeenCalled()
    expect(protectedStore.write).not.toHaveBeenCalled()
  })
})

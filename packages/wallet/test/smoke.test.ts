import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { assertSanitizedSmokeEvidence, isRecognizedInsufficientFundsError, type SmokeEvidence } from '../src/index.js'

const valid: SmokeEvidence = {
  version: 1,
  verifiedAt: '2026-07-12T00:00:00.000Z',
  packages: {
    wdk: '1.0.0-beta.14',
    evm: '1.0.0-beta.15',
    viem: '2.55.0'
  },
  chain: { name: 'sepolia', id: 11_155_111 },
  endpointHost: 'ethereum-sepolia-rpc.publicnode.com',
  addressHash: 'a'.repeat(64),
  shortAddress: '0x1234...5678',
  balanceRead: true,
  quoteStatus: 'quoted',
  typedDataVerified: true,
  broadcast: false,
  disposed: true
}

describe('smoke evidence', () => {
  it('accepts only the sanitized successful no-broadcast schema', () => {
    expect(assertSanitizedSmokeEvidence(valid)).toEqual(valid)
  })

  it.each([
    { ...valid, broadcast: true },
    { ...valid, disposed: false },
    { ...valid, typedDataVerified: false },
    { ...valid, rpcUrl: 'https://rpc.example/?key=hidden' },
    { ...valid, signature: `0x${'11'.repeat(65)}` },
    { ...valid, recoveryWords: 'not allowed' },
    { ...valid, addressHash: 'not-a-hash' },
    { ...valid, endpointHost: '/Users/someone/project' }
  ])('rejects unsafe evidence %#', (candidate) => {
    expect(() => assertSanitizedSmokeEvidence(candidate)).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG' })
    )
  })

  it('uses genuine WDK methods behind a runtime broadcast guard', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../../../scripts/wdk-smoke.mjs'), 'utf8')
    for (const fragment of [
      'WDK.getRandomSeedPhrase',
      'runtime.registerWallet',
      'runtime.getAccount',
      'account.getAddress',
      'account.getBalance',
      'account.quoteSendTransaction',
      'account.signTypedData',
      'account.verifyTypedData',
      'recoverTypedDataAddress',
      'runtime.dispose'
    ]) expect(source).toContain(fragment)
    expect(source).not.toMatch(/account\.(?:approve|sendTransaction|transfer|signTransaction)\s*\(/)
    expect(source).toContain('createGuardedRpcBoundary')
    expect(source).toContain('guard.counters.broadcastAttempts !== 0')
    expect(source).toContain('writeProofAfterGuard')
    expect(source.indexOf('await guard.close')).toBeLessThan(source.indexOf('await writeProofAfterGuard'))
  })

  it('classifies only exact insufficient-funds codes or causes as faucet warnings', () => {
    expect(isRecognizedInsufficientFundsError({ code: 'INSUFFICIENT_FUNDS' })).toBe(true)
    expect(isRecognizedInsufficientFundsError({ cause: { code: 'INSUFFICIENT_FUNDS' } })).toBe(true)
    expect(isRecognizedInsufficientFundsError({ code: -32000, message: 'insufficient funds' })).toBe(false)
    expect(isRecognizedInsufficientFundsError(new Error('insufficient funds'))).toBe(false)
  })

  it('validates the mechanically generated proof and exact package pins', () => {
    const proof = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../proof/wdk-smoke.json'), 'utf8'))
    expect(assertSanitizedSmokeEvidence(proof)).toEqual(proof)
    const packageJson = JSON.parse(readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8'))
    expect(packageJson.dependencies).toMatchObject({
      '@tetherto/wdk': '1.0.0-beta.14',
      '@tetherto/wdk-wallet-evm': '1.0.0-beta.15',
      viem: '2.55.0'
    })
  })
})

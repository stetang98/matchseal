import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { keccak256 } from 'viem'
import {
  ProofManifestSchema,
  ReceiptEvidenceSchema,
  exportPublicProof,
  summarizeProof,
  validateReceiptEvidence,
  type ProofManifest,
  type ReceiptClient,
  type ReceiptEvidence
} from '../src/index.js'

const TX_HASH_LOWER = `0x${'a1'.repeat(32)}` as const
const TX_HASH_UPPER = `0x${'A1'.repeat(32)}` as const
const CONTRACT = '0x1111111111111111111111111111111111111111' as const
const OTHER_CONTRACT = '0x2222222222222222222222222222222222222222' as const
const BYTECODE = '0x6001600055' as const
const CODE_HASH = keccak256(BYTECODE)

function evidence(
  overrides: Partial<Omit<ReceiptEvidence, 'chainId'>> & { chainId?: number } = {}
): ReceiptEvidence {
  return {
    kind: 'transaction',
    verificationStatus: 'verified',
    chainId: 11155111,
    txHash: TX_HASH_LOWER,
    expectedContractAddress: CONTRACT,
    runtimeCodeHash: CODE_HASH,
    ...overrides
  } as ReceiptEvidence
}

function fakeClient(overrides: Partial<ReceiptClient> = {}): ReceiptClient {
  return {
    getChainId: async () => 11155111,
    getTransactionReceipt: async () => ({
      blockNumber: 10n,
      contractAddress: null,
      status: 'success',
      to: CONTRACT
    }),
    getBytecode: async () => BYTECODE,
    ...overrides
  }
}

function manifest(overrides: Partial<ProofManifest> = {}): ProofManifest {
  const base: ProofManifest = {
    schemaVersion: 1 as const,
    generatedAt: '2026-07-12T05:00:00.000Z',
    publicCommit: { status: 'pending' as const },
    dependencies: [
      { name: 'zod', version: '4.4.3', status: 'verified' as const, source: 'package-lock.json' }
    ],
    tests: {
      status: 'verified' as const,
      command: 'npm run check',
      completedAt: '2026-07-12T05:00:00.000Z',
      passed: 10,
      failed: 0,
      skipped: 0
    },
    qvac: { status: 'pending' as const },
    pears: { status: 'pending' as const },
    matchVault: { status: 'pending' as const, chainId: 11155111 as const },
    receipts: [],
    publicLinks: {},
    summary: {
      status: 'pending' as const,
      totalReceipts: 0,
      verifiedReceipts: 0,
      failedReceipts: 0,
      pendingReceipts: 0,
      unavailableReceipts: 0,
      liveProof: { qvac: false, pears: false, sepoliaDeployment: false }
    }
  }
  return { ...base, ...overrides }
}

describe('validateReceiptEvidence', () => {
  it.each([TX_HASH_LOWER, TX_HASH_UPPER])('accepts a valid 32-byte hash: %s', async (txHash) => {
    await expect(validateReceiptEvidence(fakeClient(), evidence({ txHash }))).resolves.toEqual({
      verified: true,
      reason: 'VERIFIED'
    })
  })

  it.each([
    '0x1234',
    `0x${'1'.repeat(63)}`,
    `0x${'1'.repeat(65)}`,
    `0x${'g'.repeat(64)}`,
    `${'1'.repeat(64)}`
  ])('rejects malformed transaction hash %s', async (txHash) => {
    await expect(validateReceiptEvidence(fakeClient(), evidence({ txHash }))).resolves.toEqual({
      verified: false,
      reason: 'MALFORMED_TX_HASH'
    })
  })

  it('rejects evidence for a non-Sepolia chain', async () => {
    await expect(validateReceiptEvidence(fakeClient(), evidence({ chainId: 1 }))).resolves.toEqual({
      verified: false,
      reason: 'WRONG_CHAIN'
    })
  })

  it('rejects a client connected to a different chain', async () => {
    await expect(validateReceiptEvidence(fakeClient({ getChainId: async () => 1 }), evidence())).resolves.toEqual({
      verified: false,
      reason: 'CLIENT_CHAIN_MISMATCH'
    })
  })

  it.each(['0x0000000000000000000000000000000000000000', 'not-an-address'])('rejects invalid expected contract %s', async (address) => {
    await expect(validateReceiptEvidence(fakeClient(), evidence({ expectedContractAddress: address }))).resolves.toEqual({
      verified: false,
      reason: 'INVALID_CONTRACT_ADDRESS'
    })
  })

  it.each(['pending', 'unavailable'] as const)('never verifies %s evidence', async (verificationStatus) => {
    await expect(validateReceiptEvidence(fakeClient(), evidence({ verificationStatus }))).resolves.toEqual({
      verified: false,
      reason: verificationStatus === 'pending' ? 'PENDING_EVIDENCE' : 'UNAVAILABLE_EVIDENCE'
    })
  })

  it('never verifies evidence already marked failed', async () => {
    await expect(validateReceiptEvidence(fakeClient(), evidence({ verificationStatus: 'failed' }))).resolves.toEqual({
      verified: false,
      reason: 'FAILED_EVIDENCE'
    })
  })

  it('never verifies a runtime submitted state outside the manifest schema', async () => {
    const submitted = { ...evidence(), verificationStatus: 'submitted' } as unknown as ReceiptEvidence
    await expect(validateReceiptEvidence(fakeClient(), submitted)).resolves.toEqual({
      verified: false,
      reason: 'PENDING_EVIDENCE'
    })
  })

  it.each([null, undefined])('reports a missing receipt distinctly for %s', async (receipt) => {
    const client = fakeClient({ getTransactionReceipt: async () => receipt })
    await expect(validateReceiptEvidence(client, evidence({ verificationStatus: 'verified' }))).resolves.toEqual({
      verified: false,
      reason: 'RECEIPT_NOT_FOUND'
    })
  })

  it('rejects an unmined receipt', async () => {
    const client = fakeClient({
      getTransactionReceipt: async () => ({
        blockNumber: null,
        contractAddress: null,
        status: 'success',
        to: CONTRACT
      })
    })
    await expect(validateReceiptEvidence(client, evidence({ verificationStatus: 'verified' }))).resolves.toEqual({
      verified: false,
      reason: 'PENDING_RECEIPT'
    })
  })

  it('rejects a reverted receipt', async () => {
    const client = fakeClient({
      getTransactionReceipt: async () => ({
        blockNumber: 10n,
        contractAddress: null,
        status: 'reverted',
        to: CONTRACT
      })
    })
    await expect(validateReceiptEvidence(client, evidence({ verificationStatus: 'verified' }))).resolves.toEqual({
      verified: false,
      reason: 'REVERTED_RECEIPT'
    })
  })

  it('rejects a transaction sent to a different contract', async () => {
    const client = fakeClient({
      getTransactionReceipt: async () => ({
        blockNumber: 10n,
        contractAddress: null,
        status: 'success',
        to: OTHER_CONTRACT
      })
    })
    await expect(validateReceiptEvidence(client, evidence({ verificationStatus: 'verified' }))).resolves.toEqual({
      verified: false,
      reason: 'WRONG_CONTRACT'
    })
  })

  it('checks the created address for deployment receipts', async () => {
    const client = fakeClient({
      getTransactionReceipt: async () => ({
        blockNumber: 10n,
        contractAddress: OTHER_CONTRACT,
        status: 'success',
        to: null
      })
    })
    await expect(validateReceiptEvidence(client, evidence({ kind: 'deployment', verificationStatus: 'verified' }))).resolves.toEqual({
      verified: false,
      reason: 'WRONG_CONTRACT'
    })
  })

  it('rejects absent runtime bytecode', async () => {
    await expect(validateReceiptEvidence(
      fakeClient({ getBytecode: async () => undefined }),
      evidence({ verificationStatus: 'verified' })
    )).resolves.toEqual({ verified: false, reason: 'MISSING_CODE' })
  })

  it('rejects a runtime bytecode hash mismatch', async () => {
    await expect(validateReceiptEvidence(
      fakeClient({ getBytecode: async () => '0x6000' }),
      evidence({ verificationStatus: 'verified' })
    )).resolves.toEqual({ verified: false, reason: 'CODE_HASH_MISMATCH' })
  })

  it('maps client exceptions to a deterministic result without leaking error text', async () => {
    const client = fakeClient({ getChainId: async () => { throw new Error('https://user:password@rpc.invalid') } })
    await expect(validateReceiptEvidence(client, evidence({ verificationStatus: 'verified' }))).resolves.toEqual({
      verified: false,
      reason: 'CLIENT_ERROR'
    })
  })
})

describe('proof manifest truthfulness', () => {
  it.each([
    { txHash: '0x1234' },
    { chainId: 1 },
    { expectedContractAddress: '0x0000000000000000000000000000000000000000' },
    { runtimeCodeHash: '0x1234' }
  ])('rejects malformed receipt evidence in a manifest: %j', (override) => {
    expect(() => ReceiptEvidenceSchema.parse(evidence(override))).toThrow()
  })

  it('derives a deterministic summary from evidence states', () => {
    const input = manifest({
      qvac: { status: 'verified', sdkVersion: '1.2.3', modelId: 'local-model', evidenceHash: CODE_HASH },
      pears: { status: 'verified', sdkVersion: '2.0.0', peerCount: 2, converged: true, reportHash: CODE_HASH },
      matchVault: {
        status: 'verified',
        chainId: 11155111,
        contractAddress: CONTRACT,
        runtimeCodeHash: CODE_HASH,
        deploymentTxHash: TX_HASH_LOWER
      },
      receipts: [
        evidence({ verificationStatus: 'verified' }),
        evidence({ verificationStatus: 'pending' }),
        evidence({ verificationStatus: 'failed' }),
        evidence({ verificationStatus: 'unavailable' })
      ]
    })

    expect(summarizeProof(input)).toEqual({
      status: 'partial',
      totalReceipts: 4,
      verifiedReceipts: 1,
      failedReceipts: 1,
      pendingReceipts: 1,
      unavailableReceipts: 1,
      liveProof: { qvac: true, pears: true, sepoliaDeployment: true }
    })
    expect(summarizeProof(input)).toEqual(summarizeProof(structuredClone(input)))
  })

  it('rejects serialized stale or conflicting totals', () => {
    const input = manifest({
      receipts: [evidence({ verificationStatus: 'verified' })],
      summary: {
        status: 'pending',
        totalReceipts: 0,
        verifiedReceipts: 0,
        failedReceipts: 0,
        pendingReceipts: 0,
        unavailableReceipts: 0,
        liveProof: { qvac: false, pears: false, sepoliaDeployment: false }
      }
    })
    expect(() => ProofManifestSchema.parse(input)).toThrow(/summary/i)
  })

  it('parses the checked-in manifest as honest zero-proof evidence', () => {
    const manifestPath = fileURLToPath(new URL('../../../proof/manifest.json', import.meta.url))
    const raw = readFileSync(manifestPath, 'utf8')
    const parsed = ProofManifestSchema.parse(JSON.parse(raw))

    expect(parsed.receipts).toEqual([])
    expect(parsed.summary.verifiedReceipts).toBe(0)
    expect(parsed.publicCommit.status).toBe('pending')
    expect(parsed.qvac.status).toBe('pending')
    expect(parsed.pears.status).toBe('pending')
    expect(parsed.matchVault.status).toBe('pending')
    expect(raw).not.toMatch(/0x[a-fA-F0-9]{40}|0x[a-fA-F0-9]{64}/)
  })
})

describe('exportPublicProof', () => {
  it('exports only schema-allowlisted public proof fields', () => {
    const input = {
      ...manifest(),
      wallet: { ['private' + 'Key']: 'MATCHSEAL_FAKE_SECRET_VALUE' },
      localFilePath: '/Users/example/private/proof.json',
      attachments: [{ raw: 'private attachment' }],
      internal: {
        level1: {
          level2: {
            ['invite' + 'Secret']: 'MATCHSEAL_FAKE_SECRET_VALUE',
            ['api' + 'Key']: 'MATCHSEAL_FAKE_SECRET_VALUE',
            ['rawModel' + 'Prompt']: 'MATCHSEAL_FAKE_SECRET_VALUE',
            ['mnemo' + 'nic']: 'MATCHSEAL_FAKE_SECRET_VALUE'
          }
        }
      }
    }

    const output = exportPublicProof(input)
    expect(output).toEqual(manifest())
    expect(JSON.stringify(output)).not.toMatch(/privateKey|inviteSecret|apiKey|mnemonic|rawModelPrompt|localFilePath|attachments|MATCHSEAL_FAKE_SECRET_VALUE|private attachment/i)
    expect(() => ProofManifestSchema.parse(output)).not.toThrow()
  })

  it.each([
    'npm test -- --rpc=https://user:password@example.invalid',
    'npm test -- --api' + '-key=MATCHSEAL_FAKE_SECRET_VALUE',
    'npm test -- --private' + '-key=MATCHSEAL_FAKE_SECRET_VALUE',
    'npm test -- --rpc=/Users/example/private-rpc',
    'npm test -- --raw model prompt'
  ])('rejects secret-looking allowlisted command content: %s', (command) => {
    const input = manifest({
      tests: {
        status: 'verified',
        command,
        completedAt: '2026-07-12T05:00:00.000Z',
        passed: 1,
        failed: 0,
        skipped: 0
      }
    })
    expect(() => exportPublicProof(input)).toThrow(/unsafe public proof/i)
  })

  it('rejects a seed-phrase-shaped value in an allowlisted field', () => {
    const qvac = {
      status: 'verified' as const,
      sdkVersion: '1.2.3',
      modelId: 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu',
      evidenceHash: CODE_HASH
    }
    const input = manifest({ qvac })
    input.summary = summarizeProof(input)

    expect(() => exportPublicProof(input)).toThrow(/unsafe public proof/i)
  })
})

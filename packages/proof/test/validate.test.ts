import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { BaseError, TransactionReceiptNotFoundError, keccak256 } from 'viem'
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
const TOKEN = '0x3333333333333333333333333333333333333333' as const
const BYTECODE = '0x6001600055' as const
const CODE_HASH = keccak256(BYTECODE)
const VERIFIED_AT = '2026-07-12T05:00:00.000Z' as const

function evidence(
  overrides: Partial<Omit<ReceiptEvidence, 'chainId'>> & { chainId?: number } = {}
): ReceiptEvidence {
  return {
    kind: 'transaction',
    purpose: 'settlement',
    verificationStatus: 'verified',
    transactionStatus: 'success',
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

  it.each([
    new TransactionReceiptNotFoundError({ hash: TX_HASH_LOWER }),
    new BaseError('wrapped receipt lookup', {
      cause: new TransactionReceiptNotFoundError({ hash: TX_HASH_LOWER })
    })
  ])('classifies viem receipt-not-found errors through cause chains', async (error) => {
    const client = fakeClient({ getTransactionReceipt: async () => { throw error } })
    await expect(validateReceiptEvidence(client, evidence())).resolves.toEqual({
      verified: false,
      reason: 'RECEIPT_NOT_FOUND'
    })
  })

  it('preserves genuine transport errors as client errors', async () => {
    const client = fakeClient({
      getTransactionReceipt: async () => { throw new BaseError('RPC transport unavailable') }
    })
    await expect(validateReceiptEvidence(client, evidence())).resolves.toEqual({
      verified: false,
      reason: 'CLIENT_ERROR'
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

  it('accepts a successful contract-creation receipt with a null destination', async () => {
    const client = fakeClient({
      getTransactionReceipt: async () => ({
        blockNumber: 10n,
        contractAddress: CONTRACT,
        status: 'success',
        to: null
      })
    })
    await expect(validateReceiptEvidence(
      client,
      evidence({ kind: 'deployment', purpose: 'deployment' })
    )).resolves.toEqual({ verified: true, reason: 'VERIFIED' })
  })

  it('rejects a deployment receipt that has a transaction destination', async () => {
    const client = fakeClient({
      getTransactionReceipt: async () => ({
        blockNumber: 10n,
        contractAddress: CONTRACT,
        status: 'success',
        to: OTHER_CONTRACT
      })
    })
    await expect(validateReceiptEvidence(
      client,
      evidence({ kind: 'deployment', purpose: 'deployment' })
    )).resolves.toEqual({ verified: false, reason: 'WRONG_CONTRACT' })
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
    { chainId: 0 },
    { expectedContractAddress: '0x0000000000000000000000000000000000000000' },
    { runtimeCodeHash: '0x1234' }
  ])('rejects malformed receipt evidence in a manifest: %j', (override) => {
    expect(() => ReceiptEvidenceSchema.parse(evidence(override))).toThrow()
  })

  it('rejects a verified receipt whose transaction reverted', () => {
    expect(() => ReceiptEvidenceSchema.parse(evidence({ transactionStatus: 'reverted' }))).toThrow(/successful transaction/i)
  })

  it('rejects inconsistent deployment kind and purpose', () => {
    expect(() => ReceiptEvidenceSchema.parse(evidence({ kind: 'deployment', purpose: 'settlement' }))).toThrow(/deployment receipt/i)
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
        deploymentTxHash: TX_HASH_LOWER,
        tokenAddress: TOKEN,
        verifiedAt: VERIFIED_AT,
        verificationEvidence: 'sepolia receipt and runtime bytecode'
      },
      receipts: [
        deploymentReceipt(),
        evidence({ txHash: `0x${'b2'.repeat(32)}`, verificationStatus: 'pending', transactionStatus: 'pending' }),
        evidence({ txHash: `0x${'c3'.repeat(32)}`, verificationStatus: 'failed', transactionStatus: 'reverted' }),
        evidence({ txHash: `0x${'d4'.repeat(32)}`, verificationStatus: 'unavailable', transactionStatus: 'pending' })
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

  it.each([
    { receipts: [evidence(), evidence()] },
    { receipts: [evidence({ txHash: TX_HASH_LOWER }), evidence({ txHash: TX_HASH_UPPER, verificationStatus: 'pending', transactionStatus: 'pending' })] }
  ])('rejects duplicate receipt identities regardless of case or status', ({ receipts }) => {
    const input = manifest({ receipts })
    input.summary = summarizeProof({ ...input, receipts: [receipts[0]!] })
    expect(() => ProofManifestSchema.parse(input)).toThrow(/duplicate receipt/i)
  })

  it('treats the same transaction hash on different chains as distinct identities', () => {
    const input = manifest({
      receipts: [evidence(), evidence({ chainId: 1 })]
    })
    input.summary = summarizeProof(input)
    expect(() => ProofManifestSchema.parse(input)).not.toThrow()
    expect(input.summary.totalReceipts).toBe(2)
  })

  it('refuses to summarize duplicate untrusted receipt input', () => {
    const input = { ...manifest(), receipts: [evidence(), evidence({ txHash: TX_HASH_UPPER })] }
    expect(() => summarizeProof(input)).toThrow(/duplicate receipt/i)
  })

  it('refuses to export duplicate untrusted receipt input', () => {
    const input = { ...manifest(), receipts: [evidence(), evidence({ txHash: TX_HASH_UPPER })] }
    expect(() => exportPublicProof(input)).toThrow(/duplicate receipt/i)
  })

  it('cross-validates a verified deployment against exactly one deployment receipt', () => {
    const input = verifiedDeploymentManifest()
    expect(() => ProofManifestSchema.parse(input)).not.toThrow()
    expect(summarizeProof(input).liveProof.sepoliaDeployment).toBe(true)
  })

  it.each([
    ['no receipt', () => []],
    ['wrong transaction', () => [deploymentReceipt({ txHash: `0x${'b2'.repeat(32)}` })]],
    ['wrong contract', () => [deploymentReceipt({ expectedContractAddress: OTHER_CONTRACT })]],
    ['wrong token', () => [deploymentReceipt({ expectedTokenAddress: OTHER_CONTRACT })]],
    ['wrong code hash', () => [deploymentReceipt({ runtimeCodeHash: keccak256('0x6000') })]],
    ['duplicate matching receipt', () => [deploymentReceipt(), deploymentReceipt({ txHash: TX_HASH_UPPER })]],
    ['pending receipt', () => [deploymentReceipt({ verificationStatus: 'pending', transactionStatus: 'pending' })]],
    ['reverted receipt', () => [deploymentReceipt({ verificationStatus: 'failed', transactionStatus: 'reverted' })]],
    ['settlement-purpose receipt', () => [deploymentReceipt({ kind: 'transaction', purpose: 'settlement' })]]
  ])('rejects a verified deployment with %s', (_label, makeReceipts) => {
    const input = verifiedDeploymentManifest({ receipts: makeReceipts() })
    expect(() => ProofManifestSchema.parse(input)).toThrow(/deployment receipt|duplicate receipt/i)
  })

  it.each([
    { tokenAddress: undefined },
    { contractAddress: '0x0000000000000000000000000000000000000000' },
    { deploymentTxHash: '0x1234' },
    { runtimeCodeHash: '0x1234' },
    { verifiedAt: undefined },
    { verificationEvidence: undefined }
  ])('rejects incomplete verified deployment evidence: %j', (override) => {
    const input = verifiedDeploymentManifest({ matchVault: { ...verifiedDeployment(), ...override } as ProofManifest['matchVault'] })
    expect(() => ProofManifestSchema.parse(input)).toThrow()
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

describe('public link evidence', () => {
  it('accepts verified canonical repository, demo, and evidence-site links', () => {
    const input = manifest({
      publicLinks: {
        repository: { status: 'verified', url: 'https://github.com/stetang98/matchseal', checkedAt: VERIFIED_AT },
        demoVideo: { status: 'verified', url: 'https://youtu.be/AbCdEf012_3', checkedAt: VERIFIED_AT },
        evidenceSite: { status: 'verified', url: 'https://proof.matchseal.dev/evidence', checkedAt: VERIFIED_AT }
      }
    })
    expect(() => ProofManifestSchema.parse(input)).not.toThrow()
  })

  it.each(['pending', 'failed', 'unavailable'] as const)('does not allow %s links to carry a URL', (status) => {
    const repository = status === 'pending'
      ? { status, url: 'https://github.com/stetang98/matchseal' }
      : { status, reason: 'not verified', url: 'https://github.com/stetang98/matchseal' }
    expect(() => ProofManifestSchema.parse(manifest({ publicLinks: { repository } as ProofManifest['publicLinks'] }))).toThrow()
  })

  it.each([
    'https://github.com/stetang98/matchseal/',
    'https://github.com/stetang98//matchseal',
    'https://github.com/stetang98/matchseal.git',
    'https://github.com/stetang98/api%5Fkey',
    'https://github.com/stetang98/api%255Fkey',
    'https://user:password@github.com/stetang98/matchseal',
    'https://github.com/stetang98/matchseal#api' + '_key=secret',
    'https://github.com/stetang98/matchseal?token=secret',
    'http://github.com/stetang98/matchseal',
    'https://gitlab.com/stetang98/matchseal',
    'https://github.com:444/stetang98/matchseal',
    'https://github.com/stetang98/a%2Frepo',
    'https://github.com/stetang98/%2e%2e'
  ])('rejects non-canonical repository URL %s', (url) => {
    expectVerifiedLinkRejected('repository', url)
  })

  it('accepts the exact canonical repository path', () => {
    expectVerifiedLinkAccepted('repository', 'https://github.com/stetang98/matchseal')
  })

  it.each([
    'https://youtube.com/watch?v=AbCdEf012_3',
    'http://youtu.be/AbCdEf012_3',
    'https://user:password@youtu.be/AbCdEf012_3',
    'https://youtu.be/AbCdEf012_3?token=secret',
    'https://youtu.be/AbCdEf012_3#api' + '_key=secret'
  ])('rejects non-canonical demo URL %s', (url) => {
    expectVerifiedLinkRejected('demoVideo', url)
  })

  it.each(['?', '#', '?#'])('rejects repository URL with raw trailing delimiter %s', (delimiter) => {
    expectVerifiedLinkRejected('repository', `https://github.com/stetang98/matchseal${delimiter}`)
  })

  it.each(['?', '#', '?#'])('rejects demo URL with raw trailing delimiter %s', (delimiter) => {
    expectVerifiedLinkRejected('demoVideo', `https://youtu.be/AbCdEf012_3${delimiter}`)
  })

  it.each(['?', '#', '?#'])('rejects evidence-site URL with raw trailing delimiter %s', (delimiter) => {
    expectVerifiedLinkRejected('evidenceSite', `https://proof.matchseal.dev/evidence${delimiter}`)
  })

  it.each([
    'http://proof.matchseal.example/',
    'https://localhost/proof',
    'https://localhost./proof',
    'https://foo.localhost./proof',
    'https://proof.matchseal.dev./proof',
    'https://host.local./proof',
    'https://HOST.INTERNAL/proof',
    'https://host.lan/proof',
    'https://host.home/proof',
    'https://host.test/proof',
    'https://host.invalid/proof',
    'https://host.example/proof',
    'https://service.onion/proof',
    'https://service.localdomain/proof',
    'https://service.unknown/proof',
    'https://intranet/proof',
    'https://127.0.0.1/proof',
    'https://100.64.0.1/proof',
    'https://8.8.8.8/proof',
    'https://2130706433/proof',
    'https://10.0.0.1/proof',
    'https://172.16.0.1/proof',
    'https://192.168.1.1/proof',
    'https://[::1]/proof',
    'https://[2001:db8::1]/proof',
    'https://[::ffff:127.0.0.1]/proof',
    'https://%6cocalhost/proof',
    'https://user:password@example.com/proof',
    'https://example.com/proof?token=secret',
    'https://example.com/proof#api' + '_key=secret',
    'https://example.com:444/proof',
    'https://xn--bcher-kva.example/proof',
    'https://example.com/api%5Fkey',
    'https://example.com/api%255Fkey'
  ])('rejects unsafe evidence-site URL %s', (url) => {
    expectVerifiedLinkRejected('evidenceSite', url)
  })

  it.each([
    'https://proof.matchseal.dev/evidence',
    'https://example.co.uk/proof',
    'https://stetang98.github.io/matchseal/proof',
    'https://matchseal.pages.dev/evidence'
  ])('accepts a publicly registrable evidence-site URL %s', (url) => {
    expectVerifiedLinkAccepted('evidenceSite', url)
  })
})

describe('exportPublicProof', () => {
  it('exports only schema-allowlisted public proof fields', () => {
    const input = {
      ...manifest({
        publicLinks: {
          repository: {
            status: 'verified',
            url: 'https://github.com/stetang98/matchseal',
            checkedAt: VERIFIED_AT,
            nested: { ['api' + 'Key']: 'MATCHSEAL_FAKE_SECRET_VALUE' }
          } as never
        }
      }),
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
    expect(output).toEqual(manifest({
      publicLinks: {
        repository: {
          status: 'verified',
          url: 'https://github.com/stetang98/matchseal',
          checkedAt: VERIFIED_AT
        }
      }
    }))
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

function deploymentReceipt(overrides: Partial<ReceiptEvidence> = {}): ReceiptEvidence {
  return evidence({
    kind: 'deployment',
    purpose: 'deployment',
    verificationStatus: 'verified',
    transactionStatus: 'success',
    expectedTokenAddress: TOKEN,
    ...overrides
  })
}

function verifiedDeployment(): Extract<ProofManifest['matchVault'], { status: 'verified' }> {
  return {
    status: 'verified',
    chainId: 11155111,
    contractAddress: CONTRACT,
    runtimeCodeHash: CODE_HASH,
    deploymentTxHash: TX_HASH_LOWER,
    tokenAddress: TOKEN,
    verifiedAt: VERIFIED_AT,
    verificationEvidence: 'sepolia receipt and runtime bytecode'
  }
}

function verifiedDeploymentManifest(overrides: Partial<ProofManifest> = {}): ProofManifest {
  const input = manifest({
    matchVault: verifiedDeployment(),
    receipts: [deploymentReceipt()],
    ...overrides
  })
  input.summary = {
    status: 'partial',
    totalReceipts: input.receipts.length,
    verifiedReceipts: input.receipts.filter((receipt) => receipt.verificationStatus === 'verified').length,
    failedReceipts: input.receipts.filter((receipt) => receipt.verificationStatus === 'failed').length,
    pendingReceipts: input.receipts.filter((receipt) => receipt.verificationStatus === 'pending').length,
    unavailableReceipts: input.receipts.filter((receipt) => receipt.verificationStatus === 'unavailable').length,
    liveProof: { qvac: false, pears: false, sepoliaDeployment: true }
  }
  return input
}

function expectVerifiedLinkRejected(
  field: 'repository' | 'demoVideo' | 'evidenceSite',
  url: string
): void {
  const publicLinks = {
    [field]: { status: 'verified', url, checkedAt: VERIFIED_AT }
  } as ProofManifest['publicLinks']
  expect(() => ProofManifestSchema.parse(manifest({ publicLinks }))).toThrow()
}

function expectVerifiedLinkAccepted(
  field: 'repository' | 'demoVideo' | 'evidenceSite',
  url: string
): void {
  const publicLinks = {
    [field]: { status: 'verified', url, checkedAt: VERIFIED_AT }
  } as ProofManifest['publicLinks']
  expect(() => ProofManifestSchema.parse(manifest({ publicLinks }))).not.toThrow()
}

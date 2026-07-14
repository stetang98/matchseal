import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { BaseError, TransactionReceiptNotFoundError, keccak256 } from 'viem'
import {
  FixtureSchema,
  computeFixtureConfigurationHash,
  computeReportHash,
  type MatchReport
} from '../../domain/src/index.js'
import * as proofApi from '../src/index.js'
import {
  LiveFixtureSchema,
  ProofManifestSchema,
  ReceiptEvidenceSchema,
  exportPublicProof,
  summarizeProof,
  validateReceiptEvidence,
  type ProofManifest,
  type ProofBindingInput,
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
const LIVE_FIXTURE_ID = 'fixture-live-1' as const
const CONVERGENCE_HASH = '11'.repeat(32)
const ACTION_ID = `0x${'44'.repeat(32)}` as `0x${string}`
const CONTRACT_FIXTURE_ID = `0x${'55'.repeat(32)}` as const
const BLOCK_HASH = `0x${'66'.repeat(32)}` as const
const SETTLEMENT_CALLDATA = '0x12345678aabbccdd' as const
const EXPECTED_CALLDATA_HASH = keccak256(SETTLEMENT_CALLDATA)
const EXPECTED_SENDER = '0x4444444444444444444444444444444444444444' as const
const PRIMARY_RPC_HOST = 'rpc-primary.matchseal.dev' as const
const VERIFICATION_RPC_HOST = 'rpc-verify.matchseal.dev' as const
const ORGANIZER_WRITER_KEY = 'aa'.repeat(32)
const REFEREE_WRITER_KEY = 'bb'.repeat(32)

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
    fixtureId: LIVE_FIXTURE_ID,
    contractFixtureId: CONTRACT_FIXTURE_ID,
    fixtureConfigHash: fixtureConfigurationHash(),
    reportHash: computeReportHash(liveReportFixtureId()),
    blockHash: BLOCK_HASH,
    blockNumber: '10',
    actionId: ACTION_ID,
    expectedSender: EXPECTED_SENDER,
    expectedCalldataHash: EXPECTED_CALLDATA_HASH,
    primaryRpcHost: PRIMARY_RPC_HOST,
    verificationRpcHost: VERIFICATION_RPC_HOST,
    ...overrides
  } as ReceiptEvidence
}

function clientReceipt(overrides: Record<string, unknown> = {}) {
  return {
    transactionHash: TX_HASH_LOWER,
    blockHash: BLOCK_HASH,
    blockNumber: 10n,
    contractAddress: null,
    status: 'success' as const,
    to: CONTRACT,
    ...overrides
  }
}

function clientTransaction(overrides: Record<string, unknown> = {}) {
  return {
    hash: TX_HASH_LOWER,
    from: EXPECTED_SENDER,
    to: CONTRACT,
    input: SETTLEMENT_CALLDATA,
    blockHash: BLOCK_HASH,
    blockNumber: 10n,
    ...overrides
  }
}

function fakeClient(overrides: Partial<ReceiptClient> = {}): ReceiptClient {
  return {
    getChainId: async () => 11155111,
    getTransactionReceipt: async () => clientReceipt(),
    getTransaction: async () => clientTransaction(),
    getBytecode: async () => BYTECODE,
    ...overrides
  }
}

function manifest(overrides: Partial<ProofManifest> = {}): ProofManifest {
  const base: ProofManifest = {
    schemaVersion: 1 as const,
    generatedAt: '2026-07-12T05:00:00.000Z',
    sourceEvidence: sourceEvidenceBindings(),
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

function sourceEvidenceBindings() {
  return {
    qvac: {
      path: 'proof/qvac-smoke.json',
      sha256: `0x${'11'.repeat(32)}`,
      verifiedAt: VERIFIED_AT
    },
    pears: {
      path: 'proof/pears-convergence.json',
      sha256: `0x${'22'.repeat(32)}`,
      verifiedAt: VERIFIED_AT
    },
    wdk: {
      path: 'proof/wdk-smoke.json',
      sha256: `0x${'33'.repeat(32)}`,
      verifiedAt: VERIFIED_AT
    },
    sepolia: {
      path: 'artifacts/sepolia-golden-flow.json',
      sha256: `0x${'44'.repeat(32)}`,
      verifiedAt: VERIFIED_AT
    },
    tests: {
      path: 'proof/test-run.json',
      sha256: `0x${'55'.repeat(32)}`,
      verifiedAt: VERIFIED_AT
    }
  }
}

function liveReportFixtureId(overrides: Record<string, unknown> = {}): MatchReport {
  return {
    version: 1 as const,
    fixture: {
      fixtureId: LIVE_FIXTURE_ID,
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      organizerPublicKey: 'organizer-public',
      refereePublicKey: 'referee-public',
      homeCaptainPublicKey: 'home-public',
      awayCaptainPublicKey: 'away-public',
      refereeFeeUnits: '42'
    },
    score: { home: 1, away: 0 },
    events: [
      {
        eventId: 'event-1',
        fixtureId: LIVE_FIXTURE_ID,
        writerPublicKey: 'organizer-public',
        writerRole: 'organizer',
        lamportTime: 1,
        previousEventHash: null,
        createdAt: '2026-07-12T05:00:00.000Z',
        signature: 'organizer-signature',
        eventType: 'fixtureCreated',
        payload: { configurationHash: CODE_HASH }
      },
      {
        eventId: 'event-2',
        fixtureId: LIVE_FIXTURE_ID,
        writerPublicKey: 'referee-public',
        writerRole: 'referee',
        lamportTime: 2,
        previousEventHash: CODE_HASH,
        createdAt: '2026-07-12T05:01:00.000Z',
        signature: 'referee-signature',
        eventType: 'goal',
        payload: { minute: 12, side: 'home', scorer: 'Alex' }
      },
      {
        eventId: 'event-3',
        fixtureId: LIVE_FIXTURE_ID,
        writerPublicKey: 'referee-public',
        writerRole: 'referee',
        lamportTime: 3,
        previousEventHash: TX_HASH_LOWER,
        createdAt: '2026-07-12T05:02:00.000Z',
        signature: 'referee-signature-2',
        eventType: 'fullTime',
        payload: { minute: 90 }
      }
    ],
    ...overrides
  } as MatchReport
}

function liveFixture(overrides: Record<string, unknown> = {}) {
  const report = liveReportFixtureId()
  return {
    fixtureId: LIVE_FIXTURE_ID,
    report,
    reportHash: computeReportHash(report),
    convergenceHash: CONVERGENCE_HASH,
    peerAcknowledgments: [
      { writerKey: ORGANIZER_WRITER_KEY, convergenceHash: CONVERGENCE_HASH },
      { writerKey: REFEREE_WRITER_KEY, convergenceHash: CONVERGENCE_HASH }
    ],
    ...overrides
  }
}

function fixtureConfigurationHash(report: MatchReport = liveReportFixtureId()): `0x${string}` {
  const fixture = FixtureSchema.parse({
    ...report.fixture,
    refereeFeeUnits: BigInt(report.fixture.refereeFeeUnits)
  })
  return computeFixtureConfigurationHash(fixture)
}

function verifiedSettlementReceipt(overrides: Record<string, unknown> = {}) {
  return {
    ...evidence({
      txHash: `0x${'e5'.repeat(32)}`,
      verificationStatus: 'verified',
      transactionStatus: 'success'
    }),
    fixtureId: LIVE_FIXTURE_ID,
    reportHash: computeReportHash(liveReportFixtureId()),
    actionId: ACTION_ID,
    expectedSender: EXPECTED_SENDER,
    expectedCalldataHash: EXPECTED_CALLDATA_HASH,
    primaryRpcHost: PRIMARY_RPC_HOST,
    verificationRpcHost: VERIFICATION_RPC_HOST,
    ...overrides
  }
}

function proofBindingInput(): ProofBindingInput {
  return {
    liveFixture: liveFixture(),
    settlementActions: [{
      chainId: 11155111,
      runtimeCodeHash: CODE_HASH,
      expectedTokenAddress: TOKEN,
      evidence: {
        actionId: ACTION_ID,
        kind: 'settle',
        txHash: `0x${'e5'.repeat(32)}`,
        sender: EXPECTED_SENDER,
        destination: CONTRACT,
        calldataHash: EXPECTED_CALLDATA_HASH,
        nonce: 7n,
        gasLimit: 150_000n,
        maxFeePerGas: 2_000_000_000n,
        contractFixtureId: CONTRACT_FIXTURE_ID,
        fixtureConfigHash: fixtureConfigurationHash(),
        reportHash: computeReportHash(liveReportFixtureId()),
        blockHash: BLOCK_HASH,
        blockNumber: 8_888_888n,
        primaryRpcHost: PRIMARY_RPC_HOST,
        verificationRpcHost: VERIFICATION_RPC_HOST
      }
    }]
  }
}

function proofBindingAdapter(): (input: ProofBindingInput) => {
  readonly liveFixture: unknown
  readonly receipts: readonly ReceiptEvidence[]
} {
  const adapter = (proofApi as unknown as {
    readonly adaptProofBindings?: (input: ProofBindingInput) => {
      readonly liveFixture: unknown
      readonly receipts: readonly ReceiptEvidence[]
    }
  }).adaptProofBindings
  expect(adapter).toBeTypeOf('function')
  return adapter as NonNullable<typeof adapter>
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
      getTransactionReceipt: async () => clientReceipt({ blockNumber: null })
    })
    await expect(validateReceiptEvidence(client, evidence({ verificationStatus: 'verified' }))).resolves.toEqual({
      verified: false,
      reason: 'PENDING_RECEIPT'
    })
  })

  it('rejects a reverted receipt', async () => {
    const client = fakeClient({
      getTransactionReceipt: async () => clientReceipt({ status: 'reverted' })
    })
    await expect(validateReceiptEvidence(client, evidence({ verificationStatus: 'verified' }))).resolves.toEqual({
      verified: false,
      reason: 'REVERTED_RECEIPT'
    })
  })

  it('rejects a transaction sent to a different contract', async () => {
    const client = fakeClient({
      getTransactionReceipt: async () => clientReceipt({ to: OTHER_CONTRACT })
    })
    await expect(validateReceiptEvidence(client, evidence({ verificationStatus: 'verified' }))).resolves.toEqual({
      verified: false,
      reason: 'WRONG_CONTRACT'
    })
  })

  it('rejects a receipt for a different transaction hash', async () => {
    const client = fakeClient({
      getTransactionReceipt: async () => clientReceipt({
        transactionHash: `0x${'b2'.repeat(32)}`
      })
    })

    await expect(validateReceiptEvidence(client, evidence())).resolves.toEqual({
      verified: false,
      reason: 'RECEIPT_TRANSACTION_HASH_MISMATCH'
    })
  })

  it('rejects a receipt from a different block hash', async () => {
    const client = fakeClient({
      getTransactionReceipt: async () => clientReceipt({ blockHash: `0x${'b3'.repeat(32)}` })
    })

    await expect(validateReceiptEvidence(client, evidence())).resolves.toEqual({
      verified: false,
      reason: 'RECEIPT_BLOCK_HASH_MISMATCH'
    })
  })

  it('rejects a receipt from a different block number', async () => {
    const client = fakeClient({
      getTransactionReceipt: async () => clientReceipt({ blockNumber: 11n })
    })

    await expect(validateReceiptEvidence(client, evidence())).resolves.toEqual({
      verified: false,
      reason: 'RECEIPT_BLOCK_NUMBER_MISMATCH'
    })
  })

  it.each([null, undefined])('rejects a missing settlement transaction for %s', async (transaction) => {
    const client = fakeClient({ getTransaction: async () => transaction })

    await expect(validateReceiptEvidence(client, evidence())).resolves.toEqual({
      verified: false,
      reason: 'TRANSACTION_NOT_FOUND'
    })
  })

  it('rejects a transaction response for a different hash', async () => {
    const client = fakeClient({
      getTransaction: async () => clientTransaction({ hash: `0x${'b4'.repeat(32)}` })
    })

    await expect(validateReceiptEvidence(client, evidence())).resolves.toEqual({
      verified: false,
      reason: 'TRANSACTION_HASH_MISMATCH'
    })
  })

  it('rejects a transaction body sent to a different contract', async () => {
    const client = fakeClient({
      getTransaction: async () => clientTransaction({ to: OTHER_CONTRACT })
    })

    await expect(validateReceiptEvidence(client, evidence())).resolves.toEqual({
      verified: false,
      reason: 'TRANSACTION_CONTRACT_MISMATCH'
    })
  })

  it('rejects a transaction body from a different block hash', async () => {
    const client = fakeClient({
      getTransaction: async () => clientTransaction({ blockHash: `0x${'b5'.repeat(32)}` })
    })

    await expect(validateReceiptEvidence(client, evidence())).resolves.toEqual({
      verified: false,
      reason: 'TRANSACTION_BLOCK_HASH_MISMATCH'
    })
  })

  it('rejects a transaction body from a different block number', async () => {
    const client = fakeClient({
      getTransaction: async () => clientTransaction({ blockNumber: 11n })
    })

    await expect(validateReceiptEvidence(client, evidence())).resolves.toEqual({
      verified: false,
      reason: 'TRANSACTION_BLOCK_NUMBER_MISMATCH'
    })
  })

  it('rejects a settlement transaction sent by a different account', async () => {
    const client = fakeClient({
      getTransaction: async () => clientTransaction({ from: OTHER_CONTRACT })
    })

    await expect(validateReceiptEvidence(client, evidence())).resolves.toEqual({
      verified: false,
      reason: 'WRONG_SENDER'
    })
  })

  it('rejects settlement calldata that does not match the expected calldata hash', async () => {
    const client = fakeClient({
      getTransaction: async () => clientTransaction({ input: '0xabcdef' })
    })

    await expect(validateReceiptEvidence(client, evidence())).resolves.toEqual({
      verified: false,
      reason: 'CALLDATA_HASH_MISMATCH'
    })
  })

  it('rejects malformed settlement calldata deterministically', async () => {
    const client = fakeClient({
      getTransaction: async () => clientTransaction({ input: '0x0' as never })
    })

    await expect(validateReceiptEvidence(client, evidence())).resolves.toEqual({
      verified: false,
      reason: 'CALLDATA_HASH_MISMATCH'
    })
  })

  it('rejects a missing expected settlement sender binding', async () => {
    const incomplete = { ...evidence() } as Record<string, unknown>
    delete incomplete['expectedSender']

    await expect(validateReceiptEvidence(
      fakeClient(),
      incomplete as unknown as ReceiptEvidence
    )).resolves.toEqual({ verified: false, reason: 'INVALID_SENDER_BINDING' })
  })

  it('rejects an invalid expected settlement calldata binding', async () => {
    await expect(validateReceiptEvidence(
      fakeClient(),
      evidence({ expectedCalldataHash: 'not-a-hash' })
    )).resolves.toEqual({ verified: false, reason: 'INVALID_CALLDATA_BINDING' })
  })

  it('rejects a missing expected settlement block-hash binding', async () => {
    const incomplete = { ...evidence() } as Record<string, unknown>
    delete incomplete['blockHash']

    await expect(validateReceiptEvidence(
      fakeClient(),
      incomplete as unknown as ReceiptEvidence
    )).resolves.toEqual({ verified: false, reason: 'INVALID_BLOCK_HASH_BINDING' })
  })

  it('rejects a noncanonical expected settlement block-number binding', async () => {
    await expect(validateReceiptEvidence(
      fakeClient(),
      evidence({ blockNumber: '010' })
    )).resolves.toEqual({ verified: false, reason: 'INVALID_BLOCK_NUMBER_BINDING' })
  })

  it('checks the created address for deployment receipts', async () => {
    const client = fakeClient({
      getTransactionReceipt: async () => clientReceipt({
        contractAddress: OTHER_CONTRACT,
        to: null
      })
    })
    await expect(validateReceiptEvidence(client, evidence({ kind: 'deployment', verificationStatus: 'verified' }))).resolves.toEqual({
      verified: false,
      reason: 'WRONG_CONTRACT'
    })
  })

  it('accepts a successful contract-creation receipt with a null destination', async () => {
    let transactionReads = 0
    const client = fakeClient({
      getTransactionReceipt: async () => clientReceipt({ contractAddress: CONTRACT, to: null }),
      getTransaction: async () => {
        transactionReads += 1
        throw new Error('deployment validation must not read a transaction body')
      }
    })
    await expect(validateReceiptEvidence(
      client,
      evidence({ kind: 'deployment', purpose: 'deployment' })
    )).resolves.toEqual({ verified: true, reason: 'VERIFIED' })
    expect(transactionReads).toBe(0)
  })

  it('rejects a deployment receipt that has a transaction destination', async () => {
    const client = fakeClient({
      getTransactionReceipt: async () => clientReceipt({
        contractAddress: CONTRACT,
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

  it.each(['settlement', 'deployment'] as const)(
    'anchors %s runtime bytecode reads to a canonical block hash',
    async (purpose) => {
      const bytecodeRequests: unknown[] = []
      const deployment = purpose === 'deployment'
      const client = fakeClient({
        getTransactionReceipt: async () => clientReceipt(deployment
          ? { contractAddress: CONTRACT, to: null }
          : {}),
        getBytecode: async (request) => {
          bytecodeRequests.push(request)
          return BYTECODE
        }
      })
      const blockNumberRequest: Parameters<ReceiptClient['getBytecode']>[0] = {
        address: CONTRACT,
        blockNumber: 10n
      }

      await expect(validateReceiptEvidence(
        client,
        evidence(deployment ? { kind: 'deployment', purpose: 'deployment' } : {})
      )).resolves.toEqual({ verified: true, reason: 'VERIFIED' })
      expect(bytecodeRequests).toEqual([{
        address: CONTRACT,
        blockHash: BLOCK_HASH,
        requireCanonical: true
      }])
      expect(blockNumberRequest.blockNumber).toBe(10n)
    }
  )

  it('maps client exceptions to a deterministic result without leaking error text', async () => {
    const client = fakeClient({ getChainId: async () => { throw new Error('https://user:password@rpc.invalid') } })
    await expect(validateReceiptEvidence(client, evidence({ verificationStatus: 'verified' }))).resolves.toEqual({
      verified: false,
      reason: 'CLIENT_ERROR'
    })
  })
})

describe('proof manifest truthfulness', () => {
  it('preserves immutable bindings to every backing evidence artifact', () => {
    const input = {
      ...manifest(),
      sourceEvidence: sourceEvidenceBindings()
    }

    expect(ProofManifestSchema.parse(input)).toMatchObject({
      sourceEvidence: sourceEvidenceBindings()
    })
  })

  it('keeps overall status partial until a verified settlement receipt is present', () => {
    const input = verifiedDeploymentManifest({
      qvac: { status: 'verified', sdkVersion: '1.2.3', modelId: 'local-model', evidenceHash: CODE_HASH },
      pears: { status: 'verified', hyperswarmVersion: '2.0.0', peerCount: 2, converged: true, reportHash: CODE_HASH }
    })

    expect(summarizeProof(input).status).toBe('partial')
  })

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
      pears: { status: 'verified', hyperswarmVersion: '2.0.0', peerCount: 2, converged: true, reportHash: CODE_HASH },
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
    const fixture = liveFixture()
    const input = manifest({
      receipts: [
        verifiedSettlementReceipt(),
        verifiedSettlementReceipt({ chainId: 1 })
      ] as never,
      pears: {
        status: 'verified',
        hyperswarmVersion: '2.0.0',
        peerCount: fixture.peerAcknowledgments.length,
        converged: true,
        reportHash: fixture.reportHash
      }
    }) as unknown as Record<string, unknown>
    input['liveFixture'] = fixture
    input['summary'] = summarizeProof(input)
    expect(() => ProofManifestSchema.parse(input)).not.toThrow()
    expect((input['summary'] as ProofManifest['summary']).totalReceipts).toBe(2)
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

  it('parses the checked-in manifest as verified component evidence with an honest partial overall status', () => {
    const manifestPath = fileURLToPath(new URL('../../../proof/manifest.json', import.meta.url))
    const raw = readFileSync(manifestPath, 'utf8')
    const parsed = ProofManifestSchema.parse(JSON.parse(raw))

    expect(parsed.receipts).toHaveLength(1)
    expect(parsed.summary.status).toBe('partial')
    expect(parsed.summary.verifiedReceipts).toBe(1)
    expect(parsed.publicCommit.status).toBe('verified')
    expect(parsed.qvac.status).toBe('verified')
    expect(parsed.pears.status).toBe('verified')
    expect(parsed.matchVault.status).toBe('verified')
    expect(parsed.liveFixture?.peerAcknowledgments).toHaveLength(2)
    expect(parsed.summary.liveProof).toEqual({ qvac: true, pears: true, sepoliaDeployment: true })
    expect(raw).not.toMatch(/(?:mnemonic|seed phrase|private key|invite secret)/i)
  })

  it('accepts a liveFixture proof binding and verified settlement receipt tied to it', () => {
    const fixture = liveFixture()
    const input = manifest({
      pears: {
        status: 'verified',
        hyperswarmVersion: '2.0.0',
        peerCount: fixture.peerAcknowledgments.length,
        converged: true,
        reportHash: fixture.reportHash
      },
      receipts: [verifiedSettlementReceipt()] as never
    }) as unknown as Record<string, unknown>
    input['liveFixture'] = fixture
    input['summary'] = summarizeProof(input)

    expect(() => ProofManifestSchema.parse(input)).not.toThrow()
  })

  it('preserves bounded accepted workflow event evidence separately from the canonical report', () => {
    const fixture = liveFixture({
      acceptedEventEvidence: [
        ...liveReportFixtureId().events,
        {
          eventId: 'acceptance-workflow',
          fixtureId: LIVE_FIXTURE_ID,
          writerPublicKey: 'home-public',
          writerRole: 'homeCaptain',
          lamportTime: 4,
          previousEventHash: TX_HASH_LOWER,
          createdAt: '2026-07-12T05:03:00.000Z',
          signature: 'captain-signature',
          eventType: 'reportAcceptance',
          payload: { reportHash: computeReportHash(liveReportFixtureId()) }
        }
      ]
    })
    const input = manifest() as unknown as Record<string, unknown>
    input['liveFixture'] = fixture
    input['summary'] = summarizeProof(input)

    const parsed = ProofManifestSchema.parse(input)
    const exported = exportPublicProof(input)

    expect(parsed.liveFixture?.report.events).toEqual(liveReportFixtureId().events)
    expect(parsed.liveFixture?.acceptedEventEvidence?.map((event) => event.eventId)).toContain('acceptance-workflow')
    expect(exported.liveFixture?.acceptedEventEvidence?.map((event) => event.eventId)).toContain('acceptance-workflow')
  })

  it('rejects a liveFixture whose fixtureId disagrees with the canonical report fixture', () => {
    const input = manifest() as unknown as Record<string, unknown>
    input['liveFixture'] = liveFixture({ fixtureId: 'fixture-other' })
    input['summary'] = summarizeProof(input)

    expect(() => ProofManifestSchema.parse(input)).toThrow(/fixture/i)
  })

  it('rejects a liveFixture whose report hash was not recomputed from the report', () => {
    const input = manifest() as unknown as Record<string, unknown>
    input['liveFixture'] = liveFixture({ reportHash: CODE_HASH })
    input['summary'] = summarizeProof(input)

    expect(() => ProofManifestSchema.parse(input)).toThrow(/report hash/i)
  })

  it('rejects a liveFixture report containing an event from another fixture', () => {
    const input = manifest() as unknown as Record<string, unknown>
    const report = liveReportFixtureId({
      events: [
        ...liveReportFixtureId().events.slice(0, 2),
        {
          ...liveReportFixtureId().events[2],
          fixtureId: 'fixture-other'
        }
      ]
    })
    input['liveFixture'] = liveFixture({
      report,
      reportHash: computeReportHash(report)
    })
    input['summary'] = summarizeProof(input)

    expect(() => ProofManifestSchema.parse(input)).toThrow(/fixture/i)
  })

  it('rejects peer acknowledgments for another convergence hash', () => {
    const input = manifest() as unknown as Record<string, unknown>
    input['liveFixture'] = liveFixture({
      peerAcknowledgments: [
        { writerKey: ORGANIZER_WRITER_KEY, convergenceHash: CONVERGENCE_HASH },
        { writerKey: REFEREE_WRITER_KEY, convergenceHash: 'cc'.repeat(32) }
      ]
    })
    input['summary'] = summarizeProof(input)

    expect(() => ProofManifestSchema.parse(input)).toThrow(/convergence hash/i)
  })

  it('rejects extra liveFixture fields outside the public schema allowlist', () => {
    const input = manifest() as unknown as Record<string, unknown>
    input['liveFixture'] = { ...liveFixture(), peerAckCount: 2 }
    input['summary'] = summarizeProof(input)

    expect(() => ProofManifestSchema.parse(input)).toThrow(/unrecognized key|unknown/i)
  })

  it('rejects a verified settlement receipt that is not bound to a liveFixture', () => {
    const input = manifest({
      receipts: [verifiedSettlementReceipt()] as never
    }) as unknown as Record<string, unknown>
    input['summary'] = summarizeProof(input)

    expect(() => ProofManifestSchema.parse(input)).toThrow(/livefixture|fixture/i)
  })

  it('rejects a verified settlement receipt with a fixture mismatch', () => {
    const fixture = liveFixture()
    const input = manifest({
      receipts: [verifiedSettlementReceipt({ fixtureId: 'fixture-other' })] as never
    }) as unknown as Record<string, unknown>
    input['liveFixture'] = fixture
    input['summary'] = summarizeProof(input)

    expect(() => ProofManifestSchema.parse(input)).toThrow(/fixture/i)
  })

  it('rejects a verified settlement receipt with a case-only fixtureId mismatch', () => {
    const fixture = liveFixture()
    const input = manifest({
      receipts: [verifiedSettlementReceipt({ fixtureId: 'Fixture-live-1' })] as never
    }) as unknown as Record<string, unknown>
    input['liveFixture'] = fixture
    input['summary'] = summarizeProof(input)

    expect(() => ProofManifestSchema.parse(input)).toThrow(/fixture/i)
  })

  it('rejects a verified settlement receipt with a report hash mismatch', () => {
    const fixture = liveFixture()
    const input = manifest({
      receipts: [verifiedSettlementReceipt({ reportHash: CODE_HASH })] as never
    }) as unknown as Record<string, unknown>
    input['liveFixture'] = fixture
    input['summary'] = summarizeProof(input)

    expect(() => ProofManifestSchema.parse(input)).toThrow(/report hash/i)
  })

  it('rejects a verified settlement receipt that reuses one RPC host for both reads', () => {
    const fixture = liveFixture()
    const input = manifest({
      receipts: [verifiedSettlementReceipt({
        primaryRpcHost: PRIMARY_RPC_HOST,
        verificationRpcHost: PRIMARY_RPC_HOST.toUpperCase()
      })] as never
    }) as unknown as Record<string, unknown>
    input['liveFixture'] = fixture
    input['summary'] = {
      status: 'partial',
      totalReceipts: 1,
      verifiedReceipts: 1,
      failedReceipts: 0,
      pendingReceipts: 0,
      unavailableReceipts: 0,
      liveProof: { qvac: false, pears: false, sepoliaDeployment: false }
    }

    expect(() => ProofManifestSchema.parse(input)).toThrow(/rpc host|independent/i)
  })

  it('allows a pending settlement receipt without verified-only binding fields', () => {
    const receipt = {
      kind: 'transaction',
      purpose: 'settlement',
      verificationStatus: 'pending',
      transactionStatus: 'pending',
      chainId: 11155111,
      txHash: `0x${'f6'.repeat(32)}`,
      expectedContractAddress: CONTRACT,
      runtimeCodeHash: CODE_HASH
    } as ReceiptEvidence
    const input = manifest({ receipts: [receipt] })
    input.summary = summarizeProof(input)

    expect(() => ProofManifestSchema.parse(input)).not.toThrow()
  })

  it('rejects unsafe public content on direct proof manifest parse', () => {
    const input = manifest({
      tests: {
        status: 'verified',
        command: 'npm test -- leaked api key marker',
        completedAt: VERIFIED_AT,
        passed: 1,
        failed: 0,
        skipped: 0
      }
    })

    expect(() => ProofManifestSchema.parse(input)).toThrow(/unsafe public proof/i)
  })

  it('rejects unsafe public content on direct liveFixture parse', () => {
    const report = liveReportFixtureId({
      fixture: {
        ...liveReportFixtureId().fixture,
        homeTeamName: '/Users/example/private-proof'
      }
    })

    expect(() => LiveFixtureSchema.parse(liveFixture({
      report,
      reportHash: computeReportHash(report)
    }))).toThrow(/unsafe public proof/i)
  })

  it('rejects an adversarial liveFixture report with too many raw events before domain parsing', () => {
    const events = Array.from({ length: 100_000 }, () => ({
      eventId: 'event-overflow',
      fixtureId: LIVE_FIXTURE_ID,
      writerPublicKey: 'organizer-public',
      writerRole: 'organizer',
      lamportTime: 1,
      previousEventHash: null,
      createdAt: VERIFIED_AT,
      signature: 'sig',
      eventType: 'fixtureCreated',
      payload: { configurationHash: CODE_HASH }
    }))
    const originalGetOwnPropertyDescriptors = Object.getOwnPropertyDescriptors.bind(Object)
    let guardedDescriptorBagCalls = 0
    const descriptorSpy = vi.spyOn(Object, 'getOwnPropertyDescriptors').mockImplementation((value) => {
      if (value === events) {
        guardedDescriptorBagCalls += 1
        throw new Error('descriptor bag allocation must occur after the event-count bound')
      }
      return originalGetOwnPropertyDescriptors(value)
    })

    try {
      expect(() => LiveFixtureSchema.parse({
        fixtureId: LIVE_FIXTURE_ID,
        report: {
          version: 1,
          fixture: liveReportFixtureId().fixture,
          score: { home: 1, away: 0 },
          events
        },
        reportHash: CODE_HASH,
        convergenceHash: CONVERGENCE_HASH,
        peerAcknowledgments: [
          { writerKey: ORGANIZER_WRITER_KEY, convergenceHash: CONVERGENCE_HASH },
          { writerKey: REFEREE_WRITER_KEY, convergenceHash: CONVERGENCE_HASH }
        ]
      })).toThrow(/event count/i)
      expect(guardedDescriptorBagCalls).toBe(0)
    } finally {
      descriptorSpy.mockRestore()
    }
  })

  it('rejects an adversarial liveFixture report with an oversized raw string', () => {
    expect(() => LiveFixtureSchema.parse({
      fixtureId: LIVE_FIXTURE_ID,
      report: {
        version: 1,
        fixture: {
          ...liveReportFixtureId().fixture,
          homeTeamName: 'A'.repeat(513)
        },
        score: { home: 1, away: 0 },
        events: []
      },
      reportHash: CODE_HASH,
      convergenceHash: CONVERGENCE_HASH,
      peerAcknowledgments: [
        { writerKey: ORGANIZER_WRITER_KEY, convergenceHash: CONVERGENCE_HASH }
      ]
    })).toThrow(/string/i)
  })

  it('rejects an adversarial liveFixture report with over-deep raw structure', () => {
    const nestedEvents: unknown[] = []
    let cursor = nestedEvents
    for (let index = 0; index < 16; index += 1) {
      const next: unknown[] = []
      cursor.push(next)
      cursor = next
    }

    expect(() => LiveFixtureSchema.parse({
      fixtureId: LIVE_FIXTURE_ID,
      report: {
        version: 1,
        fixture: liveReportFixtureId().fixture,
        score: { home: 1, away: 0 },
        events: nestedEvents
      },
      reportHash: CODE_HASH,
      convergenceHash: CONVERGENCE_HASH,
      peerAcknowledgments: [
        { writerKey: ORGANIZER_WRITER_KEY, convergenceHash: CONVERGENCE_HASH }
      ]
    })).toThrow(/depth|structure/i)
  })

  it('rejects accessor-backed liveFixture report fields without invoking the getter', () => {
    let reads = 0
    const fixture = { ...liveReportFixtureId().fixture }
    Object.defineProperty(fixture, 'homeTeamName', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1
        return `Home-${reads}`
      }
    })

    expect(() => LiveFixtureSchema.parse({
      fixtureId: LIVE_FIXTURE_ID,
      report: {
        version: 1,
        fixture,
        score: { home: 1, away: 0 },
        events: []
      },
      reportHash: CODE_HASH,
      convergenceHash: CONVERGENCE_HASH,
      peerAcknowledgments: [
        { writerKey: ORGANIZER_WRITER_KEY, convergenceHash: CONVERGENCE_HASH }
      ]
    })).toThrow(/accessor|getter/i)
    expect(reads).toBe(0)
  })

  it('rejects accessor-backed event array entries without invoking the getter', () => {
    let reads = 0
    const baseEvent = liveReportFixtureId().events[0]
    const events = [baseEvent]
    Object.defineProperty(events, 0, {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1
        return {
          ...baseEvent,
          eventId: `event-${reads}`
        }
      }
    })

    expect(() => LiveFixtureSchema.parse({
      fixtureId: LIVE_FIXTURE_ID,
      report: {
        version: 1,
        fixture: liveReportFixtureId().fixture,
        score: { home: 1, away: 0 },
        events
      },
      reportHash: CODE_HASH,
      convergenceHash: CONVERGENCE_HASH,
      peerAcknowledgments: [
        { writerKey: ORGANIZER_WRITER_KEY, convergenceHash: CONVERGENCE_HASH }
      ]
    })).toThrow(/accessor|getter|array/i)
    expect(reads).toBe(0)
  })

  it('rejects a lone-surrogate-heavy liveFixture snapshot when the true encoded size exceeds the bound', () => {
    const fixture = { ...liveReportFixtureId().fixture } as Record<string, unknown>
    for (let index = 0; index < 400; index += 1) {
      fixture[`${'\uD800'.repeat(40)}${index}`] = 'x'
    }

    expect(() => LiveFixtureSchema.parse({
      fixtureId: LIVE_FIXTURE_ID,
      report: {
        version: 1,
        fixture,
        score: { home: 1, away: 0 },
        events: []
      },
      reportHash: CODE_HASH,
      convergenceHash: CONVERGENCE_HASH,
      peerAcknowledgments: [
        { writerKey: ORGANIZER_WRITER_KEY, convergenceHash: CONVERGENCE_HASH }
      ]
    })).toThrow(/encoded size/i)
  })

  it('rejects symbol-keyed liveFixture report objects', () => {
    const fixture = { ...liveReportFixtureId().fixture } as Record<string | symbol, unknown>
    fixture[Symbol('shadow')] = 'hidden'

    expect(() => LiveFixtureSchema.parse({
      fixtureId: LIVE_FIXTURE_ID,
      report: {
        version: 1,
        fixture,
        score: { home: 1, away: 0 },
        events: []
      },
      reportHash: CODE_HASH,
      convergenceHash: CONVERGENCE_HASH,
      peerAcknowledgments: [
        { writerKey: ORGANIZER_WRITER_KEY, convergenceHash: CONVERGENCE_HASH }
      ]
    })).toThrow(/symbol/i)
  })

  it('rejects non-enumerable liveFixture report properties', () => {
    const fixture = { ...liveReportFixtureId().fixture }
    Object.defineProperty(fixture, 'shadow', {
      value: 'hidden',
      enumerable: false,
      configurable: true,
      writable: true
    })

    expect(() => LiveFixtureSchema.parse({
      fixtureId: LIVE_FIXTURE_ID,
      report: {
        version: 1,
        fixture,
        score: { home: 1, away: 0 },
        events: []
      },
      reportHash: CODE_HASH,
      convergenceHash: CONVERGENCE_HASH,
      peerAcknowledgments: [
        { writerKey: ORGANIZER_WRITER_KEY, convergenceHash: CONVERGENCE_HASH }
      ]
    })).toThrow(/non-enumerable/i)
  })

  it('rejects custom-prototype liveFixture report objects', () => {
    const fixture = Object.assign(Object.create({ inherited: true }) as Record<string, unknown>, liveReportFixtureId().fixture)

    expect(() => LiveFixtureSchema.parse({
      fixtureId: LIVE_FIXTURE_ID,
      report: {
        version: 1,
        fixture,
        score: { home: 1, away: 0 },
        events: []
      },
      reportHash: CODE_HASH,
      convergenceHash: CONVERGENCE_HASH,
      peerAcknowledgments: [
        { writerKey: ORGANIZER_WRITER_KEY, convergenceHash: CONVERGENCE_HASH }
      ]
    })).toThrow(/prototype/i)
  })

  it.each(['object', 'array'] as const)(
    'rejects a Proxy-backed liveFixture report %s before invoking any trap',
    (kind) => {
      let trapCalls = 0
      const trap = () => {
        trapCalls += 1
        throw new Error('Proxy trap must not run')
      }
      const handler: ProxyHandler<object> = {
        get: trap,
        getOwnPropertyDescriptor: trap,
        getPrototypeOf: trap,
        has: trap,
        ownKeys: trap
      }
      const baseReport = liveReportFixtureId()
      const report = kind === 'object'
        ? new Proxy(baseReport, handler)
        : {
            ...baseReport,
            events: new Proxy([...baseReport.events], handler)
          }

      expect(() => LiveFixtureSchema.parse(liveFixture({
        report,
        reportHash: CODE_HASH
      }))).toThrow(/proxy/i)
      expect(trapCalls).toBe(0)
    }
  )

  it('rejects an own __proto__ field before it can supply inherited report data', () => {
    const cleanReport = liveReportFixtureId()
    const fixture = { ...cleanReport.fixture } as Record<string, unknown>
    delete fixture['homeTeamName']
    Object.defineProperty(fixture, '__proto__', {
      value: { homeTeamName: cleanReport.fixture.homeTeamName },
      enumerable: true,
      configurable: true,
      writable: true
    })
    const report = { ...cleanReport, fixture } as unknown as MatchReport

    expect(() => LiveFixtureSchema.parse(liveFixture({
      report,
      reportHash: computeReportHash(cleanReport)
    }))).toThrow(/special property/i)
  })

  it.each(['constructor', 'prototype'])(
    'rejects the special report property %s deterministically',
    (key) => {
      const report = liveReportFixtureId() as unknown as Record<string, unknown>
      Object.defineProperty(report, key, {
        value: { inherited: true },
        enumerable: true,
        configurable: true,
        writable: true
      })

      expect(() => LiveFixtureSchema.parse(liveFixture({
        report,
        reportHash: CODE_HASH
      }))).toThrow(/special property/i)
    }
  )
})

describe('proof producer binding adapter', () => {
  it('accepts exact PAY_REFEREE resolution evidence as settlement-purpose proof', () => {
    const input = proofBindingInput()
    const settleEvidence = input.settlementActions[0]!.evidence
    input.settlementActions[0] = {
      ...input.settlementActions[0]!,
      evidence: {
        ...settleEvidence,
        kind: 'resolveDispute',
        outcome: 'PAY_REFEREE',
        reasonHash: `0x${'99'.repeat(32)}`
      }
    }

    expect(proofBindingAdapter()(input).receipts).toEqual([
      expect.objectContaining({
        purpose: 'settlement',
        txHash: settleEvidence.txHash,
        reportHash: settleEvidence.reportHash,
        expectedSender: settleEvidence.sender,
        expectedCalldataHash: settleEvidence.calldataHash
      })
    ])
  })

  it('projects exact REFUND_ORGANIZER resolution evidence as refund-purpose proof', () => {
    const input = proofBindingInput()
    const base = input.settlementActions[0]!.evidence
    input.settlementActions[0] = {
      ...input.settlementActions[0]!,
      evidence: {
        ...base,
        kind: 'resolveDispute',
        outcome: 'REFUND_ORGANIZER',
        reasonHash: `0x${'9a'.repeat(32)}`
      }
    }

    expect(proofBindingAdapter()(input).receipts).toEqual([
      expect.objectContaining({
        kind: 'transaction',
        purpose: 'refund',
        verificationStatus: 'verified',
        txHash: base.txHash,
        reportHash: base.reportHash,
        expectedSender: base.sender,
        expectedCalldataHash: base.calldataHash
      })
    ])
  })

  it('derives verified settlement receipt bindings from canonical fixture and wallet evidence', () => {
    const input = proofBindingInput()

    expect(proofBindingAdapter()(input)).toEqual({
      liveFixture: input.liveFixture,
      receipts: [{
        kind: 'transaction',
        purpose: 'settlement',
        verificationStatus: 'verified',
        transactionStatus: 'success',
        chainId: 11155111,
        txHash: input.settlementActions[0]?.evidence.txHash,
        expectedContractAddress: input.settlementActions[0]?.evidence.destination,
        expectedTokenAddress: TOKEN,
        runtimeCodeHash: CODE_HASH,
        fixtureId: input.liveFixture.fixtureId,
        contractFixtureId: CONTRACT_FIXTURE_ID,
        fixtureConfigHash: fixtureConfigurationHash(),
        reportHash: input.settlementActions[0]?.evidence.reportHash,
        blockHash: BLOCK_HASH,
        blockNumber: '8888888',
        actionId: input.settlementActions[0]?.evidence.actionId,
        expectedSender: input.settlementActions[0]?.evidence.sender,
        expectedCalldataHash: input.settlementActions[0]?.evidence.calldataHash,
        primaryRpcHost: PRIMARY_RPC_HOST,
        verificationRpcHost: VERIFICATION_RPC_HOST
      }]
    })
  })

  it('rejects incomplete canonical live-fixture input', () => {
    const adapt = proofBindingAdapter()
    const input = proofBindingInput() as unknown as Record<string, unknown>
    const fixture = { ...(input['liveFixture'] as Record<string, unknown>) }
    delete fixture['report']
    input['liveFixture'] = fixture

    expect(() => adapt(input as unknown as ProofBindingInput)).toThrow()
  })

  it('rejects incomplete or extra wallet action evidence', () => {
    const adapt = proofBindingAdapter()
    const incomplete = proofBindingInput() as unknown as Record<string, unknown>
    const incompleteActions = incomplete['settlementActions'] as Array<Record<string, unknown>>
    const incompleteEvidence = { ...(incompleteActions[0]?.['evidence'] as Record<string, unknown>) }
    delete incompleteEvidence['calldataHash']
    incompleteActions[0] = { ...incompleteActions[0], evidence: incompleteEvidence }

    const extra = proofBindingInput() as unknown as Record<string, unknown>
    const extraActions = extra['settlementActions'] as Array<Record<string, unknown>>
    const extraEvidence = {
      ...(extraActions[0]?.['evidence'] as Record<string, unknown>),
      privateMaterial: 'must-not-pass'
    }
    extraActions[0] = { ...extraActions[0], evidence: extraEvidence }

    expect(() => adapt(incomplete as unknown as ProofBindingInput)).toThrow()
    expect(() => adapt(extra as unknown as ProofBindingInput)).toThrow()
  })

  it.each([
    'contractFixtureId',
    'fixtureConfigHash',
    'reportHash',
    'blockHash',
    'blockNumber'
  ])('requires wallet-supplied settlement evidence field %s', (field) => {
    const actionEvidence = {
      ...(proofBindingInput().settlementActions[0]?.evidence as unknown as Record<string, unknown>)
    }
    delete actionEvidence[field]

    const result = proofApi.VerifiedSettlementActionEvidenceSchema.safeParse(actionEvidence)
    expect(result.success).toBe(false)
    if (result.success) throw new Error('Expected incomplete wallet evidence to fail')
    expect(result.error.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: [field] })
    ]))
  })

  it.each([
    ['fixture configuration', 'fixtureConfigHash', `0x${'77'.repeat(32)}`],
    ['report', 'reportHash', `0x${'88'.repeat(32)}`]
  ])('rejects wallet evidence with a mismatched %s hash', (_label, field, value) => {
    const adapt = proofBindingAdapter()
    const input = proofBindingInput() as unknown as Record<string, unknown>
    const actions = input['settlementActions'] as Array<Record<string, unknown>>
    const action = actions[0] as Record<string, unknown>
    action['evidence'] = {
      ...(action['evidence'] as Record<string, unknown>),
      [field]: value
    }

    expect(() => adapt(input as unknown as ProofBindingInput)).toThrow(
      new RegExp(`wallet ${_label} hash must match live fixture`, 'i')
    )
  })

  it('rejects settlement evidence from fixture A paired with live fixture B', () => {
    const adapt = proofBindingAdapter()
    const input = proofBindingInput() as unknown as Record<string, unknown>
    const reportB = liveReportFixtureId({
      fixture: {
        ...liveReportFixtureId().fixture,
        homeTeamName: 'Different Home'
      }
    })
    input['liveFixture'] = liveFixture({
      report: reportB,
      reportHash: computeReportHash(reportB)
    })

    expect(() => adapt(input as unknown as ProofBindingInput)).toThrow(/fixture configuration|report hash/i)
  })

  it('rejects wallet evidence that labels one host as both observations', () => {
    const adapt = proofBindingAdapter()
    const input = proofBindingInput() as unknown as Record<string, unknown>
    const actions = input['settlementActions'] as Array<Record<string, unknown>>
    const action = actions[0] as Record<string, unknown>
    action['evidence'] = {
      ...(action['evidence'] as Record<string, unknown>),
      verificationRpcHost: PRIMARY_RPC_HOST
    }

    expect(() => adapt(input as unknown as ProofBindingInput)).toThrow(/distinct/i)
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
  function completeExportSource(): Record<string, unknown> {
    const fixture = liveFixture()
    const input = manifest({
      pears: {
        status: 'verified',
        hyperswarmVersion: '2.0.0',
        peerCount: fixture.peerAcknowledgments.length,
        converged: true,
        reportHash: fixture.reportHash
      },
      receipts: [verifiedSettlementReceipt()] as never,
      publicLinks: {
        repository: {
          status: 'verified',
          url: 'https://github.com/stetang98/matchseal',
          checkedAt: VERIFIED_AT
        }
      }
    }) as unknown as Record<string, unknown>
    input['liveFixture'] = fixture
    input['summary'] = summarizeProof(input)
    return input
  }

  function pendingReceiptAt(index: number): ReceiptEvidence {
    return {
      kind: 'transaction',
      purpose: 'settlement',
      verificationStatus: 'pending',
      transactionStatus: 'pending',
      chainId: 11155111,
      txHash: `0x${index.toString(16).padStart(64, '0')}`,
      expectedContractAddress: CONTRACT,
      runtimeCodeHash: CODE_HASH
    }
  }

  it('rejects a huge dense dependency array before allocating its descriptor bag', () => {
    const input = manifest() as unknown as Record<string, unknown>
    const dependencies = new Array(100_000).fill({
      status: 'verified',
      name: 'zod',
      version: '4.4.3',
      source: 'package-lock.json'
    })
    input['dependencies'] = dependencies
    const originalGetOwnPropertyDescriptors = Object.getOwnPropertyDescriptors.bind(Object)
    let guardedDescriptorBagCalls = 0
    const descriptorSpy = vi.spyOn(Object, 'getOwnPropertyDescriptors').mockImplementation((value) => {
      if (value === dependencies) {
        guardedDescriptorBagCalls += 1
        throw new Error('descriptor bag allocation must occur after the dependency bound')
      }
      return originalGetOwnPropertyDescriptors(value)
    })

    try {
      expect(() => exportPublicProof(input)).toThrow(/at most 32 dependencies/i)
      expect(guardedDescriptorBagCalls).toBe(0)
    } finally {
      descriptorSpy.mockRestore()
    }
  })

  it('aligns dependency projection and schema limits at 32 entries', () => {
    const dependencies = Array.from({ length: 33 }, (_, index) => ({
      status: 'verified' as const,
      name: `dependency-${index}`,
      version: '1.0.0',
      source: 'package-lock.json' as const
    }))
    const input = manifest({ dependencies })

    expect(() => exportPublicProof(input)).toThrow(/at most 32 dependencies/i)
    expect(() => ProofManifestSchema.parse(input)).toThrow(/32|too big/i)
  })

  it('aligns receipt projection and schema limits at 64 entries', () => {
    const receipts = Array.from({ length: 65 }, (_, index) => pendingReceiptAt(index + 1))
    const input = manifest({ receipts })
    input.summary = {
      status: 'pending',
      totalReceipts: receipts.length,
      verifiedReceipts: 0,
      failedReceipts: 0,
      pendingReceipts: receipts.length,
      unavailableReceipts: 0,
      liveProof: { qvac: false, pears: false, sepoliaDeployment: false }
    }

    expect(() => exportPublicProof(input)).toThrow(/at most 64 receipts/i)
    expect(() => ProofManifestSchema.parse(input)).toThrow(/64|too big/i)
  })

  it('enforces the four-peer projection bound before allocating descriptors', () => {
    const input = completeExportSource()
    const acknowledgments = Array.from({ length: 5 }, (_, index) => ({
      writerKey: index.toString(16).padStart(64, '0'),
      convergenceHash: CONVERGENCE_HASH
    }))
    const fixture = input['liveFixture'] as Record<string, unknown>
    fixture['peerAcknowledgments'] = acknowledgments
    const pears = input['pears'] as Record<string, unknown>
    pears['peerCount'] = acknowledgments.length
    const originalGetOwnPropertyDescriptors = Object.getOwnPropertyDescriptors.bind(Object)
    let guardedDescriptorBagCalls = 0
    const descriptorSpy = vi.spyOn(Object, 'getOwnPropertyDescriptors').mockImplementation((value) => {
      if (value === acknowledgments) {
        guardedDescriptorBagCalls += 1
        throw new Error('descriptor bag allocation must occur after the peer bound')
      }
      return originalGetOwnPropertyDescriptors(value)
    })

    try {
      expect(() => exportPublicProof(input)).toThrow(/at most 4 peer acknowledgments/i)
      expect(guardedDescriptorBagCalls).toBe(0)
      expect(() => ProofManifestSchema.parse(input)).toThrow(/4|too big/i)
    } finally {
      descriptorSpy.mockRestore()
    }
  })

  function replaceDataWithGetter(target: object, key: PropertyKey): () => number {
    const descriptor = Object.getOwnPropertyDescriptor(target, key)
    if (descriptor === undefined || !('value' in descriptor)) {
      throw new TypeError(`Expected an own data property for ${String(key)}`)
    }
    let reads = 0
    Object.defineProperty(target, key, {
      enumerable: descriptor.enumerable ?? false,
      configurable: true,
      get() {
        reads += 1
        return descriptor.value
      }
    })
    return () => reads
  }

  const getterCases: readonly [string, (input: Record<string, unknown>) => [object, PropertyKey]][] = [
    ['root manifest', (input) => [input, 'generatedAt']],
    ['status evidence', (input) => [input['publicCommit'] as object, 'status']],
    ['dependency array', (input) => [input['dependencies'] as object, 0]],
    ['dependency evidence', (input) => [(input['dependencies'] as object[])[0] as object, 'name']],
    ['test evidence', (input) => [input['tests'] as object, 'command']],
    ['QVAC evidence', (input) => [input['qvac'] as object, 'status']],
    ['Pears evidence', (input) => [input['pears'] as object, 'reportHash']],
    ['deployment evidence', (input) => [input['matchVault'] as object, 'status']],
    ['receipt array', (input) => [input['receipts'] as object, 0]],
    ['receipt evidence', (input) => [(input['receipts'] as object[])[0] as object, 'txHash']],
    ['public-links envelope', (input) => [input['publicLinks'] as object, 'repository']],
    ['public-link evidence', (input) => [
      (input['publicLinks'] as Record<string, object>)['repository'] as object,
      'url'
    ]],
    ['live-fixture envelope', (input) => [input['liveFixture'] as object, 'reportHash']],
    ['peer-acknowledgment array', (input) => [
      (input['liveFixture'] as Record<string, object>)['peerAcknowledgments'] as object,
      0
    ]],
    ['peer acknowledgment', (input) => [
      ((input['liveFixture'] as Record<string, object>)['peerAcknowledgments'] as object[])[0] as object,
      'writerKey'
    ]],
    ['summary envelope', (input) => [input['summary'] as object, 'status']],
    ['live-proof summary', (input) => [
      (input['summary'] as Record<string, object>)['liveProof'] as object,
      'pears'
    ]]
  ]

  it.each(getterCases)(
    'rejects an accessor-backed %s field without invoking its getter',
    (_name, locate) => {
      const input = completeExportSource()
      const [target, key] = locate(input)
      const reads = replaceDataWithGetter(target, key)
      let thrown: unknown

      try {
        exportPublicProof(input)
      } catch (error) {
        thrown = error
      }

      expect(reads()).toBe(0)
      expect(thrown).toBeInstanceOf(TypeError)
      expect(String(thrown)).toMatch(/accessor/i)
    }
  )

  it.each(['object', 'array'] as const)(
    'rejects a Proxy-backed export %s before invoking any trap',
    (kind) => {
      let trapCalls = 0
      const trap = () => {
        trapCalls += 1
        throw new Error('Proxy trap must not run')
      }
      const handler: ProxyHandler<object> = {
        get: trap,
        getOwnPropertyDescriptor: trap,
        getPrototypeOf: trap,
        has: trap,
        ownKeys: trap
      }
      const input = completeExportSource()
      const source = kind === 'object'
        ? new Proxy(input, handler)
        : {
            ...input,
            receipts: new Proxy(input['receipts'] as object[], handler)
          }

      expect(() => exportPublicProof(source)).toThrow(/proxy/i)
      expect(trapCalls).toBe(0)
    }
  )

  it('rejects inherited manifest envelopes instead of accepting prototype data', () => {
    const inherited = Object.create(completeExportSource()) as Record<string, unknown>

    expect(() => exportPublicProof(inherited)).toThrow(/prototype|own data/i)
  })

  it('rejects the old incomplete desktop production-shaped liveFixture source', () => {
    const oldProductionSource = {
      ...manifest(),
      liveFixture: {
        fixtureId: LIVE_FIXTURE_ID,
        convergenceHash: CONVERGENCE_HASH,
        peerAckCount: 2,
        converged: true,
        reportHash: computeReportHash(liveReportFixtureId())
      }
    }

    expect(() => exportPublicProof(oldProductionSource)).toThrow()
  })

  it('preserves a validated liveFixture binding section instead of dropping it', () => {
    const input = manifest() as unknown as Record<string, unknown>
    input['liveFixture'] = liveFixture()
    input['summary'] = summarizeProof(input)

    expect(exportPublicProof(input)).toMatchObject({
      ...manifest(),
      liveFixture: liveFixture()
    })
  })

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
      liveFixture: {
        ...liveFixture(),
        rawSnapshot: { private: 'nope' }
      },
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
      },
      liveFixture: liveFixture()
    }))
    expect(JSON.stringify(output)).not.toMatch(/privateKey|inviteSecret|apiKey|mnemonic|rawModelPrompt|localFilePath|attachments|rawSnapshot|MATCHSEAL_FAKE_SECRET_VALUE|private attachment/i)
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

  it('rejects unsafe liveFixture content even inside allowlisted report fields', () => {
    const report = liveReportFixtureId({
      fixture: {
        ...liveReportFixtureId().fixture,
        homeTeamName: '/Users/example/private-proof'
      }
    })
    const input = manifest() as unknown as Record<string, unknown>
    input['liveFixture'] = liveFixture({
      report,
      reportHash: computeReportHash(report)
    })
    input['summary'] = summarizeProof(input)

    expect(() => exportPublicProof(input)).toThrow(/unsafe public proof/i)
  })
})

function deploymentReceipt(overrides: Partial<ReceiptEvidence> = {}): ReceiptEvidence {
  const base = evidence({
    kind: 'deployment',
    purpose: 'deployment',
    verificationStatus: 'verified',
    transactionStatus: 'success',
    expectedTokenAddress: TOKEN,
  })
  delete (base as Record<string, unknown>)['fixtureId']
  delete (base as Record<string, unknown>)['contractFixtureId']
  delete (base as Record<string, unknown>)['fixtureConfigHash']
  delete (base as Record<string, unknown>)['reportHash']
  delete (base as Record<string, unknown>)['actionId']
  delete (base as Record<string, unknown>)['expectedSender']
  delete (base as Record<string, unknown>)['expectedCalldataHash']
  delete (base as Record<string, unknown>)['primaryRpcHost']
  delete (base as Record<string, unknown>)['verificationRpcHost']
  return { ...base, ...overrides }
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

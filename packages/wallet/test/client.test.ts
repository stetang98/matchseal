import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it, vi } from 'vitest'
import { encodeFunctionData, keccak256, type Address, type Hex } from 'viem'

import {
  MatchSealWallet,
  WalletError,
  encodeVaultAction,
  snapshotVaultAction,
  validateWalletConfig,
  type MatchSealWalletConfig,
  type PublicReceipt,
  type ReadClient,
  type VaultAction,
  type WdkAccount,
  type WdkRuntime
} from '../src/index.js'
import vaultArtifact from '../src/generated/MatchVault.json' with { type: 'json' }

const A = {
  account: '0x1000000000000000000000000000000000000001',
  vault: '0x2000000000000000000000000000000000000002',
  asset: '0x3000000000000000000000000000000000000003',
  organizer: '0x4000000000000000000000000000000000000004',
  referee: '0x5000000000000000000000000000000000000005',
  home: '0x1000000000000000000000000000000000000001',
  away: '0x6000000000000000000000000000000000000006'
} as const satisfies Record<string, Address>

const H = {
  runtime: `0x${'11'.repeat(32)}`,
  fixture: `0x${'22'.repeat(32)}`,
  fixtureConfig: `0x${'33'.repeat(32)}`,
  report: `0x${'44'.repeat(32)}`,
  reason: `0x${'55'.repeat(32)}`,
  signature: `0x${'66'.repeat(65)}`,
  transaction: `0x${'77'.repeat(32)}`,
  evidence: `0x${'88'.repeat(32)}`
} as const satisfies Record<string, Hex>

const now = 2_000_000_000n
const MAX_UINT256 = (2n ** 256n) - 1n

function config(overrides: Partial<MatchSealWalletConfig> = {}): MatchSealWalletConfig {
  return {
    chainId: 11_155_111,
    rpcUrl: 'https://rpc.sepolia.example/v1',
    verificationRpcUrl: 'https://verify.sepolia.example/v1',
    vaultAddress: A.vault,
    assetAddress: A.asset,
    expectedRuntimeHash: H.runtime,
    organizer: A.organizer,
    referee: A.referee,
    homeCaptain: A.home,
    awayCaptain: A.away,
    fixtureId: H.fixture,
    fixtureConfigHash: H.fixtureConfig,
    fee: 1_000_000n,
    disputeDeadline: now + 3_600n,
    resolutionDeadline: now + 7_200n,
    maxFeePerGas: 50_000_000_000n,
    maxTotalFee: 5_000_000_000_000_000n,
    recoveryWords: 'provided only by the caller at runtime',
    ...overrides
  }
}

interface Harness {
  readonly account: WdkAccount
  readonly runtime: WdkRuntime
  readonly reader: ReadClient
  readonly calls: {
    sign: ReturnType<typeof vi.fn>
    verify: ReturnType<typeof vi.fn>
    quote: ReturnType<typeof vi.fn>
    approve: ReturnType<typeof vi.fn>
    send: ReturnType<typeof vi.fn>
    wdkReceipt: ReturnType<typeof vi.fn>
    publicReceipt: ReturnType<typeof vi.fn>
    dispose: ReturnType<typeof vi.fn>
  }
}

function harness(overrides: {
  readonly accountAddress?: Address
  readonly chainId?: number
  readonly code?: Hex
  readonly quoteFee?: bigint
  readonly send?: () => Promise<{ readonly hash: Hex; readonly fee: bigint }>
  readonly wdkReceipt?: unknown
  readonly publicReceipt?: PublicReceipt | null
  readonly transaction?: Record<string, unknown> | null
  readonly reads?: Partial<Record<string, unknown>>
} = {}): Harness {
  const accountAddress = overrides.accountAddress ?? A.account
  const sign = vi.fn(async () => H.signature)
  const verify = vi.fn(async () => true)
  const quote = vi.fn(async () => ({ fee: overrides.quoteFee ?? 21_000n }))
  const approve = vi.fn(async () => ({ hash: H.transaction, fee: 21_000n }))
  const send = vi.fn(overrides.send ?? (async () => ({ hash: H.transaction, fee: 21_000n })))
  const wdkReceipt = vi.fn(async () => overrides.wdkReceipt ?? null)
  const publicReceipt = vi.fn(async () => overrides.publicReceipt ?? null)
  const dispose = vi.fn()

  const values: Record<string, unknown> = {
    token: A.asset,
    organizer: A.organizer,
    referee: A.referee,
    homeCaptain: A.home,
    awayCaptain: A.away,
    fixtureId: H.fixture,
    fixtureConfigHash: H.fixtureConfig,
    fee: 1_000_000n,
    disputeDeadline: now + 3_600n,
    resolutionDeadline: now + 7_200n,
    proposedReportHash: H.report,
    nonces: 4n,
    ...overrides.reads
  }

  const account: WdkAccount = {
    getAddress: vi.fn(async () => accountAddress),
    signTypedData: sign,
    verifyTypedData: verify,
    getBalance: vi.fn(async () => 123n),
    getTokenBalance: vi.fn(async () => 456n),
    quoteSendTransaction: quote,
    approve,
    sendTransaction: send,
    getTransactionReceipt: wdkReceipt
  }
  const runtime: WdkRuntime = { dispose, getFeeRates: vi.fn(async () => ({ normal: 10n, fast: 20n })) }
  const reader: ReadClient = {
    getChainId: vi.fn(async () => overrides.chainId ?? 11_155_111),
    getCode: vi.fn(async () => overrides.code ?? (`0x6001` as Hex)),
    readContract: vi.fn(async ({ functionName }) => values[functionName]),
    estimateGas: vi.fn(async () => 1_000n),
    getPendingTransactionCount: vi.fn(async () => 0n),
    getLatestTransactionCount: vi.fn(async () => 0n),
    getLatestBlockTimestamp: vi.fn(async () => now),
    getBlockNumber: vi.fn(async () => 12n),
    getBlock: vi.fn(async ({ blockNumber }) => ({ hash: H.transaction, number: blockNumber })),
    getBlockTransactions: vi.fn(async ({ blockNumber }) => ({
      hash: H.transaction,
      number: blockNumber,
      transactions: []
    })),
    getTransactionReceipt: publicReceipt,
    getTransaction: vi.fn(async () => overrides.transaction ?? null)
  }
  return {
    account,
    runtime,
    reader,
    calls: { sign, verify, quote, approve, send, wdkReceipt, publicReceipt, dispose }
  }
}

async function wallet(
  h: Harness,
  overrides: Partial<MatchSealWalletConfig> = {},
  recovered: Address = A.account
): Promise<MatchSealWallet> {
  const candidate = config({ expectedRuntimeHash: keccak256('0x6001'), ...overrides })
  return MatchSealWallet.create(candidate, {
    createWdk: async () => ({ runtime: h.runtime, account: h.account }),
    createReadClient: () => h.reader,
    createPrimaryReadClient: () => h.reader,
    recoverTypedDataAddress: vi.fn(async () => recovered),
    now: () => now
  })
}

function approval(overrides: Record<string, unknown> = {}) {
  return {
    captain: 'home' as const,
    chainId: 11_155_111n,
    verifyingContract: A.vault,
    fixtureId: H.fixture,
    reportHash: H.report,
    action: 'ACCEPT_REPORT' as const,
    nonce: 4n,
    deadline: now + 1_800n,
    ...overrides
  }
}

describe('configuration and lifecycle', () => {
  it.each([
    [{ chainId: 1 }, 'UNSUPPORTED_NETWORK'],
    [{ rpcUrl: 'http://rpc.example' }, 'UNSAFE_RPC_URL'],
    [{ rpcUrl: 'https://name:pass@rpc.example' }, 'UNSAFE_RPC_URL'],
    [{ rpcUrl: 'https://rpc.example/#fragment' }, 'UNSAFE_RPC_URL'],
    [{ rpcUrl: `https://rpc.example/?${['api', 'Key'].join('')}=value` }, 'UNSAFE_RPC_URL'],
    [{ verificationRpcUrl: 'ws://rpc.example' }, 'UNSAFE_RPC_URL'],
    [{ verificationRpcUrl: 'https://rpc.sepolia.example/v1' }, 'INVALID_CONFIG'],
    [{ vaultAddress: `0x${'00'.repeat(20)}` }, 'INVALID_CONFIG'],
    [{ expectedRuntimeHash: '0x1234' }, 'INVALID_CONFIG'],
    [{ expectedRuntimeHash: `0x${'00'.repeat(32)}` }, 'INVALID_CONFIG'],
    [{ fixtureId: `0x${'00'.repeat(32)}` }, 'INVALID_CONFIG'],
    [{ fee: 1 }, 'INVALID_UNITS']
  ])('rejects invalid config %#', (override, code) => {
    expect(() => validateWalletConfig(config(override as Partial<MatchSealWalletConfig>))).toThrowError(
      expect.objectContaining({ code })
    )
  })

  it('normalizes trailing DNS dots before comparing RPC host independence', () => {
    expect(() => validateWalletConfig(config({
      rpcUrl: 'https://RPC.SEPOLIA.EXAMPLE./v1',
      verificationRpcUrl: 'https://rpc.sepolia.example/v2'
    }))).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }))

    expect(validateWalletConfig(config({
      rpcUrl: 'https://rpc.sepolia.example./v1',
      verificationRpcUrl: 'https://verify.sepolia.example./v1'
    }))).toMatchObject({
      rpcUrl: 'https://rpc.sepolia.example./v1',
      verificationRpcUrl: 'https://verify.sepolia.example./v1'
    })
  })

  it('defaults confirmation depth to 12 blocks and rejects unsafe depth values', () => {
    expect(validateWalletConfig(config())).toMatchObject({ confirmationDepth: 12 })
    expect(validateWalletConfig(config({ confirmationDepth: 1 }))).toMatchObject({ confirmationDepth: 1 })
    expect(validateWalletConfig(config({ confirmationDepth: 64 }))).toMatchObject({ confirmationDepth: 64 })
    for (const confirmationDepth of [0, -1, 1.5, 65, Number.NaN]) {
      expect(() => validateWalletConfig(config({ confirmationDepth })))
        .toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }))
    }
  })

  it('rejects configured ABI uint values above MAX_UINT256', () => {
    expect(() => validateWalletConfig(config({ disputeDeadline: MAX_UINT256 + 1n })))
      .toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }))
    expect(() => validateWalletConfig(config({ resolutionDeadline: MAX_UINT256 + 1n })))
      .toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }))
  })

  it('disposes a partially-created WDK after account setup fails', async () => {
    const dispose = vi.fn()
    await expect(MatchSealWallet.create(config(), {
      createWdk: async () => {
        throw Object.assign(new Error('rpc https://rpc.example/?key=secret'), {
          partialRuntime: { dispose, getFeeRates: vi.fn() }
        })
      },
      createReadClient: () => harness().reader,
      createPrimaryReadClient: () => harness().reader,
      recoverTypedDataAddress: vi.fn(),
      now: () => now
    })).rejects.toMatchObject({ code: 'INITIALIZATION_FAILED' })
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('redacts status and errors, closes idempotently, and blocks use after close', async () => {
    const h = harness()
    const subject = await wallet(h)
    expect(subject.status()).toEqual({
      chain: 'sepolia',
      endpointHost: 'rpc.sepolia.example',
      address: A.account,
      readiness: 'ready',
      lastTransaction: null
    })
    expect(JSON.stringify(subject.status())).not.toContain('provided only')
    await subject.close()
    await subject.dispose()
    expect(h.calls.dispose).toHaveBeenCalledOnce()
    await expect(subject.readBalance()).rejects.toMatchObject({ code: 'WALLET_CLOSED' })
  })

  it('exposes verified RPC, vault, and exact allowance readiness separately from local status', async () => {
    const h = harness({ reads: { allowance: 1_000_000n } })
    const subject = await wallet(h, { fee: 1_000_000n })

    await expect(subject.verifyReadiness()).resolves.toEqual({
      chain: 'sepolia',
      endpointHost: 'rpc.sepolia.example',
      verificationEndpointHost: 'verify.sepolia.example',
      address: A.account,
      readiness: 'ready',
      allowance: {
        owner: A.account,
        spender: A.vault,
        token: A.asset,
        amount: 1_000_000n,
        required: 1_000_000n,
        exact: true,
        sufficient: true
      }
    })
    expect(h.reader.getChainId).toHaveBeenCalled()
    expect(h.reader.getCode).toHaveBeenCalledWith({ address: A.vault })
    expect(h.reader.readContract).toHaveBeenCalledWith(expect.objectContaining({
      address: A.asset,
      functionName: 'allowance',
      args: [A.account, A.vault]
    }))
  })

  it('fails verified readiness when vault configuration cannot be proven', async () => {
    const h = harness({ chainId: 1 })
    const subject = await wallet(h)

    expect(subject.status().readiness).toBe('ready')
    await expect(subject.verifyReadiness()).rejects.toMatchObject({ code: 'NETWORK_MISMATCH' })
  })

  it('never exposes raw WDK or RPC details from public methods', async () => {
    const h = harness()
    h.account.getBalance = vi.fn(async () => {
      throw new Error('request failed at https://rpc.example/?public=value internal-account-object')
    })
    const subject = await wallet(h)
    const error = await subject.readBalance().catch((failure: unknown) => failure)
    expect(error).toMatchObject({ code: 'RPC_FAILED' })
    expect(JSON.stringify(error)).not.toMatch(/rpc\.example|internal-account-object/)

    h.calls.sign.mockRejectedValueOnce(new Error('signer internals and full provider details'))
    const signingError = await subject.signApproval(approval()).catch((failure: unknown) => failure)
    expect(signingError).toMatchObject({ code: 'SIGNING_FAILED' })
    expect(JSON.stringify(signingError)).not.toContain('signer internals')
  })
})

describe('approval signing', () => {
  it('uses WDK typed-data signing and verification plus independent recovery', async () => {
    const h = harness()
    const subject = await wallet(h)
    const evidence = await subject.signApproval(approval())
    expect(h.calls.sign).toHaveBeenCalledOnce()
    expect(h.calls.verify).toHaveBeenCalledOnce()
    expect(evidence).toMatchObject({ signer: A.account, captain: 'home', signature: H.signature })
    expect(evidence.digest).toMatch(/^0x[0-9a-f]{64}$/)
  })

  it.each([
    [{ chainId: 1n }, 'APPROVAL_MISMATCH'],
    [{ verifyingContract: A.asset }, 'APPROVAL_MISMATCH'],
    [{ fixtureId: H.reason }, 'APPROVAL_MISMATCH'],
    [{ reportHash: H.reason }, 'APPROVAL_MISMATCH'],
    [{ action: 'OTHER' }, 'APPROVAL_MISMATCH'],
    [{ nonce: 5n }, 'APPROVAL_MISMATCH'],
    [{ deadline: now - 1n }, 'APPROVAL_EXPIRED'],
    [{ captain: 'away' }, 'CAPTAIN_MISMATCH']
  ])('rejects mismatched approval %#', async (override, code) => {
    const h = harness()
    const subject = await wallet(h)
    await expect(subject.signApproval(approval(override))).rejects.toMatchObject({ code })
    expect(h.calls.sign).not.toHaveBeenCalled()
  })

  it('sanitizes malformed approval address normalization into an allowlisted wallet error', async () => {
    const h = harness()
    const subject = await wallet(h)
    await expect(subject.signApproval(approval({ verifyingContract: '0x1234' })))
      .rejects.toMatchObject({ code: 'INVALID_ACTION' })
    expect(h.calls.sign).not.toHaveBeenCalled()
  })

  it('rejects swapped captain recovery and non-captain wallets', async () => {
    const h = harness()
    const subject = await wallet(h, {}, A.away)
    await expect(subject.signApproval(approval())).rejects.toMatchObject({ code: 'SIGNATURE_MISMATCH' })
    const organizerHarness = harness({ accountAddress: A.organizer })
    const organizerWallet = await wallet(organizerHarness, {}, A.organizer)
    await expect(organizerWallet.signApproval(approval())).rejects.toMatchObject({ code: 'CAPTAIN_MISMATCH' })
  })

  it('blocks signing when network, code, token, role, or fee differs', async () => {
    const cases = [
      harness({ chainId: 1 }),
      harness({ code: '0x' }),
      harness({ reads: { token: A.vault } }),
      harness({ reads: { referee: A.away } }),
      harness({ reads: { fee: 999n } })
    ]
    for (const h of cases) {
      const subject = await wallet(h)
      await expect(subject.signApproval(approval())).rejects.toBeInstanceOf(WalletError)
      expect(h.calls.sign).not.toHaveBeenCalled()
    }
  })

  it('uses only a frozen approval snapshot across async validation and signing', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const h = harness()
    vi.mocked(h.reader.getCode).mockImplementation(async () => {
      await gate
      return `0x6001` as Hex
    })
    const subject = await wallet(h)
    const request = approval() as {
      captain: 'home' | 'away'
      chainId: bigint
      verifyingContract: Address
      fixtureId: Hex
      reportHash: Hex
      action: 'ACCEPT_REPORT'
      nonce: bigint
      deadline: bigint
    }
    const pending = subject.signApproval(request)
    request.reportHash = H.reason
    request.deadline = now - 1n
    request.captain = 'away'
    release?.()

    await expect(pending).resolves.toMatchObject({
      captain: 'home',
      digest: expect.any(String),
      signature: H.signature
    })
    expect(h.calls.sign).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.objectContaining({
        reportHash: H.report,
        deadline: now + 1_800n
      })
    }))
  })

  it.each([
    { chainId: MAX_UINT256 + 1n },
    { nonce: MAX_UINT256 + 1n },
    { deadline: MAX_UINT256 + 1n }
  ])('rejects approval uint256 overflow before RPC or signing %#', async (override) => {
    const h = harness()
    const subject = await wallet(h)
    await expect(subject.signApproval(approval(override))).rejects.toMatchObject({ code: 'INVALID_ACTION' })
    expect(h.reader.getChainId).not.toHaveBeenCalled()
    expect(h.calls.sign).not.toHaveBeenCalled()
  })

  it('canonicalizes uppercase bytes32 approval input before signing', async () => {
    const uppercaseReport = `0x${'AB'.repeat(32)}` as Hex
    const lowercaseReport = uppercaseReport.toLowerCase() as Hex
    const h = harness({ reads: { proposedReportHash: lowercaseReport } })
    const subject = await wallet(h)
    await expect(subject.signApproval(approval({ reportHash: uppercaseReport }))).resolves.toBeDefined()
    expect(h.calls.sign).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.objectContaining({ reportHash: lowercaseReport })
    }))
  })
})

describe('vault action encoding and WDK source guards', () => {
  const settlementApproval = {
    reportHash: H.report,
    nonce: 4n,
    deadline: now + 1_800n,
    signature: H.signature
  }

  it.each<VaultAction>([
    { kind: 'approveFunding', amount: 1_000_000n },
    { kind: 'fund' },
    { kind: 'proposeReport', reportHash: H.report },
    { kind: 'settle', homeApproval: settlementApproval, awayApproval: settlementApproval },
    { kind: 'openDispute', reasonHash: H.reason, expectedReportHash: H.report },
    { kind: 'resolveDispute', outcome: 'PAY_REFEREE', reasonHash: H.reason, expectedReportHash: H.report },
    { kind: 'resolveDispute', outcome: 'REFUND_ORGANIZER', reasonHash: H.reason, expectedReportHash: H.report },
    { kind: 'refund' },
    { kind: 'finalizeDisputeTimeout', expectedReportHash: H.report }
  ])('encodes the exact ABI for $kind', (action) => {
    const encoded = encodeVaultAction(action, config())
    if (action.kind === 'approveFunding') {
      expect(encoded).toEqual({ mode: 'approve', amount: 1_000_000n })
      return
    }
    if (encoded.mode !== 'transaction') throw new Error('expected transaction encoding')
    expect(encoded.to).toBe(A.vault)
    expect(encoded.value).toBe(0n)
    const call = action.kind === 'proposeReport'
      ? { functionName: 'proposeReport', args: [action.reportHash] }
      : action.kind === 'settle'
        ? { functionName: 'settle', args: [action.homeApproval, action.awayApproval] }
        : action.kind === 'openDispute'
          ? { functionName: 'openDispute', args: [action.reasonHash] }
          : action.kind === 'resolveDispute'
            ? { functionName: 'resolveDispute', args: [action.outcome === 'PAY_REFEREE', action.reasonHash] }
            : { functionName: action.kind, args: [] }
    expect(encoded.data).toBe(encodeFunctionData({ abi: vaultArtifact.abi, ...call } as never))
  })

  it('rejects ambiguous units, unlimited approval, zero reason, and caller-selected timeout data', () => {
    for (const action of [
      { kind: 'openDispute', reasonHash: H.reason },
      { kind: 'resolveDispute', outcome: 'PAY_REFEREE', reasonHash: H.reason },
      { kind: 'finalizeDisputeTimeout' }
    ]) {
      expect(() => snapshotVaultAction(action as never))
        .toThrowError(expect.objectContaining({ code: 'INVALID_ACTION' }))
    }
    expect(() => encodeVaultAction({ kind: 'approveFunding', amount: 1_000_000 } as never, config()))
      .toThrowError(expect.objectContaining({ code: 'INVALID_UNITS' }))
    expect(() => encodeVaultAction({ kind: 'approveFunding', amount: (2n ** 256n) - 1n }, config()))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ACTION' }))
    expect(() => encodeVaultAction({
      kind: 'openDispute', reasonHash: `0x${'00'.repeat(32)}`, expectedReportHash: H.report
    }, config()))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ACTION' }))
    expect(() => encodeVaultAction({
      kind: 'settle',
      homeApproval: { ...settlementApproval, signature: '0x12' },
      awayApproval: settlementApproval
    }, config())).toThrowError(expect.objectContaining({ code: 'INVALID_ACTION' }))
    expect(() => encodeVaultAction({
      kind: 'finalizeDisputeTimeout', expectedReportHash: H.report, outcome: true
    } as never, config()))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ACTION' }))
  })

  it('canonicalizes every bytes32 value in immutable action and approval snapshots', () => {
    const uppercaseHash = `0x${'AB'.repeat(32)}` as Hex
    const lowercaseHash = uppercaseHash.toLowerCase() as Hex
    const approval = { ...settlementApproval, reportHash: uppercaseHash }
    expect(snapshotVaultAction({ kind: 'proposeReport', reportHash: uppercaseHash }))
      .toEqual({
        kind: 'proposeReport', reportHash: lowercaseHash,
        expectedReportHash: lowercaseHash, attemptGeneration: 0
      })
    expect(snapshotVaultAction({ kind: 'openDispute', reasonHash: uppercaseHash, expectedReportHash: uppercaseHash }))
      .toEqual({
        kind: 'openDispute', reasonHash: lowercaseHash, expectedReportHash: lowercaseHash, attemptGeneration: 0
      })
    expect(snapshotVaultAction({
      kind: 'resolveDispute', outcome: 'PAY_REFEREE', reasonHash: uppercaseHash, expectedReportHash: uppercaseHash
    }))
      .toEqual({
        kind: 'resolveDispute', outcome: 'PAY_REFEREE', reasonHash: lowercaseHash,
        expectedReportHash: lowercaseHash, attemptGeneration: 0
      })
    expect(snapshotVaultAction({ kind: 'settle', homeApproval: approval, awayApproval: approval }))
      .toMatchObject({
        homeApproval: { reportHash: lowercaseHash },
        awayApproval: { reportHash: lowercaseHash },
        expectedReportHash: lowercaseHash,
        attemptGeneration: 0
      })
  })

  it('maps ABI uint overflow and viem encoding failures to allowlisted wallet errors', () => {
    expect(() => encodeVaultAction({ kind: 'approveFunding', amount: MAX_UINT256 + 1n }, config()))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ACTION' }))
    expect(() => encodeVaultAction({
      kind: 'settle',
      homeApproval: { ...settlementApproval, nonce: MAX_UINT256 + 1n },
      awayApproval: settlementApproval
    }, config())).toThrowError(expect.objectContaining({ code: 'INVALID_ACTION' }))
    expect(() => encodeVaultAction(
      { kind: 'approveFunding', amount: 1_000_000n },
      config({ vaultAddress: '0x1234' as Address })
    )).toThrowError(expect.objectContaining({ code: 'INVALID_ACTION' }))
  })

  it('contains WDK account calls and no viem signer or sender bypass', () => {
    const source = ['wdk.ts', 'client.ts'].map((file) =>
      readFileSync(resolve(import.meta.dirname, `../src/${file}`), 'utf8')
    ).join('\n')
    for (const method of ['signTypedData', 'verifyTypedData', 'getBalance', 'getTokenBalance',
      'quoteSendTransaction', 'sendTransaction', 'getTransactionReceipt']) {
      expect(source).toContain(`account.${method}`)
    }
    expect(source).not.toMatch(/createWalletClient|privateKeyToAccount|mnemonicToAccount|sendRawTransaction/)
  })

  it('pins the beta WDK source behavior while avoiding the redundant production transactionMaxFee gate', () => {
    const walletSource = readFileSync(resolve(import.meta.dirname, '../src/wdk.ts'), 'utf8')
    const betaPackage = readFileSync(
      resolve(import.meta.dirname, '../../../node_modules/@tetherto/wdk-wallet-evm/package.json'),
      'utf8'
    )
    const betaAccountSource = readFileSync(
      resolve(import.meta.dirname, '../../../node_modules/@tetherto/wdk-wallet-evm/src/wallet-account-evm.js'),
      'utf8'
    )

    expect(betaPackage).toContain('"version": "1.0.0-beta.15"')
    expect(betaAccountSource).toContain('transactionMaxFee')
    expect(betaAccountSource).toContain('quoteSendTransaction')
    expect(walletSource).not.toContain('transactionMaxFee')
    expect(walletSource).toContain('transferMaxFee')
  })
})

describe('approval terms', () => {
  it('derives the captain nonce and a bounded deadline from chain state', async () => {
    const h = harness({ reads: { nonces: 7n } })
    const subject = await wallet(h)

    await expect(subject.readApprovalTerms('home')).resolves.toEqual({
      nonce: 7n,
      deadline: now + 1_800n
    })
    expect(h.reader.readContract).toHaveBeenCalledWith(expect.objectContaining({
      functionName: 'nonces',
      args: [A.home]
    }))
  })
})

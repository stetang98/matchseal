import { describe, expect, it, vi } from 'vitest'
import { keccak256, type Address, type Hex } from 'viem'

import {
  MatchSealWallet,
  actionId,
  encodeVaultAction,
  type ActionJournal,
  type ActionJournalRecord,
  type MatchSealWalletConfig,
  type PublicReceipt,
  type ReadClient,
  type VaultAction,
  type WdkAccount,
  type WdkReceipt,
  type WdkRuntime
} from '../src/index.js'

const address = {
  account: '0x4000000000000000000000000000000000000004',
  vault: '0x2000000000000000000000000000000000000002',
  asset: '0x3000000000000000000000000000000000000003',
  organizer: '0x4000000000000000000000000000000000000004',
  referee: '0x5000000000000000000000000000000000000005',
  home: '0x1000000000000000000000000000000000000001',
  away: '0x6000000000000000000000000000000000000006'
} as const satisfies Record<string, Address>

const hash = {
  fixture: `0x${'22'.repeat(32)}`,
  fixtureConfig: `0x${'33'.repeat(32)}`,
  report: `0x${'44'.repeat(32)}`,
  transaction: `0x${'77'.repeat(32)}`,
  secondTransaction: `0x${'78'.repeat(32)}`,
  evidence: `0x${'88'.repeat(32)}`
} as const satisfies Record<string, Hex>

const code = '0x6001' as Hex
const now = 2_000_000_000n

function deferred<T>() {
  let resolve: ((value: T) => void) | undefined
  const promise = new Promise<T>((innerResolve) => { resolve = innerResolve })
  return { promise, resolve: (value: T) => resolve?.(value) }
}

function config(overrides: Partial<MatchSealWalletConfig> = {}): MatchSealWalletConfig {
  return {
    chainId: 11_155_111,
    rpcUrl: 'https://rpc.sepolia.example',
    vaultAddress: address.vault,
    assetAddress: address.asset,
    expectedRuntimeHash: keccak256(code),
    organizer: address.organizer,
    referee: address.referee,
    homeCaptain: address.home,
    awayCaptain: address.away,
    fixtureId: hash.fixture,
    fixtureConfigHash: hash.fixtureConfig,
    fee: 1_000_000n,
    disputeDeadline: now + 3_600n,
    resolutionDeadline: now + 7_200n,
    maxFeePerGas: 100n,
    maxTotalFee: 100_000n,
    recoveryWords: 'runtime only',
    ...overrides
  }
}

interface SetupOptions {
  readonly feeRate?: bigint
  readonly quoteFee?: bigint
  readonly send?: () => Promise<{ readonly hash: Hex; readonly fee: bigint }>
  readonly approve?: () => Promise<{ readonly hash: Hex; readonly fee: bigint }>
  readonly wdkReceipt?: () => Promise<WdkReceipt | null>
  readonly publicReceipt?: () => Promise<PublicReceipt | null>
  readonly journal?: ActionJournal
  readonly blockTimestamps?: readonly bigint[]
  readonly feeRates?: readonly bigint[]
  readonly reads?: Partial<Record<string, unknown>>
}

class DurableJournal implements ActionJournal {
  readonly durability = 'durable' as const
  readonly records = new Map<Hex, ActionJournalRecord>()

  async get(actionId: Hex): Promise<ActionJournalRecord | null> {
    return this.records.get(actionId) ?? null
  }

  async admit(record: ActionJournalRecord): Promise<{ inserted: boolean; record: ActionJournalRecord }> {
    const existing = this.records.get(record.actionId)
    if (existing !== undefined) return { inserted: false, record: existing }
    this.records.set(record.actionId, record)
    return { inserted: true, record }
  }

  async update(actionId: Hex, update: Pick<ActionJournalRecord, 'state' | 'knownHash' | 'updatedAt'>): Promise<void> {
    const current = this.records.get(actionId)
    if (current === undefined) throw new Error('missing journal record')
    this.records.set(actionId, { ...current, ...update })
  }
}

async function setup(options: SetupOptions = {}) {
  const send = vi.fn(async (_transaction: unknown) =>
    (options.send ?? (async () => ({ hash: hash.transaction, fee: 21_000n })))())
  const approve = vi.fn(async (_request: unknown) =>
    (options.approve ?? (async () => ({ hash: hash.transaction, fee: 21_000n })))())
  const quote = vi.fn(async () => ({ fee: options.quoteFee ?? 21_000n }))
  const feeRates = [...(options.feeRates ?? [options.feeRate ?? 10n])]
  const getFeeRates = vi.fn(async () => {
    const normal = feeRates.length > 1 ? feeRates.shift()! : feeRates[0]!
    return { normal, fast: normal }
  })
  const wdkReceipt = vi.fn(options.wdkReceipt ?? (async () => null))
  const publicReceipt = vi.fn(options.publicReceipt ?? (async () => null))
  const values: Record<string, unknown> = {
    token: address.asset,
    organizer: address.organizer,
    referee: address.referee,
    homeCaptain: address.home,
    awayCaptain: address.away,
    fixtureId: hash.fixture,
    fixtureConfigHash: hash.fixtureConfig,
    fee: 1_000_000n,
    disputeDeadline: now + 3_600n,
    resolutionDeadline: now + 7_200n,
    funded: false,
    disputed: false,
    settled: false,
    refunded: false,
    proposedReportHash: `0x${'00'.repeat(32)}`,
    nonces: 4n,
    ...options.reads
  }
  const account: WdkAccount = {
    getAddress: vi.fn(async () => address.account),
    signTypedData: vi.fn(),
    verifyTypedData: vi.fn(),
    getBalance: vi.fn(async () => 123n),
    getTokenBalance: vi.fn(async () => 456n),
    quoteSendTransaction: quote,
    approve,
    sendTransaction: send,
    getTransactionReceipt: wdkReceipt
  }
  const dispose = vi.fn()
  const runtime: WdkRuntime = { dispose, getFeeRates }
  const reader: ReadClient = {
    getChainId: vi.fn(async () => 11_155_111),
    getCode: vi.fn(async () => code),
    readContract: vi.fn(async ({ functionName }) => values[functionName]),
    getPendingTransactionCount: vi.fn(async () => 9n),
    getLatestBlockTimestamp: vi.fn(async () => {
      const timestamps = options.blockTimestamps ?? [now]
      return timestamps[Math.min(vi.mocked(reader.getLatestBlockTimestamp).mock.calls.length - 1, timestamps.length - 1)]!
    }),
    getTransactionReceipt: publicReceipt as ReadClient['getTransactionReceipt']
  }
  const journal = options.journal ?? new DurableJournal()
  const subject = await MatchSealWallet.create(config(), {
    createWdk: async () => ({ runtime, account }),
    createReadClient: () => reader,
    recoverTypedDataAddress: vi.fn(),
    now: () => now,
    actionJournal: journal
  })
  return { subject, send, approve, quote, getFeeRates, wdkReceipt, publicReceipt, reader, journal, account, runtime }
}

const fund: VaultAction = { kind: 'fund' }

describe('quotes and sends through WDK', () => {
  it('reads native and token balances through WDK', async () => {
    const { subject } = await setup()
    await expect(subject.readBalance()).resolves.toEqual({ native: 123n, token: 456n })
  })

  it('quotes with WDK fee rates and a stable action id', async () => {
    const { subject, quote, getFeeRates } = await setup()
    const first = await subject.estimateVaultAction(fund)
    const second = await subject.estimateVaultAction(fund)
    expect(first).toEqual({ actionId: second.actionId, fee: 21_000n, feeRate: 10n })
    expect(getFeeRates).toHaveBeenCalledWith('sepolia')
    expect(quote).toHaveBeenCalledTimes(2)
  })

  it('blocks per-gas and total fee caps before sending', async () => {
    const highRate = await setup({ feeRate: 101n })
    await expect(highRate.subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'FEE_CAP_EXCEEDED' })
    expect(highRate.send).not.toHaveBeenCalled()

    const highTotal = await setup({ quoteFee: 100_001n })
    await expect(highTotal.subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'FEE_CAP_EXCEEDED' })
    expect(highTotal.send).not.toHaveBeenCalled()
  })

  it('does not broadcast after quote failure', async () => {
    const { subject, quote, send } = await setup()
    quote.mockRejectedValueOnce(new Error('timeout https://rpc.example/?key=hidden'))
    await expect(subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'QUOTE_FAILED' })
    expect(send).not.toHaveBeenCalled()
  })

  it('blocks role-restricted actions before quote or broadcast', async () => {
    const { subject, quote, send } = await setup()
    await expect(subject.sendVaultAction({ kind: 'proposeReport', reportHash: hash.report }))
      .rejects.toMatchObject({ code: 'CAPTAIN_MISMATCH' })
    expect(quote).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('uses exact approval calldata through WDK sendTransaction', async () => {
    const { subject, approve, send } = await setup()
    await subject.sendVaultAction({ kind: 'approveFunding', amount: 1_000_000n })
    expect(approve).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      to: address.asset,
      value: 0n,
      data: expect.stringMatching(/^0x095ea7b3/),
      maxFeePerGas: 10n
    }))

    await subject.sendVaultAction(fund)
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      to: address.vault,
      value: 0n,
      chainId: 11_155_111n,
      maxFeePerGas: 10n
    })
  })

  it('requotes immediately before send and aborts when the fee rate rises above cap', async () => {
    const { subject, send, getFeeRates } = await setup({ feeRates: [10n, 101n] })
    await expect(subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'FEE_CAP_EXCEEDED' })
    expect(getFeeRates).toHaveBeenCalledTimes(2)
    expect(send).not.toHaveBeenCalled()
  })

  it('coalesces concurrent double clicks to one WDK broadcast', async () => {
    let release: ((value: { readonly hash: Hex; readonly fee: bigint }) => void) | undefined
    const pending = new Promise<{ readonly hash: Hex; readonly fee: bigint }>((resolve) => { release = resolve })
    const { subject, send } = await setup({ send: () => pending })
    const first = subject.sendVaultAction(fund)
    const second = subject.sendVaultAction(fund)
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
    release?.({ hash: hash.transaction, fee: 21_000n })
    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ hash: hash.transaction }),
      expect.objectContaining({ hash: hash.transaction })
    ])
  })

  it('uses only a frozen action snapshot across quote, journal, and deferred send', async () => {
    const gate = deferred<{ readonly hash: Hex; readonly fee: bigint }>()
    const action = {
      kind: 'settle',
      homeApproval: { reportHash: hash.report, nonce: 4n, deadline: now + 1_800n, signature: `0x${'66'.repeat(65)}` as Hex },
      awayApproval: { reportHash: hash.report, nonce: 4n, deadline: now + 1_800n, signature: `0x${'77'.repeat(65)}` as Hex }
    } as VaultAction & {
      kind: string
      homeApproval: { reportHash: Hex; nonce: bigint; deadline: bigint; signature: Hex }
      awayApproval: { reportHash: Hex; nonce: bigint; deadline: bigint; signature: Hex }
    }
    const expectedEncoded = encodeVaultAction(action, config())
    const expectedId = actionId(address.account, config(), expectedEncoded)
    const { subject, send, journal } = await setup({
      send: () => gate.promise,
      reads: { funded: true, proposedReportHash: hash.report }
    })

    const pending = subject.sendVaultAction(action)
    action.kind = 'refund'
    action.homeApproval.reportHash = hash.evidence
    action.homeApproval.deadline = now - 1n
    action.awayApproval.nonce = 99n

    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
    gate.resolve({ hash: hash.transaction, fee: 21_000n })
    await expect(pending).resolves.toMatchObject({ hash: hash.transaction, state: 'submitted' })
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      to: address.vault,
      data: expectedEncoded.mode === 'transaction' ? expectedEncoded.data : expect.any(String)
    })
    expect([...((journal as DurableJournal).records.values())][0]).toMatchObject({ actionId: expectedId })
  })
})

describe('unknown broadcast and reconciliation', () => {
  it('blocks all automatic retries after a send timeout without a hash', async () => {
    const { subject, send } = await setup({ send: async () => { throw new Error('timeout with sensitive detail') } })
    await expect(subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'BROADCAST_UNKNOWN' })
    await expect(subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' })
    expect(send).toHaveBeenCalledOnce()
  })

  it('records a known hash from a send timeout and reconciles without broadcasting again', async () => {
    const known = Object.assign(new Error('timeout'), { transactionHash: hash.transaction })
    const { subject, send, wdkReceipt, publicReceipt } = await setup({ send: async () => { throw known } })
    await expect(subject.sendVaultAction(fund)).resolves.toMatchObject({
      hash: hash.transaction,
      state: 'submitted'
    })
    await expect(subject.sendVaultAction(fund)).resolves.toMatchObject({ state: 'pending', hash: hash.transaction })
    expect(send).toHaveBeenCalledOnce()
    expect(wdkReceipt).toHaveBeenCalledWith(hash.transaction)
    expect(publicReceipt).toHaveBeenCalledWith({ hash: hash.transaction })
  })

  it('keeps a hashless unknown terminal across wallet recreation', async () => {
    const journal = new DurableJournal()
    const first = await setup({ journal, send: async () => { throw new Error('timeout') } })
    await expect(first.subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'BROADCAST_UNKNOWN' })
    const second = await setup({ journal, send: async () => ({ hash: hash.secondTransaction, fee: 21_000n }) })
    await expect(second.subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' })
    expect(second.send).not.toHaveBeenCalled()
  })

  it('does not expose any caller-supplied evidence unlock', async () => {
    const { subject } = await setup({ send: async () => { throw new Error('timeout') } })
    await expect(subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'BROADCAST_UNKNOWN' })
    expect('resetUnknownAction' in subject).toBe(false)
  })

  it('returns identical reconciliation state without side effects', async () => {
    const { subject, send } = await setup({ send: async () => { throw new Error('timeout') } })
    await expect(subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'BROADCAST_UNKNOWN' })
    const first = await subject.reconcileVaultAction(fund)
    const second = await subject.reconcileVaultAction(fund)
    expect(second).toEqual(first)
    expect(send).toHaveBeenCalledOnce()
  })
})

describe('receipt validation', () => {
  it('treats pending receipts as pending and reverted receipts as failed', async () => {
    const pending = await setup()
    await expect(pending.subject.waitForReceipt(hash.transaction)).rejects.toMatchObject({ code: 'TRANSACTION_PENDING' })

    const reverted = await setup({
      wdkReceipt: async () => ({ hash: hash.transaction, status: 0 }),
      publicReceipt: async () => ({ transactionHash: hash.transaction, status: 'reverted' })
    })
    await expect(reverted.subject.waitForReceipt(hash.transaction)).rejects.toMatchObject({ code: 'TRANSACTION_REVERTED' })
  })

  it('requires matching successful WDK and independent Sepolia receipts', async () => {
    const mismatch = await setup({
      wdkReceipt: async () => ({ hash: hash.secondTransaction, status: 1 }),
      publicReceipt: async () => ({ transactionHash: hash.transaction, status: 'success' })
    })
    await expect(mismatch.subject.waitForReceipt(hash.transaction)).rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })

    const success = await setup({
      wdkReceipt: async () => ({ hash: hash.transaction, status: 1 }),
      publicReceipt: async () => ({ transactionHash: hash.transaction, status: 'success' })
    })
    await expect(success.subject.waitForReceipt(hash.transaction)).resolves.toMatchObject({
      hash: hash.transaction,
      state: 'confirmed'
    })
  })

  it('does not report success when the independent RPC drops', async () => {
    const dropped = await setup({
      wdkReceipt: async () => ({ hash: hash.transaction, status: 1 }),
      publicReceipt: async () => { throw new Error('rpc dropped') }
    })
    await expect(dropped.subject.waitForReceipt(hash.transaction)).rejects.toMatchObject({
      code: 'RECONCILIATION_REQUIRED'
    })
  })

  it('sanitizes chain identity RPC failures during receipt checks', async () => {
    const dropped = await setup()
    vi.mocked(dropped.reader.getChainId).mockRejectedValueOnce(
      new Error('full endpoint and provider internals')
    )
    const error = await dropped.subject.waitForReceipt(hash.transaction).catch((failure: unknown) => failure)
    expect(error).toMatchObject({ code: 'RECONCILIATION_REQUIRED' })
    expect(JSON.stringify(error)).not.toContain('provider internals')
  })
})

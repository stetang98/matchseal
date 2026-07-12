import { describe, expect, it, vi } from 'vitest'
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, keccak256, toHex, type Address, type Hex } from 'viem'

import {
  MatchSealWallet,
  actionId,
  encodeVaultAction,
  type ActionJournal,
  type ActionNonceReservation,
  type ActionJournalRecord,
  type MatchSealWalletConfig,
  type PublicReceipt,
  type ReadClient,
  type VaultAction,
  type WdkAccount,
  type WdkReceipt,
  type WdkRuntime
} from '../src/index.js'
import vaultArtifact from '../src/generated/MatchVault.json' with { type: 'json' }

const address = {
  account: '0x4000000000000000000000000000000000000004',
  vault: '0x2000000000000000000000000000000000000002',
  secondVault: '0x7000000000000000000000000000000000000007',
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
  reason: `0x${'55'.repeat(32)}`,
  transaction: `0x${'77'.repeat(32)}`,
  secondTransaction: `0x${'78'.repeat(32)}`,
  evidence: `0x${'88'.repeat(32)}`,
  block: `0x${'99'.repeat(32)}`,
  secondBlock: `0x${'aa'.repeat(32)}`
} as const satisfies Record<string, Hex>

const code = '0x6001' as Hex
const now = 2_000_000_000n
const receiptBlockNumber = 123n
const DISPUTE_TIMEOUT_REASON = keccak256(toHex('DISPUTE_RESOLUTION_TIMEOUT_REFUND'))
const ERC20_EVENT_ABI = [{
  type: 'event',
  name: 'Approval',
  inputs: [
    { indexed: true, name: 'owner', type: 'address' },
    { indexed: true, name: 'spender', type: 'address' },
    { indexed: false, name: 'value', type: 'uint256' }
  ]
}] as const
const ERC20_APPROVE_ABI = [{
  type: 'function',
  name: 'approve',
  stateMutability: 'nonpayable',
  inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }],
  outputs: [{ name: '', type: 'bool' }]
}] as const

function deferred<T>() {
  let resolve: ((value: T) => void) | undefined
  const promise = new Promise<T>((innerResolve) => { resolve = innerResolve })
  return { promise, resolve: (value: T) => resolve?.(value) }
}

function config(overrides: Partial<MatchSealWalletConfig> = {}): MatchSealWalletConfig {
  return {
    chainId: 11_155_111,
    rpcUrl: 'https://rpc.sepolia.example',
    verificationRpcUrl: 'https://verify.sepolia.example',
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
  readonly accountAddress?: Address
  readonly feeRate?: bigint
  readonly quoteFee?: bigint
  readonly gasLimits?: readonly bigint[]
  readonly pendingNonce?: bigint
  readonly pendingNonces?: readonly bigint[]
  readonly send?: () => Promise<{ readonly hash: Hex; readonly fee: bigint }>
  readonly approve?: () => Promise<{ readonly hash: Hex; readonly fee: bigint }>
  readonly wdkReceipt?: () => Promise<WdkReceipt | null>
  readonly publicReceipt?: () => Promise<PublicReceipt | null>
  readonly transaction?: () => Promise<Record<string, unknown> | null>
  readonly journal?: ActionJournal
  readonly blockTimestamps?: readonly bigint[]
  readonly feeRates?: readonly bigint[]
  readonly reads?: Partial<Record<string, unknown>>
  readonly walletConfig?: Partial<MatchSealWalletConfig>
  readonly blockNumbers?: readonly bigint[]
  readonly canonicalBlockHashes?: readonly (Hex | null)[]
}

class DurableJournal implements ActionJournal {
  readonly durability = 'durable' as const
  readonly records = new Map<Hex, ActionJournalRecord>()
  readonly reservations = new Map<string, ActionNonceReservation>()
  readonly reservationRequests: Array<Record<string, unknown>> = []

  async getReservation(request: {
    readonly account: Address
    readonly chainId: number
    readonly nonce: bigint
  }) {
    this.reservationRequests.push({ ...request })
    return this.reservations.get(this.#reservationKey(request.account, request.chainId, request.nonce)) ?? null
  }

  async get(actionId: Hex): Promise<ActionJournalRecord | null> {
    return this.records.get(actionId) ?? null
  }

  async admit(
    record: ActionJournalRecord,
    reservation?: ActionNonceReservation
  ): Promise<{ inserted: boolean; record: ActionJournalRecord }> {
    if (reservation !== undefined) {
      const key = this.#reservationKey(reservation.account, reservation.chainId, reservation.nonce)
      const existingReservation = this.reservations.get(key)
      if (existingReservation !== undefined) {
        if (existingReservation.actionFingerprint !== reservation.actionFingerprint) {
          throw Object.assign(new Error('conflicting reservation'), { code: 'CONFLICTING_ACTION' })
        }
      } else {
        this.reservations.set(key, reservation)
      }
    }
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

  #reservationKey(account: Address, chainId: number, nonce: bigint): string {
    return `${account.toLowerCase()}:${chainId}:${nonce.toString()}`
  }
}

class CrashAfterBroadcastJournal extends DurableJournal {
  #failSubmittedOnce = true

  override async update(
    actionId: Hex,
    update: Pick<ActionJournalRecord, 'state' | 'knownHash' | 'updatedAt'>
  ): Promise<void> {
    if (this.#failSubmittedOnce && update.state === 'submitted') {
      this.#failSubmittedOnce = false
      throw new Error('simulated process loss after WDK send')
    }
    await super.update(actionId, update)
  }
}

function eventLog(address: Address, eventName: string, args: Record<string, unknown>) {
  const eventAbi = [...ERC20_EVENT_ABI, ...vaultArtifact.abi].find((entry) => entry.type === 'event' && entry.name === eventName)
  if (eventAbi === undefined || eventAbi.type !== 'event') throw new Error(`missing event ABI for ${eventName}`)
  const nonIndexedInputs = (eventAbi.inputs as Array<{ readonly indexed?: boolean; readonly name: string; readonly type: string }>)
    .filter((input) => input.indexed !== true)
  return {
    address,
    topics: encodeEventTopics({ abi: [eventAbi] as never, eventName, args: args as never } as never) as readonly Hex[],
    data: encodeAbiParameters(
      nonIndexedInputs.map((input) => ({ name: input.name, type: input.type })),
      nonIndexedInputs.map((input) => args[input.name]) as never
    )
  }
}

function successReceipts(logs: readonly ReturnType<typeof eventLog>[]) {
  return {
    wdk: {
      hash: hash.transaction,
      status: 1,
      blockHash: hash.block,
      blockNumber: receiptBlockNumber,
      logs
    } satisfies WdkReceipt,
    public: {
      transactionHash: hash.transaction,
      status: 'success',
      blockHash: hash.block,
      blockNumber: receiptBlockNumber,
      logs
    } satisfies PublicReceipt
  }
}

async function setup(options: SetupOptions = {}) {
  const accountAddress = options.accountAddress ?? address.account
  const send = vi.fn(async (_transaction: unknown) =>
    (options.send ?? (async () => ({ hash: hash.transaction, fee: 21_000n })))())
  const approve = vi.fn(async (_request: unknown) =>
    (options.approve ?? (async () => ({ hash: hash.transaction, fee: 21_000n })))())
  const quote = vi.fn(async () => ({ fee: options.quoteFee ?? 21_000n }))
  const feeRates = [...(options.feeRates ?? [options.feeRate ?? 10n])]
  const gasLimits = [...(options.gasLimits ?? [1_000n])]
  const getFeeRates = vi.fn(async () => {
    const normal = feeRates.length > 1 ? feeRates.shift()! : feeRates[0]!
    return { normal, fast: normal }
  })
  const wdkReceipt = vi.fn(options.wdkReceipt ?? (async () => null))
  const publicReceipt = vi.fn(options.publicReceipt ?? (async () => null))
  const transaction = vi.fn(async () => {
    const candidate = await (options.transaction ?? (async () => null))()
    if (candidate === null) return null
    return {
      gas: 1_000n,
      maxFeePerGas: options.feeRate ?? 10n,
      blockHash: hash.block,
      blockNumber: receiptBlockNumber,
      ...candidate
    }
  })
  const estimateGas = vi.fn(async () => gasLimits.length > 1 ? gasLimits.shift()! : gasLimits[0]!)
  const pendingNonces = [...(options.pendingNonces ?? (options.pendingNonce === undefined ? [9n] : [options.pendingNonce]))]
  const blockNumbers = [...(options.blockNumbers ?? [receiptBlockNumber + 12n])]
  const canonicalBlockHashes = [...(options.canonicalBlockHashes ?? [hash.block])]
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
    allowance: 0n,
    nonces: 4n,
    ...options.reads
  }
  const account: WdkAccount = {
    getAddress: vi.fn(async () => accountAddress),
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
    estimateGas,
    getPendingTransactionCount: vi.fn(async () => pendingNonces.length > 1 ? pendingNonces.shift()! : pendingNonces[0]!),
    getLatestTransactionCount: vi.fn(async () => pendingNonces[0]!),
    getLatestBlockTimestamp: vi.fn(async () => {
      const timestamps = options.blockTimestamps ?? [now]
      return timestamps[Math.min(vi.mocked(reader.getLatestBlockTimestamp).mock.calls.length - 1, timestamps.length - 1)]!
    }),
    getBlockNumber: vi.fn(async () => blockNumbers.length > 1 ? blockNumbers.shift()! : blockNumbers[0]!),
    getBlock: vi.fn(async ({ blockNumber }) => {
      const blockHash = canonicalBlockHashes.length > 1 ? canonicalBlockHashes.shift()! : canonicalBlockHashes[0]!
      return blockHash === null ? null : { hash: blockHash, number: blockNumber }
    }),
    getBlockTransactions: vi.fn(async ({ blockNumber }) => ({
      hash: hash.block,
      number: blockNumber,
      transactions: []
    })),
    getTransactionReceipt: publicReceipt as ReadClient['getTransactionReceipt'],
    getTransaction: transaction as ReadClient['getTransaction']
  }
  const primaryReader: ReadClient = {
    ...reader,
    getPendingTransactionCount: vi.fn((request) => reader.getPendingTransactionCount(request)),
    getLatestTransactionCount: vi.fn((request) => reader.getLatestTransactionCount(request)),
    getBlockNumber: vi.fn(() => reader.getBlockNumber()),
    getBlockTransactions: vi.fn((request) => reader.getBlockTransactions(request))
  }
  const journal = options.journal ?? new DurableJournal()
  const subject = await MatchSealWallet.create(config(options.walletConfig), {
    createWdk: async () => ({ runtime, account }),
    createReadClient: () => reader,
    createPrimaryReadClient: () => primaryReader,
    recoverTypedDataAddress: vi.fn(),
    now: () => now,
    actionJournal: journal
  })
  return {
    subject,
    send,
    approve,
    quote,
    getFeeRates,
    wdkReceipt,
    publicReceipt,
    transaction,
    estimateGas,
    reader,
    primaryReader,
    journal,
    account,
    runtime
  }
}

const fund: VaultAction = { kind: 'fund' }

function transactionData(action: VaultAction): Hex {
  const encoded = encodeVaultAction(action, config())
  if (encoded.mode === 'approve') {
    return encodeFunctionData({
      abi: ERC20_APPROVE_ABI,
      functionName: 'approve',
      args: [config().vaultAddress, encoded.amount]
    })
  }
  return encoded.data as Hex
}

function recordedTransaction(action: VaultAction, overrides: Record<string, unknown> = {}) {
  return {
    hash: hash.transaction,
    from: address.account,
    to: action.kind === 'approveFunding' ? address.asset : address.vault,
    input: transactionData(action),
    value: 0n,
    chainId: 11_155_111n,
    nonce: 9n,
    gas: 1_000n,
    maxFeePerGas: 10n,
    blockHash: hash.block,
    blockNumber: receiptBlockNumber,
    ...overrides
  }
}

describe('quotes and sends through WDK', () => {
  it('rejects a stale expected report before broadcasting a report-bound action', async () => {
    const action: VaultAction = {
      kind: 'openDispute',
      reasonHash: hash.reason,
      expectedReportHash: hash.evidence
    }
    const { subject, send } = await setup({
      accountAddress: address.home,
      reads: { funded: true, disputed: false, proposedReportHash: hash.report }
    })

    await expect(subject.sendVaultAction(action)).rejects.toMatchObject({ code: 'ACTION_NOT_ALLOWED' })
    expect(send).not.toHaveBeenCalled()
  })

  it('reads native and token balances through WDK', async () => {
    const { subject } = await setup()
    await expect(subject.readBalance()).resolves.toEqual({ native: 123n, token: 456n })
  })

  it('quotes with WDK fee rates and a stable action id', async () => {
    const { subject, quote, getFeeRates } = await setup()
    const first = await subject.estimateVaultAction(fund)
    const second = await subject.estimateVaultAction(fund)
    expect(first).toEqual({
      actionId: second.actionId,
      fee: 10_000n,
      feeRate: 10n,
      wdkEstimatedFee: 21_000n
    })
    expect(getFeeRates).toHaveBeenCalledWith('sepolia')
    expect(quote).toHaveBeenCalledTimes(2)
  })

  it('blocks per-gas and total fee caps before sending', async () => {
    const highRate = await setup({ feeRate: 101n })
    await expect(highRate.subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'FEE_CAP_EXCEEDED' })
    expect(highRate.send).not.toHaveBeenCalled()

    const highTotal = await setup({ feeRate: 100n, gasLimits: [1_001n] })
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

  it('uses exact approval calldata and bound verifier nonce through WDK sendTransaction', async () => {
    const { subject, approve, send, quote } = await setup({ pendingNonces: [9n, 10n] })
    await subject.sendVaultAction({ kind: 'approveFunding', amount: 1_000_000n })
    expect(approve).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      to: address.asset,
      value: 0n,
      data: expect.stringMatching(/^0x095ea7b3/),
      nonce: 9,
      gasLimit: 1_000n,
      maxFeePerGas: 10n
    }))

    await subject.sendVaultAction(fund)
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      to: address.vault,
      value: 0n,
      chainId: 11_155_111n,
      nonce: 10,
      gasLimit: 1_000n,
      maxFeePerGas: 10n
    })
    expect(quote.mock.calls.map((call) => (call.at(0) as { readonly nonce?: number } | undefined)?.nonce))
      .toEqual([undefined, 9, undefined, 10])
  })

  it('rejects a WDK prequote above maxTotalFee before journal admission', async () => {
    const { subject, send, journal } = await setup({ feeRate: 100n, gasLimits: [1_000n], quoteFee: 110_001n })
    await expect(subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'FEE_CAP_EXCEEDED' })
    expect(send).not.toHaveBeenCalled()
    expect((journal as DurableJournal).records.size).toBe(0)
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

  it('fails closed on conflicting one-shot actions within one wallet instance', async () => {
    let release: ((value: { readonly hash: Hex; readonly fee: bigint }) => void) | undefined
    const pending = new Promise<{ readonly hash: Hex; readonly fee: bigint }>((resolve) => { release = resolve })
    const { subject, send } = await setup({
      accountAddress: address.home,
      send: () => pending,
      reads: { funded: true, proposedReportHash: hash.report }
    })
    const first = subject.sendVaultAction({
      kind: 'openDispute', reasonHash: hash.evidence, expectedReportHash: hash.report
    })
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
    await expect(subject.sendVaultAction({
      kind: 'openDispute', reasonHash: hash.transaction, expectedReportHash: hash.report
    }))
      .rejects.toMatchObject({ code: 'CONFLICTING_ACTION' })
    release?.({ hash: hash.transaction, fee: 21_000n })
    await expect(first).resolves.toMatchObject({ hash: hash.transaction, state: 'submitted' })
  })

  it('fails closed on conflicting one-shot actions across wallet instances sharing a journal', async () => {
    let release: ((value: { readonly hash: Hex; readonly fee: bigint }) => void) | undefined
    const pending = new Promise<{ readonly hash: Hex; readonly fee: bigint }>((resolve) => { release = resolve })
    const journal = new DurableJournal()
    const first = await setup({
      journal,
      accountAddress: address.home,
      send: () => pending,
      reads: { funded: true, proposedReportHash: hash.report }
    })
    const second = await setup({
      journal,
      accountAddress: address.home,
      reads: { funded: true, proposedReportHash: hash.report }
    })
    const firstSend = first.subject.sendVaultAction({
      kind: 'openDispute', reasonHash: hash.evidence, expectedReportHash: hash.report
    })
    await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce())
    await expect(second.subject.sendVaultAction({
      kind: 'openDispute', reasonHash: hash.transaction, expectedReportHash: hash.report
    }))
      .rejects.toMatchObject({ code: 'CONFLICTING_ACTION' })
    expect(second.send).not.toHaveBeenCalled()
    release?.({ hash: hash.transaction, fee: 21_000n })
    await expect(firstSend).resolves.toMatchObject({ hash: hash.transaction, state: 'submitted' })
  })

  it('fails closed when a different action tries to reuse the same account/chain/vault/nonce reservation', async () => {
    let release: ((value: { readonly hash: Hex; readonly fee: bigint }) => void) | undefined
    const pending = new Promise<{ readonly hash: Hex; readonly fee: bigint }>((resolve) => { release = resolve })
    const journal = new DurableJournal()
    const first = await setup({ journal, send: () => pending })
    const second = await setup({ journal })
    const firstSend = first.subject.sendVaultAction({ kind: 'approveFunding', amount: 1_000_000n })
    await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce())
    await expect(second.subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'CONFLICTING_ACTION' })
    expect(second.send).not.toHaveBeenCalled()
    release?.({ hash: hash.transaction, fee: 21_000n })
    await expect(firstSend).resolves.toMatchObject({ hash: hash.transaction, state: 'submitted' })
  })

  it('reserves a nonce globally across concurrent wallets for two vaults on the same account and chain', async () => {
    const gate = deferred<{ readonly hash: Hex; readonly fee: bigint }>()
    const journal = new DurableJournal()
    const first = await setup({ journal, send: () => gate.promise })
    const second = await setup({ journal, walletConfig: { vaultAddress: address.secondVault } })

    const firstSend = first.subject.sendVaultAction(fund)
    await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce())
    await expect(second.subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'CONFLICTING_ACTION' })
    expect(second.send).not.toHaveBeenCalled()
    expect(journal.reservationRequests.length).toBeGreaterThan(0)
    for (const request of journal.reservationRequests) {
      expect(Object.keys(request).sort()).toEqual(['account', 'chainId', 'nonce'])
    }

    gate.resolve({ hash: hash.transaction, fee: 21_000n })
    await expect(firstSend).resolves.toMatchObject({ state: 'submitted' })
  })

  it('rejects verifier pending nonces above Number.MAX_SAFE_INTEGER before quote admission or send', async () => {
    const { subject, quote, send, journal } = await setup({ pendingNonce: BigInt(Number.MAX_SAFE_INTEGER) + 1n })
    await expect(subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'RPC_FAILED' })
    expect(quote).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
    expect((journal as DurableJournal).records.size).toBe(0)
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
  it('recovers the exact mined sender/nonce transaction after a crash immediately after WDK send', async () => {
    const journal = new CrashAfterBroadcastJournal()
    const first = await setup({ journal, blockNumbers: [receiptBlockNumber - 1n] })
    await expect(first.subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'JOURNAL_FAILED' })
    expect(first.send).toHaveBeenCalledOnce()

    const fundedLog = eventLog(address.vault, 'Funded', {
      fixtureId: hash.fixture,
      organizer: address.organizer,
      amount: 1_000_000n
    })
    const receipts = successReceipts([fundedLog])
    const second = await setup({
      journal,
      reads: { funded: true },
      wdkReceipt: async () => receipts.wdk,
      publicReceipt: async () => receipts.public,
      transaction: async () => recordedTransaction(fund)
    })
    const recovered = recordedTransaction(fund)
    Object.assign(second.reader, {
      getLatestTransactionCount: vi.fn(async () => 10n),
      getBlockTransactions: vi.fn(async () => ({
        hash: hash.block,
        number: receiptBlockNumber,
        transactions: [recovered]
      }))
    })
    Object.assign(second.primaryReader, {
      getLatestTransactionCount: vi.fn(async () => 10n),
      getPendingTransactionCount: vi.fn(async () => 10n),
      getBlockNumber: vi.fn(async () => receiptBlockNumber),
      getBlockTransactions: vi.fn(async () => ({
        hash: hash.block,
        number: receiptBlockNumber,
        transactions: [recovered]
      }))
    })

    await expect(second.subject.reconcileVaultAction(fund)).resolves.toMatchObject({
      state: 'confirmed',
      hash: hash.transaction
    })
    expect(second.send).not.toHaveBeenCalled()
  })

  it('recovers a mined sender/nonce transaction after it ages beyond the recent-block window', async () => {
    const journal = new CrashAfterBroadcastJournal()
    const first = await setup({
      journal,
      blockNumbers: [receiptBlockNumber - 1n]
    })
    await expect(first.subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'JOURNAL_FAILED' })
    expect(first.send).toHaveBeenCalledOnce()

    const fundedLog = eventLog(address.vault, 'Funded', {
      fixtureId: hash.fixture,
      organizer: address.organizer,
      amount: 1_000_000n
    })
    const receipts = successReceipts([fundedLog])
    const tip = receiptBlockNumber + 500n
    const recovered = recordedTransaction(fund)
    const restarted = await setup({
      journal,
      blockNumbers: [tip],
      reads: { funded: true },
      wdkReceipt: async () => receipts.wdk,
      publicReceipt: async () => receipts.public,
      transaction: async () => recovered
    })
    const blockWithRecoveredTransaction = async ({ blockNumber }: { blockNumber: bigint }) => ({
      hash: hash.block,
      number: blockNumber,
      transactions: blockNumber === receiptBlockNumber ? [recovered] : []
    })
    Object.assign(restarted.reader, {
      getLatestTransactionCount: vi.fn(async () => 10n),
      getPendingTransactionCount: vi.fn(async () => 10n),
      getBlockNumber: vi.fn(async () => tip),
      getBlockTransactions: vi.fn(blockWithRecoveredTransaction)
    })
    Object.assign(restarted.primaryReader, {
      getLatestTransactionCount: vi.fn(async () => 10n),
      getPendingTransactionCount: vi.fn(async () => 10n),
      getBlockNumber: vi.fn(async () => tip),
      getBlockTransactions: vi.fn(blockWithRecoveredTransaction)
    })

    await expect(restarted.subject.reconcileVaultAction(fund)).resolves.toMatchObject({
      state: 'confirmed',
      hash: hash.transaction
    })
    expect(restarted.send).not.toHaveBeenCalled()
  })

  it('keeps a hashless admitted send unknown when both RPC views temporarily report its nonce unused', async () => {
    const journal = new DurableJournal()
    const first = await setup({ journal, send: async () => { throw new Error('transport lost before broadcast') } })
    await expect(first.subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'BROADCAST_UNKNOWN' })

    const restarted = await setup({ journal, pendingNonce: 9n })
    Object.assign(restarted.reader, {
      getLatestTransactionCount: vi.fn(async () => 9n),
      getBlockTransactions: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => ({
        hash: hash.block,
        number: blockNumber,
        transactions: []
      }))
    })
    Object.assign(restarted.primaryReader, {
      getLatestTransactionCount: vi.fn(async () => 9n),
      getPendingTransactionCount: vi.fn(async () => 9n),
      getBlockTransactions: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => ({
        hash: hash.block,
        number: blockNumber,
        transactions: []
      }))
    })
    await expect(restarted.subject.reconcileVaultAction(fund)).resolves.toMatchObject({ state: 'unknown' })
    expect([...((journal as DurableJournal).records.values())][0]).toMatchObject({ state: 'unknown' })
    expect(restarted.send).not.toHaveBeenCalled()
  })

  it('closes a verified reverted generation and permits a fresh nonce generation', async () => {
    const journal = new CrashAfterBroadcastJournal()
    const firstAction = { kind: 'fund', attemptGeneration: 0 } as VaultAction
    const secondAction = { kind: 'fund', attemptGeneration: 1 } as VaultAction
    const first = await setup({ journal, blockNumbers: [receiptBlockNumber - 1n] })
    await expect(first.subject.sendVaultAction(firstAction)).rejects.toMatchObject({ code: 'JOURNAL_FAILED' })

    const revertedReceipt = {
      hash: hash.transaction,
      status: 0,
      blockHash: hash.block,
      blockNumber: receiptBlockNumber,
      logs: []
    } satisfies WdkReceipt
    const restarted = await setup({
      journal,
      pendingNonce: 10n,
      wdkReceipt: async () => revertedReceipt,
      publicReceipt: async () => ({
        transactionHash: hash.transaction,
        status: 'reverted',
        blockHash: hash.block,
        blockNumber: receiptBlockNumber,
        logs: []
      }),
      transaction: async () => recordedTransaction(firstAction)
    })
    Object.assign(restarted.reader, {
      getLatestTransactionCount: vi.fn(async () => 10n),
      getBlockTransactions: vi.fn(async () => ({
        hash: hash.block,
        number: receiptBlockNumber,
        transactions: [recordedTransaction(firstAction)]
      }))
    })
    Object.assign(restarted.primaryReader, {
      getLatestTransactionCount: vi.fn(async () => 10n),
      getPendingTransactionCount: vi.fn(async () => 10n),
      getBlockNumber: vi.fn(async () => receiptBlockNumber),
      getBlockTransactions: vi.fn(async () => ({
        hash: hash.block,
        number: receiptBlockNumber,
        transactions: [recordedTransaction(firstAction)]
      }))
    })
    await expect(restarted.subject.reconcileVaultAction(firstAction)).resolves.toMatchObject({
      state: 'reverted',
      hash: hash.transaction
    })
    await expect(restarted.subject.sendVaultAction(secondAction)).resolves.toMatchObject({ state: 'submitted' })
    expect(restarted.send).toHaveBeenCalledOnce()
  })

  it('returns explicit recoverable unknown without an automatic second broadcast', async () => {
    const { subject, send } = await setup({ send: async () => { throw new Error('timeout with sensitive detail') } })
    await expect(subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'BROADCAST_UNKNOWN' })
    await expect(subject.sendVaultAction(fund)).resolves.toMatchObject({ state: 'unknown' })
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

  it('keeps a hashless unknown recoverable across wallet recreation', async () => {
    const journal = new DurableJournal()
    const first = await setup({ journal, send: async () => { throw new Error('timeout') } })
    await expect(first.subject.sendVaultAction(fund)).rejects.toMatchObject({ code: 'BROADCAST_UNKNOWN' })
    const second = await setup({ journal, send: async () => ({ hash: hash.secondTransaction, fee: 21_000n }) })
    await expect(second.subject.sendVaultAction(fund)).resolves.toMatchObject({ state: 'unknown' })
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
  it('broadcasts and confirms through the production protected journal with a frozen clock', async () => {
    const productionModuleUrl = new URL('../../../apps/desktop/src/main/production.ts', import.meta.url).href
    const { createProtectedActionJournal } = await import(productionModuleUrl) as {
      createProtectedActionJournal(store: unknown): ActionJournal
    }
    const records = new Map<string, string>()
    const journal = createProtectedActionJournal({
      read: async (recordId: string) => records.get(recordId) ?? null,
      write: async (recordId: string, value: string) => { records.set(recordId, value) },
      createIfAbsent: async (recordId: string, value: string) => {
        if (records.has(recordId)) return 'exists'
        records.set(recordId, value)
        return 'inserted'
      }
    })
    const fundedLog = eventLog(address.vault, 'Funded', {
      fixtureId: hash.fixture,
      organizer: address.organizer,
      amount: 1_000_000n
    })
    const receipts = successReceipts([fundedLog])
    const run = await setup({
      journal,
      wdkReceipt: async () => receipts.wdk,
      publicReceipt: async () => receipts.public,
      transaction: async () => recordedTransaction(fund)
    })
    let funded = false
    const baseRead = vi.mocked(run.reader.readContract).getMockImplementation()
    if (baseRead === undefined) throw new Error('missing read mock')
    vi.mocked(run.reader.readContract).mockImplementation(async (request) =>
      request.functionName === 'funded' ? funded : baseRead(request))

    await expect(run.subject.sendVaultAction(fund)).resolves.toMatchObject({ state: 'submitted', hash: hash.transaction })
    funded = true
    await expect(run.subject.waitForReceipt(fund, hash.transaction)).resolves.toMatchObject({
      state: 'confirmed',
      hash: hash.transaction
    })
    expect(run.send).toHaveBeenCalledOnce()
    expect([...records.keys()].filter((key) => key.startsWith('journal-transition-'))).toHaveLength(2)
  })

  it('treats pending receipts as pending and reverted receipts as failed', async () => {
    const pending = await setup()
    await expect(pending.subject.sendVaultAction(fund)).resolves.toMatchObject({ hash: hash.transaction })
    await expect(pending.subject.waitForReceipt(fund, hash.transaction)).resolves.toMatchObject({
      hash: hash.transaction,
      state: 'pending'
    })

    const reverted = await setup({
      wdkReceipt: async () => ({
        hash: hash.transaction,
        status: 0,
        blockHash: hash.block,
        blockNumber: receiptBlockNumber,
        logs: []
      }),
      publicReceipt: async () => ({
        transactionHash: hash.transaction,
        status: 'reverted',
        blockHash: hash.block,
        blockNumber: receiptBlockNumber,
        logs: []
      }),
      transaction: async () => ({
        hash: hash.transaction,
        from: address.account,
        to: address.vault,
        input: transactionData(fund),
        value: 0n,
        chainId: 11_155_111n,
        nonce: 9n
      })
    })
    await expect(reverted.subject.sendVaultAction(fund)).resolves.toMatchObject({ hash: hash.transaction })
    await expect(reverted.subject.waitForReceipt(fund, hash.transaction)).resolves.toMatchObject({
      state: 'reverted', hash: hash.transaction
    })
  })

  it('keeps a depth-confirmed reverted logical action terminal instead of automatically rebroadcasting', async () => {
    const run = await setup({
      wdkReceipt: async () => ({
        hash: hash.transaction,
        status: 0,
        blockHash: hash.block,
        blockNumber: receiptBlockNumber,
        logs: []
      }),
      publicReceipt: async () => ({
        transactionHash: hash.transaction,
        status: 'reverted',
        blockHash: hash.block,
        blockNumber: receiptBlockNumber,
        logs: []
      }),
      transaction: async () => recordedTransaction(fund)
    })
    await run.subject.sendVaultAction(fund)
    await expect(run.subject.waitForReceipt(fund, hash.transaction))
      .resolves.toMatchObject({ state: 'reverted', hash: hash.transaction })
    await expect(run.subject.sendVaultAction(fund))
      .resolves.toMatchObject({ state: 'reverted', hash: hash.transaction })
    expect(run.send).toHaveBeenCalledOnce()
  })

  it.each([
    ['WDK success and verifier reverted', 1, 'reverted'],
    ['WDK reverted and verifier success', 0, 'success']
  ] as const)('keeps provider disagreement nonterminal for %s and rechecks later', async (_name, wdkStatus, publicStatus) => {
    const fundedLog = eventLog(address.vault, 'Funded', {
      fixtureId: hash.fixture,
      organizer: address.organizer,
      amount: 1_000_000n
    })
    let disagree = true
    const run = await setup({
      wdkReceipt: async () => ({
        hash: hash.transaction,
        status: disagree ? wdkStatus : 1,
        blockHash: hash.block,
        blockNumber: receiptBlockNumber,
        logs: [fundedLog]
      }),
      publicReceipt: async () => ({
        transactionHash: hash.transaction,
        status: disagree ? publicStatus : 'success',
        blockHash: hash.block,
        blockNumber: receiptBlockNumber,
        logs: [fundedLog]
      }),
      transaction: async () => recordedTransaction(fund)
    })
    let funded = false
    const baseRead = vi.mocked(run.reader.readContract).getMockImplementation()
    if (baseRead === undefined) throw new Error('missing read mock')
    vi.mocked(run.reader.readContract).mockImplementation(async (request) =>
      request.functionName === 'funded' ? funded : baseRead(request))

    await run.subject.sendVaultAction(fund)
    funded = true
    await expect(run.subject.waitForReceipt(fund, hash.transaction))
      .rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })
    expect([...((run.journal as DurableJournal).records.values())][0]).toMatchObject({ state: 'submitted' })

    disagree = false
    await expect(run.subject.reconcileVaultAction(fund)).resolves.toMatchObject({ state: 'confirmed' })
    expect(run.send).toHaveBeenCalledOnce()
  })

  it('returns pending when a successful receipt is still in the tip block', async () => {
    const fundedLog = eventLog(address.vault, 'Funded', {
      fixtureId: hash.fixture,
      organizer: address.organizer,
      amount: 1_000_000n
    })
    const receipts = successReceipts([fundedLog])
    const run = await setup({
      wdkReceipt: async () => receipts.wdk,
      publicReceipt: async () => receipts.public,
      transaction: async () => recordedTransaction(fund),
      blockNumbers: [receiptBlockNumber]
    })
    let funded = false
    const baseRead = vi.mocked(run.reader.readContract).getMockImplementation()
    if (baseRead === undefined) throw new Error('missing read mock')
    vi.mocked(run.reader.readContract).mockImplementation(async (request) =>
      request.functionName === 'funded' ? funded : baseRead(request))

    await run.subject.sendVaultAction(fund)
    funded = true
    await expect(run.subject.waitForReceipt(fund, hash.transaction)).resolves.toMatchObject({ state: 'pending' })
    expect(run.wdkReceipt).toHaveBeenCalledOnce()
    expect(run.publicReceipt).toHaveBeenCalledOnce()
    expect(run.transaction).toHaveBeenCalledOnce()
    expect(run.reader.getBlock).not.toHaveBeenCalled()
  })

  it('requires matching successful WDK and independent Sepolia receipts', async () => {
    const fundedLog = eventLog(address.vault, 'Funded', {
      fixtureId: hash.fixture,
      organizer: address.organizer,
      amount: 1_000_000n
    })
    const mismatch = await setup({
      wdkReceipt: async () => ({
        hash: hash.secondTransaction,
        status: 1,
        blockHash: hash.block,
        blockNumber: receiptBlockNumber,
        logs: [fundedLog]
      }),
      publicReceipt: async () => ({
        transactionHash: hash.transaction,
        status: 'success',
        blockHash: hash.block,
        blockNumber: receiptBlockNumber,
        logs: [fundedLog]
      }),
      transaction: async () => ({
        hash: hash.transaction,
        from: address.account,
        to: address.vault,
        input: transactionData(fund),
        value: 0n,
        chainId: 11_155_111n,
        nonce: 9n
      })
    })
    await expect(mismatch.subject.sendVaultAction(fund)).resolves.toMatchObject({ hash: hash.transaction })
    await expect(mismatch.subject.waitForReceipt(fund, hash.transaction)).rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })

    const receipts = successReceipts([fundedLog])
    const success = await setup({
      wdkReceipt: async () => receipts.wdk,
      publicReceipt: async () => receipts.public,
      transaction: async () => ({
        hash: hash.transaction,
        from: address.account,
        to: address.vault,
        input: transactionData(fund),
        value: 0n,
        chainId: 11_155_111n,
        nonce: 9n
      })
    })
    let funded = false
    const successRead = vi.mocked(success.reader.readContract).getMockImplementation()
    if (successRead === undefined) throw new Error('missing read mock')
    vi.mocked(success.reader.readContract).mockImplementation(async (request) => {
      if (request.functionName === 'funded') return funded
      return successRead(request)
    })
    await expect(success.subject.sendVaultAction(fund)).resolves.toMatchObject({ hash: hash.transaction })
    funded = true
    const confirmed = await success.subject.waitForReceipt(fund, hash.transaction)
    expect(confirmed).toMatchObject({
      hash: hash.transaction,
      state: 'confirmed',
      evidence: {
        actionId: expect.any(String),
        kind: 'fund',
        txHash: hash.transaction,
        sender: address.account,
        destination: address.vault,
        calldataHash: keccak256(transactionData(fund)),
        nonce: 9n,
        gasLimit: 1_000n,
        maxFeePerGas: 10n,
        contractFixtureId: hash.fixture,
        fixtureConfigHash: hash.fixtureConfig,
        blockHash: hash.block,
        blockNumber: receiptBlockNumber,
        primaryRpcHost: 'rpc.sepolia.example',
        verificationRpcHost: 'verify.sepolia.example'
      }
    })
    expect(Object.isFrozen(confirmed.evidence)).toBe(true)
    expect(confirmed.evidence).not.toHaveProperty('reportHash')
  })

  it('emits discriminated settle evidence with the exact event-verified report and contract fixture bindings', async () => {
    const settlementApproval = {
      reportHash: hash.report,
      nonce: 4n,
      deadline: now + 1_800n,
      signature: `0x${'66'.repeat(65)}` as Hex
    }
    const settleAction: VaultAction = {
      kind: 'settle',
      homeApproval: settlementApproval,
      awayApproval: { ...settlementApproval, signature: `0x${'67'.repeat(65)}` as Hex }
    }
    const receipts = successReceipts([eventLog(address.vault, 'Settled', {
      fixtureId: hash.fixture,
      reportHash: hash.report,
      referee: address.referee,
      amount: 1_000_000n
    })])
    const run = await setup({
      reads: { funded: true, proposedReportHash: hash.report },
      wdkReceipt: async () => receipts.wdk,
      publicReceipt: async () => receipts.public,
      transaction: async () => recordedTransaction(settleAction)
    })
    let settled = false
    const baseRead = vi.mocked(run.reader.readContract).getMockImplementation()
    if (baseRead === undefined) throw new Error('missing read mock')
    vi.mocked(run.reader.readContract).mockImplementation(async (request) =>
      request.functionName === 'settled' ? settled : baseRead(request))

    await run.subject.sendVaultAction(settleAction)
    settled = true
    const confirmed = await run.subject.waitForReceipt(settleAction, hash.transaction)
    const evidence = confirmed.evidence
    if (evidence === undefined || evidence.kind !== 'settle') throw new Error('missing settle evidence')
    const typedReportHash: Hex = evidence.reportHash
    expect(typedReportHash).toBe(hash.report)
    expect(evidence).toMatchObject({
      contractFixtureId: hash.fixture,
      fixtureConfigHash: hash.fixtureConfig,
      reportHash: hash.report,
      blockHash: hash.block,
      blockNumber: receiptBlockNumber
    })
  })

  it('rejects a hash or action that was not durably recorded', async () => {
    const run = await setup()
    await expect(run.subject.sendVaultAction(fund)).resolves.toMatchObject({ hash: hash.transaction })
    await expect(run.subject.waitForReceipt(fund, hash.secondTransaction))
      .rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })
    await expect(run.subject.waitForReceipt({ kind: 'refund' }, hash.transaction))
      .rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })
  })

  it('rejects receipt confirmation when the fetched transaction fields do not match the journaled intent', async () => {
    const run = await setup({
      wdkReceipt: async () => successReceipts([eventLog(address.vault, 'Funded', {
        fixtureId: hash.fixture,
        organizer: address.organizer,
        amount: 1_000_000n
      })]).wdk,
      publicReceipt: async () => successReceipts([eventLog(address.vault, 'Funded', {
        fixtureId: hash.fixture,
        organizer: address.organizer,
        amount: 1_000_000n
      })]).public,
      transaction: async () => ({
        hash: hash.transaction,
        from: address.home,
        to: address.vault,
        input: transactionData(fund),
        value: 0n,
        chainId: 11_155_111n,
        nonce: 9n
      })
    })
    await expect(run.subject.sendVaultAction(fund)).resolves.toMatchObject({ hash: hash.transaction })
    await expect(run.subject.waitForReceipt(fund, hash.transaction))
      .rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })
  })

  it.each([
    ['gas', { gas: 999n }],
    ['maxFeePerGas', { maxFeePerGas: 11n }],
    ['blockHash', { blockHash: hash.secondBlock }],
    ['blockNumber', { blockNumber: receiptBlockNumber + 1n }],
    ['unsafe integer', { gas: Number.MAX_SAFE_INTEGER + 1 }],
    ['noncanonical quantity', { blockNumber: '0x07b' }]
  ] as const)('rejects transaction evidence with mismatched or malformed %s', async (_field, override) => {
    const fundedLog = eventLog(address.vault, 'Funded', {
      fixtureId: hash.fixture,
      organizer: address.organizer,
      amount: 1_000_000n
    })
    const receipts = successReceipts([fundedLog])
    const run = await setup({
      wdkReceipt: async () => receipts.wdk,
      publicReceipt: async () => receipts.public,
      transaction: async () => recordedTransaction(fund, override)
    })
    let funded = false
    const baseRead = vi.mocked(run.reader.readContract).getMockImplementation()
    if (baseRead === undefined) throw new Error('missing read mock')
    vi.mocked(run.reader.readContract).mockImplementation(async (request) =>
      request.functionName === 'funded' ? funded : baseRead(request))

    await run.subject.sendVaultAction(fund)
    funded = true
    await expect(run.subject.waitForReceipt(fund, hash.transaction))
      .rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })
  })

  it('revalidates confirmed records instead of trusting the stored label', async () => {
    const receipts = successReceipts([eventLog(address.vault, 'Funded', {
      fixtureId: hash.fixture,
      organizer: address.organizer,
      amount: 1_000_000n
    })])
    const run = await setup({
      wdkReceipt: async () => receipts.wdk,
      publicReceipt: async () => receipts.public,
      transaction: async () => ({
        hash: hash.transaction,
        from: address.account,
        to: address.vault,
        input: transactionData(fund),
        value: 0n,
        chainId: 11_155_111n,
        nonce: 9n
      })
    })
    let funded = false
    const read = vi.mocked(run.reader.readContract).getMockImplementation()
    if (read === undefined) throw new Error('missing read mock')
    vi.mocked(run.reader.readContract).mockImplementation(async (request) => {
      if (request.functionName === 'funded') return funded
      return read(request)
    })
    await expect(run.subject.sendVaultAction(fund)).resolves.toMatchObject({ hash: hash.transaction })
    funded = true
    await expect(run.subject.waitForReceipt(fund, hash.transaction)).resolves.toMatchObject({ state: 'confirmed' })
    run.transaction.mockResolvedValueOnce(recordedTransaction(fund, { to: address.asset, input: '0x' }))
    funded = false
    await expect(run.subject.reconcileVaultAction(fund)).rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })
  })

  it('detects a receipt reorg during the confirmation threshold and confirms only a later stable anchor', async () => {
    const fundedLog = eventLog(address.vault, 'Funded', {
      fixtureId: hash.fixture,
      organizer: address.organizer,
      amount: 1_000_000n
    })
    let wdkCalls = 0
    let publicCalls = 0
    let transactionCalls = 0
    const anchor = (call: number) => call === 0
      ? { blockHash: hash.block, blockNumber: receiptBlockNumber }
      : { blockHash: hash.secondBlock, blockNumber: receiptBlockNumber + 1n }
    const run = await setup({
      wdkReceipt: async () => ({
        hash: hash.transaction,
        status: 1,
        ...anchor(wdkCalls++),
        logs: [fundedLog]
      }),
      publicReceipt: async () => ({
        transactionHash: hash.transaction,
        status: 'success',
        ...anchor(publicCalls++),
        logs: [fundedLog]
      }),
      transaction: async () => recordedTransaction(fund, anchor(transactionCalls++)),
      blockNumbers: [receiptBlockNumber + 13n],
      canonicalBlockHashes: [hash.secondBlock]
    })
    let funded = false
    const baseRead = vi.mocked(run.reader.readContract).getMockImplementation()
    if (baseRead === undefined) throw new Error('missing read mock')
    vi.mocked(run.reader.readContract).mockImplementation(async (request) =>
      request.functionName === 'funded' ? funded : baseRead(request))

    await run.subject.sendVaultAction(fund)
    funded = true
    await expect(run.subject.waitForReceipt(fund, hash.transaction))
      .rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })
    await expect(run.subject.reconcileVaultAction(fund)).resolves.toMatchObject({
      state: 'confirmed',
      evidence: { blockHash: hash.secondBlock, blockNumber: receiptBlockNumber + 1n }
    })
    expect(run.send).toHaveBeenCalledOnce()
    expect(run.wdkReceipt).toHaveBeenCalledTimes(4)
    expect(run.publicReceipt).toHaveBeenCalledTimes(4)
    expect(run.transaction).toHaveBeenCalledTimes(4)
  })

  it('detects a replacement transaction identity on the post-threshold refetch without terminalizing the action', async () => {
    const fundedLog = eventLog(address.vault, 'Funded', {
      fixtureId: hash.fixture,
      organizer: address.organizer,
      amount: 1_000_000n
    })
    const receipts = successReceipts([fundedLog])
    let transactionCalls = 0
    const run = await setup({
      wdkReceipt: async () => receipts.wdk,
      publicReceipt: async () => receipts.public,
      transaction: async () => recordedTransaction(fund, transactionCalls++ === 1
        ? { hash: hash.secondTransaction }
        : {})
    })
    let funded = false
    const baseRead = vi.mocked(run.reader.readContract).getMockImplementation()
    if (baseRead === undefined) throw new Error('missing read mock')
    vi.mocked(run.reader.readContract).mockImplementation(async (request) =>
      request.functionName === 'funded' ? funded : baseRead(request))

    await run.subject.sendVaultAction(fund)
    funded = true
    await expect(run.subject.waitForReceipt(fund, hash.transaction))
      .rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })
    expect([...((run.journal as DurableJournal).records.values())][0]).toMatchObject({ state: 'submitted' })
    await expect(run.subject.reconcileVaultAction(fund)).resolves.toMatchObject({ state: 'confirmed' })
    expect(run.send).toHaveBeenCalledOnce()
  })

  it('checks the canonical block hash both before and after historical state reads', async () => {
    const fundedLog = eventLog(address.vault, 'Funded', {
      fixtureId: hash.fixture,
      organizer: address.organizer,
      amount: 1_000_000n
    })
    const receipts = successReceipts([fundedLog])
    const run = await setup({
      wdkReceipt: async () => receipts.wdk,
      publicReceipt: async () => receipts.public,
      transaction: async () => recordedTransaction(fund),
      canonicalBlockHashes: [hash.block, hash.secondBlock]
    })
    let funded = false
    const baseRead = vi.mocked(run.reader.readContract).getMockImplementation()
    if (baseRead === undefined) throw new Error('missing read mock')
    vi.mocked(run.reader.readContract).mockImplementation(async (request) =>
      request.functionName === 'funded' ? funded : baseRead(request))

    await run.subject.sendVaultAction(fund)
    funded = true
    await expect(run.subject.waitForReceipt(fund, hash.transaction))
      .rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })
    expect(run.reader.getBlock).toHaveBeenCalledTimes(2)
    expect(run.reader.readContract).toHaveBeenCalledWith(expect.objectContaining({
      functionName: 'funded',
      blockHash: hash.block,
      requireCanonical: true
    }))
  })

  it('rechecks confirmation depth after historical state validation before emitting evidence', async () => {
    const fundedLog = eventLog(address.vault, 'Funded', {
      fixtureId: hash.fixture,
      organizer: address.organizer,
      amount: 1_000_000n
    })
    const receipts = successReceipts([fundedLog])
    const run = await setup({
      wdkReceipt: async () => receipts.wdk,
      publicReceipt: async () => receipts.public,
      transaction: async () => recordedTransaction(fund),
      blockNumbers: [
        receiptBlockNumber + 12n,
        receiptBlockNumber + 12n,
        receiptBlockNumber + 12n,
        receiptBlockNumber + 11n
      ]
    })
    let funded = false
    const baseRead = vi.mocked(run.reader.readContract).getMockImplementation()
    if (baseRead === undefined) throw new Error('missing read mock')
    vi.mocked(run.reader.readContract).mockImplementation(async (request) =>
      request.functionName === 'funded' ? funded : baseRead(request))

    await run.subject.sendVaultAction(fund)
    funded = true
    const result = await run.subject.waitForReceipt(fund, hash.transaction)
    expect(result).toMatchObject({ state: 'pending' })
    expect(result).not.toHaveProperty('evidence')
    expect(run.reader.getBlockNumber).toHaveBeenCalledTimes(4)
    expect([...((run.journal as DurableJournal).records.values())][0]).toMatchObject({ state: 'pending' })
  })

  it('requires historical vault fixture bindings before confirming an ERC20 approval', async () => {
    const approvalAction = { kind: 'approveFunding', amount: 1_000_000n } as const
    const approvalLog = eventLog(address.asset, 'Approval', {
      owner: address.account,
      spender: address.vault,
      value: approvalAction.amount
    })
    const receipts = successReceipts([approvalLog])
    const run = await setup({
      reads: { allowance: 0n },
      wdkReceipt: async () => receipts.wdk,
      publicReceipt: async () => receipts.public,
      transaction: async () => recordedTransaction(approvalAction)
    })
    const baseRead = vi.mocked(run.reader.readContract).getMockImplementation()
    if (baseRead === undefined) throw new Error('missing read mock')
    vi.mocked(run.reader.readContract).mockImplementation(async (request) => {
      if (request.functionName === 'allowance' && request.blockHash === hash.block) return approvalAction.amount
      if (request.functionName === 'fixtureConfigHash' && request.blockHash === hash.block) return hash.secondBlock
      return baseRead(request)
    })

    await run.subject.sendVaultAction(approvalAction)
    await expect(run.subject.waitForReceipt(approvalAction, hash.transaction))
      .rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })
    expect(run.reader.readContract).toHaveBeenCalledWith(expect.objectContaining({
      functionName: 'fixtureId',
      blockHash: hash.block,
      requireCanonical: true
    }))
    expect(run.reader.readContract).toHaveBeenCalledWith(expect.objectContaining({
      functionName: 'fixtureConfigHash',
      blockHash: hash.block,
      requireCanonical: true
    }))
  })

  it('rejects a successful receipt when the expected action event is missing from the exact verifier receipt', async () => {
    const run = await setup({
      wdkReceipt: async () => ({
        hash: hash.transaction,
        status: 1,
        blockHash: hash.block,
        blockNumber: receiptBlockNumber,
        logs: []
      }),
      publicReceipt: async () => ({
        transactionHash: hash.transaction,
        status: 'success',
        blockHash: hash.block,
        blockNumber: receiptBlockNumber,
        logs: []
      }),
      transaction: async () => ({
        hash: hash.transaction,
        from: address.account,
        to: address.vault,
        input: transactionData(fund),
        value: 0n,
        chainId: 11_155_111n,
        nonce: 9n
      })
    })
    await expect(run.subject.sendVaultAction(fund)).resolves.toMatchObject({ hash: hash.transaction })
    await expect(run.subject.waitForReceipt(fund, hash.transaction))
      .rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })
  })

  it('does not report success when the independent RPC drops', async () => {
    const dropped = await setup({
      wdkReceipt: async () => ({
        hash: hash.transaction,
        status: 1,
        blockHash: hash.block,
        blockNumber: receiptBlockNumber,
        logs: []
      }),
      publicReceipt: async () => { throw new Error('rpc dropped') }
    })
    await expect(dropped.subject.sendVaultAction(fund)).resolves.toMatchObject({ hash: hash.transaction })
    await expect(dropped.subject.waitForReceipt(fund, hash.transaction)).rejects.toMatchObject({
      code: 'RECONCILIATION_REQUIRED'
    })
  })

  it('sanitizes chain identity RPC failures during receipt checks', async () => {
    const dropped = await setup()
    await expect(dropped.subject.sendVaultAction(fund)).resolves.toMatchObject({ hash: hash.transaction })
    vi.mocked(dropped.reader.getChainId).mockRejectedValueOnce(
      new Error('full endpoint and provider internals')
    )
    const error = await dropped.subject.waitForReceipt(fund, hash.transaction).catch((failure: unknown) => failure)
    expect(error).toMatchObject({ code: 'RECONCILIATION_REQUIRED' })
    expect(JSON.stringify(error)).not.toContain('provider internals')
  })

  it('blocks approveFunding after funding and when the exact allowance already exists', async () => {
    const funded = await setup({ reads: { funded: true } })
    await expect(funded.subject.sendVaultAction({ kind: 'approveFunding', amount: 1_000_000n }))
      .rejects.toMatchObject({ code: 'ACTION_NOT_ALLOWED' })

    const approved = await setup({ reads: { allowance: 1_000_000n } })
    await expect(approved.subject.sendVaultAction({ kind: 'approveFunding', amount: 1_000_000n }))
      .rejects.toMatchObject({ code: 'ACTION_NOT_ALLOWED' })
  })

  it('requires the exact approved allowance at the canonical receipt block', async () => {
    const approvalAction: VaultAction = { kind: 'approveFunding', amount: 1_000_000n }
    const approvalReceipts = successReceipts([eventLog(address.asset, 'Approval', {
      owner: address.account,
      spender: address.vault,
      value: 1_000_000n
    })])
    const run = await setup({
      wdkReceipt: async () => approvalReceipts.wdk,
      publicReceipt: async () => approvalReceipts.public,
      transaction: async () => recordedTransaction(approvalAction),
      reads: { allowance: 0n }
    })
    const baseRead = vi.mocked(run.reader.readContract).getMockImplementation()
    if (baseRead === undefined) throw new Error('missing read mock')
    vi.mocked(run.reader.readContract).mockImplementation(async (request) => {
      if (request.functionName === 'allowance' && request.blockHash === hash.block) return 999_999n
      return baseRead(request)
    })

    await run.subject.sendVaultAction(approvalAction)
    await expect(run.subject.waitForReceipt(approvalAction, hash.transaction))
      .rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })
    expect(run.reader.readContract).toHaveBeenCalledWith({
      address: address.asset,
      functionName: 'allowance',
      args: [address.account, address.vault],
      blockHash: hash.block,
      requireCanonical: true
    })
  })

  it('keeps approveFunding confirmed after a later fund consumes the allowance because the receipt proof is transaction-bound', async () => {
    const approvalAction: VaultAction = { kind: 'approveFunding', amount: 1_000_000n }
    const approvalData = transactionData(approvalAction)
    const approvalReceipts = successReceipts([eventLog(address.asset, 'Approval', {
      owner: address.account,
      spender: address.vault,
      value: 1_000_000n
    })])
    const run = await setup({
      wdkReceipt: async () => approvalReceipts.wdk,
      publicReceipt: async () => approvalReceipts.public,
      transaction: async () => ({
        hash: hash.transaction,
        from: address.account,
        to: address.asset,
        input: approvalData,
        value: 0n,
        chainId: 11_155_111n,
        nonce: 9n
      }),
      reads: { allowance: 0n }
    })
    let funded = false
    const read = vi.mocked(run.reader.readContract).getMockImplementation()
    if (read === undefined) throw new Error('missing read mock')
    vi.mocked(run.reader.readContract).mockImplementation(async (request) => {
      if (request.functionName === 'allowance') return request.blockHash === hash.block ? 1_000_000n : 0n
      if (request.functionName === 'funded') return funded
      return read(request)
    })
    await expect(run.subject.sendVaultAction(approvalAction)).resolves.toMatchObject({ hash: hash.transaction })
    await expect(run.subject.waitForReceipt(approvalAction, hash.transaction)).resolves.toMatchObject({
      state: 'confirmed',
      evidence: expect.objectContaining({
        kind: 'approveFunding',
        destination: address.asset,
        calldataHash: keccak256(approvalData)
      })
    })
    funded = true
    await expect(run.subject.reconcileVaultAction(approvalAction)).resolves.toMatchObject({
      state: 'confirmed',
      evidence: expect.objectContaining({
        kind: 'approveFunding',
        txHash: hash.transaction
      })
    })
  })

  it('rejects receipts with mismatched block anchors or malformed timeout evidence', async () => {
    const timeoutAction: VaultAction = { kind: 'finalizeDisputeTimeout', expectedReportHash: hash.report }
    const timeoutData = transactionData(timeoutAction)
    const run = await setup({
      reads: { funded: true, disputed: true, proposedReportHash: hash.report },
      wdkReceipt: async () => ({
        hash: hash.transaction,
        status: 1,
        blockHash: hash.secondBlock,
        blockNumber: receiptBlockNumber,
        logs: [eventLog(address.vault, 'DisputeTimeoutRefunded', {
          fixtureId: hash.fixture,
          reportHash: hash.report,
          reasonHash: hash.reason,
          caller: address.account,
          organizer: address.organizer,
          amount: 1_000_000n
        })]
      }),
      publicReceipt: async () => ({
        transactionHash: hash.transaction,
        status: 'success',
        blockHash: hash.block,
        blockNumber: receiptBlockNumber,
        logs: [eventLog(address.vault, 'DisputeTimeoutRefunded', {
          fixtureId: hash.fixture,
          reportHash: hash.report,
          reasonHash: hash.reason,
          caller: address.account,
          organizer: address.organizer,
          amount: 1_000_000n
        })]
      }),
      transaction: async () => ({
        hash: hash.transaction,
        from: address.account,
        to: address.vault,
        input: timeoutData,
        value: 0n,
        chainId: 11_155_111n,
        nonce: 9n
      }),
      blockTimestamps: [now + 7_200n]
    })
    await expect(run.subject.sendVaultAction(timeoutAction)).resolves.toMatchObject({ hash: hash.transaction })
    await expect(run.subject.waitForReceipt(timeoutAction, hash.transaction))
      .rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })
    expect(DISPUTE_TIMEOUT_REASON).toMatch(/^0x[0-9a-f]{64}$/)
  })
})

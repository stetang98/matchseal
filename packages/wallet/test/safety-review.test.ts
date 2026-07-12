import { createServer } from 'node:http'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { keccak256, type Address, type Hex } from 'viem'

import {
  MAX_CONFIGURED_FEE,
  MatchSealWallet,
  WalletError,
  createGuardedRpcBoundary,
  validateWalletConfig,
  writeProofAfterGuard,
  type ActionJournal,
  type ActionNonceReservation,
  type ActionJournalRecord,
  type MatchSealWalletConfig,
  type ReadClient,
  type VaultAction,
  type WalletDependencies,
  type WdkAccount,
  type WdkRuntime
} from '../src/index.js'

const A = {
  organizer: '0x4000000000000000000000000000000000000004',
  referee: '0x5000000000000000000000000000000000000005',
  home: '0x1000000000000000000000000000000000000001',
  away: '0x6000000000000000000000000000000000000006',
  vault: '0x2000000000000000000000000000000000000002',
  asset: '0x3000000000000000000000000000000000000003'
} as const satisfies Record<string, Address>
const H = {
  fixture: `0x${'22'.repeat(32)}`,
  fixtureConfig: `0x${'33'.repeat(32)}`,
  report: `0x${'44'.repeat(32)}`,
  reason: `0x${'55'.repeat(32)}`,
  tx: `0x${'77'.repeat(32)}`,
  second: `0x${'78'.repeat(32)}`,
  block: `0x${'99'.repeat(32)}`,
  signature: `0x${'66'.repeat(65)}`,
  code: '0x6001'
} as const satisfies Record<string, Hex>
const ZERO = `0x${'00'.repeat(32)}` as Hex
const baseTime = 2_000_000_000n
const MAX_UINT256 = (2n ** 256n) - 1n

function config(overrides: Partial<MatchSealWalletConfig> = {}): MatchSealWalletConfig {
  return {
    chainId: 11_155_111,
    rpcUrl: 'https://rpc.sepolia.example',
    verificationRpcUrl: 'https://verify.sepolia.example',
    vaultAddress: A.vault,
    assetAddress: A.asset,
    expectedRuntimeHash: keccak256(H.code),
    organizer: A.organizer,
    referee: A.referee,
    homeCaptain: A.home,
    awayCaptain: A.away,
    fixtureId: H.fixture,
    fixtureConfigHash: H.fixtureConfig,
    fee: 1_000_000n,
    disputeDeadline: baseTime + 100n,
    resolutionDeadline: baseTime + 200n,
    maxFeePerGas: 100n,
    maxTotalFee: 100_000n,
    recoveryWords: 'runtime only',
    ...overrides
  }
}

class Journal implements ActionJournal {
  readonly durability = 'durable' as const
  readonly records = new Map<Hex, ActionJournalRecord>()
  readonly reservations = new Map<string, ActionNonceReservation>()
  fail: 'get' | 'getReservation' | 'admit' | 'update' | undefined

  async getReservation(request: {
    readonly account: Address
    readonly chainId: number
    readonly nonce: bigint
  }) {
    if (this.fail === 'getReservation') throw new Error('journal reservation secret')
    return this.reservations.get(this.#reservationKey(request.account, request.chainId, request.nonce)) ?? null
  }

  async get(id: Hex) {
    if (this.fail === 'get') throw new Error('journal secret')
    return this.records.get(id) ?? null
  }

  async admit(
    record: ActionJournalRecord,
    reservation?: ActionNonceReservation
  ) {
    if (this.fail === 'admit') throw new Error('journal secret')
    if (reservation !== undefined) {
      const key = this.#reservationKey(reservation.account, reservation.chainId, reservation.nonce)
      const existingReservation = this.reservations.get(key)
      if (existingReservation !== undefined && existingReservation.actionFingerprint !== reservation.actionFingerprint) {
        throw Object.assign(new Error('conflicting reservation'), { code: 'CONFLICTING_ACTION' })
      }
      this.reservations.set(key, existingReservation ?? reservation)
    }
    const existing = this.records.get(record.actionId)
    if (existing !== undefined) return { inserted: false, record: existing }
    this.records.set(record.actionId, record)
    return { inserted: true, record }
  }

  async update(id: Hex, update: Pick<ActionJournalRecord, 'state' | 'knownHash' | 'updatedAt'>) {
    if (this.fail === 'update') throw new Error('journal secret')
    const current = this.records.get(id)
    if (current === undefined) throw new Error('missing')
    this.records.set(id, { ...current, ...update })
  }

  #reservationKey(account: Address, chainId: number, nonce: bigint): string {
    return `${account.toLowerCase()}:${chainId}:${nonce.toString()}`
  }
}

interface SubjectOptions {
  readonly accountAddress?: Address
  readonly journal?: ActionJournal
  readonly times?: readonly bigint[]
  readonly rates?: readonly bigint[]
  readonly reads?: Partial<Record<string, unknown>>
  readonly send?: () => Promise<{ hash: string; fee: bigint }>
  readonly wdkReceipt?: unknown
  readonly publicReceipt?: unknown
  readonly dispose?: () => void
}

async function subject(options: SubjectOptions = {}) {
  const times = [...(options.times ?? [baseTime])]
  const rates = [...(options.rates ?? [10n])]
  const values: Record<string, unknown> = {
    token: A.asset, organizer: A.organizer, referee: A.referee, homeCaptain: A.home, awayCaptain: A.away,
    fixtureId: H.fixture, fixtureConfigHash: H.fixtureConfig, fee: 1_000_000n,
    disputeDeadline: baseTime + 100n, resolutionDeadline: baseTime + 200n,
    funded: false, disputed: false, settled: false, refunded: false, proposedReportHash: ZERO, nonces: 4n,
    ...options.reads
  }
  const send = vi.fn(options.send ?? (async () => ({ hash: H.tx, fee: 21_000n })))
  const account: WdkAccount = {
    getAddress: vi.fn(async () => options.accountAddress ?? A.organizer),
    signTypedData: vi.fn(async () => H.signature), verifyTypedData: vi.fn(async () => true),
    getBalance: vi.fn(async () => 0n), getTokenBalance: vi.fn(async () => 0n),
    quoteSendTransaction: vi.fn(async () => ({ fee: 21_000n })), approve: vi.fn(),
    sendTransaction: send, getTransactionReceipt: vi.fn(async () => options.wdkReceipt ?? null)
  }
  const dispose = vi.fn(options.dispose)
  const runtime: WdkRuntime = {
    dispose,
    getFeeRates: vi.fn(async () => {
      const normal = rates.length > 1 ? rates.shift()! : rates[0]!
      return { normal, fast: normal }
    })
  }
  const reader: ReadClient = {
    getChainId: vi.fn(async () => 11_155_111), getCode: vi.fn(async () => H.code),
    readContract: vi.fn(async ({ functionName }) => values[functionName]),
    estimateGas: vi.fn(async () => 1_000n),
    getPendingTransactionCount: vi.fn(async () => 7n),
    getLatestTransactionCount: vi.fn(async () => 7n),
    getLatestBlockTimestamp: vi.fn(async () => times.length > 1 ? times.shift()! : times[0]!),
    getBlockNumber: vi.fn(async () => 135n),
    getBlock: vi.fn(async () => ({ hash: H.block, number: 123n })),
    getBlockTransactions: vi.fn(async ({ blockNumber }) => ({ hash: H.block, number: blockNumber, transactions: [] })),
    getTransactionReceipt: vi.fn(async () => options.publicReceipt as never ?? null),
    getTransaction: vi.fn(async () => null)
  }
  const journal = options.journal
  const wallet = await MatchSealWallet.create(config(), {
    createWdk: async () => ({ runtime, account }), createReadClient: () => reader,
    createPrimaryReadClient: () => reader,
    recoverTypedDataAddress: vi.fn(async () => options.accountAddress ?? A.organizer),
    now: () => baseTime, ...(journal === undefined ? {} : { actionJournal: journal })
  })
  return { wallet, account, runtime, reader, send, dispose, journal }
}

describe('immutable configuration and fee bounds', () => {
  it('publishes and disposes a provisional WDK runtime when initialization aborts before account readiness', async () => {
    const controller = new AbortController()
    const dispose = vi.fn()
    const runtime: WdkRuntime = { dispose, getFeeRates: vi.fn() }
    let allocated!: () => void
    const allocation = new Promise<void>((resolve) => { allocated = resolve })
    const dependencies = {
      createWdk: async (_config: unknown, lifecycle: { onRuntimeAllocated?: (value: WdkRuntime) => void }) => {
        lifecycle.onRuntimeAllocated?.(runtime)
        allocated()
        return new Promise(() => {})
      },
      createReadClient: vi.fn(),
      createPrimaryReadClient: vi.fn(),
      recoverTypedDataAddress: vi.fn(),
      now: () => baseTime
    } as unknown as WalletDependencies
    const onRuntimeAllocated = vi.fn()
    const pending = MatchSealWallet.create(config(), dependencies, {
      signal: controller.signal,
      onRuntimeAllocated
    })
    await allocation
    controller.abort()

    await expect(Promise.race([
      pending,
      new Promise((_, reject) => setTimeout(() => reject(new Error('wallet abort timeout')), 100))
    ])).rejects.toMatchObject({ code: 'INITIALIZATION_FAILED' })
    expect(onRuntimeAllocated).toHaveBeenCalledWith(runtime)
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('returns a normalized recursively frozen clone', () => {
    const candidate = config({ rpcUrl: 'https://rpc.sepolia.example/' })
    const validated = validateWalletConfig(candidate)
    expect(validated).not.toBe(candidate)
    expect(Object.isFrozen(validated)).toBe(true)
    Object.assign(candidate, {
      rpcUrl: 'https://mutated.example', verificationRpcUrl: 'https://mutated-verify.example',
      vaultAddress: A.asset, assetAddress: A.vault,
      expectedRuntimeHash: H.report, organizer: A.referee, referee: A.organizer,
      homeCaptain: A.away, awayCaptain: A.home, fixtureId: H.reason,
      fixtureConfigHash: H.report, fee: 9n, disputeDeadline: 9n, resolutionDeadline: 10n,
      maxFeePerGas: 9n, maxTotalFee: 9n, recoveryWords: 'mutated'
    })
    expect(validated).toMatchObject({
      rpcUrl: 'https://rpc.sepolia.example/', verificationRpcUrl: 'https://verify.sepolia.example/',
      vaultAddress: A.vault, assetAddress: A.asset,
      organizer: A.organizer, referee: A.referee, homeCaptain: A.home, awayCaptain: A.away,
      expectedRuntimeHash: keccak256(H.code), fixtureId: H.fixture, fixtureConfigHash: H.fixtureConfig,
      fee: 1_000_000n, disputeDeadline: baseTime + 100n, resolutionDeadline: baseTime + 200n,
      maxFeePerGas: 100n, maxTotalFee: 100_000n, recoveryWords: 'runtime only'
    })
  })

  it('rejects MAX_UINT256 and fees above the documented base-unit bound', () => {
    expect(() => validateWalletConfig(config({ fee: (2n ** 256n) - 1n }))).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG' })
    )
    expect(() => validateWalletConfig(config({ fee: MAX_CONFIGURED_FEE + 1n }))).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG' })
    )
  })
})

describe('durable action journal', () => {
  it('requires an advertised durable journal before any send', async () => {
    const { wallet, send } = await subject()
    await expect(wallet.sendVaultAction({ kind: 'fund' })).rejects.toMatchObject({ code: 'DURABLE_JOURNAL_REQUIRED' })
    expect(send).not.toHaveBeenCalled()
  })

  it('records the immutable intent and pending nonce before broadcast', async () => {
    const journal = new Journal()
    const { wallet, send } = await subject({ journal })
    await wallet.sendVaultAction({ kind: 'fund' })
    const record = [...journal.records.values()][0]!
    expect(record).toMatchObject({ account: A.organizer, chainId: 11_155_111, vault: A.vault,
      preBroadcastPendingNonce: 7n, state: 'submitted', knownHash: H.tx })
    expect(record.encodedDataHash).toMatch(/^0x[0-9a-f]{64}$/)
    expect(journal.records.size).toBe(1)
    expect(send).toHaveBeenCalledOnce()
  })

  it.each(['get', 'getReservation', 'admit', 'update'] as const)('fails closed when journal %s fails', async (failure) => {
    const journal = new Journal()
    journal.fail = failure
    const { wallet, send } = await subject({ journal })
    await expect(wallet.sendVaultAction({ kind: 'fund' })).rejects.toMatchObject({ code: 'JOURNAL_FAILED' })
    expect(send).toHaveBeenCalledTimes(failure === 'update' ? 1 : 0)
  })

  it.each([
    ['createdAt', -1n],
    ['createdAt', MAX_UINT256 + 1n],
    ['updatedAt', -1n],
    ['updatedAt', MAX_UINT256 + 1n],
    ['actionId', '0x12'],
    ['actionFingerprint', ZERO]
  ] as const)('rejects malformed reservation %s without leaking storage values', async (field, value) => {
    const journal = new Journal()
    const { wallet } = await subject({ journal })
    await wallet.sendVaultAction({ kind: 'fund' })
    const [key, reservation] = [...journal.reservations.entries()][0]!
    journal.reservations.set(key, { ...reservation, [field]: value } as ActionNonceReservation)
    await expect(wallet.reconcileVaultAction({ kind: 'fund' }))
      .rejects.toMatchObject({ code: 'JOURNAL_FAILED' })
  })

  it('preserves intentional WalletErrors thrown by reservation storage', async () => {
    const journal = new Journal()
    const { wallet } = await subject({ journal })
    await wallet.sendVaultAction({ kind: 'fund' })
    journal.getReservation = vi.fn(async () => { throw new WalletError('CONFLICTING_ACTION') })
    await expect(wallet.reconcileVaultAction({ kind: 'fund' }))
      .rejects.toMatchObject({ code: 'CONFLICTING_ACTION' })
  })

  it('sanitizes malformed journal records and never broadcasts', async () => {
    const malformed = new Journal()
    malformed.get = vi.fn(async () => ({ state: 'submitted' }) as never)
    const { wallet, send } = await subject({ journal: malformed })
    await expect(wallet.sendVaultAction({ kind: 'fund' })).rejects.toMatchObject({ code: 'JOURNAL_FAILED' })
    expect(send).not.toHaveBeenCalled()
  })

  it('recomputes action-specific destination, nonce bounds, fee caps, and reservation relationships on every load', async () => {
    const journal = new Journal()
    const { wallet } = await subject({ journal, reads: { allowance: 0n } })
    await wallet.sendVaultAction({ kind: 'approveFunding', amount: 1_000_000n })
    const [record] = [...journal.records.values()]
    const [key, reservation] = [...journal.reservations.entries()][0]!
    if (record === undefined) throw new Error('missing record')

    journal.records.set(record.actionId, {
      ...record,
      destination: A.vault,
      preBroadcastPendingNonce: BigInt(Number.MAX_SAFE_INTEGER) + 1n,
      gasLimit: 1_001n
    })
    journal.reservations.set(key, { ...reservation, actionFingerprint: H.reason })

    await expect(wallet.reconcileVaultAction({ kind: 'approveFunding', amount: 1_000_000n }))
      .rejects.toMatchObject({ code: 'JOURNAL_FAILED' })
  })

  it.each(['contractFixtureId', 'fixtureConfigHash'] as const)(
    'rejects a restarted journal whose %s no longer matches the verified admission config',
    async (field) => {
      const journal = new Journal()
      const { wallet } = await subject({ journal })
      await wallet.sendVaultAction({ kind: 'fund' })
      const record = [...journal.records.values()][0]
      if (record === undefined) throw new Error('missing record')
      journal.records.set(record.actionId, { ...record, [field]: H.reason })

      await expect(wallet.reconcileVaultAction({ kind: 'fund' }))
        .rejects.toMatchObject({ code: 'JOURNAL_FAILED' })
    }
  )

  it('treats an all-zero WDK result hash as terminal unknown', async () => {
    const journal = new Journal()
    const { wallet } = await subject({ journal, send: async () => ({ hash: ZERO, fee: 21_000n }) })
    await expect(wallet.sendVaultAction({ kind: 'fund' })).rejects.toMatchObject({ code: 'BROADCAST_UNKNOWN' })
    expect([...journal.records.values()][0]).toMatchObject({ state: 'unknown' })
  })

  it('admits only one broadcast across concurrent wallet instances', async () => {
    const journal = new Journal()
    const first = await subject({ journal })
    const second = await subject({ journal })
    const results = await Promise.allSettled([
      first.wallet.sendVaultAction({ kind: 'fund' }), second.wallet.sendVaultAction({ kind: 'fund' })
    ])
    expect(first.send.mock.calls.length + second.send.mock.calls.length).toBe(1)
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(2)
    expect(results.map((result) => result.status === 'fulfilled' ? result.value.state : 'rejected').sort())
      .toEqual(['submitted', 'unknown'])
  })
})

describe('chain-time admission boundaries', () => {
  const settle = (deadline: bigint): VaultAction => ({
    kind: 'settle',
    homeApproval: { reportHash: H.report, nonce: 4n, deadline, signature: H.signature },
    awayApproval: { reportHash: H.report, nonce: 4n, deadline, signature: H.signature }
  })
  const validState = { funded: true, proposedReportHash: H.report }

  it.each([
    [{ kind: 'fund' } as VaultAction, baseTime + 99n, {}, true],
    [{ kind: 'fund' } as VaultAction, baseTime + 100n, {}, false],
    [{ kind: 'fund' } as VaultAction, baseTime + 101n, {}, false],
    [{ kind: 'proposeReport', reportHash: H.report } as VaultAction, baseTime + 99n, { funded: true }, true],
    [{ kind: 'proposeReport', reportHash: H.report } as VaultAction, baseTime + 100n, { funded: true }, false],
    [{ kind: 'proposeReport', reportHash: H.report } as VaultAction, baseTime + 101n, { funded: true }, false],
    [settle(baseTime + 99n), baseTime + 99n, validState, true],
    [settle(baseTime + 99n), baseTime + 100n, validState, false],
    [settle(baseTime + 101n), baseTime + 101n, validState, false],
    [settle(baseTime + 99n), baseTime + 99n, validState, true],
    [settle(baseTime + 98n), baseTime + 99n, validState, false],
    [{ kind: 'openDispute', reasonHash: H.reason, expectedReportHash: H.report } as VaultAction,
      baseTime + 99n, validState, true],
    [{ kind: 'openDispute', reasonHash: H.reason, expectedReportHash: H.report } as VaultAction,
      baseTime + 100n, validState, false],
    [{ kind: 'openDispute', reasonHash: H.reason, expectedReportHash: H.report } as VaultAction,
      baseTime + 101n, validState, false],
    [{ kind: 'resolveDispute', outcome: 'PAY_REFEREE', reasonHash: H.reason, expectedReportHash: H.report } as VaultAction,
      baseTime + 99n, { ...validState, disputed: true }, false],
    [{ kind: 'resolveDispute', outcome: 'PAY_REFEREE', reasonHash: H.reason, expectedReportHash: H.report } as VaultAction,
      baseTime + 100n, { ...validState, disputed: true }, true],
    [{ kind: 'resolveDispute', outcome: 'PAY_REFEREE', reasonHash: H.reason, expectedReportHash: H.report } as VaultAction,
      baseTime + 101n, { ...validState, disputed: true }, true],
    [{ kind: 'resolveDispute', outcome: 'PAY_REFEREE', reasonHash: H.reason, expectedReportHash: H.report } as VaultAction,
      baseTime + 199n, { ...validState, disputed: true }, true],
    [{ kind: 'resolveDispute', outcome: 'PAY_REFEREE', reasonHash: H.reason, expectedReportHash: H.report } as VaultAction,
      baseTime + 200n, { ...validState, disputed: true }, false],
    [{ kind: 'resolveDispute', outcome: 'PAY_REFEREE', reasonHash: H.reason, expectedReportHash: H.report } as VaultAction,
      baseTime + 201n, { ...validState, disputed: true }, false],
    [{ kind: 'refund' } as VaultAction, baseTime + 99n, validState, false],
    [{ kind: 'refund' } as VaultAction, baseTime + 100n, validState, true],
    [{ kind: 'refund' } as VaultAction, baseTime + 101n, validState, true],
    [{ kind: 'finalizeDisputeTimeout', expectedReportHash: H.report } as VaultAction,
      baseTime + 199n, { ...validState, disputed: true }, false],
    [{ kind: 'finalizeDisputeTimeout', expectedReportHash: H.report } as VaultAction,
      baseTime + 200n, { ...validState, disputed: true }, true],
    [{ kind: 'finalizeDisputeTimeout', expectedReportHash: H.report } as VaultAction,
      baseTime + 201n, { ...validState, disputed: true }, true]
  ])('matches contract window %#', async (action, timestamp, reads, allowed) => {
    const journal = new Journal()
    const accountAddress = action.kind === 'proposeReport' ? A.referee
      : action.kind === 'openDispute' ? A.home : A.organizer
    const run = await subject({ journal, accountAddress, times: [timestamp], reads })
    const attempt = run.wallet.estimateVaultAction(action)
    if (allowed) await expect(attempt).resolves.toBeDefined()
    else await expect(attempt).rejects.toMatchObject({ code: 'ACTION_NOT_ALLOWED' })
  })

  it('blocks when the deadline is crossed between quote and send', async () => {
    const run = await subject({ journal: new Journal(), times: [baseTime + 99n, baseTime + 100n] })
    await expect(run.wallet.sendVaultAction({ kind: 'fund' })).rejects.toMatchObject({ code: 'ACTION_NOT_ALLOWED' })
    expect(run.send).not.toHaveBeenCalled()
  })

  it('persists terminal no-broadcast state when the action window closes after journal admission and requote', async () => {
    const journal = new Journal()
    const run = await subject({ journal, times: [baseTime + 99n, baseTime + 100n] })
    await expect(run.wallet.sendVaultAction({ kind: 'fund' })).rejects.toMatchObject({ code: 'ACTION_NOT_ALLOWED' })
    expect(run.send).not.toHaveBeenCalled()
    expect([...journal.records.values()][0]).toMatchObject({ state: 'cancelled' })
    await expect(run.wallet.sendVaultAction({ kind: 'fund' })).resolves.toMatchObject({ state: 'cancelled' })
    expect(run.send).not.toHaveBeenCalled()
  })

  it('persists terminal no-broadcast state when vault state changes after journal admission and requote', async () => {
    const journal = new Journal()
    const run = await subject({ journal, times: [baseTime + 99n, baseTime + 99n] })
    let funded = false
    const baseRead = vi.mocked(run.reader.readContract).getMockImplementation()
    if (baseRead === undefined) throw new Error('missing read mock')
    vi.mocked(run.reader.readContract).mockImplementation(async (request) => {
      if (request.functionName === 'funded') return funded
      return baseRead(request)
    })
    let quoteCount = 0
    vi.mocked(run.account.quoteSendTransaction).mockImplementation(async () => {
      quoteCount += 1
      if (quoteCount === 2) funded = true
      return { fee: 21_000n }
    })

    await expect(run.wallet.sendVaultAction({ kind: 'fund' })).rejects.toMatchObject({ code: 'ACTION_NOT_ALLOWED' })
    expect(run.send).not.toHaveBeenCalled()
    expect(quoteCount).toBe(2)
    expect([...journal.records.values()][0]).toMatchObject({ state: 'cancelled' })
    await expect(run.wallet.sendVaultAction({ kind: 'fund' })).resolves.toMatchObject({ state: 'cancelled' })
  })
})

describe('receipt identity and captain validation', () => {
  it.each([
    ['0x' + '00'.repeat(32), { hash: H.tx, status: 1 }, { transactionHash: H.tx, status: 'success' }],
    [H.tx, { status: 1 }, { transactionHash: H.tx, status: 'success' }],
    [H.tx, { transactionHash: H.tx, status: 1 }, { transactionHash: H.tx, status: 'success' }],
    [H.tx, { hash: H.second, status: 1 }, { transactionHash: H.tx, status: 'success' }],
    [H.tx, { hash: '0x12', status: 1 }, { transactionHash: H.tx, status: 'success' }],
    [H.tx, { hash: H.tx, status: 1 }, { status: 'success' }],
    [H.tx, { hash: H.tx, status: 1 }, { transactionHash: H.second, status: 'success' }],
    [H.tx, { hash: H.tx, status: 1 }, { transactionHash: ZERO, status: 'success' }],
    [H.tx, { hash: H.tx, status: 'success' }, { transactionHash: H.tx, status: 'success' }]
  ])('rejects invalid receipt identity/status %#', async (requested, wdkReceipt, publicReceipt) => {
    const run = await subject({ journal: new Journal(), wdkReceipt, publicReceipt })
    await expect(run.wallet.sendVaultAction({ kind: 'fund' })).resolves.toMatchObject({ hash: H.tx })
    await expect(run.wallet.waitForReceipt({ kind: 'fund' }, requested as Hex))
      .rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' })
  })

  it('rejects an invalid captain before RPC or signing', async () => {
    const run = await subject({ accountAddress: A.away })
    await expect(run.wallet.signApproval({ captain: 'bench' as never, chainId: 11_155_111n,
      verifyingContract: A.vault, fixtureId: H.fixture, reportHash: H.report, action: 'ACCEPT_REPORT',
      nonce: 4n, deadline: baseTime + 50n })).rejects.toMatchObject({ code: 'INVALID_ACTION' })
    expect(run.reader.getChainId).not.toHaveBeenCalled()
    expect(run.account.signTypedData).not.toHaveBeenCalled()
  })
})

describe('lifecycle disposal', () => {
  it('retries a sanitized failed dispose and stops after one success', async () => {
    let attempts = 0
    const run = await subject({ dispose: () => { attempts += 1; if (attempts === 1) throw new Error('secret') } })
    await expect(run.wallet.close()).rejects.toMatchObject({ code: 'DISPOSAL_FAILED' })
    await expect(run.wallet.close()).resolves.toBeUndefined()
    await run.wallet.close()
    expect(run.dispose).toHaveBeenCalledTimes(2)
  })

  it('preserves the primary initialization error when cleanup fails', async () => {
    const dispose = vi.fn(() => { throw new Error('cleanup secret') })
    await expect(MatchSealWallet.create(config(), {
      createWdk: async () => { throw Object.assign(new Error('primary secret'), {
        partialRuntime: { dispose, getFeeRates: vi.fn() }
      }) },
      createReadClient: vi.fn(), createPrimaryReadClient: vi.fn(),
      recoverTypedDataAddress: vi.fn(), now: () => baseTime
    })).rejects.toMatchObject({ code: 'INITIALIZATION_FAILED' })
    expect(dispose).toHaveBeenCalledOnce()
  })
})

describe('runtime RPC broadcast guard', () => {
  const closers: Array<() => Promise<void>> = []
  afterEach(async () => { await Promise.all(closers.splice(0).map((close) => close())) })

  it('forwards allowed reads, blocks broadcasts, counts them, and gates proof writing', async () => {
    const upstream = createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', (chunk) => { body += chunk })
      request.on('end', () => {
        const rpc = JSON.parse(body) as { id: number; method: string } | Array<{ id: number; method: string }>
        const reply = (entry: { id: number; method: string }) => ({ jsonrpc: '2.0', id: entry.id,
          result: entry.method === 'eth_chainId' ? '0xaa36a7' : '0x0' })
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify(Array.isArray(rpc) ? rpc.map(reply) : reply(rpc)))
      })
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamAddress = upstream.address()
    if (upstreamAddress === null || typeof upstreamAddress === 'string') throw new Error('missing upstream')
    closers.push(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
    const guard = await createGuardedRpcBoundary(`http://127.0.0.1:${upstreamAddress.port}`)
    closers.push(() => guard.close())

    const allowed = await fetch(guard.url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) })
    await expect(allowed.json()).resolves.toMatchObject({ result: '0xaa36a7' })
    const allowedBatch = await fetch(guard.url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 3, method: 'eth_chainId', params: [] },
        { jsonrpc: '2.0', id: 4, method: 'eth_getBalance', params: [A.home, 'latest'] }
      ]) })
    await expect(allowedBatch.json()).resolves.toEqual([
      expect.objectContaining({ id: 3 }), expect.objectContaining({ id: 4 })
    ])
    const blocked = await fetch(guard.url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_sendRawTransaction', params: ['0x12'] }) })
    await expect(blocked.json()).resolves.toMatchObject({ error: { code: -32099 } })
    expect(guard.counters.broadcastAttempts).toBe(1)
    const writer = vi.fn(async () => undefined)
    await expect(writeProofAfterGuard(guard, {}, writer)).rejects.toThrow('WDK_BROADCAST_ATTEMPTED')
    expect(writer).not.toHaveBeenCalled()
  })
})

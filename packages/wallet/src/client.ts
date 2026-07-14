import { approvalDigest, approvalTypedData } from '@matchseal/domain'
import { decodeEventLog, encodeFunctionData, getAddress, keccak256, toHex, type Address, type Hex } from 'viem'

import { WalletError, walletError } from './errors.js'
import vaultArtifact from './generated/MatchVault.json' with { type: 'json' }
import { assertVaultConfiguration, endpointHost, requireHash, validateWalletConfig, verificationEndpointHost } from './network.js'
import { productionDependencies, isHexSignature } from './wdk.js'
import { actionId, encodeVaultAction, snapshotVaultAction, type EncodedVaultAction } from './vault.js'
import type {
  ActionJournal,
  ActionNonceReservation,
  ActionJournalRecord,
  ApprovalEvidence,
  ApprovalRequest,
  MatchSealWalletConfig,
  PublicReceipt,
  PublicTransaction,
  ReadClient,
  ReceiptLog,
  VerifiedActionEvidence,
  VerifiedActionEvidenceBase,
  ValidatedMatchSealWalletConfig,
  VaultAction,
  WalletDependencies,
  WdkAccount,
  WalletAllocationLifecycle,
  WdkRuntime,
  WdkTransaction
} from './types.js'

export interface WalletStatus {
  readonly chain: 'sepolia'
  readonly endpointHost: string
  readonly address: Address
  readonly readiness: 'ready' | 'closed'
  readonly lastTransaction: null | { readonly hash: Hex; readonly state: string }
}

export interface WalletVerifiedReadiness {
  readonly chain: 'sepolia'
  readonly endpointHost: string
  readonly verificationEndpointHost: string
  readonly address: Address
  readonly readiness: 'ready'
  readonly allowance: {
    readonly owner: Address
    readonly spender: Address
    readonly token: Address
    readonly amount: bigint
    readonly required: bigint
    readonly exact: boolean
    readonly sufficient: boolean
  }
}

export interface ActionQuote {
  readonly actionId: Hex
  readonly fee: bigint
  readonly feeRate: bigint
  readonly wdkEstimatedFee: bigint
}

export interface ActionState {
  readonly actionId: Hex
  readonly state: 'cancelled' | 'unknown' | 'submitted' | 'pending' | 'confirmed' | 'reverted'
  readonly hash?: Hex
  readonly evidence?: VerifiedActionEvidence
}

const ERC20_APPROVE_ABI = [{
  type: 'function',
  name: 'approve',
  stateMutability: 'nonpayable',
  inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }],
  outputs: [{ name: '', type: 'bool' }]
}] as const

const ZERO_HASH = /^0x0{64}$/i
const HEX_DATA = /^0x(?:[0-9a-fA-F]{2})*$/
const MAX_UINT256 = (2n ** 256n) - 1n
const MAX_WDK_NONCE = BigInt(Number.MAX_SAFE_INTEGER)
const MAX_RECEIPT_LOGS = 128
const ERC20_APPROVAL_EVENT_ABI = [{
  type: 'event',
  name: 'Approval',
  inputs: [
    { indexed: true, name: 'owner', type: 'address' },
    { indexed: true, name: 'spender', type: 'address' },
    { indexed: false, name: 'value', type: 'uint256' }
  ]
}] as const
const MATCH_VAULT_EVENT_NAMES = [
  'Funded',
  'ReportProposed',
  'Settled',
  'DisputeOpened',
  'DisputeResolved',
  'Refunded',
  'DisputeTimeoutRefunded'
] as const
const DISPUTE_TIMEOUT_REASON_HASH = keccak256(toHex('DISPUTE_RESOLUTION_TIMEOUT_REFUND'))
const APPROVAL_KEYS = [
  'captain',
  'chainId',
  'verifyingContract',
  'fixtureId',
  'reportHash',
  'action',
  'nonce',
  'deadline'
] as const
const ACTION_STATES = ['intent', 'cancelled', 'unknown', 'submitted', 'pending', 'confirmed', 'reverted'] as const

interface FrozenApprovalRequest extends ApprovalRequest {}

interface PreparedTransaction {
  readonly actionId: Hex
  readonly actionKind: VaultAction['kind']
  readonly encodedDataHash: Hex
  readonly transaction: WdkTransaction & {
    readonly to: Address
    readonly value: bigint
    readonly data: Hex
    readonly chainId: bigint
    readonly nonce?: number
    readonly gasLimit: bigint
    readonly maxFeePerGas: bigint
  }
  readonly maximumFee: bigint
  readonly wdkEstimatedFee: bigint
  readonly feeRate: bigint
}

interface InFlightAction {
  readonly fingerprint: Hex
  readonly promise: Promise<ActionState>
}

type ReceiptOutcome = 'success' | 'reverted'

interface ReceiptAnchor {
  readonly blockHash: Hex
  readonly blockNumber: bigint
}

interface NormalizedPublicTransaction {
  readonly hash: Hex
  readonly from: Address
  readonly to: Address
  readonly input: Hex
  readonly value: bigint
  readonly chainId: bigint
  readonly nonce: bigint
  readonly gas: bigint
  readonly maxFeePerGas: bigint
  readonly blockHash: Hex
  readonly blockNumber: bigint
}

interface ReceiptSnapshot {
  readonly outcome: ReceiptOutcome
  readonly anchor: ReceiptAnchor
  readonly publicReceipt: PublicReceipt
  readonly transaction: NormalizedPublicTransaction
}

interface NonceRecoveryObservation {
  readonly latestNonce: bigint
  readonly pendingNonce: bigint
  readonly transaction: PublicTransaction | null
}

function validTransactionHash(value: unknown): value is Hex {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value) && !ZERO_HASH.test(value)
}

function extractedHash(error: unknown): Hex | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  for (const name of ['transactionHash', 'hash'] as const) {
    const value = (error as Record<string, unknown>)[name]
    if (validTransactionHash(value)) return value
  }
  return undefined
}

function exactAddress(value: unknown, expected: Address): boolean {
  return typeof value === 'string' && value.toLowerCase() === expected.toLowerCase()
}

function normalizeHash(value: unknown): Hex | undefined {
  return validTransactionHash(value) ? value.toLowerCase() as Hex : undefined
}

function normalizeUint(value: unknown, maximum = MAX_UINT256): bigint | undefined {
  let parsed: bigint
  if (typeof value === 'bigint') {
    parsed = value
  } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
    parsed = BigInt(value)
  } else if (typeof value === 'string' && (
    /^(?:0|[1-9][0-9]*)$/u.test(value) || /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/u.test(value)
  )) {
    parsed = BigInt(value)
  } else {
    return undefined
  }
  return parsed >= 0n && parsed <= maximum ? parsed : undefined
}

function normalizeHexData(value: unknown): Hex | undefined {
  return typeof value === 'string' && HEX_DATA.test(value) ? value.toLowerCase() as Hex : undefined
}

function normalizeBlockNumber(value: unknown): bigint | undefined {
  const parsed = normalizeUint(value)
  return parsed !== undefined && parsed > 0n ? parsed : undefined
}

function normalizeAddress(value: unknown): Address | undefined {
  if (typeof value !== 'string') return undefined
  try {
    return getAddress(value)
  } catch {
    return undefined
  }
}

async function abortable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return operation
  if (signal.aborted) throw new Error('WALLET_INITIALIZATION_ABORTED')
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(new Error('WALLET_INITIALIZATION_ABORTED'))
    signal.addEventListener('abort', abort, { once: true })
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function expectedReportHash(action: VaultAction): Hex | undefined {
  switch (action.kind) {
    case 'proposeReport':
      return action.expectedReportHash ?? action.reportHash
    case 'settle':
      return action.expectedReportHash ?? action.homeApproval.reportHash
    case 'openDispute':
    case 'resolveDispute':
    case 'finalizeDisputeTimeout':
      return action.expectedReportHash
    default:
      return undefined
  }
}

function canonicalActionMaterial(action: VaultAction): string {
  return JSON.stringify(action, (_key, value: unknown) => typeof value === 'bigint' ? value.toString(10) : value)
}

function normalizeApprovalAddress(value: unknown): Address {
  const normalized = normalizeAddress(value)
  if (normalized === undefined) throw walletError('INVALID_ACTION')
  return normalized
}

function isReceiptLog(value: unknown): value is ReceiptLog {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as ReceiptLog
  const address = candidate.address === undefined || candidate.address === null ? undefined : normalizeAddress(candidate.address)
  const data = candidate.data === undefined ? '0x' as Hex : normalizeHexData(candidate.data)
  const topics = candidate.topics
  return address !== undefined && data !== undefined && Array.isArray(topics) &&
    topics.length > 0 && topics.length <= 8 && topics.every((topic) => validTransactionHash(topic))
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value
  for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  return Object.freeze(value)
}

function assertRecord(value: unknown): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw walletError('INVALID_ACTION')
}

function assertExactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  const actual = Object.keys(value).sort()
  const sortedExpected = [...expected].sort()
  if (actual.length !== sortedExpected.length || actual.some((name, index) => name !== sortedExpected[index])) {
    throw walletError('INVALID_ACTION')
  }
}

function snapshotApprovalRequest(input: ApprovalRequest): FrozenApprovalRequest {
  assertRecord(input)
  assertExactKeys(input, APPROVAL_KEYS)
  if (input.captain !== 'home' && input.captain !== 'away') throw walletError('INVALID_ACTION')
  if (typeof input.chainId !== 'bigint' || input.chainId <= 0n || input.chainId > MAX_UINT256) {
    throw walletError('INVALID_ACTION')
  }
  if (typeof input.verifyingContract !== 'string') throw walletError('INVALID_ACTION')
  requireHash(input.fixtureId)
  requireHash(input.reportHash)
  if (input.action !== 'ACCEPT_REPORT') throw walletError('APPROVAL_MISMATCH')
  if (typeof input.nonce !== 'bigint' || input.nonce < 0n || input.nonce > MAX_UINT256) {
    throw walletError('INVALID_ACTION')
  }
  if (typeof input.deadline !== 'bigint' || input.deadline < 0n || input.deadline > MAX_UINT256) {
    throw walletError('INVALID_ACTION')
  }
  return deepFreeze({
    captain: input.captain,
    chainId: input.chainId,
    verifyingContract: normalizeApprovalAddress(input.verifyingContract),
    fixtureId: input.fixtureId.toLowerCase() as Hex,
    reportHash: input.reportHash.toLowerCase() as Hex,
    action: input.action,
    nonce: input.nonce,
    deadline: input.deadline
  })
}

export class MatchSealWallet {
  readonly #config: ValidatedMatchSealWalletConfig
  readonly #runtime: WdkRuntime
  readonly #account: WdkAccount
  readonly #reader: ReadClient
  readonly #primaryReader: ReadClient
  readonly #dependencies: WalletDependencies
  readonly #address: Address
  readonly #inFlight = new Map<Hex, InFlightAction>()
  #admissionsClosed = false
  #disposed = false
  #lastTransaction: WalletStatus['lastTransaction'] = null

  private constructor(
    config: ValidatedMatchSealWalletConfig,
    runtime: WdkRuntime,
    account: WdkAccount,
    reader: ReadClient,
    primaryReader: ReadClient,
    dependencies: WalletDependencies,
    address: Address
  ) {
    this.#config = config
    this.#runtime = runtime
    this.#account = account
    this.#reader = reader
    this.#primaryReader = primaryReader
    this.#dependencies = dependencies
    this.#address = address
  }

  static async create(
    candidate: MatchSealWalletConfig,
    dependencies: WalletDependencies = productionDependencies,
    lifecycle: WalletAllocationLifecycle = {}
  ): Promise<MatchSealWallet> {
    const config = validateWalletConfig(candidate)
    let partial: WdkRuntime | undefined
    try {
      const created = await abortable(dependencies.createWdk(config, {
        ...(lifecycle.signal === undefined ? {} : { signal: lifecycle.signal }),
        onRuntimeAllocated: (runtime) => {
          partial = runtime
          lifecycle.onRuntimeAllocated?.(runtime)
        }
      }), lifecycle.signal)
      partial = created.runtime
      const address = getAddress(await abortable(created.account.getAddress(), lifecycle.signal))
      return new MatchSealWallet(
        config,
        created.runtime,
        created.account,
        dependencies.createReadClient(config),
        dependencies.createPrimaryReadClient(config),
        dependencies,
        address
      )
    } catch (error) {
      const attached = typeof error === 'object' && error !== null && 'partialRuntime' in error
        ? (error as { readonly partialRuntime?: WdkRuntime }).partialRuntime
        : undefined
      const alreadyDisposed = typeof error === 'object' && error !== null &&
        (error as { readonly partialRuntimeDisposed?: unknown }).partialRuntimeDisposed === true
      try {
        if (!alreadyDisposed) (partial ?? attached)?.dispose()
      } catch {
        // Cleanup is best effort; the sanitized primary error remains authoritative.
      }
      if (error instanceof WalletError) throw error
      throw walletError('INITIALIZATION_FAILED')
    }
  }

  address(): Address {
    this.#assertOpen()
    return this.#address
  }

  status(): WalletStatus {
    return {
      chain: 'sepolia',
      endpointHost: endpointHost(this.#config),
      address: this.#address,
      readiness: this.#admissionsClosed ? 'closed' : 'ready',
      lastTransaction: this.#lastTransaction
    }
  }

  async verifyReadiness(): Promise<WalletVerifiedReadiness> {
    this.#assertOpen()
    await assertVaultConfiguration(this.#reader, this.#config)
    let allowance: unknown
    try {
      allowance = await this.#reader.readContract({
        address: this.#config.assetAddress,
        functionName: 'allowance',
        args: [this.#address, this.#config.vaultAddress]
      })
    } catch {
      throw walletError('RPC_FAILED')
    }
    if (typeof allowance !== 'bigint' || allowance < 0n || allowance > MAX_UINT256) throw walletError('RPC_FAILED')
    const exact = allowance === this.#config.fee
    return deepFreeze({
      chain: 'sepolia',
      endpointHost: endpointHost(this.#config),
      verificationEndpointHost: verificationEndpointHost(this.#config),
      address: this.#address,
      readiness: 'ready',
      allowance: {
        owner: this.#address,
        spender: this.#config.vaultAddress,
        token: this.#config.assetAddress,
        amount: allowance,
        required: this.#config.fee,
        exact,
        sufficient: exact
      }
    })
  }

  async readBalance(): Promise<{ readonly native: bigint; readonly token: bigint }> {
    this.#assertOpen()
    try {
      const [native, token] = await Promise.all([
        this.#account.getBalance(),
        this.#account.getTokenBalance(this.#config.assetAddress)
      ])
      return { native, token }
    } catch {
      throw walletError('RPC_FAILED')
    }
  }

  async readApprovalTerms(captain: 'home' | 'away'): Promise<{ readonly nonce: bigint; readonly deadline: bigint }> {
    this.#assertOpen()
    await assertVaultConfiguration(this.#reader, this.#config)
    const captainAddress = captain === 'home' ? this.#config.homeCaptain : this.#config.awayCaptain
    let nonceValue: unknown
    let timestamp: bigint
    try {
      ;[nonceValue, timestamp] = await Promise.all([
        this.#reader.readContract({
          address: this.#config.vaultAddress,
          functionName: 'nonces',
          args: [captainAddress]
        }),
        this.#reader.getLatestBlockTimestamp()
      ])
    } catch {
      throw walletError('RPC_FAILED')
    }
    const nonce = normalizeUint(nonceValue)
    if (nonce === undefined || timestamp < 0n || timestamp > MAX_UINT256) throw walletError('RPC_FAILED')
    const latestDeadline = this.#config.disputeDeadline - 1n
    const requestedDeadline = timestamp + 1_800n
    const deadline = requestedDeadline < latestDeadline ? requestedDeadline : latestDeadline
    if (deadline < timestamp) throw walletError('ACTION_NOT_ALLOWED')
    return deepFreeze({ nonce, deadline })
  }

  async signApproval(input: ApprovalRequest): Promise<ApprovalEvidence> {
    this.#assertOpen()
    const snapshot = snapshotApprovalRequest(input)
    const expectedCaptain = snapshot.captain === 'home' ? this.#config.homeCaptain : this.#config.awayCaptain
    if (this.#address.toLowerCase() !== expectedCaptain.toLowerCase()) throw walletError('CAPTAIN_MISMATCH')
    await assertVaultConfiguration(this.#reader, this.#config)
    if (snapshot.chainId !== BigInt(this.#config.chainId) ||
        snapshot.verifyingContract.toLowerCase() !== this.#config.vaultAddress.toLowerCase() ||
        snapshot.fixtureId.toLowerCase() !== this.#config.fixtureId.toLowerCase()) {
      throw walletError('APPROVAL_MISMATCH')
    }
    let proposed: unknown
    let nonce: unknown
    let blockTimestamp: bigint
    try {
      ;[proposed, nonce, blockTimestamp] = await Promise.all([
        this.#reader.readContract({ address: this.#config.vaultAddress, functionName: 'proposedReportHash' }),
        this.#reader.readContract({ address: this.#config.vaultAddress, functionName: 'nonces', args: [this.#address] }),
        this.#reader.getLatestBlockTimestamp()
      ])
    } catch {
      throw walletError('RPC_FAILED')
    }
    if (proposed !== snapshot.reportHash || nonce !== snapshot.nonce) throw walletError('APPROVAL_MISMATCH')
    if (snapshot.deadline < blockTimestamp || snapshot.deadline > this.#config.disputeDeadline) {
      throw walletError('APPROVAL_EXPIRED')
    }
    const typedData = approvalTypedData(snapshot)
    let signature: Hex
    let wdkVerified: boolean
    let recovered: Address
    try {
      const rawSignature = await this.#account.signTypedData(typedData as unknown as Record<string, unknown>)
      if (!isHexSignature(rawSignature)) throw walletError('SIGNATURE_MISMATCH')
      signature = rawSignature
      wdkVerified = await this.#account.verifyTypedData(typedData as unknown as Record<string, unknown>, signature)
      recovered = await this.#dependencies.recoverTypedDataAddress({
        typedData: typedData as unknown as Record<string, unknown>,
        signature
      })
    } catch (error) {
      if (error instanceof WalletError) throw error
      throw walletError('SIGNING_FAILED')
    }
    if (!wdkVerified || recovered.toLowerCase() !== this.#address.toLowerCase() ||
        recovered.toLowerCase() !== expectedCaptain.toLowerCase()) {
      throw walletError('SIGNATURE_MISMATCH')
    }
    return {
      signer: this.#address,
      captain: snapshot.captain,
      digest: approvalDigest(snapshot),
      signature,
      typedData: typedData as unknown as Record<string, unknown>
    }
  }

  async estimateVaultAction(action: VaultAction): Promise<ActionQuote> {
    this.#assertOpen()
    const snapshot = snapshotVaultAction(action)
    const encoded = encodeVaultAction(snapshot, this.#config)
    const id = actionId(this.#address, this.#config, encoded, snapshot)
    await this.#assertActionReady(snapshot)
    const quote = await this.#quote(id, snapshot, encoded)
    return { actionId: id, fee: quote.maximumFee, feeRate: quote.feeRate, wdkEstimatedFee: quote.wdkEstimatedFee }
  }

  async sendVaultAction(action: VaultAction): Promise<ActionState> {
    this.#assertOpen()
    const journal = this.#journal()
    const snapshot = snapshotVaultAction(action)
    const encoded = encodeVaultAction(snapshot, this.#config)
    const id = actionId(this.#address, this.#config, encoded, snapshot)
    const fingerprint = this.#actionFingerprint(snapshot, encoded)
    const active = this.#inFlight.get(id)
    if (active !== undefined) {
      if (active.fingerprint !== fingerprint) throw walletError('CONFLICTING_ACTION')
      return active.promise
    }
    const operation = this.#sendOrReconcile(journal, id, snapshot, encoded)
      .finally(() => this.#inFlight.delete(id))
    this.#inFlight.set(id, { fingerprint, promise: operation })
    return operation
  }

  async waitForReceipt(action: VaultAction, hash: Hex): Promise<ActionState> {
    this.#assertOpen()
    if (!validTransactionHash(hash)) throw walletError('RECEIPT_MISMATCH')
    const journal = this.#journal()
    const snapshot = snapshotVaultAction(action)
    const encoded = encodeVaultAction(snapshot, this.#config)
    const id = actionId(this.#address, this.#config, encoded, snapshot)
    const record = await this.#loadJournal(journal, id, snapshot, encoded)
    if (record === null || record.knownHash === undefined || record.knownHash.toLowerCase() !== hash.toLowerCase()) {
      throw walletError('RECEIPT_MISMATCH')
    }
    return this.#confirmRecordedAction(journal, record, snapshot, hash)
  }

  async reconcileVaultAction(action: VaultAction): Promise<ActionState> {
    this.#assertOpen()
    const journal = this.#journal()
    const snapshot = snapshotVaultAction(action)
    const encoded = encodeVaultAction(snapshot, this.#config)
    const id = actionId(this.#address, this.#config, encoded, snapshot)
    const record = await this.#loadJournal(journal, id, snapshot, encoded)
    if (record === null) return { actionId: id, state: 'unknown' }
    return this.#stateFromRecord(journal, record, snapshot, true)
  }

  async close(): Promise<void> {
    this.#admissionsClosed = true
    if (this.#disposed) return
    try {
      this.#runtime.dispose()
      this.#disposed = true
    } catch {
      throw walletError('DISPOSAL_FAILED')
    }
  }

  async dispose(): Promise<void> {
    await this.close()
  }

  #assertOpen(): void {
    if (this.#admissionsClosed) throw walletError('WALLET_CLOSED')
  }

  #journal(): ActionJournal {
    const journal = this.#dependencies.actionJournal
    if (journal?.durability !== 'durable') throw walletError('DURABLE_JOURNAL_REQUIRED')
    return journal
  }

  #actionFingerprint(action: VaultAction, encoded: EncodedVaultAction): Hex {
    const transaction = this.#transactionBase(encoded)
    const material = [
      transaction.chainId.toString(),
      this.#address.toLowerCase(),
      action.kind,
      String(action.attemptGeneration ?? 0),
      expectedReportHash(action) ?? '',
      canonicalActionMaterial(action),
      transaction.to.toLowerCase(),
      transaction.value.toString(),
      keccak256(transaction.data).toLowerCase()
    ].join(':')
    return keccak256(toHex(material))
  }

  #transactionBase(encoded: EncodedVaultAction): {
    readonly to: Address
    readonly value: bigint
    readonly data: Hex
    readonly chainId: bigint
  } {
    if (encoded.mode === 'transaction') {
      const { mode: _mode, ...transaction } = encoded
      return {
        to: getAddress(transaction.to),
        value: transaction.value,
        data: transaction.data as Hex,
        chainId: transaction.chainId ?? BigInt(this.#config.chainId)
      }
    }
    return {
      to: this.#config.assetAddress,
      value: 0n,
      data: encodeFunctionData({
        abi: ERC20_APPROVE_ABI,
        functionName: 'approve',
        args: [this.#config.vaultAddress, encoded.amount]
      }) as Hex,
      chainId: BigInt(this.#config.chainId)
    }
  }

  #bindTransaction(
    encoded: EncodedVaultAction,
    gasLimit: bigint,
    feeRate: bigint,
    nonce?: number
  ): PreparedTransaction['transaction'] {
    const base = this.#transactionBase(encoded)
    return { ...base, ...(nonce === undefined ? {} : { nonce }), gasLimit, maxFeePerGas: feeRate }
  }

  async #readVerifierPendingNonce(): Promise<{ readonly bigint: bigint; readonly number: number }> {
    let pendingNonce: bigint
    try {
      pendingNonce = await this.#reader.getPendingTransactionCount({ address: this.#address })
    } catch {
      throw walletError('RPC_FAILED')
    }
    if (pendingNonce < 0n || pendingNonce > MAX_WDK_NONCE) throw walletError('RPC_FAILED')
    return { bigint: pendingNonce, number: Number(pendingNonce) }
  }

  async #sendOrReconcile(
    journal: ActionJournal,
    id: Hex,
    action: VaultAction,
    encoded: EncodedVaultAction
  ): Promise<ActionState> {
    const existing = await this.#loadJournal(journal, id, action, encoded)
    if (existing !== null) return this.#stateFromRecord(journal, existing, action)
    return this.#sendNew(journal, id, action, encoded)
  }

  async #quote(
    id: Hex,
    action: VaultAction,
    encoded: EncodedVaultAction,
    nonce?: number
  ): Promise<PreparedTransaction> {
    try {
      if (typeof this.#account.quoteSendTransaction !== 'function') throw walletError('QUOTE_FAILED')
      const rates = await this.#runtime.getFeeRates('sepolia')
      const feeRate = rates.normal
      if (typeof feeRate !== 'bigint' || feeRate <= 0n || feeRate > this.#config.maxFeePerGas) {
        throw walletError('FEE_CAP_EXCEEDED')
      }
      const base = this.#transactionBase(encoded)
      const gasLimit = await this.#reader.estimateGas({
        account: this.#address,
        to: base.to,
        data: base.data,
        value: base.value,
        chainId: base.chainId,
        maxFeePerGas: feeRate
      })
      if (typeof gasLimit !== 'bigint' || gasLimit <= 0n) throw walletError('QUOTE_FAILED')
      const maximumFee = gasLimit * feeRate
      if (maximumFee > this.#config.maxTotalFee) throw walletError('FEE_CAP_EXCEEDED')
      const transaction = this.#bindTransaction(encoded, gasLimit, feeRate, nonce)
      const result = await this.#account.quoteSendTransaction(transaction)
      if (typeof result.fee !== 'bigint' || result.fee < 0n) throw walletError('QUOTE_FAILED')
      if (result.fee > this.#config.maxTotalFee) throw walletError('FEE_CAP_EXCEEDED')
      return {
        actionId: id,
        actionKind: action.kind,
        encodedDataHash: keccak256(transaction.data),
        transaction,
        maximumFee,
        wdkEstimatedFee: result.fee,
        feeRate
      }
    } catch (error) {
      if (error instanceof WalletError) throw error
      throw walletError('QUOTE_FAILED')
    }
  }

  async #sendNew(
    journal: ActionJournal,
    id: Hex,
    action: VaultAction,
    encoded: EncodedVaultAction
  ): Promise<ActionState> {
    await this.#assertActionReady(action)
    await this.#quote(id, action, encoded)
    const pendingNonce = await this.#readVerifierPendingNonce()
    const preBroadcastBlockNumber = await this.#readRecoveryAnchor()
    const prepared = await this.#quote(id, action, encoded, pendingNonce.number)
    const timestamp = this.#dependencies.now()
    const boundReportHash = expectedReportHash(action)
    const intent: ActionJournalRecord = Object.freeze({
      actionId: id,
      actionKind: action.kind,
      account: this.#address,
      chainId: this.#config.chainId,
      vault: this.#config.vaultAddress,
      contractFixtureId: this.#config.fixtureId,
      fixtureConfigHash: this.#config.fixtureConfigHash,
      destination: prepared.transaction.to,
      transactionValue: prepared.transaction.value,
      encodedDataHash: prepared.encodedDataHash,
      actionFingerprint: this.#actionFingerprint(action, encoded),
      attemptGeneration: action.attemptGeneration ?? 0,
      ...(boundReportHash === undefined ? {} : { expectedReportHash: boundReportHash }),
      state: 'intent',
      revision: 0n,
      preBroadcastPendingNonce: pendingNonce.bigint,
      preBroadcastBlockNumber,
      gasLimit: prepared.transaction.gasLimit,
      maxFeePerGas: prepared.transaction.maxFeePerGas,
      createdAt: timestamp,
      updatedAt: timestamp
    })
    const reservation: ActionNonceReservation = Object.freeze({
      account: this.#address,
      chainId: this.#config.chainId,
      vault: this.#config.vaultAddress,
      nonce: pendingNonce.bigint,
      actionId: id,
      actionFingerprint: this.#actionFingerprint(action, encoded),
      createdAt: timestamp,
      updatedAt: timestamp
    })
    let admission
    try {
      admission = await journal.admit(intent, reservation)
    } catch (error) {
      if (typeof error === 'object' && error !== null && (error as { readonly code?: string }).code === 'CONFLICTING_ACTION') {
        throw walletError('CONFLICTING_ACTION')
      }
      throw walletError('JOURNAL_FAILED')
    }
    if (typeof admission !== 'object' || admission === null || typeof admission.inserted !== 'boolean') {
      throw walletError('JOURNAL_FAILED')
    }
    this.#validateJournalRecord(admission.record)
    this.#assertJournalIdentity(admission.record, id)
    await this.#assertJournalAction(journal, admission.record, action, encoded)
    if (admission.inserted) this.#assertJournalBinding(admission.record, reservation, prepared)
    if (!admission.inserted) return this.#stateFromRecord(journal, admission.record, action)

    try {
      await this.#assertActionReady(action)
      const result = await this.#account.sendTransaction(prepared.transaction)
      if (!validTransactionHash(result.hash)) throw new Error('INVALID_WDK_TRANSACTION_RESULT')
      await this.#updateJournal(journal, id, 'submitted', result.hash)
      this.#lastTransaction = { hash: result.hash, state: 'submitted' }
      return { actionId: id, hash: result.hash, state: 'submitted' }
    } catch (error) {
      if (error instanceof WalletError && error.code === 'JOURNAL_FAILED') throw error
      if (error instanceof WalletError && ['ACTION_NOT_ALLOWED', 'NETWORK_MISMATCH', 'VAULT_CODE_MISMATCH',
        'VAULT_CONFIG_MISMATCH', 'RPC_FAILED', 'CAPTAIN_MISMATCH'].includes(error.code)) {
        await this.#updateJournal(journal, id, 'cancelled')
        throw error
      }
      const knownHash = extractedHash(error)
      if (knownHash !== undefined) {
        await this.#updateJournal(journal, id, 'submitted', knownHash)
        this.#lastTransaction = { hash: knownHash, state: 'submitted' }
        return { actionId: id, hash: knownHash, state: 'submitted' }
      }
      await this.#updateJournal(journal, id, 'unknown')
      throw walletError('BROADCAST_UNKNOWN')
    }
  }

  async #assertActionReady(action: VaultAction): Promise<void> {
    await assertVaultConfiguration(this.#reader, this.#config)
    this.#assertActionRole(action)
    await this.#assertActionAllowed(action)
    await this.#assertExpectedReportBeforeBroadcast(action)
  }

  async #assertExpectedReportBeforeBroadcast(action: VaultAction): Promise<void> {
    const expected = expectedReportHash(action)
    if (expected === undefined) return
    if (action.kind === 'proposeReport') {
      if (expected.toLowerCase() !== action.reportHash.toLowerCase()) throw walletError('ACTION_NOT_ALLOWED')
      return
    }
    let current: unknown
    try {
      current = await this.#reader.readContract({
        address: this.#config.vaultAddress,
        functionName: 'proposedReportHash'
      })
    } catch {
      throw walletError('RPC_FAILED')
    }
    if (normalizeHash(current) !== expected.toLowerCase()) throw walletError('ACTION_NOT_ALLOWED')
  }

  async #loadJournal(
    journal: ActionJournal,
    id: Hex,
    action: VaultAction,
    encoded: EncodedVaultAction
  ): Promise<ActionJournalRecord | null> {
    try {
      const record = await journal.get(id)
      if (record === null) return null
      this.#validateJournalRecord(record)
      this.#assertJournalIdentity(record, id)
      await this.#assertJournalAction(journal, record, action, encoded)
      return record
    } catch (error) {
      if (error instanceof WalletError) throw error
      throw walletError('JOURNAL_FAILED')
    }
  }

  #validateJournalRecord(record: unknown): asserts record is ActionJournalRecord {
    if (typeof record !== 'object' || record === null) throw walletError('JOURNAL_FAILED')
    const candidate = record as Partial<ActionJournalRecord>
    const destination = normalizeAddress(candidate.destination)
    if (!validTransactionHash(candidate.actionId) || typeof candidate.actionKind !== 'string' ||
        !['approveFunding', 'fund', 'proposeReport', 'settle', 'openDispute', 'resolveDispute', 'refund',
          'finalizeDisputeTimeout'].includes(candidate.actionKind) ||
        !exactAddress(candidate.account, this.#address) || candidate.chainId !== this.#config.chainId ||
        !exactAddress(candidate.vault, this.#config.vaultAddress) ||
        normalizeHash(candidate.contractFixtureId) !== this.#config.fixtureId ||
        normalizeHash(candidate.fixtureConfigHash) !== this.#config.fixtureConfigHash ||
        normalizeHash(candidate.encodedDataHash) === undefined ||
        normalizeHash(candidate.actionFingerprint) === undefined ||
        !Number.isSafeInteger(candidate.attemptGeneration) || candidate.attemptGeneration! < 0 ||
        (candidate.expectedReportHash !== undefined && normalizeHash(candidate.expectedReportHash) === undefined) ||
        destination === undefined ||
        typeof candidate.transactionValue !== 'bigint' || candidate.transactionValue !== 0n ||
        typeof candidate.state !== 'string' || !(ACTION_STATES as readonly string[]).includes(candidate.state) ||
        typeof candidate.revision !== 'bigint' || candidate.revision < 0n || candidate.revision > MAX_UINT256 ||
        typeof candidate.preBroadcastPendingNonce !== 'bigint' ||
          candidate.preBroadcastPendingNonce < 0n || candidate.preBroadcastPendingNonce > MAX_WDK_NONCE ||
        typeof candidate.preBroadcastBlockNumber !== 'bigint' || candidate.preBroadcastBlockNumber < 0n ||
        candidate.preBroadcastBlockNumber > MAX_UINT256 ||
        typeof candidate.gasLimit !== 'bigint' || candidate.gasLimit <= 0n || candidate.gasLimit > MAX_UINT256 ||
        typeof candidate.maxFeePerGas !== 'bigint' || candidate.maxFeePerGas <= 0n ||
        candidate.maxFeePerGas > MAX_UINT256 ||
        candidate.maxFeePerGas > this.#config.maxFeePerGas ||
        candidate.gasLimit * candidate.maxFeePerGas > this.#config.maxTotalFee ||
        typeof candidate.createdAt !== 'bigint' || candidate.createdAt < 0n || candidate.createdAt > MAX_UINT256 ||
        typeof candidate.updatedAt !== 'bigint' || candidate.updatedAt < 0n || candidate.updatedAt > MAX_UINT256 ||
        candidate.updatedAt < candidate.createdAt ||
        (candidate.knownHash !== undefined && !validTransactionHash(candidate.knownHash)) ||
        (['submitted', 'pending', 'confirmed', 'reverted'].includes(candidate.state) && candidate.knownHash === undefined)) {
      throw walletError('JOURNAL_FAILED')
    }
  }

  #assertJournalIdentity(record: ActionJournalRecord, id: Hex): void {
    if (record.actionId !== id) throw walletError('JOURNAL_FAILED')
  }

  async #assertJournalAction(
    journal: ActionJournal,
    record: ActionJournalRecord,
    action: VaultAction,
    encoded: EncodedVaultAction
  ): Promise<void> {
    const base = this.#transactionBase(encoded)
    const dataHash = keccak256(base.data)
    const fingerprint = this.#actionFingerprint(action, encoded)
    if (record.actionKind !== action.kind || record.encodedDataHash.toLowerCase() !== dataHash.toLowerCase() ||
        record.actionFingerprint.toLowerCase() !== fingerprint.toLowerCase() ||
        record.attemptGeneration !== (action.attemptGeneration ?? 0) ||
        record.expectedReportHash?.toLowerCase() !== expectedReportHash(action)?.toLowerCase()) {
      throw walletError('CONFLICTING_ACTION')
    }
    if (!exactAddress(record.destination, base.to) || record.transactionValue !== base.value ||
        record.chainId !== Number(base.chainId) || record.contractFixtureId !== this.#config.fixtureId ||
        record.fixtureConfigHash !== this.#config.fixtureConfigHash) {
      throw walletError('JOURNAL_FAILED')
    }
    let reservation: ActionNonceReservation | null
    try {
      reservation = await journal.getReservation({
        account: record.account,
        chainId: record.chainId,
        nonce: record.preBroadcastPendingNonce
      })
    } catch (error) {
      if (error instanceof WalletError) throw error
      throw walletError('JOURNAL_FAILED')
    }
    this.#assertReservation(record, reservation, action, encoded)
  }

  #validateReservation(reservation: unknown): asserts reservation is ActionNonceReservation {
    if (typeof reservation !== 'object' || reservation === null) throw walletError('JOURNAL_FAILED')
    const candidate = reservation as Partial<ActionNonceReservation>
    if (normalizeAddress(candidate.account) === undefined || !Number.isSafeInteger(candidate.chainId) ||
        normalizeAddress(candidate.vault) === undefined || typeof candidate.nonce !== 'bigint' ||
        candidate.nonce < 0n || candidate.nonce > MAX_WDK_NONCE || normalizeHash(candidate.actionId) === undefined ||
        normalizeHash(candidate.actionFingerprint) === undefined || typeof candidate.createdAt !== 'bigint' ||
        candidate.createdAt < 0n || candidate.createdAt > MAX_UINT256 || typeof candidate.updatedAt !== 'bigint' ||
        candidate.updatedAt < candidate.createdAt || candidate.updatedAt > MAX_UINT256) {
      throw walletError('JOURNAL_FAILED')
    }
  }

  #assertReservation(
    record: ActionJournalRecord,
    reservation: ActionNonceReservation | null,
    action: VaultAction,
    encoded: EncodedVaultAction
  ): void {
    if (reservation === null) throw walletError('JOURNAL_FAILED')
    this.#validateReservation(reservation)
    if (!exactAddress(reservation.account, record.account) || reservation.chainId !== record.chainId ||
        !exactAddress(reservation.vault, record.vault) || reservation.nonce !== record.preBroadcastPendingNonce ||
        reservation.actionId.toLowerCase() !== record.actionId.toLowerCase() ||
        reservation.createdAt !== record.createdAt) {
      throw walletError('JOURNAL_FAILED')
    }
    const fingerprint = this.#actionFingerprint(action, encoded)
    if (reservation.actionFingerprint.toLowerCase() !== fingerprint.toLowerCase()) throw walletError('CONFLICTING_ACTION')
  }

  #assertJournalBinding(
    record: ActionJournalRecord,
    reservation: ActionNonceReservation,
    prepared: PreparedTransaction
  ): void {
    if (!exactAddress(record.destination, prepared.transaction.to) || record.transactionValue !== 0n ||
        record.encodedDataHash.toLowerCase() !== prepared.encodedDataHash.toLowerCase() ||
        record.preBroadcastPendingNonce !== reservation.nonce || record.gasLimit !== prepared.transaction.gasLimit ||
        record.maxFeePerGas !== prepared.transaction.maxFeePerGas || reservation.actionId !== record.actionId) {
      throw walletError('JOURNAL_FAILED')
    }
  }

  async #updateJournal(
    journal: ActionJournal,
    id: Hex,
    state: ActionJournalRecord['state'],
    knownHash?: Hex
  ): Promise<void> {
    try {
      await journal.update(id, {
        state,
        ...(knownHash === undefined ? {} : { knownHash }),
        updatedAt: this.#dependencies.now()
      })
    } catch {
      throw walletError('JOURNAL_FAILED')
    }
  }

  async #stateFromRecord(
    journal: ActionJournal,
    record: ActionJournalRecord,
    action: VaultAction,
    recoverUnknown = false
  ): Promise<ActionState> {
    if (record.state === 'cancelled') {
      return { actionId: record.actionId, state: 'cancelled' }
    }
    if (record.state === 'intent' || record.state === 'unknown') {
      if (!recoverUnknown) return { actionId: record.actionId, state: 'unknown' }
      return this.#recoverReservedNonce(journal, record, action)
    }
    if (record.state === 'reverted') {
      if (record.knownHash === undefined) throw walletError('JOURNAL_FAILED')
      return { actionId: record.actionId, state: 'reverted', hash: record.knownHash }
    }
    if (record.knownHash === undefined) throw walletError('JOURNAL_FAILED')
    return this.#confirmRecordedAction(journal, record, action, record.knownHash)
  }

  async #recoverReservedNonce(
    journal: ActionJournal,
    record: ActionJournalRecord,
    action: VaultAction
  ): Promise<ActionState> {
    let observations: readonly [NonceRecoveryObservation, NonceRecoveryObservation]
    try {
      observations = await Promise.all([
        this.#observeReservedNonce(this.#primaryReader, record),
        this.#observeReservedNonce(this.#reader, record)
      ])
    } catch {
      await this.#updateJournal(journal, record.actionId, 'unknown')
      return { actionId: record.actionId, state: 'unknown' }
    }
    const [primary, verification] = observations
    const primaryHash = normalizeHash(primary.transaction?.hash)
    const verificationHash = normalizeHash(verification.transaction?.hash)
    if (primary.transaction !== null || verification.transaction !== null) {
      if (primary.transaction === null || verification.transaction === null || primaryHash === undefined ||
          verificationHash === undefined || primaryHash !== verificationHash) {
        await this.#updateJournal(journal, record.actionId, 'unknown')
        return { actionId: record.actionId, state: 'unknown' }
      }
      this.#assertRecoveredTransaction(record, primary.transaction)
      this.#assertRecoveredTransaction(record, verification.transaction)
      await this.#updateJournal(journal, record.actionId, 'submitted', primaryHash)
      const recovered = { ...record, state: 'submitted' as const, knownHash: primaryHash }
      return this.#confirmRecordedAction(journal, recovered, action, primaryHash)
    }
    await this.#updateJournal(journal, record.actionId, 'unknown')
    return { actionId: record.actionId, state: 'unknown' }
  }

  async #observeReservedNonce(reader: ReadClient, record: ActionJournalRecord): Promise<NonceRecoveryObservation> {
    const [latestNonce, pendingNonce, tip] = await Promise.all([
      reader.getLatestTransactionCount({ address: record.account }),
      reader.getPendingTransactionCount({ address: record.account }),
      reader.getBlockNumber()
    ])
    if (latestNonce < 0n || pendingNonce < 0n || tip < 0n) throw walletError('RECONCILIATION_REQUIRED')
    if (tip < record.preBroadcastBlockNumber) throw walletError('RECONCILIATION_REQUIRED')
    for (let blockNumber = record.preBroadcastBlockNumber; blockNumber <= tip; blockNumber += 1n) {
      const block = await reader.getBlockTransactions({ blockNumber })
      for (const candidate of block?.transactions ?? []) {
        const from = normalizeAddress(candidate.from)
        const nonce = normalizeUint(candidate.nonce, MAX_WDK_NONCE)
        if (from?.toLowerCase() !== record.account.toLowerCase() || nonce !== record.preBroadcastPendingNonce) continue
        return { latestNonce, pendingNonce, transaction: candidate }
      }
    }
    return { latestNonce, pendingNonce, transaction: null }
  }

  async #readRecoveryAnchor(): Promise<bigint> {
    let primaryTip: bigint
    let verificationTip: bigint
    try {
      [primaryTip, verificationTip] = await Promise.all([
        this.#primaryReader.getBlockNumber(),
        this.#reader.getBlockNumber()
      ])
    } catch {
      throw walletError('RPC_FAILED')
    }
    if (primaryTip < 0n || verificationTip < 0n || primaryTip > MAX_UINT256 || verificationTip > MAX_UINT256) {
      throw walletError('RPC_FAILED')
    }
    return primaryTip < verificationTip ? primaryTip : verificationTip
  }

  #assertRecoveredTransaction(record: ActionJournalRecord, transaction: PublicTransaction): void {
    const hash = normalizeHash(transaction.hash)
    const from = normalizeAddress(transaction.from)
    const to = normalizeAddress(transaction.to)
    const input = normalizeHexData(transaction.input)
    const value = normalizeUint(transaction.value)
    const chainId = normalizeUint(transaction.chainId)
    const nonce = normalizeUint(transaction.nonce, MAX_WDK_NONCE)
    const gas = normalizeUint(transaction.gas)
    const maxFeePerGas = normalizeUint(transaction.maxFeePerGas)
    if (hash === undefined || from === undefined || to === undefined || input === undefined || value === undefined ||
        chainId === undefined || nonce === undefined || gas === undefined || maxFeePerGas === undefined ||
        from.toLowerCase() !== record.account.toLowerCase() || to.toLowerCase() !== record.destination.toLowerCase() ||
        keccak256(input).toLowerCase() !== record.encodedDataHash.toLowerCase() || value !== record.transactionValue ||
        chainId !== BigInt(record.chainId) || nonce !== record.preBroadcastPendingNonce || gas !== record.gasLimit ||
        maxFeePerGas !== record.maxFeePerGas) {
      throw walletError('RECEIPT_MISMATCH')
    }
  }

  async #confirmRecordedAction(
    journal: ActionJournal,
    record: ActionJournalRecord,
    action: VaultAction,
    hash: Hex
  ): Promise<ActionState> {
    try {
      const reconciled = await this.#waitForRecordedReceipt(record, action, hash)
      await this.#updateJournal(journal, record.actionId, 'confirmed', hash)
      return { ...reconciled, actionId: record.actionId }
    } catch (error) {
      if (error instanceof WalletError && error.code === 'TRANSACTION_PENDING') {
        await this.#updateJournal(journal, record.actionId, 'pending', hash)
        return { actionId: record.actionId, hash, state: 'pending' }
      }
      if (error instanceof WalletError && error.code === 'TRANSACTION_REVERTED') {
        await this.#updateJournal(journal, record.actionId, 'reverted', hash)
        return { actionId: record.actionId, hash, state: 'reverted' }
      }
      throw error
    }
  }

  async #waitForRecordedReceipt(
    record: ActionJournalRecord,
    action: VaultAction,
    hash: Hex
  ): Promise<ActionState> {
    if (!validTransactionHash(hash) || record.knownHash === undefined || record.knownHash.toLowerCase() !== hash.toLowerCase()) {
      throw walletError('RECEIPT_MISMATCH')
    }
    try {
      if (await this.#reader.getChainId() !== this.#config.chainId) throw walletError('NETWORK_MISMATCH')
    } catch (error) {
      if (error instanceof WalletError) throw error
      throw walletError('RECONCILIATION_REQUIRED')
    }

    const initial = await this.#fetchReceiptSnapshot(record, hash)
    if (initial === null) throw walletError('TRANSACTION_PENDING')
    await this.#assertConfirmationDepth(initial.anchor)

    const confirmed = await this.#fetchReceiptSnapshot(record, hash)
    if (confirmed === null || !this.#sameReceiptSnapshot(initial, confirmed)) {
      throw walletError('RECEIPT_MISMATCH')
    }

    await this.#assertCanonicalBlock(confirmed.anchor)
    if (confirmed.outcome === 'reverted') {
      await this.#assertCanonicalBlock(confirmed.anchor)
      this.#lastTransaction = { hash, state: 'reverted' }
      throw walletError('TRANSACTION_REVERTED')
    }
    let verifiedReportHash: Hex | undefined
    try {
      verifiedReportHash = await this.#assertExpectedVerifierEvent(
        action,
        confirmed.publicReceipt,
        record,
        confirmed.anchor
      )
      await this.#assertReceiptPostState(action, confirmed.anchor, record)
    } catch (error) {
      if (error instanceof WalletError) throw error
      throw walletError('RECONCILIATION_REQUIRED')
    }
    await this.#assertCanonicalBlock(confirmed.anchor)
    await this.#assertConfirmationDepth(confirmed.anchor)

    const canonicalHash = normalizeHash(hash)
    if (canonicalHash === undefined) throw walletError('RECEIPT_MISMATCH')
    this.#lastTransaction = { hash, state: 'confirmed' }
    return {
      actionId: record.actionId,
      hash,
      state: 'confirmed',
      evidence: this.#buildVerifiedActionEvidence(
        action,
        record,
        confirmed.transaction,
        canonicalHash,
        verifiedReportHash
      )
    }
  }

  #buildVerifiedActionEvidence(
    action: VaultAction,
    record: ActionJournalRecord,
    transaction: NormalizedPublicTransaction,
    txHash: Hex,
    reportHash: Hex | undefined
  ): VerifiedActionEvidence {
    const base: VerifiedActionEvidenceBase = {
      actionId: record.actionId,
      txHash,
      sender: transaction.from,
      destination: transaction.to,
      calldataHash: keccak256(transaction.input),
      nonce: transaction.nonce,
      gasLimit: transaction.gas,
      maxFeePerGas: transaction.maxFeePerGas,
      contractFixtureId: record.contractFixtureId,
      fixtureConfigHash: record.fixtureConfigHash,
      blockHash: transaction.blockHash,
      blockNumber: transaction.blockNumber,
      primaryRpcHost: endpointHost(this.#config),
      verificationRpcHost: verificationEndpointHost(this.#config)
    }
    const requireReportHash = (): Hex => {
      const normalized = normalizeHash(reportHash)
      if (normalized === undefined) throw walletError('RECEIPT_MISMATCH')
      return normalized
    }
    switch (action.kind) {
      case 'approveFunding':
        return deepFreeze({ ...base, kind: 'approveFunding' })
      case 'fund':
        return deepFreeze({ ...base, kind: 'fund' })
      case 'proposeReport':
        return deepFreeze({ ...base, kind: 'proposeReport', reportHash: requireReportHash() })
      case 'settle':
        return deepFreeze({ ...base, kind: 'settle', reportHash: requireReportHash() })
      case 'openDispute':
        return deepFreeze({ ...base, kind: 'openDispute', reportHash: requireReportHash() })
      case 'resolveDispute':
        return deepFreeze({
          ...base,
          kind: 'resolveDispute',
          outcome: action.outcome,
          reasonHash: action.reasonHash,
          reportHash: requireReportHash()
        })
      case 'refund':
        return deepFreeze({ ...base, kind: 'refund' })
      case 'finalizeDisputeTimeout':
        return deepFreeze({ ...base, kind: 'finalizeDisputeTimeout', reportHash: requireReportHash() })
    }
  }

  async #fetchReceiptSnapshot(record: ActionJournalRecord, hash: Hex): Promise<ReceiptSnapshot | null> {
    let wdkReceipt
    let publicReceipt
    let transaction
    try {
      ;[wdkReceipt, publicReceipt, transaction] = await Promise.all([
        this.#account.getTransactionReceipt(hash),
        this.#reader.getTransactionReceipt({ hash }),
        this.#reader.getTransaction({ hash })
      ])
    } catch {
      throw walletError('RECONCILIATION_REQUIRED')
    }
    if (wdkReceipt === null || publicReceipt === null) return null
    const anchor = this.#normalizeReceiptAnchors(hash, wdkReceipt, publicReceipt)
    const outcome = this.#receiptOutcome(wdkReceipt.status, publicReceipt.status)
    if (transaction === null) throw walletError('RECEIPT_MISMATCH')
    return {
      outcome,
      anchor,
      publicReceipt,
      transaction: this.#normalizeRecordedTransaction(record, hash, transaction, anchor)
    }
  }

  #receiptOutcome(wdkStatus: unknown, publicStatus: unknown): ReceiptOutcome {
    const wdkOutcome = wdkStatus === 1 || wdkStatus === 1n
      ? 'success'
      : wdkStatus === 0 || wdkStatus === 0n ? 'reverted' : undefined
    const publicOutcome = publicStatus === 'success'
      ? 'success'
      : publicStatus === 'reverted' ? 'reverted' : undefined
    if (wdkOutcome === undefined || publicOutcome === undefined || wdkOutcome !== publicOutcome) {
      throw walletError('RECEIPT_MISMATCH')
    }
    return wdkOutcome
  }

  #sameReceiptSnapshot(first: ReceiptSnapshot, second: ReceiptSnapshot): boolean {
    return first.outcome === second.outcome &&
      first.anchor.blockHash === second.anchor.blockHash &&
      first.anchor.blockNumber === second.anchor.blockNumber &&
      first.transaction.hash === second.transaction.hash &&
      first.transaction.blockHash === second.transaction.blockHash &&
      first.transaction.blockNumber === second.transaction.blockNumber
  }

  async #assertCanonicalBlock(anchor: ReceiptAnchor): Promise<void> {
    let block
    try {
      block = await this.#reader.getBlock({ blockNumber: anchor.blockNumber })
    } catch {
      throw walletError('RECONCILIATION_REQUIRED')
    }
    const blockHash = normalizeHash(block?.hash)
    const blockNumber = normalizeBlockNumber(block?.number)
    if (blockHash === undefined || blockNumber !== anchor.blockNumber || blockHash !== anchor.blockHash) {
      throw walletError('RECEIPT_MISMATCH')
    }
  }

  async #assertConfirmationDepth(anchor: ReceiptAnchor): Promise<void> {
    let tipValue: unknown
    try {
      tipValue = await this.#reader.getBlockNumber()
    } catch {
      throw walletError('RECONCILIATION_REQUIRED')
    }
    const tip = normalizeUint(tipValue)
    if (tip === undefined || tip < anchor.blockNumber) throw walletError('RECONCILIATION_REQUIRED')
    if (tip - anchor.blockNumber < BigInt(this.#config.confirmationDepth)) {
      throw walletError('TRANSACTION_PENDING')
    }
  }

  #normalizeReceiptAnchors(
    hash: Hex,
    wdkReceipt: NonNullable<Awaited<ReturnType<WdkAccount['getTransactionReceipt']>>>,
    publicReceipt: PublicReceipt
  ): ReceiptAnchor {
    const expectedHash = normalizeHash(hash)
    const wdkHash = normalizeHash(wdkReceipt.hash)
    const publicHash = normalizeHash(publicReceipt.transactionHash)
    if (expectedHash === undefined || wdkHash !== expectedHash || publicHash !== expectedHash) {
      throw walletError('RECEIPT_MISMATCH')
    }
    const wdkBlockHash = normalizeHash(wdkReceipt.blockHash)
    const publicBlockHash = normalizeHash(publicReceipt.blockHash)
    const wdkBlockNumber = normalizeBlockNumber(wdkReceipt.blockNumber)
    const publicBlockNumber = normalizeBlockNumber(publicReceipt.blockNumber)
    if (wdkBlockHash === undefined || publicBlockHash === undefined ||
        wdkBlockNumber === undefined || publicBlockNumber === undefined ||
        wdkBlockHash !== publicBlockHash ||
        wdkBlockNumber !== publicBlockNumber) {
      throw walletError('RECEIPT_MISMATCH')
    }
    this.#validateReceiptLogs(wdkReceipt.logs)
    this.#validateReceiptLogs(publicReceipt.logs)
    return { blockHash: publicBlockHash, blockNumber: publicBlockNumber }
  }

  #validateReceiptLogs(logs: readonly ReceiptLog[] | null | undefined): void {
    if (!Array.isArray(logs) || logs.length > MAX_RECEIPT_LOGS || logs.some((log) => !isReceiptLog(log))) {
      throw walletError('RECEIPT_MISMATCH')
    }
  }

  async #assertExpectedVerifierEvent(
    action: VaultAction,
    publicReceipt: PublicReceipt,
    record: ActionJournalRecord,
    anchor: ReceiptAnchor
  ): Promise<Hex | undefined> {
    const expectedHash = expectedReportHash(action)
    if (expectedHash !== undefined && action.kind !== 'proposeReport') {
      const current = await this.#readCurrentReportHash(anchor)
      if (current !== expectedHash.toLowerCase()) throw walletError('RECEIPT_MISMATCH')
    }
    const logs = publicReceipt.logs ?? []
    const evidence = logs.find((entry) => {
      const logAddress = normalizeAddress(entry.address)
      if (logAddress === undefined) return false
      try {
        if (action.kind === 'approveFunding') {
          if (logAddress.toLowerCase() !== this.#config.assetAddress.toLowerCase()) return false
          const decoded = decodeEventLog({
            abi: ERC20_APPROVAL_EVENT_ABI,
            data: entry.data ?? '0x',
            topics: [...(entry.topics ?? [])],
            strict: true
          } as never) as { readonly eventName: string; readonly args: Record<string, unknown> }
          return decoded.eventName === 'Approval' &&
            normalizeAddress(decoded.args['owner'])?.toLowerCase() === record.account.toLowerCase() &&
            normalizeAddress(decoded.args['spender'])?.toLowerCase() === this.#config.vaultAddress.toLowerCase() &&
            decoded.args['value'] === action.amount
        }
        if (logAddress.toLowerCase() !== this.#config.vaultAddress.toLowerCase()) return false
        const decoded = decodeEventLog({
          abi: vaultArtifact.abi,
          data: entry.data ?? '0x',
          topics: [...(entry.topics ?? [])],
          strict: true
        } as never) as { readonly eventName: string; readonly args: Record<string, unknown> }
        if (!(MATCH_VAULT_EVENT_NAMES as readonly string[]).includes(decoded.eventName)) return false
        switch (action.kind) {
          case 'fund':
            return decoded.eventName === 'Funded' &&
              decoded.args['fixtureId'] === this.#config.fixtureId &&
              normalizeAddress(decoded.args['organizer'])?.toLowerCase() === this.#config.organizer.toLowerCase() &&
              decoded.args['amount'] === this.#config.fee
          case 'proposeReport':
            return decoded.eventName === 'ReportProposed' &&
              decoded.args['fixtureId'] === this.#config.fixtureId &&
              decoded.args['reportHash'] === action.reportHash &&
              normalizeAddress(decoded.args['referee'])?.toLowerCase() === this.#config.referee.toLowerCase()
          case 'settle':
            return decoded.eventName === 'Settled' &&
              decoded.args['fixtureId'] === this.#config.fixtureId &&
              decoded.args['reportHash'] === action.homeApproval.reportHash &&
              normalizeAddress(decoded.args['referee'])?.toLowerCase() === this.#config.referee.toLowerCase() &&
              decoded.args['amount'] === this.#config.fee
          case 'openDispute':
            return decoded.eventName === 'DisputeOpened' &&
              decoded.args['fixtureId'] === this.#config.fixtureId &&
              decoded.args['reportHash'] === expectedHash &&
              decoded.args['reasonHash'] === action.reasonHash &&
              normalizeAddress(decoded.args['captain'])?.toLowerCase() === record.account.toLowerCase()
          case 'resolveDispute':
            return decoded.eventName === 'DisputeResolved' &&
              decoded.args['fixtureId'] === this.#config.fixtureId &&
              decoded.args['reportHash'] === expectedHash &&
              decoded.args['reasonHash'] === action.reasonHash &&
              decoded.args['payReferee'] === (action.outcome === 'PAY_REFEREE') &&
              normalizeAddress(decoded.args['destination'])?.toLowerCase() === (
                action.outcome === 'PAY_REFEREE' ? this.#config.referee : this.#config.organizer
              ).toLowerCase() &&
              decoded.args['amount'] === this.#config.fee
          case 'refund':
            return decoded.eventName === 'Refunded' &&
              decoded.args['fixtureId'] === this.#config.fixtureId &&
              normalizeAddress(decoded.args['organizer'])?.toLowerCase() === this.#config.organizer.toLowerCase() &&
              decoded.args['amount'] === this.#config.fee
          case 'finalizeDisputeTimeout':
            return decoded.eventName === 'DisputeTimeoutRefunded' &&
              decoded.args['fixtureId'] === this.#config.fixtureId &&
              decoded.args['reportHash'] === expectedHash &&
              decoded.args['reasonHash'] === DISPUTE_TIMEOUT_REASON_HASH &&
              normalizeAddress(decoded.args['caller'])?.toLowerCase() === record.account.toLowerCase() &&
              normalizeAddress(decoded.args['organizer'])?.toLowerCase() === this.#config.organizer.toLowerCase() &&
              decoded.args['amount'] === this.#config.fee
          default:
            return false
        }
      } catch {
        return false
      }
    })
    if (evidence === undefined) throw walletError('RECEIPT_MISMATCH')
    return expectedHash
  }

  async #readCurrentReportHash(anchor: ReceiptAnchor): Promise<Hex> {
    try {
      const current = await this.#reader.readContract({
        address: this.#config.vaultAddress,
        functionName: 'proposedReportHash',
        blockHash: anchor.blockHash,
        requireCanonical: true
      })
      requireHash(current)
      return current.toLowerCase() as Hex
    } catch (error) {
      if (error instanceof WalletError) throw error
      throw walletError('RECONCILIATION_REQUIRED')
    }
  }

  #normalizeRecordedTransaction(
    record: ActionJournalRecord,
    hash: Hex,
    transaction: PublicTransaction,
    anchor: ReceiptAnchor
  ): NormalizedPublicTransaction {
    const txHash = normalizeHash(transaction.hash)
    const expectedHash = normalizeHash(hash)
    const from = normalizeAddress(transaction.from)
    const to = normalizeAddress(transaction.to)
    const input = normalizeHexData(transaction.input)
    const value = normalizeUint(transaction.value)
    const chainId = normalizeUint(transaction.chainId)
    const nonce = normalizeUint(transaction.nonce, MAX_WDK_NONCE)
    const gas = normalizeUint(transaction.gas)
    const maxFeePerGas = normalizeUint(transaction.maxFeePerGas)
    const blockHash = normalizeHash(transaction.blockHash)
    const blockNumber = normalizeBlockNumber(transaction.blockNumber)
    if (txHash === undefined || expectedHash === undefined || txHash !== expectedHash || from === undefined ||
        to === undefined || input === undefined || value === undefined || chainId === undefined || nonce === undefined ||
        gas === undefined || maxFeePerGas === undefined || blockHash === undefined || blockNumber === undefined ||
        from.toLowerCase() !== record.account.toLowerCase() || to.toLowerCase() !== record.destination.toLowerCase() ||
        keccak256(input).toLowerCase() !== record.encodedDataHash.toLowerCase() || value !== record.transactionValue ||
        chainId !== BigInt(record.chainId) || nonce !== record.preBroadcastPendingNonce || gas !== record.gasLimit ||
        maxFeePerGas !== record.maxFeePerGas || blockHash !== anchor.blockHash || blockNumber !== anchor.blockNumber) {
      throw walletError('RECEIPT_MISMATCH')
    }
    return { hash: txHash, from, to, input, value, chainId, nonce, gas, maxFeePerGas, blockHash, blockNumber }
  }

  async #assertActionAllowed(action: VaultAction): Promise<void> {
    try {
      const timestamp = await this.#reader.getLatestBlockTimestamp()
      const readVault = (functionName: string, args?: readonly unknown[]) => this.#reader.readContract({
        address: this.#config.vaultAddress,
        functionName,
        ...(args === undefined ? {} : { args })
      })
      if (action.kind === 'approveFunding' || action.kind === 'fund') {
        const [funded, settled, refunded, allowance] = await Promise.all([
          readVault('funded'),
          readVault('settled'),
          readVault('refunded'),
          action.kind === 'approveFunding'
            ? this.#reader.readContract({
              address: this.#config.assetAddress,
              functionName: 'allowance',
              args: [this.#address, this.#config.vaultAddress]
            })
            : Promise.resolve(undefined)
        ])
        const fundWindowOpen = timestamp < this.#config.disputeDeadline &&
          funded === false && settled === false && refunded === false
        if (action.kind === 'approveFunding') {
          if (typeof allowance !== 'bigint') throw walletError('RPC_FAILED')
          if (!fundWindowOpen || allowance === action.amount) throw walletError('ACTION_NOT_ALLOWED')
          return
        }
        if (!fundWindowOpen) throw walletError('ACTION_NOT_ALLOWED')
        return
      }
      const [funded, disputed, settled, refunded, proposed] = await Promise.all([
        readVault('funded'),
        readVault('disputed'),
        readVault('settled'),
        readVault('refunded'),
        readVault('proposedReportHash')
      ])
      const active = funded === true && settled === false && refunded === false
      const hasReport = typeof proposed === 'string' && !ZERO_HASH.test(proposed)
      let allowed = false
      switch (action.kind) {
        case 'proposeReport':
          allowed = timestamp < this.#config.disputeDeadline && active && !hasReport
          break
        case 'settle': {
          const [homeNonce, awayNonce] = await Promise.all([
            readVault('nonces', [this.#config.homeCaptain]),
            readVault('nonces', [this.#config.awayCaptain])
          ])
          allowed = timestamp < this.#config.disputeDeadline && active && disputed === false && hasReport &&
            proposed === action.homeApproval.reportHash && proposed === action.awayApproval.reportHash &&
            homeNonce === action.homeApproval.nonce && awayNonce === action.awayApproval.nonce &&
            timestamp <= action.homeApproval.deadline && timestamp <= action.awayApproval.deadline
          break
        }
        case 'openDispute':
          allowed = timestamp < this.#config.disputeDeadline && active && disputed === false && hasReport
          break
        case 'resolveDispute':
          allowed = timestamp >= this.#config.disputeDeadline && timestamp < this.#config.resolutionDeadline &&
            active && disputed === true
          break
        case 'refund':
          allowed = timestamp >= this.#config.disputeDeadline && active && disputed === false
          break
        case 'finalizeDisputeTimeout':
          allowed = timestamp >= this.#config.resolutionDeadline && active && disputed === true
          break
      }
      if (!allowed) throw walletError('ACTION_NOT_ALLOWED')
    } catch (error) {
      if (error instanceof WalletError) throw error
      throw walletError('RPC_FAILED')
    }
  }

  async #assertReceiptPostState(
    action: VaultAction,
    anchor: ReceiptAnchor,
    record: ActionJournalRecord
  ): Promise<void> {
    const readVault = (functionName: string, args?: readonly unknown[]) => this.#reader.readContract({
      address: this.#config.vaultAddress,
      functionName,
      blockHash: anchor.blockHash,
      requireCanonical: true,
      ...(args === undefined ? {} : { args })
    })
    const [contractFixtureId, fixtureConfigHash] = await Promise.all([
      readVault('fixtureId'),
      readVault('fixtureConfigHash')
    ])
    if (normalizeHash(contractFixtureId) !== record.contractFixtureId ||
        normalizeHash(fixtureConfigHash) !== record.fixtureConfigHash) {
      throw walletError('RECEIPT_MISMATCH')
    }
    switch (action.kind) {
      case 'approveFunding': {
        const allowance = await this.#reader.readContract({
          address: this.#config.assetAddress,
          functionName: 'allowance',
          args: [this.#address, this.#config.vaultAddress],
          blockHash: anchor.blockHash,
          requireCanonical: true
        })
        if (allowance !== action.amount) throw walletError('RECEIPT_MISMATCH')
        return
      }
      case 'fund':
        if (await readVault('funded') !== true) throw walletError('RECEIPT_MISMATCH')
        return
      case 'proposeReport': {
        if (normalizeHash(await readVault('proposedReportHash')) !== action.reportHash) {
          throw walletError('RECEIPT_MISMATCH')
        }
        return
      }
      case 'settle':
        if (await readVault('settled') !== true) throw walletError('RECEIPT_MISMATCH')
        return
      case 'openDispute':
        if (await readVault('disputed') !== true) throw walletError('RECEIPT_MISMATCH')
        return
      case 'resolveDispute': {
        const [settled, refunded] = await Promise.all([readVault('settled'), readVault('refunded')])
        if (action.outcome === 'PAY_REFEREE') {
          if (settled !== true || refunded !== false) throw walletError('RECEIPT_MISMATCH')
          return
        }
        if (refunded !== true || settled !== false) throw walletError('RECEIPT_MISMATCH')
        return
      }
      case 'refund':
      case 'finalizeDisputeTimeout':
        if (await readVault('refunded') !== true) throw walletError('RECEIPT_MISMATCH')
        return
    }
  }

  #assertActionRole(action: VaultAction): void {
    if (action.kind === 'approveFunding' || action.kind === 'fund' || action.kind === 'resolveDispute' ||
        action.kind === 'refund') {
      if (this.#address.toLowerCase() !== this.#config.organizer.toLowerCase()) throw walletError('CAPTAIN_MISMATCH')
      return
    }
    if (action.kind === 'proposeReport') {
      if (this.#address.toLowerCase() !== this.#config.referee.toLowerCase()) throw walletError('CAPTAIN_MISMATCH')
      return
    }
    if (action.kind === 'openDispute' &&
        ![this.#config.homeCaptain, this.#config.awayCaptain].some((captain) =>
          captain.toLowerCase() === this.#address.toLowerCase())) {
      throw walletError('CAPTAIN_MISMATCH')
    }
  }
}

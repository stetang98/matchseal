import { approvalDigest, approvalTypedData } from '@matchseal/domain'
import { encodeFunctionData, getAddress, keccak256, type Address, type Hex } from 'viem'

import { WalletError, walletError } from './errors.js'
import { assertVaultConfiguration, endpointHost, validateWalletConfig } from './network.js'
import { productionDependencies, isHexSignature } from './wdk.js'
import { actionId, encodeVaultAction, snapshotVaultAction, type EncodedVaultAction } from './vault.js'
import type {
  ActionJournal,
  ActionJournalRecord,
  ApprovalEvidence,
  ApprovalRequest,
  MatchSealWalletConfig,
  ReadClient,
  VaultAction,
  WalletDependencies,
  WdkAccount,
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

export interface ActionQuote {
  readonly actionId: Hex
  readonly fee: bigint
  readonly feeRate: bigint
}

export interface ActionState {
  readonly actionId: Hex
  readonly state: 'unknown' | 'submitted' | 'pending' | 'confirmed' | 'reverted'
  readonly hash?: Hex
}

const ERC20_APPROVE_ABI = [{
  type: 'function',
  name: 'approve',
  stateMutability: 'nonpayable',
  inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }],
  outputs: [{ name: '', type: 'bool' }]
}] as const

const ZERO_HASH = /^0x0{64}$/i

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

export class MatchSealWallet {
  readonly #config: MatchSealWalletConfig
  readonly #runtime: WdkRuntime
  readonly #account: WdkAccount
  readonly #reader: ReadClient
  readonly #dependencies: WalletDependencies
  readonly #address: Address
  readonly #inFlight = new Map<Hex, Promise<ActionState>>()
  #admissionsClosed = false
  #disposed = false
  #lastTransaction: WalletStatus['lastTransaction'] = null

  private constructor(
    config: MatchSealWalletConfig,
    runtime: WdkRuntime,
    account: WdkAccount,
    reader: ReadClient,
    dependencies: WalletDependencies,
    address: Address
  ) {
    this.#config = config
    this.#runtime = runtime
    this.#account = account
    this.#reader = reader
    this.#dependencies = dependencies
    this.#address = address
  }

  static async create(
    candidate: MatchSealWalletConfig,
    dependencies: WalletDependencies = productionDependencies
  ): Promise<MatchSealWallet> {
    const config = validateWalletConfig(candidate)
    let partial: WdkRuntime | undefined
    try {
      const created = await dependencies.createWdk(config)
      partial = created.runtime
      const address = getAddress(await created.account.getAddress())
      return new MatchSealWallet(config, created.runtime, created.account,
        dependencies.createReadClient(config), dependencies, address)
    } catch (error) {
      const attached = typeof error === 'object' && error !== null && 'partialRuntime' in error
        ? (error as { readonly partialRuntime?: WdkRuntime }).partialRuntime
        : undefined
      try {
        ;(partial ?? attached)?.dispose()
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

  async signApproval(input: ApprovalRequest): Promise<ApprovalEvidence> {
    this.#assertOpen()
    if (input.captain !== 'home' && input.captain !== 'away') throw walletError('INVALID_ACTION')
    const expectedCaptain = input.captain === 'home' ? this.#config.homeCaptain : this.#config.awayCaptain
    if (this.#address.toLowerCase() !== expectedCaptain.toLowerCase()) throw walletError('CAPTAIN_MISMATCH')
    await assertVaultConfiguration(this.#reader, this.#config)
    if (input.chainId !== BigInt(this.#config.chainId) ||
        input.verifyingContract.toLowerCase() !== this.#config.vaultAddress.toLowerCase() ||
        input.fixtureId.toLowerCase() !== this.#config.fixtureId.toLowerCase() || input.action !== 'ACCEPT_REPORT') {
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
    if (proposed !== input.reportHash || nonce !== input.nonce) throw walletError('APPROVAL_MISMATCH')
    if (input.deadline < blockTimestamp || input.deadline > this.#config.disputeDeadline) {
      throw walletError('APPROVAL_EXPIRED')
    }
    const typedData = approvalTypedData(input)
    let signature: Hex
    let wdkVerified: boolean
    let recovered: Address
    try {
      const rawSignature = await this.#account.signTypedData(typedData as unknown as Record<string, unknown>)
      if (!isHexSignature(rawSignature)) throw walletError('SIGNATURE_MISMATCH')
      signature = rawSignature
      wdkVerified = await this.#account.verifyTypedData(typedData as unknown as Record<string, unknown>, signature)
      recovered = await this.#dependencies.recoverTypedDataAddress({
        typedData: typedData as unknown as Record<string, unknown>, signature
      })
    } catch (error) {
      if (error instanceof WalletError) throw error
      throw walletError('SIGNING_FAILED')
    }
    if (!wdkVerified || recovered.toLowerCase() !== this.#address.toLowerCase() ||
        recovered.toLowerCase() !== expectedCaptain.toLowerCase()) throw walletError('SIGNATURE_MISMATCH')
    return {
      signer: this.#address,
      captain: input.captain,
      digest: approvalDigest(input),
      signature,
      typedData: typedData as unknown as Record<string, unknown>
    }
  }

  async estimateVaultAction(action: VaultAction): Promise<ActionQuote> {
    this.#assertOpen()
    const snapshot = snapshotVaultAction(action)
    const encoded = encodeVaultAction(snapshot, this.#config)
    await this.#assertActionReady(snapshot)
    return this.#quote(actionId(this.#address, this.#config, encoded), encoded)
  }

  async sendVaultAction(action: VaultAction): Promise<ActionState> {
    this.#assertOpen()
    const journal = this.#journal()
    const snapshot = snapshotVaultAction(action)
    const encoded = encodeVaultAction(snapshot, this.#config)
    const id = actionId(this.#address, this.#config, encoded)
    const active = this.#inFlight.get(id)
    if (active !== undefined) return active
    const operation = this.#sendOrReconcile(journal, id, snapshot, encoded)
      .finally(() => this.#inFlight.delete(id))
    this.#inFlight.set(id, operation)
    return operation
  }

  async waitForReceipt(hash: Hex): Promise<ActionState> {
    this.#assertOpen()
    if (!validTransactionHash(hash)) throw walletError('RECEIPT_MISMATCH')
    try {
      if (await this.#reader.getChainId() !== this.#config.chainId) throw walletError('NETWORK_MISMATCH')
    } catch (error) {
      if (error instanceof WalletError) throw error
      throw walletError('RECONCILIATION_REQUIRED')
    }
    let wdkReceipt
    let publicReceipt
    try {
      ;[wdkReceipt, publicReceipt] = await Promise.all([
        this.#account.getTransactionReceipt(hash),
        this.#reader.getTransactionReceipt({ hash })
      ])
    } catch {
      throw walletError('RECONCILIATION_REQUIRED')
    }
    if (wdkReceipt === null || publicReceipt === null) throw walletError('TRANSACTION_PENDING')
    if (!validTransactionHash(wdkReceipt.hash) ||
        !validTransactionHash(publicReceipt.transactionHash) ||
        wdkReceipt.hash.toLowerCase() !== hash.toLowerCase() ||
        publicReceipt.transactionHash.toLowerCase() !== hash.toLowerCase()) {
      throw walletError('RECEIPT_MISMATCH')
    }
    const wdkStatusValid = wdkReceipt.status === 1 || wdkReceipt.status === 1n ||
      wdkReceipt.status === 0 || wdkReceipt.status === 0n
    const publicStatusValid = publicReceipt.status === 'success' || publicReceipt.status === 'reverted'
    if (!wdkStatusValid || !publicStatusValid) throw walletError('RECEIPT_MISMATCH')
    if ((wdkReceipt.status !== 1 && wdkReceipt.status !== 1n) || publicReceipt.status !== 'success') {
      this.#lastTransaction = { hash, state: 'reverted' }
      throw walletError('TRANSACTION_REVERTED')
    }
    this.#lastTransaction = { hash, state: 'confirmed' }
    return { actionId: hash, hash, state: 'confirmed' }
  }

  async reconcileVaultAction(action: VaultAction): Promise<ActionState> {
    this.#assertOpen()
    const journal = this.#journal()
    const snapshot = snapshotVaultAction(action)
    const encoded = encodeVaultAction(snapshot, this.#config)
    const id = actionId(this.#address, this.#config, encoded)
    const record = await this.#loadJournal(journal, id, encoded)
    if (record === null) return { actionId: id, state: 'unknown' }
    if (record.state === 'intent' || record.state === 'unknown') return { actionId: id, state: 'unknown' }
    return this.#stateFromRecord(journal, record)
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

  async #sendOrReconcile(
    journal: ActionJournal,
    id: Hex,
    action: VaultAction,
    encoded: EncodedVaultAction
  ): Promise<ActionState> {
    const existing = await this.#loadJournal(journal, id, encoded)
    if (existing !== null) return this.#stateFromRecord(journal, existing)
    return this.#sendNew(journal, id, action, encoded)
  }

  async #quote(id: Hex, encoded: EncodedVaultAction): Promise<ActionQuote> {
    let feeRate: bigint
    let fee: bigint
    try {
      if (typeof this.#account.quoteSendTransaction !== 'function') throw walletError('QUOTE_FAILED')
      const rates = await this.#runtime.getFeeRates('sepolia')
      feeRate = rates.normal
      if (feeRate > this.#config.maxFeePerGas) throw walletError('FEE_CAP_EXCEEDED')
      ;({ fee } = await this.#account.quoteSendTransaction(this.#transaction(encoded, feeRate)))
    } catch (error) {
      if (error instanceof WalletError) throw error
      throw walletError('QUOTE_FAILED')
    }
    if (fee > this.#config.maxTotalFee) throw walletError('FEE_CAP_EXCEEDED')
    return { actionId: id, fee, feeRate }
  }

  #transaction(encoded: EncodedVaultAction, feeRate: bigint): WdkTransaction {
    if (encoded.mode === 'transaction') {
      const { mode: _mode, ...transaction } = encoded
      return { ...transaction, maxFeePerGas: feeRate }
    }
    return {
      to: this.#config.assetAddress,
      value: 0n,
      data: encodeFunctionData({
        abi: ERC20_APPROVE_ABI,
        functionName: 'approve',
        args: [this.#config.vaultAddress, encoded.amount]
      }),
      chainId: BigInt(this.#config.chainId),
      maxFeePerGas: feeRate
    }
  }

  async #sendNew(
    journal: ActionJournal,
    id: Hex,
    action: VaultAction,
    encoded: EncodedVaultAction
  ): Promise<ActionState> {
    await this.#assertActionReady(action)
    await this.#quote(id, encoded)

    let pendingNonce: bigint
    try {
      pendingNonce = await this.#reader.getPendingTransactionCount({ address: this.#address })
    } catch {
      throw walletError('RPC_FAILED')
    }

    const quote = await this.#quote(id, encoded)
    const transaction = this.#transaction(encoded, quote.feeRate)
    const timestamp = this.#dependencies.now()
    const intent: ActionJournalRecord = Object.freeze({
      actionId: id,
      account: this.#address,
      chainId: this.#config.chainId,
      vault: this.#config.vaultAddress,
      encodedDataHash: keccak256(transaction.data as Hex),
      state: 'intent',
      preBroadcastPendingNonce: pendingNonce,
      createdAt: timestamp,
      updatedAt: timestamp
    })
    let admission
    try {
      admission = await journal.admit(intent)
    } catch {
      throw walletError('JOURNAL_FAILED')
    }
    if (typeof admission !== 'object' || admission === null || typeof admission.inserted !== 'boolean') {
      throw walletError('JOURNAL_FAILED')
    }
    this.#validateJournalRecord(admission.record, id, encoded)
    if (!admission.inserted) return this.#stateFromRecord(journal, admission.record)

    try {
      await this.#assertActionReady(action)
      const result = await this.#account.sendTransaction(transaction)
      if (!validTransactionHash(result.hash)) throw new Error('INVALID_WDK_TRANSACTION_RESULT')
      await this.#updateJournal(journal, id, 'submitted', result.hash)
      this.#lastTransaction = { hash: result.hash, state: 'submitted' }
      return { actionId: id, hash: result.hash, state: 'submitted' }
    } catch (error) {
      if (error instanceof WalletError && error.code === 'JOURNAL_FAILED') throw error
      if (error instanceof WalletError && ['ACTION_NOT_ALLOWED', 'NETWORK_MISMATCH', 'VAULT_CODE_MISMATCH',
        'VAULT_CONFIG_MISMATCH', 'RPC_FAILED', 'CAPTAIN_MISMATCH'].includes(error.code)) {
        await this.#updateJournal(journal, id, 'unknown')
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
  }

  async #loadJournal(
    journal: ActionJournal,
    id: Hex,
    encoded: EncodedVaultAction
  ): Promise<ActionJournalRecord | null> {
    try {
      const record = await journal.get(id)
      if (record !== null) this.#validateJournalRecord(record, id, encoded)
      return record
    } catch (error) {
      if (error instanceof WalletError) throw error
      throw walletError('JOURNAL_FAILED')
    }
  }

  #validateJournalRecord(record: unknown, id: Hex, encoded: EncodedVaultAction): asserts record is ActionJournalRecord {
    const dataHash = keccak256(this.#transaction(encoded, 0n).data as Hex)
    if (typeof record !== 'object' || record === null) throw walletError('JOURNAL_FAILED')
    const candidate = record as Partial<ActionJournalRecord>
    if (candidate.actionId !== id || !exactAddress(candidate.account, this.#address) ||
        candidate.chainId !== this.#config.chainId || !exactAddress(candidate.vault, this.#config.vaultAddress) ||
        typeof candidate.encodedDataHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(candidate.encodedDataHash) ||
        candidate.encodedDataHash.toLowerCase() !== dataHash.toLowerCase() || typeof candidate.state !== 'string' ||
        !['intent', 'unknown', 'submitted', 'pending', 'confirmed', 'reverted'].includes(candidate.state) ||
        typeof candidate.preBroadcastPendingNonce !== 'bigint' || candidate.preBroadcastPendingNonce < 0n ||
        typeof candidate.createdAt !== 'bigint' || typeof candidate.updatedAt !== 'bigint' ||
        (candidate.knownHash !== undefined && !validTransactionHash(candidate.knownHash)) ||
        (['submitted', 'pending', 'confirmed', 'reverted'].includes(candidate.state) && candidate.knownHash === undefined)) {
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

  async #stateFromRecord(journal: ActionJournal, record: ActionJournalRecord): Promise<ActionState> {
    if (record.state === 'intent' || record.state === 'unknown') throw walletError('RECONCILIATION_REQUIRED')
    if (record.knownHash === undefined) throw walletError('JOURNAL_FAILED')
    if (record.state === 'confirmed') return { actionId: record.actionId, hash: record.knownHash, state: 'confirmed' }
    if (record.state === 'reverted') throw walletError('TRANSACTION_REVERTED')
    try {
      const reconciled = await this.waitForReceipt(record.knownHash)
      await this.#updateJournal(journal, record.actionId, reconciled.state, record.knownHash)
      return { ...reconciled, actionId: record.actionId }
    } catch (error) {
      if (error instanceof WalletError && error.code === 'TRANSACTION_PENDING') {
        await this.#updateJournal(journal, record.actionId, 'pending', record.knownHash)
        return { actionId: record.actionId, hash: record.knownHash, state: 'pending' }
      }
      if (error instanceof WalletError && error.code === 'TRANSACTION_REVERTED') {
        await this.#updateJournal(journal, record.actionId, 'reverted', record.knownHash)
      }
      throw error
    }
  }

  async #assertActionAllowed(action: VaultAction): Promise<void> {
    try {
      const timestamp = await this.#reader.getLatestBlockTimestamp()
      const read = (functionName: string, args?: readonly unknown[]) => this.#reader.readContract({
        address: this.#config.vaultAddress, functionName, ...(args === undefined ? {} : { args })
      })
      if (action.kind === 'approveFunding') return
      const [funded, disputed, settled, refunded, proposed] = await Promise.all([
        read('funded'), read('disputed'), read('settled'), read('refunded'), read('proposedReportHash')
      ])
      const active = funded === true && settled === false && refunded === false
      const hasReport = typeof proposed === 'string' && !ZERO_HASH.test(proposed)
      let allowed = false
      switch (action.kind) {
        case 'fund':
          allowed = timestamp < this.#config.disputeDeadline && funded === false && settled === false && refunded === false
          break
        case 'proposeReport':
          allowed = timestamp < this.#config.disputeDeadline && active && !hasReport
          break
        case 'settle': {
          const [homeNonce, awayNonce] = await Promise.all([
            read('nonces', [this.#config.homeCaptain]), read('nonces', [this.#config.awayCaptain])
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
          captain.toLowerCase() === this.#address.toLowerCase())) throw walletError('CAPTAIN_MISMATCH')
  }
}

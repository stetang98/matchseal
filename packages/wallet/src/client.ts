import { approvalDigest, approvalTypedData } from '@matchseal/domain'
import { encodeFunctionData, getAddress, type Address, type Hex } from 'viem'

import { WalletError, walletError } from './errors.js'
import { assertVaultConfiguration, endpointHost, validateWalletConfig } from './network.js'
import { productionDependencies, isHexSignature } from './wdk.js'
import { actionId, encodeVaultAction, type EncodedVaultAction } from './vault.js'
import type {
  ApprovalEvidence,
  ApprovalRequest,
  MatchSealWalletConfig,
  ReadClient,
  VaultAction,
  WalletDependencies,
  WdkAccount,
  WdkRuntime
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

interface ActionRecord {
  state: 'sending' | ActionState['state']
  hash?: Hex
  inFlight?: Promise<ActionState>
}

const ERC20_APPROVE_ABI = [{
  type: 'function',
  name: 'approve',
  stateMutability: 'nonpayable',
  inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }],
  outputs: [{ name: '', type: 'bool' }]
}] as const

function validTransactionHash(value: unknown): value is Hex {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value)
}

function extractedHash(error: unknown): Hex | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  for (const name of ['transactionHash', 'hash'] as const) {
    if (name in error && validTransactionHash((error as Record<string, unknown>)[name])) {
      return (error as Record<string, Hex>)[name]
    }
  }
  return undefined
}

export class MatchSealWallet {
  readonly #config: MatchSealWalletConfig
  readonly #runtime: WdkRuntime
  readonly #account: WdkAccount
  readonly #reader: ReadClient
  readonly #dependencies: WalletDependencies
  readonly #address: Address
  readonly #actions = new Map<Hex, ActionRecord>()
  #closed = false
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
      ;(partial ?? attached)?.dispose()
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
      readiness: this.#closed ? 'closed' : 'ready',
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
    await assertVaultConfiguration(this.#reader, this.#config)
    const expectedCaptain = input.captain === 'home' ? this.#config.homeCaptain : this.#config.awayCaptain
    if (this.#address.toLowerCase() !== expectedCaptain.toLowerCase()) throw walletError('CAPTAIN_MISMATCH')
    if (input.chainId !== BigInt(this.#config.chainId) ||
        input.verifyingContract.toLowerCase() !== this.#config.vaultAddress.toLowerCase() ||
        input.fixtureId.toLowerCase() !== this.#config.fixtureId.toLowerCase() || input.action !== 'ACCEPT_REPORT') {
      throw walletError('APPROVAL_MISMATCH')
    }
    let proposed: unknown
    let nonce: unknown
    try {
      proposed = await this.#reader.readContract({
        address: this.#config.vaultAddress,
        functionName: 'proposedReportHash'
      })
      nonce = await this.#reader.readContract({
        address: this.#config.vaultAddress,
        functionName: 'nonces',
        args: [this.#address]
      })
    } catch {
      throw walletError('RPC_FAILED')
    }
    if (proposed !== input.reportHash || nonce !== input.nonce) throw walletError('APPROVAL_MISMATCH')
    if (input.deadline <= this.#dependencies.now() || input.deadline > this.#config.disputeDeadline) {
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
        typedData: typedData as unknown as Record<string, unknown>,
        signature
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
    await assertVaultConfiguration(this.#reader, this.#config)
    this.#assertActionRole(action)
    const encoded = encodeVaultAction(action, this.#config)
    const id = actionId(this.#address, this.#config, encoded)
    return this.#quote(id, encoded)
  }

  async sendVaultAction(action: VaultAction): Promise<ActionState> {
    this.#assertOpen()
    const encoded = encodeVaultAction(action, this.#config)
    const id = actionId(this.#address, this.#config, encoded)
    const existing = this.#actions.get(id)
    if (existing?.inFlight !== undefined) return existing.inFlight
    if (existing?.state === 'unknown') throw walletError('RECONCILIATION_REQUIRED')
    if (existing?.hash !== undefined) return this.#reconcileKnown(id, existing)

    const record: ActionRecord = { state: 'sending' }
    const inFlight = this.#sendNew(id, action, encoded, record)
    record.inFlight = inFlight
    this.#actions.set(id, record)
    return inFlight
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
    const wdkHash = wdkReceipt.hash
    const publicHash = publicReceipt.transactionHash
    if ((wdkHash !== undefined && wdkHash.toLowerCase() !== hash.toLowerCase()) ||
        (publicHash !== undefined && publicHash.toLowerCase() !== hash.toLowerCase())) {
      throw walletError('RECEIPT_MISMATCH')
    }
    const wdkSuccess = [1, 1n, '1', 'success'].includes(wdkReceipt.status as never)
    const publicSuccess = [1, 1n, '1', 'success'].includes(publicReceipt.status as never)
    if (!wdkSuccess || !publicSuccess) {
      this.#updateByHash(hash, 'reverted')
      throw walletError('TRANSACTION_REVERTED')
    }
    this.#updateByHash(hash, 'confirmed')
    return { actionId: this.#findActionId(hash) ?? hash, hash, state: 'confirmed' }
  }

  async reconcileVaultAction(action: VaultAction): Promise<ActionState> {
    this.#assertOpen()
    const encoded = encodeVaultAction(action, this.#config)
    const id = actionId(this.#address, this.#config, encoded)
    const record = this.#actions.get(id)
    if (record === undefined) return { actionId: id, state: 'unknown' }
    if (record.state === 'unknown') return { actionId: id, state: 'unknown' }
    if (record.inFlight !== undefined) return record.inFlight
    if (record.hash !== undefined) {
      try {
        return await this.#reconcileKnown(id, record)
      } catch (error) {
        if (error instanceof WalletError && error.code === 'TRANSACTION_PENDING') {
          return { actionId: id, hash: record.hash, state: 'pending' }
        }
        throw error
      }
    }
    return { actionId: id, state: 'unknown' }
  }

  async resetUnknownAction(
    id: Hex,
    evidence: { readonly evidenceHash: Hex; readonly checkedAtBlock: bigint }
  ): Promise<void> {
    this.#assertOpen()
    const record = this.#actions.get(id)
    if (record?.state !== 'unknown' || !validTransactionHash(evidence.evidenceHash) ||
        typeof evidence.checkedAtBlock !== 'bigint' || evidence.checkedAtBlock < 0n) {
      throw walletError('RECONCILIATION_REQUIRED')
    }
    this.#actions.delete(id)
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    try {
      this.#runtime.dispose()
    } catch {
      throw walletError('DISPOSAL_FAILED')
    }
  }

  async dispose(): Promise<void> {
    await this.close()
  }

  #assertOpen(): void {
    if (this.#closed) throw walletError('WALLET_CLOSED')
  }

  async #quote(id: Hex, encoded: EncodedVaultAction): Promise<ActionQuote> {
    let feeRate: bigint
    let fee: bigint
    try {
      const rates = await this.#runtime.getFeeRates('sepolia')
      feeRate = rates.normal
      if (feeRate > this.#config.maxFeePerGas) throw walletError('FEE_CAP_EXCEEDED')
      const transaction = this.#quoteTransaction(encoded, feeRate)
      ;({ fee } = await this.#account.quoteSendTransaction(transaction))
    } catch (error) {
      if (error instanceof WalletError) throw error
      throw walletError('QUOTE_FAILED')
    }
    if (fee > this.#config.maxTotalFee) throw walletError('FEE_CAP_EXCEEDED')
    return { actionId: id, fee, feeRate }
  }

  #quoteTransaction(encoded: EncodedVaultAction, feeRate: bigint) {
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
    id: Hex,
    action: VaultAction,
    encoded: EncodedVaultAction,
    record: ActionRecord
  ): Promise<ActionState> {
    let quote: ActionQuote
    try {
      await assertVaultConfiguration(this.#reader, this.#config)
      this.#assertActionRole(action)
      quote = await this.#quote(id, encoded)
    } catch (error) {
      this.#actions.delete(id)
      throw error
    }
    try {
      const result = encoded.mode === 'approve'
        ? await this.#account.approve({
          token: this.#config.assetAddress,
          spender: this.#config.vaultAddress,
          amount: encoded.amount
        })
        : await this.#account.sendTransaction(this.#quoteTransaction(encoded, quote.feeRate))
      if (!validTransactionHash(result.hash)) throw new Error('INVALID_WDK_TRANSACTION_RESULT')
      record.state = 'submitted'
      record.hash = result.hash
      delete record.inFlight
      this.#lastTransaction = { hash: result.hash, state: 'submitted' }
      return { actionId: id, hash: result.hash, state: 'submitted' }
    } catch (error) {
      delete record.inFlight
      const knownHash = extractedHash(error)
      if (knownHash !== undefined) {
        record.state = 'submitted'
        record.hash = knownHash
        this.#lastTransaction = { hash: knownHash, state: 'submitted' }
        return { actionId: id, hash: knownHash, state: 'submitted' }
      }
      record.state = 'unknown'
      throw walletError('BROADCAST_UNKNOWN')
    }
  }

  async #reconcileKnown(id: Hex, record: ActionRecord): Promise<ActionState> {
    const knownHash = record.hash
    if (knownHash === undefined) throw walletError('RECONCILIATION_REQUIRED')
    const result = await this.waitForReceipt(knownHash)
    record.state = result.state
    return { ...result, actionId: id }
  }

  #findActionId(hash: Hex): Hex | undefined {
    for (const [id, record] of this.#actions) {
      if (record.hash?.toLowerCase() === hash.toLowerCase()) return id
    }
    return undefined
  }

  #updateByHash(hash: Hex, state: 'confirmed' | 'reverted'): void {
    for (const record of this.#actions.values()) {
      if (record.hash?.toLowerCase() === hash.toLowerCase()) record.state = state
    }
    this.#lastTransaction = { hash, state }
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

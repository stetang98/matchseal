import type { ApprovalDigestInput } from '@matchseal/domain'
import type { Address, Hex } from 'viem'

export const SEPOLIA_CHAIN_ID = 11_155_111 as const

export interface MatchSealWalletConfig {
  readonly chainId: number
  readonly rpcUrl: string
  readonly vaultAddress: Address
  readonly assetAddress: Address
  readonly expectedRuntimeHash: Hex
  readonly organizer: Address
  readonly referee: Address
  readonly homeCaptain: Address
  readonly awayCaptain: Address
  readonly fixtureId: Hex
  readonly fixtureConfigHash: Hex
  readonly fee: bigint
  readonly disputeDeadline: bigint
  readonly resolutionDeadline: bigint
  readonly maxFeePerGas: bigint
  readonly maxTotalFee: bigint
  readonly recoveryWords: string
}

export interface WdkTransaction {
  readonly to: string
  readonly value: bigint
  readonly data: string
  readonly chainId?: bigint
  readonly maxFeePerGas?: bigint
}

export interface WdkResult {
  readonly hash: string
  readonly fee: bigint
}

export interface WdkReceipt {
  readonly transactionHash?: string
  readonly status?: number | bigint | string | null
}

export interface WdkAccount {
  getAddress(): Promise<string>
  signTypedData(value: Record<string, unknown>): Promise<string>
  verifyTypedData(value: Record<string, unknown>, signature: string): Promise<boolean>
  getBalance(): Promise<bigint>
  getTokenBalance(assetAddress: string): Promise<bigint>
  quoteSendTransaction(transaction: WdkTransaction): Promise<{ readonly fee: bigint }>
  approve(value: { readonly token: string; readonly spender: string; readonly amount: bigint }): Promise<WdkResult>
  sendTransaction(transaction: WdkTransaction): Promise<WdkResult>
  getTransactionReceipt(hash: string): Promise<WdkReceipt | null>
}

export interface WdkRuntime {
  getFeeRates(blockchain: string): Promise<{ readonly normal: bigint; readonly fast: bigint }>
  dispose(): void
}

export interface ReadContractRequest {
  readonly address: Address
  readonly functionName: string
  readonly args?: readonly unknown[]
}

export interface PublicReceipt {
  readonly transactionHash?: Hex
  readonly status: 'success' | 'reverted' | number | bigint | string
}

export interface ReadClient {
  getChainId(): Promise<number>
  getCode(request: { readonly address: Address }): Promise<Hex | undefined>
  readContract(request: ReadContractRequest): Promise<unknown>
  getPendingTransactionCount(request: { readonly address: Address }): Promise<bigint>
  getLatestBlockTimestamp(): Promise<bigint>
  getTransactionReceipt(request: { readonly hash: Hex }): Promise<PublicReceipt | null>
}

export type ActionJournalState = 'intent' | 'unknown' | 'submitted' | 'pending' | 'confirmed' | 'reverted'

export interface ActionJournalRecord {
  readonly actionId: Hex
  readonly account: Address
  readonly chainId: number
  readonly vault: Address
  readonly encodedDataHash: Hex
  readonly state: ActionJournalState
  readonly knownHash?: Hex
  readonly preBroadcastPendingNonce: bigint
  readonly createdAt: bigint
  readonly updatedAt: bigint
}

export interface ActionJournal {
  /** The implementation must persist across process and wallet-instance lifetimes. */
  readonly durability: 'durable'
  get(actionId: Hex): Promise<ActionJournalRecord | null>
  /** Atomically inserts when absent and otherwise returns the existing record. */
  admit(record: ActionJournalRecord): Promise<{ readonly inserted: boolean; readonly record: ActionJournalRecord }>
  update(
    actionId: Hex,
    update: Pick<ActionJournalRecord, 'state' | 'knownHash' | 'updatedAt'>
  ): Promise<void>
}

export interface WdkFactoryResult {
  readonly runtime: WdkRuntime
  readonly account: WdkAccount
}

export interface WalletDependencies {
  readonly createWdk: (config: MatchSealWalletConfig) => Promise<WdkFactoryResult>
  readonly createReadClient: (config: MatchSealWalletConfig) => ReadClient
  readonly recoverTypedDataAddress: (request: {
    readonly typedData: Record<string, unknown>
    readonly signature: Hex
  }) => Promise<Address>
  readonly now: () => bigint
  readonly actionJournal?: ActionJournal
}

export interface VaultApproval {
  readonly reportHash: Hex
  readonly nonce: bigint
  readonly deadline: bigint
  readonly signature: Hex
}

export type VaultAction =
  | { readonly kind: 'approveFunding'; readonly amount: bigint }
  | { readonly kind: 'fund' }
  | { readonly kind: 'proposeReport'; readonly reportHash: Hex }
  | { readonly kind: 'settle'; readonly homeApproval: VaultApproval; readonly awayApproval: VaultApproval }
  | { readonly kind: 'openDispute'; readonly reasonHash: Hex }
  | { readonly kind: 'resolveDispute'; readonly outcome: 'PAY_REFEREE' | 'REFUND_ORGANIZER'; readonly reasonHash: Hex }
  | { readonly kind: 'refund' }
  | { readonly kind: 'finalizeDisputeTimeout' }

export type ApprovalRequest = ApprovalDigestInput & { readonly captain: 'home' | 'away' }

export interface ApprovalEvidence {
  readonly signer: Address
  readonly captain: 'home' | 'away'
  readonly digest: Hex
  readonly signature: Hex
  readonly typedData: Record<string, unknown>
}

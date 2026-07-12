import type { ApprovalDigestInput } from '@matchseal/domain'
import type { Address, Hex } from 'viem'

export const SEPOLIA_CHAIN_ID = 11_155_111 as const

export interface MatchSealWalletConfig {
  readonly chainId: number
  readonly rpcUrl: string
  readonly verificationRpcUrl: string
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
  readonly confirmationDepth?: number
  readonly recoveryWords: string
}

export type ValidatedMatchSealWalletConfig = Omit<MatchSealWalletConfig, 'confirmationDepth'> & {
  readonly confirmationDepth: number
}

export interface WdkTransaction {
  readonly to: string
  readonly value: bigint
  readonly data: string
  readonly chainId?: bigint
  readonly nonce?: number
  readonly gasLimit?: bigint
  readonly maxFeePerGas?: bigint
}

export interface WdkResult {
  readonly hash: string
  readonly fee: bigint
}

export interface ReceiptLog {
  readonly address?: string | null
  readonly data?: Hex | undefined
  readonly topics?: readonly Hex[] | undefined
}

export interface WdkReceipt {
  readonly hash?: Hex
  readonly status?: number | bigint | string | null
  readonly blockHash?: Hex | null
  readonly blockNumber?: number | bigint | string | null
  readonly logs?: readonly ReceiptLog[] | null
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
  readonly blockNumber?: bigint
  readonly blockHash?: Hex
  readonly requireCanonical?: boolean
}

export interface PublicReceipt {
  readonly transactionHash?: Hex
  readonly status: 'success' | 'reverted' | number | bigint | string
  readonly blockHash?: Hex | null
  readonly blockNumber?: number | bigint | string | null
  readonly logs?: readonly ReceiptLog[] | null
}

export interface PublicTransaction {
  readonly hash?: Hex | undefined
  readonly from?: string | undefined
  readonly to?: string | null | undefined
  readonly input?: Hex | undefined
  readonly value?: number | bigint | string | undefined
  readonly chainId?: number | bigint | string | undefined
  readonly nonce?: number | bigint | string | undefined
  readonly gas?: number | bigint | string | undefined
  readonly maxFeePerGas?: number | bigint | string | null | undefined
  readonly blockHash?: Hex | null | undefined
  readonly blockNumber?: number | bigint | string | null | undefined
}

export interface PublicBlock {
  readonly hash?: Hex | null | undefined
  readonly number?: number | bigint | string | null | undefined
}

export interface PublicBlockWithTransactions extends PublicBlock {
  readonly transactions: readonly PublicTransaction[]
}

export interface ReadClient {
  getChainId(): Promise<number>
  getCode(request: { readonly address: Address }): Promise<Hex | undefined>
  readContract(request: ReadContractRequest): Promise<unknown>
  estimateGas(request: {
    readonly account: Address
    readonly to: Address
    readonly data: Hex
    readonly value: bigint
    readonly chainId: bigint
    readonly maxFeePerGas: bigint
  }): Promise<bigint>
  getPendingTransactionCount(request: { readonly address: Address }): Promise<bigint>
  getLatestTransactionCount(request: { readonly address: Address }): Promise<bigint>
  getLatestBlockTimestamp(): Promise<bigint>
  getBlockNumber(): Promise<bigint>
  getBlock(request: { readonly blockNumber: bigint }): Promise<PublicBlock | null>
  getBlockTransactions(request: { readonly blockNumber: bigint }): Promise<PublicBlockWithTransactions | null>
  getTransactionReceipt(request: { readonly hash: Hex }): Promise<PublicReceipt | null>
  getTransaction(request: { readonly hash: Hex }): Promise<PublicTransaction | null>
}

export type ActionJournalState = 'intent' | 'cancelled' | 'unknown' | 'submitted' | 'pending' | 'confirmed' | 'reverted'

export interface ActionJournalRecord {
  readonly actionId: Hex
  readonly actionKind: VaultAction['kind']
  readonly account: Address
  readonly chainId: number
  readonly vault: Address
  readonly contractFixtureId: Hex
  readonly fixtureConfigHash: Hex
  readonly destination: Address
  readonly transactionValue: bigint
  readonly encodedDataHash: Hex
  readonly actionFingerprint: Hex
  readonly attemptGeneration: number
  readonly expectedReportHash?: Hex
  readonly state: ActionJournalState
  readonly revision: bigint
  readonly knownHash?: Hex
  readonly preBroadcastPendingNonce: bigint
  readonly preBroadcastBlockNumber: bigint
  readonly gasLimit: bigint
  readonly maxFeePerGas: bigint
  readonly createdAt: bigint
  readonly updatedAt: bigint
}

export interface ActionNonceReservation {
  readonly account: Address
  readonly chainId: number
  readonly vault: Address
  readonly nonce: bigint
  readonly actionId: Hex
  readonly actionFingerprint: Hex
  readonly createdAt: bigint
  readonly updatedAt: bigint
}

export interface ActionJournal {
  /** The implementation must persist across process and wallet-instance lifetimes. */
  readonly durability: 'durable'
  get(actionId: Hex): Promise<ActionJournalRecord | null>
  getReservation(request: {
    readonly account: Address
    readonly chainId: number
    readonly nonce: bigint
  }): Promise<ActionNonceReservation | null>
  /** Atomically inserts when absent and otherwise returns the existing record/reservation. */
  admit(
    record: ActionJournalRecord,
    reservation: ActionNonceReservation
  ): Promise<{ readonly inserted: boolean; readonly record: ActionJournalRecord }>
  update(
    actionId: Hex,
    update: Pick<ActionJournalRecord, 'state' | 'knownHash' | 'updatedAt'>
  ): Promise<void>
}

export interface WdkFactoryResult {
  readonly runtime: WdkRuntime
  readonly account: WdkAccount
}

export interface WalletAllocationLifecycle {
  readonly signal?: AbortSignal
  readonly onRuntimeAllocated?: (runtime: WdkRuntime) => void
}

export interface WalletDependencies {
  readonly createWdk: (
    config: MatchSealWalletConfig,
    lifecycle?: WalletAllocationLifecycle
  ) => Promise<WdkFactoryResult>
  readonly createReadClient: (config: MatchSealWalletConfig) => ReadClient
  readonly createPrimaryReadClient: (config: MatchSealWalletConfig) => ReadClient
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

export type VaultAction = ({ readonly attemptGeneration?: number } & (
  | { readonly kind: 'approveFunding'; readonly amount: bigint }
  | { readonly kind: 'fund' }
  | { readonly kind: 'proposeReport'; readonly reportHash: Hex; readonly expectedReportHash?: Hex }
  | {
      readonly kind: 'settle'
      readonly homeApproval: VaultApproval
      readonly awayApproval: VaultApproval
      readonly expectedReportHash?: Hex
    }
  | { readonly kind: 'openDispute'; readonly reasonHash: Hex; readonly expectedReportHash: Hex }
  | {
      readonly kind: 'resolveDispute'
      readonly outcome: 'PAY_REFEREE' | 'REFUND_ORGANIZER'
      readonly reasonHash: Hex
      readonly expectedReportHash: Hex
    }
  | { readonly kind: 'refund' }
  | { readonly kind: 'finalizeDisputeTimeout'; readonly expectedReportHash: Hex }
))

export type ApprovalRequest = ApprovalDigestInput & { readonly captain: 'home' | 'away' }

export interface ApprovalEvidence {
  readonly signer: Address
  readonly captain: 'home' | 'away'
  readonly digest: Hex
  readonly signature: Hex
  readonly typedData: Record<string, unknown>
}

export interface VerifiedActionEvidenceBase {
  readonly actionId: Hex
  readonly txHash: Hex
  readonly sender: Address
  readonly destination: Address
  readonly calldataHash: Hex
  readonly nonce: bigint
  readonly gasLimit: bigint
  readonly maxFeePerGas: bigint
  readonly contractFixtureId: Hex
  readonly fixtureConfigHash: Hex
  readonly blockHash: Hex
  readonly blockNumber: bigint
  readonly primaryRpcHost: string
  readonly verificationRpcHost: string
}

export type ReportBoundVaultActionKind =
  | 'proposeReport'
  | 'settle'
  | 'openDispute'
  | 'resolveDispute'
  | 'finalizeDisputeTimeout'

export type VerifiedActionEvidenceFor<Kind extends VaultAction['kind']> = VerifiedActionEvidenceBase &
  { readonly kind: Kind } &
  (Kind extends 'resolveDispute'
    ? {
        readonly reportHash: Hex
        readonly outcome: 'PAY_REFEREE' | 'REFUND_ORGANIZER'
        readonly reasonHash: Hex
      }
    : Kind extends ReportBoundVaultActionKind
    ? { readonly reportHash: Hex }
    : { readonly reportHash?: never })

export type VerifiedActionEvidence = {
  [Kind in VaultAction['kind']]: VerifiedActionEvidenceFor<Kind>
}[VaultAction['kind']]

export { WalletError, type WalletErrorCode } from './errors.js'
export { MAX_CONFIGURED_FEE, validateRpcUrl, validateWalletConfig } from './network.js'
export { createGuardedRpcBoundary, writeProofAfterGuard, type GuardedRpcBoundary } from './rpc-guard.js'
export { actionId, encodeVaultAction, snapshotVaultAction, type EncodedVaultAction } from './vault.js'
export { assertSanitizedSmokeEvidence, isRecognizedInsufficientFundsError, type SmokeEvidence } from './smoke.js'
export { MatchSealWallet, type ActionQuote, type ActionState, type WalletStatus } from './client.js'
export {
  SEPOLIA_CHAIN_ID,
  type ApprovalEvidence,
  type ApprovalRequest,
  type ActionJournal,
  type ActionJournalRecord,
  type ActionJournalState,
  type MatchSealWalletConfig,
  type PublicReceipt,
  type ReadClient,
  type VaultAction,
  type VaultApproval,
  type WalletDependencies,
  type WdkAccount,
  type WdkFactoryResult,
  type WdkReceipt,
  type WdkResult,
  type WdkRuntime,
  type WdkTransaction
} from './types.js'

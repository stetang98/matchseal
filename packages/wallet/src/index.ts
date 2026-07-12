export { WalletError, type WalletErrorCode } from './errors.js'
export { MAX_CONFIGURED_FEE, endpointHost, validateRpcUrl, validateWalletConfig, verificationEndpointHost } from './network.js'
export { createGuardedRpcBoundary, writeProofAfterGuard, type GuardedRpcBoundary } from './rpc-guard.js'
export { actionId, encodeVaultAction, snapshotVaultAction, type EncodedVaultAction } from './vault.js'
export { assertSanitizedSmokeEvidence, isRecognizedInsufficientFundsError, type SmokeEvidence } from './smoke.js'
export { MatchSealWallet, type ActionQuote, type ActionState, type WalletStatus, type WalletVerifiedReadiness } from './client.js'
export {
  SEPOLIA_CHAIN_ID,
  type ApprovalEvidence,
  type ApprovalRequest,
  type ActionJournal,
  type ActionNonceReservation,
  type ActionJournalRecord,
  type ActionJournalState,
  type MatchSealWalletConfig,
  type ValidatedMatchSealWalletConfig,
  type PublicBlock,
  type PublicReceipt,
  type PublicTransaction,
  type ReadClient,
  type VaultAction,
  type VaultApproval,
  type VerifiedActionEvidence,
  type VerifiedActionEvidenceBase,
  type VerifiedActionEvidenceFor,
  type ReportBoundVaultActionKind,
  type WalletDependencies,
  type WdkAccount,
  type WdkFactoryResult,
  type WdkReceipt,
  type WdkResult,
  type WdkRuntime,
  type WdkTransaction
} from './types.js'

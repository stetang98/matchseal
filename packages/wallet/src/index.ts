export { WalletError, type WalletErrorCode } from './errors.js'
export { validateRpcUrl, validateWalletConfig } from './network.js'
export { actionId, encodeVaultAction, type EncodedVaultAction } from './vault.js'
export { assertSanitizedSmokeEvidence, type SmokeEvidence } from './smoke.js'
export { MatchSealWallet, type ActionQuote, type ActionState, type WalletStatus } from './client.js'
export {
  SEPOLIA_CHAIN_ID,
  type ApprovalEvidence,
  type ApprovalRequest,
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

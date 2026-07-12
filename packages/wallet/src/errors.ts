export type WalletErrorCode =
  | 'UNSUPPORTED_NETWORK'
  | 'UNSAFE_RPC_URL'
  | 'INVALID_CONFIG'
  | 'INVALID_UNITS'
  | 'INITIALIZATION_FAILED'
  | 'RPC_FAILED'
  | 'SIGNING_FAILED'
  | 'DISPOSAL_FAILED'
  | 'WALLET_CLOSED'
  | 'NETWORK_MISMATCH'
  | 'VAULT_CODE_MISMATCH'
  | 'VAULT_CONFIG_MISMATCH'
  | 'APPROVAL_MISMATCH'
  | 'APPROVAL_EXPIRED'
  | 'CAPTAIN_MISMATCH'
  | 'SIGNATURE_MISMATCH'
  | 'INVALID_ACTION'
  | 'FUNDING_MISMATCH'
  | 'FEE_CAP_EXCEEDED'
  | 'QUOTE_FAILED'
  | 'BROADCAST_UNKNOWN'
  | 'TRANSACTION_PENDING'
  | 'TRANSACTION_REVERTED'
  | 'RECEIPT_MISMATCH'
  | 'RECONCILIATION_REQUIRED'
  | 'DURABLE_JOURNAL_REQUIRED'
  | 'JOURNAL_FAILED'
  | 'CONFLICTING_ACTION'
  | 'ACTION_NOT_ALLOWED'

export class WalletError extends Error {
  readonly code: WalletErrorCode

  constructor(code: WalletErrorCode) {
    super(code)
    this.name = 'WalletError'
    this.code = code
  }
}

export function walletError(code: WalletErrorCode): WalletError {
  return new WalletError(code)
}

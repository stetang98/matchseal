import {
  TransactionReceiptNotFoundError,
  isAddress,
  keccak256,
  type Address,
  type Hex
} from 'viem'
import { SEPOLIA_CHAIN_ID, type ReceiptEvidence } from './schema.js'

export interface ReceiptClientReceipt {
  readonly blockNumber: bigint | null
  readonly status: 'success' | 'reverted'
  readonly to: string | null
  readonly contractAddress: string | null
}

export interface ReceiptClient {
  getChainId(): Promise<number>
  getTransactionReceipt(input: { readonly hash: Hex }): Promise<ReceiptClientReceipt | null | undefined>
  getBytecode(input: { readonly address: Address }): Promise<Hex | undefined>
}

export type ReceiptFailureReason =
  | 'MALFORMED_TX_HASH'
  | 'WRONG_CHAIN'
  | 'CLIENT_CHAIN_MISMATCH'
  | 'INVALID_CONTRACT_ADDRESS'
  | 'PENDING_EVIDENCE'
  | 'UNAVAILABLE_EVIDENCE'
  | 'FAILED_EVIDENCE'
  | 'RECEIPT_NOT_FOUND'
  | 'PENDING_RECEIPT'
  | 'REVERTED_RECEIPT'
  | 'WRONG_CONTRACT'
  | 'MISSING_CODE'
  | 'CODE_HASH_MISMATCH'
  | 'CLIENT_ERROR'

export type ReceiptValidationResult =
  | { readonly verified: true; readonly reason: 'VERIFIED' }
  | { readonly verified: false; readonly reason: ReceiptFailureReason }

const TransactionHashPattern = /^0x[a-fA-F0-9]{64}$/
const RuntimeCodeHashPattern = /^0x[a-fA-F0-9]{64}$/
const ZeroAddressPattern = /^0x0{40}$/i

function failure(reason: ReceiptFailureReason): ReceiptValidationResult {
  return { verified: false, reason }
}

function addressesEqual(left: string | null, right: string): boolean {
  return left !== null && left.toLowerCase() === right.toLowerCase()
}

function isReceiptNotFoundError(error: unknown): boolean {
  const visited = new Set<unknown>()
  let current = error
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    if (current instanceof TransactionReceiptNotFoundError) return true
    visited.add(current)
    current = 'cause' in current ? current.cause : undefined
  }
  return false
}

export async function validateReceiptEvidence(
  client: ReceiptClient,
  evidence: ReceiptEvidence
): Promise<ReceiptValidationResult> {
  if (!TransactionHashPattern.test(evidence.txHash)) return failure('MALFORMED_TX_HASH')
  if (evidence.chainId !== SEPOLIA_CHAIN_ID) return failure('WRONG_CHAIN')
  if (!isAddress(evidence.expectedContractAddress) || ZeroAddressPattern.test(evidence.expectedContractAddress)) {
    return failure('INVALID_CONTRACT_ADDRESS')
  }
  const verificationStatus = evidence.verificationStatus as string
  if (verificationStatus === 'pending' || verificationStatus === 'submitted') {
    return failure('PENDING_EVIDENCE')
  }
  if (verificationStatus === 'unavailable') return failure('UNAVAILABLE_EVIDENCE')
  if (verificationStatus !== 'verified') return failure('FAILED_EVIDENCE')
  if (evidence.transactionStatus === 'pending') return failure('PENDING_EVIDENCE')
  if (evidence.transactionStatus !== 'success') return failure('FAILED_EVIDENCE')
  if (!RuntimeCodeHashPattern.test(evidence.runtimeCodeHash)) return failure('CODE_HASH_MISMATCH')

  try {
    if (await client.getChainId() !== SEPOLIA_CHAIN_ID) return failure('CLIENT_CHAIN_MISMATCH')

    const receipt = await client.getTransactionReceipt({ hash: evidence.txHash as Hex })
    if (receipt == null) return failure('RECEIPT_NOT_FOUND')
    if (receipt.blockNumber === null) return failure('PENDING_RECEIPT')
    if (receipt.status !== 'success') return failure('REVERTED_RECEIPT')

    if (evidence.kind === 'deployment' && receipt.to !== null) return failure('WRONG_CONTRACT')
    const receiptAddress = evidence.kind === 'deployment' ? receipt.contractAddress : receipt.to
    if (!addressesEqual(receiptAddress, evidence.expectedContractAddress)) return failure('WRONG_CONTRACT')

    const bytecode = await client.getBytecode({ address: evidence.expectedContractAddress as Address })
    if (bytecode === undefined || bytecode === '0x') return failure('MISSING_CODE')
    if (keccak256(bytecode).toLowerCase() !== evidence.runtimeCodeHash.toLowerCase()) {
      return failure('CODE_HASH_MISMATCH')
    }
    return { verified: true, reason: 'VERIFIED' }
  } catch (error) {
    return failure(isReceiptNotFoundError(error) ? 'RECEIPT_NOT_FOUND' : 'CLIENT_ERROR')
  }
}

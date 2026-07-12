import {
  TransactionReceiptNotFoundError,
  isAddress,
  keccak256,
  type Address,
  type Hex
} from 'viem'
import { SEPOLIA_CHAIN_ID, type ReceiptEvidence } from './schema.js'

export interface ReceiptClientReceipt {
  readonly transactionHash: string
  readonly blockHash: string | null
  readonly blockNumber: bigint | null
  readonly status: 'success' | 'reverted'
  readonly to: string | null
  readonly contractAddress: string | null
}

export interface ReceiptClientTransaction {
  readonly hash: string
  readonly from: string
  readonly to: string | null
  readonly input: Hex
  readonly blockHash: string | null
  readonly blockNumber: bigint | null
}

export type ReceiptClientBytecodeRequest = {
  readonly address: Address
} & (
  | {
      readonly blockNumber: bigint
      readonly blockHash?: never
      readonly requireCanonical?: never
    }
  | {
      readonly blockNumber?: never
      readonly blockHash: Hex
      readonly requireCanonical: true
    }
)

export interface ReceiptClient {
  getChainId(): Promise<number>
  getTransactionReceipt(input: { readonly hash: Hex }): Promise<ReceiptClientReceipt | null | undefined>
  getTransaction(input: { readonly hash: Hex }): Promise<ReceiptClientTransaction | null | undefined>
  getBytecode(input: ReceiptClientBytecodeRequest): Promise<Hex | undefined>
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
  | 'RECEIPT_TRANSACTION_HASH_MISMATCH'
  | 'RECEIPT_BLOCK_HASH_MISMATCH'
  | 'RECEIPT_BLOCK_NUMBER_MISMATCH'
  | 'INVALID_SENDER_BINDING'
  | 'INVALID_CALLDATA_BINDING'
  | 'INVALID_BLOCK_HASH_BINDING'
  | 'INVALID_BLOCK_NUMBER_BINDING'
  | 'TRANSACTION_NOT_FOUND'
  | 'TRANSACTION_HASH_MISMATCH'
  | 'TRANSACTION_CONTRACT_MISMATCH'
  | 'TRANSACTION_BLOCK_HASH_MISMATCH'
  | 'TRANSACTION_BLOCK_NUMBER_MISMATCH'
  | 'WRONG_SENDER'
  | 'CALLDATA_HASH_MISMATCH'
  | 'MISSING_CODE'
  | 'CODE_HASH_MISMATCH'
  | 'CLIENT_ERROR'

export type ReceiptValidationResult =
  | { readonly verified: true; readonly reason: 'VERIFIED' }
  | { readonly verified: false; readonly reason: ReceiptFailureReason }

const TransactionHashPattern = /^0x[a-fA-F0-9]{64}$/
const RuntimeCodeHashPattern = /^0x[a-fA-F0-9]{64}$/
const TransactionInputPattern = /^0x(?:[a-fA-F0-9]{2})*$/
const CanonicalBlockNumberPattern = /^(?:0|[1-9][0-9]{0,77})$/
const MaxUint256 = (1n << 256n) - 1n
const ZeroAddressPattern = /^0x0{40}$/i

function failure(reason: ReceiptFailureReason): ReceiptValidationResult {
  return { verified: false, reason }
}

function addressesEqual(left: string | null, right: string): boolean {
  return left !== null && left.toLowerCase() === right.toLowerCase()
}

function hashesEqual(left: string | null, right: string): boolean {
  return left !== null && TransactionHashPattern.test(left) && left.toLowerCase() === right.toLowerCase()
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

/** Validates one observation through the supplied client; RPC host labels are not additional observations. */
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
  const isBoundTransaction = evidence.kind === 'transaction' &&
    (evidence.purpose === 'settlement' || evidence.purpose === 'refund')
  let expectedBlockNumber: bigint
  if (typeof evidence.blockHash !== 'string' || !TransactionHashPattern.test(evidence.blockHash)) {
    return failure('INVALID_BLOCK_HASH_BINDING')
  }
  if (
    typeof evidence.blockNumber !== 'string' ||
    !CanonicalBlockNumberPattern.test(evidence.blockNumber)
  ) {
    return failure('INVALID_BLOCK_NUMBER_BINDING')
  }
  expectedBlockNumber = BigInt(evidence.blockNumber)
  if (expectedBlockNumber > MaxUint256) return failure('INVALID_BLOCK_NUMBER_BINDING')
  if (isBoundTransaction) {
    if (
      typeof evidence.expectedSender !== 'string' ||
      !isAddress(evidence.expectedSender) ||
      ZeroAddressPattern.test(evidence.expectedSender)
    ) {
      return failure('INVALID_SENDER_BINDING')
    }
    if (
      typeof evidence.expectedCalldataHash !== 'string' ||
      !RuntimeCodeHashPattern.test(evidence.expectedCalldataHash)
    ) {
      return failure('INVALID_CALLDATA_BINDING')
    }
  }

  try {
    if (await client.getChainId() !== SEPOLIA_CHAIN_ID) return failure('CLIENT_CHAIN_MISMATCH')

    const receipt = await client.getTransactionReceipt({ hash: evidence.txHash as Hex })
    if (receipt == null) return failure('RECEIPT_NOT_FOUND')
    if (!hashesEqual(receipt.transactionHash, evidence.txHash)) {
      return failure('RECEIPT_TRANSACTION_HASH_MISMATCH')
    }
    if (receipt.blockNumber === null) return failure('PENDING_RECEIPT')
    if (!hashesEqual(receipt.blockHash, evidence.blockHash)) {
      return failure('RECEIPT_BLOCK_HASH_MISMATCH')
    }
    if (receipt.blockNumber !== expectedBlockNumber) {
      return failure('RECEIPT_BLOCK_NUMBER_MISMATCH')
    }
    if (receipt.status !== 'success') return failure('REVERTED_RECEIPT')

    if (evidence.kind === 'deployment' && receipt.to !== null) return failure('WRONG_CONTRACT')
    const receiptAddress = evidence.kind === 'deployment' ? receipt.contractAddress : receipt.to
    if (!addressesEqual(receiptAddress, evidence.expectedContractAddress)) return failure('WRONG_CONTRACT')

    if (isBoundTransaction) {
      const transaction = await client.getTransaction({ hash: evidence.txHash as Hex })
      if (transaction == null) return failure('TRANSACTION_NOT_FOUND')
      if (!hashesEqual(transaction.hash, evidence.txHash)) {
        return failure('TRANSACTION_HASH_MISMATCH')
      }
      if (!addressesEqual(transaction.to, evidence.expectedContractAddress)) {
        return failure('TRANSACTION_CONTRACT_MISMATCH')
      }
      if (!hashesEqual(transaction.blockHash, evidence.blockHash)) {
        return failure('TRANSACTION_BLOCK_HASH_MISMATCH')
      }
      if (transaction.blockNumber !== expectedBlockNumber) {
        return failure('TRANSACTION_BLOCK_NUMBER_MISMATCH')
      }
      if (
        typeof transaction.from !== 'string' ||
        !addressesEqual(transaction.from, evidence.expectedSender as string)
      ) {
        return failure('WRONG_SENDER')
      }
      if (
        typeof transaction.input !== 'string' ||
        !TransactionInputPattern.test(transaction.input) ||
        keccak256(transaction.input as Hex).toLowerCase() !== evidence.expectedCalldataHash?.toLowerCase()
      ) {
        return failure('CALLDATA_HASH_MISMATCH')
      }
    }

    const bytecode = await client.getBytecode({
      address: evidence.expectedContractAddress as Address,
      blockHash: evidence.blockHash as Hex,
      requireCanonical: true
    })
    if (bytecode === undefined || bytecode === '0x') return failure('MISSING_CODE')
    if (keccak256(bytecode).toLowerCase() !== evidence.runtimeCodeHash.toLowerCase()) {
      return failure('CODE_HASH_MISMATCH')
    }
    return { verified: true, reason: 'VERIFIED' }
  } catch (error) {
    return failure(isReceiptNotFoundError(error) ? 'RECEIPT_NOT_FOUND' : 'CLIENT_ERROR')
  }
}

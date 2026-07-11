import { hashTypedData, keccak256, stringToHex, type Address, type Hex } from 'viem'

export type ApprovalAction = 'ACCEPT_REPORT'

export interface ApprovalDigestInput {
  readonly chainId: bigint
  readonly verifyingContract: Address
  readonly fixtureId: Hex
  readonly reportHash: Hex
  readonly action: ApprovalAction
  readonly nonce: bigint
  readonly deadline: bigint
}

const approvalTypes = {
  MatchApproval: [
    { name: 'fixtureId', type: 'bytes32' },
    { name: 'reportHash', type: 'bytes32' },
    { name: 'action', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' }
  ]
} as const

export const ACCEPT_REPORT_ACTION = keccak256(stringToHex('ACCEPT_REPORT'))

function assertApprovalInput(input: ApprovalDigestInput): void {
  if (input.action !== 'ACCEPT_REPORT') {
    throw new TypeError('UNSUPPORTED_APPROVAL_ACTION')
  }
  if (input.chainId < 0n || input.nonce < 0n || input.deadline < 0n) {
    throw new TypeError('APPROVAL_INTEGER_OUT_OF_RANGE')
  }
}

export function approvalTypedData(input: ApprovalDigestInput) {
  assertApprovalInput(input)
  return {
    domain: {
      name: 'MatchSeal MatchVault',
      version: '1',
      chainId: input.chainId,
      verifyingContract: input.verifyingContract
    },
    primaryType: 'MatchApproval' as const,
    types: approvalTypes,
    message: {
      fixtureId: input.fixtureId,
      reportHash: input.reportHash,
      action: ACCEPT_REPORT_ACTION,
      nonce: input.nonce,
      deadline: input.deadline
    }
  }
}

export function approvalDigest(input: ApprovalDigestInput): Hex {
  return hashTypedData(approvalTypedData(input))
}

import { describe, expect, it } from 'vitest'
import { hashTypedData, keccak256, stringToHex } from 'viem'
import { approvalDigest, approvalTypedData, type ApprovalDigestInput } from '../src/index.js'

const input: ApprovalDigestInput = {
  chainId: 11155111n,
  verifyingContract: '0x1111111111111111111111111111111111111111',
  fixtureId: `0x${'11'.repeat(32)}`,
  reportHash: `0x${'22'.repeat(32)}`,
  action: 'ACCEPT_REPORT',
  nonce: 7n,
  deadline: 1735689600n
}

describe('MatchVault report approvals', () => {
  it('builds the native WDK-compatible MatchApproval typed data', () => {
    expect(approvalTypedData(input)).toEqual({
      domain: {
        name: 'MatchSeal MatchVault',
        version: '1',
        chainId: 11155111n,
        verifyingContract: '0x1111111111111111111111111111111111111111'
      },
      primaryType: 'MatchApproval',
      types: {
        MatchApproval: [
          { name: 'fixtureId', type: 'bytes32' },
          { name: 'reportHash', type: 'bytes32' },
          { name: 'action', type: 'bytes32' },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint256' }
        ]
      },
      message: {
        fixtureId: input.fixtureId,
        reportHash: input.reportHash,
        action: keccak256(stringToHex('ACCEPT_REPORT')),
        nonce: 7n,
        deadline: 1735689600n
      }
    })
  })

  it('hashes the exact typed data and binds replay-sensitive domain fields', () => {
    const digest = approvalDigest(input)

    expect(digest).toBe(hashTypedData(approvalTypedData(input)))
    expect(approvalDigest({ ...input, chainId: 1n })).not.toBe(digest)
    expect(approvalDigest({ ...input, verifyingContract: '0x2222222222222222222222222222222222222222' })).not.toBe(digest)
    expect(approvalDigest({ ...input, fixtureId: `0x${'33'.repeat(32)}` })).not.toBe(digest)
    expect(approvalDigest({ ...input, reportHash: `0x${'44'.repeat(32)}` })).not.toBe(digest)
    expect(approvalDigest({ ...input, nonce: 8n })).not.toBe(digest)
    expect(approvalDigest({ ...input, deadline: 1735689601n })).not.toBe(digest)
  })
})

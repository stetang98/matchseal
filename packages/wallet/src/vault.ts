import { encodeFunctionData, keccak256, toHex, type Hex } from 'viem'

import vaultArtifact from './generated/MatchVault.json' with { type: 'json' }
import { walletError } from './errors.js'
import { requireHash } from './network.js'
import type { MatchSealWalletConfig, VaultAction, WdkTransaction } from './types.js'

const MAX_UINT256 = (2n ** 256n) - 1n

export type EncodedVaultAction =
  | { readonly mode: 'approve'; readonly amount: bigint }
  | ({ readonly mode: 'transaction' } & WdkTransaction)

function assertExactShape(action: VaultAction, names: readonly string[]): void {
  const actual = Object.keys(action).sort()
  const expected = ['kind', ...names].sort()
  if (actual.length !== expected.length || actual.some((name, index) => name !== expected[index])) {
    throw walletError('INVALID_ACTION')
  }
}

function approvalTuple(value: VaultAction extends never ? never : {
  readonly reportHash: Hex
  readonly nonce: bigint
  readonly deadline: bigint
  readonly signature: Hex
}): readonly [Hex, bigint, bigint, Hex] {
  requireHash(value.reportHash)
  if (typeof value.nonce !== 'bigint' || value.nonce < 0n || typeof value.deadline !== 'bigint' || value.deadline < 0n ||
      typeof value.signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(value.signature)) {
    throw walletError('INVALID_ACTION')
  }
  return [value.reportHash, value.nonce, value.deadline, value.signature]
}

export function encodeVaultAction(action: VaultAction, config: MatchSealWalletConfig): EncodedVaultAction {
  if (typeof action !== 'object' || action === null || typeof action.kind !== 'string') throw walletError('INVALID_ACTION')
  if (action.kind === 'approveFunding') {
    assertExactShape(action, ['amount'])
    if (typeof action.amount !== 'bigint') throw walletError('INVALID_UNITS')
    if (action.amount === MAX_UINT256) throw walletError('INVALID_ACTION')
    if (action.amount !== config.fee) throw walletError('FUNDING_MISMATCH')
    return { mode: 'approve', amount: action.amount }
  }

  let functionName: string
  let args: readonly unknown[] = []
  switch (action.kind) {
    case 'fund':
    case 'refund':
    case 'finalizeDisputeTimeout':
      assertExactShape(action, [])
      functionName = action.kind
      break
    case 'proposeReport':
      assertExactShape(action, ['reportHash'])
      requireHash(action.reportHash)
      functionName = action.kind
      args = [action.reportHash]
      break
    case 'settle':
      assertExactShape(action, ['homeApproval', 'awayApproval'])
      functionName = action.kind
      args = [approvalTuple(action.homeApproval), approvalTuple(action.awayApproval)]
      break
    case 'openDispute':
      assertExactShape(action, ['reasonHash'])
      requireHash(action.reasonHash)
      functionName = action.kind
      args = [action.reasonHash]
      break
    case 'resolveDispute':
      assertExactShape(action, ['outcome', 'reasonHash'])
      requireHash(action.reasonHash)
      if (!['PAY_REFEREE', 'REFUND_ORGANIZER'].includes(action.outcome)) throw walletError('INVALID_ACTION')
      functionName = action.kind
      args = [action.outcome === 'PAY_REFEREE', action.reasonHash]
      break
    default:
      throw walletError('INVALID_ACTION')
  }
  return {
    mode: 'transaction',
    to: config.vaultAddress,
    value: 0n,
    data: encodeFunctionData({ abi: vaultArtifact.abi, functionName, args } as never),
    chainId: BigInt(config.chainId)
  }
}

export function actionId(address: string, config: MatchSealWalletConfig, encoded: EncodedVaultAction): Hex {
  const material = encoded.mode === 'approve'
    ? `${config.chainId}:${address.toLowerCase()}:${config.assetAddress.toLowerCase()}:${config.vaultAddress.toLowerCase()}:approve:${encoded.amount}`
    : `${config.chainId}:${address.toLowerCase()}:${config.vaultAddress.toLowerCase()}:${encoded.data}`
  return keccak256(toHex(material))
}

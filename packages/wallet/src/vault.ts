import { encodeFunctionData, keccak256, toHex, type Hex } from 'viem'

import vaultArtifact from './generated/MatchVault.json' with { type: 'json' }
import { walletError } from './errors.js'
import { requireHash } from './network.js'
import type { MatchSealWalletConfig, VaultAction, VaultApproval, WdkTransaction } from './types.js'

const MAX_UINT256 = (2n ** 256n) - 1n

export type EncodedVaultAction =
  | { readonly mode: 'approve'; readonly amount: bigint }
  | ({ readonly mode: 'transaction' } & WdkTransaction)

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value
  for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  return Object.freeze(value)
}

function assertRecord(value: unknown): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw walletError('INVALID_ACTION')
}

function assertExactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  const actual = Object.keys(value).sort()
  const sortedExpected = [...expected].sort()
  if (actual.length !== sortedExpected.length || actual.some((name, index) => name !== sortedExpected[index])) {
    throw walletError('INVALID_ACTION')
  }
}

function assertExactShape(action: VaultAction, names: readonly string[]): void {
  assertExactKeys(action as unknown as Record<string, unknown>, ['kind', ...names])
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

function cloneApproval(value: unknown): VaultApproval {
  assertRecord(value)
  assertExactKeys(value, ['reportHash', 'nonce', 'deadline', 'signature'])
  const [reportHash, nonce, deadline, signature] = approvalTuple(value as unknown as VaultApproval)
  return deepFreeze({ reportHash, nonce, deadline, signature })
}

export function snapshotVaultAction(action: VaultAction): VaultAction {
  assertRecord(action)
  if (typeof action.kind !== 'string') throw walletError('INVALID_ACTION')
  switch (action.kind) {
    case 'approveFunding':
      assertExactShape(action, ['amount'])
      if (typeof action.amount !== 'bigint') throw walletError('INVALID_UNITS')
      return deepFreeze({ kind: action.kind, amount: action.amount })
    case 'fund':
    case 'refund':
    case 'finalizeDisputeTimeout':
      assertExactShape(action, [])
      return deepFreeze({ kind: action.kind })
    case 'proposeReport':
      assertExactShape(action, ['reportHash'])
      requireHash(action.reportHash)
      return deepFreeze({ kind: action.kind, reportHash: action.reportHash })
    case 'settle':
      assertExactShape(action, ['homeApproval', 'awayApproval'])
      return deepFreeze({
        kind: action.kind,
        homeApproval: cloneApproval(action.homeApproval),
        awayApproval: cloneApproval(action.awayApproval)
      })
    case 'openDispute':
      assertExactShape(action, ['reasonHash'])
      requireHash(action.reasonHash)
      return deepFreeze({ kind: action.kind, reasonHash: action.reasonHash })
    case 'resolveDispute':
      assertExactShape(action, ['outcome', 'reasonHash'])
      requireHash(action.reasonHash)
      if (!['PAY_REFEREE', 'REFUND_ORGANIZER'].includes(action.outcome)) throw walletError('INVALID_ACTION')
      return deepFreeze({ kind: action.kind, outcome: action.outcome, reasonHash: action.reasonHash })
    default:
      throw walletError('INVALID_ACTION')
  }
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
      args = [approvalTuple(cloneApproval(action.homeApproval)), approvalTuple(cloneApproval(action.awayApproval))]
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

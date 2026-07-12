import { decodeFunctionData, encodeFunctionData, getAddress, keccak256, toHex, type Hex } from 'viem'

import vaultArtifact from './generated/MatchVault.json' with { type: 'json' }
import { WalletError, walletError } from './errors.js'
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

function attemptGeneration(action: VaultAction): number {
  const value = action.attemptGeneration ?? 0
  if (!Number.isSafeInteger(value) || value < 0) throw walletError('INVALID_ACTION')
  return value
}

function assertExactShape(action: VaultAction, names: readonly string[]): void {
  const optional = action.attemptGeneration === undefined ? [] : ['attemptGeneration']
  assertExactKeys(action as unknown as Record<string, unknown>, ['kind', ...names, ...optional])
}

function canonicalHash(value: unknown): Hex {
  requireHash(value)
  return value.toLowerCase() as Hex
}

function requireUint256(value: unknown): bigint {
  if (typeof value !== 'bigint') throw walletError('INVALID_UNITS')
  if (value < 0n || value > MAX_UINT256) throw walletError('INVALID_ACTION')
  return value
}

function approvalTuple(value: VaultAction extends never ? never : {
  readonly reportHash: Hex
  readonly nonce: bigint
  readonly deadline: bigint
  readonly signature: Hex
}): readonly [Hex, bigint, bigint, Hex] {
  const reportHash = canonicalHash(value.reportHash)
  const nonce = requireUint256(value.nonce)
  const deadline = requireUint256(value.deadline)
  if (typeof value.signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(value.signature)) {
    throw walletError('INVALID_ACTION')
  }
  return [reportHash, nonce, deadline, value.signature]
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
      return deepFreeze({ kind: action.kind, amount: requireUint256(action.amount), attemptGeneration: attemptGeneration(action) })
    case 'fund':
    case 'refund':
      assertExactShape(action, [])
      return deepFreeze({ kind: action.kind, attemptGeneration: attemptGeneration(action) })
    case 'finalizeDisputeTimeout': {
      assertExactShape(action, ['expectedReportHash'])
      return deepFreeze({
        kind: action.kind,
        attemptGeneration: attemptGeneration(action),
        expectedReportHash: canonicalHash(action.expectedReportHash)
      })
    }
    case 'proposeReport':
      assertExactShape(action, action.expectedReportHash === undefined ? ['reportHash'] : ['reportHash', 'expectedReportHash'])
      return deepFreeze({
        kind: action.kind,
        reportHash: canonicalHash(action.reportHash),
        expectedReportHash: canonicalHash(action.expectedReportHash ?? action.reportHash),
        attemptGeneration: attemptGeneration(action)
      })
    case 'settle':
      assertExactShape(action, action.expectedReportHash === undefined
        ? ['homeApproval', 'awayApproval']
        : ['homeApproval', 'awayApproval', 'expectedReportHash'])
      const homeApproval = cloneApproval(action.homeApproval)
      const awayApproval = cloneApproval(action.awayApproval)
      const expectedReportHash = canonicalHash(action.expectedReportHash ?? homeApproval.reportHash)
      if (homeApproval.reportHash !== expectedReportHash || awayApproval.reportHash !== expectedReportHash) {
        throw walletError('INVALID_ACTION')
      }
      return deepFreeze({
        kind: action.kind,
        homeApproval,
        awayApproval,
        expectedReportHash,
        attemptGeneration: attemptGeneration(action)
      })
    case 'openDispute':
      assertExactShape(action, ['reasonHash', 'expectedReportHash'])
      return deepFreeze({
        kind: action.kind,
        reasonHash: canonicalHash(action.reasonHash),
        expectedReportHash: canonicalHash(action.expectedReportHash),
        attemptGeneration: attemptGeneration(action)
      })
    case 'resolveDispute':
      assertExactShape(action, ['outcome', 'reasonHash', 'expectedReportHash'])
      const reasonHash = canonicalHash(action.reasonHash)
      if (!['PAY_REFEREE', 'REFUND_ORGANIZER'].includes(action.outcome)) throw walletError('INVALID_ACTION')
      return deepFreeze({
        kind: action.kind,
        outcome: action.outcome,
        reasonHash,
        expectedReportHash: canonicalHash(action.expectedReportHash),
        attemptGeneration: attemptGeneration(action)
      })
    default:
      throw walletError('INVALID_ACTION')
  }
}

export function encodeVaultAction(action: VaultAction, config: MatchSealWalletConfig): EncodedVaultAction {
  const snapshot = snapshotVaultAction(action)
  try {
    const vaultAddress = getAddress(config.vaultAddress)
    if (snapshot.kind === 'approveFunding') {
      if (snapshot.amount === MAX_UINT256) throw walletError('INVALID_ACTION')
      if (snapshot.amount !== config.fee) throw walletError('FUNDING_MISMATCH')
      return { mode: 'approve', amount: snapshot.amount }
    }

    let functionName: string
    let args: readonly unknown[] = []
    switch (snapshot.kind) {
      case 'fund':
      case 'refund':
      case 'finalizeDisputeTimeout':
        functionName = snapshot.kind
        break
      case 'proposeReport':
        functionName = snapshot.kind
        args = [snapshot.reportHash]
        break
      case 'settle':
        functionName = snapshot.kind
        args = [approvalTuple(snapshot.homeApproval), approvalTuple(snapshot.awayApproval)]
        break
      case 'openDispute':
        functionName = snapshot.kind
        args = [snapshot.reasonHash]
        break
      case 'resolveDispute':
        functionName = snapshot.kind
        args = [snapshot.outcome === 'PAY_REFEREE', snapshot.reasonHash]
        break
    }
    return {
      mode: 'transaction',
      to: vaultAddress,
      value: 0n,
      data: encodeFunctionData({ abi: vaultArtifact.abi, functionName, args } as never),
      chainId: BigInt(config.chainId)
    }
  } catch (error) {
    if (error instanceof WalletError) throw error
    throw walletError('INVALID_ACTION')
  }
}

export function actionId(
  address: string,
  config: MatchSealWalletConfig,
  encoded: EncodedVaultAction,
  action?: VaultAction
): Hex {
  try {
    const actionKey = encoded.mode === 'approve'
      ? 'approveFunding'
      : decodeFunctionData({ abi: vaultArtifact.abi, data: encoded.data as Hex }).functionName
    const generation = action?.attemptGeneration ?? 0
    if (!Number.isSafeInteger(generation) || generation < 0) throw walletError('INVALID_ACTION')
    const material = `${config.chainId}:${address.toLowerCase()}:${config.vaultAddress.toLowerCase()}:${actionKey}:${generation}`
    return keccak256(toHex(material))
  } catch (error) {
    if (error instanceof WalletError) throw error
    throw walletError('INVALID_ACTION')
  }
}

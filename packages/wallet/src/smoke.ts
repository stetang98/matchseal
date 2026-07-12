import { walletError } from './errors.js'
import { SEPOLIA_CHAIN_ID } from './types.js'

export interface SmokeEvidence {
  readonly version: 1
  readonly verifiedAt: string
  readonly packages: {
    readonly wdk: '1.0.0-beta.14'
    readonly evm: '1.0.0-beta.15'
    readonly viem: '2.55.0'
  }
  readonly chain: { readonly name: 'sepolia'; readonly id: typeof SEPOLIA_CHAIN_ID }
  readonly endpointHost: string
  readonly addressHash: string
  readonly shortAddress: string
  readonly balanceRead: true
  readonly quoteStatus: 'quoted' | 'faucet-warning'
  readonly typedDataVerified: true
  readonly broadcast: false
  readonly disposed: true
}

export function isRecognizedInsufficientFundsError(error: unknown): boolean {
  let current: unknown = error
  const visited = new Set<unknown>()
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null && !visited.has(current); depth += 1) {
    visited.add(current)
    const candidate = current as { readonly code?: unknown; readonly cause?: unknown }
    if (candidate.code === 'INSUFFICIENT_FUNDS') return true
    current = candidate.cause
  }
  return false
}

function exactKeys(value: object, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort()
  const sorted = [...expected].sort()
  return actual.length === sorted.length && actual.every((key, index) => key === sorted[index])
}

export function assertSanitizedSmokeEvidence(value: unknown): SmokeEvidence {
  if (typeof value !== 'object' || value === null || !exactKeys(value, [
    'version', 'verifiedAt', 'packages', 'chain', 'endpointHost', 'addressHash', 'shortAddress',
    'balanceRead', 'quoteStatus', 'typedDataVerified', 'broadcast', 'disposed'
  ])) throw walletError('INVALID_CONFIG')
  const candidate = value as Partial<SmokeEvidence>
  if (candidate.version !== 1 || typeof candidate.verifiedAt !== 'string' ||
      Number.isNaN(Date.parse(candidate.verifiedAt)) || typeof candidate.packages !== 'object' ||
      candidate.packages === null || !exactKeys(candidate.packages, ['wdk', 'evm', 'viem']) ||
      candidate.packages.wdk !== '1.0.0-beta.14' || candidate.packages.evm !== '1.0.0-beta.15' ||
      candidate.packages.viem !== '2.55.0' || typeof candidate.chain !== 'object' || candidate.chain === null ||
      !exactKeys(candidate.chain, ['name', 'id']) || candidate.chain.name !== 'sepolia' ||
      candidate.chain.id !== SEPOLIA_CHAIN_ID || typeof candidate.endpointHost !== 'string' ||
      !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(candidate.endpointHost) ||
      typeof candidate.addressHash !== 'string' || !/^[0-9a-f]{64}$/.test(candidate.addressHash) ||
      typeof candidate.shortAddress !== 'string' || !/^0x[0-9a-fA-F]{4}\.\.\.[0-9a-fA-F]{4}$/.test(candidate.shortAddress) ||
      candidate.balanceRead !== true || !['quoted', 'faucet-warning'].includes(candidate.quoteStatus ?? '') ||
      candidate.typedDataVerified !== true || candidate.broadcast !== false || candidate.disposed !== true) {
    throw walletError('INVALID_CONFIG')
  }
  return candidate as SmokeEvidence
}

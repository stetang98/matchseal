import { createPublicClient, getAddress, http, isAddress, keccak256, webSocket, type Address, type Hex } from 'viem'
import { sepolia } from 'viem/chains'

import vaultArtifact from './generated/MatchVault.json' with { type: 'json' }
import { WalletError, walletError } from './errors.js'
import {
  SEPOLIA_CHAIN_ID,
  type MatchSealWalletConfig,
  type ReadClient,
  type ValidatedMatchSealWalletConfig
} from './types.js'

const ZERO_ADDRESS = `0x${'00'.repeat(20)}`
const HEX_32 = /^0x[0-9a-fA-F]{64}$/
const ZERO_HASH = /^0x0{64}$/i
const SECRET_QUERY_NAME = /(?:key|secret|token|credential|password|auth|signature)/i
const MAX_UINT256 = (2n ** 256n) - 1n
const DEFAULT_CONFIRMATION_DEPTH = 12
const MAX_CONFIRMATION_DEPTH = 64
const ERC20_READ_ABI = [{
  type: 'function',
  name: 'allowance',
  stateMutability: 'view',
  inputs: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }],
  outputs: [{ name: '', type: 'uint256' }]
}] as const

// Base units only. This limits a configured fixture fee to one trillion token base units.
export const MAX_CONFIGURED_FEE = 1_000_000_000_000n

function requireBigInt(value: unknown, positive = false): asserts value is bigint {
  if (typeof value !== 'bigint' || (positive ? value <= 0n : value < 0n)) {
    throw walletError('INVALID_UNITS')
  }
  if (value > MAX_UINT256) throw walletError('INVALID_CONFIG')
}

function requireAddress(value: unknown): asserts value is Address {
  if (typeof value !== 'string' || !isAddress(value) || value.toLowerCase() === ZERO_ADDRESS) {
    throw walletError('INVALID_CONFIG')
  }
}

function canonicalEndpointHost(value: string): string {
  return validateRpcUrl(value).hostname.replace(/\.+$/u, '').toLowerCase()
}

export function validateRpcUrl(value: string): URL {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw walletError('UNSAFE_RPC_URL')
  }
  if (!['https:', 'wss:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
    throw walletError('UNSAFE_RPC_URL')
  }
  for (const name of parsed.searchParams.keys()) {
    if (SECRET_QUERY_NAME.test(name)) throw walletError('UNSAFE_RPC_URL')
  }
  return parsed
}

export function validateWalletConfig(config: MatchSealWalletConfig): ValidatedMatchSealWalletConfig {
  if (config.chainId !== SEPOLIA_CHAIN_ID) throw walletError('UNSUPPORTED_NETWORK')
  validateRpcUrl(config.rpcUrl)
  validateRpcUrl(config.verificationRpcUrl)
  if (canonicalEndpointHost(config.rpcUrl) === canonicalEndpointHost(config.verificationRpcUrl)) {
    throw walletError('INVALID_CONFIG')
  }
  for (const address of [config.vaultAddress, config.assetAddress, config.organizer, config.referee,
    config.homeCaptain, config.awayCaptain]) requireAddress(address)
  const participants = new Set([config.organizer, config.referee, config.homeCaptain, config.awayCaptain]
    .map((address) => address.toLowerCase()))
  if (participants.size !== 4 || !HEX_32.test(config.expectedRuntimeHash) || ZERO_HASH.test(config.expectedRuntimeHash) ||
      !HEX_32.test(config.fixtureId) || ZERO_HASH.test(config.fixtureId) ||
      !HEX_32.test(config.fixtureConfigHash) || ZERO_HASH.test(config.fixtureConfigHash)) {
    throw walletError('INVALID_CONFIG')
  }
  requireBigInt(config.fee, true)
  requireBigInt(config.disputeDeadline, true)
  requireBigInt(config.resolutionDeadline, true)
  requireBigInt(config.maxFeePerGas, true)
  requireBigInt(config.maxTotalFee, true)
  const confirmationDepth = config.confirmationDepth ?? DEFAULT_CONFIRMATION_DEPTH
  if (!Number.isSafeInteger(confirmationDepth) || confirmationDepth < 1 || confirmationDepth > MAX_CONFIRMATION_DEPTH) {
    throw walletError('INVALID_CONFIG')
  }
  if (config.fee === MAX_UINT256 || config.fee > MAX_CONFIGURED_FEE ||
      config.resolutionDeadline <= config.disputeDeadline || typeof config.recoveryWords !== 'string' ||
      config.recoveryWords.trim().length === 0) throw walletError('INVALID_CONFIG')
  const snapshot: ValidatedMatchSealWalletConfig = {
    chainId: config.chainId,
    rpcUrl: validateRpcUrl(config.rpcUrl).toString(),
    verificationRpcUrl: validateRpcUrl(config.verificationRpcUrl).toString(),
    vaultAddress: getAddress(config.vaultAddress),
    assetAddress: getAddress(config.assetAddress),
    expectedRuntimeHash: config.expectedRuntimeHash.toLowerCase() as Hex,
    organizer: getAddress(config.organizer),
    referee: getAddress(config.referee),
    homeCaptain: getAddress(config.homeCaptain),
    awayCaptain: getAddress(config.awayCaptain),
    fixtureId: config.fixtureId.toLowerCase() as Hex,
    fixtureConfigHash: config.fixtureConfigHash.toLowerCase() as Hex,
    fee: config.fee,
    disputeDeadline: config.disputeDeadline,
    resolutionDeadline: config.resolutionDeadline,
    maxFeePerGas: config.maxFeePerGas,
    maxTotalFee: config.maxTotalFee,
    confirmationDepth,
    recoveryWords: config.recoveryWords.trim().replace(/\s+/g, ' ')
  }
  return deepFreeze(snapshot)
}

function deepFreeze<T extends object>(value: T): T {
  for (const nested of Object.values(value)) {
    if (typeof nested === 'object' && nested !== null && !Object.isFrozen(nested)) deepFreeze(nested)
  }
  return Object.freeze(value)
}

export function endpointHost(config: MatchSealWalletConfig): string {
  return canonicalEndpointHost(config.rpcUrl)
}

export function verificationEndpointHost(config: MatchSealWalletConfig): string {
  return canonicalEndpointHost(config.verificationRpcUrl)
}

function createReadClient(rpcUrl: string): ReadClient {
  const parsed = validateRpcUrl(rpcUrl)
  const transport = parsed.protocol === 'wss:' ? webSocket(rpcUrl) : http(rpcUrl)
  const client = createPublicClient({ chain: sepolia, transport })
  return {
    getChainId: () => client.getChainId(),
    getCode: ({ address }) => client.getCode({ address }),
    readContract: ({ address, functionName, args, blockNumber, blockHash, requireCanonical }) => client.readContract({
      address,
      abi: functionName === 'allowance' ? ERC20_READ_ABI : vaultArtifact.abi,
      functionName,
      ...(args === undefined ? {} : { args }),
      ...(blockNumber === undefined ? {} : { blockNumber }),
      ...(blockHash === undefined ? {} : { blockHash }),
      ...(requireCanonical === undefined ? {} : { requireCanonical })
    } as never),
    estimateGas: ({ account, to, data, value, chainId, maxFeePerGas }) => client.estimateGas({
      account,
      to,
      data,
      value,
      chain: sepolia,
      chainId: Number(chainId),
      maxFeePerGas
    } as never),
    getPendingTransactionCount: async ({ address }) => BigInt(
      await client.getTransactionCount({ address, blockTag: 'pending' })
    ),
    getLatestTransactionCount: async ({ address }) => BigInt(
      await client.getTransactionCount({ address, blockTag: 'latest' })
    ),
    getLatestBlockTimestamp: async () => (await client.getBlock({ blockTag: 'latest' })).timestamp,
    getBlockNumber: () => client.getBlockNumber({ cacheTime: 0 }),
    getBlock: async ({ blockNumber }) => {
      try {
        const block = await client.getBlock({ blockNumber })
        return { hash: block.hash, number: block.number }
      } catch (error) {
        if (error instanceof Error && /not found|could not be found/i.test(error.message)) return null
        throw error
      }
    },
    getBlockTransactions: async ({ blockNumber }) => {
      try {
        const block = await client.getBlock({ blockNumber, includeTransactions: true })
        return {
          hash: block.hash,
          number: block.number,
          transactions: block.transactions as unknown as import('./types.js').PublicTransaction[]
        }
      } catch (error) {
        if (error instanceof Error && /not found|could not be found/i.test(error.message)) return null
        throw error
      }
    },
    getTransactionReceipt: async ({ hash }) => {
      try {
        return await client.getTransactionReceipt({ hash })
      } catch (error) {
        if (error instanceof Error && /not found|could not be found/i.test(error.message)) return null
        throw error
      }
    },
    getTransaction: async ({ hash }) => {
      try {
        return await client.getTransaction({ hash })
      } catch (error) {
        if (error instanceof Error && /not found|could not be found/i.test(error.message)) return null
        throw error
      }
    }
  }
}

export function createProductionReadClient(config: MatchSealWalletConfig): ReadClient {
  return createReadClient(config.verificationRpcUrl)
}

export function createPrimaryReadClient(config: MatchSealWalletConfig): ReadClient {
  return createReadClient(config.rpcUrl)
}

function sameAddress(actual: unknown, expected: Address): boolean {
  return typeof actual === 'string' && actual.toLowerCase() === expected.toLowerCase()
}

export async function assertVaultConfiguration(reader: ReadClient, config: MatchSealWalletConfig): Promise<void> {
  try {
    if (await reader.getChainId() !== SEPOLIA_CHAIN_ID) throw walletError('NETWORK_MISMATCH')
    const code = await reader.getCode({ address: config.vaultAddress })
    if (code === undefined || code === '0x' || keccak256(code).toLowerCase() !== config.expectedRuntimeHash.toLowerCase()) {
      throw walletError('VAULT_CODE_MISMATCH')
    }
    const checks: ReadonlyArray<readonly [string, unknown, (value: unknown, expected: never) => boolean]> = [
      ['token', config.assetAddress, sameAddress as never],
      ['organizer', config.organizer, sameAddress as never],
      ['referee', config.referee, sameAddress as never],
      ['homeCaptain', config.homeCaptain, sameAddress as never],
      ['awayCaptain', config.awayCaptain, sameAddress as never],
      ['fixtureId', config.fixtureId, (actual, expected) => actual === expected],
      ['fixtureConfigHash', config.fixtureConfigHash, (actual, expected) => actual === expected],
      ['fee', config.fee, (actual, expected) => actual === expected],
      ['disputeDeadline', config.disputeDeadline, (actual, expected) => actual === expected],
      ['resolutionDeadline', config.resolutionDeadline, (actual, expected) => actual === expected]
    ]
    for (const [functionName, expected, compare] of checks) {
      const actual = await reader.readContract({ address: config.vaultAddress, functionName })
      if (!compare(actual, expected as never)) throw walletError('VAULT_CONFIG_MISMATCH')
    }
  } catch (error) {
    if (error instanceof WalletError) throw error
    throw walletError('RPC_FAILED')
  }
}

export function requireHash(value: unknown, allowZero = false): asserts value is Hex {
  if (typeof value !== 'string' || !HEX_32.test(value) || (!allowZero && /^0x0{64}$/i.test(value))) {
    throw walletError('INVALID_ACTION')
  }
}

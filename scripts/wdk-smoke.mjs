import { createHash, randomBytes } from 'node:crypto'
import { rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import WDK from '@tetherto/wdk'
import wdkPackage from '@tetherto/wdk/package' with { type: 'json' }
import WalletManagerEvm from '@tetherto/wdk-wallet-evm'
import evmPackage from '@tetherto/wdk-wallet-evm/package' with { type: 'json' }
import { createPublicClient, http, recoverTypedDataAddress } from 'viem'
import viemPackage from 'viem/package.json' with { type: 'json' }
import { sepolia } from 'viem/chains'
import { tsImport } from 'tsx/esm/api'

const { approvalTypedData } = await tsImport('../packages/domain/src/index.ts', import.meta.url)
const {
  assertSanitizedSmokeEvidence,
  createGuardedRpcBoundary,
  isRecognizedInsufficientFundsError,
  validateRpcUrl,
  writeProofAfterGuard
} = await tsImport('../packages/wallet/src/index.ts', import.meta.url)

const fallbacks = [
  'https://ethereum-sepolia-rpc.publicnode.com',
  'https://rpc.sepolia.org'
]
const requestedEndpoint = process.env.MATCHSEAL_SEPOLIA_RPC
const candidates = requestedEndpoint === undefined ? fallbacks : [requestedEndpoint]
const PUBLIC_ERROR_CODES = new Set([
  'NO_VALID_SEPOLIA_RPC',
  'TYPED_DATA_VERIFICATION_FAILED',
  'WDK_BROADCAST_ATTEMPTED',
  'WDK_QUOTE_UNAVAILABLE',
  'WDK_SMOKE_INCOMPLETE'
])

function asHex(bytes) {
  return `0x${bytes.toString('hex')}`
}

async function selectEndpoint() {
  for (const candidate of candidates) {
    try {
      const parsed = validateRpcUrl(candidate)
      if (parsed.protocol !== 'https:') continue
      const reader = createPublicClient({ chain: sepolia, transport: http(candidate) })
      if (await reader.getChainId() === 11_155_111) return { url: candidate, host: parsed.hostname }
    } catch {
      // Try the next public endpoint without exposing the failed URL.
    }
  }
  throw new Error('NO_VALID_SEPOLIA_RPC')
}

async function writeProof(evidence) {
  const scriptDirectory = dirname(fileURLToPath(import.meta.url))
  const proofPath = resolve(scriptDirectory, '../proof/wdk-smoke.json')
  const temporaryPath = `${proofPath}.tmp`
  await writeFile(temporaryPath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o644 })
  await rename(temporaryPath, proofPath)
}

async function main() {
  const endpoint = await selectEndpoint()
  const guard = await createGuardedRpcBoundary(endpoint.url)
  let runtime
  let disposed = false
  let guardClosed = false
  let evidence
  let primaryError
  try {
    const recoveryWords = WDK.getRandomSeedPhrase(12)
    runtime = new WDK(recoveryWords)
    runtime.registerWallet('sepolia', WalletManagerEvm, {
      provider: guard.url,
      chainId: 11_155_111,
      transactionMaxFee: 5_000_000_000_000_000n,
      transferMaxFee: 5_000_000_000_000_000n
    })
    const account = await runtime.getAccount('sepolia')
    const fullAddress = await account.getAddress()
    await account.getBalance()
    if (typeof account.quoteSendTransaction !== 'function') throw new Error('WDK_QUOTE_UNAVAILABLE')

    let quoteStatus = 'quoted'
    try {
      await account.quoteSendTransaction({ to: fullAddress, value: 0n, data: '0x', chainId: 11_155_111n })
    } catch (error) {
      if (!isRecognizedInsufficientFundsError(error)) throw error
      quoteStatus = 'faucet-warning'
    }

    const typedData = approvalTypedData({
      chainId: 11_155_111n,
      verifyingContract: fullAddress,
      fixtureId: asHex(randomBytes(32)),
      reportHash: asHex(randomBytes(32)),
      action: 'ACCEPT_REPORT',
      nonce: 0n,
      deadline: BigInt(Math.floor(Date.now() / 1_000) + 600)
    })
    const signature = await account.signTypedData(typedData)
    const wdkVerified = await account.verifyTypedData(typedData, signature)
    const recovered = await recoverTypedDataAddress({ ...typedData, signature })
    if (!wdkVerified || recovered.toLowerCase() !== fullAddress.toLowerCase()) {
      throw new Error('TYPED_DATA_VERIFICATION_FAILED')
    }

    evidence = {
      version: 1,
      verifiedAt: new Date().toISOString(),
      packages: { wdk: wdkPackage.version, evm: evmPackage.version, viem: viemPackage.version },
      chain: { name: 'sepolia', id: 11_155_111 },
      endpointHost: endpoint.host,
      addressHash: createHash('sha256').update(fullAddress.toLowerCase()).digest('hex'),
      shortAddress: `${fullAddress.slice(0, 6)}...${fullAddress.slice(-4)}`,
      balanceRead: true,
      quoteStatus,
      typedDataVerified: true,
      broadcast: guard.counters.broadcastAttempts !== 0,
      disposed: true
    }
  } catch (error) {
    primaryError = error
  } finally {
    try {
      if (runtime !== undefined) {
        runtime.dispose()
        disposed = true
      }
    } catch (error) {
      primaryError ??= error
    }
    try {
      await guard.close()
      guardClosed = true
    } catch (error) {
      primaryError ??= error
    }
  }
  if (primaryError !== undefined) throw primaryError
  if (!disposed || !guardClosed || evidence === undefined) throw new Error('WDK_SMOKE_INCOMPLETE')
  if (guard.counters.broadcastAttempts !== 0) throw new Error('WDK_BROADCAST_ATTEMPTED')
  assertSanitizedSmokeEvidence(evidence)
  await writeProofAfterGuard(guard, evidence, writeProof)
  process.stdout.write(`${JSON.stringify(evidence)}\n`)
}

try {
  await main()
} catch (error) {
  const candidate = error instanceof Error ? error.message : ''
  const code = PUBLIC_ERROR_CODES.has(candidate) ? candidate : 'WDK_SMOKE_FAILED'
  process.stderr.write(`${JSON.stringify({ ok: false, code })}\n`)
  process.exitCode = 1
}

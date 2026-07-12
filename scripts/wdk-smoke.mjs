import { createHash, randomBytes } from 'node:crypto'
import { rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import WDK from '@tetherto/wdk'
import wdkPackage from '@tetherto/wdk/package' with { type: 'json' }
import WalletManagerEvm from '@tetherto/wdk-wallet-evm'
import evmPackage from '@tetherto/wdk-wallet-evm/package' with { type: 'json' }
import { createPublicClient, http, recoverTypedDataAddress, webSocket } from 'viem'
import viemPackage from 'viem/package.json' with { type: 'json' }
import { sepolia } from 'viem/chains'
import { tsImport } from 'tsx/esm/api'

const { approvalTypedData } = await tsImport('../packages/domain/src/index.ts', import.meta.url)
const { assertSanitizedSmokeEvidence, validateRpcUrl } = await tsImport(
  '../packages/wallet/src/index.ts',
  import.meta.url
)

const fallbacks = [
  'https://ethereum-sepolia-rpc.publicnode.com',
  'https://rpc.sepolia.org'
]
const requestedEndpoint = process.env.MATCHSEAL_SEPOLIA_RPC
const candidates = requestedEndpoint === undefined ? fallbacks : [requestedEndpoint]

function asHex(bytes) {
  return `0x${bytes.toString('hex')}`
}

async function selectEndpoint() {
  for (const candidate of candidates) {
    try {
      const parsed = validateRpcUrl(candidate)
      const transport = parsed.protocol === 'wss:' ? webSocket(candidate) : http(candidate)
      const reader = createPublicClient({ chain: sepolia, transport })
      if (await reader.getChainId() === 11_155_111) return { url: candidate, host: parsed.hostname }
    } catch {
      // Try the next explicitly public endpoint without exposing the failed URL.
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
  const recoveryWords = WDK.getRandomSeedPhrase(12)
  const runtime = new WDK(recoveryWords)
  let disposed = false
  let evidence
  try {
    runtime.registerWallet('sepolia', WalletManagerEvm, {
      provider: endpoint.url,
      chainId: 11_155_111,
      transactionMaxFee: 5_000_000_000_000_000n,
      transferMaxFee: 5_000_000_000_000_000n
    })
    const account = await runtime.getAccount('sepolia')
    const fullAddress = await account.getAddress()
    await account.getBalance()

    let quoteStatus = 'quoted'
    try {
      await account.quoteSendTransaction({ to: fullAddress, value: 0n, data: '0x', chainId: 11_155_111n })
    } catch {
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
      packages: {
        wdk: wdkPackage.version,
        evm: evmPackage.version,
        viem: viemPackage.version
      },
      chain: { name: 'sepolia', id: 11_155_111 },
      endpointHost: endpoint.host,
      addressHash: createHash('sha256').update(fullAddress.toLowerCase()).digest('hex'),
      shortAddress: `${fullAddress.slice(0, 6)}...${fullAddress.slice(-4)}`,
      balanceRead: true,
      quoteStatus,
      typedDataVerified: true,
      broadcast: false,
      disposed: true
    }
  } finally {
    runtime.dispose()
    disposed = true
  }
  if (!disposed || evidence === undefined) throw new Error('WDK_SMOKE_INCOMPLETE')
  assertSanitizedSmokeEvidence(evidence)
  await writeProof(evidence)
  process.stdout.write(`${JSON.stringify(evidence)}\n`)
}

try {
  await main()
} catch (error) {
  const code = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)
    ? error.message
    : 'WDK_SMOKE_FAILED'
  process.stderr.write(`${JSON.stringify({ ok: false, code })}\n`)
  process.exitCode = 1
}

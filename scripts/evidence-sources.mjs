import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const EVIDENCE_SOURCE_PATHS = Object.freeze({
  qvac: 'proof/qvac-smoke.json',
  pears: 'proof/pears-convergence.json',
  wdk: 'proof/wdk-smoke.json',
  sepolia: 'artifacts/sepolia-golden-flow.json',
  tests: 'proof/test-run.json'
})

const LOCKED_DEPENDENCY_PATHS = Object.freeze({
  '@qvac/sdk': 'node_modules/@qvac/sdk',
  '@tetherto/wdk': 'node_modules/@tetherto/wdk',
  '@tetherto/wdk-wallet-evm': 'node_modules/@tetherto/wdk-wallet-evm',
  hyperswarm: 'node_modules/hyperswarm',
  viem: 'node_modules/viem',
  zod: 'node_modules/zod'
})
const expectedTestSuites = Object.freeze(['core', 'desktop', 'evidence-site'])

const workspacePathspecs = Object.freeze([
  'apps',
  'contracts',
  'packages',
  'ops/tts',
  'scripts',
  'site/src',
  'site/test',
  'tests',
  'package.json',
  'package-lock.json',
  'tsconfig.base.json',
  'tsconfig.json',
  'vitest.config.ts',
  ':(exclude)site/src/generated-proof.ts'
])

function record(value, label) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value
}

function array(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
  return value
}

function string(value, label, pattern) {
  if (typeof value !== 'string' || (pattern !== undefined && !pattern.test(value))) {
    throw new Error(`${label} is invalid`)
  }
  return value
}

function integer(value, label, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${label} is invalid`)
  return value
}

function canonicalTimestamp(value, label) {
  const timestamp = string(value, label)
  const parsed = new Date(timestamp)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== timestamp) {
    throw new Error(`${label} is not a canonical timestamp`)
  }
  return timestamp
}

function exact(value, expected, label) {
  if (value !== expected) throw new Error(`${label} does not match the required value`)
}

function hexHash(value, label) {
  return string(value, label, /^0x[0-9a-fA-F]{64}$/)
}

function plainSha256(value, label) {
  return string(value, label, /^[0-9a-f]{64}$/)
}

function address(value, label) {
  return string(value, label, /^0x[0-9a-fA-F]{40}$/)
}

function version(value, label) {
  return string(value, label, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
}

function sameHex(left, right) {
  return left.toLowerCase() === right.toLowerCase()
}

async function readRegularFileNoFollow(filePath, label) {
  const before = await lstat(filePath)
  if (before.isSymbolicLink() || !before.isFile()) throw new Error(`${label} must be a regular file`)
  if (typeof constants.O_NOFOLLOW !== 'number') throw new Error('No-follow file opening is unavailable')
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const after = await handle.stat()
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error(`${label} changed while it was being read`)
    }
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

export async function computeWorkspaceFingerprint(rootDir) {
  const { stdout } = await execFileAsync('git', [
    '-C', rootDir,
    'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--',
    ...workspacePathspecs
  ], { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 })
  const output = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)
  const files = output.toString('utf8').split('\0').filter(Boolean).sort()
  if (files.length === 0) throw new Error('Workspace fingerprint has no source files')

  const root = path.resolve(rootDir)
  const digest = createHash('sha256')
  for (const relativePath of files) {
    const absolutePath = path.resolve(root, relativePath)
    if (!absolutePath.startsWith(`${root}${path.sep}`)) throw new Error('Workspace fingerprint path escaped the project root')
    const contents = await readRegularFileNoFollow(absolutePath, `Workspace source ${relativePath}`)
    digest.update(relativePath)
    digest.update('\0')
    digest.update(contents)
    digest.update('\0')
  }
  return `0x${digest.digest('hex')}`
}

export async function readEvidenceSources(rootDir, providedSources = {}) {
  const entries = await Promise.all(Object.entries(EVIDENCE_SOURCE_PATHS).map(async ([name, relativePath]) => {
    if (providedSources[name] !== undefined) return [name, providedSources[name]]
    const absolutePath = path.join(rootDir, relativePath)
    const bytes = await readRegularFileNoFollow(absolutePath, `Evidence source ${name}`)
    let json
    try {
      json = JSON.parse(bytes.toString('utf8'))
    } catch {
      throw new Error(`Evidence source ${name} is not valid JSON`)
    }
    return [name, { path: relativePath, bytes, json }]
  }))
  return Object.fromEntries(entries)
}

export async function readLockedDependencyVersions(rootDir) {
  const lockPath = path.join(rootDir, 'package-lock.json')
  const bytes = await readRegularFileNoFollow(lockPath, 'Dependency lockfile')
  let lockfile
  try {
    lockfile = record(JSON.parse(bytes.toString('utf8')), 'Dependency lockfile')
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('Dependency lockfile is not valid JSON')
    throw error
  }
  const packages = record(lockfile.packages, 'Dependency lockfile packages')
  return Object.fromEntries(Object.entries(LOCKED_DEPENDENCY_PATHS).map(([name, packagePath]) => {
    const dependency = record(packages[packagePath], `Locked dependency ${name}`)
    return [name, version(dependency.version, `Locked dependency ${name} version`)]
  }))
}

function source(sources, name) {
  const candidate = sources[name]
  const expectedPath = EVIDENCE_SOURCE_PATHS[name]
  if (candidate?.path !== expectedPath || !Buffer.isBuffer(candidate.bytes)) {
    throw new Error(`Evidence source ${name} is missing or uses the wrong path`)
  }
  return { ...candidate, json: record(candidate.json, `Evidence source ${name}`) }
}

function binding(sourceFile, verifiedAt) {
  return {
    path: sourceFile.path,
    sha256: `0x${createHash('sha256').update(sourceFile.bytes).digest('hex')}`,
    verifiedAt
  }
}

export function deriveEvidenceClaims(sources, workspaceFingerprint, lockedDependencyValue) {
  hexHash(workspaceFingerprint, 'Workspace fingerprint')
  const lockedDependencies = record(lockedDependencyValue, 'Locked dependency versions')
  for (const name of Object.keys(LOCKED_DEPENDENCY_PATHS)) {
    version(lockedDependencies[name], `Locked dependency ${name} version`)
  }

  const qvacSource = source(sources, 'qvac')
  const qvacArtifact = qvacSource.json
  exact(qvacArtifact.version, 1, 'QVAC evidence version')
  const qvacVerifiedAt = canonicalTimestamp(qvacArtifact.verifiedAt, 'QVAC verifiedAt')
  const qvacSdkVersion = version(qvacArtifact.sdkVersion, 'QVAC SDK version')
  exact(qvacSdkVersion, lockedDependencies['@qvac/sdk'], 'QVAC SDK version from package-lock.json')
  const qvacModel = string(qvacArtifact.modelConstant, 'QVAC model constant', /^[A-Z0-9_]{1,100}$/)
  const qvacOutput = plainSha256(qvacArtifact.outputSha256, 'QVAC output SHA-256')
  exact(qvacArtifact.schemaValid, true, 'QVAC schema validation')
  exact(qvacArtifact.needsHumanReview, true, 'QVAC human-review boundary')
  exact(qvacArtifact.source, 'qvac-local', 'QVAC source')
  exact(qvacArtifact.retrievalCapability, 'local-rule-search', 'QVAC retrieval capability')
  exact(qvacArtifact.cacheAssetConfirmed, true, 'QVAC cache asset')
  exact(qvacArtifact.closedCleanly, true, 'QVAC clean shutdown')
  exact(qvacArtifact.containsRawInputOutputOrPrompt, false, 'QVAC private-content boundary')

  const pearsSource = source(sources, 'pears')
  const pearsArtifact = pearsSource.json
  exact(pearsArtifact.version, 1, 'P2P evidence version')
  const pearsVerifiedAt = canonicalTimestamp(pearsArtifact.verifiedAt, 'P2P verifiedAt')
  const hyperswarmVersion = version(pearsArtifact.hyperswarmVersion, 'Hyperswarm version')
  exact(hyperswarmVersion, lockedDependencies.hyperswarm, 'Hyperswarm version from package-lock.json')
  exact(pearsArtifact.transport, 'Pears/Holepunch Hyperswarm', 'P2P transport')
  const peerCount = integer(pearsArtifact.peerCount, 'P2P peer count', 2)
  integer(pearsArtifact.eventCount, 'P2P event count', 1)
  exact(pearsArtifact.quarantineCount, 0, 'P2P quarantine count')
  exact(pearsArtifact.converged, true, 'P2P convergence')
  const reportHash = hexHash(pearsArtifact.reportHash, 'P2P report hash')
  const convergenceHash = string(pearsArtifact.convergenceHash, 'P2P convergence hash', /^[0-9a-f]{64}$/)
  const report = record(pearsArtifact.report, 'P2P report')
  const reportFixture = record(report.fixture, 'P2P report fixture')
  const fixtureId = string(pearsArtifact.fixtureId, 'P2P fixture ID', /^[\x20-\x7E]{1,200}$/)
  exact(reportFixture.fixtureId, fixtureId, 'P2P report fixture ID')
  const acceptedEventEvidence = array(pearsArtifact.acceptedEventEvidence, 'P2P accepted event evidence')
  const peerAcknowledgments = array(pearsArtifact.peerAcknowledgments, 'P2P peer acknowledgments')
  exact(peerAcknowledgments.length, peerCount, 'P2P peer acknowledgment count')
  for (const acknowledgment of peerAcknowledgments) {
    const entry = record(acknowledgment, 'P2P peer acknowledgment')
    string(entry.writerKey, 'P2P writer key', /^[0-9a-f]{64}$/)
    exact(entry.convergenceHash, convergenceHash, 'P2P acknowledgment convergence hash')
  }
  exact(pearsArtifact.containsPrivateKeysOrInvites, false, 'P2P private-content boundary')

  const wdkSource = source(sources, 'wdk')
  const wdkArtifact = wdkSource.json
  exact(wdkArtifact.version, 1, 'WDK evidence version')
  const wdkVerifiedAt = canonicalTimestamp(wdkArtifact.verifiedAt, 'WDK verifiedAt')
  const wdkPackages = record(wdkArtifact.packages, 'WDK packages')
  const wdkVersion = version(wdkPackages.wdk, 'WDK package version')
  const wdkEvmVersion = version(wdkPackages.evm, 'WDK EVM package version')
  const viemVersion = version(wdkPackages.viem, 'Viem package version')
  exact(wdkVersion, lockedDependencies['@tetherto/wdk'], 'WDK version from package-lock.json')
  exact(wdkEvmVersion, lockedDependencies['@tetherto/wdk-wallet-evm'], 'WDK EVM version from package-lock.json')
  exact(viemVersion, lockedDependencies.viem, 'Viem version from package-lock.json')
  const wdkChain = record(wdkArtifact.chain, 'WDK chain')
  exact(wdkChain.name, 'sepolia', 'WDK chain name')
  exact(wdkChain.id, 11_155_111, 'WDK chain ID')
  exact(wdkArtifact.balanceRead, true, 'WDK balance read')
  exact(wdkArtifact.typedDataVerified, true, 'WDK typed-data verification')
  exact(wdkArtifact.broadcast, false, 'WDK no-broadcast boundary')
  exact(wdkArtifact.disposed, true, 'WDK disposal')

  const sepoliaSource = source(sources, 'sepolia')
  const sepoliaArtifact = sepoliaSource.json
  exact(sepoliaArtifact.schemaVersion, 2, 'Sepolia evidence schema')
  exact(sepoliaArtifact.provenance, 'public-sepolia', 'Sepolia provenance')
  exact(sepoliaArtifact.isPublicTestnet, true, 'Sepolia public-testnet boundary')
  const sepoliaVerifiedAt = canonicalTimestamp(sepoliaArtifact.generatedAt, 'Sepolia generatedAt')
  exact(sepoliaArtifact.chainId, 11_155_111, 'Sepolia chain ID')
  const rpcEvidence = record(sepoliaArtifact.rpcEvidence, 'Sepolia RPC evidence')
  const primaryHost = string(rpcEvidence.primaryHost, 'Sepolia primary RPC host')
  const verificationHost = string(rpcEvidence.verificationHost, 'Sepolia verification RPC host')
  if (primaryHost.toLowerCase() === verificationHost.toLowerCase()) throw new Error('Sepolia RPC hosts must be distinct')
  exact(rpcEvidence.distinctHostCount, 2, 'Sepolia distinct RPC count')
  exact(rpcEvidence.providerIndependenceClaimed, false, 'Sepolia provider-independence boundary')
  const finalizedAnchor = record(sepoliaArtifact.finalizedAnchor, 'Sepolia finalized anchor')
  const finalizedNumber = BigInt(string(finalizedAnchor.number, 'Sepolia finalized block number', /^(?:0|[1-9][0-9]*)$/))
  hexHash(finalizedAnchor.hash, 'Sepolia finalized block hash')
  const contracts = record(sepoliaArtifact.contracts, 'Sepolia contracts')
  const tokenAddress = address(contracts.tokenAddress, 'Sepolia token address')
  const vaultAddress = address(contracts.vaultAddress, 'Sepolia vault address')
  const runtimeCodeHash = hexHash(contracts.runtimeCodeHash, 'Sepolia runtime code hash')
  const transactions = record(sepoliaArtifact.transactions, 'Sepolia transactions')
  const deployment = record(transactions.vaultDeploy, 'Sepolia vault deployment')
  exact(deployment.status, '0x1', 'Sepolia deployment status')
  exact(deployment.verifiedByDistinctRpcHosts, true, 'Sepolia deployment dual-RPC verification')
  const deploymentTxHash = hexHash(deployment.transactionHash, 'Sepolia deployment transaction hash')
  const deploymentBlockHash = hexHash(deployment.blockHash, 'Sepolia deployment block hash')
  const deploymentBlockNumber = BigInt(string(deployment.blockNumber, 'Sepolia deployment block number', /^0x[0-9a-f]+$/))
  if (deploymentBlockNumber > finalizedNumber) throw new Error('Sepolia deployment is newer than the finalized anchor')
  if (!sameHex(address(deployment.contractAddress, 'Sepolia deployed contract address'), vaultAddress)) {
    throw new Error('Sepolia deployed contract address does not match the vault')
  }
  const settlement = record(transactions.settle, 'Sepolia settlement transaction')
  exact(settlement.status, '0x1', 'Sepolia settlement status')
  exact(settlement.verifiedByDistinctRpcHosts, true, 'Sepolia settlement dual-RPC verification')
  hexHash(settlement.transactionHash, 'Sepolia settlement transaction hash')
  if (!sameHex(address(settlement.to, 'Sepolia settlement destination'), vaultAddress)) {
    throw new Error('Sepolia settlement destination does not match the vault')
  }
  const finalState = record(sepoliaArtifact.finalState, 'Sepolia final state')
  exact(finalState.settled, 'true', 'Sepolia final settlement state')
  exact(finalState.vaultTokenBalance, '0', 'Sepolia final vault balance')

  const testsSource = source(sources, 'tests')
  const testArtifact = testsSource.json
  exact(testArtifact.schemaVersion, 1, 'Test evidence schema')
  const testsVerifiedAt = canonicalTimestamp(testArtifact.completedAt, 'Test completedAt')
  exact(testArtifact.command, 'npm run test', 'Test command')
  exact(testArtifact.success, true, 'Test success')
  exact(testArtifact.sourceFingerprint, workspaceFingerprint, 'Test source fingerprint')
  const passed = integer(testArtifact.passed, 'Passed test count', 1)
  const failed = integer(testArtifact.failed, 'Failed test count')
  const skipped = integer(testArtifact.skipped, 'Skipped test count')
  exact(failed, 0, 'Failed test count')
  const suites = array(testArtifact.suites, 'Test suites')
  if (suites.length !== 3) throw new Error('Test evidence must contain the three expected suites')
  const seenSuites = new Set()
  const aggregate = suites.reduce((counts, suiteValue) => {
    const suite = record(suiteValue, 'Test suite')
    const name = string(suite.name, 'Test suite name')
    if (!expectedTestSuites.includes(name) || seenSuites.has(name)) {
      throw new Error(`Test suite name ${name} is unexpected or duplicated`)
    }
    seenSuites.add(name)
    integer(suite.testFiles, `Test suite ${name} file count`, 1)
    return {
      passed: counts.passed + integer(suite.passed, 'Suite passed test count'),
      failed: counts.failed + integer(suite.failed, 'Suite failed test count'),
      skipped: counts.skipped + integer(suite.skipped, 'Suite skipped test count')
    }
  }, { passed: 0, failed: 0, skipped: 0 })
  exact(aggregate.passed, passed, 'Aggregated passed test count')
  exact(aggregate.failed, failed, 'Aggregated failed test count')
  exact(aggregate.skipped, skipped, 'Aggregated skipped test count')
  if (expectedTestSuites.some((name) => !seenSuites.has(name))) {
    throw new Error('Test suite evidence is missing an expected suite')
  }

  return {
    sourceEvidence: {
      qvac: binding(qvacSource, qvacVerifiedAt),
      pears: binding(pearsSource, pearsVerifiedAt),
      wdk: binding(wdkSource, wdkVerifiedAt),
      sepolia: binding(sepoliaSource, sepoliaVerifiedAt),
      tests: binding(testsSource, testsVerifiedAt)
    },
    tests: {
      status: 'verified',
      command: testArtifact.command,
      completedAt: testsVerifiedAt,
      passed,
      failed,
      skipped
    },
    dependencies: Object.keys(LOCKED_DEPENDENCY_PATHS).map((name) => ({
      status: 'verified',
      name,
      version: lockedDependencies[name],
      source: 'package-lock.json'
    })),
    qvac: {
      status: 'verified',
      sdkVersion: qvacSdkVersion,
      modelId: qvacModel,
      evidenceHash: `0x${qvacOutput}`
    },
    pears: {
      status: 'verified',
      hyperswarmVersion,
      peerCount,
      converged: true,
      reportHash
    },
    matchVault: {
      status: 'verified',
      chainId: 11_155_111,
      contractAddress: vaultAddress,
      runtimeCodeHash,
      deploymentTxHash,
      tokenAddress,
      verifiedAt: sepoliaVerifiedAt,
      verificationEvidence: 'Two distinct public RPC hosts confirmed the receipt, deployed address, and runtime bytecode'
    },
    receipts: [{
      kind: 'deployment',
      purpose: 'deployment',
      verificationStatus: 'verified',
      transactionStatus: 'success',
      chainId: 11_155_111,
      txHash: deploymentTxHash,
      expectedContractAddress: vaultAddress,
      expectedTokenAddress: tokenAddress,
      runtimeCodeHash,
      blockHash: deploymentBlockHash,
      blockNumber: deploymentBlockNumber.toString(10)
    }],
    liveFixture: {
      fixtureId,
      report,
      reportHash,
      convergenceHash,
      acceptedEventEvidence,
      peerAcknowledgments
    },
    verifiedAt: [qvacVerifiedAt, pearsVerifiedAt, wdkVerifiedAt, sepoliaVerifiedAt, testsVerifiedAt]
  }
}

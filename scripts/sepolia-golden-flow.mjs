import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import lockfile from 'proper-lockfile'
import { keccak256, parseTransaction, recoverTransactionAddress } from 'viem'

const execFileAsync = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = resolve(HERE, '..')
const SEPOLIA_CHAIN_ID = 11_155_111n
const SEPOLIA_GENESIS_HASH = '0x25a5cc106eea7138acab33231d7160d69cb777ee0c2c553fcddf5138993e6dd9'
const TRANSACTION_ENV_NAMES = [
  'CAST_ASYNC',
  'ETH_FROM',
  'ETH_GAS_LIMIT',
  'ETH_GAS_PRICE',
  'ETH_KEYSTORE',
  'ETH_KEYSTORE_ACCOUNT',
  'ETH_NONCE',
  'ETH_PASSWORD',
  'ETH_PRIORITY_GAS_PRICE',
  'ETH_PRIVATE_KEY',
  'ETH_RPC_URL',
  'ETH_VALUE'
]
const STEP_ORDER = [
  'refereeGas',
  'tokenDeploy',
  'vaultDeploy',
  'mint',
  'approve',
  'fund',
  'proposeReport',
  'settle'
]
const STEP_SIGNERS = {
  refereeGas: 'organizer',
  tokenDeploy: 'organizer',
  vaultDeploy: 'organizer',
  mint: 'organizer',
  approve: 'organizer',
  fund: 'organizer',
  proposeReport: 'referee',
  settle: 'organizer'
}
const GAS_LIMITS = {
  refereeGas: 21_000n,
  tokenDeploy: 700_000n,
  vaultDeploy: 3_000_000n,
  mint: 120_000n,
  approve: 100_000n,
  fund: 160_000n,
  proposeReport: 100_000n,
  settle: 300_000n
}

export function sanitizeCommandEnv(environment) {
  const clean = { ...environment }
  for (const name of TRANSACTION_ENV_NAMES) delete clean[name]
  return clean
}

export class CommandRunner {
  constructor(environment = process.env) {
    this.environment = sanitizeCommandEnv(environment)
  }

  async run(command, args, options = {}) {
    try {
      const result = await execFileAsync(command, args, {
        cwd: options.cwd,
        env: this.environment,
        maxBuffer: 32 * 1024 * 1024,
        timeout: options.timeout ?? 120_000
      })
      return result.stdout.trim()
    } catch (error) {
      const sanitized = new Error(`COMMAND_FAILED:${command}`)
      sanitized.cause = error instanceof Error && 'code' in error ? { code: error.code } : undefined
      throw sanitized
    }
  }

  async tryRun(command, args, options = {}) {
    try {
      return await this.run(command, args, options)
    } catch {
      return null
    }
  }
}

function invariant(condition, message) {
  if (!condition) throw new Error(message)
}

function normalizedHex(value) {
  invariant(typeof value === 'string' && /^0x[0-9a-fA-F]*$/.test(value), 'INVALID_HEX')
  return value.toLowerCase()
}

function normalizedAddress(value) {
  invariant(typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value), 'INVALID_ADDRESS')
  return value.toLowerCase()
}

function extractAddress(value, label) {
  const match = value.match(/0x[0-9a-fA-F]{40}/)
  invariant(match !== null, `ADDRESS_OUTPUT_INVALID:${label}`)
  return match[0]
}

function quantity(value) {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value)
  invariant(typeof value === 'string' && /^(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(value), 'INVALID_QUANTITY')
  return BigInt(value)
}

function json(text) {
  const parsed = JSON.parse(text)
  return typeof parsed === 'string' ? JSON.parse(parsed) : parsed
}

function sha256(contents) {
  return `0x${createHash('sha256').update(contents).digest('hex')}`
}

function rpcConfig(value, label) {
  const url = new URL(value)
  invariant(url.protocol === 'https:', `${label}_RPC_NOT_HTTPS`)
  invariant(url.username === '' && url.password === '' && url.search === '' && url.hash === '', `${label}_RPC_HAS_SECRET_OR_QUERY`)
  invariant(url.pathname === '/' || url.pathname === '', `${label}_RPC_HAS_PATH`)
  return { url: url.toString().replace(/\/$/, ''), host: url.hostname.toLowerCase() }
}

function isWithin(parent, candidate) {
  const result = relative(parent, candidate)
  return result === '' || (!result.startsWith('..') && !isAbsolute(result))
}

async function assertOwnedMode(path, expectedMode, type) {
  const info = await lstat(path)
  invariant(!info.isSymbolicLink(), `SYMLINK_NOT_ALLOWED:${path}`)
  invariant(type === 'directory' ? info.isDirectory() : info.isFile(), `WRONG_PATH_TYPE:${path}`)
  if (typeof process.getuid === 'function') invariant(info.uid === process.getuid(), `WRONG_PATH_OWNER:${path}`)
  invariant((info.mode & 0o777) === expectedMode, `WRONG_PATH_MODE:${path}`)
}

export async function validateSecureLayout({ rootDir, secureRoot, keystoreDir, passwordFile, statePath, outputPath }) {
  const rootReal = await realpath(rootDir)
  const secureRootResolved = resolve(secureRoot)
  const secureRootReal = await realpath(secureRootResolved)
  invariant(secureRootResolved === secureRootReal, 'SECURE_ROOT_SYMLINK_COMPONENT')
  invariant(!isWithin(rootReal, secureRootReal), 'SECURE_ROOT_INSIDE_REPOSITORY')
  await assertOwnedMode(secureRootReal, 0o700, 'directory')

  const keystoreResolved = resolve(keystoreDir)
  const keystoreReal = await realpath(keystoreResolved)
  invariant(keystoreResolved === keystoreReal, 'KEYSTORE_SYMLINK_COMPONENT')
  invariant(isWithin(secureRootReal, keystoreReal), 'KEYSTORE_OUTSIDE_SECURE_ROOT')
  await assertOwnedMode(keystoreReal, 0o700, 'directory')

  const passwordResolved = resolve(passwordFile)
  const passwordReal = await realpath(passwordResolved)
  invariant(passwordResolved === passwordReal, 'PASSWORD_SYMLINK_COMPONENT')
  invariant(isWithin(secureRootReal, passwordReal), 'PASSWORD_OUTSIDE_SECURE_ROOT')
  await assertOwnedMode(passwordReal, 0o600, 'file')

  const walletPaths = {}
  for (const name of ['organizer', 'referee', 'home-captain', 'away-captain']) {
    const expected = resolve(keystoreReal, name)
    const actual = await realpath(expected)
    invariant(expected === actual, `KEYSTORE_SYMLINK_COMPONENT:${name}`)
    await assertOwnedMode(actual, 0o600, 'file')
    walletPaths[name] = actual
  }

  const stateResolved = resolve(statePath)
  invariant(dirname(stateResolved) === secureRootReal, 'STATE_OUTSIDE_SECURE_ROOT')
  try {
    await assertOwnedMode(stateResolved, 0o600, 'file')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }

  const outputResolved = resolve(outputPath)
  invariant(!isWithin(secureRootReal, outputResolved), 'OUTPUT_INSIDE_SECURE_ROOT')
  invariant(isWithin(rootReal, outputResolved), 'OUTPUT_OUTSIDE_REPOSITORY')
  invariant(outputResolved !== stateResolved && outputResolved !== passwordReal && !Object.values(walletPaths).includes(outputResolved), 'OUTPUT_ALIASES_SENSITIVE_PATH')
  const outputParentResolved = resolve(dirname(outputResolved))
  const outputParentReal = await realpath(outputParentResolved)
  invariant(outputParentResolved === outputParentReal, 'OUTPUT_PARENT_SYMLINK_COMPONENT')
  try {
    await assertOwnedMode(outputResolved, 0o600, 'file')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }

  return { rootReal, secureRootReal, keystoreReal, passwordReal, stateResolved, outputResolved, walletPaths }
}

export async function atomicWriteJson(path, value) {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  const handle = await open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await chmod(temporary, 0o600)
  await rename(temporary, path)
  const directory = await open(dirname(path), 'r')
  try {
    await directory.sync()
  } finally {
    await directory.close()
  }
}

async function readJsonIfPresent(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function walletArgs(context, role) {
  return ['--keystore', context.walletPaths[role], '--password-file', context.passwordFile]
}

export function buildTypedApproval({ vaultAddress, fixtureId, reportHash, action, deadline }) {
  return {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' }
      ],
      MatchApproval: [
        { name: 'fixtureId', type: 'bytes32' },
        { name: 'reportHash', type: 'bytes32' },
        { name: 'action', type: 'bytes32' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' }
      ]
    },
    primaryType: 'MatchApproval',
    domain: {
      name: 'MatchSeal MatchVault',
      version: '1',
      chainId: Number(SEPOLIA_CHAIN_ID),
      verifyingContract: vaultAddress
    },
    message: { fixtureId, reportHash, action, nonce: 0, deadline }
  }
}

function transactionMatches(step, transaction) {
  const expectedTo = step.to === null ? null : normalizedAddress(step.to)
  const actualTo = transaction.to == null ? null : normalizedAddress(transaction.to)
  return normalizedHex(transaction.hash) === normalizedHex(step.hash) &&
    normalizedAddress(transaction.from ?? transaction.signer) === normalizedAddress(step.from) &&
    actualTo === expectedTo &&
    quantity(transaction.nonce) === quantity(step.nonce) &&
    quantity(transaction.value) === quantity(step.value) &&
    quantity(transaction.chainId) === SEPOLIA_CHAIN_ID &&
    quantity(transaction.gas) === quantity(step.gasLimit) &&
    quantity(transaction.maxFeePerGas) === quantity(step.maxFeePerGas) &&
    quantity(transaction.maxPriorityFeePerGas) === quantity(step.maxPriorityFeePerGas) &&
    normalizedHex(transaction.input) === normalizedHex(step.input)
}

export function validateTransactionEvidence(step, transaction) {
  invariant(transactionMatches(step, transaction), `TRANSACTION_SEMANTICS_MISMATCH:${step.name}`)
}

function hasExpectedEvent(step, receipt) {
  if (step.expectedEvent === null) return true
  return Array.isArray(receipt.logs) && receipt.logs.some((log) =>
    normalizedAddress(log.address) === normalizedAddress(step.expectedEvent.address) &&
    Array.isArray(log.topics) && log.topics.length === step.expectedEvent.topics.length &&
    log.topics.every((topic, index) => normalizedHex(topic) === normalizedHex(step.expectedEvent.topics[index])) &&
    normalizedHex(log.data) === normalizedHex(step.expectedEvent.data)
  )
}

export function validateReceiptEvidence(step, receipt) {
  invariant(receipt.status === '0x1', `TRANSACTION_REVERTED:${step.name}`)
  invariant(normalizedHex(receipt.transactionHash) === normalizedHex(step.hash), `RECEIPT_HASH_MISMATCH:${step.name}`)
  invariant(normalizedAddress(receipt.from) === normalizedAddress(step.from), `RECEIPT_FROM_MISMATCH:${step.name}`)
  const expectedTo = step.to === null ? null : normalizedAddress(step.to)
  const actualTo = receipt.to === null ? null : normalizedAddress(receipt.to)
  invariant(actualTo === expectedTo, `RECEIPT_TO_MISMATCH:${step.name}`)
  const expectedContract = step.expectedContract === null ? null : normalizedAddress(step.expectedContract)
  const actualContract = receipt.contractAddress === null ? null : normalizedAddress(receipt.contractAddress)
  invariant(actualContract === expectedContract, `RECEIPT_CONTRACT_MISMATCH:${step.name}`)
  invariant(/^0x[0-9a-fA-F]{64}$/.test(receipt.blockHash), `RECEIPT_BLOCK_HASH_INVALID:${step.name}`)
  quantity(receipt.blockNumber)
  invariant(hasExpectedEvent(step, receipt), `EXPECTED_EVENT_MISSING:${step.name}`)
}

export function receiptsAgree(left, right) {
  const normalizedLogs = (receipt) => Array.isArray(receipt.logs)
    ? receipt.logs.map((log) => ({
      address: normalizedAddress(log.address),
      topics: log.topics.map(normalizedHex),
      data: normalizedHex(log.data)
    }))
    : []
  return normalizedHex(left.transactionHash) === normalizedHex(right.transactionHash) &&
    left.status === right.status &&
    normalizedHex(left.blockHash) === normalizedHex(right.blockHash) &&
    quantity(left.blockNumber) === quantity(right.blockNumber) &&
    normalizedAddress(left.from) === normalizedAddress(right.from) &&
    (left.to === null ? null : normalizedAddress(left.to)) === (right.to === null ? null : normalizedAddress(right.to)) &&
    (left.contractAddress === null ? null : normalizedAddress(left.contractAddress)) ===
      (right.contractAddress === null ? null : normalizedAddress(right.contractAddress)) &&
    JSON.stringify(normalizedLogs(left)) === JSON.stringify(normalizedLogs(right))
}

export function assertFinalizedBlockAgreement(primary, verification) {
  invariant(quantity(primary.number) === quantity(verification.number), 'FINALIZED_BLOCK_NUMBER_DISAGREEMENT')
  invariant(normalizedHex(primary.hash) === normalizedHex(verification.hash), 'FINALIZED_ANCHOR_DISAGREEMENT')
}

export function assertRuntimeCodeAgreement(primary, verification) {
  invariant(primary !== '0x' && normalizedHex(primary) === normalizedHex(verification), 'RUNTIME_CODE_RPC_DISAGREEMENT')
}

export function assertBuildBinding(journal, tokenArtifact, vaultArtifact) {
  invariant(tokenArtifact.sha256 === journal.build?.tokenArtifactSha256, 'TOKEN_BUILD_CHANGED_AFTER_PREPARATION')
  invariant(vaultArtifact.sha256 === journal.build?.vaultArtifactSha256, 'VAULT_BUILD_CHANGED_AFTER_PREPARATION')
  invariant(journal.steps[1].input === tokenArtifact.bytecode, 'TOKEN_CREATION_INPUT_NOT_BUILD_BOUND')
  invariant(journal.steps[2].input.startsWith(vaultArtifact.bytecode), 'VAULT_CREATION_INPUT_NOT_BUILD_BOUND')
}

function addressTopic(address) {
  return `0x${normalizedAddress(address).slice(2).padStart(64, '0')}`
}

function uint256Data(value) {
  return `0x${quantity(value).toString(16).padStart(64, '0')}`
}

function signedTransactionHash(rawTx, label) {
  try {
    return keccak256(rawTx)
  } catch {
    throw new Error(`SIGNED_TRANSACTION_HASH_FAILED:${label}`)
  }
}

export async function decodeSignedTransaction(rawTx, label = 'unknown') {
  try {
    const parsed = parseTransaction(rawTx)
    return {
      ...parsed,
      hash: keccak256(rawTx),
      from: await recoverTransactionAddress({ serializedTransaction: rawTx }),
      input: parsed.data ?? '0x',
      value: parsed.value ?? 0n
    }
  } catch {
    throw new Error(`SIGNED_TRANSACTION_DECODE_FAILED:${label}`)
  }
}

function configFrom(environment = process.env) {
  const rootDir = resolve(environment.MATCHSEAL_ROOT_DIR ?? DEFAULT_ROOT)
  const secureRoot = resolve(environment.MATCHSEAL_SECURE_ROOT ?? join(homedir(), '.matchseal'))
  const primary = rpcConfig(environment.MATCHSEAL_SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com', 'PRIMARY')
  const verification = rpcConfig(environment.MATCHSEAL_SEPOLIA_VERIFICATION_RPC_URL ?? 'https://sepolia.drpc.org', 'VERIFICATION')
  invariant(primary.host !== verification.host, 'RPC_HOSTS_MUST_DIFFER')
  const maxFeePerGas = quantity(environment.MATCHSEAL_MAX_FEE_PER_GAS_WEI ?? '10000000000')
  const maxPriorityFeePerGas = quantity(environment.MATCHSEAL_MAX_PRIORITY_FEE_PER_GAS_WEI ?? '1000000000')
  invariant(maxPriorityFeePerGas > 0n && maxPriorityFeePerGas < maxFeePerGas, 'INVALID_FEE_CAPS')
  const refereeGasValue = quantity(environment.MATCHSEAL_REFEREE_GAS_WEI ?? '1000000000000000')
  const maxGas = Object.values(GAS_LIMITS).reduce((sum, value) => sum + value, 0n)
  const worstCaseBatchCost = maxGas * maxFeePerGas + refereeGasValue
  return {
    rootDir,
    secureRoot,
    keystoreDir: resolve(environment.MATCHSEAL_KEYSTORE_DIR ?? join(secureRoot, 'keystores')),
    passwordFile: resolve(environment.MATCHSEAL_PASSWORD_FILE ?? join(secureRoot, 'keystore.password')),
    statePath: resolve(environment.MATCHSEAL_SEPOLIA_STATE ?? join(secureRoot, 'sepolia-run.json')),
    outputPath: resolve(environment.MATCHSEAL_SEPOLIA_OUTPUT ?? join(rootDir, 'artifacts', 'sepolia-golden-flow.json')),
    primary,
    verification,
    maxFeePerGas,
    maxPriorityFeePerGas,
    refereeGasValue,
    worstCaseBatchCost,
    preflightOnly: environment.MATCHSEAL_PREFLIGHT_ONLY === '1',
    prepareOnly: environment.MATCHSEAL_PREPARE_ONLY === '1',
    reprepareStale: environment.MATCHSEAL_REPREPARE_STALE === '1',
    deadlineHeadroomSeconds: quantity(environment.MATCHSEAL_DEADLINE_HEADROOM_SECONDS ?? '3600'),
    finalizeAttempts: Number(environment.MATCHSEAL_FINALIZE_ATTEMPTS ?? 150),
    finalizeDelayMs: Number(environment.MATCHSEAL_FINALIZE_DELAY_MS ?? 8_000)
  }
}

async function walletAddress(runner, context, role) {
  return runner.run('cast', ['wallet', 'address', ...walletArgs(context, role)])
}

async function isCurrentlyCanonicalSuccess(runner, context, step) {
  const [primaryTransaction, verificationTransaction, primaryReceipt, verificationReceipt] = await Promise.all([
    fetchTransaction(runner, step.hash, context.primary.url),
    fetchTransaction(runner, step.hash, context.verification.url),
    fetchReceipt(runner, step.hash, context.primary.url),
    fetchReceipt(runner, step.hash, context.verification.url)
  ])
  if (primaryTransaction === null || verificationTransaction === null || primaryReceipt === null || verificationReceipt === null) return false
  try {
    validateTransactionEvidence(step, primaryTransaction)
    validateTransactionEvidence(step, verificationTransaction)
    invariant(primaryReceipt.status === '0x1' && verificationReceipt.status === '0x1', 'UNSUCCESSFUL_RECEIPT')
    invariant(receiptsAgree(primaryReceipt, verificationReceipt), 'CURRENT_RECEIPT_RPC_DISAGREEMENT')
    const blockNumber = String(quantity(primaryReceipt.blockNumber))
    const [primaryBlock, verificationBlock] = await Promise.all([
      runner.run('cast', ['block', blockNumber, '--rpc-url', context.primary.url, '--json']).then(json),
      runner.run('cast', ['block', blockNumber, '--rpc-url', context.verification.url, '--json']).then(json)
    ])
    assertFinalizedBlockAgreement(primaryBlock, verificationBlock)
    invariant(normalizedHex(primaryBlock.hash) === normalizedHex(primaryReceipt.blockHash), 'CURRENT_RECEIPT_NOT_CANONICAL')
    return true
  } catch {
    return false
  }
}

async function agreedReadAnchor(runner, context) {
  const [primaryLatest, verificationLatest] = await Promise.all([
    runner.run('cast', ['block', 'latest', '--rpc-url', context.primary.url, '--json']).then(json),
    runner.run('cast', ['block', 'latest', '--rpc-url', context.verification.url, '--json']).then(json)
  ])
  const height = quantity(primaryLatest.number) < quantity(verificationLatest.number)
    ? quantity(primaryLatest.number)
    : quantity(verificationLatest.number)
  const [primary, verification] = await Promise.all([
    runner.run('cast', ['block', String(height), '--rpc-url', context.primary.url, '--json']).then(json),
    runner.run('cast', ['block', String(height), '--rpc-url', context.verification.url, '--json']).then(json)
  ])
  invariant(quantity(primary.number) === height && quantity(verification.number) === height, 'BALANCE_ANCHOR_NUMBER_MISMATCH')
  invariant(normalizedHex(primary.hash) === normalizedHex(verification.hash), 'BALANCE_ANCHOR_HASH_MISMATCH')
  return { number: String(height), hash: primary.hash }
}

async function balanceAtBoth(runner, context, address, anchor) {
  const [primary, verification] = await Promise.all([
    runner.run('cast', ['balance', address, '--block', anchor.number, '--rpc-url', context.primary.url]),
    runner.run('cast', ['balance', address, '--block', anchor.number, '--rpc-url', context.verification.url])
  ])
  invariant(quantity(primary) === quantity(verification), `BALANCE_RPC_DISAGREEMENT:${address}`)
  return quantity(primary)
}

async function remainingRequirements(runner, context, journal) {
  let organizer = 0n
  let referee = 0n
  let plannedRefereeIncoming = 0n
  if (journal?.status !== 'complete') {
    const preparedSteps = Array.isArray(journal?.steps) && journal.steps.length === STEP_ORDER.length
      ? journal.steps
      : STEP_ORDER.map((name) => ({ name }))
    for (const step of preparedSteps) {
      invariant(STEP_ORDER.includes(step.name), 'INVALID_JOURNAL_STEP_DURING_PREFLIGHT')
      const confirmed = typeof step.hash === 'string' && await isCurrentlyCanonicalSuccess(runner, context, step)
      if (confirmed) continue
      const gasCost = GAS_LIMITS[step.name] * context.maxFeePerGas
      if (STEP_SIGNERS[step.name] === 'organizer') organizer += gasCost
      else referee += gasCost
      if (step.name === 'refereeGas') {
        organizer += context.refereeGasValue
        plannedRefereeIncoming += context.refereeGasValue
      }
    }
  }
  return { organizer, referee, plannedRefereeIncoming }
}

async function assertCanonicalFunding(runner, context, journal) {
  const requirements = await remainingRequirements(runner, context, journal)
  const anchor = await agreedReadAnchor(runner, context)
  const [organizerBalance, refereeBalance] = await Promise.all([
    balanceAtBoth(runner, context, context.participants.organizer, anchor),
    balanceAtBoth(runner, context, context.participants.referee, anchor)
  ])
  invariant(organizerBalance >= requirements.organizer,
    `Organizer requires at least ${requirements.organizer} wei for unfinished Sepolia steps; current canonical balance is ${organizerBalance} wei. Fund this test-only address: ${context.participants.organizer}`)
  invariant(refereeBalance + requirements.plannedRefereeIncoming >= requirements.referee,
    `Referee requires ${requirements.referee} wei for unfinished Sepolia steps; canonical balance after planned funding is ${refereeBalance + requirements.plannedRefereeIncoming} wei. Referee: ${context.participants.referee}`)
  return { anchor, organizerBalance, refereeBalance, requirements }
}

export async function runPreflight({ runner, environment = process.env }) {
  const config = configFrom(environment)
  const layout = await validateSecureLayout({
    rootDir: config.rootDir,
    secureRoot: config.secureRoot,
    keystoreDir: config.keystoreDir,
    passwordFile: config.passwordFile,
    statePath: config.statePath,
    outputPath: config.outputPath
  })
  const context = { ...config, ...layout, passwordFile: layout.passwordReal, outputPath: layout.outputResolved }

  const primaryChain = quantity(await runner.run('cast', ['chain-id', '--rpc-url', config.primary.url]))
  const verificationChain = quantity(await runner.run('cast', ['chain-id', '--rpc-url', config.verification.url]))
  invariant(primaryChain === SEPOLIA_CHAIN_ID && verificationChain === SEPOLIA_CHAIN_ID, 'WRONG_CHAIN_ID')
  const primaryGenesis = json(await runner.run('cast', ['block', '0', '--rpc-url', config.primary.url, '--json']))
  const verificationGenesis = json(await runner.run('cast', ['block', '0', '--rpc-url', config.verification.url, '--json']))
  invariant(normalizedHex(primaryGenesis.hash) === SEPOLIA_GENESIS_HASH, 'PRIMARY_GENESIS_MISMATCH')
  invariant(normalizedHex(verificationGenesis.hash) === SEPOLIA_GENESIS_HASH, 'VERIFICATION_GENESIS_MISMATCH')

  const participants = {
    organizer: await walletAddress(runner, context, 'organizer'),
    referee: await walletAddress(runner, context, 'referee'),
    homeCaptain: await walletAddress(runner, context, 'home-captain'),
    awayCaptain: await walletAddress(runner, context, 'away-captain')
  }
  const distinct = new Set(Object.values(participants).map(normalizedAddress))
  invariant(distinct.size === 4, 'DUPLICATE_PARTICIPANT')

  const currentGasPrice = quantity(await runner.run('cast', ['gas-price', '--rpc-url', config.primary.url]))
  invariant(currentGasPrice <= config.maxFeePerGas, `CURRENT_GAS_PRICE_EXCEEDS_CAP:${currentGasPrice}`)
  const existingJournal = await readJsonIfPresent(config.statePath)
  const funding = await assertCanonicalFunding(runner, { ...context, participants }, existingJournal)

  return {
    ...context,
    participants,
    organizerBalance: funding.organizerBalance,
    refereeBalance: funding.refereeBalance,
    balanceAnchor: funding.anchor,
    currentGasPrice,
    requiredBalances: funding.requirements
  }
}

async function artifactData(path) {
  const contents = await readFile(path)
  const parsed = JSON.parse(contents.toString('utf8'))
  const bytecode = parsed?.bytecode?.object
  invariant(typeof bytecode === 'string' && /^0x[0-9a-fA-F]+$/.test(bytecode), `INVALID_BUILD_ARTIFACT:${path}`)
  return { bytecode, sha256: sha256(contents) }
}

async function calldata(runner, signature, args = []) {
  return runner.run('cast', ['calldata', signature, ...args.map(String)])
}

async function signedTransaction(runner, context, definition) {
  const common = [
    '--nonce', String(definition.nonce),
    '--gas-limit', String(definition.gasLimit),
    '--gas-price', String(context.maxFeePerGas),
    '--priority-gas-price', String(context.maxPriorityFeePerGas),
    '--chain', String(SEPOLIA_CHAIN_ID),
    '--rpc-url', context.primary.url,
    ...walletArgs(context, definition.walletRole)
  ]
  const args = definition.to === null
    ? ['mktx', ...common, '--create', definition.input]
    : definition.input === '0x'
      ? ['mktx', definition.to, '--value', String(definition.value), ...common]
      : ['mktx', definition.to, definition.input, ...common]
  const rawTx = await runner.run('cast', args)
  invariant(/^0x[0-9a-fA-F]+$/.test(rawTx), `INVALID_SIGNED_TRANSACTION:${definition.name}`)
  const hash = signedTransactionHash(rawTx, definition.name)
  const decoded = await decodeSignedTransaction(rawTx, definition.name)
  const step = {
    ...definition,
    nonce: String(definition.nonce),
    gasLimit: String(definition.gasLimit),
    value: String(definition.value),
    maxFeePerGas: String(context.maxFeePerGas),
    maxPriorityFeePerGas: String(context.maxPriorityFeePerGas),
    rawTx,
    hash,
    receipt: null
  }
  validateTransactionEvidence(step, decoded)
  return step
}

async function prepareJournal(runner, context) {
  await runner.run('forge', ['build'], { cwd: join(context.rootReal, 'contracts') })
  const tokenArtifact = await artifactData(join(context.rootReal, 'contracts', 'out', 'MockUSDT.sol', 'MockUSDT.json'))
  const vaultArtifact = await artifactData(join(context.rootReal, 'contracts', 'out', 'MatchVault.sol', 'MatchVault.json'))
  const organizerNonce = quantity(await runner.run('cast', ['nonce', context.participants.organizer, '--block', 'pending', '--rpc-url', context.primary.url]))
  const refereeNonce = quantity(await runner.run('cast', ['nonce', context.participants.referee, '--block', 'pending', '--rpc-url', context.primary.url]))
  const tokenAddress = extractAddress(
    await runner.run('cast', ['compute-address', context.participants.organizer, '--nonce', String(organizerNonce + 1n)]),
    'token'
  )
  const vaultAddress = extractAddress(
    await runner.run('cast', ['compute-address', context.participants.organizer, '--nonce', String(organizerNonce + 2n)]),
    'vault'
  )
  const latest = json(await runner.run('cast', ['block', 'latest', '--rpc-url', context.primary.url, '--json']))
  const latestTimestamp = quantity(latest.timestamp)
  const disputeDeadline = latestTimestamp + 30n * 24n * 60n * 60n
  const resolutionDeadline = disputeDeadline + 7n * 24n * 60n * 60n
  const approvalDeadline = disputeDeadline - 24n * 60n * 60n
  const fixtureId = await runner.run('cast', ['keccak', `matchseal-sepolia-fixture:${latest.hash}`])
  const fixtureConfigHash = await runner.run('cast', ['keccak', 'matchseal-sepolia-config-v1'])
  const reportHash = await runner.run('cast', ['keccak', `matchseal-sepolia-report:${latest.hash}`])
  const acceptReportAction = await runner.run('cast', ['keccak', 'ACCEPT_REPORT'])
  const feeUnits = 1_000_000n
  const encodedConstructor = await runner.run('cast', [
    'abi-encode',
    'constructor(address,address,address,address,address,bytes32,bytes32,uint256,uint256,uint256)',
    tokenAddress,
    context.participants.organizer,
    context.participants.referee,
    context.participants.homeCaptain,
    context.participants.awayCaptain,
    fixtureId,
    fixtureConfigHash,
    String(feeUnits),
    String(disputeDeadline),
    String(resolutionDeadline)
  ])
  const vaultInitCode = `${vaultArtifact.bytecode}${encodedConstructor.slice(2)}`
  const typedApproval = buildTypedApproval({
    vaultAddress,
    fixtureId,
    reportHash,
    action: acceptReportAction,
    deadline: Number(approvalDeadline)
  })
  const homeSignature = await runner.run('cast', ['wallet', 'sign', '--data', JSON.stringify(typedApproval), ...walletArgs(context, 'home-captain')])
  const awaySignature = await runner.run('cast', ['wallet', 'sign', '--data', JSON.stringify(typedApproval), ...walletArgs(context, 'away-captain')])

  const topics = {
    transfer: await runner.run('cast', ['keccak', 'Transfer(address,address,uint256)']),
    approval: await runner.run('cast', ['keccak', 'Approval(address,address,uint256)']),
    funded: await runner.run('cast', ['keccak', 'Funded(bytes32,address,uint256)']),
    report: await runner.run('cast', ['keccak', 'ReportProposed(bytes32,bytes32,address)']),
    settled: await runner.run('cast', ['keccak', 'Settled(bytes32,bytes32,address,uint256)'])
  }
  const definitions = [
    {
      name: 'refereeGas', walletRole: 'organizer', from: context.participants.organizer,
      to: context.participants.referee, nonce: organizerNonce, value: context.refereeGasValue,
      gasLimit: GAS_LIMITS.refereeGas, input: '0x', expectedContract: null, expectedEvent: null
    },
    {
      name: 'tokenDeploy', walletRole: 'organizer', from: context.participants.organizer,
      to: null, nonce: organizerNonce + 1n, value: 0n, gasLimit: GAS_LIMITS.tokenDeploy,
      input: tokenArtifact.bytecode, expectedContract: tokenAddress, expectedEvent: null
    },
    {
      name: 'vaultDeploy', walletRole: 'organizer', from: context.participants.organizer,
      to: null, nonce: organizerNonce + 2n, value: 0n, gasLimit: GAS_LIMITS.vaultDeploy,
      input: vaultInitCode, expectedContract: vaultAddress, expectedEvent: null
    },
    {
      name: 'mint', walletRole: 'organizer', from: context.participants.organizer,
      to: tokenAddress, nonce: organizerNonce + 3n, value: 0n, gasLimit: GAS_LIMITS.mint,
      input: await calldata(runner, 'mint(address,uint256)', [context.participants.organizer, feeUnits]),
      expectedContract: null,
      expectedEvent: {
        address: tokenAddress,
        topics: [topics.transfer, addressTopic('0x0000000000000000000000000000000000000000'), addressTopic(context.participants.organizer)],
        data: uint256Data(feeUnits)
      }
    },
    {
      name: 'approve', walletRole: 'organizer', from: context.participants.organizer,
      to: tokenAddress, nonce: organizerNonce + 4n, value: 0n, gasLimit: GAS_LIMITS.approve,
      input: await calldata(runner, 'approve(address,uint256)', [vaultAddress, feeUnits]),
      expectedContract: null,
      expectedEvent: {
        address: tokenAddress,
        topics: [topics.approval, addressTopic(context.participants.organizer), addressTopic(vaultAddress)],
        data: uint256Data(feeUnits)
      }
    },
    {
      name: 'fund', walletRole: 'organizer', from: context.participants.organizer,
      to: vaultAddress, nonce: organizerNonce + 5n, value: 0n, gasLimit: GAS_LIMITS.fund,
      input: await calldata(runner, 'fund()'), expectedContract: null,
      expectedEvent: {
        address: vaultAddress,
        topics: [topics.funded, fixtureId, addressTopic(context.participants.organizer)],
        data: uint256Data(feeUnits)
      }
    },
    {
      name: 'proposeReport', walletRole: 'referee', from: context.participants.referee,
      to: vaultAddress, nonce: refereeNonce, value: 0n, gasLimit: GAS_LIMITS.proposeReport,
      input: await calldata(runner, 'proposeReport(bytes32)', [reportHash]), expectedContract: null,
      expectedEvent: {
        address: vaultAddress,
        topics: [topics.report, fixtureId, reportHash, addressTopic(context.participants.referee)],
        data: '0x'
      }
    },
    {
      name: 'settle', walletRole: 'organizer', from: context.participants.organizer,
      to: vaultAddress, nonce: organizerNonce + 6n, value: 0n, gasLimit: GAS_LIMITS.settle,
      input: await calldata(runner, 'settle((bytes32,uint256,uint256,bytes),(bytes32,uint256,uint256,bytes))', [
        `(${reportHash},0,${approvalDeadline},${homeSignature})`,
        `(${reportHash},0,${approvalDeadline},${awaySignature})`
      ]), expectedContract: null,
      expectedEvent: {
        address: vaultAddress,
        topics: [topics.settled, fixtureId, reportHash, addressTopic(context.participants.referee)],
        data: uint256Data(feeUnits)
      }
    }
  ]
  const steps = []
  for (const definition of definitions) steps.push(await signedTransaction(runner, context, definition))
  invariant(new Set(steps.map((step) => normalizedHex(step.hash))).size === STEP_ORDER.length, 'DUPLICATE_TRANSACTION_HASH')

  const journal = {
    schemaVersion: 2,
    status: 'prepared',
    createdAt: new Date().toISOString(),
    network: {
      chainId: Number(SEPOLIA_CHAIN_ID),
      genesisHash: SEPOLIA_GENESIS_HASH,
      primaryHost: context.primary.host,
      verificationHost: context.verification.host
    },
    feePolicy: {
      maxFeePerGas: String(context.maxFeePerGas),
      maxPriorityFeePerGas: String(context.maxPriorityFeePerGas),
      worstCaseBatchCost: String(context.worstCaseBatchCost)
    },
    build: {
      tokenArtifactSha256: tokenArtifact.sha256,
      vaultArtifactSha256: vaultArtifact.sha256,
      tokenCreationCodeHash: await runner.run('cast', ['keccak', tokenArtifact.bytecode]),
      vaultCreationCodeHash: await runner.run('cast', ['keccak', vaultInitCode])
    },
    participants: context.participants,
    contracts: { tokenAddress, vaultAddress },
    fixture: {
      fixtureId,
      fixtureConfigHash,
      reportHash,
      feeUnits: String(feeUnits),
      disputeDeadline: String(disputeDeadline),
      resolutionDeadline: String(resolutionDeadline),
      approvalDeadline: String(approvalDeadline)
    },
    steps,
    finalizedAnchor: null,
    outputPath: context.outputPath
  }
  await atomicWriteJson(context.statePath, journal)
  return journal
}

async function validateJournal(runner, context, journal) {
  invariant(journal?.schemaVersion === 2 && ['prepared', 'broadcasting', 'complete'].includes(journal.status), 'INVALID_JOURNAL')
  invariant(journal.network?.chainId === Number(SEPOLIA_CHAIN_ID), 'JOURNAL_CHAIN_MISMATCH')
  invariant(normalizedHex(journal.network?.genesisHash) === SEPOLIA_GENESIS_HASH, 'JOURNAL_GENESIS_MISMATCH')
  invariant(journal.network?.primaryHost === context.primary.host && journal.network?.verificationHost === context.verification.host, 'JOURNAL_RPC_MISMATCH')
  invariant(JSON.stringify(journal.participants) === JSON.stringify(context.participants), 'JOURNAL_PARTICIPANT_MISMATCH')
  invariant(journal.outputPath === context.outputPath, 'JOURNAL_OUTPUT_PATH_MISMATCH')
  invariant(quantity(journal.feePolicy?.maxFeePerGas) === context.maxFeePerGas, 'JOURNAL_MAX_FEE_MISMATCH')
  invariant(quantity(journal.feePolicy?.maxPriorityFeePerGas) === context.maxPriorityFeePerGas, 'JOURNAL_PRIORITY_FEE_MISMATCH')
  invariant(Array.isArray(journal.steps) && journal.steps.length === STEP_ORDER.length, 'JOURNAL_STEP_COUNT_MISMATCH')
  invariant(journal.steps.every((step, index) => step.name === STEP_ORDER[index]), 'JOURNAL_STEP_ORDER_MISMATCH')
  invariant(new Set(journal.steps.map((step) => normalizedHex(step.hash))).size === STEP_ORDER.length, 'DUPLICATE_TRANSACTION_HASH')
  await runner.run('forge', ['build'], { cwd: join(context.rootReal, 'contracts') })
  const tokenArtifact = await artifactData(join(context.rootReal, 'contracts', 'out', 'MockUSDT.sol', 'MockUSDT.json'))
  const vaultArtifact = await artifactData(join(context.rootReal, 'contracts', 'out', 'MatchVault.sol', 'MatchVault.json'))
  assertBuildBinding(journal, tokenArtifact, vaultArtifact)
  for (const step of journal.steps) {
    invariant(signedTransactionHash(step.rawTx, step.name) === step.hash, `JOURNAL_RAW_HASH_MISMATCH:${step.name}`)
    validateTransactionEvidence(step, await decodeSignedTransaction(step.rawTx, step.name))
    if (step.receipt !== null) validateReceiptEvidence(step, step.receipt)
  }
}

async function fetchTransaction(runner, hash, rpcUrl) {
  const output = await runner.tryRun('cast', ['rpc', 'eth_getTransactionByHash', hash, '--rpc-url', rpcUrl])
  return output === null || output === 'null' ? null : json(output)
}

async function fetchReceipt(runner, hash, rpcUrl) {
  const output = await runner.tryRun('cast', ['rpc', 'eth_getTransactionReceipt', hash, '--rpc-url', rpcUrl])
  return output === null || output === 'null' ? null : json(output)
}

async function strictFetchTransaction(runner, hash, rpcUrl) {
  const output = await runner.run('cast', ['rpc', 'eth_getTransactionByHash', hash, '--rpc-url', rpcUrl])
  return output === 'null' ? null : json(output)
}

async function strictFetchReceipt(runner, hash, rpcUrl) {
  const output = await runner.run('cast', ['rpc', 'eth_getTransactionReceipt', hash, '--rpc-url', rpcUrl])
  return output === 'null' ? null : json(output)
}

export function assertDeadlineHeadroomAt(timestamp, journal, headroomSeconds) {
  const required = quantity(timestamp) + quantity(headroomSeconds)
  invariant(required < quantity(journal.fixture?.approvalDeadline), 'APPROVAL_DEADLINE_HEADROOM_EXHAUSTED')
  invariant(required < quantity(journal.fixture?.disputeDeadline), 'DISPUTE_DEADLINE_HEADROOM_EXHAUSTED')
}

async function assertLiveDeadlineHeadroom(runner, context, journal) {
  const primary = json(await runner.run('cast', ['block', 'latest', '--rpc-url', context.primary.url, '--json']))
  const verification = json(await runner.run('cast', ['block', 'latest', '--rpc-url', context.verification.url, '--json']))
  const timestamp = quantity(primary.timestamp) > quantity(verification.timestamp)
    ? quantity(primary.timestamp)
    : quantity(verification.timestamp)
  assertDeadlineHeadroomAt(timestamp, journal, context.deadlineHeadroomSeconds)
}

async function journalHasChainActivity(runner, context, journal) {
  for (const step of journal.steps) {
    for (const rpcUrl of [context.primary.url, context.verification.url]) {
      if (await strictFetchTransaction(runner, step.hash, rpcUrl) !== null) return true
      if (await strictFetchReceipt(runner, step.hash, rpcUrl) !== null) return true
    }
  }
  return false
}

async function waitForReceipt(runner, step, rpcUrl, attempts = 60, delayMs = 4_000, sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const receipt = await fetchReceipt(runner, step.hash, rpcUrl)
    if (receipt !== null) return receipt
    await sleep(delayMs)
  }
  throw new Error(`RECEIPT_TIMEOUT:${step.name}`)
}

async function publishRawTransaction(rpcUrl, rawTx) {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [rawTx] }),
    redirect: 'error',
    signal: AbortSignal.timeout(45_000)
  })
  invariant(response.ok, `RPC_PUBLISH_HTTP_${response.status}`)
  const payload = await response.json()
  invariant(payload?.error === undefined, `RPC_PUBLISH_FAILED:${payload?.error?.code ?? 'UNKNOWN'}`)
  invariant(typeof payload?.result === 'string' && /^0x[0-9a-fA-F]{64}$/.test(payload.result), 'RPC_PUBLISH_RESULT_INVALID')
  return payload.result
}

export async function broadcastPreparedSteps({
  runner,
  context,
  journal,
  persist,
  sleep,
  publishRaw = publishRawTransaction,
  checkHeadroom = assertLiveDeadlineHeadroom,
  checkFunding = assertCanonicalFunding
}) {
  await checkHeadroom(runner, context, journal)
  await checkFunding(runner, context, journal)
  journal.status = 'broadcasting'
  await persist(journal)
  for (const step of journal.steps) {
    await checkHeadroom(runner, context, journal)
    let transaction = await fetchTransaction(runner, step.hash, context.primary.url)
    if (transaction === null) {
      try {
        const publishedHash = await publishRaw(context.primary.url, step.rawTx)
        invariant(normalizedHex(publishedHash) === normalizedHex(step.hash), `PUBLISH_HASH_MISMATCH:${step.name}`)
      } catch (error) {
        transaction = await fetchTransaction(runner, step.hash, context.primary.url)
        if (transaction === null) throw error
      }
      transaction ??= await fetchTransaction(runner, step.hash, context.primary.url)
    }
    invariant(transaction !== null, `PUBLISHED_TRANSACTION_NOT_FOUND:${step.name}`)
    validateTransactionEvidence(step, transaction)
    const receipt = await waitForReceipt(runner, step, context.primary.url, 60, 4_000, sleep)
    validateReceiptEvidence(step, receipt)
    step.receipt = receipt
    await persist(journal)
  }
  return journal
}

async function finalizedAnchor(runner, context, minimumBlock, sleep) {
  for (let attempt = 0; attempt < context.finalizeAttempts; attempt += 1) {
    const primaryFinalized = json(await runner.run('cast', ['block', 'finalized', '--rpc-url', context.primary.url, '--json']))
    const verificationFinalized = json(await runner.run('cast', ['block', 'finalized', '--rpc-url', context.verification.url, '--json']))
    const height = quantity(primaryFinalized.number) < quantity(verificationFinalized.number)
      ? quantity(primaryFinalized.number)
      : quantity(verificationFinalized.number)
    if (height >= minimumBlock) {
      const primary = json(await runner.run('cast', ['block', String(height), '--rpc-url', context.primary.url, '--json']))
      const verification = json(await runner.run('cast', ['block', String(height), '--rpc-url', context.verification.url, '--json']))
      assertFinalizedBlockAgreement(primary, verification)
      return { number: String(height), hash: primary.hash }
    }
    await sleep(context.finalizeDelayMs)
  }
  throw new Error('FINALIZATION_TIMEOUT')
}

async function callAt(runner, rpcUrl, block, address, signature, args = []) {
  const output = await runner.run('cast', ['call', address, signature, ...args.map(String), '--block', String(block), '--rpc-url', rpcUrl])
  return output.trim().split(/\s+/)[0]
}

async function callAtBoth(runner, context, anchor, address, signature, args = []) {
  const primary = await callAt(runner, context.primary.url, anchor.number, address, signature, args)
  const verification = await callAt(runner, context.verification.url, anchor.number, address, signature, args)
  invariant(primary.toLowerCase() === verification.toLowerCase(), `STATE_RPC_DISAGREEMENT:${signature}`)
  return primary
}

async function verifyFinalizedEvidence(runner, context, journal, sleep) {
  const highestReceiptBlock = journal.steps.reduce((maximum, step) => {
    invariant(step.receipt !== null, `MISSING_RECEIPT:${step.name}`)
    const block = quantity(step.receipt.blockNumber)
    return block > maximum ? block : maximum
  }, 0n)
  const anchor = await finalizedAnchor(runner, context, highestReceiptBlock, sleep)
  for (const step of journal.steps) {
    const primaryTransaction = await fetchTransaction(runner, step.hash, context.primary.url)
    const verificationTransaction = await fetchTransaction(runner, step.hash, context.verification.url)
    invariant(primaryTransaction !== null && verificationTransaction !== null, `FINALIZED_TRANSACTION_MISSING:${step.name}`)
    validateTransactionEvidence(step, primaryTransaction)
    validateTransactionEvidence(step, verificationTransaction)
    const primaryReceipt = await fetchReceipt(runner, step.hash, context.primary.url)
    const verificationReceipt = await fetchReceipt(runner, step.hash, context.verification.url)
    invariant(primaryReceipt !== null && verificationReceipt !== null, `FINALIZED_RECEIPT_MISSING:${step.name}`)
    validateReceiptEvidence(step, primaryReceipt)
    validateReceiptEvidence(step, verificationReceipt)
    invariant(receiptsAgree(primaryReceipt, verificationReceipt), `RECEIPT_DISAGREEMENT_BETWEEN_RPC_HOSTS:${step.name}`)
    invariant(quantity(primaryReceipt.blockNumber) <= quantity(anchor.number), `RECEIPT_NOT_FINALIZED:${step.name}`)
    const primaryBlock = json(await runner.run('cast', ['block', String(quantity(primaryReceipt.blockNumber)), '--rpc-url', context.primary.url, '--json']))
    const verificationBlock = json(await runner.run('cast', ['block', String(quantity(primaryReceipt.blockNumber)), '--rpc-url', context.verification.url, '--json']))
    invariant(normalizedHex(primaryBlock.hash) === normalizedHex(primaryReceipt.blockHash), `PRIMARY_BLOCK_BINDING_MISMATCH:${step.name}`)
    invariant(normalizedHex(verificationBlock.hash) === normalizedHex(primaryReceipt.blockHash), `VERIFICATION_BLOCK_BINDING_MISMATCH:${step.name}`)
    step.receipt = primaryReceipt
  }

  const { tokenAddress, vaultAddress } = journal.contracts
  const expected = {
    funded: 'true', disputed: 'false', settled: 'true', refunded: 'false',
    token: normalizedAddress(tokenAddress), organizer: normalizedAddress(journal.participants.organizer),
    referee: normalizedAddress(journal.participants.referee), homeCaptain: normalizedAddress(journal.participants.homeCaptain),
    awayCaptain: normalizedAddress(journal.participants.awayCaptain), fixtureId: normalizedHex(journal.fixture.fixtureId),
    fixtureConfigHash: normalizedHex(journal.fixture.fixtureConfigHash), fee: journal.fixture.feeUnits,
    disputeDeadline: journal.fixture.disputeDeadline, resolutionDeadline: journal.fixture.resolutionDeadline,
    refereeTokenBalance: journal.fixture.feeUnits, vaultTokenBalance: '0'
  }
  const state = {
    funded: await callAtBoth(runner, context, anchor, vaultAddress, 'funded()(bool)'),
    disputed: await callAtBoth(runner, context, anchor, vaultAddress, 'disputed()(bool)'),
    settled: await callAtBoth(runner, context, anchor, vaultAddress, 'settled()(bool)'),
    refunded: await callAtBoth(runner, context, anchor, vaultAddress, 'refunded()(bool)'),
    token: await callAtBoth(runner, context, anchor, vaultAddress, 'token()(address)'),
    organizer: await callAtBoth(runner, context, anchor, vaultAddress, 'organizer()(address)'),
    referee: await callAtBoth(runner, context, anchor, vaultAddress, 'referee()(address)'),
    homeCaptain: await callAtBoth(runner, context, anchor, vaultAddress, 'homeCaptain()(address)'),
    awayCaptain: await callAtBoth(runner, context, anchor, vaultAddress, 'awayCaptain()(address)'),
    fixtureId: await callAtBoth(runner, context, anchor, vaultAddress, 'fixtureId()(bytes32)'),
    fixtureConfigHash: await callAtBoth(runner, context, anchor, vaultAddress, 'fixtureConfigHash()(bytes32)'),
    fee: await callAtBoth(runner, context, anchor, vaultAddress, 'fee()(uint256)'),
    disputeDeadline: await callAtBoth(runner, context, anchor, vaultAddress, 'disputeDeadline()(uint256)'),
    resolutionDeadline: await callAtBoth(runner, context, anchor, vaultAddress, 'resolutionDeadline()(uint256)'),
    refereeTokenBalance: await callAtBoth(runner, context, anchor, tokenAddress, 'balanceOf(address)(uint256)', [journal.participants.referee]),
    vaultTokenBalance: await callAtBoth(runner, context, anchor, tokenAddress, 'balanceOf(address)(uint256)', [vaultAddress])
  }
  for (const [name, value] of Object.entries(expected)) {
    const actual = ['token', 'organizer', 'referee', 'homeCaptain', 'awayCaptain'].includes(name)
      ? normalizedAddress(state[name])
      : ['fixtureId', 'fixtureConfigHash'].includes(name)
        ? normalizedHex(state[name])
        : String(state[name])
    invariant(actual === value, `FINAL_STATE_MISMATCH:${name}`)
  }
  const primaryRuntime = await runner.run('cast', ['code', vaultAddress, '--block', anchor.number, '--rpc-url', context.primary.url])
  const verificationRuntime = await runner.run('cast', ['code', vaultAddress, '--block', anchor.number, '--rpc-url', context.verification.url])
  assertRuntimeCodeAgreement(primaryRuntime, verificationRuntime)
  return { anchor, state, runtimeCodeHash: await runner.run('cast', ['keccak', primaryRuntime]) }
}

function receiptSummary(receipt) {
  return {
    transactionHash: receipt.transactionHash,
    status: receipt.status,
    blockHash: receipt.blockHash,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed,
    from: receipt.from,
    to: receipt.to,
    contractAddress: receipt.contractAddress,
    verifiedByDistinctRpcHosts: true,
    explorerUrl: `https://sepolia.etherscan.io/tx/${receipt.transactionHash}`
  }
}

async function writeEvidence(context, journal, finalized) {
  const transactions = Object.fromEntries(journal.steps.map((step) => [step.name, {
    ...receiptSummary(step.receipt),
    nonce: step.nonce,
    value: step.value,
    inputSha256: sha256(Buffer.from(step.input.slice(2), 'hex'))
  }]))
  const evidence = {
    schemaVersion: 2,
    provenance: 'public-sepolia',
    isPublicTestnet: true,
    generatedAt: new Date().toISOString(),
    chainId: Number(SEPOLIA_CHAIN_ID),
    genesisHash: SEPOLIA_GENESIS_HASH,
    finalizedAnchor: finalized.anchor,
    rpcEvidence: {
      primaryHost: context.primary.host,
      verificationHost: context.verification.host,
      distinctHostCount: 2,
      providerIndependenceClaimed: false
    },
    feePolicy: journal.feePolicy,
    buildBinding: journal.build,
    contracts: {
      ...journal.contracts,
      runtimeCodeHash: finalized.runtimeCodeHash,
      tokenExplorerUrl: `https://sepolia.etherscan.io/address/${journal.contracts.tokenAddress}`,
      vaultExplorerUrl: `https://sepolia.etherscan.io/address/${journal.contracts.vaultAddress}`
    },
    participants: journal.participants,
    fixture: journal.fixture,
    transactions,
    finalState: finalized.state
  }
  await mkdir(dirname(context.outputPath), { recursive: true })
  await atomicWriteJson(context.outputPath, evidence)
  const evidenceContents = await readFile(context.outputPath)
  journal.finalizedAnchor = finalized.anchor
  journal.evidence = {
    path: context.outputPath,
    sha256: sha256(evidenceContents)
  }
  journal.status = 'complete'
  journal.completedAt = evidence.generatedAt
  await atomicWriteJson(context.statePath, journal)
  return evidence
}

export async function validateCompleteEvidence(context, journal) {
  invariant(journal.status === 'complete', 'JOURNAL_NOT_COMPLETE')
  invariant(journal.evidence?.path === context.outputPath, 'COMPLETE_EVIDENCE_PATH_MISMATCH')
  let contents
  try {
    contents = await readFile(context.outputPath)
  } catch {
    throw new Error('COMPLETE_EVIDENCE_MISSING')
  }
  invariant(sha256(contents) === journal.evidence?.sha256, 'COMPLETE_EVIDENCE_DIGEST_MISMATCH')
  const evidence = JSON.parse(contents.toString('utf8'))
  invariant(evidence.provenance === 'public-sepolia' && evidence.isPublicTestnet === true, 'COMPLETE_EVIDENCE_PROVENANCE_MISMATCH')
  invariant(evidence.chainId === Number(SEPOLIA_CHAIN_ID) && normalizedHex(evidence.genesisHash) === SEPOLIA_GENESIS_HASH, 'COMPLETE_EVIDENCE_NETWORK_MISMATCH')
  invariant(normalizedAddress(evidence.contracts?.vaultAddress) === normalizedAddress(journal.contracts?.vaultAddress), 'COMPLETE_EVIDENCE_VAULT_MISMATCH')
  invariant(normalizedHex(evidence.finalizedAnchor?.hash) === normalizedHex(journal.finalizedAnchor?.hash), 'COMPLETE_EVIDENCE_ANCHOR_MISMATCH')
  return evidence
}

export async function withDeploymentLock(secureRoot, action) {
  const release = await lockfile.lock(secureRoot, {
    lockfilePath: `${secureRoot}/sepolia-deploy.lock`,
    realpath: true,
    stale: 60_000,
    retries: 0
  })
  try {
    return await action()
  } finally {
    await release()
  }
}

export async function runSepoliaGoldenFlow({ runner = new CommandRunner(), environment = process.env, sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)) } = {}) {
  const context = await runPreflight({ runner, environment })
  if (context.preflightOnly) {
    return {
      status: 'preflight',
      organizer: context.participants.organizer,
      worstCaseBatchCost: String(context.worstCaseBatchCost),
      requiredBalances: Object.fromEntries(Object.entries(context.requiredBalances).map(([name, value]) => [name, String(value)]))
    }
  }
  return withDeploymentLock(context.secureRootReal, async () => {
    let journal = await readJsonIfPresent(context.statePath)
    if (journal === null) journal = await prepareJournal(runner, context)
    await validateJournal(runner, context, journal)
    if (journal.status === 'complete') {
      await validateCompleteEvidence(context, journal)
      return { status: 'complete', outputPath: journal.outputPath, journal }
    }
    try {
      await assertLiveDeadlineHeadroom(runner, context, journal)
    } catch (error) {
      if (journal.status !== 'prepared' || !context.reprepareStale) throw error
      invariant(!await journalHasChainActivity(runner, context, journal), 'STALE_JOURNAL_HAS_CHAIN_ACTIVITY')
      const archived = `${context.statePath}.stale-${new Date().toISOString().replace(/[:.]/g, '-')}`
      await rename(context.statePath, archived)
      journal = await prepareJournal(runner, context)
      await validateJournal(runner, context, journal)
      await assertLiveDeadlineHeadroom(runner, context, journal)
    }
    if (context.prepareOnly) return { status: 'prepared', outputPath: context.statePath, journal }
    journal = await broadcastPreparedSteps({
      runner,
      context,
      journal,
      persist: async (value) => atomicWriteJson(context.statePath, value),
      sleep
    })
    const finalized = await verifyFinalizedEvidence(runner, context, journal, sleep)
    await writeEvidence(context, journal, finalized)
    return { status: 'complete', outputPath: context.outputPath, journal }
  })
}

async function main() {
  try {
    const result = await runSepoliaGoldenFlow()
    if (result.status === 'preflight') {
      process.stdout.write(
        `Sepolia preflight passed for organizer ${result.organizer}; ` +
        `organizer requirement ${result.requiredBalances.organizer} wei, ` +
        `referee requirement ${result.requiredBalances.referee} wei, ` +
        `planned referee funding ${result.requiredBalances.plannedRefereeIncoming} wei, ` +
        `batch ceiling ${result.worstCaseBatchCost} wei.\n`
      )
    } else {
      process.stdout.write(`${result.outputPath}\n`)
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main()

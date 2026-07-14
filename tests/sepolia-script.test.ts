import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertBuildBinding,
  assertDeadlineHeadroomAt,
  assertFinalizedBlockAgreement,
  assertRuntimeCodeAgreement,
  atomicWriteJson,
  broadcastPreparedSteps,
  buildTypedApproval,
  CommandRunner,
  decodeSignedTransaction,
  runPreflight,
  receiptsAgree,
  sanitizeCommandEnv,
  validateReceiptEvidence,
  validateCompleteEvidence,
  validateSecureLayout,
  validateTransactionEvidence,
  withDeploymentLock
} from '../scripts/sepolia-golden-flow.mjs'
import type { PreparedJournal } from '../scripts/sepolia-golden-flow.mjs'

const GENESIS = '0x25a5cc106eea7138acab33231d7160d69cb777ee0c2c553fcddf5138993e6dd9'
const ADDRESSES = {
  organizer: '0x0000000000000000000000000000000000000001',
  referee: '0x0000000000000000000000000000000000000002',
  'home-captain': '0x0000000000000000000000000000000000000003',
  'away-captain': '0x0000000000000000000000000000000000000004'
}
const temporaryPaths: string[] = []

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function secureFixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'matchseal-sepolia-test-')))
  temporaryPaths.push(base)
  const rootDir = join(base, 'repo')
  const secureRoot = join(base, 'secure')
  const keystoreDir = join(secureRoot, 'keystores')
  const passwordFile = join(secureRoot, 'keystore.password')
  const statePath = join(secureRoot, 'sepolia-run.json')
  const outputPath = join(rootDir, 'artifacts', 'sepolia-golden-flow.json')
  await mkdir(join(rootDir, 'artifacts'), { recursive: true })
  await mkdir(keystoreDir, { recursive: true, mode: 0o700 })
  await chmod(secureRoot, 0o700)
  await chmod(keystoreDir, 0o700)
  await writeFile(passwordFile, 'test-only-password\n', { mode: 0o600 })
  for (const name of Object.keys(ADDRESSES)) {
    await writeFile(join(keystoreDir, name), '{}\n', { mode: 0o600 })
  }
  return { rootDir, secureRoot, keystoreDir, passwordFile, statePath, outputPath }
}

describe('Sepolia deployment safety', () => {
  it('clears every inherited Foundry transaction override', () => {
    const privateKeyEnvironmentName = ['ETH', 'PRIVATE', 'KEY'].join('_')
    const clean = sanitizeCommandEnv({
      PATH: '/bin',
      CAST_ASYNC: '1',
      ETH_GAS_LIMIT: '1',
      ETH_GAS_PRICE: '999999999999',
      [privateKeyEnvironmentName]: 'not-a-real-key',
      ETH_RPC_URL: 'https://wrong.example'
    })

    expect(clean).toEqual({ PATH: '/bin' })
  })

  it('redacts signed payloads from child-process errors', async () => {
    const signedPayload = `0x02${'ab'.repeat(64)}`
    const runner = new CommandRunner(process.env)
    let message = ''
    try {
      await runner.run('/usr/bin/false', [signedPayload])
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toBe('COMMAND_FAILED:/usr/bin/false')
    expect(message).not.toContain(signedPayload)
  })

  it('redacts malformed signed payloads from viem decode errors', async () => {
    const signedPayload = `0x02${'deadbeef'.repeat(16)}`
    let message = ''
    try {
      await decodeSignedTransaction(signedPayload, 'test-step')
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }

    expect(message).toBe('SIGNED_TRANSACTION_DECODE_FAILED:test-step')
    expect(message).not.toContain(signedPayload)
  })

  it('rejects signing material stored anywhere inside the repository', async () => {
    const fixture = await secureFixture()
    const inRepo = join(fixture.rootDir, 'secrets')
    await mkdir(join(inRepo, 'keystores'), { recursive: true, mode: 0o700 })
    await chmod(inRepo, 0o700)
    await writeFile(join(inRepo, 'keystore.password'), 'password\n', { mode: 0o600 })
    for (const name of Object.keys(ADDRESSES)) {
      await writeFile(join(inRepo, 'keystores', name), '{}\n', { mode: 0o600 })
    }

    await expect(validateSecureLayout({
      rootDir: fixture.rootDir,
      secureRoot: inRepo,
      keystoreDir: join(inRepo, 'keystores'),
      passwordFile: join(inRepo, 'keystore.password'),
      statePath: join(inRepo, 'sepolia-run.json'),
      outputPath: fixture.outputPath
    })).rejects.toThrow('SECURE_ROOT_INSIDE_REPOSITORY')
  })

  it('prevents evidence output from aliasing the secure wallet area', async () => {
    const fixture = await secureFixture()
    await expect(validateSecureLayout({
      rootDir: fixture.rootDir,
      secureRoot: fixture.secureRoot,
      keystoreDir: fixture.keystoreDir,
      passwordFile: fixture.passwordFile,
      statePath: fixture.statePath,
      outputPath: fixture.passwordFile
    })).rejects.toThrow('OUTPUT_INSIDE_SECURE_ROOT')
  })

  it('executes preflight against stubbed RPC commands without signing or broadcasting', async () => {
    const fixture = await secureFixture()
    const calls: Array<{ command: string; args: string[] }> = []
    const runner = {
      async run(command: string, args: string[]) {
        calls.push({ command, args })
        if (args[0] === 'chain-id') return '11155111'
        if (args[0] === 'block' && args[1] === '0') return JSON.stringify({ hash: GENESIS })
        if (args[0] === 'block' && args[1] === 'latest') {
          return JSON.stringify({ number: '0x10', hash: `0x${'ab'.repeat(32)}` })
        }
        if (args[0] === 'block' && args[1] === '16') {
          return JSON.stringify({ number: '0x10', hash: `0x${'ab'.repeat(32)}` })
        }
        if (args[0] === 'wallet' && args[1] === 'address') {
          const keystore = args[args.indexOf('--keystore') + 1]
          if (keystore === undefined) throw new Error('Missing keystore path')
          return ADDRESSES[keystore.split('/').pop() as keyof typeof ADDRESSES]
        }
        if (args[0] === 'gas-price') return '5000000000'
        if (args[0] === 'balance') return '1000000000000000000'
        throw new Error(`Unexpected command: ${command} ${args.join(' ')}`)
      }
    }
    const context = await runPreflight({
      runner,
      environment: {
        MATCHSEAL_ROOT_DIR: fixture.rootDir,
        MATCHSEAL_SECURE_ROOT: fixture.secureRoot,
        MATCHSEAL_KEYSTORE_DIR: fixture.keystoreDir,
        MATCHSEAL_PASSWORD_FILE: fixture.passwordFile,
        MATCHSEAL_SEPOLIA_STATE: fixture.statePath,
        MATCHSEAL_SEPOLIA_OUTPUT: fixture.outputPath,
        MATCHSEAL_SEPOLIA_RPC_URL: 'https://primary.example',
        MATCHSEAL_SEPOLIA_VERIFICATION_RPC_URL: 'https://verification.example',
        MATCHSEAL_PREFLIGHT_ONLY: '1'
      }
    })

    expect(context.participants.organizer).toBe(ADDRESSES.organizer)
    const balanceCalls = calls.filter(({ args }) => args[0] === 'balance')
    expect(balanceCalls).toHaveLength(4)
    expect(balanceCalls.every(({ args }) => args.includes('--block') && args.includes('16'))).toBe(true)
    expect(new Set(balanceCalls.map(({ args }) => args[args.indexOf('--rpc-url') + 1]))).toEqual(
      new Set(['https://primary.example', 'https://verification.example'])
    )
    expect(calls.some(({ command, args }) => command === 'forge' || args.includes('mktx') || args.includes('publish'))).toBe(false)
  })

  it('rejects signer balance disagreement between RPC hosts at one canonical block', async () => {
    const fixture = await secureFixture()
    const runner = {
      async run(_command: string, args: string[]) {
        if (args[0] === 'chain-id') return '11155111'
        if (args[0] === 'block' && args[1] === '0') return JSON.stringify({ hash: GENESIS })
        if (args[0] === 'block' && args[1] === 'latest') {
          return JSON.stringify({ number: '0x10', hash: `0x${'ab'.repeat(32)}` })
        }
        if (args[0] === 'block' && args[1] === '16') {
          return JSON.stringify({ number: '0x10', hash: `0x${'ab'.repeat(32)}` })
        }
        if (args[0] === 'wallet' && args[1] === 'address') {
          const keystore = args[args.indexOf('--keystore') + 1]
          if (keystore === undefined) throw new Error('Missing keystore path')
          return ADDRESSES[keystore.split('/').pop() as keyof typeof ADDRESSES]
        }
        if (args[0] === 'gas-price') return '5000000000'
        if (args[0] === 'balance') {
          return args.includes('https://primary.example') ? '1000000000000000000' : '999999999999999999'
        }
        throw new Error(`Unexpected command: ${args.join(' ')}`)
      }
    }

    await expect(runPreflight({
      runner,
      environment: {
        MATCHSEAL_ROOT_DIR: fixture.rootDir,
        MATCHSEAL_SECURE_ROOT: fixture.secureRoot,
        MATCHSEAL_KEYSTORE_DIR: fixture.keystoreDir,
        MATCHSEAL_PASSWORD_FILE: fixture.passwordFile,
        MATCHSEAL_SEPOLIA_STATE: fixture.statePath,
        MATCHSEAL_SEPOLIA_OUTPUT: fixture.outputPath,
        MATCHSEAL_SEPOLIA_RPC_URL: 'https://primary.example',
        MATCHSEAL_SEPOLIA_VERIFICATION_RPC_URL: 'https://verification.example',
        MATCHSEAL_PREFLIGHT_ONLY: '1'
      }
    })).rejects.toThrow(`BALANCE_RPC_DISAGREEMENT:${ADDRESSES.organizer}`)
  })

  it('binds captain signatures to the exact MatchVault EIP-712 domain and message', () => {
    const approval = buildTypedApproval({
      vaultAddress: ADDRESSES.organizer,
      fixtureId: `0x${'11'.repeat(32)}`,
      reportHash: `0x${'22'.repeat(32)}`,
      action: `0x${'33'.repeat(32)}`,
      deadline: 2_000_000_000
    })

    expect(approval.domain).toEqual({
      name: 'MatchSeal MatchVault',
      version: '1',
      chainId: 11_155_111,
      verifyingContract: ADDRESSES.organizer
    })
    expect(approval.primaryType).toBe('MatchApproval')
    expect(approval.message.nonce).toBe(0)
    expect(approval.message.deadline).toBe(2_000_000_000)
  })

  it('rejects mislabeled calldata and missing semantic events', () => {
    const step = {
      name: 'fund',
      from: ADDRESSES.organizer,
      to: ADDRESSES.referee,
      nonce: '3',
      value: '0',
      gasLimit: '160000',
      maxFeePerGas: '10000000000',
      maxPriorityFeePerGas: '1000000000',
      input: '0xb60d4288',
      hash: `0x${'44'.repeat(32)}`,
      expectedContract: null,
      expectedEvent: {
        address: ADDRESSES.referee,
        topics: [`0x${'55'.repeat(32)}`, `0x${'66'.repeat(32)}`],
        data: `0x${'00'.repeat(31)}01`
      }
    }
    const transaction = {
      hash: step.hash,
      from: step.from,
      to: step.to,
      nonce: '0x3',
      value: '0x0',
      chainId: '0xaa36a7',
      gas: '0x27100',
      maxFeePerGas: '0x2540be400',
      maxPriorityFeePerGas: '0x3b9aca00',
      input: step.input
    }
    const receipt = {
      status: '0x1',
      transactionHash: step.hash,
      from: step.from,
      to: step.to,
      contractAddress: null,
      blockHash: `0x${'67'.repeat(32)}`,
      blockNumber: '0x10',
      logs: []
    }

    expect(() => validateTransactionEvidence(step, transaction)).not.toThrow()
    expect(() => validateTransactionEvidence(step, { ...transaction, input: '0x095ea7b3' })).toThrow('TRANSACTION_SEMANTICS_MISMATCH:fund')
    expect(() => validateReceiptEvidence(step, receipt)).toThrow('EXPECTED_EVENT_MISSING:fund')
    const exactReceipt = {
      ...receipt,
      logs: [{ address: step.expectedEvent.address, topics: [...step.expectedEvent.topics], data: step.expectedEvent.data }]
    }
    expect(() => validateReceiptEvidence(step, exactReceipt)).not.toThrow()
    expect(() => validateReceiptEvidence(step, {
      ...exactReceipt,
      logs: [{ ...exactReceipt.logs[0], data: `0x${'00'.repeat(32)}` }]
    })).toThrow('EXPECTED_EVENT_MISSING:fund')
    expect(receiptsAgree(exactReceipt, {
      ...exactReceipt,
      logs: [{ ...exactReceipt.logs[0], data: `0x${'00'.repeat(32)}` }]
    })).toBe(false)
  })

  it('resumes a known signed transaction after an ambiguous publish failure without rebroadcasting', async () => {
    const fixture = await secureFixture()
    const step = {
      name: 'refereeGas',
      from: ADDRESSES.organizer,
      to: ADDRESSES.referee,
      nonce: '0',
      value: '1',
      gasLimit: '21000',
      maxFeePerGas: '10000000000',
      maxPriorityFeePerGas: '1000000000',
      input: '0x',
      hash: `0x${'77'.repeat(32)}`,
      rawTx: '0x02abcd',
      expectedContract: null,
      expectedEvent: null,
      receipt: null
    }
    const transaction = {
      hash: step.hash,
      from: step.from,
      to: step.to,
      nonce: '0x0',
      value: '0x1',
      chainId: '0xaa36a7',
      gas: '0x5208',
      maxFeePerGas: '0x2540be400',
      maxPriorityFeePerGas: '0x3b9aca00',
      input: '0x'
    }
    const receipt = {
      status: '0x1',
      transactionHash: step.hash,
      from: step.from,
      to: step.to,
      contractAddress: null,
      blockHash: `0x${'88'.repeat(32)}`,
      blockNumber: '0x20',
      logs: []
    }
    let published = 0
    let networkHasTransaction = false
    let fundingChecked = false
    const firstRunner = {
      async tryRun() { return null },
      async run() { throw new Error('unexpected') }
    }
    const journal: PreparedJournal = { status: 'prepared', steps: [{ ...step }] }
    await atomicWriteJson(fixture.statePath, journal)
    await expect(broadcastPreparedSteps({
      runner: firstRunner,
      context: { primary: { url: 'https://primary.example' } },
      journal,
      persist: async (value) => {
        expect(fundingChecked).toBe(true)
        await atomicWriteJson(fixture.statePath, value)
      },
      sleep: async () => undefined,
      checkHeadroom: async () => undefined,
      checkFunding: async () => { fundingChecked = true },
      publishRaw: async () => {
        published += 1
        networkHasTransaction = true
        throw new Error('simulated response loss')
      }
    })).rejects.toThrow('simulated response loss')
    expect(networkHasTransaction).toBe(true)
    expect(fundingChecked).toBe(true)
    const durableAfterCrash = JSON.parse(await readFile(fixture.statePath, 'utf8')) as PreparedJournal
    expect(durableAfterCrash.status).toBe('broadcasting')
    const recoveredStep = durableAfterCrash.steps[0]
    expect(recoveredStep).toBeDefined()
    expect(recoveredStep?.rawTx).toBe(step.rawTx)
    expect(recoveredStep?.hash).toBe(step.hash)

    const secondRunner = {
      async tryRun(_command: string, args: string[]) {
        if (args[0] === 'rpc' && args[1] === 'eth_getTransactionByHash') return JSON.stringify(transaction)
        if (args[0] === 'rpc' && args[1] === 'eth_getTransactionReceipt') return JSON.stringify(receipt)
        return null
      },
      async run(_command: string, args: string[]) {
        throw new Error(`unexpected command: ${args.join(' ')}`)
      }
    }
    await broadcastPreparedSteps({
      runner: secondRunner,
      context: { primary: { url: 'https://primary.example' } },
      journal: durableAfterCrash,
      persist: async (value) => atomicWriteJson(fixture.statePath, value),
      sleep: async () => undefined,
      checkHeadroom: async () => undefined,
      checkFunding: async () => undefined,
      publishRaw: async () => {
        published += 1
        throw new Error('publish must not run while the known transaction exists')
      }
    })
    expect(published).toBe(1)
    const durableAfterResume = JSON.parse(await readFile(fixture.statePath, 'utf8')) as PreparedJournal
    expect(durableAfterResume.steps[0]?.receipt?.transactionHash).toBe(step.hash)
  })

  it('enforces an exclusive filesystem deployment lock', async () => {
    const fixture = await secureFixture()
    let releaseHold: (() => void) | undefined
    let markEntered: (() => void) | undefined
    const entered = new Promise<void>((resolvePromise) => { markEntered = resolvePromise })
    const hold = new Promise<void>((resolvePromise) => { releaseHold = resolvePromise })
    const first = withDeploymentLock(fixture.secureRoot, async () => {
      markEntered?.()
      await hold
    })
    await entered

    await expect(withDeploymentLock(fixture.secureRoot, async () => undefined)).rejects.toThrow()
    releaseHold?.()
    await first
  })

  it('rejects finalized RPC, runtime, and reviewed-build disagreements', () => {
    const blockHash = `0x${'99'.repeat(32)}`
    expect(() => assertFinalizedBlockAgreement(
      { number: '0x10', hash: blockHash },
      { number: '0x10', hash: blockHash }
    )).not.toThrow()
    expect(() => assertFinalizedBlockAgreement(
      { number: '0x10', hash: blockHash },
      { number: '0x10', hash: `0x${'98'.repeat(32)}` }
    )).toThrow('FINALIZED_ANCHOR_DISAGREEMENT')
    expect(() => assertRuntimeCodeAgreement('0x6000', '0x6001')).toThrow('RUNTIME_CODE_RPC_DISAGREEMENT')

    const buildJournal = {
      build: { tokenArtifactSha256: 'token-sha', vaultArtifactSha256: 'vault-sha' },
      steps: [{}, { input: '0x6000' }, { input: '0x7000abcd' }]
    }
    expect(() => assertBuildBinding(
      buildJournal,
      { bytecode: '0x6000', sha256: 'token-sha' },
      { bytecode: '0x7000', sha256: 'vault-sha' }
    )).not.toThrow()
    expect(() => assertBuildBinding(
      buildJournal,
      { bytecode: '0x6000', sha256: 'changed' },
      { bytecode: '0x7000', sha256: 'vault-sha' }
    )).toThrow('TOKEN_BUILD_CHANGED_AFTER_PREPARATION')
  })

  it('rejects stale deadlines before any irreversible step', () => {
    const journal = {
      fixture: {
        approvalDeadline: '2000',
        disputeDeadline: '3000'
      }
    }
    expect(() => assertDeadlineHeadroomAt('1000', journal, '500')).not.toThrow()
    expect(() => assertDeadlineHeadroomAt('1700', journal, '500')).toThrow('APPROVAL_DEADLINE_HEADROOM_EXHAUSTED')
  })

  it('detects missing or modified completed evidence', async () => {
    const fixture = await secureFixture()
    const evidence = {
      provenance: 'public-sepolia',
      isPublicTestnet: true,
      chainId: 11_155_111,
      genesisHash: GENESIS,
      contracts: { vaultAddress: ADDRESSES.organizer },
      finalizedAnchor: { number: '16', hash: `0x${'aa'.repeat(32)}` }
    }
    await atomicWriteJson(fixture.outputPath, evidence)
    const contents = await readFile(fixture.outputPath)
    const journal = {
      status: 'complete',
      evidence: {
        path: fixture.outputPath,
        sha256: `0x${createHash('sha256').update(contents).digest('hex')}`
      },
      contracts: { vaultAddress: ADDRESSES.organizer },
      finalizedAnchor: evidence.finalizedAnchor
    }
    await expect(validateCompleteEvidence({ outputPath: fixture.outputPath }, journal)).resolves.toEqual(evidence)
    await writeFile(fixture.outputPath, '{}\n', { mode: 0o600 })
    await expect(validateCompleteEvidence({ outputPath: fixture.outputPath }, journal)).rejects.toThrow('COMPLETE_EVIDENCE_DIGEST_MISMATCH')
  })
})

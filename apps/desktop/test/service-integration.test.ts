import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { exportPublicProof, summarizeProof } from '@matchseal/proof'
import { MatchRoom, createLocalP2PTestnet, createSigningIdentity, readInvite } from '@matchseal/p2p'
import { computeFixtureConfigurationHash } from '@matchseal/domain'
import {
  MatchSealWallet,
  encodeVaultAction,
  type MatchSealWalletConfig,
  type PublicReceipt,
  type ReadClient,
  type WdkAccount,
  type WdkReceipt,
  type WdkRuntime
} from '@matchseal/wallet'
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, keccak256, type Address, type Hex } from 'viem'

import { DesktopServiceManager } from '../src/main/service-manager.js'
import { createProtectedActionJournal } from '../src/main/production.js'
import vaultArtifact from '../../../packages/wallet/src/generated/MatchVault.json' with { type: 'json' }

const transactionHash = `0x${'ab'.repeat(32)}` as const
const fixtureHash = `0x${'cd'.repeat(32)}` as const
const addresses = {
  organizer: '0x9999999999999999999999999999999999999999',
  referee: '0x8888888888888888888888888888888888888888',
  homeCaptain: '0x1111111111111111111111111111111111111111',
  awayCaptain: '0x2222222222222222222222222222222222222222'
} as const

const roots: string[] = []
const testnets: Array<{ close(): Promise<void> }> = []

afterEach(async () => {
  await Promise.allSettled(testnets.splice(0).map((testnet) => testnet.close()))
  await Promise.allSettled(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function waitForConverged(
  manager: DesktopServiceManager,
  fixtureId: string,
  peers: readonly MatchRoom[] = [],
  label = 'unspecified'
): Promise<void> {
  let lastSync: Awaited<ReturnType<DesktopServiceManager['getSnapshot']>>['sync'] | null = null
  try {
    await vi.waitFor(async () => {
      await Promise.all(peers.map(async (peer) => peer.snapshot()))
      lastSync = (await manager.getSnapshot({ fixtureId })).sync
      expect(lastSync.phase).toBe('converged')
    }, { timeout: 5_000, interval: 20 })
  } catch {
    throw new Error(`CONVERGENCE_TIMEOUT:${label}:${JSON.stringify(lastSync)}`)
  }
}

describe('DesktopServiceManager real package integration', () => {
  it('resumes one pending financial operation after manager and MatchRoom restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'matchseal-desktop-integration-'))
    roots.push(root)
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const organizer = createSigningIdentity()
    const referee = createSigningIdentity()
    const home = createSigningIdentity()
    const away = createSigningIdentity()
    const profiles = {
      organizer: { role: 'organizer' as const, signingPublicKey: organizer.publicKey, walletAddress: addresses.organizer },
      referee: { role: 'referee' as const, signingPublicKey: referee.publicKey, walletAddress: addresses.referee },
      homeCaptain: { role: 'homeCaptain' as const, signingPublicKey: home.publicKey, walletAddress: addresses.homeCaptain },
      awayCaptain: { role: 'awayCaptain' as const, signingPublicKey: away.publicKey, walletAddress: addresses.awayCaptain }
    }
    let sequence = 0
    let broadcasted = false
    let confirmed = false
    let broadcastCount = 0
    const walletFactory = vi.fn(async (_fixture, _role, lifecycle) => {
      const wallet = {
        status: () => ({ readiness: 'ready', address: addresses.organizer }),
        verifyReadiness: async () => ({ readiness: 'ready', allowance: { exact: true, sufficient: true } }),
        estimateVaultAction: async () => ({ actionId: fixtureHash, fee: 1n, feeRate: 1n, wdkEstimatedFee: 1n }),
        sendVaultAction: async () => {
          if (!broadcasted) {
            broadcasted = true
            broadcastCount += 1
          }
          return { actionId: fixtureHash, state: 'submitted', hash: transactionHash }
        },
        waitForReceipt: async () => ({
          actionId: fixtureHash,
          state: confirmed ? 'confirmed' : 'pending',
          hash: transactionHash
        }),
        reconcileVaultAction: async () => broadcasted
          ? { actionId: fixtureHash, state: 'pending', hash: transactionHash }
          : { actionId: fixtureHash, state: 'unknown' },
        signApproval: vi.fn(),
        close: vi.fn(async () => undefined)
      }
      lifecycle?.onCreated(wallet)
      return wallet
    })
    const dependencies = () => ({
      userData: root,
      createProfile: async (role: keyof typeof profiles) => profiles[role],
      getProfile: async (role: keyof typeof profiles) => profiles[role],
      loadSigningIdentity: async (role: keyof typeof profiles) => role === 'organizer'
        ? { publicKey: organizer.publicKey, signingMaterial: organizer.signingMaterial }
        : null,
      fixtureFromInvite: vi.fn(),
      createRoom: async (options: {
        fixture: Parameters<typeof MatchRoom.create>[0]['fixture']
        storage: string
        onCreated?: (room: MatchRoom) => void
      }) => {
        const room = await MatchRoom.create({
          bootstrap: testnet.bootstrap,
          fixture: options.fixture,
          role: 'organizer',
          signingIdentity: organizer,
          storage: options.storage
        })
        options.onCreated?.(room)
        return room
      },
      createAssistant: vi.fn(),
      createWallet: walletFactory,
      readProofTemplate: vi.fn(), readQvacSmoke: vi.fn(), p2pHyperswarmVersion: vi.fn(), projectProof: vi.fn(),
      summarizeProof, chooseProofPath: vi.fn(), writeProofAtomic: vi.fn(),
      assetReadiness: async () => ({ model: 'missing' as const, rules: 'missing' as const }),
      approvalContext: () => ({
        action: 'ACCEPT_REPORT' as const,
        chainId: 11_155_111n,
        chainIdNumber: 11_155_111,
        verifyingContract: '0x3333333333333333333333333333333333333333',
        assetAddress: '0x4444444444444444444444444444444444444444',
        runtimeCodeHash: fixtureHash,
        fixtureId: fixtureHash,
        ...addresses
      }),
      recoverApprovalSigner: vi.fn(),
      now: () => new Date(),
      nextId: () => `integration-event-${++sequence}`,
      closeTimeoutMs: 500
    })
    const createInput = {
      fixtureId: 'fixture-integration', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: profiles.referee,
      homeCaptainProfile: profiles.homeCaptain,
      awayCaptainProfile: profiles.awayCaptain
    }

    const first = new DesktopServiceManager(dependencies() as never)
    await first.createFixture(createInput)
    const refereeInvite = await first.createRoleInvite({ fixtureId: createInput.fixtureId, role: 'referee' })
    const refereePeer = await MatchRoom.join({
      invite: refereeInvite.invite,
      signingIdentity: referee,
      storage: join(root, 'integration-referee'),
      timeoutMs: 10_000
    })
    testnets.push(refereePeer)
    await refereePeer.snapshot()
    await waitForConverged(first, createInput.fixtureId, [refereePeer])
    await expect(first.fundFixture({ fixtureId: createInput.fixtureId })).resolves.toEqual({
      state: 'pending', hash: transactionHash
    })
    expect((await first.getSnapshot({ fixtureId: createInput.fixtureId })).events
      .some((event) => event.eventType === 'fixtureFunded')).toBe(false)
    await first.close()

    confirmed = true
    const restarted = new DesktopServiceManager(dependencies() as never)
    await restarted.createFixture(createInput)
    await waitForConverged(restarted, createInput.fixtureId, [refereePeer])
    await expect(restarted.fundFixture({ fixtureId: createInput.fixtureId })).resolves.toEqual({
      state: 'confirmed', hash: transactionHash
    })
    const snapshot = await restarted.getSnapshot({ fixtureId: createInput.fixtureId })
    expect(snapshot.events.filter((event) => event.eventType === 'fixtureFunded')).toHaveLength(1)
    expect(broadcastCount).toBe(1)
    await restarted.close()
  }, 30_000)

  it.each(['PAY_REFEREE', 'REFUND_ORGANIZER'] as const)(
    'recovers aged hashless sends and exports the %s dispute proof through real four-role packages',
    async (outcome) => {
      const root = await mkdtemp(join(tmpdir(), `matchseal-desktop-real-wallet-${outcome.toLowerCase()}-`))
      roots.push(root)
      const testnet = await createLocalP2PTestnet()
      testnets.push(testnet)
      const identities = {
        organizer: createSigningIdentity(),
        referee: createSigningIdentity(),
        homeCaptain: createSigningIdentity(),
        awayCaptain: createSigningIdentity()
      }
      const profiles = {
        organizer: { role: 'organizer' as const, signingPublicKey: identities.organizer.publicKey, walletAddress: addresses.organizer },
        referee: { role: 'referee' as const, signingPublicKey: identities.referee.publicKey, walletAddress: addresses.referee },
        homeCaptain: { role: 'homeCaptain' as const, signingPublicKey: identities.homeCaptain.publicKey, walletAddress: addresses.homeCaptain },
        awayCaptain: { role: 'awayCaptain' as const, signingPublicKey: identities.awayCaptain.publicKey, walletAddress: addresses.awayCaptain }
      }
      type Role = keyof typeof profiles
      const protectedRecords = new Map<string, string>()
      let failTransitionOnce = true
      const journal = createProtectedActionJournal({
        read: async (recordId: string) => protectedRecords.get(recordId) ?? null,
        write: async (recordId: string, value: string) => { protectedRecords.set(recordId, value) },
        createIfAbsent: async (recordId: string, value: string) => {
          if (recordId.startsWith('journal-transition-') && failTransitionOnce) {
            failTransitionOnce = false
            throw new Error('simulated loss after WDK send')
          }
          if (protectedRecords.has(recordId)) return 'exists' as const
          protectedRecords.set(recordId, value)
          return 'inserted' as const
        }
      })
      const code = '0x6001' as Hex
      const zeroHash = `0x${'00'.repeat(32)}` as Hex
      const transactionByHash = new Map<Hex, {
        readonly transaction: Record<string, unknown>
        readonly wdkReceipt: WdkReceipt
        readonly publicReceipt: PublicReceipt
      }>()
      const transactionsByBlock = new Map<bigint, Array<Record<string, unknown>>>()
      const nonceByAddress = new Map<Address, bigint>()
      const writtenProofs: string[] = []
      let chainTip = 122n
      let chainTimestamp = 2_000_000_000n
      let transactionsVisible = false
      let funded = false
      let disputed = false
      let settled = false
      let refunded = false
      let proposedReportHash: Hex = zeroHash
      let broadcastCount = 0
      let sequence = 0

      const blockHashFor = (blockNumber: bigint): Hex =>
        `0x${blockNumber.toString(16).padStart(64, '0')}` as Hex
      const transactionHashFor = (index: number): Hex =>
        `0x${index.toString(16).padStart(64, '0')}` as Hex
      const addressFor = (role: Role): Address => addresses[role]
      const eventLog = (eventName: string, args: Record<string, unknown>, vaultAddress: Address) => {
        const event = vaultArtifact.abi.find((entry) => entry.type === 'event' && entry.name === eventName)
        if (event === undefined || event.type !== 'event') throw new Error(`missing ${eventName} event`)
        const nonIndexed = event.inputs.filter((input) => input.indexed !== true)
        return {
          address: vaultAddress,
          topics: encodeEventTopics({ abi: [event] as never, eventName, args } as never),
          data: encodeAbiParameters(
            nonIndexed.map((input) => ({ name: input.name, type: input.type })),
            nonIndexed.map((input) => args[input.name]) as never
          )
        }
      }

      const createWallet = async (
        fixture: Parameters<typeof computeFixtureConfigurationHash>[0],
        role: Role
      ) => {
        const config: MatchSealWalletConfig = {
          chainId: 11_155_111,
          rpcUrl: 'https://rpc.sepolia.org',
          verificationRpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
          vaultAddress: '0x3333333333333333333333333333333333333333',
          assetAddress: '0x4444444444444444444444444444444444444444',
          expectedRuntimeHash: keccak256(code),
          ...addresses,
          homeCaptain: addresses.homeCaptain,
          awayCaptain: addresses.awayCaptain,
          fixtureId: fixtureHash,
          fixtureConfigHash: computeFixtureConfigurationHash(fixture),
          fee: fixture.refereeFeeUnits,
          disputeDeadline: 2_100_000_000n,
          resolutionDeadline: 2_200_000_000n,
          maxFeePerGas: 100n,
          maxTotalFee: 100_000n,
          recoveryWords: 'runtime only'
        }
        const accountAddress = addressFor(role)
        const reader = (): ReadClient => ({
          getChainId: async () => 11_155_111,
          getCode: async () => code,
          readContract: async ({ functionName }) => ({
            token: config.assetAddress,
            organizer: config.organizer,
            referee: config.referee,
            homeCaptain: config.homeCaptain,
            awayCaptain: config.awayCaptain,
            fixtureId: config.fixtureId,
            fixtureConfigHash: config.fixtureConfigHash,
            fee: config.fee,
            disputeDeadline: config.disputeDeadline,
            resolutionDeadline: config.resolutionDeadline,
            funded,
            disputed,
            settled,
            refunded,
            proposedReportHash,
            allowance: config.fee,
            nonces: 0n
          })[functionName],
          estimateGas: async () => 1_000n,
          getPendingTransactionCount: async ({ address }) => transactionsVisible
            ? (nonceByAddress.get(address) ?? 9n)
            : 9n,
          getLatestTransactionCount: async ({ address }) => transactionsVisible
            ? (nonceByAddress.get(address) ?? 9n)
            : 9n,
          getLatestBlockTimestamp: async () => chainTimestamp,
          getBlockNumber: async () => chainTip,
          getBlock: async ({ blockNumber }) => ({ hash: blockHashFor(blockNumber), number: blockNumber }),
          getBlockTransactions: async ({ blockNumber }) => ({
            hash: blockHashFor(blockNumber),
            number: blockNumber,
            transactions: transactionsVisible ? (transactionsByBlock.get(blockNumber) ?? []) : []
          }),
          getTransactionReceipt: async ({ hash }) => transactionsVisible
            ? (transactionByHash.get(hash)?.publicReceipt ?? null)
            : null,
          getTransaction: async ({ hash }) => transactionsVisible
            ? (transactionByHash.get(hash)?.transaction ?? null)
            : null
        })
        const account: WdkAccount = {
          getAddress: async () => accountAddress,
          signTypedData: vi.fn(),
          verifyTypedData: vi.fn(),
          getBalance: async () => 1_000_000n,
          getTokenBalance: async () => config.fee,
          quoteSendTransaction: async () => ({ fee: 10_000n }),
          approve: vi.fn(),
          sendTransaction: async (transaction) => {
            const decoded = decodeFunctionData({ abi: vaultArtifact.abi, data: transaction.data })
            const args = [...(decoded.args ?? [])]
            const nonce = BigInt(transaction.nonce ?? Number(nonceByAddress.get(accountAddress) ?? 9n))
            chainTip += 1n
            const transactionBlock = chainTip
            broadcastCount += 1
            const txHash = transactionHashFor(broadcastCount)
            const blockHash = blockHashFor(transactionBlock)
            let log
            switch (decoded.functionName) {
              case 'fund':
                funded = true
                log = eventLog('Funded', {
                  fixtureId: fixtureHash, organizer: addresses.organizer, amount: config.fee
                }, config.vaultAddress)
                break
              case 'proposeReport':
                proposedReportHash = args[0] as Hex
                log = eventLog('ReportProposed', {
                  fixtureId: fixtureHash, reportHash: proposedReportHash, referee: addresses.referee
                }, config.vaultAddress)
                break
              case 'openDispute':
                disputed = true
                log = eventLog('DisputeOpened', {
                  fixtureId: fixtureHash,
                  reportHash: proposedReportHash,
                  reasonHash: args[0],
                  captain: accountAddress
                }, config.vaultAddress)
                break
              case 'resolveDispute': {
                const payReferee = args[0] === true
                disputed = false
                settled = payReferee
                refunded = !payReferee
                log = eventLog('DisputeResolved', {
                  fixtureId: fixtureHash,
                  reportHash: proposedReportHash,
                  reasonHash: args[1],
                  payReferee,
                  destination: payReferee ? addresses.referee : addresses.organizer,
                  amount: config.fee
                }, config.vaultAddress)
                break
              }
              default:
                throw new Error(`unsupported integration action ${decoded.functionName}`)
            }
            const publicTransaction = {
              hash: txHash,
              from: accountAddress,
              to: config.vaultAddress,
              input: transaction.data,
              value: 0n,
              chainId: 11_155_111n,
              nonce,
              gas: transaction.gasLimit,
              maxFeePerGas: transaction.maxFeePerGas,
              blockHash,
              blockNumber: transactionBlock
            }
            const wdkReceipt = {
              hash: txHash,
              status: 1,
              blockHash,
              blockNumber: transactionBlock,
              logs: [log]
            } satisfies WdkReceipt
            const publicReceipt = {
              transactionHash: txHash,
              status: 'success',
              blockHash,
              blockNumber: transactionBlock,
              logs: [log]
            } satisfies PublicReceipt
            transactionByHash.set(txHash, { transaction: publicTransaction, wdkReceipt, publicReceipt })
            transactionsByBlock.set(transactionBlock, [publicTransaction])
            nonceByAddress.set(accountAddress, nonce + 1n)
            if (transactionsVisible) chainTip += 12n
            return { hash: txHash, fee: 10_000n }
          },
          getTransactionReceipt: async (hash) => transactionsVisible
            ? (transactionByHash.get(hash)?.wdkReceipt ?? null)
            : null
        }
        const runtime: WdkRuntime = {
          getFeeRates: async () => ({ normal: 10n, fast: 10n }),
          dispose: vi.fn()
        }
        return MatchSealWallet.create(config, {
          createWdk: async (_config, lifecycle) => {
            lifecycle?.onRuntimeAllocated?.(runtime)
            return { runtime, account }
          },
          createReadClient: reader,
          createPrimaryReadClient: reader,
          recoverTypedDataAddress: vi.fn(),
          now: () => chainTimestamp,
          actionJournal: journal
        })
      }

      const dependenciesFor = (role: Role) => ({
        userData: join(root, role),
        createProfile: async (requested: Role) => profiles[requested],
        getProfile: async (requested: Role) => profiles[requested],
        loadSigningIdentity: async (requested: Role) => ({
          publicKey: identities[requested].publicKey,
          signingMaterial: identities[requested].signingMaterial
        }),
        fixtureFromInvite: async (invite: string) => readInvite(invite).fixture,
        createRoom: async (options: any) => {
          let release: void | (() => void)
          const lifecycle = {
            signal: options.signal,
            onAllocated: (resource: { close(): Promise<void> }) => { release = options.onCreated?.(resource) }
          }
          const room = options.mode === 'create'
            ? await MatchRoom.create({
                bootstrap: testnet.bootstrap,
                fixture: options.fixture,
                role: 'organizer',
                signingIdentity: identities.organizer,
                storage: options.storage,
                lifecycle
              })
            : await MatchRoom.join({
                invite: options.invite,
                signingIdentity: identities[role],
                storage: options.storage,
                timeoutMs: 10_000,
                lifecycle
              })
          if (typeof release === 'function') release()
          options.onCreated?.(room)
          return room
        },
        createAssistant: vi.fn(),
        createWallet: async (
          fixture: Parameters<typeof computeFixtureConfigurationHash>[0],
          requestedRole: Role,
          lifecycle: any
        ) => {
          const wallet = await createWallet(fixture, requestedRole)
          lifecycle?.onCreated(wallet)
          return wallet
        },
        readProofTemplate: async () => ({
          schemaVersion: 1,
          sourceEvidence: {
            qvac: { path: 'proof/qvac-smoke.json', sha256: fixtureHash, verifiedAt: '2026-07-12T00:00:00.000Z' },
            pears: { path: 'proof/pears-convergence.json', sha256: fixtureHash, verifiedAt: '2026-07-12T00:00:00.000Z' },
            wdk: { path: 'proof/wdk-smoke.json', sha256: fixtureHash, verifiedAt: '2026-07-12T00:00:00.000Z' },
            sepolia: { path: 'artifacts/sepolia-golden-flow.json', sha256: fixtureHash, verifiedAt: '2026-07-12T00:00:00.000Z' },
            tests: { path: 'proof/test-run.json', sha256: fixtureHash, verifiedAt: '2026-07-12T00:00:00.000Z' }
          },
          publicCommit: { status: 'pending' },
          dependencies: [],
          tests: { status: 'pending' },
          publicLinks: {}
        }),
        readQvacSmoke: async () => null,
        p2pHyperswarmVersion: async () => '4.17.0',
        projectProof: exportPublicProof,
        summarizeProof,
        chooseProofPath: async () => join(root, `${outcome.toLowerCase()}-proof.json`),
        writeProofAtomic: async (_path: string, value: string) => { writtenProofs.push(value) },
        assetReadiness: async () => ({ model: 'missing' as const, rules: 'missing' as const }),
        approvalContext: () => ({
          action: 'ACCEPT_REPORT' as const,
          chainId: 11_155_111n,
          chainIdNumber: 11_155_111,
          verifyingContract: '0x3333333333333333333333333333333333333333' as Address,
          assetAddress: '0x4444444444444444444444444444444444444444' as Address,
          runtimeCodeHash: keccak256(code),
          fixtureId: fixtureHash,
          ...addresses
        }),
        recoverApprovalSigner: vi.fn(),
        now: () => new Date(),
        nextId: () => `real-integration-event-${++sequence}`,
        closeTimeoutMs: 500
      })
      const organizer = new DesktopServiceManager(dependenciesFor('organizer') as never)
      const referee = new DesktopServiceManager(dependenciesFor('referee') as never)
      const home = new DesktopServiceManager(dependenciesFor('homeCaptain') as never)
      const away = new DesktopServiceManager(dependenciesFor('awayCaptain') as never)
      const peers = [referee, home, away]
      const createInput = {
        fixtureId: `fixture-real-${outcome.toLowerCase()}`,
        homeTeamName: 'Home',
        awayTeamName: 'Away',
        refereeFeeUnits: '42',
        refereeProfile: profiles.referee,
        homeCaptainProfile: profiles.homeCaptain,
        awayCaptainProfile: profiles.awayCaptain
      }
      await organizer.createFixture(createInput)
      for (const [manager, role] of [[referee, 'referee'], [home, 'homeCaptain'], [away, 'awayCaptain']] as const) {
        const invite = await organizer.createRoleInvite({ fixtureId: createInput.fixtureId, role })
        await manager.joinFixture({ fixtureId: createInput.fixtureId, invite: invite.invite, role })
      }

      await waitForConverged(organizer, createInput.fixtureId, [], 'initial-four-role')

      await expect(organizer.fundFixture({ fixtureId: createInput.fixtureId }))
        .rejects.toMatchObject({ code: 'JOURNAL_FAILED' })
      expect(broadcastCount).toBe(1)
      await organizer.close()

      const unseenRestart = new DesktopServiceManager(dependenciesFor('organizer') as never)
      await unseenRestart.createFixture(createInput)
      await waitForConverged(unseenRestart, createInput.fixtureId, [], 'unseen-restart')
      await expect(unseenRestart.fundFixture({ fixtureId: createInput.fixtureId }))
        .resolves.toEqual({ state: 'unknown' })
      await unseenRestart.close()

      transactionsVisible = true
      chainTip += 500n
      const recoveredOrganizer = new DesktopServiceManager(dependenciesFor('organizer') as never)
      await recoveredOrganizer.createFixture(createInput)
      await waitForConverged(recoveredOrganizer, createInput.fixtureId, [], 'recovered-organizer')
      await expect(recoveredOrganizer.fundFixture({ fixtureId: createInput.fixtureId }))
        .resolves.toEqual({ state: 'confirmed', hash: transactionHashFor(1) })

      await referee.appendEvent({
        fixtureId: createInput.fixtureId,
        draft: { eventType: 'kickoff', payload: { minute: 0 } }
      })
      await home.appendEvent({
        fixtureId: createInput.fixtureId,
        draft: { eventType: 'correctionRequest', payload: { targetEventId: 'review-one', reason: 'Review requested.' } }
      })
      await away.appendEvent({
        fixtureId: createInput.fixtureId,
        draft: { eventType: 'correctionRequest', payload: { targetEventId: 'review-two', reason: 'Second review.' } }
      })
      await referee.appendEvent({
        fixtureId: createInput.fixtureId,
        draft: { eventType: 'fullTime', payload: { minute: 90 } }
      })
      const reportSnapshot = await referee.getSnapshot({ fixtureId: createInput.fixtureId })
      if (reportSnapshot.canonical.canonicalReportHash === null) throw new Error('missing canonical report')
      await waitForConverged(referee, createInput.fixtureId, [], 'report-ready')
      await expect(referee.proposeReport({
        fixtureId: createInput.fixtureId
      })).resolves.toMatchObject({ state: 'confirmed' })
      await waitForConverged(home, createInput.fixtureId, [], 'dispute-ready')
      await expect(home.openDispute({
        fixtureId: createInput.fixtureId,
        captain: 'home',
        reason: 'Captain review'
      })).resolves.toMatchObject({ state: 'confirmed' })

      chainTimestamp = 2_150_000_000n
      await waitForConverged(recoveredOrganizer, createInput.fixtureId, [], 'resolution-ready')
      await expect(recoveredOrganizer.resolveDispute({
        fixtureId: createInput.fixtureId,
        outcome,
        reason: 'Organizer ruling'
      })).resolves.toMatchObject({ state: 'confirmed' })
      const resolved = await recoveredOrganizer.getSnapshot({ fixtureId: createInput.fixtureId })
      expect(resolved.events.at(-1)?.payload).toEqual(expect.objectContaining({
        action: 'resolveDispute', outcome, reportHash: reportSnapshot.canonical.canonicalReportHash
      }))
      expect(new Set(resolved.events.map((event) => event.writerRole))).toEqual(
        new Set(['organizer', 'referee', 'homeCaptain', 'awayCaptain'])
      )
      await recoveredOrganizer.close()

      const proofOrganizer = new DesktopServiceManager(dependenciesFor('organizer') as never)
      await proofOrganizer.createFixture(createInput)
      await expect(proofOrganizer.exportProof({ fixtureId: createInput.fixtureId })).resolves.toEqual({
        canceled: false,
        fileName: `${outcome.toLowerCase()}-proof.json`,
        verifiedReceiptCount: 1
      })
      const proof = JSON.parse(writtenProofs.at(-1) ?? '{}') as Record<string, any>
      expect(proof.receipts).toEqual([
        expect.objectContaining({
          purpose: outcome === 'PAY_REFEREE' ? 'settlement' : 'refund',
          verificationStatus: 'verified',
          txHash: transactionHashFor(4)
        })
      ])
      expect(broadcastCount).toBe(4)
      await Promise.allSettled([...peers.map((manager) => manager.close()), proofOrganizer.close()])
    },
    60_000
  )
})

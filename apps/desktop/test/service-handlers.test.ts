import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  ACCEPT_REPORT_ACTION,
  buildMatchReport,
  computeContentRevisionHash,
  computeFixtureConfigurationHash,
  computeReportHash,
  isMatchContentEvent
} from '@matchseal/domain'
import { summarizeProof } from '@matchseal/proof'

import { DesktopServiceManager } from '../src/main/service-manager.js'

const hash = `0x${'a'.repeat(64)}`
const secondHash = `0x${'b'.repeat(64)}`
const signature = `0x${'c'.repeat(130)}`
const convergenceHash = '1'.repeat(64)
const hashReason = (value: string) => `0x${createHash('sha256').update(value).digest('hex')}`
function publicAcceptance(captain: 'home' | 'away', reportHash: string, nonce: string) {
  return {
    signer: captain === 'home'
      ? '0x1111111111111111111111111111111111111111'
      : '0x2222222222222222222222222222222222222222',
    captain,
    signature,
    typedData: {
      domain: {
        name: 'MatchSeal MatchVault', version: '1', chainId: '11155111',
        verifyingContract: '0x3333333333333333333333333333333333333333'
      },
      primaryType: 'MatchApproval',
      types: { MatchApproval: [
        { name: 'fixtureId', type: 'bytes32' }, { name: 'reportHash', type: 'bytes32' },
        { name: 'action', type: 'bytes32' }, { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' }
      ] },
      message: {
        fixtureId: hash, reportHash, action: ACCEPT_REPORT_ACTION, nonce, deadline: '2000000000'
      }
    }
  }
}
const publicProfiles = {
  referee: {
    role: 'referee' as const,
    signingPublicKey: 'referee-public',
    walletAddress: '0x8888888888888888888888888888888888888888'
  },
  homeCaptain: {
    role: 'homeCaptain' as const,
    signingPublicKey: 'home-public',
    walletAddress: '0x1111111111111111111111111111111111111111'
  },
  awayCaptain: {
    role: 'awayCaptain' as const,
    signingPublicKey: 'away-public',
    walletAddress: '0x2222222222222222222222222222222222222222'
  }
}

function roleKey(role: 'organizer' | 'referee' | 'homeCaptain' | 'awayCaptain'): string {
  return {
    organizer: 'organizer-public',
    referee: 'referee-public',
    homeCaptain: 'home-public',
    awayCaptain: 'away-public'
  }[role]
}

const fixture = {
  fixtureId: 'fixture-1',
  homeTeamName: 'Home',
  awayTeamName: 'Away',
  organizerPublicKey: 'organizer-public',
  refereePublicKey: 'referee-public',
  homeCaptainPublicKey: 'home-public',
  awayCaptainPublicKey: 'away-public',
  refereeFeeUnits: 42n
}

function room(role: 'organizer' | 'referee' | 'homeCaptain' | 'awayCaptain' = 'organizer') {
  const events: Array<Record<string, unknown>> = []
  let localOperation: Record<string, unknown> | null = null
  const materializeDraft = async (draft: Record<string, unknown>, payloadOverride?: unknown) => {
    const { staticPayload: _staticPayload, dynamicTransactionHash: _dynamicTransactionHash, ...eventDraft } = draft
    const event = {
      ...eventDraft,
      ...(payloadOverride === undefined ? {} : { payload: payloadOverride }),
      fixtureId: 'fixture-1',
      writerPublicKey: roleKey(role),
      writerRole: role,
      lamportTime: events.length + 1,
      previousEventHash: events.length === 0 ? null : `0x${events.at(-1)?.eventId.toString().padEnd(64, '0').slice(0, 64)}`,
      signature: 'signed'
    }
    events.push(event)
    return event
  }
  return {
    _events: events,
    role,
    signingPublicKey: roleKey(role),
    append: vi.fn(async (event: Record<string, unknown>) => { events.push(event) }),
    snapshot: vi.fn(async () => {
      const hasFullTime = events.some((event) => event.eventType === 'fullTime')
      const report = hasFullTime
        ? buildMatchReport(fixture, events.filter((event) => isMatchContentEvent(event as never)) as never)
        : null
      return {
        fixtureId: 'fixture-1',
        eventCount: events.length,
        quarantineCount: 0,
        convergenceHash,
        report,
        reportHash: report === null ? null : computeReportHash(report),
        peerAckCount: 3,
        converged: true,
        events,
        peerAcknowledgments: [
          { writerKey: '2'.repeat(64), convergenceHash },
          { writerKey: '3'.repeat(64), convergenceHash },
          { writerKey: '4'.repeat(64), convergenceHash }
        ]
      }
    }),
    sign: vi.fn((draft: Record<string, unknown>) => ({
      ...draft,
      fixtureId: 'fixture-1',
      writerPublicKey: roleKey(role),
      writerRole: role,
      signature: 'signed'
    })),
    appendLocalEvent: vi.fn(async (draft: Record<string, unknown>) => materializeDraft(draft)),
    reserveLocalEvents: vi.fn(async (request: {
      operationKey: string
      operationBaseKey: string
      attemptGeneration: number
      walletAction: Record<string, unknown>
      actionFingerprint: string
      events: ReadonlyArray<Record<string, unknown>>
    }) => {
      const reservations = request.events.map((draft, index) => ({
        eventId: `reserved-${index}-${String(draft.eventType)}`,
        eventType: draft.eventType,
        createdAt: '2026-07-12T00:00:00.000Z',
        lamportTime: events.length + 1,
        previousEventHash: events.length === 0 ? null : `0x${events.at(-1)?.eventId.toString().padEnd(64, '0').slice(0, 64)}`,
        materialize: vi.fn(async (payload?: Record<string, unknown>) => {
          const event = await materializeDraft({
            ...draft,
            eventId: `reserved-${index}-${String(draft.eventType)}`,
            createdAt: '2026-07-12T00:00:00.000Z',
            payload: { ...(draft.staticPayload as Record<string, unknown> | undefined), ...(payload ?? {}) }
          })
          if (localOperation !== null) localOperation.status = 'completed'
          return event
        })
      }))
      localOperation = { ...request, status: 'pending', reservations }
      return reservations
    }),
    loadLocalEventOperation: vi.fn(async (operationBaseKey: string) =>
      localOperation?.operationBaseKey === operationBaseKey ? localOperation : null),
    cancelLocalEvents: vi.fn(async () => {
      if (localOperation !== null) localOperation.status = 'cancelled'
    }),
    failLocalEvents: vi.fn(async () => {
      if (localOperation !== null) localOperation.status = 'reverted'
    }),
    eventHash: vi.fn((event: { eventId: string }) => `0x${event.eventId.padEnd(64, '0').slice(0, 64)}`),
    invite: vi.fn(async ({ role: invitedRole }: { role: string }) => `invite-${invitedRole}`),
    close: vi.fn(async () => undefined)
  }
}

function appendDisputeWorkflow(activeRoom: ReturnType<typeof room>, options: { funded?: boolean } = {}): void {
  if (!activeRoom._events.some((event) => event.eventType === 'fixtureCreated')) {
    activeRoom._events.push({
      eventId: 'fixture-created-existing', fixtureId: 'fixture-1', eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(fixture) }, writerPublicKey: 'organizer-public', writerRole: 'organizer',
      lamportTime: 0, previousEventHash: null, createdAt: '2026-07-12T00:00:00.000Z', signature: 'signed'
    })
  }
  let lamportTime = Math.max(...activeRoom._events.map((event) => Number(event.lamportTime)), 0) + 1
  if (options.funded ?? true) {
    activeRoom._events.push({
      eventId: 'fixture-funded-existing', fixtureId: 'fixture-1', eventType: 'fixtureFunded',
      payload: { transactionHash: hash }, writerPublicKey: 'organizer-public', writerRole: 'organizer',
      lamportTime: lamportTime++, previousEventHash: hash, createdAt: '2026-07-12T00:01:00.000Z', signature: 'signed'
    })
  }
  const fullTime = {
    eventId: 'full-time-existing', fixtureId: 'fixture-1', eventType: 'fullTime', payload: { minute: 90 },
    writerPublicKey: 'referee-public', writerRole: 'referee', lamportTime: lamportTime++, previousEventHash: hash,
    createdAt: '2026-07-12T00:02:00.000Z', signature: 'signed'
  }
  activeRoom._events.push(fullTime)
  const report = buildMatchReport(fixture, [fullTime] as never)
  const canonicalReportHash = computeReportHash(report)
  activeRoom._events.push({
    eventId: 'proposal-existing', fixtureId: 'fixture-1', eventType: 'reportProposal',
    payload: {
      action: 'proposeReport',
      reportHash: canonicalReportHash,
      contentRevisionHash: computeContentRevisionHash(fixture, activeRoom._events as never),
      transactionHash: hash
    },
    writerPublicKey: 'referee-public', writerRole: 'referee', lamportTime: lamportTime++, previousEventHash: hash,
    createdAt: '2026-07-12T00:03:00.000Z', signature: 'signed'
  })
  activeRoom._events.push({
    eventId: 'dispute-existing', fixtureId: 'fixture-1', eventType: 'reportDispute',
    payload: { reportHash: canonicalReportHash, reasonHash: secondHash, transactionHash: hash },
    writerPublicKey: 'home-public', writerRole: 'homeCaptain', lamportTime, previousEventHash: hash,
    createdAt: '2026-07-12T00:04:00.000Z', signature: 'signed'
  })
}

function verifiedActionEvidence(action: Record<string, unknown>, transactionHash: string) {
  if (!['proposeReport', 'settle', 'openDispute', 'resolveDispute', 'finalizeDisputeTimeout'].includes(String(action.kind))) {
    return undefined
  }
  const reportHash = String(action.expectedReportHash ?? action.reportHash ??
    (action.homeApproval as Record<string, unknown> | undefined)?.reportHash)
  return {
    actionId: secondHash,
    kind: action.kind,
    txHash: transactionHash,
    sender: '0x9999999999999999999999999999999999999999',
    destination: '0x3333333333333333333333333333333333333333',
    calldataHash: `0x${'6'.repeat(64)}`,
    nonce: 1n,
    gasLimit: 1n,
    maxFeePerGas: 1n,
    contractFixtureId: hash,
    fixtureConfigHash: computeFixtureConfigurationHash(fixture),
    reportHash,
    blockHash: `0x${'7'.repeat(64)}`,
    blockNumber: 1n,
    primaryRpcHost: 'rpc-primary.matchseal.dev',
    verificationRpcHost: 'rpc-verify.matchseal.dev',
    ...(action.kind === 'resolveDispute'
      ? { outcome: action.outcome, reasonHash: action.reasonHash }
      : {})
  }
}

function setup(overrides: Record<string, unknown> = {}) {
  const activeRoom = room()
  let sequence = 0
  const profiles = new Map([
    ['organizer', {
      role: 'organizer',
      signingPublicKey: 'organizer-public',
      walletAddress: '0x9999999999999999999999999999999999999999'
    }],
    ['referee', {
      role: 'referee',
      signingPublicKey: 'referee-public',
      walletAddress: '0x8888888888888888888888888888888888888888'
    }],
    ['homeCaptain', {
      role: 'homeCaptain',
      signingPublicKey: 'home-public',
      walletAddress: '0x1111111111111111111111111111111111111111'
    }],
    ['awayCaptain', {
      role: 'awayCaptain',
      signingPublicKey: 'away-public',
      walletAddress: '0x2222222222222222222222222222222222222222'
    }]
  ])
  const identities = new Map([
    ['organizer', { publicKey: 'organizer-public', signingMaterial: 'organizer-material' }],
    ['referee', { publicKey: 'referee-public', signingMaterial: 'referee-material' }],
    ['homeCaptain', { publicKey: 'home-public', signingMaterial: 'home-material' }],
    ['awayCaptain', { publicKey: 'away-public', signingMaterial: 'away-material' }]
  ])
  const assistant = {
    draftIncident: vi.fn(async () => ({
      summary: 'review',
      needsHumanReview: true,
      source: 'qvac-local'
    })),
    retrieveRuleCards: vi.fn(() => []),
    status: vi.fn(() => ({ lifecycle: 'idle', lastErrorCode: null })),
    close: vi.fn(async () => undefined)
  }
  const wallet = {
    status: vi.fn(() => ({ readiness: 'ready', address: '0x9999999999999999999999999999999999999999' })),
    verifyReadiness: vi.fn(async () => ({
      readiness: 'ready',
      allowance: {
        owner: '0x9999999999999999999999999999999999999999',
        spender: '0x3333333333333333333333333333333333333333',
        token: '0x4444444444444444444444444444444444444444',
        amount: 0n,
        required: 42n,
        exact: false,
        sufficient: false
      }
    })),
    estimateVaultAction: vi.fn(async () => ({ actionId: secondHash, fee: 1n, feeRate: 1n, wdkEstimatedFee: 1n })),
    sendVaultAction: vi.fn(async (action: unknown) => ({ hash, state: 'submitted', action })),
    waitForReceipt: vi.fn(async (action: Record<string, unknown>, txHash: string) => ({
      hash: txHash,
      state: 'confirmed',
      ...(verifiedActionEvidence(action, txHash) === undefined
        ? {}
        : { evidence: verifiedActionEvidence(action, txHash) })
    })),
    signApproval: vi.fn(async (input: { captain: 'home' | 'away'; reportHash: string; nonce: bigint; deadline: bigint }) => ({
      signer: input.captain === 'home'
        ? '0x1111111111111111111111111111111111111111'
        : '0x2222222222222222222222222222222222222222',
      captain: input.captain,
      digest: secondHash,
      signature,
      typedData: {
        domain: {
          name: 'MatchSeal MatchVault',
          version: '1',
          chainId: 11155111n,
          verifyingContract: '0x3333333333333333333333333333333333333333'
        },
        primaryType: 'MatchApproval',
        types: {
          MatchApproval: [
            { name: 'fixtureId', type: 'bytes32' },
            { name: 'reportHash', type: 'bytes32' },
            { name: 'action', type: 'bytes32' },
            { name: 'nonce', type: 'uint256' },
            { name: 'deadline', type: 'uint256' }
          ]
        },
        message: {
          fixtureId: hash,
          reportHash: input.reportHash,
          action: ACCEPT_REPORT_ACTION,
          nonce: input.nonce,
          deadline: input.deadline
        }
      }
    })),
    reconcileVaultAction: vi.fn(async () => ({ state: 'unknown' })),
    readApprovalTerms: vi.fn(async (captain: 'home' | 'away') => ({
      nonce: captain === 'home' ? 0n : 1n,
      deadline: 2_000_000_000n
    })),
    close: vi.fn(async () => undefined)
  }
  const dependencies = {
    userData: '/safe/user-data',
    createProfile: vi.fn(async (role: string) => profiles.get(role)),
    getProfile: vi.fn(async (role: string) => profiles.get(role) ?? null),
    loadSigningIdentity: vi.fn(async (role: string) => identities.get(role) ?? null),
    createRoom: vi.fn(async () => activeRoom),
    fixtureFromInvite: vi.fn(async () => ({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      organizerPublicKey: 'organizer-public',
      refereePublicKey: 'referee-public',
      homeCaptainPublicKey: 'home-public',
      awayCaptainPublicKey: 'away-public',
      refereeFeeUnits: 42n
    })),
    createAssistant: vi.fn(async () => assistant),
    createWallet: vi.fn(async () => wallet),
    readProofTemplate: vi.fn(async () => ({
      schemaVersion: 1,
      sourceEvidence: {
        qvac: { path: 'proof/qvac-smoke.json', sha256: hash, verifiedAt: '2026-07-12T00:00:00.000Z' },
        pears: { path: 'proof/pears-convergence.json', sha256: hash, verifiedAt: '2026-07-12T00:00:00.000Z' },
        wdk: { path: 'proof/wdk-smoke.json', sha256: hash, verifiedAt: '2026-07-12T00:00:00.000Z' },
        sepolia: { path: 'artifacts/sepolia-golden-flow.json', sha256: hash, verifiedAt: '2026-07-12T00:00:00.000Z' },
        tests: { path: 'proof/test-run.json', sha256: hash, verifiedAt: '2026-07-12T00:00:00.000Z' }
      },
      publicCommit: { status: 'pending' },
      dependencies: [],
      tests: { status: 'pending' },
      publicLinks: {}
    })),
    readQvacSmoke: vi.fn(async () => ({
      sdkVersion: '0.14.1',
      modelConstant: 'QWEN3_600M_INST_Q4',
      outputSha256: 'd'.repeat(64),
      schemaValid: true,
      needsHumanReview: true,
      cacheAssetConfirmed: true,
      closedCleanly: true,
      containsRawInputOutputOrPrompt: false
    })),
    p2pHyperswarmVersion: vi.fn(async () => '4.17.0'),
    projectProof: vi.fn((value) => value),
    summarizeProof,
    chooseProofPath: vi.fn(async () => '/approved/matchseal-proof.json'),
    writeProofAtomic: vi.fn(async () => undefined),
    assetReadiness: vi.fn(async () => ({ model: 'missing' as const, rules: 'missing' as const })),
    approvalContext: vi.fn(() => ({
      action: 'ACCEPT_REPORT' as const,
      chainId: 11155111n,
      chainIdNumber: 11155111,
      verifyingContract: '0x3333333333333333333333333333333333333333',
      assetAddress: '0x4444444444444444444444444444444444444444',
      runtimeCodeHash: `0x${'5'.repeat(64)}`,
      fixtureId: hash,
      homeCaptain: '0x1111111111111111111111111111111111111111',
      awayCaptain: '0x2222222222222222222222222222222222222222',
      organizer: '0x9999999999999999999999999999999999999999',
      referee: '0x8888888888888888888888888888888888888888'
    })),
    recoverApprovalSigner: vi.fn(async ({ typedData }: { typedData: Record<string, unknown> }) => {
      const message = typedData.message as Record<string, string>
      return message['nonce'] === 0n || message['nonce'] === '0'
        ? '0x1111111111111111111111111111111111111111'
        : '0x2222222222222222222222222222222222222222'
    }),
    now: vi.fn(() => new Date('2026-07-12T00:00:00.000Z')),
    nextId: vi.fn(() => `generated-event-${++sequence}`),
    closeTimeoutMs: 20,
    ...overrides
  }
  return { manager: new DesktopServiceManager(dependencies as never), dependencies, activeRoom, wallet, assistant }
}

describe('desktop service handlers', () => {
  it('does no native initialization or network work at construction time', () => {
    const { dependencies } = setup()

    expect(dependencies.createRoom).not.toHaveBeenCalled()
    expect(dependencies.createAssistant).not.toHaveBeenCalled()
    expect(dependencies.createWallet).not.toHaveBeenCalled()
  })

  it('does not accept renderer-supplied wallet addresses during profile creation', async () => {
    const { manager, dependencies } = setup()

    await manager.createProfile({
      role: 'referee',
      walletAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    } as never)

    expect(dependencies.createProfile).toHaveBeenCalledWith('referee')
  })

  it('creates a fixture from local organizer identity, auto-appends fixtureCreated, and issues named invites separately', async () => {
    const { manager, dependencies, activeRoom } = setup()

    const result = await manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    const invite = await manager.createRoleInvite({ fixtureId: 'fixture-1', role: 'referee' })

    expect(dependencies.createRoom).toHaveBeenCalledWith(expect.objectContaining({
      storage: join('/safe/user-data', 'fixtures', 'fixture-1', 'organizer'),
      role: 'organizer'
    }))
    expect(activeRoom.append).not.toHaveBeenCalled()
    expect(activeRoom.appendLocalEvent).toHaveBeenCalledOnce()
    expect(result).toEqual(expect.objectContaining({
      fixture: expect.objectContaining({
        fixtureId: 'fixture-1',
        homeTeamName: 'Home',
        awayTeamName: 'Away',
        refereeFeeUnits: '42',
        localRole: 'organizer'
      }),
      canonical: expect.objectContaining({ eventCount: 1, created: true, funded: false }),
      sync: expect.objectContaining({ phase: 'converged' }),
      wallet: expect.objectContaining({ chainId: 11_155_111 }),
      capabilities: expect.objectContaining({
        version: expect.stringMatching(/^0x[0-9a-f]{64}$/),
        commands: expect.objectContaining({
          fundFixture: { allowed: false, reason: 'WALLET_UNAVAILABLE' }
        })
      })
    }))
    await vi.waitFor(async () => expect((await manager.getSnapshot({ fixtureId: 'fixture-1' }))
      .capabilities.commands.fundFixture).toEqual(expect.objectContaining({ allowed: true })))
    expect(invite).toEqual({
      fixtureId: 'fixture-1',
      role: 'referee',
      invite: 'invite-referee',
      expiresAt: '2026-07-13T00:00:00.000Z'
    })
  })

  it('uses live room connectivity instead of a local peer id for sync safety', async () => {
    const { manager, activeRoom } = setup()
    const originalSnapshot = activeRoom.snapshot.getMockImplementation()!
    let networkStatus: 'connecting' | 'online' | 'offline' = 'online'
    activeRoom.snapshot.mockImplementation(async () => ({
      ...await originalSnapshot(),
      networkStatus,
      connectedPeerCount: networkStatus === 'online' ? 1 : 0
    }))
    await manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })

    expect((await manager.getSnapshot({ fixtureId: 'fixture-1' })).sync.phase).toBe('converged')

    networkStatus = 'offline'
    const offline = await manager.getSnapshot({ fixtureId: 'fixture-1' })
    expect(offline.sync.phase).toBe('offline-unsynced')
    expect(offline.capabilities.commands.fundFixture).toEqual({ allowed: false, reason: 'OFFLINE_UNSYNCED' })

    networkStatus = 'connecting'
    const connecting = await manager.getSnapshot({ fixtureId: 'fixture-1' })
    expect(connecting.sync.phase).toBe('connecting')
    expect(connecting.capabilities.commands.fundFixture).toEqual({ allowed: false, reason: 'CONNECTING' })
  })

  it('rejects fixture profiles whose wallet addresses do not match immutable configured roles before room creation', async () => {
    const { manager, dependencies } = setup()

    await expect(manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: {
        ...publicProfiles.referee,
        walletAddress: publicProfiles.homeCaptain.walletAddress
      },
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })).rejects.toMatchObject({ code: 'AUTHORIZATION_FAILED' })
    expect(dependencies.createRoom).not.toHaveBeenCalled()
  })

  it('joins from a fresh process using the local role profile and main-derived directory', async () => {
    const { manager, dependencies } = setup({ createRoom: vi.fn(async () => room('referee')) })

    const result = await manager.joinFixture({ fixtureId: 'fixture-1', invite: 'bounded-invite', role: 'referee' })

    expect(dependencies.fixtureFromInvite).toHaveBeenCalledWith('bounded-invite')
    expect(dependencies.createRoom).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'join',
      storage: join('/safe/user-data', 'fixtures', 'fixture-1', 'referee'),
      role: 'referee'
    }))
    expect(result).toEqual(expect.objectContaining({
      fixture: expect.objectContaining({ fixtureId: 'fixture-1', localRole: 'referee' })
    }))
  })

  it('accepts only strict drafts, signs them in main, and rejects unauthorized roles', async () => {
    const refereeRoom = room('referee')
    refereeRoom._events.push({
      eventId: 'fixture-created-for-referee', fixtureId: 'fixture-1', eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(fixture) },
      writerPublicKey: 'organizer-public', writerRole: 'organizer', lamportTime: 0,
      previousEventHash: null, createdAt: '2026-07-12T00:00:00.000Z', signature: 'signed'
    })
    const { manager } = setup({ createRoom: vi.fn(async () => refereeRoom) })
    await manager.joinFixture({ fixtureId: 'fixture-1', invite: 'bounded-invite', role: 'referee' })

    await manager.appendEvent({
      fixtureId: 'fixture-1',
      draft: { eventType: 'goal', payload: { minute: 4, side: 'home', scorer: 'Player' } }
    })

    expect(refereeRoom.appendLocalEvent).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'goal',
      payload: { minute: 4, side: 'home', scorer: 'Player' }
    }))
    expect(refereeRoom.sign).not.toHaveBeenCalled()
    expect(refereeRoom.append).not.toHaveBeenCalled()
    await expect(manager.appendEvent({
      fixtureId: 'fixture-1',
      draft: { eventType: 'correctionRequest', payload: { targetEventId: 'event-1', reason: 'review' } }
    })).rejects.toMatchObject({ code: 'AUTHORIZATION_FAILED' })
  })

  it('lazily loads QVAC and preserves mandatory human review', async () => {
    const { manager, dependencies, assistant } = setup()
    await manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })

    const draft = await manager.draftIncident({ fixtureId: 'fixture-1', note: 'Player stopped for injury' })

    expect(dependencies.createAssistant).toHaveBeenCalledOnce()
    expect(assistant.draftIncident).toHaveBeenCalledWith('Player stopped for injury')
    expect(draft).toEqual(expect.objectContaining({ needsHumanReview: true, source: 'qvac-local' }))
  })

  it('starts the local QVAC model after fixture activation so the review action becomes reachable', async () => {
    let lifecycle: 'idle' | 'loading' | 'ready' = 'idle'
    const loadingAssistant = {
      draftIncident: vi.fn(async () => ({ needsHumanReview: true, source: 'qvac-local' })),
      retrieveRuleCards: vi.fn(() => []),
      status: vi.fn(() => ({ lifecycle, lastErrorCode: null, modelId: lifecycle === 'ready' ? 'local-model' : null })),
      load: vi.fn(async () => { lifecycle = 'loading'; await Promise.resolve(); lifecycle = 'ready' }),
      close: vi.fn(async () => undefined)
    }
    const { manager, dependencies } = setup({ createAssistant: vi.fn(async () => loadingAssistant) })
    await manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee, homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })

    await vi.waitFor(() => expect(loadingAssistant.load).toHaveBeenCalledOnce())
    await vi.waitFor(async () => expect((await manager.getSnapshot({ fixtureId: 'fixture-1' })).qvac)
      .toEqual(expect.objectContaining({ phase: 'ready', modelId: 'local-model' })))
    expect(dependencies.createAssistant).toHaveBeenCalledOnce()
    await manager.close()
  })

  it('publishes a refresh hint when a remote peer changes the replicated room', async () => {
    const { manager, activeRoom, dependencies } = setup({ snapshotPollMs: 5 })
    await manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee, homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    const subscriber = vi.fn()
    manager.subscribe(subscriber)
    await vi.waitFor(() => expect(dependencies.createWallet).toHaveBeenCalledOnce())
    await new Promise((resolve) => setTimeout(resolve, 20))
    subscriber.mockClear()
    activeRoom._events.push({
      eventId: 'remote-event-1', fixtureId: 'fixture-1', eventType: 'kickoff', payload: { minute: 0 },
      writerPublicKey: 'referee-public', writerRole: 'referee', lamportTime: 2, previousEventHash: hash,
      createdAt: '2026-07-12T00:05:00.000Z', signature: 'signed'
    })

    await vi.waitFor(() => expect(subscriber).toHaveBeenCalledWith(expect.objectContaining({
      type: 'snapshot-changed', fixtureId: 'fixture-1', eventCount: 2
    })), { timeout: 250 })
    await manager.close()
  })

  it('does not publish an in-flight monitor snapshot after the session closes', async () => {
    const { manager, activeRoom, dependencies } = setup({ snapshotPollMs: 5 })
    await manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee, homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    await vi.waitFor(() => expect(dependencies.createWallet).toHaveBeenCalledOnce())
    await new Promise((resolve) => setTimeout(resolve, 20))

    const originalSnapshot = activeRoom.snapshot.getMockImplementation()!
    let snapshotStarted!: () => void
    let releaseSnapshot!: () => void
    const started = new Promise<void>((resolve) => { snapshotStarted = resolve })
    const gate = new Promise<void>((resolve) => { releaseSnapshot = resolve })
    activeRoom.snapshot.mockImplementationOnce(async () => {
      snapshotStarted()
      await gate
      const snapshot = await originalSnapshot()
      return { ...snapshot, convergenceHash: secondHash }
    })
    await started
    await manager.close()
    const lateSubscriber = vi.fn()
    manager.subscribe(lateSubscriber)

    releaseSnapshot()
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(lateSubscriber).not.toHaveBeenCalled()
  })

  it('rechecks canonical convergence before a direct financial manager invocation', async () => {
    const { manager, activeRoom, wallet } = setup()
    const created = await manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    const snapshot = await activeRoom.snapshot()
    activeRoom.snapshot.mockResolvedValue({ ...snapshot, converged: false, peerAckCount: 0 })

    await expect(manager.fundFixture({
      fixtureId: 'fixture-1',
      capabilityVersion: created.capabilities.version
    })).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE', status: 'stale-capability-version' })
    expect(wallet.sendVaultAction).not.toHaveBeenCalled()
    expect(activeRoom.reserveLocalEvents).not.toHaveBeenCalled()
  })

  it('aborts before wallet send when the connection epoch changes during reconciliation', async () => {
    const { manager, activeRoom, wallet, dependencies } = setup()
    const originalSnapshot = activeRoom.snapshot.getMockImplementation()!
    let connectionEpoch = 'epoch-1'
    activeRoom.snapshot.mockImplementation(async () => ({
      ...await originalSnapshot(),
      networkStatus: 'online' as const,
      connectedPeerCount: 1,
      connectionEpoch,
      freshPeerAckCount: 3
    }))
    wallet.verifyReadiness.mockResolvedValue({
      readiness: 'ready',
      allowance: { current: 42n, required: 42n, exact: true, sufficient: true }
    })
    wallet.reconcileVaultAction.mockImplementation(async (action: { kind: string }) => {
      if (action.kind === 'fund') connectionEpoch = 'epoch-2'
      return { state: 'unknown' }
    })
    await manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee, homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    await vi.waitFor(() => expect(dependencies.createWallet).toHaveBeenCalledOnce())
    const reviewed = await manager.getSnapshot({ fixtureId: 'fixture-1' })

    await expect(manager.fundFixture({
      fixtureId: 'fixture-1', capabilityVersion: reviewed.capabilities.version
    })).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE', status: 'room-generation-changed' })

    expect(activeRoom.reserveLocalEvents).toHaveBeenCalledOnce()
    expect(wallet.sendVaultAction).not.toHaveBeenCalled()
  })

  it('fails financial capabilities closed when wallet initialization fails', async () => {
    const { manager, activeRoom, dependencies } = setup({
      createWallet: vi.fn(async () => { throw new Error('rpc unavailable') })
    })
    await manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee, homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    await vi.waitFor(() => expect(dependencies.createWallet).toHaveBeenCalledOnce())

    const snapshot = await manager.getSnapshot({ fixtureId: 'fixture-1' })

    expect(snapshot.wallet.phase).not.toBe('ready')
    expect(snapshot.capabilities.commands.fundFixture).toEqual({ allowed: false, reason: 'WALLET_UNAVAILABLE' })
    await expect(manager.fundFixture({
      fixtureId: 'fixture-1', capabilityVersion: snapshot.capabilities.version
    })).rejects.toMatchObject({ code: 'WALLET_UNAVAILABLE' })
    expect(activeRoom.reserveLocalEvents).not.toHaveBeenCalled()
  })

  it('projects wallet action-window rejection into the authoritative capability', async () => {
    const { manager, wallet } = setup()
    wallet.estimateVaultAction.mockRejectedValue(Object.assign(new Error('closed'), { code: 'ACTION_NOT_ALLOWED' }))
    await manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee, homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })

    await vi.waitFor(async () => {
      const snapshot = await manager.getSnapshot({ fixtureId: 'fixture-1' })
      expect(snapshot.wallet.phase).toBe('ready')
      expect(snapshot.capabilities.commands.fundFixture).toEqual({ allowed: false, reason: 'WINDOW_CLOSED' })
    })
  })

  it('keeps approval capability closed when wallet readiness fails but term reads still succeed', async () => {
    const captainRoom = room('homeCaptain')
    appendDisputeWorkflow(captainRoom)
    captainRoom._events.pop()
    const { manager, wallet, dependencies } = setup({ createRoom: vi.fn(async () => captainRoom) })
    await manager.joinFixture({ fixtureId: 'fixture-1', invite: 'invite-home', role: 'homeCaptain' })
    await vi.waitFor(() => expect(dependencies.createWallet).toHaveBeenCalledOnce())
    wallet.verifyReadiness.mockRejectedValue(Object.assign(new Error('rpc failed'), { code: 'RPC_FAILED' }))
    wallet.readApprovalTerms.mockResolvedValue({ nonce: 0n, deadline: 2_000_000_000n })

    const snapshot = await manager.getSnapshot({ fixtureId: 'fixture-1' })

    expect(snapshot.wallet.phase).toBe('unavailable')
    expect(snapshot.capabilities.commands['acceptReport:home']).toEqual({ allowed: false, reason: 'RPC_UNAVAILABLE' })
    expect(wallet.readApprovalTerms).not.toHaveBeenCalled()
  })

  it('refuses to sign when approval terms change after the reviewed capability version', async () => {
    const captainRoom = room('homeCaptain')
    appendDisputeWorkflow(captainRoom)
    captainRoom._events.pop()
    const { manager, wallet } = setup({ createRoom: vi.fn(async () => captainRoom) })
    await manager.joinFixture({ fixtureId: 'fixture-1', invite: 'invite-home', role: 'homeCaptain' })
    wallet.readApprovalTerms.mockReset()
    wallet.readApprovalTerms
      .mockResolvedValueOnce({ nonce: 7n, deadline: 2_000_000_007n })
      .mockResolvedValueOnce({ nonce: 7n, deadline: 2_000_000_007n })
      .mockResolvedValueOnce({ nonce: 8n, deadline: 2_000_000_008n })
    const reviewed = await manager.getSnapshot({ fixtureId: 'fixture-1' })

    await expect(manager.acceptReport({
      fixtureId: 'fixture-1', captain: 'home', capabilityVersion: reviewed.capabilities.version
    })).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE', status: 'stale-capability-version' })

    expect(wallet.signApproval).not.toHaveBeenCalled()
  })

  it('does not verify a settlement event with same-hash evidence from another wallet action', async () => {
    const refereeRoom = room('referee')
    appendDisputeWorkflow(refereeRoom)
    refereeRoom._events.splice(-2, 2)
    const referee = setup({ createRoom: vi.fn(async () => refereeRoom) })
    await referee.manager.joinFixture({ fixtureId: 'fixture-1', invite: 'invite-referee', role: 'referee' })
    await referee.manager.proposeReport({ fixtureId: 'fixture-1' })
    const reportHash = refereeRoom._events.at(-1)?.payload.reportHash as string

    const homeRoom = room('homeCaptain')
    homeRoom._events.push(...refereeRoom._events.map((event) => ({ ...event })))
    const home = setup({ createRoom: vi.fn(async () => homeRoom) })
    await home.manager.joinFixture({ fixtureId: 'fixture-1', invite: 'invite-home', role: 'homeCaptain' })
    await home.manager.acceptReport({ fixtureId: 'fixture-1', captain: 'home' })

    const awayRoom = room('awayCaptain')
    awayRoom._events.push(...refereeRoom._events.map((event) => ({ ...event })))
    const away = setup({
      createRoom: vi.fn(async () => awayRoom),
      recoverApprovalSigner: vi.fn(async () => '0x2222222222222222222222222222222222222222')
    })
    await away.manager.joinFixture({ fixtureId: 'fixture-1', invite: 'invite-away', role: 'awayCaptain' })
    await away.manager.acceptReport({ fixtureId: 'fixture-1', captain: 'away' })

    refereeRoom._events.push(
      ...homeRoom._events.filter((event) => event.eventType === 'reportAcceptance')
        .map((event, index) => ({ ...event, eventId: `home-proof-acceptance-${index}`, lamportTime: 20 + index })),
      ...awayRoom._events.filter((event) => event.eventType === 'reportAcceptance')
        .map((event, index) => ({ ...event, eventId: `away-proof-acceptance-${index}`, lamportTime: 30 + index })),
      {
        eventId: 'forged-settlement', fixtureId: 'fixture-1', eventType: 'settlementReceipt',
        payload: { action: 'settle', reportHash, transactionHash: hash }, writerPublicKey: 'organizer-public',
        writerRole: 'organizer', lamportTime: 99, previousEventHash: hash,
        createdAt: '2026-07-12T00:05:00.000Z', signature: 'signed'
      }
    )

    const snapshot = await referee.manager.getSnapshot({ fixtureId: 'fixture-1' })
    expect(snapshot.canonical.settlement).not.toBeNull()
    expect(snapshot.proof.settlementReceiptVerified).toBe(false)
  })

  it('waits for known wallet receipts before appending funded and settlement receipt events', async () => {
    const organizerRoom = room('organizer')
    const homeRoom = room('homeCaptain')
    const awayRoom = room('awayCaptain')
    const organizer = setup({ createRoom: vi.fn(async () => organizerRoom) })
    const home = setup({ createRoom: vi.fn(async () => homeRoom) })
    const away = setup({
      createRoom: vi.fn(async () => awayRoom),
      recoverApprovalSigner: vi.fn(async () => '0x2222222222222222222222222222222222222222')
    })

    await organizer.manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    await organizer.manager.fundFixture({ fixtureId: 'fixture-1' })
    organizerRoom._events.push({
      eventId: 'full-time-1',
      fixtureId: 'fixture-1',
      writerPublicKey: 'referee-public',
      writerRole: 'referee',
      lamportTime: 3,
      eventType: 'fullTime',
      payload: { minute: 90 },
      previousEventHash: hash,
      createdAt: '2026-07-12T00:00:00.000Z',
      signature: 'signed'
    })
    organizerRoom._events.push({
      eventId: 'proposal-1',
      fixtureId: 'fixture-1',
      writerPublicKey: 'referee-public',
      writerRole: 'referee',
      lamportTime: 4,
      eventType: 'reportProposal',
      payload: {
        action: 'proposeReport',
        reportHash: hash,
        contentRevisionHash: computeContentRevisionHash({
          fixtureId: 'fixture-1',
          homeTeamName: 'Home',
          awayTeamName: 'Away',
          organizerPublicKey: 'organizer-public',
          refereePublicKey: 'referee-public',
          homeCaptainPublicKey: 'home-public',
          awayCaptainPublicKey: 'away-public',
          refereeFeeUnits: 42n
        }, organizerRoom._events as never),
        transactionHash: hash
      },
      previousEventHash: hash,
      createdAt: '2026-07-12T00:00:00.000Z',
      signature: 'signed'
    })
    homeRoom._events.push(...organizerRoom._events.map((event) => ({ ...event })))
    awayRoom._events.push(...organizerRoom._events.map((event) => ({ ...event })))
    await home.manager.joinFixture({ fixtureId: 'fixture-1', invite: 'invite-home', role: 'homeCaptain' })
    await away.manager.joinFixture({ fixtureId: 'fixture-1', invite: 'invite-away', role: 'awayCaptain' })
    await home.manager.acceptReport({ fixtureId: 'fixture-1', captain: 'home' })
    await away.manager.acceptReport({ fixtureId: 'fixture-1', captain: 'away' })
    organizerRoom._events.push(...homeRoom._events
      .filter((event) => event.eventType === 'reportAcceptance')
      .map((event, index) => ({
        ...event,
        eventId: `home-acceptance-${index}`,
        lamportTime: 5 + index,
        previousEventHash: hash
      })))
    organizerRoom._events.push(...awayRoom._events
      .filter((event) => event.eventType === 'reportAcceptance')
      .map((event, index) => ({
        ...event,
        eventId: `away-acceptance-${index}`,
        lamportTime: 6 + index,
        previousEventHash: hash
      })))

    const snapshot = await organizer.manager.settleFixture({ fixtureId: 'fixture-1' })

    expect(organizer.wallet.waitForReceipt).toHaveBeenNthCalledWith(1, { kind: 'approveFunding', amount: 42n }, hash)
    expect(organizer.wallet.waitForReceipt).toHaveBeenNthCalledWith(2, { kind: 'fund', attemptGeneration: 0 }, hash)
    expect(organizer.wallet.waitForReceipt).toHaveBeenNthCalledWith(3, expect.objectContaining({ kind: 'settle' }), hash)
    expect(organizerRoom._events
      .map((event) => event.eventType)
      .filter((eventType) => ['fixtureCreated', 'fixtureFunded', 'settlementReceipt'].includes(String(eventType)))
    ).toEqual([
      'fixtureCreated',
      'fixtureFunded',
      'settlementReceipt'
    ])
    expect(snapshot).toEqual({ state: 'confirmed', hash })
  })

  it('skips funding approval only when verified allowance is exact and sufficient', async () => {
    const organizerRoom = room('organizer')
    const order: string[] = []
    organizerRoom.reserveLocalEvents.mockImplementation(async (request: { events: ReadonlyArray<Record<string, unknown>> }) => {
      order.push('reserve')
      return request.events.map((draft, index) => ({
        eventId: `reserved-${index}`,
        eventType: draft.eventType,
        createdAt: '2026-07-12T00:00:00.000Z',
        lamportTime: 1,
        previousEventHash: null,
        materialize: vi.fn(async (payload?: unknown) => {
          order.push(`materialize:${String(draft.eventType)}`)
          const event = {
            eventId: `reserved-${index}`,
            eventType: draft.eventType,
            createdAt: '2026-07-12T00:00:00.000Z',
            payload: { ...(draft.staticPayload as Record<string, unknown> | undefined), ...(payload as Record<string, unknown> | undefined) },
            fixtureId: 'fixture-1',
            writerPublicKey: 'organizer-public',
            writerRole: 'organizer',
            lamportTime: 1,
            previousEventHash: null,
            signature: 'signed'
          }
          organizerRoom._events.push(event)
          return event
        })
      }))
    })
    const exactAllowanceWallet = {
      status: vi.fn(() => ({ readiness: 'ready', address: '0x9999999999999999999999999999999999999999' })),
      verifyReadiness: vi.fn(async () => ({
        readiness: 'ready',
        allowance: {
          owner: '0x9999999999999999999999999999999999999999',
          spender: '0x3333333333333333333333333333333333333333',
          token: '0x4444444444444444444444444444444444444444',
          amount: 42n,
          required: 42n,
          exact: true,
          sufficient: true
        }
      })),
      estimateVaultAction: vi.fn(async () => ({ actionId: secondHash, fee: 1n, feeRate: 1n, wdkEstimatedFee: 1n })),
      sendVaultAction: vi.fn(async (action: { kind: string }) => {
        order.push(`send:${action.kind}`)
        return { hash, state: 'submitted', action }
      }),
      waitForReceipt: vi.fn(async (action: { kind: string }, txHash: string) => {
        order.push(`receipt:${action.kind}`)
        return { hash: txHash, state: 'confirmed' }
      }),
      signApproval: vi.fn(),
      reconcileVaultAction: vi.fn(async () => ({ state: 'unknown' })),
      close: vi.fn(async () => undefined)
    }
    const { manager } = setup({
      createRoom: vi.fn(async () => organizerRoom),
      createWallet: vi.fn(async () => exactAllowanceWallet)
    })
    await manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })

    await manager.fundFixture({ fixtureId: 'fixture-1' })

    expect(exactAllowanceWallet.sendVaultAction).toHaveBeenCalledOnce()
    expect(exactAllowanceWallet.sendVaultAction).toHaveBeenCalledWith({ kind: 'fund', attemptGeneration: 0 })
    expect(exactAllowanceWallet.waitForReceipt).toHaveBeenCalledWith({ kind: 'fund', attemptGeneration: 0 }, hash)
    expect(order).toEqual(['reserve', 'send:fund', 'receipt:fund', 'materialize:fixtureFunded'])
  })

  it('hashes captain dispute reasons in main and appends only the hash', async () => {
    const captainRoom = room('homeCaptain')
    appendDisputeWorkflow(captainRoom)
    captainRoom._events.pop()
    const proposedReportHash = captainRoom._events.find((event) => event.eventType === 'reportProposal')
      ?.payload.reportHash as string
    const order: string[] = []
    captainRoom.reserveLocalEvents.mockImplementation(async (request: { events: ReadonlyArray<Record<string, unknown>> }) => {
      order.push('reserve')
      return request.events.map((draft, index) => ({
        eventId: `reserved-${index}`,
        eventType: draft.eventType,
        createdAt: '2026-07-12T00:00:00.000Z',
        lamportTime: 1,
        previousEventHash: null,
        materialize: vi.fn(async (payload?: unknown) => {
          order.push(`materialize:${String(draft.eventType)}`)
          const event = {
            eventId: `reserved-${index}`,
            eventType: draft.eventType,
            createdAt: '2026-07-12T00:00:00.000Z',
            payload: { ...(draft.staticPayload as Record<string, unknown> | undefined), ...(payload as Record<string, unknown> | undefined) },
            fixtureId: 'fixture-1',
            writerPublicKey: 'home-public',
            writerRole: 'homeCaptain',
            lamportTime: 1,
            previousEventHash: null,
            signature: 'signed'
          }
          captainRoom._events.push(event)
          return event
        })
      }))
    })
    const disputeWallet = {
      status: vi.fn(() => ({ readiness: 'ready', address: '0x1111111111111111111111111111111111111111' })),
      verifyReadiness: vi.fn(async () => ({
        readiness: 'ready',
        allowance: { exact: false, sufficient: false }
      })),
      estimateVaultAction: vi.fn(async () => ({ actionId: secondHash, fee: 1n, feeRate: 1n, wdkEstimatedFee: 1n })),
      sendVaultAction: vi.fn(async (action: { kind: string }) => {
        order.push(`send:${action.kind}`)
        return { hash, state: 'submitted', action }
      }),
      waitForReceipt: vi.fn(async (action: { kind: string }, txHash: string) => {
        order.push(`receipt:${action.kind}`)
        return {
          hash: txHash,
          state: 'confirmed',
          evidence: {
            actionId: secondHash,
            kind: action.kind,
            txHash,
            sender: '0x1111111111111111111111111111111111111111',
            destination: '0x3333333333333333333333333333333333333333',
            calldataHash: `0x${'6'.repeat(64)}`,
            nonce: 1n,
            gasLimit: 1n,
            maxFeePerGas: 1n,
            contractFixtureId: hash,
            fixtureConfigHash: hash,
            reportHash: action.expectedReportHash,
            blockHash: `0x${'7'.repeat(64)}`,
            blockNumber: 1n,
            primaryRpcHost: 'rpc-primary.matchseal.dev',
            verificationRpcHost: 'rpc-verify.matchseal.dev'
          }
        }
      }),
      signApproval: vi.fn(),
      reconcileVaultAction: vi.fn(async () => ({ state: 'unknown' })),
      close: vi.fn(async () => undefined)
    }
    const { manager } = setup({
      createRoom: vi.fn(async () => captainRoom),
      createWallet: vi.fn(async () => disputeWallet)
    })
    await manager.joinFixture({ fixtureId: 'fixture-1', invite: 'invite-home', role: 'homeCaptain' })

    const result = await manager.openDispute({
      fixtureId: 'fixture-1',
      captain: 'home',
      reason: 'Score sheet needs review'
    })

    const dispute = captainRoom._events.find((event) => event.eventType === 'reportDispute')
    expect(order).toEqual(['reserve', 'send:openDispute', 'receipt:openDispute', 'materialize:reportDispute'])
    expect(disputeWallet.sendVaultAction).toHaveBeenCalledWith({
      kind: 'openDispute',
      reasonHash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      expectedReportHash: proposedReportHash,
      attemptGeneration: 0
    })
    expect(dispute?.payload).toEqual({
      reportHash: proposedReportHash,
      reasonHash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      transactionHash: hash
    })
    expect(JSON.stringify(captainRoom._events)).not.toContain('Score sheet needs review')
    expect(result).toEqual({ reportHash: proposedReportHash, hash, state: 'confirmed' })
  })

  it('reserves and receipt-confirms report proposal before replicating strict transaction evidence', async () => {
    const refereeRoom = room('referee')
    refereeRoom._events.push({
      eventId: 'fixture-created-proposal', fixtureId: 'fixture-1', eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(fixture) },
      writerPublicKey: 'organizer-public', writerRole: 'organizer', lamportTime: 0,
      previousEventHash: null, createdAt: '2026-07-12T00:00:00.000Z', signature: 'signed'
    }, {
      eventId: 'fixture-funded-proposal', fixtureId: 'fixture-1', eventType: 'fixtureFunded',
      payload: { transactionHash: hash }, writerPublicKey: 'organizer-public', writerRole: 'organizer', lamportTime: 1,
      previousEventHash: hash, createdAt: '2026-07-12T00:00:30.000Z', signature: 'signed'
    }, {
      eventId: 'full-time-proposal', fixtureId: 'fixture-1', eventType: 'fullTime', payload: { minute: 90 },
      writerPublicKey: 'referee-public', writerRole: 'referee', lamportTime: 2,
      previousEventHash: hash, createdAt: '2026-07-12T00:01:00.000Z', signature: 'signed'
    })
    const { manager, wallet } = setup({ createRoom: vi.fn(async () => refereeRoom) })
    await manager.joinFixture({ fixtureId: 'fixture-1', invite: 'invite-referee', role: 'referee' })
    const snapshot = await refereeRoom.snapshot()
    const reportHash = snapshot.reportHash as `0x${string}`
    const contentRevisionHash = computeContentRevisionHash(fixture, refereeRoom._events as never)
    wallet.waitForReceipt.mockResolvedValueOnce({ hash, state: 'pending' })

    await expect(manager.proposeReport({ fixtureId: 'fixture-1' }))
      .resolves.toEqual({ state: 'pending', hash })
    expect(refereeRoom._events.some((event) => event.eventType === 'reportProposal')).toBe(false)

    wallet.reconcileVaultAction.mockResolvedValueOnce({ hash, state: 'pending' })
    wallet.waitForReceipt.mockResolvedValueOnce({
      hash,
      state: 'confirmed',
      evidence: verifiedActionEvidence({
        kind: 'proposeReport', reportHash, expectedReportHash: reportHash
      }, hash)
    })
    await expect(manager.proposeReport({ fixtureId: 'fixture-1' }))
      .resolves.toEqual({ state: 'confirmed', hash })
    expect(refereeRoom._events.at(-1)?.payload).toEqual({
      action: 'proposeReport', reportHash, contentRevisionHash, transactionHash: hash
    })
    expect(wallet.sendVaultAction).toHaveBeenCalledTimes(1)
  })

  it('confirms organizer dispute resolution before appending outcome-specific terminal evidence', async () => {
    const organizerRoom = room('organizer')
    const { manager, wallet } = setup({ createRoom: vi.fn(async () => organizerRoom) })
    await manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    appendDisputeWorkflow(organizerRoom)

    await manager.resolveDispute({ fixtureId: 'fixture-1', outcome: 'PAY_REFEREE', reason: 'Organizer ruling' })

    expect(wallet.waitForReceipt).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        kind: 'resolveDispute', outcome: 'PAY_REFEREE',
        reasonHash: expect.stringMatching(/^0x[0-9a-f]{64}$/), attemptGeneration: 0
      }),
      hash
    )
    expect(organizerRoom._events.map((event) => event.eventType).slice(-1)).toEqual(['settlementReceipt'])
  })

  it('confirms organizer refund before appending refund evidence', async () => {
    const organizerRoom = room('organizer')
    const { manager, wallet } = setup({ createRoom: vi.fn(async () => organizerRoom) })
    await manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    organizerRoom._events.push({
      eventId: 'fixture-funded-refund', fixtureId: 'fixture-1', eventType: 'fixtureFunded',
      payload: { transactionHash: hash }, writerPublicKey: 'organizer-public', writerRole: 'organizer',
      lamportTime: 2, previousEventHash: hash, createdAt: '2026-07-12T00:01:00.000Z', signature: 'signed'
    })

    await manager.refundFixture({ fixtureId: 'fixture-1' })

    expect(wallet.waitForReceipt).toHaveBeenCalledWith({ kind: 'refund', attemptGeneration: 0 }, hash)
    expect(organizerRoom._events.map((event) => event.eventType)).toEqual([
      'fixtureCreated',
      'fixtureFunded',
      'organizerRefundReceipt'
    ])
  })

  it('allows any configured role to confirm timeout before appending timeout evidence', async () => {
    const captainRoom = room('homeCaptain')
    const { manager, dependencies, wallet } = setup({ createRoom: vi.fn(async () => captainRoom) })
    await manager.joinFixture({ fixtureId: 'fixture-1', invite: 'invite-home', role: 'homeCaptain' })
    appendDisputeWorkflow(captainRoom, { funded: true })

    await manager.finalizeDisputeTimeout({ fixtureId: 'fixture-1' })

    expect(dependencies.createWallet).toHaveBeenCalledWith(
      expect.objectContaining({ fixtureId: 'fixture-1' }),
      'homeCaptain',
      expect.objectContaining({ signal: expect.any(AbortSignal), onCreated: expect.any(Function) })
    )
    expect(wallet.waitForReceipt).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'finalizeDisputeTimeout', attemptGeneration: 0
    }), hash)
    expect(captainRoom._events.at(-1)?.eventType).toBe('disputeTimeoutReceipt')
  })

  it('builds proof from live snapshot evidence and writes only to the main-approved destination', async () => {
    const organizerRoom = room('organizer')
    const { manager, dependencies } = setup({ createRoom: vi.fn(async () => organizerRoom) })
    await manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    organizerRoom._events.push({
      eventId: 'full-time-proof', fixtureId: 'fixture-1', eventType: 'fullTime', payload: { minute: 90 },
      writerPublicKey: 'referee-public', writerRole: 'referee', lamportTime: 2, previousEventHash: hash,
      createdAt: '2026-07-12T00:02:00.000Z', signature: 'signed'
    })

    const result = await manager.exportProof({ fixtureId: 'fixture-1' })

    expect(dependencies.chooseProofPath).toHaveBeenCalledWith('matchseal-fixture-1-proof.json')
    expect(dependencies.writeProofAtomic).toHaveBeenCalledWith(
      '/approved/matchseal-proof.json',
      expect.stringContaining('"schemaVersion": 1')
    )
    expect(result).toEqual({ canceled: false, fileName: 'matchseal-proof.json', verifiedReceiptCount: 0 })
  })

  it('closes room-bound services in reverse order once', async () => {
    const order: string[] = []
    const closingRoom = room('organizer')
    closingRoom.close = vi.fn(async () => { order.push('room') })
    const { manager } = setup({
      createRoom: vi.fn(async () => closingRoom),
      createAssistant: vi.fn(async () => ({
        draftIncident: vi.fn(async () => ({ needsHumanReview: true, source: 'qvac-local' })),
        retrieveRuleCards: vi.fn(),
        status: vi.fn(() => ({ lifecycle: 'idle' })),
        close: vi.fn(async () => { order.push('assistant') })
      })),
      createWallet: vi.fn(async () => ({
        status: vi.fn(() => ({ readiness: 'ready', address: '0x9999999999999999999999999999999999999999' })),
        verifyReadiness: vi.fn(async () => ({
          readiness: 'ready',
          allowance: { exact: false, sufficient: false }
        })),
        estimateVaultAction: vi.fn(async () => ({ actionId: secondHash, fee: 1n, feeRate: 1n, wdkEstimatedFee: 1n })),
        sendVaultAction: vi.fn(async () => ({ hash, state: 'submitted' })),
        waitForReceipt: vi.fn(async (_action: unknown, txHash: string) => ({ hash: txHash, state: 'confirmed' })),
        signApproval: vi.fn(),
        reconcileVaultAction: vi.fn(),
        close: vi.fn(async () => { order.push('wallet') })
      }))
    })
    await manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    await manager.draftIncident({ fixtureId: 'fixture-1', note: 'review this incident' })
    await manager.fundFixture({ fixtureId: 'fixture-1' })

    await Promise.all([manager.close(), manager.close()])

    expect(order).toEqual(['wallet', 'assistant', 'room'])
  })

  it('does not wait forever for a hung queued operation during shutdown', async () => {
    const closingRoom = room('organizer')
    let assistantStarted!: () => void
    const assistantStarting = new Promise<void>((resolve) => { assistantStarted = resolve })
    const { manager } = setup({
      createRoom: vi.fn(async () => closingRoom),
      createAssistant: vi.fn(async () => {
        assistantStarted()
        return new Promise(() => {})
      }),
      closeTimeoutMs: 10
    })
    await manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })

    void manager.draftIncident({ fixtureId: 'fixture-1', note: 'hang here' }).catch(() => undefined)
    await assistantStarting
    const closed = await Promise.race([
      manager.close().then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 100))
    ])

    expect(closed).toBe(true)
    expect(closingRoom.close).toHaveBeenCalledOnce()
    await expect(manager.getSnapshot({ fixtureId: 'fixture-1' })).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE' })
  })

  it('closes a room that resolves after manager shutdown and never installs it', async () => {
    const lateRoom = room('organizer')
    let resolveRoom!: () => void
    const roomReady = new Promise<void>((resolve) => { resolveRoom = resolve })
    const createStarted = vi.fn()
    const { manager } = setup({
      createRoom: vi.fn(async () => {
        createStarted()
        await roomReady
        return lateRoom
      }),
      closeTimeoutMs: 10
    })

    const creating = manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    }).catch((error: unknown) => error)
    while (createStarted.mock.calls.length === 0) await Promise.resolve()
    await manager.close()
    resolveRoom()
    const error = await creating
    await Promise.resolve()

    expect(error).toMatchObject({ code: 'ROOM_UNAVAILABLE' })
    expect(lateRoom.close).toHaveBeenCalled()
    await expect(manager.getSnapshot({ fixtureId: 'fixture-1' })).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE' })
  })

  it('owns and closes a provisional room when its first snapshot hangs', async () => {
    const provisionalRoom = room('organizer')
    let snapshotStarted!: () => void
    const started = new Promise<void>((resolve) => { snapshotStarted = resolve })
    provisionalRoom.snapshot.mockImplementation(async () => {
      snapshotStarted()
      return new Promise(() => {})
    })
    const { manager } = setup({
      createRoom: vi.fn(async () => provisionalRoom),
      closeTimeoutMs: 10
    })

    void manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    }).catch(() => undefined)
    await started
    await manager.close()

    expect(provisionalRoom.close).toHaveBeenCalledOnce()
  })

  it('owns and closes a wallet registered before a readiness factory hang', async () => {
    const activeRoom = room('organizer')
    const provisionalWallet = {
      status: vi.fn(() => ({ readiness: 'ready' })),
      verifyReadiness: vi.fn(async () => new Promise(() => {})),
      sendVaultAction: vi.fn(), waitForReceipt: vi.fn(), reconcileVaultAction: vi.fn(), signApproval: vi.fn(),
      close: vi.fn(async () => undefined)
    }
    let walletRegistered!: () => void
    const registered = new Promise<void>((resolve) => { walletRegistered = resolve })
    const { manager } = setup({
      createRoom: vi.fn(async () => activeRoom),
      createWallet: vi.fn(async (_fixture, _role, lifecycle) => {
        lifecycle.onCreated(provisionalWallet)
        walletRegistered()
        return new Promise(() => {})
      }),
      closeTimeoutMs: 10
    })
    await manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    void manager.fundFixture({ fixtureId: 'fixture-1' }).catch(() => undefined)
    await registered
    await manager.close()

    expect(provisionalWallet.close).toHaveBeenCalledOnce()
  })

  it('does not turn committed financial work into failure when a subscriber throws', async () => {
    const { manager, activeRoom } = setup()
    await manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    manager.subscribe(() => { throw new Error('renderer gone') })

    await expect(manager.fundFixture({ fixtureId: 'fixture-1' })).resolves.toEqual({ state: 'confirmed', hash })
    expect(activeRoom._events.at(-1)?.eventType).toBe('fixtureFunded')
  })

  it('returns public pending and retries the same durable operation before materialization', async () => {
    const activeRoom = room('organizer')
    const wallet = setup().wallet
    wallet.verifyReadiness.mockResolvedValue({
      readiness: 'ready',
      allowance: { exact: true, sufficient: true, amount: 42n, required: 42n }
    })
    wallet.waitForReceipt
      .mockResolvedValueOnce({ hash, state: 'pending' })
      .mockResolvedValueOnce({ hash, state: 'confirmed' })
    const { manager } = setup({
      createRoom: vi.fn(async () => activeRoom),
      createWallet: vi.fn(async () => wallet)
    })
    await manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })

    await expect(manager.fundFixture({ fixtureId: 'fixture-1' })).resolves.toEqual({ state: 'pending', hash })
    expect(activeRoom._events.some((event) => event.eventType === 'fixtureFunded')).toBe(false)
    await expect(manager.fundFixture({ fixtureId: 'fixture-1' })).resolves.toEqual({ state: 'confirmed', hash })

    const requests = activeRoom.reserveLocalEvents.mock.calls.map(([request]) => request)
    expect(requests).toHaveLength(1)
    expect(activeRoom.loadLocalEventOperation).toHaveBeenCalledWith('fixture-1:organizer:fund')
    expect(activeRoom._events.at(-1)?.eventType).toBe('fixtureFunded')
  })

  it('reconciles an exact durable pending operation after restart even when the new action window is closed', async () => {
    const activeRoom = room('organizer')
    const firstWallet = setup().wallet
    firstWallet.verifyReadiness.mockResolvedValue({
      readiness: 'ready', allowance: { exact: true, sufficient: true, amount: 42n, required: 42n }
    })
    firstWallet.waitForReceipt.mockResolvedValue({ hash, state: 'pending' })
    const first = setup({
      createRoom: vi.fn(async () => activeRoom), createWallet: vi.fn(async () => firstWallet)
    })
    await first.manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee, homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    await expect(first.manager.fundFixture({ fixtureId: 'fixture-1' })).resolves.toEqual({ state: 'pending', hash })
    await first.manager.close()

    const restartedWallet = setup().wallet
    restartedWallet.verifyReadiness.mockResolvedValue({
      readiness: 'ready', allowance: { exact: true, sufficient: true, amount: 42n, required: 42n }
    })
    restartedWallet.estimateVaultAction.mockRejectedValue(Object.assign(new Error('closed'), { code: 'ACTION_NOT_ALLOWED' }))
    restartedWallet.reconcileVaultAction.mockResolvedValue({ actionId: secondHash, hash, state: 'confirmed' })
    const restarted = setup({
      createRoom: vi.fn(async () => activeRoom), createWallet: vi.fn(async () => restartedWallet)
    })
    await restarted.manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee, homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })

    await expect(restarted.manager.fundFixture({ fixtureId: 'fixture-1' })).resolves.toEqual({ state: 'confirmed', hash })
    expect(restartedWallet.sendVaultAction).not.toHaveBeenCalled()
    expect(activeRoom._events.some((event) => event.eventType === 'fixtureFunded')).toBe(true)
  })

  it('rejects a pending PAY_REFEREE action when restart requests the opposite resolution', async () => {
    const activeRoom = room('organizer')
    const { manager, wallet } = setup({ createRoom: vi.fn(async () => activeRoom) })
    await manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee, homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    appendDisputeWorkflow(activeRoom)
    const reportHash = activeRoom._events.find((event) => event.eventType === 'reportProposal')?.payload.reportHash
    await activeRoom.reserveLocalEvents({
      operationKey: 'fixture-1:organizer:resolveDispute:attempt:0',
      operationBaseKey: 'fixture-1:organizer:resolveDispute', attemptGeneration: 0,
      walletAction: {
        kind: 'resolveDispute', outcome: 'PAY_REFEREE', reasonHash: hashReason('Organizer ruling'),
        expectedReportHash: reportHash, attemptGeneration: 0
      },
      actionFingerprint: secondHash,
      events: [{ eventType: 'settlementReceipt', staticPayload: {
        action: 'resolveDispute', outcome: 'PAY_REFEREE', reasonHash: hashReason('Organizer ruling'), reportHash
      }, dynamicTransactionHash: true }]
    })
    await vi.waitFor(async () => expect((await manager.getSnapshot({ fixtureId: 'fixture-1' })).wallet.phase).toBe('ready'))
    wallet.reconcileVaultAction.mockClear()
    wallet.sendVaultAction.mockClear()

    await expect(manager.resolveDispute({
      fixtureId: 'fixture-1', outcome: 'REFUND_ORGANIZER', reason: 'Organizer ruling'
    })).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE', status: 'durable-action-conflict' })
    expect(wallet.reconcileVaultAction).not.toHaveBeenCalled()
    expect(wallet.sendVaultAction).not.toHaveBeenCalled()
  })

  it('rejects a pending report-bound action when the canonical report changed before restart', async () => {
    const captainRoom = room('homeCaptain')
    appendDisputeWorkflow(captainRoom)
    captainRoom._events.pop()
    const currentReportHash = captainRoom._events.find((event) => event.eventType === 'reportProposal')?.payload.reportHash
    expect(currentReportHash).not.toBe(secondHash)
    const { manager, wallet } = setup({ createRoom: vi.fn(async () => captainRoom) })
    await manager.joinFixture({ fixtureId: 'fixture-1', invite: 'invite-home', role: 'homeCaptain' })
    await captainRoom.reserveLocalEvents({
      operationKey: 'fixture-1:homeCaptain:openDispute:attempt:0',
      operationBaseKey: 'fixture-1:homeCaptain:openDispute', attemptGeneration: 0,
      walletAction: {
        kind: 'openDispute', reasonHash: hashReason('Captain review'),
        expectedReportHash: secondHash, attemptGeneration: 0
      },
      actionFingerprint: secondHash,
      events: [{ eventType: 'reportDispute', staticPayload: {
        reportHash: secondHash, reasonHash: hashReason('Captain review')
      }, dynamicTransactionHash: true }]
    })
    await vi.waitFor(async () => expect((await manager.getSnapshot({ fixtureId: 'fixture-1' })).wallet.phase).toBe('ready'))
    wallet.reconcileVaultAction.mockClear()
    wallet.sendVaultAction.mockClear()

    await expect(manager.openDispute({
      fixtureId: 'fixture-1', captain: 'home', reason: 'Captain review'
    })).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE', status: 'durable-action-conflict' })
    expect(wallet.reconcileVaultAction).not.toHaveBeenCalled()
    expect(wallet.sendVaultAction).not.toHaveBeenCalled()
  })

  it('rejects pending settlement when stored approval terms differ from replicated approvals', async () => {
    const activeRoom = room('organizer')
    const { manager, wallet } = setup({ createRoom: vi.fn(async () => activeRoom) })
    await manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee, homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    appendDisputeWorkflow(activeRoom)
    activeRoom._events.pop()
    const reportHash = activeRoom._events.find((event) => event.eventType === 'reportProposal')?.payload.reportHash as string
    activeRoom._events.push(
      {
        eventId: 'home-current-acceptance', fixtureId: 'fixture-1', eventType: 'reportAcceptance',
        payload: { reportHash, approval: publicAcceptance('home', reportHash, '0') },
        writerPublicKey: 'home-public', writerRole: 'homeCaptain', lamportTime: 10,
        previousEventHash: hash, createdAt: '2026-07-12T00:04:00.000Z', signature: 'signed'
      },
      {
        eventId: 'away-current-acceptance', fixtureId: 'fixture-1', eventType: 'reportAcceptance',
        payload: { reportHash, approval: publicAcceptance('away', reportHash, '1') },
        writerPublicKey: 'away-public', writerRole: 'awayCaptain', lamportTime: 11,
        previousEventHash: hash, createdAt: '2026-07-12T00:04:01.000Z', signature: 'signed'
      }
    )
    await activeRoom.reserveLocalEvents({
      operationKey: 'fixture-1:organizer:settle:attempt:0',
      operationBaseKey: 'fixture-1:organizer:settle', attemptGeneration: 0,
      walletAction: {
        kind: 'settle',
        homeApproval: { reportHash, nonce: '9', deadline: '2000000000', signature },
        awayApproval: { reportHash, nonce: '1', deadline: '2000000000', signature },
        expectedReportHash: reportHash, attemptGeneration: 0
      },
      actionFingerprint: secondHash,
      events: [{ eventType: 'settlementReceipt', staticPayload: { action: 'settle', reportHash }, dynamicTransactionHash: true }]
    })
    await vi.waitFor(async () => expect((await manager.getSnapshot({ fixtureId: 'fixture-1' })).wallet.phase).toBe('ready'))
    wallet.reconcileVaultAction.mockClear()
    wallet.sendVaultAction.mockClear()

    await expect(manager.settleFixture({ fixtureId: 'fixture-1' }))
      .rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE', status: 'durable-action-conflict' })
    expect(wallet.reconcileVaultAction).not.toHaveBeenCalled()
    expect(wallet.sendVaultAction).not.toHaveBeenCalled()
  })

  it('cancels an outbox head only after the wallet journal proves pre-broadcast cancellation', async () => {
    const activeRoom = room('organizer')
    const wallet = setup().wallet
    wallet.verifyReadiness.mockResolvedValue({ readiness: 'ready', allowance: { exact: true, sufficient: true } })
    wallet.sendVaultAction.mockRejectedValueOnce(Object.assign(new Error('not allowed'), { code: 'ACTION_NOT_ALLOWED' }))
    wallet.reconcileVaultAction
      .mockResolvedValueOnce({ state: 'unknown' })
      .mockResolvedValueOnce({ actionId: secondHash, state: 'cancelled' })
    const { manager } = setup({
      createRoom: vi.fn(async () => activeRoom),
      createWallet: vi.fn(async () => wallet)
    })
    await manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })

    await expect(manager.fundFixture({ fixtureId: 'fixture-1' })).rejects.toThrow('not allowed')
    const request = activeRoom.reserveLocalEvents.mock.calls[0]?.[0]
    expect(activeRoom.cancelLocalEvents).toHaveBeenCalledWith(
      request.operationKey,
      request.actionFingerprint,
      { actionId: secondHash, operationFingerprint: request.actionFingerprint, state: 'cancelled' }
    )
  })

  it('reconstructs PAY_REFEREE proof from the exact replicated resolution action after restart', async () => {
    const activeRoom = room('organizer')
    const first = setup({ createRoom: vi.fn(async () => activeRoom) })
    await first.manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    appendDisputeWorkflow(activeRoom)
    await first.manager.resolveDispute({ fixtureId: 'fixture-1', outcome: 'PAY_REFEREE', reason: 'Organizer ruling' })
    const terminal = activeRoom._events.at(-1)
    const reasonHash = terminal?.payload.reasonHash as `0x${string}`
    const reportHash = terminal?.payload.reportHash as `0x${string}`
    await first.manager.close()

    const restartedWallet = setup().wallet
    restartedWallet.reconcileVaultAction.mockImplementation(async (action: Record<string, unknown>) => ({
      actionId: secondHash,
      state: 'confirmed',
      hash,
      evidence: {
        actionId: secondHash,
        kind: 'resolveDispute',
        outcome: 'PAY_REFEREE',
        reasonHash,
        reportHash,
        txHash: hash,
        sender: '0x9999999999999999999999999999999999999999',
        destination: '0x3333333333333333333333333333333333333333',
        calldataHash: `0x${'6'.repeat(64)}`,
        nonce: 1n,
        gasLimit: 1n,
        maxFeePerGas: 1n,
        contractFixtureId: hash,
        fixtureConfigHash: computeFixtureConfigurationHash(fixture),
        blockHash: `0x${'7'.repeat(64)}`,
        blockNumber: 1n,
        primaryRpcHost: 'rpc-primary.matchseal.dev',
        verificationRpcHost: 'rpc-verify.matchseal.dev'
      }
    }))
    const restarted = setup({
      createRoom: vi.fn(async () => activeRoom),
      createWallet: vi.fn(async () => restartedWallet)
    })
    await restarted.manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })

    await expect(restarted.manager.exportProof({ fixtureId: 'fixture-1' })).resolves.toEqual({
      canceled: false,
      fileName: 'matchseal-proof.json',
      verifiedReceiptCount: 1
    })
    expect(restartedWallet.reconcileVaultAction).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'resolveDispute',
      outcome: 'PAY_REFEREE',
      reasonHash,
      expectedReportHash: reportHash,
      attemptGeneration: 0
    }))
    expect(restartedWallet.reconcileVaultAction).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'settle' }))
  })

  it('preserves REFUND_ORGANIZER resolution evidence across restart without inventing settlement', async () => {
    const activeRoom = room('organizer')
    const first = setup({ createRoom: vi.fn(async () => activeRoom) })
    await first.manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    appendDisputeWorkflow(activeRoom)
    await first.manager.resolveDispute({ fixtureId: 'fixture-1', outcome: 'REFUND_ORGANIZER', reason: 'Refund ruling' })
    expect(activeRoom._events.at(-1)?.payload).toEqual(expect.objectContaining({
      action: 'resolveDispute',
      outcome: 'REFUND_ORGANIZER',
      transactionHash: hash
    }))
    const terminal = activeRoom._events.at(-1)!
    const terminalReportHash = terminal.payload.reportHash as `0x${string}`
    const terminalReasonHash = terminal.payload.reasonHash as `0x${string}`
    await first.manager.close()

    const restartedWallet = setup().wallet
    restartedWallet.reconcileVaultAction.mockResolvedValue({
      actionId: secondHash,
      state: 'confirmed',
      hash,
      evidence: {
        ...verifiedActionEvidence({
          kind: 'resolveDispute', outcome: 'REFUND_ORGANIZER', reasonHash: terminalReasonHash,
          expectedReportHash: terminalReportHash
        }, hash),
        kind: 'resolveDispute',
        outcome: 'REFUND_ORGANIZER',
        reasonHash: terminalReasonHash,
        reportHash: terminalReportHash
      }
    })
    const restarted = setup({
      createRoom: vi.fn(async () => activeRoom),
      createWallet: vi.fn(async () => restartedWallet)
    })
    await restarted.manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42',
      refereeProfile: publicProfiles.referee,
      homeCaptainProfile: publicProfiles.homeCaptain,
      awayCaptainProfile: publicProfiles.awayCaptain
    })
    await expect(restarted.manager.exportProof({ fixtureId: 'fixture-1' })).resolves.toEqual({
      canceled: false,
      fileName: 'matchseal-proof.json',
      verifiedReceiptCount: 1
    })
    expect(restartedWallet.reconcileVaultAction).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'resolveDispute', outcome: 'REFUND_ORGANIZER', reasonHash: terminalReasonHash,
      expectedReportHash: terminalReportHash, attemptGeneration: 0
    }))
    expect(restarted.dependencies.projectProof).toHaveBeenCalledWith(expect.objectContaining({
      receipts: [expect.objectContaining({ purpose: 'refund', verificationStatus: 'verified' })]
    }))
  })
})

import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ACCEPT_REPORT_ACTION, computeContentRevisionHash } from '@matchseal/domain'
import { summarizeProof } from '@matchseal/proof'

import { DesktopServiceManager } from '../src/main/service-manager.js'

const hash = `0x${'a'.repeat(64)}`
const secondHash = `0x${'b'.repeat(64)}`
const signature = `0x${'c'.repeat(130)}`

function roleKey(role: 'organizer' | 'referee' | 'homeCaptain' | 'awayCaptain'): string {
  return {
    organizer: 'organizer-public',
    referee: 'referee-public',
    homeCaptain: 'home-public',
    awayCaptain: 'away-public'
  }[role]
}

function room(role: 'organizer' | 'referee' | 'homeCaptain' | 'awayCaptain' = 'organizer') {
  const events: Array<Record<string, unknown>> = []
  return {
    _events: events,
    role,
    signingPublicKey: roleKey(role),
    append: vi.fn(async (event: Record<string, unknown>) => { events.push(event) }),
    snapshot: vi.fn(async () => {
      const proposal = [...events].reverse().find((event) => event.eventType === 'reportProposal')
      return {
        fixtureId: 'fixture-1',
        eventCount: events.length,
        quarantineCount: 0,
        convergenceHash: 'public-convergence',
        reportHash: proposal?.payload?.reportHash ?? null,
        peerAckCount: 3,
        converged: true,
        events
      }
    }),
    sign: vi.fn((draft: Record<string, unknown>) => ({
      ...draft,
      fixtureId: 'fixture-1',
      writerPublicKey: roleKey(role),
      writerRole: role,
      signature: 'signed'
    })),
    eventHash: vi.fn((event: { eventId: string }) => `0x${event.eventId.padEnd(64, '0').slice(0, 64)}`),
    invite: vi.fn(async ({ role: invitedRole }: { role: string }) => `invite-${invitedRole}`),
    close: vi.fn(async () => undefined)
  }
}

function setup(overrides: Record<string, unknown> = {}) {
  const activeRoom = room()
  let sequence = 0
  const profiles = new Map([
    ['organizer', { role: 'organizer', signingPublicKey: 'organizer-public' }],
    ['referee', { role: 'referee', signingPublicKey: 'referee-public' }],
    ['homeCaptain', { role: 'homeCaptain', signingPublicKey: 'home-public' }],
    ['awayCaptain', { role: 'awayCaptain', signingPublicKey: 'away-public' }]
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
    status: vi.fn(() => ({ readiness: 'ready' })),
    sendVaultAction: vi.fn(async (action: unknown) => ({ hash, state: 'submitted', action })),
    waitForReceipt: vi.fn(async (txHash: string) => ({ hash: txHash, state: 'confirmed' })),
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
    p2pSdkVersion: vi.fn(async () => '0.1.0'),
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
      awayCaptain: '0x2222222222222222222222222222222222222222'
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

  it('creates a fixture from local organizer identity, auto-appends fixtureCreated, and issues named invites separately', async () => {
    const { manager, dependencies, activeRoom } = setup()

    const result = await manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: { role: 'referee', signingPublicKey: 'referee-public' },
      homeCaptainProfile: { role: 'homeCaptain', signingPublicKey: 'home-public' },
      awayCaptainProfile: { role: 'awayCaptain', signingPublicKey: 'away-public' }
    })
    const invite = await manager.createRoleInvite({ fixtureId: 'fixture-1', role: 'referee' })

    expect(dependencies.createRoom).toHaveBeenCalledWith(expect.objectContaining({
      storage: join('/safe/user-data', 'fixtures', 'fixture-1', 'organizer'),
      role: 'organizer'
    }))
    expect(activeRoom.append).toHaveBeenCalledOnce()
    expect(result).toEqual(expect.objectContaining({ fixtureId: 'fixture-1', eventCount: 1 }))
    expect(invite).toEqual({ fixtureId: 'fixture-1', role: 'referee', invite: 'invite-referee' })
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
    expect(result).toEqual(expect.objectContaining({ fixtureId: 'fixture-1' }))
  })

  it('accepts only strict drafts, signs them in main, and rejects unauthorized roles', async () => {
    const refereeRoom = room('referee')
    const { manager } = setup({ createRoom: vi.fn(async () => refereeRoom) })
    await manager.joinFixture({ fixtureId: 'fixture-1', invite: 'bounded-invite', role: 'referee' })

    await manager.appendEvent({
      fixtureId: 'fixture-1',
      draft: { eventType: 'goal', payload: { minute: 4, side: 'home', scorer: 'Player' } }
    })

    expect(refereeRoom.sign).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'goal',
      payload: { minute: 4, side: 'home', scorer: 'Player' }
    }))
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
      refereeProfile: { role: 'referee', signingPublicKey: 'referee-public' },
      homeCaptainProfile: { role: 'homeCaptain', signingPublicKey: 'home-public' },
      awayCaptainProfile: { role: 'awayCaptain', signingPublicKey: 'away-public' }
    })

    const draft = await manager.draftIncident({ fixtureId: 'fixture-1', note: 'Player stopped for injury' })

    expect(dependencies.createAssistant).toHaveBeenCalledOnce()
    expect(assistant.draftIncident).toHaveBeenCalledWith('Player stopped for injury')
    expect(draft).toEqual(expect.objectContaining({ needsHumanReview: true, source: 'qvac-local' }))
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
      refereeProfile: { role: 'referee', signingPublicKey: 'referee-public' },
      homeCaptainProfile: { role: 'homeCaptain', signingPublicKey: 'home-public' },
      awayCaptainProfile: { role: 'awayCaptain', signingPublicKey: 'away-public' }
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
        }, organizerRoom._events as never)
      },
      previousEventHash: hash,
      createdAt: '2026-07-12T00:00:00.000Z',
      signature: 'signed'
    })
    await home.manager.joinFixture({ fixtureId: 'fixture-1', invite: 'invite-home', role: 'homeCaptain' })
    await away.manager.joinFixture({ fixtureId: 'fixture-1', invite: 'invite-away', role: 'awayCaptain' })
    await home.manager.acceptReport({ fixtureId: 'fixture-1', captain: 'home', reportHash: hash, nonce: '0', deadline: '2000000000' })
    await away.manager.acceptReport({ fixtureId: 'fixture-1', captain: 'away', reportHash: hash, nonce: '1', deadline: '2000000000' })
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

    expect(organizer.wallet.waitForReceipt).toHaveBeenCalledWith(hash)
    expect(organizerRoom.append.mock.calls.map(([event]) => event.eventType)).toEqual([
      'fixtureCreated',
      'fixtureFunded',
      'settlementReceipt'
    ])
    expect(snapshot).toEqual({ state: 'confirmed', hash })
  })

  it('builds proof from live snapshot evidence and writes only to the main-approved destination', async () => {
    const organizerRoom = room('organizer')
    const { manager, dependencies } = setup({ createRoom: vi.fn(async () => organizerRoom) })
    await manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: { role: 'referee', signingPublicKey: 'referee-public' },
      homeCaptainProfile: { role: 'homeCaptain', signingPublicKey: 'home-public' },
      awayCaptainProfile: { role: 'awayCaptain', signingPublicKey: 'away-public' }
    })

    const result = await manager.exportProof({ fixtureId: 'fixture-1' })

    expect(dependencies.chooseProofPath).toHaveBeenCalledWith('matchseal-fixture-1-proof.json')
    expect(dependencies.writeProofAtomic).toHaveBeenCalledWith(
      '/approved/matchseal-proof.json',
      expect.stringContaining('"schemaVersion": 1')
    )
    expect(result).toEqual({ canceled: false, fileName: 'matchseal-proof.json' })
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
        status: vi.fn(() => ({ readiness: 'ready' })),
        sendVaultAction: vi.fn(async () => ({ hash, state: 'submitted' })),
        waitForReceipt: vi.fn(async () => ({ hash, state: 'confirmed' })),
        signApproval: vi.fn(),
        close: vi.fn(async () => { order.push('wallet') })
      }))
    })
    await manager.createFixture({
      fixtureId: 'fixture-1',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      refereeFeeUnits: '42',
      refereeProfile: { role: 'referee', signingPublicKey: 'referee-public' },
      homeCaptainProfile: { role: 'homeCaptain', signingPublicKey: 'home-public' },
      awayCaptainProfile: { role: 'awayCaptain', signingPublicKey: 'away-public' }
    })
    await manager.draftIncident({ fixtureId: 'fixture-1', note: 'review this incident' })
    await manager.fundFixture({ fixtureId: 'fixture-1' })

    await Promise.all([manager.close(), manager.close()])

    expect(order).toEqual(['wallet', 'assistant', 'room'])
  })
})

import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { DesktopServiceManager } from '../src/main/service-manager.js'

const marker = 'canary-material-7Qf3'
const hash = `0x${'a'.repeat(64)}`
const secondHash = `0x${'b'.repeat(64)}`
const signature = `0x${'c'.repeat(130)}`

function room(overrides: Record<string, unknown> = {}) {
  return {
    role: 'referee' as const,
    signingPublicKey: 'referee-public',
    append: vi.fn(async () => undefined),
    snapshot: vi.fn(async () => ({
      fixtureId: 'fixture-1',
      peerId: marker,
      writerId: marker,
      admittedWriters: [{ role: 'referee', signingPublicKey: marker, writerKey: marker }],
      eventCount: 1,
      quarantineCount: 0,
      quarantineReasons: {},
      convergenceHash: 'public-convergence',
      events: [{
        eventId: 'event-1', fixtureId: 'fixture-1', writerPublicKey: 'referee-public',
        writerRole: 'referee', lamportTime: 1, eventType: 'goal',
        payload: { minute: 4, side: 'home', scorer: 'Player' }, previousEventHash: null,
        createdAt: '2026-07-12T00:00:00.000Z', signature: marker
      }],
      quarantine: [], report: null, reportHash: null, peerAcknowledgments: [],
      peerAckCount: 1, converged: false
    })),
    sign: vi.fn((draft: Record<string, unknown>) => ({
      ...draft, fixtureId: 'fixture-1', writerPublicKey: 'referee-public', writerRole: 'referee', signature: 'signed'
    })),
    eventHash: vi.fn(() => hash),
    invite: vi.fn(async ({ role }: { role: string }) => `invite-${role}`),
    close: vi.fn(async () => undefined),
    ...overrides
  }
}

function setup(overrides: Record<string, unknown> = {}) {
  const activeRoom = room()
  const assistant = {
    draftIncident: vi.fn(async () => ({
      eventType: 'incident', minute: 4, category: 'procedure', summary: 'review', people: [],
      ruleCardIds: [], confidence: 0.8, needsHumanReview: true, source: 'qvac-local', modelId: 'local-model'
    })),
    retrieveRuleCards: vi.fn(() => []),
    status: vi.fn(() => ({ lifecycle: 'idle', lastErrorCode: null })),
    close: vi.fn(async () => undefined)
  }
  const wallet = {
    status: vi.fn(() => ({ readiness: 'ready' })),
    sendVaultAction: vi.fn(async (action: unknown) => ({ actionId: hash, hash, state: 'submitted', action })),
    signApproval: vi.fn(async (input: { captain: 'home' | 'away' }) => ({
      signer: '0x1111111111111111111111111111111111111111', captain: input.captain,
      digest: secondHash, signature, typedData: { privateDump: marker }
    })),
    close: vi.fn(async () => undefined)
  }
  const dependencies = {
    userData: '/safe/user-data',
    loadIdentities: vi.fn(async () => ({
      organizer: { publicKey: 'organizer-public', signingMaterial: marker },
      referee: { publicKey: 'referee-public', signingMaterial: marker },
      homeCaptain: { publicKey: 'home-public', signingMaterial: marker },
      awayCaptain: { publicKey: 'away-public', signingMaterial: marker }
    })),
    createRoom: vi.fn(async () => activeRoom),
    fixtureFromInvite: vi.fn(async () => ({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away',
      organizerPublicKey: 'organizer-public', refereePublicKey: 'referee-public',
      homeCaptainPublicKey: 'home-public', awayCaptainPublicKey: 'away-public', refereeFeeUnits: 42n
    })),
    createAssistant: vi.fn(async () => assistant),
    createWallet: vi.fn(async () => wallet),
    proofSource: vi.fn(async () => ({ source: true, marker })),
    projectProof: vi.fn(() => ({ schemaVersion: 1, status: 'public' })),
    chooseProofPath: vi.fn(async () => '/approved/matchseal-proof.json'),
    writeProofAtomic: vi.fn(async () => undefined),
    assetReadiness: vi.fn(async () => ({ model: 'missing' as const, rules: 'missing' as const })),
    approvalContext: vi.fn(() => ({
      action: 'ACCEPT_REPORT' as const,
      chainId: 11155111n,
      verifyingContract: '0x2222222222222222222222222222222222222222',
      fixtureId: hash
    })),
    now: vi.fn(() => new Date('2026-07-12T00:00:00.000Z')),
    nextId: vi.fn(() => 'generated-event'),
    closeTimeoutMs: 20,
    ...overrides
  }
  return { manager: new DesktopServiceManager(dependencies), dependencies, activeRoom, assistant, wallet }
}

describe('desktop service handlers', () => {
  it('does no native initialization or network work at construction time', () => {
    const { dependencies } = setup()

    expect(dependencies.createRoom).not.toHaveBeenCalled()
    expect(dependencies.createAssistant).not.toHaveBeenCalled()
    expect(dependencies.createWallet).not.toHaveBeenCalled()
    expect(dependencies.proofSource).not.toHaveBeenCalled()
  })

  it('creates a room with a main-derived directory and returns only bounded invitations', async () => {
    const { manager, dependencies } = setup()

    const result = await manager.createFixture({
      fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42'
    })

    expect(dependencies.createRoom).toHaveBeenCalledWith(expect.objectContaining({
      storage: join('/safe/user-data', 'fixtures', 'fixture-1', 'organizer'),
      fixture: expect.objectContaining({ fixtureId: 'fixture-1', refereeFeeUnits: 42n }),
      role: 'organizer'
    }))
    expect(result).toEqual(expect.objectContaining({
      fixtureId: 'fixture-1',
      invites: { referee: 'invite-referee', homeCaptain: 'invite-homeCaptain', awayCaptain: 'invite-awayCaptain' }
    }))
    expect(JSON.stringify(result)).not.toContain(marker)
    expect(dependencies.createAssistant).not.toHaveBeenCalled()
    expect(dependencies.createWallet).not.toHaveBeenCalled()
  })

  it('rejects a role mismatch before calling room append', async () => {
    const { manager, activeRoom } = setup()
    await manager.createFixture({ fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42' })
    const event = {
      eventId: 'event-1', fixtureId: 'fixture-1', writerPublicKey: 'home-public', writerRole: 'homeCaptain',
      lamportTime: 1, eventType: 'reportAcceptance', payload: { reportHash: hash }, previousEventHash: null,
      createdAt: '2026-07-12T00:00:00.000Z', signature: 'signed'
    }

    await expect(manager.appendEvent({ fixtureId: 'fixture-1', event })).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE' })
    expect(activeRoom.append).not.toHaveBeenCalled()
  })

  it('joins from a fresh process using invite metadata and a main-derived role directory', async () => {
    const { manager, dependencies } = setup()

    const result = await manager.joinFixture({ fixtureId: 'fixture-1', invite: 'bounded-invite', role: 'referee' })

    expect(dependencies.fixtureFromInvite).toHaveBeenCalledWith('bounded-invite')
    expect(dependencies.createRoom).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'join', invite: 'bounded-invite', role: 'referee',
      storage: join('/safe/user-data', 'fixtures', 'fixture-1', 'referee')
    }))
    expect(result).toEqual(expect.objectContaining({ fixtureId: 'fixture-1' }))
  })

  it('loads QVAC lazily and preserves mandatory human review', async () => {
    const { manager, dependencies, assistant } = setup()
    await manager.createFixture({ fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42' })

    const draft = await manager.draftIncident({ fixtureId: 'fixture-1', note: 'Player stopped for injury' })

    expect(dependencies.createAssistant).toHaveBeenCalledOnce()
    expect(assistant.draftIncident).toHaveBeenCalledWith('Player stopped for injury')
    expect(draft).toEqual(expect.objectContaining({ needsHumanReview: true, source: 'qvac-local' }))
  })

  it('uses only typed wallet actions for funding, report proposal, and settlement', async () => {
    const { manager, wallet } = setup()
    await manager.createFixture({ fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42' })

    await manager.fundFixture({ fixtureId: 'fixture-1' })
    await manager.proposeReport({ fixtureId: 'fixture-1', reportHash: hash, contentRevisionHash: secondHash })
    await manager.acceptReport({ fixtureId: 'fixture-1', captain: 'home', reportHash: hash, nonce: '0', deadline: '2000000000' })
    await manager.acceptReport({ fixtureId: 'fixture-1', captain: 'away', reportHash: hash, nonce: '0', deadline: '2000000000' })
    const settled = await manager.settleFixture({ fixtureId: 'fixture-1' })

    expect(wallet.sendVaultAction.mock.calls.map(([action]) => action)).toEqual([
      { kind: 'approveFunding', amount: 42n },
      { kind: 'fund' },
      { kind: 'proposeReport', reportHash: hash },
      { kind: 'settle', homeApproval: { reportHash: hash, nonce: 0n, deadline: 2000000000n, signature }, awayApproval: { reportHash: hash, nonce: 0n, deadline: 2000000000n, signature } }
    ])
    expect(JSON.stringify(settled)).not.toContain(signature)
    expect(JSON.stringify(settled)).not.toContain(marker)
  })

  it('sanitizes snapshots and exposes distinct readiness states', async () => {
    const { manager } = setup()
    await manager.createFixture({ fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42' })

    const snapshot = await manager.getSnapshot({ fixtureId: 'fixture-1' })
    const readiness = await manager.readiness()

    expect(snapshot).toEqual(expect.objectContaining({
      fixtureId: 'fixture-1', eventCount: 1,
      readiness: { room: 'ready', model: 'missing', rules: 'missing', wallet: 'missing', rpc: 'unavailable' }
    }))
    expect(JSON.stringify(snapshot)).not.toContain(marker)
    expect(JSON.stringify(snapshot)).not.toContain('signature')
    expect(readiness).toEqual({ room: 'ready', model: 'missing', rules: 'missing', wallet: 'missing', rpc: 'unavailable' })
  })

  it('exports projected proof only to the main-approved destination', async () => {
    const { manager, dependencies } = setup()
    await manager.createFixture({ fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42' })

    const result = await manager.exportProof({ fixtureId: 'fixture-1' })

    expect(dependencies.chooseProofPath).toHaveBeenCalledWith('matchseal-fixture-1-proof.json')
    expect(dependencies.writeProofAtomic).toHaveBeenCalledWith(
      '/approved/matchseal-proof.json',
      `${JSON.stringify({ schemaVersion: 1, status: 'public' }, null, 2)}\n`
    )
    expect(result).toEqual({ canceled: false, fileName: 'matchseal-proof.json' })
    expect(JSON.stringify(dependencies.writeProofAtomic.mock.calls)).not.toContain(marker)
  })

  it('bounds real manager teardown and closes services in reverse order once', async () => {
    const order: string[] = []
    const { manager } = setup({
      createRoom: vi.fn(async () => room({ close: vi.fn(async () => { order.push('room') }) })),
      createAssistant: vi.fn(async () => ({
        draftIncident: vi.fn(async () => ({ needsHumanReview: true })), retrieveRuleCards: vi.fn(), status: vi.fn(() => ({ lifecycle: 'idle' })),
        close: vi.fn(async () => { order.push('assistant') })
      })),
      createWallet: vi.fn(async () => ({
        status: vi.fn(() => ({ readiness: 'ready' })), sendVaultAction: vi.fn(async () => ({ state: 'submitted' })),
        signApproval: vi.fn(), close: vi.fn(async () => { order.push('wallet'); await new Promise(() => {}) })
      }))
    })
    await manager.createFixture({ fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42' })
    await manager.draftIncident({ fixtureId: 'fixture-1', note: 'review this incident' })
    await manager.fundFixture({ fixtureId: 'fixture-1' })

    await Promise.all([manager.close(), manager.close()])

    expect(order).toEqual(['wallet', 'assistant', 'room'])
  })

  it('closes real manager allocations when lazy initialization partially fails', async () => {
    const order: string[] = []
    const { manager } = setup({
      createRoom: vi.fn(async () => room({ close: vi.fn(async () => { order.push('room') }) })),
      createAssistant: vi.fn(async () => ({
        draftIncident: vi.fn(async () => ({ needsHumanReview: true })), retrieveRuleCards: vi.fn(),
        status: vi.fn(() => ({ lifecycle: 'idle' })), close: vi.fn(async () => { order.push('assistant') })
      })),
      createWallet: vi.fn(async () => { throw new Error(`native ${marker}`) })
    })
    await manager.createFixture({ fixtureId: 'fixture-1', homeTeamName: 'Home', awayTeamName: 'Away', refereeFeeUnits: '42' })
    await manager.draftIncident({ fixtureId: 'fixture-1', note: 'review this incident' })

    await expect(manager.fundFixture({ fixtureId: 'fixture-1' }))
      .rejects.toMatchObject({ code: 'SERVICE_INITIALIZATION_FAILED' })

    expect(order).toEqual(['assistant', 'room'])
  })
})

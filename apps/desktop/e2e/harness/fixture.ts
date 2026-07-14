import type {
  CommandCapabilitySchema,
  CommandName,
  EventDraft,
  IncidentDraft,
  WorkspaceSnapshot
} from '../../src/shared/contracts.js'
import type { MatchSealBridge } from '../../src/renderer/src/state/types.js'
import type { z } from 'zod'

const HASH_A = `0x${'a'.repeat(64)}`
const HASH_B = `0x${'b'.repeat(64)}`
const HASH_C = `0x${'c'.repeat(64)}`
const ADDRESS_ORGANIZER = `0x${'1'.repeat(40)}`
const ADDRESS_REFEREE = `0x${'2'.repeat(40)}`
const ADDRESS_ASSET = `0x${'3'.repeat(40)}`
const SIGNING_KEY = `0x${'4'.repeat(88)}`
const commandNames: readonly CommandName[] = [
  'fundFixture', 'proposeReport', 'acceptReport:home', 'acceptReport:away', 'openDispute:home',
  'openDispute:away', 'resolveDispute:PAY_REFEREE', 'resolveDispute:REFUND_ORGANIZER',
  'refundFixture', 'finalizeDisputeTimeout', 'settleFixture'
]
type Capability = z.infer<typeof CommandCapabilitySchema>

export interface MatchSealE2eController {
  disconnect(): void
  reconnect(): void
  openRemoteDispute(): void
  revertTransaction(): void
  confirmTransaction(): void
}

export interface FixtureHarnessOptions {
  readonly settlementReady?: boolean
  readonly offline?: boolean
  readonly disputeOpen?: boolean
}

function disabledCommands(): WorkspaceSnapshot['capabilities']['commands'] {
  return Object.fromEntries(commandNames.map((name) => [name, {
    allowed: false,
    reason: 'WRONG_ROLE'
  } satisfies Capability])) as WorkspaceSnapshot['capabilities']['commands']
}

function initialSnapshot(
  role: WorkspaceSnapshot['fixture']['localRole'],
  options: FixtureHarnessOptions
): WorkspaceSnapshot {
  const settlementReady = options.settlementReady === true
  const commands = disabledCommands()
  if (role === 'organizer') {
    commands.settleFixture = settlementReady ? {
      allowed: true,
      review: {
        kind: 'transaction', role: 'organizer', fixtureId: 'cup-final-2026', chainId: 11_155_111,
        chainName: 'Sepolia', contractAddress: ADDRESS_ORGANIZER, recipientAddress: ADDRESS_REFEREE,
        assetAddress: ADDRESS_ASSET, amountUnits: '1000000', maxNetworkFeeUnits: '200000000000000'
      }
    } : { allowed: false, reason: 'REPORT_REQUIRED' }
    commands.refundFixture = { allowed: false, reason: 'WINDOW_CLOSED' }
    commands.finalizeDisputeTimeout = { allowed: false, reason: 'DISPUTE_OPEN' }
    if (options.disputeOpen === true) {
      const transactionReview = {
        kind: 'transaction' as const,
        role: 'organizer' as const,
        fixtureId: 'cup-final-2026',
        chainId: 11_155_111 as const,
        chainName: 'Sepolia' as const,
        contractAddress: ADDRESS_ORGANIZER,
        assetAddress: ADDRESS_ASSET,
        amountUnits: '1000000',
        maxNetworkFeeUnits: '200000000000000'
      }
      commands.settleFixture = { allowed: false, reason: 'DISPUTE_OPEN' }
      commands['resolveDispute:PAY_REFEREE'] = {
        allowed: true,
        review: { ...transactionReview, recipientAddress: ADDRESS_REFEREE }
      }
      commands['resolveDispute:REFUND_ORGANIZER'] = {
        allowed: true,
        review: { ...transactionReview, recipientAddress: ADDRESS_ORGANIZER }
      }
    }
  }
  if (role === 'referee') commands.proposeReport = { allowed: false, reason: 'REPORT_STALE' }
  if (role === 'homeCaptain') commands['acceptReport:home'] = { allowed: false, reason: 'APPROVAL_ALREADY_RECORDED' }
  if (role === 'awayCaptain') commands['acceptReport:away'] = {
    allowed: true,
    review: {
      kind: 'signature', role: 'awayCaptain', fixtureId: 'cup-final-2026', chainId: 11_155_111,
      contractAddress: ADDRESS_ORGANIZER, reportHash: HASH_A, nonce: '0', deadline: '1783929600'
    }
  }

  if (options.offline === true) {
    for (const command of commandNames) commands[command] = { allowed: false, reason: 'OFFLINE_UNSYNCED' }
  }

  return {
    fixture: {
      fixtureId: 'cup-final-2026', homeTeamName: 'Harbor United', awayTeamName: 'Civic Athletic',
      refereeFeeUnits: '1000000', localRole: role
    },
    canonical: {
      eventCount: 5, quarantineCount: 0, score: { home: 1, away: 0 }, created: true, funded: true,
      kickoffEventId: 'kickoff-1', fullTimeEventId: 'full-time-1', canonicalReportHash: HASH_A,
      proposedReportHash: HASH_A, currentContentRevisionHash: HASH_B, proposedContentRevisionHash: HASH_B,
      reportAcceptances: { home: HASH_A, away: settlementReady ? HASH_A : null },
      unresolvedDisputes: options.disputeOpen === true
        ? [{ eventId: 'dispute-1', raisedBy: 'away', reasonHash: HASH_B }]
        : [],
      disputeOutcome: null, settlement: null
    },
    events: [
      { eventId: 'fixture-1', writerRole: 'organizer', lamportTime: 1, eventType: 'fixtureCreated', payload: {}, createdAt: '2026-07-12T12:00:00.000Z' },
      { eventId: 'funded-1', writerRole: 'organizer', lamportTime: 2, eventType: 'fixtureFunded', payload: { source: 'synthetic' }, createdAt: '2026-07-12T12:01:00.000Z' },
      { eventId: 'kickoff-1', writerRole: 'referee', lamportTime: 3, eventType: 'kickoff', payload: { minute: 0 }, createdAt: '2026-07-12T12:05:00.000Z' },
      { eventId: 'goal-1', writerRole: 'referee', lamportTime: 4, eventType: 'goal', payload: { minute: 42, side: 'home', scorer: 'Alex Morgan' }, createdAt: '2026-07-12T12:47:00.000Z' },
      { eventId: 'full-time-1', writerRole: 'referee', lamportTime: 5, eventType: 'fullTime', payload: { minute: 90 }, createdAt: '2026-07-12T13:40:00.000Z' }
    ],
    sync: options.offline === true
      ? { phase: 'offline-unsynced', convergenceHash: null, peerAckCount: 0, localPendingEventCount: 2 }
      : { phase: 'converged', convergenceHash: HASH_A, peerAckCount: 3, localPendingEventCount: 0 },
    qvac: { phase: 'ready', modelId: 'qvac-local-match-official-v1', progressPercent: 100, errorCode: null },
    wallet: {
      phase: 'ready', address: ADDRESS_ORGANIZER, chainId: 11_155_111, chainName: 'Sepolia',
      vaultAddress: ADDRESS_ORGANIZER, assetAddress: ADDRESS_ASSET, nativeUnits: '10000000000000000',
      tokenUnits: '1000000', hasTransactionGas: true, hasFixtureTokens: true
    },
    transaction: { command: null, phase: 'idle', transactionHash: null },
    proof: { verifiedReceiptCount: 0, settlementReceiptVerified: false },
    capabilities: { version: HASH_B, commands }
  }
}

function eventPayload(draft: EventDraft): Record<string, unknown> {
  return { ...draft.payload }
}

export function createFixtureHarness(
  role: WorkspaceSnapshot['fixture']['localRole'],
  options: FixtureHarnessOptions = {}
) {
  let current = initialSnapshot(role, options)
  let revision = 5
  let reconnectCommands: WorkspaceSnapshot['capabilities']['commands'] | null = null
  let pendingResolution: 'PAY_REFEREE' | 'REFUND_ORGANIZER' | null = null
  const listeners = new Set<(event: { readonly type: 'snapshot-changed'; readonly fixtureId: string; readonly eventCount: number }) => void>()
  const nextHash = () => `0x${((revision + 1) % 16).toString(16).repeat(64)}`
  const publish = () => {
    for (const listener of listeners) listener({ type: 'snapshot-changed', fixtureId: current.fixture.fixtureId, eventCount: current.events.length })
  }
  const update = (next: WorkspaceSnapshot) => { current = next; publish() }
  const settlementReview = (): Capability => ({
    allowed: true,
    review: {
      kind: 'transaction', role: 'organizer', fixtureId: current.fixture.fixtureId, chainId: 11_155_111,
      chainName: 'Sepolia', contractAddress: ADDRESS_ORGANIZER, recipientAddress: ADDRESS_REFEREE,
      assetAddress: ADDRESS_ASSET, amountUnits: '1000000', maxNetworkFeeUnits: '200000000000000'
    }
  })
  const resolutionReview = (recipientAddress: string): Capability => ({
    allowed: true,
    review: {
      kind: 'transaction', role: 'organizer', fixtureId: current.fixture.fixtureId, chainId: 11_155_111,
      chainName: 'Sepolia', contractAddress: ADDRESS_ORGANIZER, recipientAddress,
      assetAddress: ADDRESS_ASSET, amountUnits: '1000000', maxNetworkFeeUnits: '200000000000000'
    }
  })
  const advance = () => { revision += 1; return nextHash() }
  const terminalCommands = (): WorkspaceSnapshot['capabilities']['commands'] => Object.fromEntries(
    commandNames.map((name) => [name, { allowed: false, reason: 'TERMINAL' } satisfies Capability])
  ) as WorkspaceSnapshot['capabilities']['commands']

  const controller: MatchSealE2eController = {
    disconnect() {
      if (current.sync.phase === 'offline-unsynced') return
      reconnectCommands = { ...current.capabilities.commands }
      const version = advance()
      update({
        ...current,
        sync: { phase: 'offline-unsynced', convergenceHash: null, peerAckCount: 0, localPendingEventCount: 2 },
        capabilities: {
          version,
          commands: Object.fromEntries(commandNames.map((name) => [name, {
            allowed: false,
            reason: 'OFFLINE_UNSYNCED'
          } satisfies Capability])) as WorkspaceSnapshot['capabilities']['commands']
        }
      })
    },
    reconnect() {
      if (reconnectCommands === null) return
      const commands = reconnectCommands
      reconnectCommands = null
      const version = advance()
      update({
        ...current,
        sync: { phase: 'converged', convergenceHash: version, peerAckCount: 3, localPendingEventCount: 0 },
        capabilities: { version, commands }
      })
    },
    openRemoteDispute() {
      if (current.fixture.localRole !== 'organizer' || current.canonical.unresolvedDisputes.length > 0) return
      const version = advance()
      const eventId = `remote-dispute-${revision}`
      const events: WorkspaceSnapshot['events'] = [...current.events, {
        eventId,
        writerRole: 'awayCaptain',
        lamportTime: revision,
        eventType: 'reportDispute',
        payload: { reportHash: HASH_A, reasonHash: HASH_C, transactionHash: HASH_C },
        createdAt: '2026-07-12T14:05:00.000Z'
      }]
      update({
        ...current,
        events,
        canonical: {
          ...current.canonical,
          eventCount: events.length,
          unresolvedDisputes: [{ eventId, raisedBy: 'away', reasonHash: HASH_C }]
        },
        sync: { ...current.sync, convergenceHash: version },
        capabilities: {
          version,
          commands: {
            ...current.capabilities.commands,
            settleFixture: { allowed: false, reason: 'DISPUTE_OPEN' },
            'resolveDispute:PAY_REFEREE': resolutionReview(ADDRESS_REFEREE),
            'resolveDispute:REFUND_ORGANIZER': resolutionReview(ADDRESS_ORGANIZER)
          }
        }
      })
    },
    revertTransaction() {
      if (current.transaction.command === null || current.transaction.phase !== 'pending') return
      const version = advance()
      const commands = { ...current.capabilities.commands }
      if (current.transaction.command === 'settleFixture') commands.settleFixture = settlementReview()
      if (current.transaction.command === 'resolveDispute') {
        commands['resolveDispute:PAY_REFEREE'] = resolutionReview(ADDRESS_REFEREE)
        commands['resolveDispute:REFUND_ORGANIZER'] = resolutionReview(ADDRESS_ORGANIZER)
      }
      update({
        ...current,
        transaction: { ...current.transaction, phase: 'reverted', transactionHash: HASH_C },
        capabilities: { version, commands }
      })
    },
    confirmTransaction() {
      const command = current.transaction.command
      if (current.transaction.phase !== 'pending' || (command !== 'settleFixture' && command !== 'resolveDispute')) return
      const outcome = command === 'resolveDispute' ? pendingResolution : 'PAY_REFEREE'
      if (outcome === null) return
      const version = advance()
      const eventId = `verified-terminal-${revision}`
      const paysReferee = outcome === 'PAY_REFEREE'
      const events: WorkspaceSnapshot['events'] = [...current.events, {
        eventId,
        writerRole: 'organizer',
        lamportTime: revision,
        eventType: paysReferee ? 'settlementReceipt' : 'organizerRefundReceipt',
        payload: {
          action: command === 'resolveDispute' ? 'resolveDispute' : 'settle',
          reportHash: HASH_A,
          transactionHash: HASH_C,
          ...(command === 'resolveDispute' ? { outcome, reasonHash: HASH_C } : {})
        },
        createdAt: '2026-07-12T14:10:00.000Z'
      }]
      pendingResolution = null
      update({
        ...current,
        events,
        canonical: {
          ...current.canonical,
          eventCount: events.length,
          unresolvedDisputes: [],
          disputeOutcome: command === 'resolveDispute' ? {
            reportHash: HASH_A,
            settlementApproved: paysReferee,
            outcome,
            resolutionEventId: eventId
          } : current.canonical.disputeOutcome,
          settlement: paysReferee ? { eventId, transactionHash: HASH_C } : null
        },
        sync: { ...current.sync, convergenceHash: version },
        transaction: { command, phase: 'confirmed', transactionHash: HASH_C },
        proof: { verifiedReceiptCount: 1, settlementReceiptVerified: paysReferee },
        capabilities: { version, commands: terminalCommands() }
      })
    }
  }

  const bridge: MatchSealBridge = {
    createProfile: async ({ role: profileRole }) => ({ role: profileRole, signingPublicKey: SIGNING_KEY, walletAddress: ADDRESS_ORGANIZER }),
    getProfile: async () => null,
    createFixture: async () => current,
    createRoleInvite: async ({ fixtureId, role: inviteRole }) => ({
      fixtureId,
      role: inviteRole,
      invite: 'fixture-harness-invite',
      expiresAt: '2026-07-13T00:00:00.000Z'
    }),
    joinFixture: async () => current,
    appendEvent: async ({ draft }) => {
      revision += 1
      const eventId = `event-${revision}`
      const score = draft.eventType === 'goal'
        ? {
            home: current.canonical.score.home + (draft.payload.side === 'home' ? 1 : 0),
            away: current.canonical.score.away + (draft.payload.side === 'away' ? 1 : 0)
          }
        : current.canonical.score
      const events: WorkspaceSnapshot['events'] = [...current.events, {
        eventId, writerRole: role, lamportTime: revision, eventType: draft.eventType,
        payload: eventPayload(draft), createdAt: '2026-07-12T14:00:00.000Z'
      }]
      update({
        ...current,
        events,
        canonical: { ...current.canonical, eventCount: events.length, score, currentContentRevisionHash: nextHash() },
        capabilities: { ...current.capabilities, version: nextHash() }
      })
      return current
    },
    getSnapshot: async () => current,
    draftIncident: async (): Promise<IncidentDraft> => ({
      eventType: 'incident', minute: 57, category: 'discipline', summary: 'Late challenge near midfield.',
      people: ['Player 7'], ruleCardIds: ['law-12'], confidence: 0.88, needsHumanReview: true,
      source: 'qvac-local', modelId: 'qvac-local-match-official-v1'
    }),
    proposeReport: async () => ({ state: 'confirmed' }),
    acceptReport: async ({ captain }) => ({ captain, digest: HASH_A }),
    openDispute: async () => ({ state: 'confirmed', reportHash: HASH_A }),
    resolveDispute: async ({ outcome }) => {
      pendingResolution = outcome
      const version = advance()
      update({
        ...current,
        transaction: { command: 'resolveDispute', phase: 'pending', transactionHash: null },
        capabilities: {
          version,
          commands: Object.fromEntries(commandNames.map((name) => [name, {
            allowed: false,
            reason: 'TRANSACTION_ACTIVE'
          } satisfies Capability])) as WorkspaceSnapshot['capabilities']['commands']
        }
      })
      return { state: 'pending' }
    },
    refundFixture: async () => ({ state: 'confirmed' }),
    finalizeDisputeTimeout: async () => ({ state: 'confirmed' }),
    fundFixture: async () => ({ state: 'confirmed' }),
    settleFixture: async () => {
      const version = advance()
      pendingResolution = null
      update({
        ...current,
        transaction: { command: 'settleFixture', phase: 'pending', transactionHash: null },
        capabilities: {
          version,
          commands: { ...current.capabilities.commands, settleFixture: { allowed: false, reason: 'TRANSACTION_ACTIVE' } }
        }
      })
      return { state: 'pending' }
    },
    exportProof: async () => ({
      canceled: false,
      fileName: 'matchseal-fixture-proof.zip',
      verifiedReceiptCount: current.proof.verifiedReceiptCount
    }),
    subscribe(callback) { listeners.add(callback); return () => { listeners.delete(callback) } }
  }

  return { bridge, snapshot: () => current, controller }
}

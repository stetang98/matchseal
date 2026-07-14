import { vi } from 'vitest'

import type {
  CommandCapabilitySchema,
  CommandName,
  IncidentDraft,
  WorkspaceSnapshot
} from '../../../shared/contracts.js'
import type { MatchSealBridge } from '../state/types.js'
import type { z } from 'zod'

const HASH_A = `0x${'a'.repeat(64)}`
const HASH_B = `0x${'b'.repeat(64)}`
const ADDRESS_A = `0x${'1'.repeat(40)}`
const ADDRESS_B = `0x${'2'.repeat(40)}`
const ADDRESS_C = `0x${'3'.repeat(40)}`
const INCIDENT_DRAFT: IncidentDraft = {
  eventType: 'incident',
  minute: 52,
  category: 'discipline',
  summary: 'Late challenge near midfield.',
  people: ['Player 7'],
  ruleCardIds: ['law-12'],
  confidence: 0.88,
  needsHumanReview: true,
  source: 'qvac-local',
  modelId: 'qvac-local-match-official-v1'
}

const commandNames: readonly CommandName[] = [
  'fundFixture',
  'proposeReport',
  'acceptReport:home',
  'acceptReport:away',
  'openDispute:home',
  'openDispute:away',
  'resolveDispute:PAY_REFEREE',
  'resolveDispute:REFUND_ORGANIZER',
  'refundFixture',
  'finalizeDisputeTimeout',
  'settleFixture'
]

type Capability = z.infer<typeof CommandCapabilitySchema>

export function fixtureSnapshot(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  const commands = Object.fromEntries(commandNames.map((name) => [
    name,
    { allowed: false, reason: 'WRONG_ROLE' } satisfies Capability
  ])) as WorkspaceSnapshot['capabilities']['commands']

  const snapshot: WorkspaceSnapshot = {
    fixture: {
      fixtureId: 'final-2026',
      homeTeamName: 'Harbor United',
      awayTeamName: 'Civic Athletic',
      refereeFeeUnits: '1000000',
      localRole: 'organizer'
    },
    canonical: {
      eventCount: 3,
      quarantineCount: 0,
      score: { home: 1, away: 0 },
      created: true,
      funded: false,
      kickoffEventId: 'kickoff-1',
      fullTimeEventId: 'full-time-1',
      canonicalReportHash: HASH_A,
      proposedReportHash: HASH_A,
      currentContentRevisionHash: HASH_B,
      proposedContentRevisionHash: HASH_B,
      reportAcceptances: { home: null, away: null },
      unresolvedDisputes: [],
      disputeOutcome: null,
      settlement: null
    },
    events: [
      {
        eventId: 'kickoff-1',
        writerRole: 'referee',
        lamportTime: 1,
        eventType: 'kickoff',
        payload: { minute: 0 },
        createdAt: '2026-07-12T12:00:00.000Z'
      },
      {
        eventId: 'goal-1',
        writerRole: 'referee',
        lamportTime: 2,
        eventType: 'goal',
        payload: { minute: 42, side: 'home', scorer: 'Alex Morgan' },
        createdAt: '2026-07-12T12:42:00.000Z'
      },
      {
        eventId: 'full-time-1',
        writerRole: 'referee',
        lamportTime: 3,
        eventType: 'fullTime',
        payload: { minute: 90 },
        createdAt: '2026-07-12T13:35:00.000Z'
      }
    ],
    sync: {
      phase: 'converged',
      convergenceHash: HASH_A,
      peerAckCount: 3,
      localPendingEventCount: 0
    },
    qvac: {
      phase: 'ready',
      modelId: 'qvac-local-match-official-v1',
      progressPercent: 100,
      errorCode: null
    },
    wallet: {
      phase: 'ready',
      address: ADDRESS_A,
      chainId: 11_155_111,
      chainName: 'Sepolia',
      vaultAddress: ADDRESS_B,
      assetAddress: ADDRESS_C,
      nativeUnits: '10000000000000000',
      tokenUnits: '1000000',
      hasTransactionGas: true,
      hasFixtureTokens: true
    },
    transaction: { command: null, phase: 'idle', transactionHash: null },
    proof: { verifiedReceiptCount: 0, settlementReceiptVerified: false },
    capabilities: { version: HASH_B, commands }
  }

  return {
    ...snapshot,
    ...overrides,
    fixture: { ...snapshot.fixture, ...overrides.fixture },
    canonical: { ...snapshot.canonical, ...overrides.canonical },
    sync: { ...snapshot.sync, ...overrides.sync },
    qvac: { ...snapshot.qvac, ...overrides.qvac },
    wallet: { ...snapshot.wallet, ...overrides.wallet },
    transaction: { ...snapshot.transaction, ...overrides.transaction },
    proof: { ...snapshot.proof, ...overrides.proof },
    capabilities: {
      ...snapshot.capabilities,
      ...overrides.capabilities,
      commands: { ...commands, ...overrides.capabilities?.commands }
    }
  }
}

export function fixtureBridge(snapshot = fixtureSnapshot()) {
  let current = snapshot
  const listeners = new Set<Parameters<MatchSealBridge['subscribe']>[0]>()
  const bridge: MatchSealBridge = {
    createProfile: vi.fn(async ({ role }) => ({ role, signingPublicKey: `0x${'4'.repeat(88)}`, walletAddress: ADDRESS_A })),
    getProfile: vi.fn(async () => null),
    createFixture: vi.fn(async () => current),
    createRoleInvite: vi.fn(async ({ fixtureId, role }) => ({
      fixtureId,
      role,
      invite: 'signed-invite',
      expiresAt: '2026-07-13T00:00:00.000Z'
    })),
    joinFixture: vi.fn(async () => current),
    appendEvent: vi.fn(async () => current),
    getSnapshot: vi.fn(async () => current),
    draftIncident: vi.fn(async () => INCIDENT_DRAFT),
    proposeReport: vi.fn(async () => ({ state: 'confirmed' } as const)),
    acceptReport: vi.fn(async ({ captain }) => ({ captain, digest: HASH_A })),
    openDispute: vi.fn(async () => ({ state: 'confirmed', reportHash: HASH_A } as const)),
    resolveDispute: vi.fn(async () => ({ state: 'confirmed' } as const)),
    refundFixture: vi.fn(async () => ({ state: 'confirmed' } as const)),
    finalizeDisputeTimeout: vi.fn(async () => ({ state: 'confirmed' } as const)),
    fundFixture: vi.fn(async () => ({ state: 'confirmed' } as const)),
    settleFixture: vi.fn(async () => ({ state: 'confirmed' } as const)),
    exportProof: vi.fn(async () => ({ canceled: false, fileName: 'matchseal-proof.zip', verifiedReceiptCount: 0 })),
    subscribe: vi.fn((callback) => {
      listeners.add(callback)
      return () => { listeners.delete(callback) }
    })
  }
  return {
    bridge,
    setSnapshot(next: WorkspaceSnapshot) { current = next },
    publish(next: WorkspaceSnapshot) {
      current = next
      for (const listener of listeners) {
        listener({ type: 'snapshot-changed', fixtureId: next.fixture.fixtureId, eventCount: next.events.length })
      }
    }
  }
}

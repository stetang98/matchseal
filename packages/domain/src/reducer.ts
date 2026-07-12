import { Buffer } from 'node:buffer'
import { canonicalBytes, canonicalizeEvents, computeContentRevisionHash } from './canonical.js'
import {
  FixtureSchema,
  isMatchContentEvent,
  MatchEventSchema,
  type Fixture,
  type MatchEvent,
  type MatchEventType
} from './events.js'
import { signerIdentitiesEqual } from './identity.js'
import { validateEventForRole } from './policy.js'

export interface FixtureScore {
  readonly home: number
  readonly away: number
}

export interface DisputeOutcome {
  readonly reportHash: string
  readonly resolutionEventId: string
  readonly settlementApproved: boolean
  readonly outcome: 'PAY_REFEREE' | 'REFUND_ORGANIZER'
  readonly reasonHash: string
  readonly transactionHash: string
}

export interface FixtureState {
  readonly fixture: Fixture
  readonly timeline: readonly MatchEvent[]
  readonly effectiveEvents: readonly MatchEvent[]
  readonly supersededEventIds: readonly string[]
  readonly score: FixtureScore
  readonly created: boolean
  readonly funded: boolean
  readonly kickoffEventId: string | null
  readonly fullTimeEventId: string | null
  readonly proposedReportHash: string | null
  readonly currentContentRevisionHash: string
  readonly proposedContentRevisionHash: string | null
  readonly reportAcceptances: Readonly<{
    home: string | null
    away: string | null
  }>
  readonly unresolvedDisputeEventIds: readonly string[]
  readonly disputeOutcome: DisputeOutcome | null
  readonly settlementReceiptEventId: string | null
}

export type SettlementReadiness =
  | { readonly ready: true; readonly reportHash: string }
  | { readonly ready: false }

const matchContentEventTypes = new Set<MatchEventType>([
  'goal',
  'yellowCard',
  'redCard',
  'substitution',
  'incident'
])

function isEffectiveEvent(event: MatchEvent, supersededEventIds: ReadonlySet<string>): boolean {
  return event.writerRole === 'referee' &&
    isMatchContentEvent(event) &&
    !supersededEventIds.has(event.eventId)
}

function deriveState(fixture: Fixture, timeline: readonly MatchEvent[], supersededEventIds: readonly string[]): FixtureState {
  const superseded = new Set(supersededEventIds)
  const activeTimeline = timeline.filter((event) => !superseded.has(event.eventId))
  const effectiveEvents = activeTimeline.filter((event) => isEffectiveEvent(event, superseded))
  const score: { home: number; away: number } = { home: 0, away: 0 }
  let created = false
  let funded = false
  let kickoffEventId: string | null = null
  let fullTimeEventId: string | null = null
  let proposedReportHash: string | null = null
  let proposedContentRevisionHash: string | null = null
  let homeAcceptance: string | null = null
  let awayAcceptance: string | null = null
  let unresolvedDisputeEventIds: string[] = []
  let disputeOutcome: DisputeOutcome | null = null
  let settlementReceiptEventId: string | null = null

  for (const event of activeTimeline) {
    switch (event.eventType) {
      case 'fixtureCreated':
        created = true
        break
      case 'fixtureFunded':
        funded = true
        break
      case 'kickoff':
        kickoffEventId = event.eventId
        break
      case 'fullTime':
        fullTimeEventId = event.eventId
        break
      case 'goal':
        score[event.payload.side] += 1
        break
      case 'reportProposal':
        proposedReportHash = event.payload.reportHash
        proposedContentRevisionHash = event.payload.contentRevisionHash
        homeAcceptance = null
        awayAcceptance = null
        unresolvedDisputeEventIds = []
        disputeOutcome = null
        break
      case 'reportAcceptance':
        if (event.writerRole === 'homeCaptain') {
          homeAcceptance = event.payload.reportHash
        } else {
          awayAcceptance = event.payload.reportHash
        }
        break
      case 'reportDispute':
        homeAcceptance = null
        awayAcceptance = null
        unresolvedDisputeEventIds = [...unresolvedDisputeEventIds, event.eventId]
        disputeOutcome = null
        break
      case 'disputeResolution':
        // Audit-only. A transaction-bound terminal receipt performs the atomic financial transition.
        break
      case 'settlementReceipt':
        if (event.payload.action === 'resolveDispute') {
          unresolvedDisputeEventIds = []
          disputeOutcome = {
            reportHash: event.payload.reportHash,
            resolutionEventId: event.eventId,
            settlementApproved: true,
            outcome: 'PAY_REFEREE',
            reasonHash: event.payload.reasonHash,
            transactionHash: event.payload.transactionHash
          }
        }
        settlementReceiptEventId = event.eventId
        break
      case 'organizerRefundReceipt':
        if (event.payload.action === 'resolveDispute') {
          unresolvedDisputeEventIds = []
          disputeOutcome = {
            reportHash: event.payload.reportHash,
            resolutionEventId: event.eventId,
            settlementApproved: false,
            outcome: 'REFUND_ORGANIZER',
            reasonHash: event.payload.reasonHash,
            transactionHash: event.payload.transactionHash
          }
        }
        settlementReceiptEventId = event.eventId
        break
      case 'disputeTimeoutReceipt':
        unresolvedDisputeEventIds = []
        settlementReceiptEventId = event.eventId
        break
      case 'yellowCard':
      case 'redCard':
      case 'substitution':
      case 'incident':
      case 'correction':
      case 'correctionRequest':
        break
    }
  }

  return {
    fixture,
    timeline: [...timeline],
    effectiveEvents,
    supersededEventIds: [...supersededEventIds],
    score,
    created,
    funded,
    kickoffEventId,
    fullTimeEventId,
    proposedReportHash,
    currentContentRevisionHash: computeContentRevisionHash(fixture, timeline),
    proposedContentRevisionHash,
    reportAcceptances: { home: homeAcceptance, away: awayAcceptance },
    unresolvedDisputeEventIds,
    disputeOutcome,
    settlementReceiptEventId
  }
}

export function emptyFixtureState(fixture: Fixture): FixtureState {
  const parsedFixture = FixtureSchema.parse(fixture)
  if (signerIdentitiesEqual(parsedFixture.refereePublicKey, parsedFixture.homeCaptainPublicKey)) {
    throw new Error('REFEREE_HOME_CAPTAIN_KEYS_MUST_DIFFER')
  }
  if (signerIdentitiesEqual(parsedFixture.refereePublicKey, parsedFixture.awayCaptainPublicKey)) {
    throw new Error('REFEREE_AWAY_CAPTAIN_KEYS_MUST_DIFFER')
  }
  if (signerIdentitiesEqual(parsedFixture.homeCaptainPublicKey, parsedFixture.awayCaptainPublicKey)) {
    throw new Error('CAPTAIN_KEYS_MUST_DIFFER')
  }
  return deriveState(parsedFixture, [], [])
}

function validateTransition(event: MatchEvent, state: FixtureState): void {
  switch (event.eventType) {
    case 'fixtureCreated':
      if (state.created) {
        throw new Error('FIXTURE_ALREADY_CREATED')
      }
      break
    case 'correction': {
      const target = state.timeline.find((entry) => entry.eventId === event.payload.targetEventId)
      if (target === undefined) {
        throw new Error('CORRECTION_TARGET_UNKNOWN')
      }
      if (!matchContentEventTypes.has(target.eventType)) {
        throw new Error('CORRECTION_TARGET_FORBIDDEN')
      }
      break
    }
    case 'reportProposal':
      if (state.fullTimeEventId === null) {
        throw new Error('FULL_TIME_REQUIRED')
      }
      if (state.unresolvedDisputeEventIds.length > 0) {
        throw new Error('DISPUTE_UNRESOLVED')
      }
      break
    case 'reportAcceptance':
      if (state.proposedReportHash === null) {
        throw new Error('REPORT_PROPOSAL_REQUIRED')
      }
      if (event.payload.reportHash !== state.proposedReportHash) {
        throw new Error('REPORT_HASH_MISMATCH')
      }
      if (state.unresolvedDisputeEventIds.length > 0) {
        throw new Error('DISPUTE_UNRESOLVED')
      }
      if (state.disputeOutcome !== null) {
        throw new Error('REPORT_EPOCH_CLOSED')
      }
      break
    case 'reportDispute':
      if (state.proposedReportHash === null) {
        throw new Error('REPORT_PROPOSAL_REQUIRED')
      }
      if (event.payload.reportHash !== state.proposedReportHash) {
        throw new Error('REPORT_HASH_MISMATCH')
      }
      if (state.unresolvedDisputeEventIds.length > 0) {
        throw new Error('DISPUTE_UNRESOLVED')
      }
      if (state.disputeOutcome !== null) {
        throw new Error('REPORT_EPOCH_CLOSED')
      }
      break
    case 'disputeResolution':
      if (state.unresolvedDisputeEventIds.length === 0) {
        throw new Error('DISPUTE_RESOLUTION_NOT_REQUIRED')
      }
      if (event.payload.reportHash !== state.proposedReportHash) {
        throw new Error('REPORT_HASH_MISMATCH')
      }
      break
    case 'settlementReceipt':
      if (state.settlementReceiptEventId !== null) {
        throw new Error('SETTLEMENT_ALREADY_RECORDED')
      }
      if (event.payload.action === 'resolveDispute') {
        if (event.payload.reportHash !== state.proposedReportHash) throw new Error('REPORT_HASH_MISMATCH')
        if (state.unresolvedDisputeEventIds.length === 0 || state.disputeOutcome !== null) {
          throw new Error('DISPUTE_RESOLUTION_NOT_REQUIRED')
        }
      } else {
        if (!deriveSettlementReadiness(state).ready) throw new Error('SETTLEMENT_NOT_READY')
        if (event.payload.reportHash !== state.proposedReportHash) throw new Error('REPORT_HASH_MISMATCH')
        if (state.disputeOutcome !== null) throw new Error('SETTLEMENT_ACTION_MISMATCH')
      }
      break
    case 'organizerRefundReceipt':
      if (state.settlementReceiptEventId !== null) {
        throw new Error('SETTLEMENT_ALREADY_RECORDED')
      }
      if (!state.funded) {
        throw new Error('REFUND_NOT_ALLOWED')
      }
      if (event.payload.action === 'resolveDispute') {
        if (state.unresolvedDisputeEventIds.length === 0 || state.disputeOutcome !== null ||
          event.payload.reportHash !== state.proposedReportHash) {
          throw new Error('REFUND_OUTCOME_MISMATCH')
        }
      } else {
        if (state.unresolvedDisputeEventIds.length > 0) throw new Error('DISPUTE_UNRESOLVED')
        if (state.disputeOutcome !== null) throw new Error('REFUND_ACTION_MISMATCH')
      }
      break
    case 'disputeTimeoutReceipt':
      if (state.settlementReceiptEventId !== null) {
        throw new Error('SETTLEMENT_ALREADY_RECORDED')
      }
      if (!state.funded || state.unresolvedDisputeEventIds.length === 0 || state.disputeOutcome !== null) {
        throw new Error('DISPUTE_TIMEOUT_NOT_ALLOWED')
      }
      if (event.payload.reportHash !== state.proposedReportHash) throw new Error('REPORT_HASH_MISMATCH')
      break
    case 'fixtureFunded':
    case 'kickoff':
    case 'fullTime':
    case 'goal':
    case 'yellowCard':
    case 'redCard':
    case 'substitution':
    case 'incident':
    case 'correctionRequest':
      break
  }
}

function canonicalEventContent(event: MatchEvent): string {
  return Buffer.from(canonicalBytes(event)).toString('hex')
}

function mergeEventTimeline(prior: readonly MatchEvent[], incoming: readonly MatchEvent[]): MatchEvent[] {
  const eventById = new Map<string, { readonly content: string; readonly event: MatchEvent }>()

  for (const candidate of [...prior, ...incoming]) {
    const event = MatchEventSchema.parse(candidate)
    const content = canonicalEventContent(event)
    const existing = eventById.get(event.eventId)

    if (existing !== undefined) {
      if (existing.content !== content) {
        throw new Error('DUPLICATE_EVENT_ID_CONFLICT')
      }
      continue
    }

    eventById.set(event.eventId, { content, event })
  }

  return canonicalizeEvents([...eventById.values()].map(({ event }) => event))
}

function replayFixture(fixture: Fixture, timeline: readonly MatchEvent[]): FixtureState {
  let state = emptyFixtureState(fixture)

  for (const event of timeline) {
    if (state.settlementReceiptEventId !== null) {
      throw new Error('SETTLEMENT_FINAL')
    }

    validateEventForRole(event, state)
    validateTransition(event, state)

    const supersededEventIds = event.eventType === 'correction' &&
      !state.supersededEventIds.includes(event.payload.targetEventId)
      ? [...state.supersededEventIds, event.payload.targetEventId]
      : state.supersededEventIds
    state = deriveState(state.fixture, [...state.timeline, event], supersededEventIds)
  }

  return state
}

export function reduceFixture(events: readonly MatchEvent[], initialState: FixtureState): FixtureState {
  return replayFixture(initialState.fixture, mergeEventTimeline(initialState.timeline, events))
}

export function deriveSettlementReadiness(state: FixtureState): SettlementReadiness {
  const {
    currentContentRevisionHash,
    disputeOutcome,
    fullTimeEventId,
    proposedReportHash,
    proposedContentRevisionHash,
    reportAcceptances,
    settlementReceiptEventId,
    unresolvedDisputeEventIds
  } = state

  if (settlementReceiptEventId !== null || fullTimeEventId === null || proposedReportHash === null ||
    proposedContentRevisionHash === null || proposedContentRevisionHash !== currentContentRevisionHash ||
    unresolvedDisputeEventIds.length > 0) {
    return { ready: false }
  }

  if (disputeOutcome !== null) {
    return disputeOutcome.reportHash === proposedReportHash && disputeOutcome.settlementApproved
      ? { ready: true, reportHash: proposedReportHash }
      : { ready: false }
  }

  if (reportAcceptances.home !== proposedReportHash || reportAcceptances.away !== proposedReportHash) {
    return { ready: false }
  }

  return { ready: true, reportHash: proposedReportHash }
}

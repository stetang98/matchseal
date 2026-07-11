import { canonicalizeEvents } from './canonical.js'
import { FixtureSchema, MatchEventSchema, type Fixture, type MatchEvent } from './events.js'
import { validateEventForRole } from './policy.js'

export interface FixtureScore {
  readonly home: number
  readonly away: number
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
  readonly reportAcceptances: Readonly<{
    home: string | null
    away: string | null
  }>
  readonly unresolvedDisputeEventIds: readonly string[]
  readonly settlementReceiptEventId: string | null
}

export type SettlementReadiness =
  | { readonly ready: true; readonly reportHash: string }
  | { readonly ready: false }

function isEffectiveEvent(event: MatchEvent, supersededEventIds: ReadonlySet<string>): boolean {
  return event.writerRole === 'referee' &&
    event.eventType !== 'correction' &&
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
  let homeAcceptance: string | null = null
  let awayAcceptance: string | null = null
  let unresolvedDisputeEventIds: string[] = []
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
        homeAcceptance = null
        awayAcceptance = null
        break
      case 'reportAcceptance':
        if (event.writerRole === 'homeCaptain') {
          homeAcceptance = event.payload.reportHash
        } else {
          awayAcceptance = event.payload.reportHash
        }
        break
      case 'reportDispute':
        unresolvedDisputeEventIds = [...unresolvedDisputeEventIds, event.eventId]
        break
      case 'disputeResolution':
        unresolvedDisputeEventIds = []
        break
      case 'settlementReceipt':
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
    reportAcceptances: { home: homeAcceptance, away: awayAcceptance },
    unresolvedDisputeEventIds,
    settlementReceiptEventId
  }
}

export function emptyFixtureState(fixture: Fixture): FixtureState {
  const parsedFixture = FixtureSchema.parse(fixture)
  if (parsedFixture.homeCaptainPublicKey === parsedFixture.awayCaptainPublicKey) {
    throw new Error('CAPTAIN_KEYS_MUST_DIFFER')
  }
  return deriveState(parsedFixture, [], [])
}

function validateTransition(event: MatchEvent, state: FixtureState): void {
  if (state.timeline.some((entry) => entry.eventId === event.eventId)) {
    throw new Error('DUPLICATE_EVENT_ID')
  }

  switch (event.eventType) {
    case 'correction':
      if (!state.timeline.some((entry) => entry.eventId === event.payload.targetEventId)) {
        throw new Error('CORRECTION_TARGET_UNKNOWN')
      }
      break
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
      break
    case 'reportDispute':
      if (state.proposedReportHash === null) {
        throw new Error('REPORT_PROPOSAL_REQUIRED')
      }
      if (event.payload.reportHash !== state.proposedReportHash) {
        throw new Error('REPORT_HASH_MISMATCH')
      }
      break
    case 'disputeResolution':
      if (state.unresolvedDisputeEventIds.length === 0) {
        throw new Error('DISPUTE_RESOLUTION_NOT_REQUIRED')
      }
      break
    case 'fixtureCreated':
    case 'fixtureFunded':
    case 'kickoff':
    case 'fullTime':
    case 'goal':
    case 'yellowCard':
    case 'redCard':
    case 'substitution':
    case 'incident':
    case 'correctionRequest':
    case 'settlementReceipt':
      break
  }
}

export function reduceFixture(events: readonly MatchEvent[], initialState: FixtureState): FixtureState {
  let state = initialState

  for (const event of canonicalizeEvents(events)) {
    const parsedEvent = MatchEventSchema.parse(event)
    validateEventForRole(parsedEvent, state)
    validateTransition(parsedEvent, state)

    const supersededEventIds = parsedEvent.eventType === 'correction'
      ? [...state.supersededEventIds, parsedEvent.payload.targetEventId]
      : state.supersededEventIds
    state = deriveState(state.fixture, [...state.timeline, parsedEvent], supersededEventIds)
  }

  return state
}

export function deriveSettlementReadiness(state: FixtureState): SettlementReadiness {
  const { fullTimeEventId, proposedReportHash, reportAcceptances, unresolvedDisputeEventIds } = state
  if (fullTimeEventId === null || proposedReportHash === null || unresolvedDisputeEventIds.length > 0 ||
    reportAcceptances.home !== proposedReportHash || reportAcceptances.away !== proposedReportHash) {
    return { ready: false }
  }

  return { ready: true, reportHash: proposedReportHash }
}

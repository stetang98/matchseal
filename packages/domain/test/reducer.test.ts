import { describe, expect, it } from 'vitest'
import {
  deriveSettlementReadiness,
  emptyFixtureState,
  FixtureSchema,
  MatchEventSchema,
  reduceFixture,
  validateEventForRole,
  type Fixture,
  type MatchEvent
} from '../src/index.js'

const keys = {
  away: 'away-captain-key',
  home: 'home-captain-key',
  organizer: 'organizer-key',
  referee: 'referee-key'
} as const

const reportHash = `0x${'a1'.repeat(32)}`
const differentReportHash = `0x${'b2'.repeat(32)}`

function fixture(overrides: Partial<Fixture> = {}): Fixture {
  return FixtureSchema.parse({
    fixtureId: 'fixture-2026-07-11',
    homeTeamName: 'Harbor FC',
    awayTeamName: 'Riverside FC',
    organizerPublicKey: keys.organizer,
    refereePublicKey: keys.referee,
    homeCaptainPublicKey: keys.home,
    awayCaptainPublicKey: keys.away,
    refereeFeeUnits: 1250000n,
    ...overrides
  })
}

function matchEvent(overrides: Record<string, unknown> = {}): MatchEvent {
  return MatchEventSchema.parse({
    eventId: 'event-1',
    fixtureId: 'fixture-2026-07-11',
    writerPublicKey: keys.referee,
    writerRole: 'referee',
    lamportTime: 1,
    eventType: 'goal',
    payload: { minute: 1, side: 'home', scorer: 'Player H1' },
    previousEventHash: null,
    createdAt: '2026-07-11T12:00:00.000Z',
    signature: 'signature-1',
    ...overrides
  })
}

function goal(eventId: string, lamportTime: number): MatchEvent {
  return matchEvent({
    eventId,
    lamportTime,
    payload: { minute: lamportTime, side: 'home', scorer: `Player ${eventId}` },
    signature: `signature-${eventId}`
  })
}

function fullTime(): MatchEvent {
  return matchEvent({
    eventId: 'full-time',
    eventType: 'fullTime',
    lamportTime: 10,
    payload: { minute: 90 },
    signature: 'signature-full-time'
  })
}

function proposal(hash = reportHash): MatchEvent {
  return matchEvent({
    eventId: `proposal-${hash.slice(2, 6)}`,
    eventType: 'reportProposal',
    lamportTime: 11,
    payload: { reportHash: hash },
    signature: `signature-proposal-${hash.slice(2, 6)}`
  })
}

function acceptance(side: 'home' | 'away', hash = reportHash, lamportTime = 12): MatchEvent {
  const role = side === 'home' ? 'homeCaptain' : 'awayCaptain'
  const writerPublicKey = side === 'home' ? keys.home : keys.away
  return matchEvent({
    eventId: `acceptance-${side}-${hash.slice(2, 6)}-${lamportTime}`,
    eventType: 'reportAcceptance',
    lamportTime,
    payload: { reportHash: hash },
    signature: `signature-acceptance-${side}-${hash.slice(2, 6)}-${lamportTime}`,
    writerPublicKey,
    writerRole: role
  })
}

function dispute(hash = reportHash): MatchEvent {
  return matchEvent({
    eventId: `dispute-${hash.slice(2, 6)}`,
    eventType: 'reportDispute',
    lamportTime: 12,
    payload: { reason: 'The score is disputed.', reportHash: hash },
    signature: `signature-dispute-${hash.slice(2, 6)}`,
    writerPublicKey: keys.away,
    writerRole: 'awayCaptain'
  })
}

describe('fixture authorization and reductions', () => {
  it('requires distinct configured keys for the two captain roles', () => {
    expect(() => emptyFixtureState(fixture({ awayCaptainPublicKey: keys.home }))).toThrow('CAPTAIN_KEYS_MUST_DIFFER')
  })

  it('rejects a captain issuing a referee-only red card', () => {
    const event = matchEvent({
      eventId: 'red-card',
      eventType: 'redCard',
      payload: { minute: 23, player: 'Player A4', side: 'away' },
      writerPublicKey: keys.home,
      writerRole: 'homeCaptain'
    })

    expect(() => validateEventForRole(event, emptyFixtureState(fixture()))).toThrow('ROLE_FORBIDDEN')
  })

  it('rejects a claimed participant role when its public key is not configured for that role', () => {
    const event = matchEvent({
      eventId: 'forged-referee',
      eventType: 'kickoff',
      payload: { minute: 0 },
      writerPublicKey: keys.home,
      writerRole: 'referee'
    })

    expect(() => validateEventForRole(event, emptyFixtureState(fixture()))).toThrow('WRITER_KEY_MISMATCH')
  })

  it('allows any configured participant to append an audit-only incident', () => {
    const event = matchEvent({
      eventId: 'captain-incident',
      eventType: 'incident',
      payload: { minute: 31, people: ['Player H9'], summary: 'Possible offside.' },
      writerPublicKey: keys.home,
      writerRole: 'homeCaptain'
    })

    expect(() => validateEventForRole(event, emptyFixtureState(fixture()))).not.toThrow()
  })

  it('keeps corrections in history while removing their targets from effective score', () => {
    const state = reduceFixture([
      goal('goal-1', 1),
      matchEvent({
        eventId: 'correction-1',
        eventType: 'correction',
        lamportTime: 2,
        payload: { reason: 'Goal was disallowed.', targetEventId: 'goal-1' },
        signature: 'signature-correction-1'
      })
    ], emptyFixtureState(fixture()))

    expect(state.timeline.map((event) => event.eventId)).toEqual(['goal-1', 'correction-1'])
    expect(state.supersededEventIds).toEqual(['goal-1'])
    expect(state.effectiveEvents.map((event) => event.eventId)).not.toContain('goal-1')
    expect(state.score).toEqual({ home: 0, away: 0 })
  })

  it('requires full time before a referee can propose a report', () => {
    expect(() => reduceFixture([proposal()], emptyFixtureState(fixture()))).toThrow('FULL_TIME_REQUIRED')
  })

  it('requires both distinct captains to accept the current report hash', () => {
    const state = reduceFixture([
      fullTime(),
      proposal(),
      acceptance('home'),
      acceptance('away', reportHash, 13)
    ], emptyFixtureState(fixture()))

    expect(deriveSettlementReadiness(state)).toEqual({ ready: true, reportHash })
  })

  it('withdraws settlement readiness when a correction supersedes full time', () => {
    const state = reduceFixture([
      fullTime(),
      proposal(),
      acceptance('home'),
      acceptance('away', reportHash, 13),
      matchEvent({
        eventId: 'correction-full-time',
        eventType: 'correction',
        lamportTime: 14,
        payload: { reason: 'Full time was recorded in error.', targetEventId: 'full-time' },
        signature: 'signature-correction-full-time'
      })
    ], emptyFixtureState(fixture()))

    expect(deriveSettlementReadiness(state)).toEqual({ ready: false })
  })

  it('does not count duplicate approvals from one captain as dual acceptance', () => {
    const state = reduceFixture([
      fullTime(),
      proposal(),
      acceptance('home'),
      acceptance('home', reportHash, 13)
    ], emptyFixtureState(fixture()))

    expect(deriveSettlementReadiness(state)).toEqual({ ready: false })
  })

  it('rejects an acceptance for a hash other than the current proposal', () => {
    expect(() => reduceFixture([
      fullTime(),
      proposal(),
      acceptance('home', differentReportHash)
    ], emptyFixtureState(fixture()))).toThrow('REPORT_HASH_MISMATCH')
  })

  it('does not let an acceptance overwrite an unresolved dispute', () => {
    expect(() => reduceFixture([
      fullTime(),
      proposal(),
      dispute(),
      acceptance('home', reportHash, 13)
    ], emptyFixtureState(fixture()))).toThrow('DISPUTE_UNRESOLVED')
  })
})

import { describe, expect, it } from 'vitest'
import {
  buildMatchReport,
  canonicalBytes,
  canonicalizeEvents,
  computeReportHash,
  FixtureSchema,
  isMatchContentEvent,
  MatchEventSchema,
  type Fixture,
  type MatchEvent
} from '../src/index.js'

const writerKeys = {
  away: 'away-captain-key',
  home: 'home-captain-key',
  organizer: 'organizer-key',
  referee: 'referee-key'
} as const

function fixture(overrides: Partial<Fixture> = {}): Fixture {
  return FixtureSchema.parse({
    fixtureId: 'fixture-2026-07-11',
    homeTeamName: 'Harbor FC',
    awayTeamName: 'Riverside FC',
    organizerPublicKey: writerKeys.organizer,
    refereePublicKey: writerKeys.referee,
    homeCaptainPublicKey: writerKeys.home,
    awayCaptainPublicKey: writerKeys.away,
    refereeFeeUnits: 1250000n,
    ...overrides
  })
}

function event(overrides: Partial<MatchEvent> = {}): MatchEvent {
  return MatchEventSchema.parse({
    eventId: 'event-1',
    fixtureId: 'fixture-2026-07-11',
    writerPublicKey: writerKeys.referee,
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

function goal(eventId: string, lamportTime: number, side: 'home' | 'away'): MatchEvent {
  return event({
    eventId,
    lamportTime,
    payload: { minute: lamportTime, side, scorer: `${side}-${eventId}` },
    signature: `signature-${eventId}`
  })
}

describe('canonical match reports', () => {
  it('classifies only match-content events for the stable report epoch', () => {
    expect(isMatchContentEvent(event({ eventType: 'fullTime', payload: { minute: 90 } }))).toBe(true)
    expect(isMatchContentEvent(event({
      eventType: 'reportProposal',
      payload: {
        action: 'proposeReport',
        reportHash: `0x${'a1'.repeat(32)}`,
        contentRevisionHash: `0x${'b2'.repeat(32)}`,
        transactionHash: `0x${'c3'.repeat(32)}`
      }
    }))).toBe(false)
    expect(isMatchContentEvent(event({
      eventType: 'reportDispute',
      payload: {
        reportHash: `0x${'a1'.repeat(32)}`,
        reasonHash: `0x${'b2'.repeat(32)}`,
        transactionHash: `0x${'c3'.repeat(32)}`
      },
      writerPublicKey: writerKeys.away,
      writerRole: 'awayCaptain'
    }))).toBe(false)
  })

  it('produces the same hash for equivalent insertion orders', () => {
    const events = [goal('b', 11, 'away'), goal('a', 7, 'home')]
    const first = buildMatchReport(fixture(), events)
    const second = buildMatchReport(fixture(), [...events].reverse())

    expect(canonicalizeEvents(events).map((entry) => entry.eventId)).toEqual(['a', 'b'])
    expect(computeReportHash(first)).toBe(computeReportHash(second))
  })

  it('rejects floating-point token amounts', () => {
    expect(() => fixture({ refereeFeeUnits: 12.5 as never })).toThrow()
  })

  it('builds deterministic score totals and chronological display events', () => {
    const report = buildMatchReport(fixture(), [
      goal('away-goal', 12, 'away'),
      goal('home-goal', 4, 'home'),
      goal('home-goal-2', 22, 'home')
    ])

    expect(report.score).toEqual({ away: 1, home: 2 })
    expect(report.events.map((entry) => entry.eventId)).toEqual(['home-goal', 'away-goal', 'home-goal-2'])
  })

  it('preserves card, incident, correction, and substitution events in the canonical report', () => {
    const report = buildMatchReport(fixture(), [
      event({
        eventId: 'card',
        eventType: 'yellowCard',
        lamportTime: 8,
        payload: { minute: 8, player: 'Player A4', side: 'away' },
        signature: 'signature-card'
      }),
      event({
        eventId: 'incident',
        eventType: 'incident',
        lamportTime: 15,
        payload: { minute: 15, people: ['Player H9'], summary: 'Possible offside.' },
        signature: 'signature-incident'
      }),
      event({
        eventId: 'correction',
        eventType: 'correctionRequest',
        lamportTime: 16,
        payload: { reason: 'Review the incident note.', targetEventId: 'incident' },
        signature: 'signature-correction',
        writerPublicKey: writerKeys.home,
        writerRole: 'homeCaptain'
      }),
      event({
        eventId: 'substitution',
        eventType: 'substitution',
        lamportTime: 18,
        payload: { minute: 18, playerIn: 'Player H14', playerOut: 'Player H7', side: 'home' },
        signature: 'signature-substitution'
      })
    ])

    expect(report.events.map((entry) => entry.eventType)).toEqual([
      'yellowCard',
      'incident',
      'correctionRequest',
      'substitution'
    ])
  })

  it('keeps hashes stable after a JSON round-trip by serializing bigint as decimal strings', () => {
    const report = buildMatchReport(fixture(), [goal('home-goal', 7, 'home')])
    const restored = JSON.parse(JSON.stringify(report)) as typeof report

    expect(report.fixture.refereeFeeUnits).toBe('1250000')
    expect(computeReportHash(restored)).toBe(computeReportHash(report))
  })

  it('rejects non-canonical leading zeroes in serialized bigint amounts', () => {
    const report = buildMatchReport(fixture(), [goal('home-goal', 7, 'home')])
    const nonCanonical = {
      ...report,
      fixture: { ...report.fixture, refereeFeeUnits: '001250000' }
    }

    expect(() => computeReportHash(nonCanonical)).toThrow()
  })

  it('orders simultaneous events by event ID when Lamport time and writer key match', () => {
    const events = [
      goal('b', 7, 'home'),
      event({
        eventId: 'a',
        lamportTime: 7,
        payload: { minute: 7, scorer: 'Player A1', side: 'away' },
        signature: 'signature-a',
        writerPublicKey: writerKeys.referee
      })
    ]

    expect(canonicalizeEvents(events).map((entry) => entry.eventId)).toEqual(['a', 'b'])
  })

  it('uses only canonical ASCII event IDs and writer keys for sorting', () => {
    expect(() => MatchEventSchema.parse({ ...event(), eventId: 'event-\u00e9' })).toThrow()
    expect(() => MatchEventSchema.parse({ ...event(), writerPublicKey: 'referee-\u00e9' })).toThrow()
  })

  it('emits own __proto__ and integer-like keys in sorted canonical JSON order', () => {
    const value = JSON.parse('{"__proto__":"kept","2":"two","10":"ten"}') as Record<string, string>

    expect(Buffer.from(canonicalBytes(value)).toString('utf8')).toBe(
      '{"10":"ten","2":"two","__proto__":"kept"}'
    )
  })

  it('rejects unknown event types and malformed payload fields', () => {
    expect(() => MatchEventSchema.parse({
      ...event(),
      eventType: 'unknownEvent',
      payload: {}
    })).toThrow()
    expect(() => MatchEventSchema.parse({
      ...event(),
      payload: { minute: 3.5, side: 'home', scorer: 'Player H1' }
    })).toThrow()
    expect(() => MatchEventSchema.parse({
      ...event(),
      payload: { minute: 3, side: 'home', scorer: 'Player H1', unexpected: true }
    })).toThrow()
  })
})

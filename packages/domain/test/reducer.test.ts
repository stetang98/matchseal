import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  ACCEPT_REPORT_ACTION,
  canonicalBytes,
  computeContentRevisionHash,
  computeFixtureConfigurationHash,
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

function fixtureConfigurationHash(value = fixture()): `0x${string}` {
  const serializedFixture = {
    ...value,
    refereeFeeUnits: value.refereeFeeUnits.toString(10)
  }
  return `0x${createHash('sha256').update(canonicalBytes(serializedFixture)).digest('hex')}`
}

function fixtureCreated(value = fixture(), overrides: Record<string, unknown> = {}): MatchEvent {
  return matchEvent({
    eventId: 'fixture-created',
    eventType: 'fixtureCreated',
    lamportTime: 0,
    payload: { configurationHash: fixtureConfigurationHash(value) },
    signature: 'signature-fixture-created',
    writerPublicKey: keys.organizer,
    writerRole: 'organizer',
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

function proposal(
  hash = reportHash,
  contentRevisionHash = computeContentRevisionHash(fixture(), [fixtureCreated(), fullTime()])
): MatchEvent {
  return matchEvent({
    eventId: `proposal-${hash.slice(2, 6)}`,
    eventType: 'reportProposal',
    lamportTime: 11,
    payload: {
      action: 'proposeReport',
      contentRevisionHash,
      reportHash: hash,
      transactionHash: `0x${'d1'.repeat(32)}`
    },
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

function acceptanceWithEvidence(side: 'home' | 'away', hash = reportHash, lamportTime = 12): MatchEvent {
  const accepted = acceptance(side, hash, lamportTime)
  return matchEvent({
    ...accepted,
    payload: {
      reportHash: hash,
      approval: {
        signer: side === 'home'
          ? '0x1111111111111111111111111111111111111111'
          : '0x2222222222222222222222222222222222222222',
        captain: side,
        signature: `0x${(side === 'home' ? 'ab' : 'cd').repeat(65)}`,
        typedData: {
          domain: {
            name: 'MatchSeal MatchVault',
            version: '1',
            chainId: '11155111',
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
            fixtureId: `0x${'11'.repeat(32)}`,
            reportHash: hash,
            action: ACCEPT_REPORT_ACTION,
            nonce: '0',
            deadline: '2000000000'
          }
        }
      }
    }
  })
}

function dispute(hash = reportHash, lamportTime = 12): MatchEvent {
  return matchEvent({
    eventId: `dispute-${hash.slice(2, 6)}-${lamportTime}`,
    eventType: 'reportDispute',
    lamportTime,
    payload: {
      reasonHash: `0x${'c2'.repeat(32)}`,
      reportHash: hash,
      transactionHash: `0x${'d2'.repeat(32)}`
    },
    signature: `signature-dispute-${hash.slice(2, 6)}-${lamportTime}`,
    writerPublicKey: keys.away,
    writerRole: 'awayCaptain'
  })
}

function disputeResolution(settlementApproved: boolean, lamportTime = 15): MatchEvent {
  return matchEvent({
    eventId: `dispute-resolution-${settlementApproved}-${lamportTime}`,
    eventType: 'disputeResolution',
    lamportTime,
    payload: {
      action: 'resolveDispute',
      outcome: settlementApproved ? 'PAY_REFEREE' : 'REFUND_ORGANIZER',
      reasonHash: `0x${'c3'.repeat(32)}`,
      reportHash,
      transactionHash: `0x${'d3'.repeat(32)}`
    },
    signature: `signature-dispute-resolution-${settlementApproved}-${lamportTime}`,
    writerPublicKey: keys.organizer,
    writerRole: 'organizer'
  })
}

function settlementReceipt(lamportTime = 20): MatchEvent {
  return matchEvent({
    eventId: `settlement-receipt-${lamportTime}`,
    eventType: 'settlementReceipt',
    lamportTime,
    payload: { action: 'settle', reportHash, transactionHash: `0x${'d4'.repeat(32)}` },
    signature: `signature-settlement-receipt-${lamportTime}`,
    writerPublicKey: keys.organizer,
    writerRole: 'organizer'
  })
}

function resolutionSettlementReceipt(lamportTime = 20): MatchEvent {
  return matchEvent({
    eventId: `resolution-settlement-receipt-${lamportTime}`,
    eventType: 'settlementReceipt',
    lamportTime,
    payload: {
      action: 'resolveDispute',
      outcome: 'PAY_REFEREE',
      reasonHash: `0x${'c3'.repeat(32)}`,
      reportHash,
      transactionHash: `0x${'d3'.repeat(32)}`
    },
    signature: `signature-resolution-settlement-${lamportTime}`,
    writerPublicKey: keys.organizer,
    writerRole: 'organizer'
  })
}

function fixtureFunded(lamportTime = 1): MatchEvent {
  return matchEvent({
    eventId: `fixture-funded-${lamportTime}`,
    eventType: 'fixtureFunded',
    lamportTime,
    payload: { transactionHash: `0x${'f1'.repeat(32)}` },
    signature: `signature-fixture-funded-${lamportTime}`,
    writerPublicKey: keys.organizer,
    writerRole: 'organizer'
  })
}

function organizerRefundReceipt(lamportTime = 21): MatchEvent {
  return matchEvent({
    eventId: `organizer-refund-receipt-${lamportTime}`,
    eventType: 'organizerRefundReceipt',
    lamportTime,
    payload: {
      action: 'resolveDispute',
      outcome: 'REFUND_ORGANIZER',
      reasonHash: `0x${'c3'.repeat(32)}`,
      reportHash,
      transactionHash: `0x${'e1'.repeat(32)}`
    },
    signature: `signature-organizer-refund-receipt-${lamportTime}`,
    writerPublicKey: keys.organizer,
    writerRole: 'organizer'
  })
}

function disputeTimeoutReceipt(role: 'organizer' | 'referee' | 'homeCaptain' | 'awayCaptain' = 'organizer', lamportTime = 22): MatchEvent {
  return matchEvent({
    eventId: `dispute-timeout-receipt-${role}-${lamportTime}`,
    eventType: 'disputeTimeoutReceipt',
    lamportTime,
    payload: {
      action: 'finalizeDisputeTimeout',
      reportHash,
      transactionHash: `0x${'e2'.repeat(32)}`
    },
    signature: `signature-dispute-timeout-receipt-${role}-${lamportTime}`,
    writerPublicKey: keys[role === 'homeCaptain' ? 'home' : role === 'awayCaptain' ? 'away' : role],
    writerRole: role
  })
}

function settledTimeline(content: readonly MatchEvent[]): MatchEvent[] {
  const contentRevisionHash = computeContentRevisionHash(fixture(), content)
  return [
    ...content,
    proposal(reportHash, contentRevisionHash),
    acceptance('home'),
    acceptance('away', reportHash, 13),
    settlementReceipt()
  ]
}

function reductionError(reduce: () => unknown): string {
  try {
    reduce()
    return 'SUCCESS'
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

describe('fixture authorization and reductions', () => {
  it('rejects transaction-less proposal and dispute resolution payloads', () => {
    const proposed = proposal()
    expect(() => MatchEventSchema.parse({
      ...proposed,
      payload: {
        reportHash,
        contentRevisionHash: (proposed.payload as { readonly contentRevisionHash: string }).contentRevisionHash
      }
    })).toThrow()

    const resolution = disputeResolution(true)
    expect(() => MatchEventSchema.parse({
      ...resolution,
      payload: { outcome: 'PAY_REFEREE', reasonHash: `0x${'c3'.repeat(32)}`, reportHash }
    })).toThrow()
  })

  it('keeps transaction-bound resolution audit-only and changes financial state atomically on its terminal receipt', () => {
    const beforeTerminal = reduceFixture([
      fixtureCreated(), fixtureFunded(), fullTime(), proposal(), dispute(), disputeResolution(true)
    ], emptyFixtureState(fixture()))
    expect(beforeTerminal.unresolvedDisputeEventIds).toEqual([dispute().eventId])
    expect(beforeTerminal.disputeOutcome).toBeNull()
    expect(deriveSettlementReadiness(beforeTerminal)).toEqual({ ready: false })

    const terminal = matchEvent({
      eventId: 'atomic-resolution-terminal',
      eventType: 'settlementReceipt',
      lamportTime: 16,
      payload: {
        action: 'resolveDispute',
        outcome: 'PAY_REFEREE',
        reasonHash: `0x${'c3'.repeat(32)}`,
        reportHash,
        transactionHash: `0x${'d3'.repeat(32)}`
      },
      writerPublicKey: keys.organizer,
      writerRole: 'organizer'
    })
    const completed = reduceFixture([
      fixtureCreated(), fixtureFunded(), fullTime(), proposal(), dispute(), terminal
    ], emptyFixtureState(fixture()))
    expect(completed.unresolvedDisputeEventIds).toEqual([])
    expect(completed.disputeOutcome).toMatchObject({
      outcome: 'PAY_REFEREE',
      reasonHash: `0x${'c3'.repeat(32)}`,
      transactionHash: `0x${'d3'.repeat(32)}`
    })
    expect(completed.settlementReceiptEventId).toBe(terminal.eventId)
  })
  it('computes the fixture configuration hash from canonical decimal-bigint bytes', () => {
    expect(computeFixtureConfigurationHash(fixture())).toBe(fixtureConfigurationHash())
  })

  it.each([
    fixtureCreated(),
    matchEvent({
      eventId: 'revision-fixture-funded',
      eventType: 'fixtureFunded',
      payload: { transactionHash: `0x${'01'.repeat(32)}` },
      writerPublicKey: keys.organizer,
      writerRole: 'organizer'
    }),
    matchEvent({ eventId: 'revision-kickoff', eventType: 'kickoff', payload: { minute: 0 } }),
    fullTime(),
    goal('revision-goal', 2),
    matchEvent({
      eventId: 'revision-yellow-card',
      eventType: 'yellowCard',
      payload: { minute: 1, player: 'Player H2', side: 'home' }
    }),
    matchEvent({
      eventId: 'revision-red-card',
      eventType: 'redCard',
      payload: { minute: 1, player: 'Player A3', side: 'away' }
    }),
    matchEvent({
      eventId: 'revision-substitution',
      eventType: 'substitution',
      payload: { minute: 1, playerIn: 'Player H12', playerOut: 'Player H7', side: 'home' }
    }),
    matchEvent({
      eventId: 'revision-incident',
      eventType: 'incident',
      payload: { minute: 1, people: ['Player A3'], summary: 'Official incident.' }
    }),
    matchEvent({
      eventId: 'revision-correction',
      eventType: 'correction',
      payload: { reason: 'Correct the event.', targetEventId: 'revision-goal' }
    }),
    matchEvent({
      eventId: 'revision-correction-request',
      eventType: 'correctionRequest',
      payload: { reason: 'Review the event.', targetEventId: 'revision-goal' },
      writerPublicKey: keys.home,
      writerRole: 'homeCaptain'
    })
  ])('includes canonical $eventType events in the content revision', (event) => {
    expect(computeContentRevisionHash(fixture(), [event]))
      .not.toBe(computeContentRevisionHash(fixture(), []))
  })

  it('excludes report-control and settlement events from the content revision', () => {
    const revision = computeContentRevisionHash(fixture(), [])
    const controls = [
      proposal(reportHash, revision),
      acceptance('home'),
      dispute(),
      resolutionSettlementReceipt(15),
      settlementReceipt()
    ]

    expect(computeContentRevisionHash(fixture(), controls)).toBe(revision)
  })

  it('accepts backward-compatible captain approval evidence on report acceptances', () => {
    const state = reduceFixture([
      fixtureCreated(),
      fullTime(),
      proposal(reportHash, computeContentRevisionHash(fixture(), [fixtureCreated(), fullTime()])),
      acceptanceWithEvidence('home'),
      acceptanceWithEvidence('away', reportHash, 13)
    ], emptyFixtureState(fixture()))

    expect(state.reportAcceptances).toEqual({ home: reportHash, away: reportHash })
    expect(deriveSettlementReadiness(state)).toEqual({ ready: true, reportHash })
  })

  it('rejects approval evidence whose typed-data report hash disagrees with the event', () => {
    const accepted = acceptanceWithEvidence('home')
    expect(() => MatchEventSchema.parse({
      ...accepted,
      payload: {
        reportHash,
        approval: {
          ...(accepted.payload as Extract<typeof accepted.payload, { approval: unknown }>).approval,
          typedData: {
            ...(accepted.payload as Extract<typeof accepted.payload, { approval: { typedData: unknown } }>).approval.typedData,
            message: {
              ...(accepted.payload as Extract<typeof accepted.payload, { approval: { typedData: { message: unknown } } }>).approval.typedData.message,
              reportHash: differentReportHash
            }
          }
        }
      }
    })).toThrow(/report hash/i)
  })

  it('requires distinct configured keys for the two captain roles', () => {
    expect(() => emptyFixtureState(fixture({ awayCaptainPublicKey: keys.home }))).toThrow('CAPTAIN_KEYS_MUST_DIFFER')
  })

  it('rejects a referee and home captain with the same signing identity', () => {
    expect(() => emptyFixtureState(fixture({ homeCaptainPublicKey: keys.referee })))
      .toThrow('REFEREE_HOME_CAPTAIN_KEYS_MUST_DIFFER')
  })

  it('rejects a referee and away captain with the same signing identity', () => {
    expect(() => emptyFixtureState(fixture({ awayCaptainPublicKey: keys.referee })))
      .toThrow('REFEREE_AWAY_CAPTAIN_KEYS_MUST_DIFFER')
  })

  it('rejects home and away captain hex identities that differ only by prefix and case', () => {
    expect(() => emptyFixtureState(fixture({
      homeCaptainPublicKey: '0xA1b2',
      awayCaptainPublicKey: 'a1B2'
    }))).toThrow('CAPTAIN_KEYS_MUST_DIFFER')
  })

  it('allows non-hex role identities that differ by case', () => {
    expect(() => emptyFixtureState(fixture({
      refereePublicKey: 'Participant-Key',
      homeCaptainPublicKey: 'participant-key'
    }))).not.toThrow()
  })

  it('does not authorize match events before a matching fixture-created event', () => {
    expect(() => reduceFixture([goal('goal-before-fixture', 1)], emptyFixtureState(fixture())))
      .toThrow('FIXTURE_NOT_CREATED')
  })

  it('rejects fixture creation when its configuration hash does not bind the seeded fixture', () => {
    const mismatchedCreation = fixtureCreated(fixture(), {
      payload: { configurationHash: `0x${'ff'.repeat(32)}` }
    })

    expect(() => reduceFixture([mismatchedCreation], emptyFixtureState(fixture())))
      .toThrow('FIXTURE_CONFIGURATION_HASH_MISMATCH')
  })

  it('authorizes subsequent events after matching fixture creation', () => {
    const state = reduceFixture([
      fixtureCreated(),
      goal('authorized-goal', 1)
    ], emptyFixtureState(fixture()))

    expect(state.created).toBe(true)
    expect(state.score).toEqual({ home: 1, away: 0 })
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

  it('accepts a writer hex identity equivalent to its configured checksummed identity', () => {
    const configuredReferee = '0xAbCdEf0123456789aBCdef0123456789ABcDef01'
    const configuredFixture = fixture({ refereePublicKey: configuredReferee })
    const event = matchEvent({
      writerPublicKey: 'abcdef0123456789abcdef0123456789abcdef01'
    })
    const createdState = reduceFixture(
      [fixtureCreated(configuredFixture)],
      emptyFixtureState(configuredFixture)
    )

    expect(() => validateEventForRole(event, createdState)).not.toThrow()
  })

  it('keeps non-hex writer identity comparison case-sensitive', () => {
    const event = matchEvent({ writerPublicKey: 'Referee-Key' })

    expect(() => validateEventForRole(event, emptyFixtureState(fixture({
      refereePublicKey: 'referee-key'
    })))).toThrow('WRITER_KEY_MISMATCH')
  })

  it('allows any configured participant to append an audit-only incident', () => {
    const event = matchEvent({
      eventId: 'captain-incident',
      eventType: 'incident',
      payload: { minute: 31, people: ['Player H9'], summary: 'Possible offside.' },
      writerPublicKey: keys.home,
      writerRole: 'homeCaptain'
    })

    const createdState = reduceFixture([fixtureCreated()], emptyFixtureState(fixture()))
    expect(() => validateEventForRole(event, createdState)).not.toThrow()
  })

  it('keeps corrections in history while removing their targets from effective score', () => {
    const state = reduceFixture([
      fixtureCreated(),
      goal('goal-1', 1),
      matchEvent({
        eventId: 'correction-1',
        eventType: 'correction',
        lamportTime: 2,
        payload: { reason: 'Goal was disallowed.', targetEventId: 'goal-1' },
        signature: 'signature-correction-1'
      })
    ], emptyFixtureState(fixture()))

    expect(state.timeline.map((event) => event.eventId)).toEqual(['fixture-created', 'goal-1', 'correction-1'])
    expect(state.supersededEventIds).toEqual(['goal-1'])
    expect(state.effectiveEvents.map((event) => event.eventId)).not.toContain('goal-1')
    expect(state.score).toEqual({ home: 0, away: 0 })
  })

  it.each([
    matchEvent({
      eventId: 'correctable-yellow-card',
      eventType: 'yellowCard',
      payload: { minute: 1, player: 'Player H2', side: 'home' },
      signature: 'signature-correctable-yellow-card'
    }),
    matchEvent({
      eventId: 'correctable-red-card',
      eventType: 'redCard',
      payload: { minute: 1, player: 'Player A3', side: 'away' },
      signature: 'signature-correctable-red-card'
    }),
    matchEvent({
      eventId: 'correctable-substitution',
      eventType: 'substitution',
      payload: { minute: 1, playerIn: 'Player H12', playerOut: 'Player H7', side: 'home' },
      signature: 'signature-correctable-substitution'
    }),
    matchEvent({
      eventId: 'correctable-incident',
      eventType: 'incident',
      payload: { minute: 1, people: ['Player A3'], summary: 'Official incident.' },
      signature: 'signature-correctable-incident'
    })
  ])('allows a correction to supersede match-content event $eventType', (target) => {
    const correction = matchEvent({
      eventId: `correction-${target.eventId}`,
      eventType: 'correction',
      lamportTime: 2,
      payload: { reason: 'Match content corrected.', targetEventId: target.eventId },
      signature: `signature-correction-${target.eventId}`
    })
    const state = reduceFixture([fixtureCreated(), target, correction], emptyFixtureState(fixture()))

    expect(state.timeline.map((event) => event.eventId)).toContain(target.eventId)
    expect(state.timeline.map((event) => event.eventId)).toContain(correction.eventId)
    expect(state.supersededEventIds).toContain(target.eventId)
  })

  it.each([
    {
      name: 'fixture lifecycle',
      targetId: 'fixture-created',
      events: [fixtureCreated()]
    },
    {
      name: 'funding',
      targetId: 'fixture-funded',
      events: [
        fixtureCreated(),
        matchEvent({
          eventId: 'fixture-funded',
          eventType: 'fixtureFunded',
          lamportTime: 1,
          payload: { transactionHash: `0x${'01'.repeat(32)}` },
          signature: 'signature-fixture-funded',
          writerPublicKey: keys.organizer,
          writerRole: 'organizer'
        })
      ]
    },
    {
      name: 'kickoff',
      targetId: 'kickoff',
      events: [
        fixtureCreated(),
        matchEvent({
          eventId: 'kickoff',
          eventType: 'kickoff',
          lamportTime: 1,
          payload: { minute: 0 },
          signature: 'signature-kickoff'
        })
      ]
    },
    {
      name: 'full time',
      targetId: 'full-time',
      events: [fixtureCreated(), fullTime()]
    },
    {
      name: 'report proposal',
      targetId: 'proposal-a1a1',
      events: [fixtureCreated(), fullTime(), proposal()]
    },
    {
      name: 'report acceptance',
      targetId: `acceptance-home-${reportHash.slice(2, 6)}-12`,
      events: [fixtureCreated(), fullTime(), proposal(), acceptance('home')]
    },
    {
      name: 'report dispute',
      targetId: `dispute-${reportHash.slice(2, 6)}-12`,
      events: [fixtureCreated(), fullTime(), proposal(), dispute()]
    },
    {
      name: 'dispute resolution',
      targetId: 'dispute-resolution-false-15',
      events: [fixtureCreated(), fullTime(), proposal(), dispute(), disputeResolution(false)]
    },
    {
      name: 'correction',
      targetId: 'first-correction',
      events: [
        fixtureCreated(),
        goal('goal-for-first-correction', 1),
        matchEvent({
          eventId: 'first-correction',
          eventType: 'correction',
          lamportTime: 2,
          payload: { reason: 'Disallowed.', targetEventId: 'goal-for-first-correction' },
          signature: 'signature-first-correction'
        })
      ]
    },
    {
      name: 'correction request',
      targetId: 'correction-request',
      events: [
        fixtureCreated(),
        matchEvent({
          eventId: 'correction-request',
          eventType: 'correctionRequest',
          lamportTime: 1,
          payload: { reason: 'Review requested.', targetEventId: 'fixture-created' },
          signature: 'signature-correction-request',
          writerPublicKey: keys.home,
          writerRole: 'homeCaptain'
        })
      ]
    }
  ])('rejects corrections targeting $name events', ({ events, targetId }) => {
    const correction = matchEvent({
      eventId: `forbidden-correction-${targetId}`,
      eventType: 'correction',
      lamportTime: 100,
      payload: { reason: 'Forbidden target.', targetEventId: targetId },
      signature: `signature-forbidden-correction-${targetId}`
    })

    expect(() => reduceFixture([...events, correction], emptyFixtureState(fixture())))
      .toThrow('CORRECTION_TARGET_FORBIDDEN')
  })

  it('requires full time before a referee can propose a report', () => {
    expect(() => reduceFixture([fixtureCreated(), proposal()], emptyFixtureState(fixture())))
      .toThrow('FULL_TIME_REQUIRED')
  })

  it('requires both distinct captains to accept the current report hash', () => {
    const state = reduceFixture([
      fixtureCreated(),
      fullTime(),
      proposal(),
      acceptance('home'),
      acceptance('away', reportHash, 13)
    ], emptyFixtureState(fixture()))

    expect(deriveSettlementReadiness(state)).toEqual({ ready: true, reportHash })
  })

  it('invalidates captain-approved readiness when canonical match content changes', () => {
    const originalContent = [fixtureCreated(), fullTime()]
    const approvedRevision = computeContentRevisionHash(fixture(), originalContent)
    const changedContent = goal('goal-after-approval', 14)
    const state = reduceFixture([
      ...originalContent,
      proposal(reportHash, approvedRevision),
      acceptance('home'),
      acceptance('away', reportHash, 13),
      changedContent
    ], emptyFixtureState(fixture()))

    expect(state.proposedContentRevisionHash).toBe(approvedRevision)
    expect(state.currentContentRevisionHash).toBe(
      computeContentRevisionHash(fixture(), [...originalContent, changedContent])
    )
    expect(state.currentContentRevisionHash).not.toBe(state.proposedContentRevisionHash)
    expect(deriveSettlementReadiness(state)).toEqual({ ready: false })
    expect(() => reduceFixture([settlementReceipt()], state)).toThrow('SETTLEMENT_NOT_READY')
  })

  it('closes match content after the atomic organizer resolution terminal', () => {
    const originalContent = [fixtureCreated(), fullTime()]
    const approvedRevision = computeContentRevisionHash(fixture(), originalContent)
    const changedContent = matchEvent({
      eventId: 'incident-after-resolution',
      eventType: 'incident',
      lamportTime: 16,
      payload: { minute: 90, people: ['Player H9'], summary: 'Post-match incident.' },
      signature: 'signature-incident-after-resolution'
    })
    const state = reduceFixture([
      ...originalContent,
      proposal(reportHash, approvedRevision),
      dispute(),
      resolutionSettlementReceipt(15)
    ], emptyFixtureState(fixture()))

    expect(state.disputeOutcome?.settlementApproved).toBe(true)
    expect(deriveSettlementReadiness(state)).toEqual({ ready: false })
    expect(() => reduceFixture([changedContent], state)).toThrow('SETTLEMENT_FINAL')
  })

  it('converges to stale readiness when a correction arrives retroactively', () => {
    const originalGoal = goal('retroactive-goal', 5)
    const originalContent = [fixtureCreated(), originalGoal, fullTime()]
    const approvedRevision = computeContentRevisionHash(fixture(), originalContent)
    const readyState = reduceFixture([
      ...originalContent,
      proposal(reportHash, approvedRevision),
      acceptance('home'),
      acceptance('away', reportHash, 13)
    ], emptyFixtureState(fixture()))
    const retroactiveCorrection = matchEvent({
      eventId: 'retroactive-correction',
      eventType: 'correction',
      lamportTime: 6,
      payload: { reason: 'Goal was disallowed.', targetEventId: originalGoal.eventId },
      signature: 'signature-retroactive-correction'
    })

    const correctedState = reduceFixture([retroactiveCorrection], readyState)

    expect(correctedState.timeline.map((event) => event.eventId)).toEqual([
      'fixture-created',
      'retroactive-goal',
      'retroactive-correction',
      'full-time',
      `proposal-${reportHash.slice(2, 6)}`,
      `acceptance-home-${reportHash.slice(2, 6)}-12`,
      `acceptance-away-${reportHash.slice(2, 6)}-13`
    ])
    expect(correctedState.supersededEventIds).toContain(originalGoal.eventId)
    expect(correctedState.currentContentRevisionHash).not.toBe(approvedRevision)
    expect(deriveSettlementReadiness(correctedState)).toEqual({ ready: false })
  })

  it('recovers stale content through a fresh proposal for the current revision', () => {
    const originalContent = [fixtureCreated(), fullTime()]
    const approvedRevision = computeContentRevisionHash(fixture(), originalContent)
    const changedContent = goal('goal-before-reproposal', 14)
    const currentRevision = computeContentRevisionHash(fixture(), [...originalContent, changedContent])
    const freshProposal = matchEvent({
      ...proposal(differentReportHash, currentRevision),
      eventId: 'proposal-current-revision',
      lamportTime: 20,
      signature: 'signature-proposal-current-revision'
    })
    const staleState = reduceFixture([
      ...originalContent,
      proposal(reportHash, approvedRevision),
      acceptance('home'),
      acceptance('away', reportHash, 13),
      changedContent
    ], emptyFixtureState(fixture()))

    expect(deriveSettlementReadiness(staleState)).toEqual({ ready: false })

    const state = reduceFixture([
      freshProposal,
      acceptance('home', differentReportHash, 21),
      acceptance('away', differentReportHash, 22)
    ], staleState)

    expect(state.currentContentRevisionHash).toBe(currentRevision)
    expect(state.proposedContentRevisionHash).toBe(currentRevision)
    expect(state.reportAcceptances).toEqual({ home: differentReportHash, away: differentReportHash })
    expect(deriveSettlementReadiness(state)).toEqual({ ready: true, reportHash: differentReportHash })
  })

  it('does not count duplicate approvals from one captain as dual acceptance', () => {
    const state = reduceFixture([
      fixtureCreated(),
      fullTime(),
      proposal(),
      acceptance('home'),
      acceptance('home', reportHash, 13)
    ], emptyFixtureState(fixture()))

    expect(deriveSettlementReadiness(state)).toEqual({ ready: false })
  })

  it('rejects an acceptance for a hash other than the current proposal', () => {
    expect(() => reduceFixture([
      fixtureCreated(),
      fullTime(),
      proposal(),
      acceptance('home', differentReportHash)
    ], emptyFixtureState(fixture()))).toThrow('REPORT_HASH_MISMATCH')
  })

  it('does not let an acceptance overwrite an unresolved dispute', () => {
    expect(() => reduceFixture([
      fixtureCreated(),
      fullTime(),
      proposal(),
      dispute(),
      acceptance('home', reportHash, 13)
    ], emptyFixtureState(fixture()))).toThrow('DISPUTE_UNRESOLVED')
  })

  it('invalidates captain approvals when a dispute opens', () => {
    const state = reduceFixture([
      fixtureCreated(),
      fullTime(),
      proposal(),
      acceptance('home'),
      acceptance('away', reportHash, 13),
      dispute(reportHash, 14)
    ], emptyFixtureState(fixture()))

    expect(state.reportAcceptances).toEqual({ home: null, away: null })
    expect(deriveSettlementReadiness(state)).toEqual({ ready: false })
  })

  it('tracks a rejected dispute outcome and keeps that report epoch not ready', () => {
    const state = reduceFixture([
      fixtureCreated(),
      fixtureFunded(),
      fullTime(),
      proposal(),
      acceptance('home'),
      acceptance('away', reportHash, 13),
      dispute(reportHash, 14),
      organizerRefundReceipt(15)
    ], emptyFixtureState(fixture()))

    expect(state.disputeOutcome).toMatchObject({
      reportHash,
      resolutionEventId: 'organizer-refund-receipt-15',
      settlementApproved: false,
      outcome: 'REFUND_ORGANIZER'
    })
    expect(deriveSettlementReadiness(state)).toEqual({ ready: false })
  })

  it('uses the settlement terminal as the atomic organizer resolution path', () => {
    const state = reduceFixture([
      fixtureCreated(),
      fullTime(),
      proposal(),
      acceptance('home'),
      dispute(reportHash, 14),
      resolutionSettlementReceipt(15)
    ], emptyFixtureState(fixture()))

    expect(state.reportAcceptances).toEqual({ home: null, away: null })
    expect(state.disputeOutcome?.settlementApproved).toBe(true)
    expect(state.unresolvedDisputeEventIds).toEqual([])
    expect(state.settlementReceiptEventId).toBe('resolution-settlement-receipt-15')
    expect(deriveSettlementReadiness(state)).toEqual({ ready: false })
  })

  it('blocks a new proposal until the current dispute is resolved', () => {
    expect(() => reduceFixture([
      fixtureCreated(),
      fullTime(),
      proposal(),
      dispute(),
      matchEvent({ ...proposal(differentReportHash), lamportTime: 16 })
    ], emptyFixtureState(fixture()))).toThrow('DISPUTE_UNRESOLVED')
  })

  it('does not start a fresh approval epoch after a terminal dispute resolution', () => {
    expect(() => reduceFixture([
      fixtureCreated(),
      fixtureFunded(),
      fullTime(),
      proposal(),
      dispute(),
      organizerRefundReceipt(15),
      matchEvent({
        ...proposal(differentReportHash),
        eventId: 'proposal-fresh-epoch',
        lamportTime: 16
      }),
      acceptance('home', differentReportHash, 17),
      acceptance('away', differentReportHash, 18)
    ], emptyFixtureState(fixture()))).toThrow('SETTLEMENT_FINAL')
  })

  it('converges for one-shot, partitioned, and arrival-permuted reductions', () => {
    const contentRevisionHash = computeContentRevisionHash(fixture(), [
      fixtureCreated(),
      goal('earlier-goal', 5),
      fullTime(),
      goal('later-goal', 20)
    ])
    const events = [
      fixtureCreated(),
      goal('later-goal', 20),
      goal('earlier-goal', 5),
      fullTime(),
      matchEvent({ ...proposal(reportHash, contentRevisionHash), lamportTime: 30 }),
      acceptance('home', reportHash, 40),
      acceptance('away', reportHash, 50)
    ]
    const oneShot = reduceFixture(events, emptyFixtureState(fixture()))
    const partitioned = reduceFixture(
      [goal('earlier-goal', 5), acceptance('home', reportHash, 40), acceptance('away', reportHash, 50)],
      reduceFixture(
        [fixtureCreated(), goal('later-goal', 20), fullTime(),
          matchEvent({ ...proposal(reportHash, contentRevisionHash), lamportTime: 30 })],
        emptyFixtureState(fixture())
      )
    )
    const arrivalPermuted = reduceFixture(
      [acceptance('away', reportHash, 50), goal('later-goal', 20), fixtureCreated(),
        acceptance('home', reportHash, 40),
        matchEvent({ ...proposal(reportHash, contentRevisionHash), lamportTime: 30 }),
        fullTime(), goal('earlier-goal', 5)],
      emptyFixtureState(fixture())
    )

    expect(partitioned).toEqual(oneShot)
    expect(arrivalPermuted).toEqual(oneShot)
  })

  it('deduplicates an event ID only when the canonical event content is identical', () => {
    const created = fixtureCreated()
    const once = reduceFixture([created], emptyFixtureState(fixture()))

    expect(reduceFixture([created], once)).toEqual(once)

    const conflicting = fixtureCreated(fixture(), { signature: 'different-signature' })
    expect(() => reduceFixture([conflicting], once)).toThrow('DUPLICATE_EVENT_ID_CONFLICT')
  })

  it.each([
    {
      name: 'goal',
      content: [fixtureCreated(), fullTime()],
      laterEvent: goal('goal-after-settlement', 21)
    },
    {
      name: 'correction',
      content: [fixtureCreated(), goal('goal-settled-before-correction', 5), fullTime()],
      laterEvent: matchEvent({
        eventId: 'correction-after-settlement',
        eventType: 'correction',
        lamportTime: 21,
        payload: { reason: 'Too late to change a settled fixture.', targetEventId: 'goal-settled-before-correction' },
        signature: 'signature-correction-after-settlement'
      })
    }
  ])('rejects a unique $name after settlement consistently across delivery shapes', ({ content, laterEvent }) => {
    const timeline = settledTimeline(content)
    const attempts = [
      () => reduceFixture([...timeline, laterEvent], emptyFixtureState(fixture())),
      () => reduceFixture([laterEvent], reduceFixture(timeline, emptyFixtureState(fixture()))),
      () => reduceFixture([laterEvent, ...timeline.toReversed()], emptyFixtureState(fixture()))
    ]

    expect(attempts.map(reductionError)).toEqual([
      'SETTLEMENT_FINAL',
      'SETTLEMENT_FINAL',
      'SETTLEMENT_FINAL'
    ])
  })

  it('replays a retroactively ordered correction before settlement and rejects its stale receipt', () => {
    const settledGoal = goal('goal-before-retroactive-correction', 5)
    const timeline = settledTimeline([fixtureCreated(), settledGoal, fullTime()])
    const retroactiveCorrection = matchEvent({
      eventId: 'retroactive-correction-before-settlement',
      eventType: 'correction',
      lamportTime: 6,
      payload: { reason: 'Goal was disallowed before settlement.', targetEventId: settledGoal.eventId },
      signature: 'signature-retroactive-correction-before-settlement'
    })
    const attempts = [
      () => reduceFixture([...timeline, retroactiveCorrection], emptyFixtureState(fixture())),
      () => reduceFixture([retroactiveCorrection], reduceFixture(timeline, emptyFixtureState(fixture()))),
      () => reduceFixture([retroactiveCorrection, ...timeline.toReversed()], emptyFixtureState(fixture()))
    ]

    expect(attempts.map(reductionError)).toEqual([
      'SETTLEMENT_NOT_READY',
      'SETTLEMENT_NOT_READY',
      'SETTLEMENT_NOT_READY'
    ])
  })

  it('requires readiness before settlement and consumes readiness after one receipt', () => {
    expect(() => reduceFixture([
      fixtureCreated(),
      settlementReceipt()
    ], emptyFixtureState(fixture()))).toThrow('SETTLEMENT_NOT_READY')

    const readyState = reduceFixture([
      fixtureCreated(),
      fullTime(),
      proposal(),
      acceptance('home'),
      acceptance('away', reportHash, 13)
    ], emptyFixtureState(fixture()))
    const settledState = reduceFixture([settlementReceipt()], readyState)

    expect(settledState.settlementReceiptEventId).toBe('settlement-receipt-20')
    expect(deriveSettlementReadiness(settledState)).toEqual({ ready: false })
    expect(() => reduceFixture([settlementReceipt(21)], settledState)).toThrow('SETTLEMENT_FINAL')
  })

  it('rejects active-protocol plaintext dispute reasons before they enter replicated evidence', () => {
    expect(() => MatchEventSchema.parse({
      ...dispute(),
      payload: { reportHash, reason: 'The score sheet names a private player concern.' }
    })).toThrow()
  })

  it('requires every financial event to carry exact transaction and action evidence', () => {
    expect(() => MatchEventSchema.parse({
      ...fixtureFunded(),
      payload: { transactionHash: 'x' }
    })).toThrow()
    expect(() => MatchEventSchema.parse({
      ...dispute(),
      payload: { reportHash, reasonHash: `0x${'c2'.repeat(32)}` }
    })).toThrow()
    expect(() => MatchEventSchema.parse({
      ...settlementReceipt(),
      payload: { transactionHash: `0x${'d4'.repeat(32)}` }
    })).toThrow()
    expect(() => MatchEventSchema.parse({
      ...organizerRefundReceipt(),
      payload: { transactionHash: 'x' }
    })).toThrow()
    expect(() => MatchEventSchema.parse({
      ...disputeTimeoutReceipt(),
      payload: { transactionHash: '0x1234' }
    })).toThrow()
  })

  it('rejects impossible refund and timeout terminal receipts from pre-vault states', () => {
    const created = reduceFixture([fixtureCreated()], emptyFixtureState(fixture()))

    expect(() => reduceFixture([organizerRefundReceipt()], created)).toThrow('REFUND_NOT_ALLOWED')
    expect(() => reduceFixture([disputeTimeoutReceipt()], created)).toThrow('DISPUTE_TIMEOUT_NOT_ALLOWED')
  })

  it('allows a configured non-organizer role to record a timeout refund for an unresolved dispute', () => {
    const disputed = reduceFixture([
      fixtureCreated(),
      fixtureFunded(),
      fullTime(),
      proposal(reportHash, computeContentRevisionHash(fixture(), [fixtureCreated(), fixtureFunded(), fullTime()])),
      dispute(reportHash, 12)
    ], emptyFixtureState(fixture()))

    const timedOut = reduceFixture([disputeTimeoutReceipt('homeCaptain')], disputed)

    expect(timedOut.settlementReceiptEventId).toBe('dispute-timeout-receipt-homeCaptain-22')
  })

  it('records either outcome atomically and rejects every later terminal receipt', () => {
    const refundedResolution = reduceFixture([
      fixtureCreated(),
      fixtureFunded(),
      fullTime(),
      proposal(reportHash, computeContentRevisionHash(fixture(), [fixtureCreated(), fixtureFunded(), fullTime()])),
      dispute(reportHash, 12),
      organizerRefundReceipt(15)
    ], emptyFixtureState(fixture()))
    const settlementResolution = reduceFixture([
      fixtureCreated(),
      fixtureFunded(),
      fullTime(),
      proposal(reportHash, computeContentRevisionHash(fixture(), [fixtureCreated(), fixtureFunded(), fullTime()])),
      dispute(reportHash, 12),
      resolutionSettlementReceipt(15)
    ], emptyFixtureState(fixture()))

    expect(refundedResolution.disputeOutcome?.outcome).toBe('REFUND_ORGANIZER')
    expect(settlementResolution.disputeOutcome?.outcome).toBe('PAY_REFEREE')
    expect(() => reduceFixture([settlementReceipt()], refundedResolution)).toThrow('SETTLEMENT_FINAL')
    expect(() => reduceFixture([organizerRefundReceipt()], settlementResolution)).toThrow('SETTLEMENT_FINAL')
  })
})

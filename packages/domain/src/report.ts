import { createHash } from 'node:crypto'
import { z } from 'zod'
import { canonicalBytes, canonicalizeEvents } from './canonical.js'
import { FixtureSchema, MatchEventSchema, type Fixture, type MatchEvent } from './events.js'

const SerializedFixtureSchema = z.object({
  fixtureId: z.string().min(1),
  homeTeamName: z.string().min(1),
  awayTeamName: z.string().min(1),
  organizerPublicKey: z.string().min(1),
  refereePublicKey: z.string().min(1),
  homeCaptainPublicKey: z.string().min(1),
  awayCaptainPublicKey: z.string().min(1),
  refereeFeeUnits: z.string().regex(/^(0|[1-9]\d*)$/)
}).strict()

export const MatchReportSchema = z.object({
  version: z.literal(1),
  fixture: SerializedFixtureSchema,
  score: z.object({
    home: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    away: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
  }).strict(),
  events: z.array(MatchEventSchema)
}).strict()

export type SerializedFixture = z.infer<typeof SerializedFixtureSchema>
export type MatchReport = z.infer<typeof MatchReportSchema>

function serializeFixture(fixture: Fixture): SerializedFixture {
  return {
    ...fixture,
    refereeFeeUnits: fixture.refereeFeeUnits.toString(10)
  }
}

export function buildMatchReport(fixture: Fixture, events: readonly MatchEvent[]): MatchReport {
  const parsedFixture = FixtureSchema.parse(fixture)
  const canonicalEvents = canonicalizeEvents(events)

  for (const event of canonicalEvents) {
    if (event.fixtureId !== parsedFixture.fixtureId) {
      throw new TypeError(`Event ${event.eventId} does not belong to fixture ${parsedFixture.fixtureId}`)
    }
  }

  const score = { home: 0, away: 0 }
  for (const event of canonicalEvents) {
    if (event.eventType === 'goal') {
      score[event.payload.side] += 1
    }
  }

  return MatchReportSchema.parse({
    version: 1,
    fixture: serializeFixture(parsedFixture),
    score,
    events: canonicalEvents
  })
}

export function computeReportHash(report: MatchReport): `0x${string}` {
  const parsedReport = MatchReportSchema.parse(report)
  return `0x${createHash('sha256').update(canonicalBytes(parsedReport)).digest('hex')}`
}

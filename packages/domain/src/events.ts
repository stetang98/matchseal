import { z } from 'zod'

const NonEmptyStringSchema = z.string().min(1)
// Sort fields use printable ASCII so code-unit and UTF-8 byte ordering agree.
const CanonicalAsciiIdentifierSchema = NonEmptyStringSchema.regex(/^[\x21-\x7E]+$/, 'Expected printable ASCII')
const NonNegativeIntegerSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const MinuteSchema = z.number().int().min(0).max(130)
const HashSchema = NonEmptyStringSchema

export const MatchRoleSchema = z.enum(['organizer', 'referee', 'homeCaptain', 'awayCaptain'])

export const MatchEventTypeSchema = z.enum([
  'fixtureCreated',
  'fixtureFunded',
  'kickoff',
  'fullTime',
  'goal',
  'yellowCard',
  'redCard',
  'substitution',
  'incident',
  'correction',
  'correctionRequest',
  'reportProposal',
  'reportAcceptance',
  'reportDispute',
  'disputeResolution',
  'settlementReceipt'
])

export const FixtureSchema = z.object({
  fixtureId: NonEmptyStringSchema,
  homeTeamName: NonEmptyStringSchema,
  awayTeamName: NonEmptyStringSchema,
  organizerPublicKey: NonEmptyStringSchema,
  refereePublicKey: NonEmptyStringSchema,
  homeCaptainPublicKey: NonEmptyStringSchema,
  awayCaptainPublicKey: NonEmptyStringSchema,
  refereeFeeUnits: z.bigint().nonnegative()
}).strict()

const SideSchema = z.enum(['home', 'away'])

const GoalPayloadSchema = z.object({
  minute: MinuteSchema,
  side: SideSchema,
  scorer: NonEmptyStringSchema
}).strict()

const CardPayloadSchema = z.object({
  minute: MinuteSchema,
  side: SideSchema,
  player: NonEmptyStringSchema
}).strict()

const SubstitutionPayloadSchema = z.object({
  minute: MinuteSchema,
  side: SideSchema,
  playerOut: NonEmptyStringSchema,
  playerIn: NonEmptyStringSchema
}).strict()

const IncidentPayloadSchema = z.object({
  minute: MinuteSchema,
  summary: NonEmptyStringSchema,
  people: z.array(NonEmptyStringSchema)
}).strict()

const CorrectionPayloadSchema = z.object({
  targetEventId: NonEmptyStringSchema,
  reason: NonEmptyStringSchema
}).strict()

const ReportHashPayloadSchema = z.object({
  reportHash: HashSchema
}).strict()

const ReportProposalPayloadSchema = z.object({
  reportHash: HashSchema,
  contentRevisionHash: HashSchema
}).strict()

const DisputePayloadSchema = z.object({
  reportHash: HashSchema,
  reason: NonEmptyStringSchema
}).strict()

const BaseEventSchema = z.object({
  eventId: CanonicalAsciiIdentifierSchema,
  fixtureId: NonEmptyStringSchema,
  writerPublicKey: CanonicalAsciiIdentifierSchema,
  writerRole: MatchRoleSchema,
  lamportTime: NonNegativeIntegerSchema,
  previousEventHash: HashSchema.nullable(),
  createdAt: NonEmptyStringSchema,
  signature: NonEmptyStringSchema
})

function eventSchema<EventType extends z.infer<typeof MatchEventTypeSchema>, Payload extends z.ZodType>(
  eventType: EventType,
  payload: Payload
) {
  return BaseEventSchema.extend({
    eventType: z.literal(eventType),
    payload
  }).strict()
}

export const MatchEventSchema = z.discriminatedUnion('eventType', [
  eventSchema('fixtureCreated', z.object({ configurationHash: HashSchema }).strict()),
  eventSchema('fixtureFunded', z.object({ transactionHash: HashSchema }).strict()),
  eventSchema('kickoff', z.object({ minute: MinuteSchema }).strict()),
  eventSchema('fullTime', z.object({ minute: MinuteSchema }).strict()),
  eventSchema('goal', GoalPayloadSchema),
  eventSchema('yellowCard', CardPayloadSchema),
  eventSchema('redCard', CardPayloadSchema),
  eventSchema('substitution', SubstitutionPayloadSchema),
  eventSchema('incident', IncidentPayloadSchema),
  eventSchema('correction', CorrectionPayloadSchema),
  eventSchema('correctionRequest', CorrectionPayloadSchema),
  eventSchema('reportProposal', ReportProposalPayloadSchema),
  eventSchema('reportAcceptance', ReportHashPayloadSchema),
  eventSchema('reportDispute', DisputePayloadSchema),
  eventSchema('disputeResolution', z.object({ reasonHash: HashSchema, settlementApproved: z.boolean() }).strict()),
  eventSchema('settlementReceipt', z.object({ transactionHash: HashSchema }).strict())
])

export type MatchRole = z.infer<typeof MatchRoleSchema>
export type MatchEventType = z.infer<typeof MatchEventTypeSchema>
export type Fixture = z.infer<typeof FixtureSchema>
export type MatchEvent = z.infer<typeof MatchEventSchema>

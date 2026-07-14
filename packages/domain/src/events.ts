import { z } from 'zod'
import { ACCEPT_REPORT_ACTION } from './attestations.js'

const NonEmptyStringSchema = z.string().min(1)
// Sort fields use printable ASCII so code-unit and UTF-8 byte ordering agree.
const CanonicalAsciiIdentifierSchema = NonEmptyStringSchema.regex(/^[\x21-\x7E]+$/, 'Expected printable ASCII')
const NonNegativeIntegerSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const MinuteSchema = z.number().int().min(0).max(130)
const HashSchema = NonEmptyStringSchema
const FixedHexHashSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/)
const TransactionHashSchema = FixedHexHashSchema
const AddressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/)
  .refine((value) => !/^0x0{40}$/i.test(value), 'Expected a nonzero address')
const SignatureSchema = z.string().regex(/^0x[0-9a-fA-F]{130}$/)
  .refine((value) => !/^0x0{130}$/i.test(value), 'Expected a nonzero signature')
const DecimalUint256Schema = z.string().regex(/^(?:0|[1-9][0-9]{0,77})$/)
  .refine((value) => BigInt(value) <= (1n << 256n) - 1n, 'Expected uint256 range')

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
  'settlementReceipt',
  'organizerRefundReceipt',
  'disputeTimeoutReceipt'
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

const ApprovalEvidenceSchema = z.object({
  signer: AddressSchema,
  captain: z.enum(['home', 'away']),
  signature: SignatureSchema,
  typedData: z.object({
    domain: z.object({
      name: z.literal('MatchSeal MatchVault'),
      version: z.literal('1'),
      chainId: DecimalUint256Schema,
      verifyingContract: AddressSchema
    }).strict(),
    primaryType: z.literal('MatchApproval'),
    types: z.object({
      MatchApproval: z.tuple([
        z.object({ name: z.literal('fixtureId'), type: z.literal('bytes32') }).strict(),
        z.object({ name: z.literal('reportHash'), type: z.literal('bytes32') }).strict(),
        z.object({ name: z.literal('action'), type: z.literal('bytes32') }).strict(),
        z.object({ name: z.literal('nonce'), type: z.literal('uint256') }).strict(),
        z.object({ name: z.literal('deadline'), type: z.literal('uint256') }).strict()
      ]).readonly()
    }).strict(),
    message: z.object({
      fixtureId: FixedHexHashSchema,
      reportHash: FixedHexHashSchema,
      action: z.literal(ACCEPT_REPORT_ACTION),
      nonce: DecimalUint256Schema,
      deadline: DecimalUint256Schema
    }).strict()
  }).strict()
}).strict()

const ReportAcceptancePayloadSchema = z.union([
  ReportHashPayloadSchema,
  z.object({
    reportHash: FixedHexHashSchema,
    approval: ApprovalEvidenceSchema
  }).strict()
]).superRefine((value, context) => {
  if ('approval' in value && value.approval.typedData.message.reportHash.toLowerCase() !== value.reportHash.toLowerCase()) {
    context.addIssue({
      code: 'custom',
      path: ['approval', 'typedData', 'message', 'reportHash'],
      message: 'Approval evidence report hash must match the event report hash'
    })
  }
})

const ReportProposalPayloadSchema = z.object({
  action: z.literal('proposeReport'),
  reportHash: FixedHexHashSchema,
  contentRevisionHash: FixedHexHashSchema,
  transactionHash: TransactionHashSchema
}).strict()

const DisputePayloadSchema = z.object({
  reportHash: FixedHexHashSchema,
  reasonHash: FixedHexHashSchema,
  transactionHash: TransactionHashSchema
}).strict()

const SettlementReceiptPayloadSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('settle'),
    reportHash: FixedHexHashSchema,
    transactionHash: TransactionHashSchema
  }).strict(),
  z.object({
    action: z.literal('resolveDispute'),
    outcome: z.literal('PAY_REFEREE'),
    reasonHash: FixedHexHashSchema,
    reportHash: FixedHexHashSchema,
    transactionHash: TransactionHashSchema
  }).strict()
])

const OrganizerRefundReceiptPayloadSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('refund'),
    transactionHash: TransactionHashSchema
  }).strict(),
  z.object({
    action: z.literal('resolveDispute'),
    outcome: z.literal('REFUND_ORGANIZER'),
    reasonHash: FixedHexHashSchema,
    reportHash: FixedHexHashSchema,
    transactionHash: TransactionHashSchema
  }).strict()
])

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
  eventSchema('fixtureFunded', z.object({ transactionHash: TransactionHashSchema }).strict()),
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
  eventSchema('reportAcceptance', ReportAcceptancePayloadSchema),
  eventSchema('reportDispute', DisputePayloadSchema),
  eventSchema('disputeResolution', z.object({
    action: z.literal('resolveDispute'),
    outcome: z.enum(['PAY_REFEREE', 'REFUND_ORGANIZER']),
    reasonHash: FixedHexHashSchema,
    reportHash: FixedHexHashSchema,
    transactionHash: TransactionHashSchema
  }).strict()),
  eventSchema('settlementReceipt', SettlementReceiptPayloadSchema),
  eventSchema('organizerRefundReceipt', OrganizerRefundReceiptPayloadSchema),
  eventSchema('disputeTimeoutReceipt', z.object({
    action: z.literal('finalizeDisputeTimeout'),
    reportHash: FixedHexHashSchema,
    transactionHash: TransactionHashSchema
  }).strict())
])

export type MatchRole = z.infer<typeof MatchRoleSchema>
export type MatchEventType = z.infer<typeof MatchEventTypeSchema>
export type Fixture = z.infer<typeof FixtureSchema>
export type MatchEvent = z.infer<typeof MatchEventSchema>

const MatchContentEventTypes = new Set<MatchEventType>([
  'kickoff',
  'fullTime',
  'goal',
  'yellowCard',
  'redCard',
  'substitution',
  'incident'
])

const CorrectableMatchEventTypes = new Set<MatchEventType>([
  'goal', 'yellowCard', 'redCard', 'substitution', 'incident'
])

export function isMatchContentEventType(eventType: MatchEventType): boolean {
  return MatchContentEventTypes.has(eventType)
}

export function isMatchContentEvent(event: MatchEvent): boolean {
  return isMatchContentEventType(event.eventType)
}

export function isCorrectableMatchEventType(eventType: MatchEventType): boolean {
  return CorrectableMatchEventTypes.has(eventType)
}

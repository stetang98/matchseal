export {
  canonicalBytes,
  canonicalizeEvents,
  computeContentRevisionHash,
  computeFixtureConfigurationHash
} from './canonical.js'
export {
  FixtureSchema,
  MatchEventSchema,
  MatchEventTypeSchema,
  MatchRoleSchema,
  isMatchContentEvent,
  isMatchContentEventType,
  isCorrectableMatchEventType,
  type Fixture,
  type MatchEvent,
  type MatchEventType,
  type MatchRole
} from './events.js'
export { normalizeSignerIdentity, signerIdentitiesEqual } from './identity.js'
export {
  buildMatchReport,
  computeReportHash,
  MatchReportSchema,
  type MatchReport,
  type SerializedFixture
} from './report.js'
export { validateEventForRole } from './policy.js'
export {
  deriveSettlementReadiness,
  emptyFixtureState,
  reduceFixture,
  type DisputeOutcome,
  type FixtureScore,
  type FixtureState,
  type SettlementReadiness
} from './reducer.js'
export {
  ACCEPT_REPORT_ACTION,
  approvalDigest,
  approvalTypedData,
  type ApprovalAction,
  type ApprovalDigestInput
} from './attestations.js'

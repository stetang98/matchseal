import { MatchEventSchema, type Fixture, type MatchEvent, type MatchEventType, type MatchRole } from './events.js'
import { computeFixtureConfigurationHash } from './canonical.js'
import { signerIdentitiesEqual } from './identity.js'
import type { FixtureState } from './reducer.js'

const refereeOnlyEventTypes = new Set<MatchEventType>([
  'kickoff',
  'fullTime',
  'goal',
  'yellowCard',
  'redCard',
  'substitution',
  'correction',
  'reportProposal'
])

const captainOnlyEventTypes = new Set<MatchEventType>([
  'correctionRequest',
  'reportAcceptance',
  'reportDispute'
])

const organizerOnlyEventTypes = new Set<MatchEventType>([
  'fixtureCreated',
  'fixtureFunded',
  'disputeResolution',
  'settlementReceipt',
  'organizerRefundReceipt'
])

function configuredKeyForRole(fixture: Fixture, role: MatchRole): string {
  switch (role) {
    case 'organizer':
      return fixture.organizerPublicKey
    case 'referee':
      return fixture.refereePublicKey
    case 'homeCaptain':
      return fixture.homeCaptainPublicKey
    case 'awayCaptain':
      return fixture.awayCaptainPublicKey
  }
}

function assertAllowedRole(event: MatchEvent): void {
  if (refereeOnlyEventTypes.has(event.eventType) && event.writerRole !== 'referee') {
    throw new Error('ROLE_FORBIDDEN')
  }

  if (captainOnlyEventTypes.has(event.eventType) &&
    event.writerRole !== 'homeCaptain' && event.writerRole !== 'awayCaptain') {
    throw new Error('ROLE_FORBIDDEN')
  }

  if (organizerOnlyEventTypes.has(event.eventType) && event.writerRole !== 'organizer') {
    throw new Error('ROLE_FORBIDDEN')
  }
}

export function validateEventForRole(event: MatchEvent, state: FixtureState): void {
  const parsedEvent = MatchEventSchema.parse(event)

  if (parsedEvent.fixtureId !== state.fixture.fixtureId) {
    throw new Error('FIXTURE_MISMATCH')
  }

  if (!signerIdentitiesEqual(
    parsedEvent.writerPublicKey,
    configuredKeyForRole(state.fixture, parsedEvent.writerRole)
  )) {
    throw new Error('WRITER_KEY_MISMATCH')
  }

  assertAllowedRole(parsedEvent)

  if (parsedEvent.eventType === 'fixtureCreated') {
    if (parsedEvent.payload.configurationHash !== computeFixtureConfigurationHash(state.fixture)) {
      throw new Error('FIXTURE_CONFIGURATION_HASH_MISMATCH')
    }
    return
  }

  if (!state.created) {
    throw new Error('FIXTURE_NOT_CREATED')
  }
}

import { isCorrectableMatchEventType } from '@matchseal/domain/events'

import type { WorkspaceSnapshot } from '../../../shared/contracts.js'

export function correctionTargets(events: WorkspaceSnapshot['events']): WorkspaceSnapshot['events'] {
  const superseded = new Set(events.flatMap((event) =>
    event.eventType === 'correction' && typeof event.payload['targetEventId'] === 'string'
      ? [event.payload['targetEventId']]
      : []))
  return events.filter((event) => isCorrectableMatchEventType(event.eventType) && !superseded.has(event.eventId))
}

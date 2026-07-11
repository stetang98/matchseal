import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { FixtureSchema, MatchEventSchema, type Fixture, type MatchEvent } from './events.js'

const contentRevisionEventTypes = new Set<MatchEvent['eventType']>([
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
  'correctionRequest'
])

function canonicalizeValue(value: unknown, ancestors: Set<object>): string {
  if (value === null) {
    return 'null'
  }

  if (typeof value === 'boolean') {
    return value ? 'true' : 'false'
  }

  if (typeof value === 'string') {
    return JSON.stringify(value)
  }

  if (typeof value === 'bigint') {
    return JSON.stringify(value.toString(10))
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('Canonical JSON does not support NaN or Infinity')
    }
    return JSON.stringify(value)
  }

  if (typeof value === 'undefined') {
    throw new TypeError('Canonical JSON does not support undefined')
  }

  if (typeof value !== 'object') {
    throw new TypeError(`Canonical JSON does not support ${typeof value}`)
  }

  if (ancestors.has(value)) {
    throw new TypeError('Canonical JSON does not support circular references')
  }

  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      const result: string[] = []
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) {
          throw new TypeError('Canonical JSON does not support sparse arrays')
        }
        result.push(canonicalizeValue(value[index], ancestors))
      }
      return `[${result.join(',')}]`
    }

    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Canonical JSON only supports plain objects')
    }

    const objectValue = value as Record<string, unknown>
    return `{${Object.keys(objectValue).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalizeValue(objectValue[key], ancestors)}`
    ).join(',')}}`
  } finally {
    ancestors.delete(value)
  }
}

export function canonicalBytes(value: unknown): Uint8Array {
  return Buffer.from(canonicalizeValue(value, new Set()), 'utf8')
}

export function computeFixtureConfigurationHash(fixture: Fixture): `0x${string}` {
  const parsedFixture = FixtureSchema.parse(fixture)
  const serializedFixture = {
    ...parsedFixture,
    refereeFeeUnits: parsedFixture.refereeFeeUnits.toString(10)
  }
  return `0x${createHash('sha256').update(canonicalBytes(serializedFixture)).digest('hex')}`
}

export function computeContentRevisionHash(
  fixture: Fixture,
  events: readonly MatchEvent[]
): `0x${string}` {
  const parsedFixture = FixtureSchema.parse(fixture)
  const serializedFixture = {
    ...parsedFixture,
    refereeFeeUnits: parsedFixture.refereeFeeUnits.toString(10)
  }
  const contentEvents = canonicalizeEvents(events).filter((event) =>
    contentRevisionEventTypes.has(event.eventType)
  )

  for (const event of contentEvents) {
    if (event.fixtureId !== parsedFixture.fixtureId) {
      throw new TypeError(`Event ${event.eventId} does not belong to fixture ${parsedFixture.fixtureId}`)
    }
  }

  return `0x${createHash('sha256').update(canonicalBytes({
    events: contentEvents,
    fixture: serializedFixture
  })).digest('hex')}`
}

function compareAscii(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export function canonicalizeEvents(events: readonly MatchEvent[]): MatchEvent[] {
  return events.map((event) => MatchEventSchema.parse(event)).toSorted((left, right) =>
    left.lamportTime - right.lamportTime ||
    compareAscii(left.writerPublicKey.toLowerCase(), right.writerPublicKey.toLowerCase()) ||
    compareAscii(left.eventId, right.eventId)
  )
}

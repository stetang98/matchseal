import { Buffer } from 'node:buffer'
import { MatchEventSchema, type MatchEvent } from './events.js'

type CanonicalValue = null | boolean | number | string | CanonicalValue[] | { [key: string]: CanonicalValue }

function canonicalizeValue(value: unknown, ancestors: Set<object>): CanonicalValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value
  }

  if (typeof value === 'bigint') {
    return value.toString(10)
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('Canonical JSON does not support NaN or Infinity')
    }
    return value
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
      const result: CanonicalValue[] = []
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) {
          throw new TypeError('Canonical JSON does not support sparse arrays')
        }
        result.push(canonicalizeValue(value[index], ancestors))
      }
      return result
    }

    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Canonical JSON only supports plain objects')
    }

    const objectValue = value as Record<string, unknown>
    const result: { [key: string]: CanonicalValue } = {}
    for (const key of Object.keys(objectValue).sort()) {
      result[key] = canonicalizeValue(objectValue[key], ancestors)
    }
    return result
  } finally {
    ancestors.delete(value)
  }
}

export function canonicalBytes(value: unknown): Uint8Array {
  const canonicalValue = canonicalizeValue(value, new Set())
  return Buffer.from(JSON.stringify(canonicalValue), 'utf8')
}

export function canonicalizeEvents(events: readonly MatchEvent[]): MatchEvent[] {
  return events.map((event) => MatchEventSchema.parse(event)).toSorted((left, right) =>
    left.lamportTime - right.lamportTime ||
    left.writerPublicKey.toLowerCase().localeCompare(right.writerPublicKey.toLowerCase()) ||
    left.eventId.localeCompare(right.eventId)
  )
}

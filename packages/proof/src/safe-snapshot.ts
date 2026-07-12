import { types as utilTypes } from 'node:util'

const ControlCharacterPattern = /[\u0000-\u001F\u007F]/
const CanonicalArrayIndexPattern = /^(0|[1-9]\d*)$/
const SpecialPropertyNames = new Set(['__proto__', 'constructor', 'prototype'])

const MaxStringBytes = 512
const MaxReportEvents = 256
const MaxArrayLength = 512
const MaxDepth = 12
const MaxKeyBytes = 128
const MaxNodes = 2_048
const MaxEncodedBytes = 100_000

export type SafeSnapshotValue =
  | null
  | boolean
  | number
  | string
  | SafeSnapshotValue[]
  | { [key: string]: SafeSnapshotValue }

export interface SnapshotIssueContext {
  addIssue(issue: {
    readonly code: 'custom'
    readonly path: (string | number)[]
    readonly message: string
  }): void
}

function encodedJsonBytes(value: null | boolean | number | string): number {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) {
    throw new TypeError('Expected a JSON-serializable primitive')
  }
  return Buffer.byteLength(serialized, 'utf8')
}

function isAccessorDescriptor(descriptor: PropertyDescriptor): boolean {
  return 'get' in descriptor || 'set' in descriptor
}

function ownDescriptors(value: object): {
  readonly keys: readonly PropertyKey[]
  readonly descriptors: Readonly<Record<PropertyKey, PropertyDescriptor>>
} {
  const descriptors = Object.getOwnPropertyDescriptors(value) as Record<PropertyKey, PropertyDescriptor>
  return { keys: Reflect.ownKeys(descriptors), descriptors }
}

export function buildBoundedLiveReportSnapshot(
  value: unknown,
  context: SnapshotIssueContext
): SafeSnapshotValue | undefined {
  let valid = true
  const seen = new Set<object>()
  let nodes = 0
  let totalEncodedBytes = 0

  function addIssue(path: (string | number)[], message: string): void {
    valid = false
    context.addIssue({ code: 'custom', path, message })
  }

  function reject(path: (string | number)[], message: string): undefined {
    addIssue(path, message)
    return undefined
  }

  function addEncodedBytes(bytes: number, path: (string | number)[]): boolean {
    totalEncodedBytes += bytes
    if (totalEncodedBytes > MaxEncodedBytes) {
      addIssue(path, 'Live fixture report exceeds the bounded encoded size')
      return false
    }
    return true
  }

  function walk(entry: unknown, path: (string | number)[], depth: number): SafeSnapshotValue | undefined {
    if (!valid) return undefined
    if (depth > MaxDepth) {
      return reject(path, 'Live fixture report exceeds the bounded structural depth')
    }

    nodes += 1
    if (nodes > MaxNodes) {
      return reject(path, 'Live fixture report exceeds the bounded structural node count')
    }

    if (
      entry === null ||
      typeof entry === 'string' ||
      typeof entry === 'boolean' ||
      typeof entry === 'number'
    ) {
      if (typeof entry === 'string') {
        if (Buffer.byteLength(entry, 'utf8') > MaxStringBytes) {
          return reject(path, 'Live fixture report string exceeds bounded byte length')
        }
        if (ControlCharacterPattern.test(entry)) {
          return reject(path, 'Live fixture content contains unsafe control characters')
        }
      } else if (typeof entry === 'number' && !Number.isFinite(entry)) {
        return reject(path, 'Live fixture report must be JSON-serializable')
      }
      if (!addEncodedBytes(encodedJsonBytes(entry), path)) return undefined
      return entry
    }

    if (typeof entry !== 'object' || entry === undefined) {
      return reject(path, 'Live fixture report must be JSON-serializable')
    }
    if (utilTypes.isProxy(entry)) {
      return reject(path, 'Live fixture report must not contain Proxy objects or arrays')
    }
    if (seen.has(entry)) {
      return reject(path, 'Live fixture report must not contain cyclic structures')
    }
    seen.add(entry)

    if (Array.isArray(entry)) {
      const lengthDescriptor = Object.getOwnPropertyDescriptor(entry, 'length')
      if (
        lengthDescriptor === undefined ||
        isAccessorDescriptor(lengthDescriptor) ||
        lengthDescriptor.enumerable ||
        lengthDescriptor.configurable
      ) {
        seen.delete(entry)
        return reject(path, 'Live fixture report arrays must use canonical array properties')
      }
      const capturedLength = lengthDescriptor.value
      if (!Number.isSafeInteger(capturedLength) || capturedLength < 0) {
        seen.delete(entry)
        return reject(path, 'Live fixture report arrays must use canonical array properties')
      }
      if (path.length === 1 && path[0] === 'events' && capturedLength > MaxReportEvents) {
        seen.delete(entry)
        return reject(path, 'Live fixture report exceeds the bounded event count')
      }
      if (capturedLength > MaxArrayLength) {
        seen.delete(entry)
        return reject(path, 'Live fixture report exceeds the bounded array length')
      }
      if (Object.getPrototypeOf(entry) !== Array.prototype) {
        seen.delete(entry)
        return reject(path, 'Live fixture report arrays must use the standard array prototype')
      }

      const { keys, descriptors } = ownDescriptors(entry)
      if (keys.some((key) => typeof key === 'symbol')) {
        seen.delete(entry)
        return reject(path, 'Live fixture report must not use symbol keys')
      }
      const ownNames = keys as readonly string[]
      if (ownNames.length !== capturedLength + 1) {
        seen.delete(entry)
        return reject(path, 'Live fixture report arrays must not be sparse or use noncanonical properties')
      }
      for (const key of ownNames) {
        if (key === 'length') continue
        if (!CanonicalArrayIndexPattern.test(key) || Number(key) >= capturedLength) {
          seen.delete(entry)
          return reject([...path, key], 'Live fixture report arrays must not use noncanonical properties')
        }
      }
      if (!addEncodedBytes(2 + Math.max(0, capturedLength - 1), path)) {
        seen.delete(entry)
        return undefined
      }

      const snapshot: SafeSnapshotValue[] = new Array(capturedLength)
      for (let index = 0; index < capturedLength; index += 1) {
        const descriptor = descriptors[String(index)]
        if (descriptor === undefined) {
          seen.delete(entry)
          return reject([...path, index], 'Live fixture report arrays must not be sparse')
        }
        if (isAccessorDescriptor(descriptor)) {
          seen.delete(entry)
          return reject([...path, index], 'Live fixture report must not use accessor properties')
        }
        if (!descriptor.enumerable) {
          seen.delete(entry)
          return reject([...path, index], 'Live fixture report arrays must use canonical array properties')
        }
        const child = walk(descriptor.value, [...path, index], depth + 1)
        if (!valid) {
          seen.delete(entry)
          return undefined
        }
        snapshot[index] = child as SafeSnapshotValue
      }
      seen.delete(entry)
      return snapshot
    }

    const prototype = Object.getPrototypeOf(entry)
    if (prototype !== Object.prototype && prototype !== null) {
      seen.delete(entry)
      return reject(path, 'Live fixture report objects must use ordinary or null-prototype objects')
    }

    const { keys, descriptors } = ownDescriptors(entry)
    if (keys.some((key) => typeof key === 'symbol')) {
      seen.delete(entry)
      return reject(path, 'Live fixture report must not use symbol keys')
    }
    const ownNames = keys as readonly string[]
    if (!addEncodedBytes(2 + Math.max(0, ownNames.length - 1), path)) {
      seen.delete(entry)
      return undefined
    }

    const snapshot = Object.create(null) as { [key: string]: SafeSnapshotValue }
    for (const key of ownNames) {
      if (SpecialPropertyNames.has(key)) {
        seen.delete(entry)
        return reject([...path, key], 'Live fixture report must not contain special property names')
      }
      const descriptor = descriptors[key]
      if (descriptor === undefined) {
        seen.delete(entry)
        return reject([...path, key], 'Live fixture report must be JSON-serializable')
      }
      if (isAccessorDescriptor(descriptor)) {
        seen.delete(entry)
        return reject([...path, key], 'Live fixture report must not use accessor properties')
      }
      if (!descriptor.enumerable) {
        seen.delete(entry)
        return reject([...path, key], 'Live fixture report must not contain non-enumerable properties')
      }
      if (Buffer.byteLength(key, 'utf8') > MaxKeyBytes) {
        seen.delete(entry)
        return reject([...path, key], 'Live fixture report key exceeds bounded byte length')
      }
      if (!addEncodedBytes(encodedJsonBytes(key) + 1, [...path, key])) {
        seen.delete(entry)
        return undefined
      }
      const child = walk(descriptor.value, [...path, key], depth + 1)
      if (!valid) {
        seen.delete(entry)
        return undefined
      }
      Object.defineProperty(snapshot, key, {
        value: child as SafeSnapshotValue,
        enumerable: true,
        configurable: false,
        writable: false
      })
    }
    seen.delete(entry)
    return snapshot
  }

  return walk(value, [], 0)
}

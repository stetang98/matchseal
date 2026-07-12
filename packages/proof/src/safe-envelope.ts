import { types as utilTypes } from 'node:util'

const CanonicalArrayIndexPattern = /^(0|[1-9]\d*)$/

type DescriptorBag = Readonly<Record<PropertyKey, PropertyDescriptor>>

function descriptorFromBag(
  descriptors: DescriptorBag,
  key: PropertyKey
): PropertyDescriptor | undefined {
  return Reflect.getOwnPropertyDescriptor(descriptors, key)?.value as PropertyDescriptor | undefined
}

function assertNotProxy(value: unknown, path: string): void {
  if (typeof value === 'object' && value !== null && utilTypes.isProxy(value)) {
    throw new TypeError(`${path} must not be a Proxy`)
  }
}

export interface OwnDataEnvelope {
  has(key: string): boolean
  read(key: string): unknown
  pick(keys: readonly string[]): Record<string, unknown>
}

export function ownDataEnvelope(value: unknown, path: string): OwnDataEnvelope {
  assertNotProxy(value, path)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${path} must be an own-data object`)
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${path} must not inherit proof data through its prototype`)
  }
  const descriptors = Object.getOwnPropertyDescriptors(value) as unknown as DescriptorBag

  function read(key: string): unknown {
    const descriptor = descriptorFromBag(descriptors, key)
    if (descriptor === undefined) return undefined
    if ('get' in descriptor || 'set' in descriptor) {
      throw new TypeError(`${path}.${key} must not be an accessor property`)
    }
    if (!descriptor.enumerable) {
      throw new TypeError(`${path}.${key} must be an enumerable own data property`)
    }
    return descriptor.value
  }

  return {
    has: (key) => descriptorFromBag(descriptors, key) !== undefined,
    read,
    pick: (keys) => Object.fromEntries(
      keys
        .filter((key) => descriptorFromBag(descriptors, key) !== undefined)
        .map((key) => [key, read(key)])
    )
  }
}

export function mapOwnDataArray(
  value: unknown,
  path: string,
  maxLength: number,
  collectionLabel: string,
  project: (entry: unknown, path: string, index: number) => unknown
): unknown {
  assertNotProxy(value, path)
  if (!Array.isArray(value)) return value
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length')
  if (
    lengthDescriptor === undefined ||
    'get' in lengthDescriptor ||
    'set' in lengthDescriptor ||
    lengthDescriptor.enumerable ||
    lengthDescriptor.configurable
  ) {
    throw new TypeError(`${path}.length must be a canonical data property`)
  }
  const capturedLength = lengthDescriptor.value
  if (!Number.isSafeInteger(capturedLength) || capturedLength < 0) {
    throw new TypeError(`${path}.length must be a canonical data property`)
  }
  if (!Number.isSafeInteger(maxLength) || maxLength < 0) {
    throw new TypeError(`${path} requires a nonnegative safe maximum length`)
  }
  if (capturedLength > maxLength) {
    throw new TypeError(`Expected at most ${maxLength} ${collectionLabel}`)
  }
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    throw new TypeError(`${path} must use the standard array prototype`)
  }

  const descriptors = Object.getOwnPropertyDescriptors(value) as unknown as DescriptorBag
  const keys = Reflect.ownKeys(descriptors)
  if (keys.some((key) => typeof key === 'symbol')) {
    throw new TypeError(`${path} must not contain symbol properties`)
  }
  const ownNames = keys as readonly string[]
  if (ownNames.length !== capturedLength + 1) {
    throw new TypeError(`${path} must be a dense own-data array`)
  }

  const output = new Array<unknown>(capturedLength)
  for (let index = 0; index < capturedLength; index += 1) {
    const key = String(index)
    if (!CanonicalArrayIndexPattern.test(key)) {
      throw new TypeError(`${path}[${index}] must be a canonical array index`)
    }
    const descriptor = descriptorFromBag(descriptors, key)
    if (descriptor === undefined) {
      throw new TypeError(`${path}[${index}] must be an own data property`)
    }
    if ('get' in descriptor || 'set' in descriptor) {
      throw new TypeError(`${path}[${index}] must not be an accessor property`)
    }
    if (!descriptor.enumerable) {
      throw new TypeError(`${path}[${index}] must be an enumerable own data property`)
    }
    output[index] = project(descriptor.value, `${path}[${index}]`, index)
  }

  for (const key of ownNames) {
    if (key === 'length') continue
    if (!CanonicalArrayIndexPattern.test(key) || Number(key) >= capturedLength) {
      throw new TypeError(`${path}.${key} must not be a noncanonical array property`)
    }
  }
  return output
}

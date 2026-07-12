import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

const MaxDepth = 32
const MaxNodes = 2_048
const MaxStringBytes = 4_096

function byteOrder(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

function boundedText(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8')
  return bytes.byteLength <= MaxStringBytes ? bytes : bytes.subarray(0, MaxStringBytes)
}

export function compareCanonicalText(left: string, right: string): number {
  return byteOrder(left, right)
}

export function isBoundedJson(value: unknown): boolean {
  const stack: Array<{ readonly depth: number; readonly value: unknown }> = [{ depth: 0, value }]
  let nodes = 0
  try {
    while (stack.length > 0) {
      const item = stack.pop()
      if (item === undefined) break
      nodes += 1
      if (nodes > MaxNodes || item.depth > MaxDepth) return false
      const current = item.value
      if (current === null || typeof current === 'boolean') continue
      if (typeof current === 'number') {
        if (!Number.isFinite(current)) return false
        continue
      }
      if (typeof current === 'string') {
        if (Buffer.byteLength(current, 'utf8') > MaxStringBytes) return false
        continue
      }
      if (typeof current !== 'object') return false
      if (Array.isArray(current)) {
        for (const child of current) stack.push({ depth: item.depth + 1, value: child })
        continue
      }
      const keys = Object.keys(current)
      for (const key of keys) {
        if (Buffer.byteLength(key, 'utf8') > MaxStringBytes) return false
        stack.push({ depth: item.depth + 1, value: Reflect.get(current, key) })
      }
    }
    return true
  } catch {
    return false
  }
}

export function digestUnknown(value: unknown): string {
  const hash = createHash('sha256')
  const seen = new WeakMap<object, number>()
  const stack: Array<{ readonly depth: number; readonly value: unknown }> = [{ depth: 0, value }]
  let nodes = 0
  let seenCount = 0

  try {
    while (stack.length > 0) {
      const item = stack.pop()
      if (item === undefined) break
      nodes += 1
      if (nodes > MaxNodes) {
        hash.update('limit:nodes;')
        break
      }
      if (item.depth > MaxDepth) {
        hash.update('limit:depth;')
        continue
      }

      const current = item.value
      if (current === null) { hash.update('null;'); continue }
      switch (typeof current) {
        case 'undefined': hash.update('undefined;'); continue
        case 'boolean': hash.update(current ? 'boolean:1;' : 'boolean:0;'); continue
        case 'number': {
          const encoded = Number.isNaN(current) ? 'NaN' : Object.is(current, -0) ? '-0' : String(current)
          hash.update(`number:${encoded};`)
          continue
        }
        case 'bigint': hash.update(`bigint:${boundedText(current.toString(10)).toString('hex')};`); continue
        case 'string': {
          const bytes = boundedText(current)
          hash.update(`string:${Buffer.byteLength(current, 'utf8')}:${bytes.toString('hex')};`)
          continue
        }
        case 'symbol': hash.update('symbol;'); continue
        case 'function': hash.update('function;'); continue
      }

      const previous = seen.get(current)
      if (previous !== undefined) {
        hash.update(`cycle:${previous};`)
        continue
      }
      seen.set(current, seenCount)
      seenCount += 1
      if (Array.isArray(current)) {
        hash.update(`array:${current.length};`)
        for (let index = current.length - 1; index >= 0; index -= 1) {
          stack.push({ depth: item.depth + 1, value: current[index] })
        }
        continue
      }

      let keys: string[]
      try {
        keys = Object.keys(current).sort(byteOrder)
      } catch {
        hash.update('object:uninspectable;')
        continue
      }
      hash.update(`object:${keys.length};`)
      for (let index = keys.length - 1; index >= 0; index -= 1) {
        const key = keys[index]
        if (key === undefined) continue
        let child: unknown
        try {
          child = Reflect.get(current, key)
        } catch {
          child = Symbol.for('matchseal.unreadable')
        }
        stack.push({ depth: item.depth + 1, value: child })
        stack.push({ depth: item.depth + 1, value: key })
      }
    }
  } catch {
    hash.update('digest:failed;')
  }
  return hash.digest('hex')
}

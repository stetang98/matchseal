// @vitest-environment node

import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  generateProofArtifacts,
  verifyConsoleCapture
} from '../../scripts/build-proof.mjs'

const temporaryDirectories = new Set()
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const siteRoot = path.resolve(import.meta.dirname, '..')
const knownAssetNames = [
  'matchseal-football-context-v1.png',
  'matchseal-logo-transparent-v1.png'
]

async function installKnownAssets(directory, omittedName) {
  await mkdir(directory, { recursive: true })
  for (const fileName of knownAssetNames) {
    if (fileName === omittedName) continue
    const source = await readFile(path.join(siteRoot, 'public', fileName))
    await writeFile(path.join(directory, fileName), source)
  }
}

async function temporaryDirectory() {
  const directory = await mkdtemp(path.join(tmpdir(), 'matchseal-build-proof-'))
  temporaryDirectories.add(directory)
  return directory
}

afterEach(async () => {
  await Promise.all([...temporaryDirectories].map((directory) => rm(directory, { recursive: true, force: true })))
  temporaryDirectories.clear()
})

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])))
  return Buffer.concat([length, typeBuffer, data, checksum])
}

function validPng(width = 640, height = 360) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  const row = Buffer.alloc(1 + width * 4)
  const pixels = Buffer.alloc(row.length * height)
  for (let index = 0; index < height; index += 1) row.copy(pixels, index * row.length)
  return Buffer.concat([
    pngSignature,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function reviewedRecord(digest) {
  return {
    schemaVersion: 1,
    consoleCapture: {
      status: 'verified',
      fileName: 'matchseal-console-v1.png',
      reviewedSha256: digest,
      review: {
        method: 'manual-visual-qa',
        reviewedAt: '2026-07-12T12:00:00.000Z',
        reviewedBy: 'Ste Tang (@Stetang3438)'
      },
      source: {
        kind: 'synthetic-renderer-fixture-playwright',
        capturedAt: '2026-07-12T11:55:00.000Z'
      }
    }
  }
}

describe('console capture provenance', () => {
  it('rejects an exact-name symlink', async () => {
    const directory = await temporaryDirectory()
    const contextualPath = path.join(directory, 'matchseal-football-context-v1.png')
    const capturePath = path.join(directory, 'matchseal-console-v1.png')
    await installKnownAssets(directory)
    const image = await readFile(contextualPath)
    await symlink(contextualPath, capturePath)

    await expect(verifyConsoleCapture({
      capturePath,
      evidenceRecord: reviewedRecord(createHash('sha256').update(image).digest('hex'))
    })).rejects.toThrow(/symlink/i)
  })

  it('rejects a contextual PNG renamed to the capture filename', async () => {
    const directory = await temporaryDirectory()
    const contextualPath = path.join(directory, 'matchseal-football-context-v1.png')
    const capturePath = path.join(directory, 'matchseal-console-v1.png')
    await installKnownAssets(directory)
    const contextualImage = await readFile(contextualPath)
    const digest = createHash('sha256').update(contextualImage).digest('hex')
    await writeFile(capturePath, contextualImage)

    await expect(verifyConsoleCapture({
      capturePath,
      evidenceRecord: reviewedRecord(digest)
    })).rejects.toThrow(/pinned non-product/i)
  })

  it('fails closed when an expected pinned comparator is missing', async () => {
    const directory = await temporaryDirectory()
    await installKnownAssets(directory, 'matchseal-logo-transparent-v1.png')

    await expect(verifyConsoleCapture({
      capturePath: path.join(directory, 'matchseal-console-v1.png'),
      evidenceRecord: { schemaVersion: 1, consoleCapture: { status: 'pending' } }
    })).rejects.toThrow(/matchseal-logo-transparent-v1\.png.*missing/i)
  })

  it('fails closed when an expected pinned comparator is replaced', async () => {
    const directory = await temporaryDirectory()
    await installKnownAssets(directory)
    await writeFile(path.join(directory, 'matchseal-football-context-v1.png'), validPng())

    await expect(verifyConsoleCapture({
      capturePath: path.join(directory, 'matchseal-console-v1.png'),
      evidenceRecord: { schemaVersion: 1, consoleCapture: { status: 'pending' } }
    })).rejects.toThrow(/matchseal-football-context-v1\.png.*digest/i)
  })

  it('rejects the historical contextual digest when comparator paths are elsewhere', async () => {
    const directory = await temporaryDirectory()
    const comparatorDirectory = path.join(directory, 'comparators-moved')
    const capturePath = path.join(directory, 'matchseal-console-v1.png')
    await installKnownAssets(comparatorDirectory)
    const historicalContext = await readFile(path.join(siteRoot, 'public', 'matchseal-football-context-v1.png'))
    const digest = createHash('sha256').update(historicalContext).digest('hex')
    await writeFile(capturePath, historicalContext)

    await expect(verifyConsoleCapture({
      capturePath,
      evidenceRecord: reviewedRecord(digest),
      nonProductAssetDirectory: comparatorDirectory
    })).rejects.toThrow(/pinned non-product/i)
  })

  it('rejects a signature-only truncated PNG', async () => {
    const directory = await temporaryDirectory()
    const capturePath = path.join(directory, 'matchseal-console-v1.png')
    await installKnownAssets(directory)
    await writeFile(capturePath, pngSignature)

    await expect(verifyConsoleCapture({
      capturePath,
      evidenceRecord: reviewedRecord(createHash('sha256').update(pngSignature).digest('hex'))
    })).rejects.toThrow(/png/i)
  })

  it('rejects a digest mismatch', async () => {
    const directory = await temporaryDirectory()
    const capturePath = path.join(directory, 'matchseal-console-v1.png')
    await installKnownAssets(directory)
    await writeFile(capturePath, validPng())

    await expect(verifyConsoleCapture({
      capturePath,
      evidenceRecord: reviewedRecord('0'.repeat(64))
    })).rejects.toThrow(/digest/i)
  })

  it('accepts a fully decoded PNG whose digest and review metadata match', async () => {
    const directory = await temporaryDirectory()
    const capturePath = path.join(directory, 'matchseal-console-v1.png')
    const image = validPng()
    const digest = createHash('sha256').update(image).digest('hex')
    await installKnownAssets(directory)
    await writeFile(capturePath, image)

    await expect(verifyConsoleCapture({
      capturePath,
      evidenceRecord: reviewedRecord(digest)
    })).resolves.toEqual({
      status: 'verified',
      fileName: 'matchseal-console-v1.png',
      sha256: digest,
      width: 640,
      height: 360,
      reviewedAt: '2026-07-12T12:00:00.000Z'
    })
  })

  it.each([
    ['whitespace reviewer', (record) => { record.consoleCapture.review.reviewedBy = '   ' }, /reviewer.*Ste Tang/i],
    ['wrong reviewer', (record) => { record.consoleCapture.review.reviewedBy = 'Ste Tang' }, /reviewer.*Ste Tang/i],
    ['whitespace source', (record) => { record.consoleCapture.source.kind = '   ' }, /source kind.*synthetic-renderer-fixture-playwright/i],
    ['wrong source', (record) => { record.consoleCapture.source.kind = 'running-app-capture' }, /source kind.*synthetic-renderer-fixture-playwright/i],
    ['non-canonical review time', (record) => { record.consoleCapture.review.reviewedAt = ' 2026-07-12T12:00:00.000Z ' }, /review timestamp.*canonical ISO/i]
  ])('rejects %s metadata', async (_label, mutate, expectedError) => {
    const directory = await temporaryDirectory()
    const capturePath = path.join(directory, 'matchseal-console-v1.png')
    const image = validPng()
    const record = reviewedRecord(createHash('sha256').update(image).digest('hex'))
    mutate(record)
    await installKnownAssets(directory)
    await writeFile(capturePath, image)

    await expect(verifyConsoleCapture({ capturePath, evidenceRecord: record })).rejects.toThrow(expectedError)
  })

  it('rejects a capture timestamp later than its review timestamp', async () => {
    const directory = await temporaryDirectory()
    const capturePath = path.join(directory, 'matchseal-console-v1.png')
    const image = validPng()
    const record = reviewedRecord(createHash('sha256').update(image).digest('hex'))
    record.consoleCapture.source.capturedAt = '2026-07-12T12:00:01.000Z'
    await installKnownAssets(directory)
    await writeFile(capturePath, image)

    await expect(verifyConsoleCapture({ capturePath, evidenceRecord: record })).rejects.toThrow(/captured.*reviewed|timestamp order/i)
  })

  it.each([
    ['/Users/example/private/capture.png', 'local path'],
    [[['API', 'KEY'].join('_'), 'super-secret-value'].join('='), 'secret-shaped value']
  ])('rejects %s free-text metadata instead of publishing it', async (description) => {
    const directory = await temporaryDirectory()
    const capturePath = path.join(directory, 'matchseal-console-v1.png')
    const image = validPng()
    const record = reviewedRecord(createHash('sha256').update(image).digest('hex'))
    record.consoleCapture.source.description = description
    await installKnownAssets(directory)
    await writeFile(capturePath, image)

    await expect(verifyConsoleCapture({ capturePath, evidenceRecord: record })).rejects.toThrow(/source.*unexpected|free-text/i)
  })
})

function projectedProof(generation) {
  return {
    schemaVersion: 1,
    generatedAt: `2026-07-12T12:00:0${generation}.000Z`,
    generation
  }
}

describe('proof pair generation', () => {
  it('serializes overlapping generators so the visible raw and module outputs cannot cross generations', async () => {
    const root = await temporaryDirectory()
    const publicDirectory = path.join(root, 'site', 'public')
    const sourceDirectory = path.join(root, 'site', 'src')
    const proofDirectory = path.join(root, 'proof')
    await mkdir(publicDirectory, { recursive: true })
    await mkdir(sourceDirectory, { recursive: true })
    await mkdir(proofDirectory, { recursive: true })

    let releaseFirst
    const firstPaused = new Promise((resolve) => { releaseFirst = resolve })
    let confirmFirstStarted
    const firstStarted = new Promise((resolve) => { confirmFirstStarted = resolve })

    const first = generateProofArtifacts({
      rootDir: root,
      loadGeneration: async () => {
        confirmFirstStarted()
        await firstPaused
        return {
          projected: projectedProof(1),
          persistSourceManifest: true,
          media: { consoleCapture: { status: 'pending' } }
        }
      }
    })

    await firstStarted
    const second = generateProofArtifacts({
      rootDir: root,
      loadGeneration: async () => ({
        projected: projectedProof(2),
        persistSourceManifest: true,
        media: { consoleCapture: { status: 'pending' } }
      })
    })
    releaseFirst()
    await Promise.all([first, second])

    const publicText = await readFile(path.join(publicDirectory, 'proof.json'), 'utf8')
    const sourceText = await readFile(path.join(proofDirectory, 'manifest.json'), 'utf8')
    const moduleText = await readFile(path.join(sourceDirectory, 'generated-proof.ts'), 'utf8')
    const publicProof = JSON.parse(publicText)
    expect(moduleText).toContain("import proofManifestJson from '../public/proof.json'")
    expect(moduleText).toContain('export const generatedProofManifest = proofManifestJson as SiteProofManifest')
    expect(moduleText).not.toContain(`\"generation\": ${publicProof.generation}`)
    expect(sourceText).toBe(publicText)
    expect([1, 2]).toContain(publicProof.generation)
  })
})

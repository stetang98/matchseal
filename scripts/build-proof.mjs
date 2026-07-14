import { constants, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateSync } from 'node:zlib'
import lockfile from 'proper-lockfile'
import { tsImport } from 'tsx/esm/api'
import {
  computeWorkspaceFingerprint,
  deriveEvidenceClaims,
  readEvidenceSources,
  readLockedDependencyVersions
} from './evidence-sources.mjs'

const scriptPath = fileURLToPath(import.meta.url)
const scriptDir = path.dirname(scriptPath)
const defaultRootDir = path.resolve(scriptDir, '..')
const verifiedCaptureBasename = 'matchseal-console-v2.png'
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const minimumCaptureWidth = 640
const minimumCaptureHeight = 360
const maximumCaptureDimension = 8192
const maximumDecodedBytes = 256 * 1024 * 1024
const reviewedByIdentity = 'Ste Tang (@Stetang3438)'
const captureSourceKind = 'synthetic-renderer-fixture-playwright'
const knownNonProductSiteImages = Object.freeze([
  Object.freeze({
    fileName: 'matchseal-football-context-v1.png',
    sha256: 'c6ad1e0de83f96e2d922a9439b741d0d10aa7bc1aca00f13a17711ae7376d2fd'
  }),
  Object.freeze({
    fileName: 'matchseal-logo-transparent-v1.png',
    sha256: '033924649abb1d35017fce593a20d053bf146b060d012c5340dae86782b9c1ac'
  })
])

function generationPaths(rootDir) {
  const outputDir = path.join(rootDir, 'site', 'public')
  const generatedDir = path.join(rootDir, 'site', 'src')
  return {
    sourceManifestPath: path.join(rootDir, 'proof', 'manifest.json'),
    captureEvidencePath: path.join(rootDir, 'site', 'capture-evidence.json'),
    consoleCapturePath: path.join(outputDir, verifiedCaptureBasename),
    outputDir,
    outputPath: path.join(outputDir, 'proof.json'),
    generatedDir,
    generatedPath: path.join(generatedDir, 'generated-proof.ts'),
    lockTarget: path.join(rootDir, 'site', '.build-proof-generation')
  }
}

function assertExactKeys(value, expectedKeys, label) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  const actualKeys = Object.keys(value).sort()
  const sortedExpectedKeys = [...expectedKeys].sort()
  if (actualKeys.length !== sortedExpectedKeys.length || actualKeys.some((key, index) => key !== sortedExpectedKeys[index])) {
    throw new Error(`${label} contains unexpected or missing fields`)
  }
}

function assertBoundedString(value, label, maximumLength = 200) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximumLength) {
    throw new Error(`${label} must be a non-empty bounded string`)
  }
}

function assertIsoTimestamp(value, label) {
  assertBoundedString(value, label, 40)
  const date = new Date(value)
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) {
    throw new Error(`${label} must be a canonical ISO timestamp`)
  }
  return date.getTime()
}

function validateCaptureEvidenceRecord(record) {
  assertExactKeys(record, ['schemaVersion', 'consoleCapture'], 'capture evidence record')
  if (record.schemaVersion !== 1) throw new Error('Unsupported capture evidence schema version')

  const capture = record.consoleCapture
  if (capture?.status === 'pending') {
    assertExactKeys(capture, ['status'], 'pending console capture evidence')
    return capture
  }

  assertExactKeys(
    capture,
    ['status', 'fileName', 'reviewedSha256', 'review', 'source'],
    'verified console capture evidence'
  )
  if (capture.status !== 'verified') throw new Error('Console capture evidence status must be pending or verified')
  if (capture.fileName !== verifiedCaptureBasename) throw new Error('Verified console capture filename is not allowed')
  if (typeof capture.reviewedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(capture.reviewedSha256)) {
    throw new Error('Reviewed console capture SHA-256 digest is invalid')
  }

  assertExactKeys(capture.review, ['method', 'reviewedAt', 'reviewedBy'], 'console capture review metadata')
  if (capture.review.method !== 'manual-visual-qa') throw new Error('Console capture review method is invalid')
  const reviewedAt = assertIsoTimestamp(capture.review.reviewedAt, 'Console capture review timestamp')
  if (capture.review.reviewedBy !== reviewedByIdentity) {
    throw new Error(`Console capture reviewer must be ${reviewedByIdentity}`)
  }

  assertExactKeys(capture.source, ['kind', 'capturedAt'], 'console capture source metadata')
  if (capture.source.kind !== captureSourceKind) {
    throw new Error(`Console capture source kind must be ${captureSourceKind}`)
  }
  const capturedAt = assertIsoTimestamp(capture.source.capturedAt, 'Console capture source timestamp')
  if (capturedAt > reviewedAt) throw new Error('Console capture timestamp order requires capturedAt <= reviewedAt')
  return capture
}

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

function paethPredictor(left, above, upperLeft) {
  const prediction = left + above - upperLeft
  const distanceLeft = Math.abs(prediction - left)
  const distanceAbove = Math.abs(prediction - above)
  const distanceUpperLeft = Math.abs(prediction - upperLeft)
  if (distanceLeft <= distanceAbove && distanceLeft <= distanceUpperLeft) return left
  if (distanceAbove <= distanceUpperLeft) return above
  return upperLeft
}

function decodeScanlines(inflated, width, height, bitsPerPixel) {
  const rowLength = Math.ceil((width * bitsPerPixel) / 8)
  const expectedLength = height * (rowLength + 1)
  if (inflated.length !== expectedLength) throw new Error('PNG decoded byte length is invalid')

  const bytesPerPixel = Math.max(1, Math.ceil(bitsPerPixel / 8))
  let previous = Buffer.alloc(rowLength)
  let offset = 0
  for (let rowIndex = 0; rowIndex < height; rowIndex += 1) {
    const filter = inflated[offset]
    offset += 1
    if (filter === undefined || filter > 4) throw new Error('PNG scanline filter is invalid')
    const encoded = inflated.subarray(offset, offset + rowLength)
    const decoded = Buffer.allocUnsafe(rowLength)
    offset += rowLength
    for (let index = 0; index < rowLength; index += 1) {
      const left = index >= bytesPerPixel ? decoded[index - bytesPerPixel] : 0
      const above = previous[index]
      const upperLeft = index >= bytesPerPixel ? previous[index - bytesPerPixel] : 0
      const value = encoded[index]
      if (value === undefined || above === undefined) throw new Error('PNG scanline is truncated')
      if (filter === 0) decoded[index] = value
      if (filter === 1) decoded[index] = (value + left) & 0xff
      if (filter === 2) decoded[index] = (value + above) & 0xff
      if (filter === 3) decoded[index] = (value + Math.floor((left + above) / 2)) & 0xff
      if (filter === 4) decoded[index] = (value + paethPredictor(left, above, upperLeft)) & 0xff
    }
    previous = decoded
  }
}

function decodePng(buffer) {
  if (buffer.length < pngSignature.length || !buffer.subarray(0, pngSignature.length).equals(pngSignature)) {
    throw new Error('PNG signature is invalid')
  }

  let offset = pngSignature.length
  let header
  let sawPalette = false
  let sawImageData = false
  let sawImageEnd = false
  const imageData = []
  while (offset < buffer.length) {
    if (offset + 12 > buffer.length) throw new Error('PNG chunk is truncated')
    const length = buffer.readUInt32BE(offset)
    const typeStart = offset + 4
    const dataStart = typeStart + 4
    const dataEnd = dataStart + length
    const checksumEnd = dataEnd + 4
    if (checksumEnd > buffer.length) throw new Error('PNG chunk data is truncated')
    const typeBuffer = buffer.subarray(typeStart, dataStart)
    const type = typeBuffer.toString('ascii')
    const data = buffer.subarray(dataStart, dataEnd)
    const expectedChecksum = buffer.readUInt32BE(dataEnd)
    if (crc32(Buffer.concat([typeBuffer, data])) !== expectedChecksum) throw new Error(`PNG ${type} checksum is invalid`)

    if (header === undefined && type !== 'IHDR') throw new Error('PNG IHDR must be the first chunk')
    if (type === 'IHDR') {
      if (header !== undefined || length !== 13) throw new Error('PNG IHDR is invalid')
      header = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12]
      }
    } else if (type === 'PLTE') {
      if (sawImageData || length === 0 || length % 3 !== 0 || length > 768) throw new Error('PNG palette is invalid')
      sawPalette = true
    } else if (type === 'IDAT') {
      if (sawImageEnd) throw new Error('PNG image data follows IEND')
      sawImageData = true
      imageData.push(data)
    } else if (type === 'IEND') {
      if (length !== 0 || !sawImageData) throw new Error('PNG IEND is invalid')
      sawImageEnd = true
      offset = checksumEnd
      if (offset !== buffer.length) throw new Error('PNG contains data after IEND')
      break
    } else if (type[0] === type[0]?.toUpperCase()) {
      throw new Error(`PNG contains unsupported critical chunk ${type}`)
    }
    offset = checksumEnd
  }

  if (header === undefined || !sawImageEnd) throw new Error('PNG structure is incomplete')
  const { width, height, bitDepth, colorType, compression, filter, interlace } = header
  if (width < minimumCaptureWidth || height < minimumCaptureHeight || width > maximumCaptureDimension || height > maximumCaptureDimension) {
    throw new Error('PNG dimensions are not sensible for a console capture')
  }
  if (compression !== 0 || filter !== 0 || interlace !== 0) throw new Error('PNG encoding is unsupported')

  const channelsByColorType = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]])
  const validDepthsByColorType = new Map([
    [0, new Set([1, 2, 4, 8, 16])],
    [2, new Set([8, 16])],
    [3, new Set([1, 2, 4, 8])],
    [4, new Set([8, 16])],
    [6, new Set([8, 16])]
  ])
  const channels = channelsByColorType.get(colorType)
  if (channels === undefined || !validDepthsByColorType.get(colorType)?.has(bitDepth)) throw new Error('PNG color format is invalid')
  if (colorType === 3 && !sawPalette) throw new Error('PNG indexed color image has no palette')

  const bitsPerPixel = channels * bitDepth
  const rowLength = Math.ceil((width * bitsPerPixel) / 8)
  const expectedDecodedLength = height * (rowLength + 1)
  if (!Number.isSafeInteger(expectedDecodedLength) || expectedDecodedLength > maximumDecodedBytes) {
    throw new Error('PNG decoded image is too large')
  }
  let inflated
  try {
    inflated = inflateSync(Buffer.concat(imageData), { maxOutputLength: expectedDecodedLength + 1 })
  } catch (error) {
    throw new Error(`PNG image data cannot be decoded: ${error instanceof Error ? error.message : String(error)}`)
  }
  decodeScanlines(inflated, width, height, bitsPerPixel)
  return { width, height }
}

async function readRegularFileNoFollow(filePath, label = 'Console capture') {
  const pathInfo = await lstat(filePath)
  if (pathInfo.isSymbolicLink()) throw new Error(`${label} must not be a symlink`)
  if (!pathInfo.isFile()) throw new Error(`${label} must be a regular file`)
  if (typeof constants.O_NOFOLLOW !== 'number') throw new Error('No-follow file opening is unavailable')

  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const handleInfo = await handle.stat()
    if (!handleInfo.isFile() || handleInfo.dev !== pathInfo.dev || handleInfo.ino !== pathInfo.ino) {
      throw new Error(`${label} file identity changed during verification`)
    }
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

function sameDigest(left, right) {
  const leftBuffer = Buffer.from(left, 'hex')
  const rightBuffer = Buffer.from(right, 'hex')
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer)
}

function isPinnedNonProductDigest(digest) {
  return knownNonProductSiteImages.some((asset) => sameDigest(digest, asset.sha256))
}

async function validatePinnedNonProductAssets(assetDirectory) {
  for (const asset of knownNonProductSiteImages) {
    const assetPath = path.join(assetDirectory, asset.fileName)
    let buffer
    try {
      buffer = await readRegularFileNoFollow(assetPath, `Pinned non-product asset ${asset.fileName}`)
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        throw new Error(`Pinned non-product asset ${asset.fileName} is missing`)
      }
      throw error
    }
    const digest = createHash('sha256').update(buffer).digest('hex')
    if (!sameDigest(digest, asset.sha256)) {
      throw new Error(`Pinned non-product asset ${asset.fileName} digest does not match its immutable SHA-256`)
    }
  }
}

export async function verifyConsoleCapture({
  capturePath,
  evidenceRecord,
  nonProductAssetDirectory = path.dirname(capturePath)
}) {
  await validatePinnedNonProductAssets(nonProductAssetDirectory)
  const capture = validateCaptureEvidenceRecord(evidenceRecord)
  if (capture.status === 'pending') return { status: 'pending' }

  if (path.basename(capturePath) !== verifiedCaptureBasename) throw new Error('Console capture path must use the fixed filename')
  const buffer = await readRegularFileNoFollow(capturePath)
  const digest = createHash('sha256').update(buffer).digest('hex')
  if (isPinnedNonProductDigest(digest)) throw new Error('Console capture matches a pinned non-product image digest')
  const dimensions = decodePng(buffer)
  if (!sameDigest(digest, capture.reviewedSha256)) throw new Error('Console capture digest does not match the reviewed SHA-256')

  return {
    status: 'verified',
    fileName: verifiedCaptureBasename,
    sha256: digest,
    width: dimensions.width,
    height: dimensions.height,
    reviewedAt: capture.review.reviewedAt
  }
}

function tempPathFor(destination) {
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(8).toString('hex')}`
  return path.join(path.dirname(destination), `.${path.basename(destination)}.${suffix}.tmp`)
}

async function writeAtomic(destination, content, tempPaths) {
  const tempPath = tempPathFor(destination)
  tempPaths.add(tempPath)
  const handle = await open(tempPath, 'wx')
  try {
    await handle.writeFile(content, 'utf8')
  } finally {
    await handle.close()
  }
  await rename(tempPath, destination)
  tempPaths.delete(tempPath)
}

function generatedModuleText(media) {
  return `import proofManifestJson from '../public/proof.json'
import type { EvidenceMediaConfig, SiteProofManifest } from './proof.js'

export const generatedProofManifest = proofManifestJson as SiteProofManifest

export const generatedEvidenceMedia = ${JSON.stringify(media, null, 2)} as const satisfies EvidenceMediaConfig
`
}

async function loadDefaultGeneration(rootDir) {
  const paths = generationPaths(rootDir)
  const [sourceText, evidenceText, sources, workspaceFingerprint, lockedDependencies] = await Promise.all([
    readFile(paths.sourceManifestPath, 'utf8'),
    readFile(paths.captureEvidencePath, 'utf8'),
    readEvidenceSources(rootDir),
    computeWorkspaceFingerprint(rootDir),
    readLockedDependencyVersions(rootDir)
  ])
  const template = JSON.parse(sourceText)
  const evidenceRecord = JSON.parse(evidenceText)
  const evidenceClaims = deriveEvidenceClaims(sources, workspaceFingerprint, lockedDependencies)
  const generatedAt = new Date().toISOString()
  const generatedAtMs = new Date(generatedAt).getTime()
  if (evidenceClaims.verifiedAt.some((timestamp) => new Date(timestamp).getTime() > generatedAtMs)) {
    throw new Error('Backing evidence cannot be newer than the generated proof')
  }
  const { exportPublicProof, summarizeProof } = await tsImport('@matchseal/proof', import.meta.url)
  const claims = {
    qvac: evidenceClaims.qvac,
    pears: evidenceClaims.pears,
    matchVault: evidenceClaims.matchVault,
    receipts: evidenceClaims.receipts
  }
  const sourceJson = {
    ...template,
    schemaVersion: 1,
    generatedAt,
    sourceEvidence: evidenceClaims.sourceEvidence,
    dependencies: evidenceClaims.dependencies,
    tests: evidenceClaims.tests,
    qvac: evidenceClaims.qvac,
    pears: evidenceClaims.pears,
    matchVault: evidenceClaims.matchVault,
    receipts: evidenceClaims.receipts,
    liveFixture: evidenceClaims.liveFixture,
    summary: summarizeProof(claims)
  }
  return {
    projected: exportPublicProof(sourceJson),
    persistSourceManifest: true,
    media: {
      consoleCapture: await verifyConsoleCapture({
        capturePath: paths.consoleCapturePath,
        evidenceRecord
      })
    }
  }
}

async function acquireGenerationLock(lockTarget) {
  return lockfile.lock(lockTarget, {
    realpath: false,
    stale: 30_000,
    update: 10_000,
    retries: {
      retries: 120,
      factor: 1.15,
      minTimeout: 10,
      maxTimeout: 100,
      randomize: true
    }
  })
}

export async function generateProofArtifacts({ rootDir = defaultRootDir, loadGeneration } = {}) {
  const paths = generationPaths(rootDir)
  const tempPaths = new Set()
  await mkdir(paths.outputDir, { recursive: true })
  await mkdir(paths.generatedDir, { recursive: true })
  const release = await acquireGenerationLock(paths.lockTarget)
  try {
    const { projected, media, persistSourceManifest = false } = loadGeneration === undefined
      ? await loadDefaultGeneration(rootDir)
      : await loadGeneration()
    const proofText = `${JSON.stringify(projected, null, 2)}\n`
    const proofDigest = createHash('sha256').update(proofText).digest('hex')
    const moduleText = generatedModuleText(media)

    await writeAtomic(paths.generatedPath, moduleText, tempPaths)
    if (persistSourceManifest) await writeAtomic(paths.sourceManifestPath, proofText, tempPaths)
    await writeAtomic(paths.outputPath, proofText, tempPaths)

    const [visibleProofText, visibleModuleText, visibleSourceText] = await Promise.all([
      readFile(paths.outputPath, 'utf8'),
      readFile(paths.generatedPath, 'utf8'),
      persistSourceManifest ? readFile(paths.sourceManifestPath, 'utf8') : Promise.resolve(proofText)
    ])
    const visibleDigest = createHash('sha256').update(visibleProofText).digest('hex')
    if (visibleProofText !== proofText || visibleSourceText !== proofText || visibleModuleText !== moduleText || visibleDigest !== proofDigest) {
      throw new Error('Generated source, public proof JSON, and TypeScript adapter failed the final consistency check')
    }

    return {
      source: path.relative(rootDir, paths.sourceManifestPath),
      output: path.relative(rootDir, paths.outputPath),
      generatedModule: path.relative(rootDir, paths.generatedPath),
      schemaVersion: projected.schemaVersion,
      digest: proofDigest,
      generatedAt: projected.generatedAt,
      verifiedReceipts: projected.summary?.verifiedReceipts,
      proofStatus: projected.summary?.status,
      consoleCapture: media.consoleCapture.status
    }
  } finally {
    await Promise.all([...tempPaths].map((tempPath) => rm(tempPath, { force: true })))
    await release()
  }
}

async function main() {
  const summary = await generateProofArtifacts()
  process.stdout.write(`${JSON.stringify(summary)}\n`)
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === scriptPath) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`build-proof failed: ${message}\n`)
    process.exitCode = 1
  })
}

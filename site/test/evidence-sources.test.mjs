// @vitest-environment node

import { createHash } from 'node:crypto'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  computeWorkspaceFingerprint,
  deriveEvidenceClaims,
  readEvidenceSources,
  readLockedDependencyVersions
} from '../../scripts/evidence-sources.mjs'

const rootDir = path.resolve(import.meta.dirname, '../..')

function testEvidenceSource(sourceFingerprint) {
  const json = {
    schemaVersion: 1,
    completedAt: '2026-07-13T20:00:00.000Z',
    command: 'npm run test',
    sourceFingerprint,
    success: true,
    passed: 6,
    failed: 0,
    skipped: 0,
    suites: [
      { name: 'core', testFiles: 1, passed: 2, failed: 0, skipped: 0 },
      { name: 'desktop', testFiles: 1, passed: 2, failed: 0, skipped: 0 },
      { name: 'evidence-site', testFiles: 1, passed: 2, failed: 0, skipped: 0 }
    ]
  }
  return {
    path: 'proof/test-run.json',
    bytes: Buffer.from(`${JSON.stringify(json)}\n`),
    json
  }
}

async function currentSources() {
  const sourceFingerprint = await computeWorkspaceFingerprint(rootDir)
  const [sources, dependencyVersions] = await Promise.all([
    readEvidenceSources(rootDir, { tests: testEvidenceSource(sourceFingerprint) }),
    readLockedDependencyVersions(rootDir)
  ])
  return { sourceFingerprint, sources, dependencyVersions }
}

function replaceSource(sources, name, mutate) {
  const json = structuredClone(sources[name].json)
  mutate(json)
  sources[name] = { ...sources[name], json, bytes: Buffer.from(`${JSON.stringify(json)}\n`) }
}

describe('evidence-backed proof claims', () => {
  it('derives public claims and immutable digests from the five backing artifacts', async () => {
    const { sourceFingerprint, sources, dependencyVersions } = await currentSources()

    const claims = deriveEvidenceClaims(sources, sourceFingerprint, dependencyVersions)

    expect(claims.qvac).toMatchObject({ status: 'verified', sdkVersion: '0.14.1' })
    expect(claims.pears).toMatchObject({ status: 'verified', hyperswarmVersion: '4.17.0', converged: true })
    expect(claims.matchVault).toMatchObject({ status: 'verified', chainId: 11155111 })
    expect(claims.receipts).toHaveLength(1)
    expect(claims.receipts[0]).toMatchObject({ purpose: 'deployment', verificationStatus: 'verified' })
    expect(claims.tests).toMatchObject({ status: 'verified', passed: 6, failed: 0 })
    expect(claims.dependencies).toEqual([
      { status: 'verified', name: '@qvac/sdk', version: '0.14.1', source: 'package-lock.json' },
      { status: 'verified', name: '@tetherto/wdk', version: '1.0.0-beta.14', source: 'package-lock.json' },
      { status: 'verified', name: '@tetherto/wdk-wallet-evm', version: '1.0.0-beta.15', source: 'package-lock.json' },
      { status: 'verified', name: 'hyperswarm', version: '4.17.0', source: 'package-lock.json' },
      { status: 'verified', name: 'viem', version: '2.55.0', source: 'package-lock.json' },
      { status: 'verified', name: 'zod', version: '4.4.3', source: 'package-lock.json' }
    ])
    expect(claims.sourceEvidence.tests.sha256).toBe(
      `0x${createHash('sha256').update(sources.tests.bytes).digest('hex')}`
    )
  })

  it('rejects stale test evidence whose source fingerprint no longer matches', async () => {
    const { sources, dependencyVersions } = await currentSources()

    expect(() => deriveEvidenceClaims(sources, `0x${'f'.repeat(64)}`, dependencyVersions)).toThrow(/source fingerprint/i)
  })

  it('rejects QVAC evidence that claims raw private content was retained', async () => {
    const { sourceFingerprint, sources, dependencyVersions } = await currentSources()
    const json = { ...sources.qvac.json, containsRawInputOutputOrPrompt: true }
    sources.qvac = {
      ...sources.qvac,
      json,
      bytes: Buffer.from(`${JSON.stringify(json)}\n`)
    }

    expect(() => deriveEvidenceClaims(sources, sourceFingerprint, dependencyVersions)).toThrow(/private-content boundary/i)
  })

  it.each([
    ['QVAC', 'qvac', (json) => { json.sdkVersion = '9.9.9' }],
    ['Hyperswarm', 'pears', (json) => { json.hyperswarmVersion = '9.9.9' }],
    ['WDK', 'wdk', (json) => { json.packages.wdk = '9.9.9' }],
    ['WDK EVM', 'wdk', (json) => { json.packages.evm = '9.9.9' }],
    ['Viem', 'wdk', (json) => { json.packages.viem = '9.9.9' }]
  ])('rejects %s evidence whose version differs from package-lock.json', async (_label, sourceName, mutate) => {
    const { sourceFingerprint, sources, dependencyVersions } = await currentSources()
    replaceSource(sources, sourceName, mutate)

    expect(() => deriveEvidenceClaims(sources, sourceFingerprint, dependencyVersions)).toThrow(/package-lock/i)
  })

  it.each([
    ['duplicate names', (suites) => { suites[2].name = 'core' }],
    ['missing name', (suites) => { delete suites[1].name }],
    ['missing testFiles', (suites) => { delete suites[0].testFiles }],
    ['zero testFiles', (suites) => { suites[0].testFiles = 0 }]
  ])('rejects malformed test suite evidence with %s', async (_label, mutate) => {
    const { sourceFingerprint, sources, dependencyVersions } = await currentSources()
    replaceSource(sources, 'tests', (json) => mutate(json.suites))

    expect(() => deriveEvidenceClaims(sources, sourceFingerprint, dependencyVersions)).toThrow(/test suite/i)
  })
})

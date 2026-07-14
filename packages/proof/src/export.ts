import { PROOF_COLLECTION_LIMITS, ProofManifestSchema, type ProofManifest } from './schema.js'
import { mapOwnDataArray, ownDataEnvelope, type OwnDataEnvelope } from './safe-envelope.js'

type UnknownRecord = Record<string, unknown>

function pick(input: OwnDataEnvelope, keys: readonly string[]): UnknownRecord {
  return input.pick(keys)
}

function projectStatusEvidence(
  value: unknown,
  verifiedKeys: readonly string[],
  path: string
): UnknownRecord {
  const input = ownDataEnvelope(value, path)
  const status = input.read('status')
  if (status === 'verified') return pick(input, ['status', ...verifiedKeys])
  if (status === 'failed' || status === 'unavailable') return pick(input, ['status', 'reason'])
  return pick(input, ['status'])
}

function projectDeployment(value: unknown, path: string): UnknownRecord {
  const input = ownDataEnvelope(value, path)
  const status = input.read('status')
  if (status === 'verified') {
    return pick(input, [
      'status', 'chainId', 'contractAddress', 'runtimeCodeHash', 'deploymentTxHash', 'tokenAddress',
      'verifiedAt', 'verificationEvidence'
    ])
  }
  if (status === 'failed' || status === 'unavailable') {
    return pick(input, ['status', 'chainId', 'reason'])
  }
  return pick(input, ['status', 'chainId'])
}

function projectDependency(value: unknown, path: string): UnknownRecord {
  const input = ownDataEnvelope(value, path)
  const status = input.read('status')
  if (status === 'verified') return pick(input, ['status', 'name', 'version', 'source'])
  if (status === 'failed' || status === 'unavailable') {
    return pick(input, ['status', 'name', 'reason'])
  }
  return pick(input, ['status', 'name'])
}

function projectTests(value: unknown, path: string): UnknownRecord {
  const input = ownDataEnvelope(value, path)
  const status = input.read('status')
  if (status === 'verified') {
    return pick(input, ['status', 'command', 'completedAt', 'passed', 'failed', 'skipped'])
  }
  if (status === 'failed') {
    return pick(input, ['status', 'reason', 'command', 'completedAt', 'passed', 'failed', 'skipped'])
  }
  if (status === 'unavailable') return pick(input, ['status', 'reason'])
  return pick(input, ['status'])
}

function projectSourceEvidence(value: unknown, path: string): UnknownRecord {
  const input = ownDataEnvelope(value, path)
  return Object.fromEntries(
    ['qvac', 'pears', 'wdk', 'sepolia', 'tests'].map((key) => [
      key,
      pick(ownDataEnvelope(input.read(key), `${path}.${key}`), ['path', 'sha256', 'verifiedAt'])
    ])
  )
}

function projectReceipt(value: unknown, path: string): UnknownRecord {
  return pick(ownDataEnvelope(value, path), [
    'kind', 'purpose', 'verificationStatus', 'transactionStatus', 'chainId', 'txHash',
    'expectedContractAddress', 'expectedTokenAddress', 'runtimeCodeHash',
    'fixtureId', 'contractFixtureId', 'fixtureConfigHash', 'reportHash', 'blockHash', 'blockNumber',
    'actionId', 'expectedSender', 'expectedCalldataHash',
    'primaryRpcHost', 'verificationRpcHost'
  ])
}

function projectLink(value: unknown, path: string): UnknownRecord {
  return projectStatusEvidence(value, ['url', 'checkedAt'], path)
}

function projectLiveFixture(value: unknown, path: string): UnknownRecord {
  const input = ownDataEnvelope(value, path)
  const acknowledgments = input.read('peerAcknowledgments')
  const acceptedEventEvidence = input.has('acceptedEventEvidence')
    ? mapOwnDataArray(
      input.read('acceptedEventEvidence'),
      `${path}.acceptedEventEvidence`,
      PROOF_COLLECTION_LIMITS.acceptedEventEvidence,
      'accepted event evidence',
      (event, eventPath) => ownDataEnvelope(event, eventPath).pick([
        'eventId', 'fixtureId', 'writerPublicKey', 'writerRole', 'lamportTime', 'previousEventHash',
        'createdAt', 'signature', 'eventType', 'payload'
      ])
    )
    : undefined
  return {
    ...pick(input, ['fixtureId', 'report', 'reportHash', 'convergenceHash']),
    ...(acceptedEventEvidence === undefined ? {} : { acceptedEventEvidence }),
    ...(input.has('peerAcknowledgments')
      ? {
          peerAcknowledgments: mapOwnDataArray(
            acknowledgments,
            `${path}.peerAcknowledgments`,
            PROOF_COLLECTION_LIMITS.peerAcknowledgments,
            'peer acknowledgments',
            (ack, ackPath) => pick(ownDataEnvelope(ack, ackPath), ['writerKey', 'convergenceHash'])
          )
        }
      : {})
  }
}

function projectSummary(value: unknown, path: string): UnknownRecord {
  const input = ownDataEnvelope(value, path)
  const liveProof = ownDataEnvelope(input.read('liveProof'), `${path}.liveProof`)
  return {
    ...pick(input, [
      'status', 'totalReceipts', 'verifiedReceipts', 'failedReceipts', 'pendingReceipts',
      'unavailableReceipts'
    ]),
    liveProof: pick(liveProof, ['qvac', 'pears', 'sepoliaDeployment'])
  }
}

export function exportPublicProof(input: unknown): ProofManifest {
  const source = ownDataEnvelope(input, 'proof')
  const dependencies = mapOwnDataArray(
    source.read('dependencies'),
    'proof.dependencies',
    PROOF_COLLECTION_LIMITS.dependencies,
    'dependencies',
    projectDependency
  )
  const receipts = mapOwnDataArray(
    source.read('receipts'),
    'proof.receipts',
    PROOF_COLLECTION_LIMITS.receipts,
    'receipts',
    projectReceipt
  )
  const publicLinks = ownDataEnvelope(source.read('publicLinks'), 'proof.publicLinks')
  const projected = {
    ...pick(source, ['schemaVersion', 'generatedAt']),
    sourceEvidence: projectSourceEvidence(source.read('sourceEvidence'), 'proof.sourceEvidence'),
    publicCommit: projectStatusEvidence(source.read('publicCommit'), ['sha'], 'proof.publicCommit'),
    dependencies,
    tests: projectTests(source.read('tests'), 'proof.tests'),
    qvac: projectStatusEvidence(
      source.read('qvac'),
      ['sdkVersion', 'modelId', 'evidenceHash'],
      'proof.qvac'
    ),
    pears: projectStatusEvidence(source.read('pears'), [
      'hyperswarmVersion', 'peerCount', 'converged', 'reportHash'
    ], 'proof.pears'),
    matchVault: projectDeployment(source.read('matchVault'), 'proof.matchVault'),
    receipts,
    publicLinks: Object.fromEntries(
      ['repository', 'demoVideo', 'evidenceSite']
        .filter((key) => publicLinks.has(key))
        .map((key) => [
          key,
          projectLink(publicLinks.read(key), `proof.publicLinks.${key}`)
        ])
    ),
    ...(source.has('liveFixture')
      ? { liveFixture: projectLiveFixture(source.read('liveFixture'), 'proof.liveFixture') }
      : {}),
    summary: projectSummary(source.read('summary'), 'proof.summary')
  }

  return ProofManifestSchema.parse(projected)
}

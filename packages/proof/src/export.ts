import { ProofManifestSchema, type ProofManifest } from './schema.js'

type UnknownRecord = Record<string, unknown>

function record(value: unknown): UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as UnknownRecord
    : {}
}

function pick(value: unknown, keys: readonly string[]): UnknownRecord {
  const input = record(value)
  return Object.fromEntries(keys.filter((key) => key in input).map((key) => [key, input[key]]))
}

function projectStatusEvidence(value: unknown, verifiedKeys: readonly string[]): UnknownRecord {
  const input = record(value)
  const status = input['status']
  if (status === 'verified') return pick(input, ['status', ...verifiedKeys])
  if (status === 'failed' || status === 'unavailable') return pick(input, ['status', 'reason'])
  return pick(input, ['status'])
}

function projectDeployment(value: unknown): UnknownRecord {
  const input = record(value)
  if (input['status'] === 'verified') {
    return pick(input, [
      'status', 'chainId', 'contractAddress', 'runtimeCodeHash', 'deploymentTxHash', 'tokenAddress',
      'verifiedAt', 'verificationEvidence'
    ])
  }
  if (input['status'] === 'failed' || input['status'] === 'unavailable') {
    return pick(input, ['status', 'chainId', 'reason'])
  }
  return pick(input, ['status', 'chainId'])
}

function projectDependency(value: unknown): UnknownRecord {
  const input = record(value)
  if (input['status'] === 'verified') return pick(input, ['status', 'name', 'version', 'source'])
  if (input['status'] === 'failed' || input['status'] === 'unavailable') {
    return pick(input, ['status', 'name', 'reason'])
  }
  return pick(input, ['status', 'name'])
}

function projectTests(value: unknown): UnknownRecord {
  const input = record(value)
  if (input['status'] === 'verified') {
    return pick(input, ['status', 'command', 'completedAt', 'passed', 'failed', 'skipped'])
  }
  if (input['status'] === 'failed') {
    return pick(input, ['status', 'reason', 'command', 'completedAt', 'passed', 'failed', 'skipped'])
  }
  if (input['status'] === 'unavailable') return pick(input, ['status', 'reason'])
  return pick(input, ['status'])
}

function projectReceipt(value: unknown): UnknownRecord {
  return pick(value, [
    'kind', 'purpose', 'verificationStatus', 'transactionStatus', 'chainId', 'txHash',
    'expectedContractAddress', 'expectedTokenAddress', 'runtimeCodeHash'
  ])
}

function projectLink(value: unknown): UnknownRecord {
  return projectStatusEvidence(value, ['url', 'checkedAt'])
}

function projectSummary(value: unknown): UnknownRecord {
  const input = record(value)
  return {
    ...pick(input, [
      'status', 'totalReceipts', 'verifiedReceipts', 'failedReceipts', 'pendingReceipts',
      'unavailableReceipts'
    ]),
    liveProof: pick(input['liveProof'], ['qvac', 'pears', 'sepoliaDeployment'])
  }
}

function assertNoUnsafePublicContent(value: unknown): void {
  const serialized = JSON.stringify(value)
  const unsafePatterns = [
    /https?:\/\/[^\s/@:]+:[^\s/@]+@/i,
    /(?:^|[^A-Za-z0-9])(?:\/Users\/|\/home\/|[A-Za-z]:\\)/,
    /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/i,
    /\b(?:seed[_ -]?phrase|mnemonic|private[_ -]?key|secret[_ -]?key|invite[_ -]?secret|api[_ -]?key|rpc[_ -]?credentials?|raw[_ -]?model[_ -]?prompt)\b/i,
    /\b(?:[a-z]+\s+){11,23}[a-z]+\b/i
  ]
  if (unsafePatterns.some((pattern) => pattern.test(serialized))) {
    throw new TypeError('Unsafe public proof content')
  }
}

export function exportPublicProof(input: unknown): ProofManifest {
  const source = record(input)
  const dependencies = Array.isArray(source['dependencies'])
    ? source['dependencies'].map(projectDependency)
    : source['dependencies']
  const receipts = Array.isArray(source['receipts'])
    ? source['receipts'].map(projectReceipt)
    : source['receipts']
  const projected = {
    ...pick(source, ['schemaVersion', 'generatedAt']),
    publicCommit: projectStatusEvidence(source['publicCommit'], ['sha']),
    dependencies,
    tests: projectTests(source['tests']),
    qvac: projectStatusEvidence(source['qvac'], ['sdkVersion', 'modelId', 'evidenceHash']),
    pears: projectStatusEvidence(source['pears'], [
      'sdkVersion', 'peerCount', 'converged', 'reportHash'
    ]),
    matchVault: projectDeployment(source['matchVault']),
    receipts,
    publicLinks: Object.fromEntries(
      ['repository', 'demoVideo', 'evidenceSite']
        .filter((key) => key in record(source['publicLinks']))
        .map((key) => [key, projectLink(record(source['publicLinks'])[key])])
    ),
    summary: projectSummary(source['summary'])
  }

  const exported = ProofManifestSchema.parse(projected)
  assertNoUnsafePublicContent(exported)
  return exported
}

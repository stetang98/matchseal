import { isIP } from 'node:net'
import { parse as parseDomain } from 'tldts'
import { z } from 'zod'
import { MatchEventSchema, MatchReportSchema, computeReportHash, type MatchReport } from '@matchseal/domain'
import { computeSerializedFixtureConfigurationHash } from './fixture-configuration.js'
import { buildBoundedLiveReportSnapshot } from './safe-snapshot.js'

export const SEPOLIA_CHAIN_ID = 11155111 as const

const DateTimeSchema = z.iso.datetime({ offset: true })
const ExactVersionSchema = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
export const HexHashSchema = z.string().regex(/^0x[a-fA-F0-9]{64}$/)
export const AddressSchema = z.string().regex(/^0x[a-fA-F0-9]{40}$/)
  .refine((address) => !/^0x0{40}$/i.test(address), 'Expected a nonzero address')
const SafeIdentifierSchema = z.string().min(1).max(200).regex(/^[\x20-\x7E]+$/)
const SafeReasonSchema = z.string().min(1).max(500).regex(/^[\x20-\x7E]+$/)
const HostnameSchema = z.string().min(1).max(253)
const WriterKeySchema = z.string().regex(/^[0-9a-f]{64}$/)
const ConvergenceHashSchema = z.string().regex(/^[0-9a-f]{64}$/)
export const PROOF_COLLECTION_LIMITS = Object.freeze({
  dependencies: 32,
  receipts: 64,
  acceptedEventEvidence: 256,
  peerAcknowledgments: 4
})
const CanonicalBlockNumberSchema = z.string()
  .regex(/^(?:0|[1-9][0-9]{0,77})$/)
  .refine((value) => BigInt(value) <= (1n << 256n) - 1n, 'Expected uint256 range')

const UnsafeUrlCharacterPattern = /[\u0000-\u001F\u007F%\\?#]/
const SensitivePathSegmentPattern = /^(?:api[_ .-]?key|token|access[_ .-]?token|auth|credential|password|passwd|private[_ .-]?key|secret|seed|mnemonic)$/i
const UnsafePublicContentPatterns = [
  /https?:\/\/[^\s/@:]+:[^\s/@]+@/i,
  /(?:^|[^A-Za-z0-9])(?:\/Users\/|\/home\/|[A-Za-z]:\\)/,
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/i,
  /\b(?:seed[_ -]?phrase|mnemonic|private[_ -]?key|secret[_ -]?key|invite[_ -]?secret|api[_ -]?key|rpc[_ -]?credentials?|raw[_ -]?model[_ -]?prompt)\b/i,
  /\b(?:[a-z]+\s+){11,23}[a-z]+\b/i
] as const

function structurallySafeUrl(value: string): URL | undefined {
  if (UnsafeUrlCharacterPattern.test(value)) return undefined
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return undefined
    if (parsed.search !== '' || parsed.hash !== '' || parsed.port !== '') return undefined
    if (parsed.href !== value) return undefined
    if (parsed.pathname.split('/').some((segment) => SensitivePathSegmentPattern.test(segment))) return undefined
    return parsed
  } catch {
    return undefined
  }
}

const RepositoryUrlSchema = z.string().refine((value) => {
  const parsed = structurallySafeUrl(value)
  if (parsed === undefined || parsed.hostname !== 'github.com') return false
  const path = /^\/([^/]+)\/([^/]+)$/.exec(parsed.pathname)
  return path !== null &&
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(path[1] ?? '') &&
    /^(?!\.)(?!.*\.git$)[A-Za-z0-9._-]{1,100}$/i.test(path[2] ?? '')
}, 'Expected a canonical GitHub repository URL')

const DemoVideoUrlSchema = z.string().refine((value) => {
  const parsed = structurallySafeUrl(value)
  if (parsed === undefined || parsed.hostname !== 'youtu.be') return false
  return /^\/[A-Za-z0-9_-]{11}$/.test(parsed.pathname)
}, 'Expected a canonical youtu.be video URL')

function isPublicDnsHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase()
  if (normalized.endsWith('.') || normalized.includes('xn--')) return false

  const unbracketed = normalized.startsWith('[') && normalized.endsWith(']')
    ? normalized.slice(1, -1)
    : normalized
  if (isIP(unbracketed) !== 0) return false
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return false

  const labels = normalized.split('.')
  if (normalized.length > 253 || labels.length < 2 || !labels.every((label) =>
    label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  )) return false

  const domain = parseDomain(normalized, {
    allowPrivateDomains: true,
    detectSpecialUse: true,
    extractHostname: false
  })
  return domain.domain !== null &&
    domain.isSpecialUse === false &&
    (domain.isIcann === true || domain.isPrivate === true)
}

const EvidenceSiteUrlSchema = z.string().refine((value) => {
  const parsed = structurallySafeUrl(value)
  return parsed !== undefined && isPublicDnsHostname(parsed.hostname)
}, 'Expected a canonical public HTTPS evidence-site URL')
export const RpcHostSchema = HostnameSchema.refine(isPublicDnsHostname, 'Expected a canonical public RPC host')

const PendingClaimSchema = z.object({ status: z.literal('pending') }).strict()
const UnavailableClaimSchema = z.object({
  status: z.literal('unavailable'),
  reason: SafeReasonSchema
}).strict()
const FailedClaimSchema = z.object({
  status: z.literal('failed'),
  reason: SafeReasonSchema
}).strict()

export const PublicCommitSchema = z.discriminatedUnion('status', [
  PendingClaimSchema,
  UnavailableClaimSchema,
  FailedClaimSchema,
  z.object({ status: z.literal('verified'), sha: z.string().regex(/^[a-fA-F0-9]{40}$/) }).strict()
])

export const DependencyEvidenceSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('verified'),
    name: SafeIdentifierSchema,
    version: ExactVersionSchema,
    source: z.literal('package-lock.json')
  }).strict(),
  z.object({ status: z.literal('pending'), name: SafeIdentifierSchema }).strict(),
  z.object({ status: z.literal('unavailable'), name: SafeIdentifierSchema, reason: SafeReasonSchema }).strict(),
  z.object({ status: z.literal('failed'), name: SafeIdentifierSchema, reason: SafeReasonSchema }).strict()
])

const TestCountsShape = {
  command: SafeIdentifierSchema,
  completedAt: DateTimeSchema,
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative()
}

export const TestEvidenceSchema = z.discriminatedUnion('status', [
  PendingClaimSchema,
  UnavailableClaimSchema,
  z.object({ status: z.literal('failed'), reason: SafeReasonSchema, ...TestCountsShape }).strict(),
  z.object({ status: z.literal('verified'), ...TestCountsShape })
    .strict()
    .refine((value) => value.failed === 0, 'Verified test evidence cannot contain failures')
])

function sourceBindingSchema(path: string) {
  return z.object({
    path: z.literal(path),
    sha256: HexHashSchema,
    verifiedAt: DateTimeSchema
  }).strict()
}

export const SourceEvidenceSchema = z.object({
  qvac: sourceBindingSchema('proof/qvac-smoke.json'),
  pears: sourceBindingSchema('proof/pears-convergence.json'),
  wdk: sourceBindingSchema('proof/wdk-smoke.json'),
  sepolia: sourceBindingSchema('artifacts/sepolia-golden-flow.json'),
  tests: sourceBindingSchema('proof/test-run.json')
}).strict()

export const QvacEvidenceSchema = z.discriminatedUnion('status', [
  PendingClaimSchema,
  UnavailableClaimSchema,
  FailedClaimSchema,
  z.object({
    status: z.literal('verified'),
    sdkVersion: ExactVersionSchema,
    modelId: SafeIdentifierSchema,
    evidenceHash: HexHashSchema
  }).strict()
])

export const PearsEvidenceSchema = z.discriminatedUnion('status', [
  PendingClaimSchema,
  UnavailableClaimSchema,
  FailedClaimSchema,
  z.object({
    status: z.literal('verified'),
    hyperswarmVersion: ExactVersionSchema,
    peerCount: z.number().int().min(2),
    converged: z.literal(true),
    reportHash: HexHashSchema
  }).strict()
])

const PendingDeploymentSchema = z.object({
  status: z.literal('pending'),
  chainId: z.literal(SEPOLIA_CHAIN_ID)
}).strict()
const UnavailableDeploymentSchema = z.object({
  status: z.literal('unavailable'),
  chainId: z.literal(SEPOLIA_CHAIN_ID),
  reason: SafeReasonSchema
}).strict()
const FailedDeploymentSchema = z.object({
  status: z.literal('failed'),
  chainId: z.literal(SEPOLIA_CHAIN_ID),
  reason: SafeReasonSchema
}).strict()

export const MatchVaultDeploymentSchema = z.discriminatedUnion('status', [
  PendingDeploymentSchema,
  UnavailableDeploymentSchema,
  FailedDeploymentSchema,
  z.object({
    status: z.literal('verified'),
    chainId: z.literal(SEPOLIA_CHAIN_ID),
    contractAddress: AddressSchema,
    runtimeCodeHash: HexHashSchema,
    deploymentTxHash: HexHashSchema,
    tokenAddress: AddressSchema,
    verifiedAt: DateTimeSchema,
    verificationEvidence: SafeReasonSchema
  }).strict()
])

function mergeIssues(error: z.ZodError, context: z.RefinementCtx, path: (string | number)[] = []): void {
  error.issues.forEach((issue) => {
    context.addIssue({ ...issue, path: [...path, ...issue.path] })
  })
}

function validateUnsafePublicContent(
  value: unknown,
  context: z.RefinementCtx,
  path: (string | number)[] = [],
  seen: Set<object> = new Set()
): void {
  if (typeof value === 'string') {
    if (UnsafePublicContentPatterns.some((pattern) => pattern.test(value))) {
      context.addIssue({
        code: 'custom',
        path,
        message: 'Unsafe public proof content'
      })
    }
    return
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => validateUnsafePublicContent(entry, context, [...path, index], seen))
    return
  }
  if (typeof value !== 'object' || value === null) return
  if (seen.has(value)) return
  seen.add(value)
  for (const [key, entry] of Object.entries(value)) {
    if (UnsafePublicContentPatterns.some((pattern) => pattern.test(key))) {
      context.addIssue({
        code: 'custom',
        path: [...path, key],
        message: 'Unsafe public proof content'
      })
    }
    validateUnsafePublicContent(entry, context, [...path, key], seen)
  }
  seen.delete(value)
}

const LiveReportSchema = z.unknown().transform((value, context) => {
  const snapshot = buildBoundedLiveReportSnapshot(value, context)
  if (snapshot === undefined) return z.NEVER

  const parsed = MatchReportSchema.safeParse(snapshot)
  if (!parsed.success) {
    mergeIssues(parsed.error, context)
    return z.NEVER
  }

  return parsed.data
})

const PeerAcknowledgmentSchema = z.object({
  writerKey: WriterKeySchema,
  convergenceHash: ConvergenceHashSchema
}).strict()

export const LiveFixtureSchema = z.object({
  fixtureId: SafeIdentifierSchema,
  report: LiveReportSchema,
  reportHash: HexHashSchema,
  convergenceHash: ConvergenceHashSchema,
  acceptedEventEvidence: z.array(MatchEventSchema).max(PROOF_COLLECTION_LIMITS.acceptedEventEvidence).optional(),
  peerAcknowledgments: z.array(PeerAcknowledgmentSchema)
    .max(PROOF_COLLECTION_LIMITS.peerAcknowledgments)
}).strict().superRefine((fixture, context) => {
  validateUnsafePublicContent(fixture, context)
  const report = fixture.report as MatchReport
  const reportFixtureId = report.fixture.fixtureId
  const fixtureIdCheck = SafeIdentifierSchema.safeParse(reportFixtureId)
  if (!fixtureIdCheck.success) {
    mergeIssues(fixtureIdCheck.error, context, ['report', 'fixture', 'fixtureId'])
  }
  if (reportFixtureId !== fixture.fixtureId) {
    context.addIssue({
      code: 'custom',
      path: ['fixtureId'],
      message: 'Live fixture ID must match the canonical report fixture ID'
    })
  }
  if (computeReportHash(report).toLowerCase() !== fixture.reportHash.toLowerCase()) {
    context.addIssue({
      code: 'custom',
      path: ['reportHash'],
      message: 'Live fixture report hash must be recomputed from the canonical report'
    })
  }
  report.events.forEach((event, index) => {
    if (event.fixtureId !== fixture.fixtureId) {
      context.addIssue({
        code: 'custom',
        path: ['report', 'events', index, 'fixtureId'],
        message: 'Live fixture report events must match the canonical fixture ID'
      })
    }
  })
  fixture.acceptedEventEvidence?.forEach((event, index) => {
    if (event.fixtureId !== fixture.fixtureId) {
      context.addIssue({
        code: 'custom',
        path: ['acceptedEventEvidence', index, 'fixtureId'],
        message: 'Accepted workflow evidence events must match the canonical fixture ID'
      })
    }
  })
  const seenWriters = new Set<string>()
  fixture.peerAcknowledgments.forEach((ack, index) => {
    if (ack.convergenceHash !== fixture.convergenceHash) {
      context.addIssue({
        code: 'custom',
        path: ['peerAcknowledgments', index, 'convergenceHash'],
        message: 'Peer acknowledgments must bind to the live fixture convergence hash'
      })
    }
    const normalized = ack.writerKey.toLowerCase()
    if (seenWriters.has(normalized)) {
      context.addIssue({
        code: 'custom',
        path: ['peerAcknowledgments', index, 'writerKey'],
        message: 'Peer acknowledgments must use distinct writer keys'
      })
    }
    seenWriters.add(normalized)
  })
})

export const ReceiptEvidenceSchema = z.object({
  kind: z.enum(['deployment', 'transaction']),
  purpose: z.enum(['deployment', 'settlement', 'refund']),
  verificationStatus: z.enum(['pending', 'verified', 'failed', 'unavailable']),
  transactionStatus: z.enum(['pending', 'success', 'reverted']),
  chainId: z.number().int().positive().safe(),
  txHash: HexHashSchema,
  expectedContractAddress: AddressSchema,
  expectedTokenAddress: AddressSchema.optional(),
  runtimeCodeHash: HexHashSchema,
  fixtureId: SafeIdentifierSchema.optional(),
  contractFixtureId: HexHashSchema.optional(),
  fixtureConfigHash: HexHashSchema.optional(),
  reportHash: HexHashSchema.optional(),
  blockHash: HexHashSchema.optional(),
  blockNumber: CanonicalBlockNumberSchema.optional(),
  actionId: HexHashSchema.optional(),
  expectedSender: AddressSchema.optional(),
  expectedCalldataHash: HexHashSchema.optional(),
  primaryRpcHost: RpcHostSchema.optional(),
  verificationRpcHost: RpcHostSchema.optional()
}).strict().superRefine((receipt, context) => {
  if (receipt.verificationStatus === 'verified' && receipt.transactionStatus !== 'success') {
    context.addIssue({
      code: 'custom',
      path: ['transactionStatus'],
      message: 'Verified receipt requires a successful transaction'
    })
  }
  if (receipt.verificationStatus === 'verified') {
    for (const key of ['blockHash', 'blockNumber'] as const) {
      if (receipt[key] === undefined) {
        context.addIssue({
          code: 'custom',
          path: [key],
          message: 'Verified receipts require complete block anchors'
        })
      }
    }
  }
  const isDeploymentKind = receipt.kind === 'deployment'
  const isDeploymentPurpose = receipt.purpose === 'deployment'
  if (isDeploymentKind !== isDeploymentPurpose || (isDeploymentKind && receipt.expectedTokenAddress === undefined)) {
    context.addIssue({
      code: 'custom',
      path: ['purpose'],
      message: 'Deployment receipt requires deployment kind, purpose, and expected token address'
    })
  }
  const settlementBindingKeys = [
    'fixtureId',
    'contractFixtureId',
    'fixtureConfigHash',
    'reportHash',
    'actionId',
    'expectedSender',
    'expectedCalldataHash',
    'primaryRpcHost',
    'verificationRpcHost'
  ] as const
  const isBoundTransaction = receipt.kind === 'transaction' &&
    (receipt.purpose === 'settlement' || receipt.purpose === 'refund')
  if (!isBoundTransaction) {
    settlementBindingKeys.forEach((key) => {
      if (receipt[key] !== undefined) {
        context.addIssue({
          code: 'custom',
          path: [key],
          message: 'Action binding fields are allowed only on settlement or refund transaction receipts'
        })
      }
    })
    return
  }
  if (receipt.verificationStatus !== 'verified') return
  settlementBindingKeys.forEach((key) => {
    if (receipt[key] === undefined) {
      context.addIssue({
        code: 'custom',
        path: [key],
        message: 'Verified settlement and refund receipts require complete public proof bindings'
      })
    }
  })
  if (
    receipt.primaryRpcHost !== undefined &&
    receipt.verificationRpcHost !== undefined &&
    receipt.primaryRpcHost.toLowerCase() === receipt.verificationRpcHost.toLowerCase()
  ) {
    context.addIssue({
      code: 'custom',
      path: ['verificationRpcHost'],
      message: 'Verified settlement and refund receipts require distinct primary and verification RPC hosts'
    })
  }
})

function linkEvidenceSchema(urlSchema: z.ZodType<string>) {
  return z.discriminatedUnion('status', [
    PendingClaimSchema,
    UnavailableClaimSchema,
    FailedClaimSchema,
    z.object({
      status: z.literal('verified'),
      url: urlSchema,
      checkedAt: DateTimeSchema
    }).strict()
  ])
}

export const PublicLinksSchema = z.object({
  repository: linkEvidenceSchema(RepositoryUrlSchema).optional(),
  demoVideo: linkEvidenceSchema(DemoVideoUrlSchema).optional(),
  evidenceSite: linkEvidenceSchema(EvidenceSiteUrlSchema).optional()
}).strict()

export const ProofSummarySchema = z.object({
  status: z.enum(['pending', 'partial', 'verified', 'failed']),
  totalReceipts: z.number().int().nonnegative(),
  verifiedReceipts: z.number().int().nonnegative(),
  failedReceipts: z.number().int().nonnegative(),
  pendingReceipts: z.number().int().nonnegative(),
  unavailableReceipts: z.number().int().nonnegative(),
  liveProof: z.object({
    qvac: z.boolean(),
    pears: z.boolean(),
    sepoliaDeployment: z.boolean()
  }).strict()
}).strict()

const ProofManifestBaseSchema = z.object({
  schemaVersion: z.literal(1),
  generatedAt: DateTimeSchema,
  sourceEvidence: SourceEvidenceSchema,
  publicCommit: PublicCommitSchema,
  dependencies: z.array(DependencyEvidenceSchema).max(PROOF_COLLECTION_LIMITS.dependencies),
  tests: TestEvidenceSchema,
  qvac: QvacEvidenceSchema,
  pears: PearsEvidenceSchema,
  matchVault: MatchVaultDeploymentSchema,
  receipts: z.array(ReceiptEvidenceSchema).max(PROOF_COLLECTION_LIMITS.receipts),
  liveFixture: LiveFixtureSchema.optional(),
  publicLinks: PublicLinksSchema,
  summary: ProofSummarySchema
}).strict()

type ProofManifestCandidate = z.infer<typeof ProofManifestBaseSchema>

export interface ProofSummary extends z.infer<typeof ProofSummarySchema> {}

type ProofClaims = Pick<ProofManifestCandidate, 'qvac' | 'pears' | 'matchVault' | 'receipts'>

type ProofManifestRelationships = ProofClaims & Pick<ProofManifestCandidate, 'liveFixture'>

function receiptKey(receipt: z.infer<typeof ReceiptEvidenceSchema>): string {
  return `${receipt.chainId}:${receipt.txHash.toLowerCase()}`
}

function addBasicClaimIssues(manifest: ProofClaims, context: z.RefinementCtx): void {
  const seen = new Set<string>()
  manifest.receipts.forEach((receipt, index) => {
    const key = receiptKey(receipt)
    if (seen.has(key)) {
      context.addIssue({
        code: 'custom',
        path: ['receipts', index, 'txHash'],
        message: 'Duplicate receipt identity for chain and transaction hash'
      })
    }
    seen.add(key)
  })

  if (manifest.matchVault.status !== 'verified') return
  const deployment = manifest.matchVault
  const matches = manifest.receipts.filter((receipt) =>
    receipt.chainId === deployment.chainId &&
    receipt.txHash.toLowerCase() === deployment.deploymentTxHash.toLowerCase() &&
    receipt.expectedContractAddress.toLowerCase() === deployment.contractAddress.toLowerCase() &&
    receipt.expectedTokenAddress?.toLowerCase() === deployment.tokenAddress.toLowerCase() &&
    receipt.runtimeCodeHash.toLowerCase() === deployment.runtimeCodeHash.toLowerCase() &&
    receipt.kind === 'deployment' &&
    receipt.purpose === 'deployment' &&
    receipt.verificationStatus === 'verified' &&
    receipt.transactionStatus === 'success'
  )
  if (matches.length !== 1) {
    context.addIssue({
      code: 'custom',
      path: ['matchVault'],
      message: 'Verified MatchVault deployment requires exactly one matching successful verified deployment receipt'
    })
  }
}

function isVerifiedSettlementReceipt(receipt: z.infer<typeof ReceiptEvidenceSchema>): boolean {
  return receipt.kind === 'transaction' &&
    receipt.purpose === 'settlement' &&
    receipt.verificationStatus === 'verified' &&
    receipt.transactionStatus === 'success'
}

function addManifestBindingIssues(manifest: ProofManifestRelationships, context: z.RefinementCtx): void {
  const liveFixture = manifest.liveFixture
  const fixtureConfigHash = liveFixture === undefined
    ? undefined
    : computeSerializedFixtureConfigurationHash(liveFixture.report.fixture)

  if (manifest.pears.status === 'verified') {
    if (liveFixture === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['pears'],
        message: 'Verified pears evidence requires a bound live fixture section'
      })
    } else {
      if (manifest.pears.reportHash.toLowerCase() !== liveFixture.reportHash.toLowerCase()) {
        context.addIssue({
          code: 'custom',
          path: ['pears', 'reportHash'],
          message: 'Verified pears report hash must match the live fixture report hash'
        })
      }
      if (manifest.pears.peerCount !== liveFixture.peerAcknowledgments.length) {
        context.addIssue({
          code: 'custom',
          path: ['pears', 'peerCount'],
          message: 'Verified pears peer count must match the live fixture peer acknowledgments'
        })
      }
    }
  }

  manifest.receipts.forEach((receipt, index) => {
    if (!isVerifiedSettlementReceipt(receipt)) return
    if (liveFixture === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['receipts', index],
        message: 'Verified settlement receipts require a bound liveFixture section'
      })
      return
    }
    if (receipt.fixtureId !== liveFixture.fixtureId) {
      context.addIssue({
        code: 'custom',
        path: ['receipts', index, 'fixtureId'],
        message: 'Verified settlement receipt fixtureId must match liveFixture.fixtureId'
      })
    }
    if (receipt.reportHash?.toLowerCase() !== liveFixture.reportHash.toLowerCase()) {
      context.addIssue({
        code: 'custom',
        path: ['receipts', index, 'reportHash'],
        message: 'Verified settlement receipt report hash must match liveFixture.reportHash'
      })
    }
    if (receipt.fixtureConfigHash?.toLowerCase() !== fixtureConfigHash?.toLowerCase()) {
      context.addIssue({
        code: 'custom',
        path: ['receipts', index, 'fixtureConfigHash'],
        message: 'Verified settlement receipt fixture configuration hash must match liveFixture'
      })
    }
  })
}

const ProofClaimsSchema = z.object({
  qvac: QvacEvidenceSchema,
  pears: PearsEvidenceSchema,
  matchVault: MatchVaultDeploymentSchema,
  receipts: z.array(ReceiptEvidenceSchema).max(PROOF_COLLECTION_LIMITS.receipts)
}).superRefine(addBasicClaimIssues)

function hasVerifiedDeploymentReceipt(manifest: ProofClaims): boolean {
  if (manifest.matchVault.status !== 'verified') return false
  const deployment = manifest.matchVault
  return manifest.receipts.filter((receipt) =>
    receipt.chainId === deployment.chainId &&
    receipt.txHash.toLowerCase() === deployment.deploymentTxHash.toLowerCase() &&
    receipt.expectedContractAddress.toLowerCase() === deployment.contractAddress.toLowerCase() &&
    receipt.expectedTokenAddress?.toLowerCase() === deployment.tokenAddress.toLowerCase() &&
    receipt.runtimeCodeHash.toLowerCase() === deployment.runtimeCodeHash.toLowerCase() &&
    receipt.kind === 'deployment' && receipt.purpose === 'deployment' &&
    receipt.verificationStatus === 'verified' && receipt.transactionStatus === 'success'
  ).length === 1
}

function deriveProofSummary(manifest: ProofClaims): ProofSummary {
  const counts = { verified: 0, failed: 0, pending: 0, unavailable: 0 }
  for (const receipt of manifest.receipts) counts[receipt.verificationStatus] += 1

  const liveProof = {
    qvac: manifest.qvac.status === 'verified',
    pears: manifest.pears.status === 'verified',
    sepoliaDeployment: hasVerifiedDeploymentReceipt(manifest)
  }
  const liveCount = Object.values(liveProof).filter(Boolean).length
  const allReceiptsVerified = manifest.receipts.length > 0 && counts.verified === manifest.receipts.length
  const hasSettlementReceipt = manifest.receipts.some(isVerifiedSettlementReceipt)
  const hasFailure = counts.failed > 0 || [manifest.qvac, manifest.pears, manifest.matchVault]
    .some((item) => item.status === 'failed')

  let status: ProofSummary['status']
  if (liveCount === 3 && allReceiptsVerified && hasSettlementReceipt) status = 'verified'
  else if (liveCount > 0 || counts.verified > 0) status = 'partial'
  else if (hasFailure) status = 'failed'
  else status = 'pending'

  return {
    status,
    totalReceipts: manifest.receipts.length,
    verifiedReceipts: counts.verified,
    failedReceipts: counts.failed,
    pendingReceipts: counts.pending,
    unavailableReceipts: counts.unavailable,
    liveProof
  }
}

export function summarizeProof(manifest: unknown): ProofSummary {
  return deriveProofSummary(ProofClaimsSchema.parse(manifest))
}

export const ProofManifestSchema = ProofManifestBaseSchema.superRefine((manifest, context) => {
  addBasicClaimIssues(manifest, context)
  addManifestBindingIssues(manifest, context)
  validateUnsafePublicContent(manifest, context)
  const generatedAt = new Date(manifest.generatedAt).getTime()
  Object.entries(manifest.sourceEvidence).forEach(([name, evidence]) => {
    if (new Date(evidence.verifiedAt).getTime() > generatedAt) {
      context.addIssue({
        code: 'custom',
        path: ['sourceEvidence', name, 'verifiedAt'],
        message: 'Source evidence cannot be newer than the generated manifest'
      })
    }
  })
  const expected = deriveProofSummary(manifest)
  if (JSON.stringify(manifest.summary) !== JSON.stringify(expected)) {
    context.addIssue({
      code: 'custom',
      path: ['summary'],
      message: 'Serialized summary does not match derived proof evidence'
    })
  }
})

export type ProofManifest = z.infer<typeof ProofManifestSchema>
export type LiveFixtureEvidence = z.infer<typeof LiveFixtureSchema>
export type ReceiptEvidence = z.infer<typeof ReceiptEvidenceSchema>

import { isIP } from 'node:net'
import { parse as parseDomain } from 'tldts'
import { z } from 'zod'

export const SEPOLIA_CHAIN_ID = 11155111 as const

const DateTimeSchema = z.iso.datetime({ offset: true })
const ExactVersionSchema = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
const HexHashSchema = z.string().regex(/^0x[a-fA-F0-9]{64}$/)
const AddressSchema = z.string().regex(/^0x[a-fA-F0-9]{40}$/)
  .refine((address) => !/^0x0{40}$/i.test(address), 'Expected a nonzero address')
const SafeIdentifierSchema = z.string().min(1).max(200).regex(/^[\x20-\x7E]+$/)
const SafeReasonSchema = z.string().min(1).max(500).regex(/^[\x20-\x7E]+$/)

const UnsafeUrlCharacterPattern = /[\u0000-\u001F\u007F%\\?#]/
const SensitivePathSegmentPattern = /^(?:api[_ .-]?key|token|access[_ .-]?token|auth|credential|password|passwd|private[_ .-]?key|secret|seed|mnemonic)$/i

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
    sdkVersion: ExactVersionSchema,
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

export const ReceiptEvidenceSchema = z.object({
  kind: z.enum(['deployment', 'transaction']),
  purpose: z.enum(['deployment', 'settlement']),
  verificationStatus: z.enum(['pending', 'verified', 'failed', 'unavailable']),
  transactionStatus: z.enum(['pending', 'success', 'reverted']),
  chainId: z.number().int().positive().safe(),
  txHash: HexHashSchema,
  expectedContractAddress: AddressSchema,
  expectedTokenAddress: AddressSchema.optional(),
  runtimeCodeHash: HexHashSchema
}).strict().superRefine((receipt, context) => {
  if (receipt.verificationStatus === 'verified' && receipt.transactionStatus !== 'success') {
    context.addIssue({
      code: 'custom',
      path: ['transactionStatus'],
      message: 'Verified receipt requires a successful transaction'
    })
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
  publicCommit: PublicCommitSchema,
  dependencies: z.array(DependencyEvidenceSchema),
  tests: TestEvidenceSchema,
  qvac: QvacEvidenceSchema,
  pears: PearsEvidenceSchema,
  matchVault: MatchVaultDeploymentSchema,
  receipts: z.array(ReceiptEvidenceSchema),
  publicLinks: PublicLinksSchema,
  summary: ProofSummarySchema
}).strict()

type ProofManifestCandidate = z.infer<typeof ProofManifestBaseSchema>

export interface ProofSummary extends z.infer<typeof ProofSummarySchema> {}

type ProofClaims = Pick<ProofManifestCandidate, 'qvac' | 'pears' | 'matchVault' | 'receipts'>

function receiptKey(receipt: z.infer<typeof ReceiptEvidenceSchema>): string {
  return `${receipt.chainId}:${receipt.txHash.toLowerCase()}`
}

function addClaimIssues(manifest: ProofClaims, context: z.RefinementCtx): void {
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

const ProofClaimsSchema = z.object({
  qvac: QvacEvidenceSchema,
  pears: PearsEvidenceSchema,
  matchVault: MatchVaultDeploymentSchema,
  receipts: z.array(ReceiptEvidenceSchema)
}).superRefine(addClaimIssues)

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
  const hasFailure = counts.failed > 0 || [manifest.qvac, manifest.pears, manifest.matchVault]
    .some((item) => item.status === 'failed')

  let status: ProofSummary['status']
  if (liveCount === 3 && allReceiptsVerified) status = 'verified'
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
  addClaimIssues(manifest, context)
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
export type ReceiptEvidence = z.infer<typeof ReceiptEvidenceSchema>

import { z } from 'zod'

export const SEPOLIA_CHAIN_ID = 11155111 as const

const DateTimeSchema = z.iso.datetime({ offset: true })
const ExactVersionSchema = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
const HexHashSchema = z.string().regex(/^0x[a-fA-F0-9]{64}$/)
const AddressSchema = z.string().regex(/^0x[a-fA-F0-9]{40}$/)
  .refine((address) => !/^0x0{40}$/i.test(address), 'Expected a nonzero address')
const SafeIdentifierSchema = z.string().min(1).max(200).regex(/^[\x20-\x7E]+$/)
const SafeReasonSchema = z.string().min(1).max(500).regex(/^[\x20-\x7E]+$/)
const UrlSchema = z.url().refine((url) => {
  const parsed = new URL(url)
  return (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
    parsed.username === '' && parsed.password === ''
}, 'Expected an HTTP(S) URL without credentials')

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
    tokenAddress: AddressSchema.optional()
  }).strict()
])

export const ReceiptEvidenceSchema = z.object({
  kind: z.enum(['deployment', 'transaction']),
  verificationStatus: z.enum(['pending', 'verified', 'failed', 'unavailable']),
  chainId: z.number().int().refine((chainId) => chainId === SEPOLIA_CHAIN_ID, 'Expected Sepolia chain ID'),
  txHash: HexHashSchema,
  expectedContractAddress: AddressSchema,
  runtimeCodeHash: HexHashSchema
}).strict()

export const PublicLinksSchema = z.object({
  repository: UrlSchema.optional(),
  demoVideo: UrlSchema.optional(),
  proofSite: UrlSchema.optional(),
  explorer: UrlSchema.optional()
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

export function summarizeProof(manifest: Pick<ProofManifestCandidate, 'qvac' | 'pears' | 'matchVault' | 'receipts'>): ProofSummary {
  const counts = { verified: 0, failed: 0, pending: 0, unavailable: 0 }
  for (const receipt of manifest.receipts) counts[receipt.verificationStatus] += 1

  const liveProof = {
    qvac: manifest.qvac.status === 'verified',
    pears: manifest.pears.status === 'verified',
    sepoliaDeployment: manifest.matchVault.status === 'verified'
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

export const ProofManifestSchema = ProofManifestBaseSchema.superRefine((manifest, context) => {
  const expected = summarizeProof(manifest)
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

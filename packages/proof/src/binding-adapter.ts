import { z } from 'zod'
import { computeSerializedFixtureConfigurationHash } from './fixture-configuration.js'
import {
  AddressSchema,
  HexHashSchema,
  LiveFixtureSchema,
  ReceiptEvidenceSchema,
  RpcHostSchema,
  SEPOLIA_CHAIN_ID,
  type LiveFixtureEvidence,
  type ReceiptEvidence
} from './schema.js'

const VerifiedActionEvidenceBaseShape = {
  actionId: HexHashSchema,
  txHash: HexHashSchema,
  sender: AddressSchema,
  destination: AddressSchema,
  calldataHash: HexHashSchema,
  nonce: z.bigint().nonnegative(),
  gasLimit: z.bigint().positive(),
  maxFeePerGas: z.bigint().nonnegative(),
  contractFixtureId: HexHashSchema,
  fixtureConfigHash: HexHashSchema,
  reportHash: HexHashSchema,
  blockHash: HexHashSchema,
  blockNumber: z.bigint().nonnegative(),
  primaryRpcHost: RpcHostSchema,
  verificationRpcHost: RpcHostSchema
} as const

export const VerifiedSettlementActionEvidenceSchema = z.discriminatedUnion('kind', [
  z.object({
    ...VerifiedActionEvidenceBaseShape,
    kind: z.literal('settle')
  }).strict(),
  z.object({
    ...VerifiedActionEvidenceBaseShape,
    kind: z.literal('resolveDispute'),
    outcome: z.enum(['PAY_REFEREE', 'REFUND_ORGANIZER']),
    reasonHash: HexHashSchema
  }).strict()
]).refine(
  (evidence) => evidence.primaryRpcHost.toLowerCase() !== evidence.verificationRpcHost.toLowerCase(),
  {
    path: ['verificationRpcHost'],
    message: 'Settlement action evidence requires distinct RPC host labels'
  }
)

const SettlementActionBindingSchema = z.object({
  chainId: z.literal(SEPOLIA_CHAIN_ID),
  runtimeCodeHash: HexHashSchema,
  expectedTokenAddress: AddressSchema.optional(),
  evidence: VerifiedSettlementActionEvidenceSchema
}).strict()

export const ProofBindingInputSchema = z.object({
  liveFixture: LiveFixtureSchema,
  settlementActions: z.array(SettlementActionBindingSchema)
}).strict()

export type VerifiedSettlementActionEvidenceInput = z.infer<
  typeof VerifiedSettlementActionEvidenceSchema
>
export type ProofBindingInput = z.infer<typeof ProofBindingInputSchema>

export interface AdaptedProofBindings {
  readonly liveFixture: LiveFixtureEvidence
  readonly receipts: ReceiptEvidence[]
}

/**
 * Maps canonical fixture data and wallet-verified settlement evidence into public bindings.
 * RPC hosts remain provenance labels, and actionId remains a durable journal reference.
 */
export function adaptProofBindings(input: ProofBindingInput): AdaptedProofBindings {
  const parsed = ProofBindingInputSchema.parse(input)
  const fixtureConfigHash = computeSerializedFixtureConfigurationHash(parsed.liveFixture.report.fixture)

  parsed.settlementActions.forEach(({ evidence }) => {
    if (evidence.fixtureConfigHash.toLowerCase() !== fixtureConfigHash.toLowerCase()) {
      throw new TypeError('Wallet fixture configuration hash must match live fixture configuration')
    }
    if (evidence.reportHash.toLowerCase() !== parsed.liveFixture.reportHash.toLowerCase()) {
      throw new TypeError('Wallet report hash must match live fixture report hash')
    }
  })

  return {
    liveFixture: parsed.liveFixture,
    receipts: parsed.settlementActions.map(({ chainId, runtimeCodeHash, expectedTokenAddress, evidence }) =>
      ReceiptEvidenceSchema.parse({
        kind: 'transaction',
        purpose: evidence.kind === 'resolveDispute' && evidence.outcome === 'REFUND_ORGANIZER'
          ? 'refund'
          : 'settlement',
        verificationStatus: 'verified',
        transactionStatus: 'success',
        chainId,
        txHash: evidence.txHash,
        expectedContractAddress: evidence.destination,
        ...(expectedTokenAddress === undefined ? {} : { expectedTokenAddress }),
        runtimeCodeHash,
        fixtureId: parsed.liveFixture.fixtureId,
        contractFixtureId: evidence.contractFixtureId,
        fixtureConfigHash: evidence.fixtureConfigHash,
        reportHash: evidence.reportHash,
        blockHash: evidence.blockHash,
        blockNumber: evidence.blockNumber.toString(10),
        actionId: evidence.actionId,
        expectedSender: evidence.sender,
        expectedCalldataHash: evidence.calldataHash,
        primaryRpcHost: evidence.primaryRpcHost,
        verificationRpcHost: evidence.verificationRpcHost
      })
    )
  }
}

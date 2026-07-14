export interface CommandOptions {
  readonly cwd?: string
  readonly timeout?: number
}

export interface Runner {
  run(command: string, args: string[], options?: CommandOptions): Promise<string>
  tryRun?(command: string, args: string[], options?: CommandOptions): Promise<string | null>
}

export interface ReceiptEvidence {
  readonly transactionHash: string
  readonly [key: string]: unknown
}

export interface PreparedStep {
  readonly name: string
  readonly from: string
  readonly to: string | null
  readonly nonce: string
  readonly value: string
  readonly gasLimit: string
  readonly maxFeePerGas: string
  readonly maxPriorityFeePerGas: string
  readonly input: string
  readonly hash: string
  readonly rawTx: string
  readonly expectedContract: string | null
  readonly expectedEvent: { readonly address: string; readonly topics: readonly string[]; readonly data: string } | null
  receipt: ReceiptEvidence | null
}

export interface PreparedJournal {
  status: string
  readonly steps: PreparedStep[]
  readonly [key: string]: unknown
}

export class CommandRunner implements Runner {
  constructor(environment?: NodeJS.ProcessEnv)
  run(command: string, args: string[], options?: CommandOptions): Promise<string>
  tryRun(command: string, args: string[], options?: CommandOptions): Promise<string | null>
}

export function sanitizeCommandEnv(environment: NodeJS.ProcessEnv | Record<string, string | undefined>): Record<string, string | undefined>
export function atomicWriteJson(path: string, value: unknown): Promise<void>
export function decodeSignedTransaction(rawTx: string, label?: string): Promise<Record<string, unknown>>
export function validateSecureLayout(options: {
  readonly rootDir: string
  readonly secureRoot: string
  readonly keystoreDir: string
  readonly passwordFile: string
  readonly statePath: string
  readonly outputPath: string
}): Promise<Record<string, unknown>>
export function buildTypedApproval(options: {
  readonly vaultAddress: string
  readonly fixtureId: string
  readonly reportHash: string
  readonly action: string
  readonly deadline: number
}): {
  readonly domain: { readonly name: string; readonly version: string; readonly chainId: number; readonly verifyingContract: string }
  readonly primaryType: 'MatchApproval'
  readonly message: { readonly fixtureId: string; readonly reportHash: string; readonly action: string; readonly nonce: 0; readonly deadline: number }
  readonly types: Record<string, ReadonlyArray<{ readonly name: string; readonly type: string }>>
}
export function validateTransactionEvidence(step: PreparedStep | Record<string, unknown>, transaction: Record<string, unknown>): void
export function validateReceiptEvidence(step: PreparedStep | Record<string, unknown>, receipt: Record<string, unknown>): void
export function receiptsAgree(left: Record<string, unknown>, right: Record<string, unknown>): boolean
export function assertFinalizedBlockAgreement(primary: Record<string, unknown>, verification: Record<string, unknown>): void
export function assertRuntimeCodeAgreement(primary: string, verification: string): void
export function assertBuildBinding(journal: PreparedJournal | any, tokenArtifact: { readonly bytecode: string; readonly sha256: string }, vaultArtifact: { readonly bytecode: string; readonly sha256: string }): void
export function assertDeadlineHeadroomAt(timestamp: string | number | bigint, journal: PreparedJournal | any, headroomSeconds: string | number | bigint): void
export function validateCompleteEvidence(context: any, journal: PreparedJournal | any): Promise<any>
export function runPreflight(options: { readonly runner: Runner; readonly environment?: NodeJS.ProcessEnv | Record<string, string> }): Promise<any>
export function broadcastPreparedSteps(options: {
  readonly runner: Runner
  readonly context: any
  readonly journal: PreparedJournal
  readonly persist: (journal: PreparedJournal) => Promise<void>
  readonly sleep?: (milliseconds: number) => Promise<void>
  readonly publishRaw?: (rpcUrl: string, rawTx: string) => Promise<string>
  readonly checkHeadroom?: (runner: Runner, context: any, journal: PreparedJournal) => Promise<void>
  readonly checkFunding?: (runner: Runner, context: any, journal: PreparedJournal) => Promise<unknown>
}): Promise<PreparedJournal>
export function withDeploymentLock<T>(secureRoot: string, action: () => Promise<T>): Promise<T>
export function runSepoliaGoldenFlow(options?: {
  readonly runner?: Runner
  readonly environment?: NodeJS.ProcessEnv
  readonly sleep?: (milliseconds: number) => Promise<void>
}): Promise<any>

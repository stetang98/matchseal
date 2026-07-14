export interface DemoTtsCue {
  readonly id: string
  readonly speech: string
}

export interface MlxDemoTtsConfig {
  readonly provider: 'mlx-qwen3'
  readonly packageSpec: string
  readonly pythonVersion: string
  readonly uvProject: string
  readonly model: string
  readonly modelRevision: string
  readonly voice: string
  readonly language: string
  readonly instruction: string
  readonly temperature: number
  readonly topP: number
  readonly repetitionPenalty: number
  readonly maxTokens: number
  readonly seed: number
  readonly tempo: number
}

export interface MlxSynthesisRequest {
  readonly schemaVersion: 1
  readonly provider: 'mlx-qwen3'
  readonly packageSpec: string
  readonly pythonVersion: string
  readonly uvProject: string
  readonly model: string
  readonly modelRevision: string
  readonly voice: string
  readonly language: string
  readonly instruction: string
  readonly temperature: number
  readonly topP: number
  readonly repetitionPenalty: number
  readonly maxTokens: number
  readonly seed: number
  readonly outputDirectory: string
  readonly cues: readonly (DemoTtsCue & {
    readonly seed: number
    readonly outputFile: string
  })[]
}

export interface MlxSynthesisSummary {
  readonly schemaVersion: 1
  readonly provider: 'mlx-qwen3'
  readonly packageSpec: string
  readonly pythonVersion: string
  readonly uvProject: string
  readonly modelRevision: string
  readonly cueCount: number
  readonly outputDirectory: string
  readonly generated: readonly {
    readonly id: string
    readonly outputFile: string
    readonly tokenCount: number
    readonly durationSeconds: number
  }[]
}

export function resolveDemoTtsConfig(env?: Readonly<Record<string, string | undefined>>): MlxDemoTtsConfig
export function buildMlxSynthesisRequest(
  cues: readonly DemoTtsCue[],
  outputDirectory: string,
  config: MlxDemoTtsConfig
): MlxSynthesisRequest
export function buildCanonicalMlxSpec(request: MlxSynthesisRequest): Omit<MlxSynthesisRequest, 'outputDirectory'>
export function buildMlxSynthesisCommand(
  scriptPath: string,
  requestPath: string,
  config: MlxDemoTtsConfig
): { readonly command: 'uv'; readonly args: readonly string[] }
export function parseMlxSynthesisSummary(stdout: string, request: MlxSynthesisRequest): MlxSynthesisSummary
export function formatDemoCommandError(command: string, error: unknown): string

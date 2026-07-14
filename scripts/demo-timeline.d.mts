export interface DemoCue {
  readonly id: string
  readonly scene: string
  readonly speech: string
  readonly caption: string
}

export interface TimedDemoCue extends DemoCue {
  readonly startSeconds: number
  readonly endSeconds: number
}

export interface DemoTimeline {
  readonly cues: readonly TimedDemoCue[]
  readonly durationSeconds: number
}

export function validateDemoCues(value: unknown): readonly DemoCue[]
export function buildCueTimeline(
  cueValue: unknown,
  durations: readonly number[],
  options?: {
    readonly introSeconds?: number
    readonly gapSeconds?: number
    readonly outroSeconds?: number
  }
): DemoTimeline
export function formatSrtTimestamp(seconds: number): string
export function renderSrt(timeline: DemoTimeline): string

import {
  QWEN3_600M_INST_Q4,
  cancel,
  completion,
  getModelInfo,
  loadModel,
  unloadModel,
  type CompletionFinal,
  type ModelProgressUpdate,
} from "@qvac/sdk";

export const QVAC_MODEL_CONSTANT = "QWEN3_600M_INST_Q4" as const;
export const QVAC_SDK_VERSION = "0.14.1" as const;
export const MAX_OUTPUT_TOKENS = 384;

export const INCIDENT_RESPONSE_JSON_SCHEMA = {
  type: "object",
  properties: {
    eventType: { type: "string", enum: ["incident", "correction"] },
    minute: { anyOf: [{ type: "integer", minimum: 0, maximum: 150 }, { type: "null" }] },
    category: {
      type: "string",
      enum: ["safety", "discipline", "procedure", "medical", "other"],
    },
    summary: { type: "string", minLength: 1, maxLength: 500 },
    people: {
      type: "array",
      maxItems: 12,
      items: { type: "string", minLength: 1, maxLength: 80 },
    },
    ruleCardIds: {
      type: "array",
      maxItems: 8,
      items: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", maxLength: 80 },
    },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    needsHumanReview: { type: "boolean" },
  },
  required: [
    "eventType",
    "minute",
    "category",
    "summary",
    "people",
    "ruleCardIds",
    "confidence",
    "needsHumanReview",
  ],
  additionalProperties: false,
} as const;

export interface RuntimeLoadResult {
  modelId: string;
  elapsedMs: number;
}

export interface RuntimeCompletionRequest {
  modelId: string;
  system: string;
  user: string;
  maxOutputTokens: number;
}

export interface RuntimeCompletionResult {
  text: string;
  elapsedMs: number;
  stopReason?: string;
}

export interface RuntimeCompletionOperation {
  readonly result: Promise<RuntimeCompletionResult>;
  cancel(): Promise<void>;
}

export interface LocalModelRuntime {
  readonly modelConstant: string;
  readonly sdkVersion: string;
  load(): Promise<RuntimeLoadResult>;
  startCompletion(request: RuntimeCompletionRequest): RuntimeCompletionOperation;
  unload(modelId: string): Promise<void>;
}

export interface QvacCacheStatus {
  isCached: boolean;
  expectedSize: number;
  actualSize: number | null;
}

export class QvacSdkRuntime implements LocalModelRuntime {
  readonly modelConstant = QVAC_MODEL_CONSTANT;
  readonly sdkVersion = QVAC_SDK_VERSION;
  readonly #onProgress: ((progress: ModelProgressUpdate) => void) | undefined;

  constructor(options: { onProgress?: (progress: ModelProgressUpdate) => void } = {}) {
    this.#onProgress = options.onProgress;
  }

  async cacheStatus(): Promise<QvacCacheStatus> {
    const info = await getModelInfo({ name: QVAC_MODEL_CONSTANT });
    return {
      isCached: info.isCached,
      expectedSize: info.expectedSize,
      actualSize: info.actualSize ?? null,
    };
  }

  async load(): Promise<RuntimeLoadResult> {
    const startedAt = performance.now();
    const modelId = await loadModel({
      modelSrc: QWEN3_600M_INST_Q4,
      modelConfig: { ctx_size: 4096 },
      ...(this.#onProgress === undefined ? {} : { onProgress: this.#onProgress }),
    });
    return { modelId, elapsedMs: performance.now() - startedAt };
  }

  startCompletion(request: RuntimeCompletionRequest): RuntimeCompletionOperation {
    const startedAt = performance.now();
    const run = completion({
      modelId: request.modelId,
      history: [
        { role: "system", content: request.system },
        { role: "user", content: request.user },
      ],
      stream: false,
      responseFormat: {
        type: "json_schema",
        json_schema: {
          name: "matchseal_incident_draft",
          strict: true,
          schema: INCIDENT_RESPONSE_JSON_SCHEMA,
        },
      },
      generationParams: {
        temp: 0,
        top_p: 0.85,
        top_k: 20,
        seed: 7,
        predict: Math.min(request.maxOutputTokens, MAX_OUTPUT_TOKENS),
        reasoning_budget: 0,
      },
      captureThinking: false,
      emitRawDeltas: false,
      kvCache: false,
    });
    let cancelPromise: Promise<void> | null = null;
    return {
      result: run.final.then((final: CompletionFinal) => ({
        text: final.contentText,
        elapsedMs: performance.now() - startedAt,
        ...(final.stopReason === undefined ? {} : { stopReason: final.stopReason }),
      })),
      cancel() {
        if (cancelPromise === null) {
          try {
            cancelPromise = cancel({ requestId: run.requestId });
          } catch (error) {
            cancelPromise = Promise.reject(error);
          }
        }
        return cancelPromise!;
      },
    };
  }

  async unload(modelId: string): Promise<void> {
    await unloadModel({ modelId, clearStorage: false, autoClose: true });
  }
}

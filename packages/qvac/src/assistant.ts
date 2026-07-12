import { z } from "zod";

import { QvacError, type QvacErrorCode } from "./errors.js";
import {
  MAX_OUTPUT_TOKENS,
  QvacSdkRuntime,
  type LocalModelRuntime,
  type RuntimeCompletionResult,
} from "./model.js";
import { buildIncidentPrompt } from "./prompt.js";
import {
  loadBundledRuleCards,
  retrieveRuleCards as lexicalRetrieveRuleCards,
  type RuleCard,
  type RuleSearchResult,
} from "./rules.js";

const ModelIncidentDraftSchema = z
  .object({
    eventType: z.enum(["incident", "correction"]),
    minute: z.number().int().min(0).max(150).nullable(),
    category: z.enum(["safety", "discipline", "procedure", "medical", "other"]),
    summary: z.string().trim().min(1).max(500),
    people: z.array(z.string().trim().min(1).max(80)).max(12),
    ruleCardIds: z.array(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80)).max(8),
    confidence: z.number().min(0).max(1),
    needsHumanReview: z.boolean(),
  })
  .strict();

export interface IncidentDraft extends Omit<z.infer<typeof ModelIncidentDraftSchema>, "needsHumanReview"> {
  needsHumanReview: true;
  source: "qvac-local";
  modelId: string;
}

export type QvacLifecycle = "idle" | "loading" | "ready" | "closing" | "closed" | "error";

export interface AssistantStatus {
  lifecycle: QvacLifecycle;
  capability: "qvac-local-completion";
  retrievalCapability: "local-rule-search";
  modelConstant: string;
  sdkVersion: string;
  modelId: string | null;
  loadMs: number | null;
  lastCompletionMs: number | null;
  lastErrorCode: QvacErrorCode | null;
}

const MAX_MODEL_OUTPUT_CHARACTERS = 8_192;
const DEFAULT_COMPLETION_TIMEOUT_MS = 45_000;

function parseModelOutput(
  output: string,
  modelId: string,
  note: string,
  allowedRuleCardIds: ReadonlySet<string>,
): IncidentDraft {
  try {
    if (output.length === 0 || output.length > MAX_MODEL_OUTPUT_CHARACTERS) throw new Error("output bounds");
    const parsed: unknown = JSON.parse(output);
    const draft = ModelIncidentDraftSchema.parse(parsed);
    const normalizedNote = note.normalize("NFKC").toLocaleLowerCase("en-US");
    if (
      draft.people.some(
        (person) => !normalizedNote.includes(person.normalize("NFKC").toLocaleLowerCase("en-US")),
      ) ||
      draft.ruleCardIds.some((ruleCardId) => !allowedRuleCardIds.has(ruleCardId))
    ) {
      throw new Error("invented model fact or citation");
    }
    return { ...draft, needsHumanReview: true, source: "qvac-local", modelId };
  } catch {
    throw new QvacError("QVAC_INVALID_OUTPUT", "Local model output did not match the incident draft schema.");
  }
}

export class LocalIncidentAssistant {
  readonly #runtime: LocalModelRuntime;
  readonly #completionTimeoutMs: number;
  readonly #providedRuleCards: readonly RuleCard[] | undefined;
  #ruleCards: readonly RuleCard[] | undefined;
  #lifecycle: QvacLifecycle = "idle";
  #modelId: string | null = null;
  #loadMs: number | null = null;
  #lastCompletionMs: number | null = null;
  #lastErrorCode: QvacErrorCode | null = null;
  #loadPromise: Promise<void> | null = null;
  #closePromise: Promise<void> | null = null;
  readonly #activeCompletions = new Set<Promise<RuntimeCompletionResult>>();

  constructor(options: {
    runtime?: LocalModelRuntime;
    completionTimeoutMs?: number;
    ruleCards?: readonly RuleCard[];
  } = {}) {
    this.#runtime = options.runtime ?? new QvacSdkRuntime();
    this.#completionTimeoutMs = options.completionTimeoutMs ?? DEFAULT_COMPLETION_TIMEOUT_MS;
    this.#providedRuleCards = options.ruleCards;
  }

  #assertOpen(): void {
    if (this.#lifecycle === "closing" || this.#lifecycle === "closed") {
      throw new QvacError("QVAC_CLOSED", "Local incident assistant is closed.");
    }
  }

  #cards(): readonly RuleCard[] {
    this.#ruleCards ??= this.#providedRuleCards ?? loadBundledRuleCards();
    return this.#ruleCards;
  }

  async load(): Promise<void> {
    this.#assertOpen();
    if (this.#modelId !== null) return;
    if (this.#loadPromise !== null) return this.#loadPromise;
    this.#lifecycle = "loading";
    this.#loadPromise = (async () => {
      try {
        const loaded = await this.#runtime.load();
        this.#modelId = loaded.modelId;
        this.#loadMs = loaded.elapsedMs;
        this.#lifecycle = "ready";
        this.#lastErrorCode = null;
      } catch {
        this.#lifecycle = "error";
        this.#lastErrorCode = "QVAC_LOAD_FAILED";
        throw new QvacError("QVAC_LOAD_FAILED", "Local QVAC model could not be loaded.");
      } finally {
        this.#loadPromise = null;
      }
    })();
    return this.#loadPromise;
  }

  retrieveRuleCards(query: string): RuleSearchResult[] {
    this.#assertOpen();
    return lexicalRetrieveRuleCards(query, this.#cards());
  }

  async draftIncident(note: string): Promise<IncidentDraft> {
    this.#assertOpen();
    const ruleCards = this.retrieveRuleCards(note);
    const prompt = buildIncidentPrompt({ note, ruleCards });
    await this.load();
    this.#assertOpen();
    const modelId = this.#modelId;
    if (modelId === null) {
      throw new QvacError("QVAC_LOAD_FAILED", "Local QVAC model is unavailable.");
    }

    const operation = this.#runtime.complete({
      modelId,
      system: prompt.system,
      user: prompt.user,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
    });
    this.#activeCompletions.add(operation);
    void operation.finally(() => this.#activeCompletions.delete(operation)).catch(() => undefined);

    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new QvacError("QVAC_COMPLETION_TIMEOUT", "Local completion exceeded its time bound.")),
          this.#completionTimeoutMs,
        );
      });
      const completed = await Promise.race([operation, timedOut]);
      this.#lastCompletionMs = completed.elapsedMs;
      if (completed.stopReason === "length") {
        throw new QvacError("QVAC_INVALID_OUTPUT", "Local model output reached its token bound.");
      }
      return parseModelOutput(
        completed.text,
        modelId,
        note,
        new Set(ruleCards.map((ruleCard) => ruleCard.id)),
      );
    } catch (error) {
      if (error instanceof QvacError) {
        this.#lastErrorCode = error.code;
        throw error;
      }
      this.#lastErrorCode = "QVAC_COMPLETION_FAILED";
      throw new QvacError("QVAC_COMPLETION_FAILED", "Local QVAC completion failed.");
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  status(): AssistantStatus {
    return {
      lifecycle: this.#lifecycle,
      capability: "qvac-local-completion",
      retrievalCapability: "local-rule-search",
      modelConstant: this.#runtime.modelConstant,
      sdkVersion: this.#runtime.sdkVersion,
      modelId: this.#modelId,
      loadMs: this.#loadMs,
      lastCompletionMs: this.#lastCompletionMs,
      lastErrorCode: this.#lastErrorCode,
    };
  }

  async close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    if (this.#lifecycle === "closed") return;
    this.#lifecycle = "closing";
    this.#closePromise = (async () => {
      if (this.#loadPromise !== null) await this.#loadPromise.catch(() => undefined);
      await Promise.allSettled([...this.#activeCompletions]);
      const modelId = this.#modelId;
      if (modelId !== null) {
        try {
          await this.#runtime.unload(modelId);
        } catch {
          this.#lastErrorCode = "QVAC_UNLOAD_FAILED";
          this.#lifecycle = "error";
          throw new QvacError("QVAC_UNLOAD_FAILED", "Local QVAC model could not be unloaded cleanly.");
        }
      }
      this.#modelId = null;
      this.#lifecycle = "closed";
    })();
    return this.#closePromise;
  }
}

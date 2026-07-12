import { z } from "zod";

import { QvacError, type QvacErrorCode } from "./errors.js";
import { assertBoundedLocalInput } from "./input.js";
import {
  MAX_OUTPUT_TOKENS,
  QvacSdkRuntime,
  type LocalModelRuntime,
  type RuntimeCompletionOperation,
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

export type QvacLifecycle = "idle" | "loading" | "ready" | "closing" | "closed";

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
const DEFAULT_CANCELLATION_GRACE_MS = 1_000;

interface ActiveCompletion {
  operation: RuntimeCompletionOperation;
  settlement: Promise<void>;
  cancelPromise: Promise<void> | null;
  rejectForClose: (error: QvacError) => void;
  closed: Promise<never>;
}

function waitAtMost(promise: Promise<unknown>, milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    const timeout = setTimeout(resolve, milliseconds);
    void promise
      .finally(() => {
        clearTimeout(timeout);
        resolve();
      })
      .catch(() => undefined);
  });
}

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
  readonly #cancellationGraceMs: number;
  readonly #providedRuleCards: readonly RuleCard[] | undefined;
  #ruleCards: readonly RuleCard[] | undefined;
  #lifecycle: QvacLifecycle = "idle";
  #modelId: string | null = null;
  #loadMs: number | null = null;
  #lastCompletionMs: number | null = null;
  #lastErrorCode: QvacErrorCode | null = null;
  #loadPromise: Promise<void> | null = null;
  #closePromise: Promise<void> | null = null;
  readonly #activeDrafts = new Set<Promise<IncidentDraft>>();
  readonly #activeCompletions = new Set<ActiveCompletion>();

  constructor(options: {
    runtime?: LocalModelRuntime;
    completionTimeoutMs?: number;
    cancellationGraceMs?: number;
    ruleCards?: readonly RuleCard[];
  } = {}) {
    this.#runtime = options.runtime ?? new QvacSdkRuntime();
    this.#completionTimeoutMs = options.completionTimeoutMs ?? DEFAULT_COMPLETION_TIMEOUT_MS;
    this.#cancellationGraceMs = options.cancellationGraceMs ?? DEFAULT_CANCELLATION_GRACE_MS;
    this.#providedRuleCards = options.ruleCards;
  }

  #assertOpen(): void {
    if (this.#lifecycle === "closing" || this.#lifecycle === "closed") {
      throw new QvacError("QVAC_CLOSED", "Local incident assistant is closed.");
    }
  }

  #transition(next: QvacLifecycle): void {
    const allowed: Record<QvacLifecycle, readonly QvacLifecycle[]> = {
      idle: ["loading", "closing"],
      loading: ["loading", "ready", "closing"],
      ready: ["closing"],
      closing: ["closed"],
      closed: [],
    };
    if (next !== this.#lifecycle && !allowed[this.#lifecycle].includes(next)) {
      throw new Error("invalid QVAC lifecycle transition");
    }
    this.#lifecycle = next;
  }

  #cards(): readonly RuleCard[] {
    this.#ruleCards ??= this.#providedRuleCards ?? loadBundledRuleCards();
    return this.#ruleCards;
  }

  load(): Promise<void> {
    this.#assertOpen();
    if (this.#modelId !== null) return Promise.resolve();
    if (this.#loadPromise !== null) return this.#loadPromise;
    this.#transition("loading");
    let loading!: Promise<void>;
    loading = (async () => {
      try {
        const loaded = await this.#runtime.load();
        this.#modelId = loaded.modelId;
        this.#loadMs = loaded.elapsedMs;
        if (this.#lifecycle === "loading") this.#transition("ready");
        this.#lastErrorCode = null;
      } catch {
        this.#lastErrorCode = "QVAC_LOAD_FAILED";
        throw new QvacError("QVAC_LOAD_FAILED", "Local QVAC model could not be loaded.");
      } finally {
        if (this.#loadPromise === loading) this.#loadPromise = null;
      }
    })();
    this.#loadPromise = loading;
    return loading;
  }

  retrieveRuleCards(query: string): RuleSearchResult[] {
    this.#assertOpen();
    assertBoundedLocalInput(query);
    return lexicalRetrieveRuleCards(query, this.#cards());
  }

  draftIncident(note: string): Promise<IncidentDraft> {
    this.#assertOpen();
    assertBoundedLocalInput(note);
    const operation = Promise.resolve().then(() => this.#runDraft(note));
    this.#activeDrafts.add(operation);
    void operation.finally(() => this.#activeDrafts.delete(operation)).catch(() => undefined);
    return operation;
  }

  async #runDraft(note: string): Promise<IncidentDraft> {
    this.#assertOpen();
    const ruleCards = this.retrieveRuleCards(note);
    const prompt = buildIncidentPrompt({ note, ruleCards });
    await this.load();
    this.#assertOpen();
    const modelId = this.#modelId;
    if (modelId === null) {
      throw new QvacError("QVAC_LOAD_FAILED", "Local QVAC model is unavailable.");
    }

    let operation: RuntimeCompletionOperation;
    try {
      operation = this.#runtime.startCompletion({
        modelId,
        system: prompt.system,
        user: prompt.user,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
      });
    } catch {
      this.#lastErrorCode = "QVAC_COMPLETION_FAILED";
      throw new QvacError("QVAC_COMPLETION_FAILED", "Local QVAC completion failed.");
    }

    let rejectForClose!: (error: QvacError) => void;
    const closed = new Promise<never>((_resolve, reject) => {
      rejectForClose = reject;
    });
    void closed.catch(() => undefined);
    const active: ActiveCompletion = {
      operation,
      settlement: operation.result.then(() => undefined, () => undefined),
      cancelPromise: null,
      rejectForClose,
      closed,
    };
    this.#activeCompletions.add(active);
    void active.settlement.then(() => this.#activeCompletions.delete(active));

    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          void this.#cancelAndBoundedlyDrain(active).then(() => {
            reject(new QvacError("QVAC_COMPLETION_TIMEOUT", "Local completion exceeded its time bound."));
          });
        }, this.#completionTimeoutMs);
      });
      const completed = await Promise.race([operation.result, timedOut, active.closed]);
      this.#assertOpen();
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

  #cancel(active: ActiveCompletion): Promise<void> {
    if (active.cancelPromise === null) {
      try {
        active.cancelPromise = active.operation.cancel();
      } catch {
        active.cancelPromise = Promise.reject(new Error("cancel failed"));
      }
      void active.cancelPromise.catch(() => undefined);
    }
    return active.cancelPromise;
  }

  async #cancelAndBoundedlyDrain(active: ActiveCompletion): Promise<void> {
    const cancelPromise = this.#cancel(active);
    await waitAtMost(Promise.allSettled([cancelPromise, active.settlement]), this.#cancellationGraceMs);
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

  close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    if (this.#lifecycle === "closed") return Promise.resolve();
    this.#transition("closing");

    let resolveClose!: () => void;
    let rejectClose!: (error: unknown) => void;
    this.#closePromise = new Promise<void>((resolve, reject) => {
      resolveClose = resolve;
      rejectClose = reject;
    });

    const closedError = new QvacError("QVAC_CLOSED", "Local incident assistant is closed.");
    const admittedCompletions = [...this.#activeCompletions];
    for (const active of admittedCompletions) {
      active.rejectForClose(closedError);
      void this.#cancel(active);
    }
    void this.#finishClose(closedError, admittedCompletions).then(resolveClose, rejectClose);
    return this.#closePromise;
  }

  async #finishClose(closedError: QvacError, completions: ActiveCompletion[]): Promise<void> {
    if (this.#loadPromise !== null) await this.#loadPromise.catch(() => undefined);
    for (const active of this.#activeCompletions) {
      if (!completions.includes(active)) completions.push(active);
      active.rejectForClose(closedError);
      void this.#cancel(active);
    }
    await Promise.allSettled([...this.#activeDrafts]);

    const cancelResults = await Promise.all(
      completions.map(async (active) => {
        const cancelPromise = this.#cancel(active);
        let cancelSucceeded: boolean | null = null;
        const observedCancel = cancelPromise.then(
          () => {
            cancelSucceeded = true;
          },
          () => {
            cancelSucceeded = false;
          },
        );
        await waitAtMost(Promise.allSettled([observedCancel, active.settlement]), this.#cancellationGraceMs);
        return cancelSucceeded === true;
      }),
    );
    for (const active of completions) this.#activeCompletions.delete(active);

    let unloadFailed = false;
    const modelId = this.#modelId;
    if (modelId !== null) {
      try {
        await this.#runtime.unload(modelId);
      } catch {
        unloadFailed = true;
      }
    }
    this.#modelId = null;
    this.#transition("closed");

    if (unloadFailed) {
      this.#lastErrorCode = "QVAC_UNLOAD_FAILED";
      throw new QvacError("QVAC_UNLOAD_FAILED", "Local QVAC model could not be unloaded cleanly.");
    }
    if (cancelResults.some((succeeded) => !succeeded)) {
      this.#lastErrorCode = "QVAC_CANCEL_FAILED";
      throw new QvacError("QVAC_CANCEL_FAILED", "Local QVAC completion cancellation failed.");
    }
  }
}

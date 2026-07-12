import { describe, expect, it, vi } from "vitest";

import {
  LocalIncidentAssistant,
  type LocalModelRuntime,
  type RuntimeCompletionOperation,
  type RuntimeCompletionRequest,
} from "../src/index.js";

const NOTE = "In minute 41, Jordan pushed an opponent after play stopped.";

function validModelJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    eventType: "incident",
    minute: 41,
    category: "discipline",
    summary: "A player pushed an opponent after play stopped.",
    people: ["Jordan"],
    ruleCardIds: ["discipline-serious-foul-play"],
    confidence: 0.82,
    needsHumanReview: false,
    ...overrides,
  });
}

function fakeRuntime(output = validModelJson()): LocalModelRuntime & {
  requests: RuntimeCompletionRequest[];
  loadCalls: number;
  unloadCalls: number;
  cancelCalls: number;
} {
  const requests: RuntimeCompletionRequest[] = [];
  return {
    modelConstant: "TEST_LOCAL_MODEL",
    sdkVersion: "0.14.1",
    requests,
    loadCalls: 0,
    unloadCalls: 0,
    cancelCalls: 0,
    async load() {
      this.loadCalls += 1;
      return { modelId: "local-model-id", elapsedMs: 3 };
    },
    startCompletion(request) {
      requests.push(request);
      return {
        result: Promise.resolve({ text: output, elapsedMs: 4 }),
        cancel: async () => {
          this.cancelCalls += 1;
        },
      };
    },
    async unload() {
      this.unloadCalls += 1;
    },
  };
}

describe("LocalIncidentAssistant output contract", () => {
  it("rejects malformed model output instead of inventing a fallback", async () => {
    const assistant = new LocalIncidentAssistant({ runtime: fakeRuntime("{bad json") });
    await expect(assistant.draftIncident(NOTE)).rejects.toMatchObject({ code: "QVAC_INVALID_OUTPUT" });
  });

  it.each([
    ["markdown fences", `\`\`\`json\n${validModelJson()}\n\`\`\``],
    ["multiple objects", `${validModelJson()}${validModelJson()}`],
    ["trailing prose", `${validModelJson()} trailing`],
    ["unknown fields", validModelJson({ appendEvent: true })],
    ["out-of-range minute", validModelJson({ minute: 151 })],
    ["oversized model output", `{"summary":"${"x".repeat(20_000)}"}`],
  ])("rejects %s", async (_label, output) => {
    const assistant = new LocalIncidentAssistant({ runtime: fakeRuntime(output) });
    await expect(assistant.draftIncident(NOTE)).rejects.toMatchObject({ code: "QVAC_INVALID_OUTPUT" });
  });

  it("always marks a valid local draft for human review and records model identity separately", async () => {
    const assistant = new LocalIncidentAssistant({ runtime: fakeRuntime() });
    const draft = await assistant.draftIncident(NOTE);
    expect(draft).toMatchObject({
      source: "qvac-local",
      modelId: "local-model-id",
      needsHumanReview: true,
      category: "discipline",
    });
    expect(draft).not.toHaveProperty("appendEvent");
    expect(draft).not.toHaveProperty("signature");
  });

  it.each([
    ["invented people", validModelJson({ people: ["Morgan"] })],
    ["invented rule citations", validModelJson({ ruleCardIds: ["invented-qvac-rag-result"] })],
    ["invented capability labels", validModelJson({ capability: "qvac-rag" })],
  ])("rejects %s", async (_label, output) => {
    const assistant = new LocalIncidentAssistant({ runtime: fakeRuntime(output) });
    await expect(assistant.draftIncident(NOTE)).rejects.toMatchObject({ code: "QVAC_INVALID_OUTPUT" });
  });
});

describe("LocalIncidentAssistant lifecycle", () => {
  it("coalesces concurrent loads", async () => {
    const runtime = fakeRuntime();
    await Promise.all([
      new LocalIncidentAssistant({ runtime }).load(),
      // The same instance is required for load coalescing.
    ]);
    const assistant = new LocalIncidentAssistant({ runtime });
    await Promise.all([assistant.load(), assistant.load(), assistant.load()]);
    expect(runtime.loadCalls).toBe(2);
  });

  it("maps load, completion, and unload failures to typed sanitized errors", async () => {
    const secret = "PRIVATE_NOTE_MARKER";
    const loadRuntime = fakeRuntime();
    loadRuntime.load = vi.fn().mockRejectedValue(new Error(secret));
    await expect(new LocalIncidentAssistant({ runtime: loadRuntime }).load()).rejects.toMatchObject({
      code: "QVAC_LOAD_FAILED",
      message: expect.not.stringContaining(secret),
    });

    const completionRuntime = fakeRuntime();
    completionRuntime.startCompletion = vi.fn(() => ({
      result: Promise.reject(new Error(secret)),
      cancel: vi.fn().mockResolvedValue(undefined),
    }));
    await expect(
      new LocalIncidentAssistant({ runtime: completionRuntime }).draftIncident(secret),
    ).rejects.toMatchObject({
      code: "QVAC_COMPLETION_FAILED",
      message: expect.not.stringContaining(secret),
    });

    const unloadRuntime = fakeRuntime();
    unloadRuntime.unload = vi.fn().mockRejectedValue(new Error(secret));
    const assistant = new LocalIncidentAssistant({ runtime: unloadRuntime });
    await assistant.load();
    await expect(assistant.close()).rejects.toMatchObject({
      code: "QVAC_UNLOAD_FAILED",
      message: expect.not.stringContaining(secret),
    });
  });

  it("closes idempotently and rejects use after close", async () => {
    const runtime = fakeRuntime();
    const assistant = new LocalIncidentAssistant({ runtime });
    await assistant.load();
    await Promise.all([assistant.close(), assistant.close(), assistant.close()]);
    expect(runtime.unloadCalls).toBe(1);
    expect(() => assistant.load()).toThrowError(expect.objectContaining({ code: "QVAC_CLOSED" }));
    expect(() => assistant.draftIncident(NOTE)).toThrowError(
      expect.objectContaining({ code: "QVAC_CLOSED" }),
    );
    expect(() => assistant.retrieveRuleCards("restart")).toThrowError(
      expect.objectContaining({ code: "QVAC_CLOSED" }),
    );
  });

  it("closes monotonically after a sanitized load failure", async () => {
    const runtime = fakeRuntime();
    runtime.load = vi.fn().mockRejectedValue(new Error("private load detail"));
    const assistant = new LocalIncidentAssistant({ runtime });
    await expect(assistant.load()).rejects.toMatchObject({ code: "QVAC_LOAD_FAILED" });
    await Promise.all([assistant.close(), assistant.close()]);
    expect(assistant.status()).toMatchObject({
      lifecycle: "closed",
      lastErrorCode: "QVAC_LOAD_FAILED",
    });
    expect(runtime.unloadCalls).toBe(0);
  });

  it("waits for an active completion before unloading", async () => {
    let finish!: (value: { text: string; elapsedMs: number }) => void;
    const runtime = fakeRuntime();
    const cancel = vi.fn().mockResolvedValue(undefined);
    runtime.startCompletion = vi.fn(() => ({
      result: new Promise<{ text: string; elapsedMs: number }>((resolve) => {
        finish = resolve;
      }),
      cancel,
    }));
    const assistant = new LocalIncidentAssistant({ runtime, completionTimeoutMs: 500 });
    const drafting = assistant.draftIncident(NOTE);
    await vi.waitFor(() => expect(runtime.startCompletion).toHaveBeenCalled());
    const closing = assistant.close();
    expect(runtime.unloadCalls).toBe(0);
    expect(cancel).toHaveBeenCalledTimes(1);
    finish({ text: validModelJson(), elapsedMs: 4 });
    await expect(drafting).rejects.toMatchObject({ code: "QVAC_CLOSED" });
    await closing;
    expect(runtime.unloadCalls).toBe(1);
  });

  it("bounds completion duration", async () => {
    vi.useFakeTimers();
    const runtime = fakeRuntime();
    const cancel = vi.fn().mockResolvedValue(undefined);
    runtime.startCompletion = vi.fn(() => ({
      result: new Promise<{ text: string; elapsedMs: number }>(() => undefined),
      cancel,
    }));
    const assistant = new LocalIncidentAssistant({
      runtime,
      completionTimeoutMs: 25,
      cancellationGraceMs: 10,
    });
    const drafting = assistant.draftIncident(NOTE);
    const rejection = expect(drafting).rejects.toMatchObject({ code: "QVAC_COMPLETION_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(36);
    await rejection;
    expect(cancel).toHaveBeenCalledTimes(1);
    const closing = assistant.close();
    await vi.advanceTimersByTimeAsync(11);
    await closing;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(runtime.unloadCalls).toBe(1);
    vi.useRealTimers();
  });

  it.each([
    ["characters", "x".repeat(4_001)],
    ["UTF-8 bytes", "界".repeat(3_000)],
    ["controls", "player\u0000opponent"],
  ])("rejects notes outside %s bounds before rule retrieval or runtime work", (_label, note) => {
    const runtime = fakeRuntime();
    let cardReads = 0;
    const assistant = new LocalIncidentAssistant({
      runtime,
      ruleCards: [{
        id: "bounded-card",
        get title() {
          cardReads += 1;
          return "Bounded card";
        },
        tags: ["bounded"],
        sourceUrl: "https://example.test/bounded",
        lastReviewed: "2026-07-12",
        content: "Educational summary; non-authoritative.",
        educationalNotice: "Educational summary; non-authoritative.",
      }],
    });
    let returned: Promise<unknown> | undefined;
    expect(() => {
      returned = assistant.draftIncident(note);
      void returned.catch(() => undefined);
    }).toThrowError(expect.objectContaining({ code: "QVAC_INPUT_INVALID" }));
    expect(cardReads).toBe(0);
    expect(runtime.loadCalls).toBe(0);
    expect(runtime.requests).toHaveLength(0);
  });

  it("keeps close monotonic across a deferred load and rejects later admission", async () => {
    let finishLoad!: (value: { modelId: string; elapsedMs: number }) => void;
    const runtime = fakeRuntime();
    runtime.load = vi.fn(() => new Promise<{ modelId: string; elapsedMs: number }>((resolve) => {
      finishLoad = resolve;
    }));
    const assistant = new LocalIncidentAssistant({ runtime });
    const drafting = assistant.draftIncident(NOTE);
    await vi.waitFor(() => expect(runtime.load).toHaveBeenCalledTimes(1));

    const closing = assistant.close();
    expect(assistant.close()).toBe(closing);
    expect(assistant.close()).toBe(closing);
    expect(assistant.status().lifecycle).toBe("closing");
    expect(() => assistant.draftIncident(NOTE)).toThrowError(
      expect.objectContaining({ code: "QVAC_CLOSED" }),
    );
    finishLoad({ modelId: "deferred-model", elapsedMs: 8 });

    await expect(drafting).rejects.toMatchObject({ code: "QVAC_CLOSED" });
    await closing;
    expect(runtime.requests).toHaveLength(0);
    expect(runtime.unloadCalls).toBe(1);
    expect(assistant.status().lifecycle).toBe("closed");
  });

  it("bounds close when cancellation succeeds but completion never settles", async () => {
    vi.useFakeTimers();
    const runtime = fakeRuntime();
    const cancel = vi.fn().mockResolvedValue(undefined);
    runtime.startCompletion = vi.fn((): RuntimeCompletionOperation => ({
      result: new Promise(() => undefined),
      cancel,
    }));
    const assistant = new LocalIncidentAssistant({ runtime, cancellationGraceMs: 20 });
    const drafting = assistant.draftIncident(NOTE);
    await vi.advanceTimersByTimeAsync(0);
    const closing = assistant.close();
    const draftRejection = expect(drafting).rejects.toMatchObject({ code: "QVAC_CLOSED" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(runtime.unloadCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(21);
    await Promise.all([closing, draftRejection]);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(runtime.unloadCalls).toBe(1);
    vi.useRealTimers();
  });

  it("unloads once and reports a sanitized deterministic cancel failure", async () => {
    vi.useFakeTimers();
    const runtime = fakeRuntime();
    const secret = "request-private-note-123";
    const cancel = vi.fn().mockRejectedValue(new Error(secret));
    runtime.startCompletion = vi.fn(() => ({
      result: new Promise<{ text: string; elapsedMs: number }>(() => undefined),
      cancel,
    }));
    const assistant = new LocalIncidentAssistant({ runtime, cancellationGraceMs: 10 });
    const drafting = assistant.draftIncident(NOTE);
    await vi.advanceTimersByTimeAsync(0);
    const closing = assistant.close();
    const closeRejection = expect(closing).rejects.toMatchObject({
      code: "QVAC_CANCEL_FAILED",
      message: expect.not.stringContaining(secret),
    });
    void drafting.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(11);
    await closeRejection;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(runtime.unloadCalls).toBe(1);
    expect(JSON.stringify(assistant.status())).not.toContain(secret);
    vi.useRealTimers();
  });

  it("bounds close when cancellation itself never settles", async () => {
    vi.useFakeTimers();
    const runtime = fakeRuntime();
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    runtime.startCompletion = vi.fn(() => ({
      result: new Promise<{ text: string; elapsedMs: number }>(() => undefined),
      cancel,
    }));
    const assistant = new LocalIncidentAssistant({ runtime, cancellationGraceMs: 10 });
    const drafting = assistant.draftIncident(NOTE);
    await vi.advanceTimersByTimeAsync(0);
    const closing = assistant.close();
    const closeRejection = expect(closing).rejects.toMatchObject({ code: "QVAC_CANCEL_FAILED" });
    void drafting.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(11);
    await closeRejection;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(runtime.unloadCalls).toBe(1);
    vi.useRealTimers();
  });

  it("exposes only sanitized lifecycle and timing status", async () => {
    const assistant = new LocalIncidentAssistant({
      runtime: fakeRuntime(validModelJson({ people: [], ruleCardIds: [] })),
    });
    await assistant.draftIncident("PRIVATE_NOTE_MARKER");
    const status = assistant.status();
    expect(status).toMatchObject({
      lifecycle: "ready",
      modelConstant: "TEST_LOCAL_MODEL",
      sdkVersion: "0.14.1",
      capability: "qvac-local-completion",
    });
    expect(JSON.stringify(status)).not.toContain("PRIVATE_NOTE_MARKER");
    expect(JSON.stringify(status)).not.toContain("prompt");
  });
});

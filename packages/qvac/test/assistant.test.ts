import { describe, expect, it, vi } from "vitest";

import {
  LocalIncidentAssistant,
  type LocalModelRuntime,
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
} {
  const requests: RuntimeCompletionRequest[] = [];
  return {
    modelConstant: "TEST_LOCAL_MODEL",
    sdkVersion: "0.14.1",
    requests,
    loadCalls: 0,
    unloadCalls: 0,
    async load() {
      this.loadCalls += 1;
      return { modelId: "local-model-id", elapsedMs: 3 };
    },
    async complete(request) {
      requests.push(request);
      return { text: output, elapsedMs: 4 };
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
    completionRuntime.complete = vi.fn().mockRejectedValue(new Error(secret));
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
    await expect(assistant.load()).rejects.toMatchObject({ code: "QVAC_CLOSED" });
    await expect(assistant.draftIncident(NOTE)).rejects.toMatchObject({ code: "QVAC_CLOSED" });
    expect(() => assistant.retrieveRuleCards("restart")).toThrowError(
      expect.objectContaining({ code: "QVAC_CLOSED" }),
    );
  });

  it("waits for an active completion before unloading", async () => {
    let finish!: (value: { text: string; elapsedMs: number }) => void;
    const runtime = fakeRuntime();
    runtime.complete = vi.fn(() => new Promise<{ text: string; elapsedMs: number }>((resolve) => {
      finish = resolve;
    }));
    const assistant = new LocalIncidentAssistant({ runtime, completionTimeoutMs: 500 });
    const drafting = assistant.draftIncident(NOTE);
    await vi.waitFor(() => expect(runtime.complete).toHaveBeenCalled());
    const closing = assistant.close();
    expect(runtime.unloadCalls).toBe(0);
    finish({ text: validModelJson(), elapsedMs: 4 });
    await drafting;
    await closing;
    expect(runtime.unloadCalls).toBe(1);
  });

  it("bounds completion duration", async () => {
    vi.useFakeTimers();
    const runtime = fakeRuntime();
    runtime.complete = vi.fn(() => new Promise<{ text: string; elapsedMs: number }>(() => undefined));
    const assistant = new LocalIncidentAssistant({ runtime, completionTimeoutMs: 25 });
    const drafting = assistant.draftIncident(NOTE);
    const rejection = expect(drafting).rejects.toMatchObject({ code: "QVAC_COMPLETION_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(26);
    await rejection;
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

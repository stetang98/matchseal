import { beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  loadModel: vi.fn(),
  completion: vi.fn(),
  unloadModel: vi.fn(),
  getModelInfo: vi.fn(),
  model: { name: "QWEN3_600M_INST_Q4", registry: "qvac", file: "model.gguf" },
}));

vi.mock("@qvac/sdk", () => ({
  loadModel: sdk.loadModel,
  completion: sdk.completion,
  unloadModel: sdk.unloadModel,
  getModelInfo: sdk.getModelInfo,
  QWEN3_600M_INST_Q4: sdk.model,
}));

describe("QvacSdkRuntime", () => {
  beforeEach(() => vi.clearAllMocks());

  it("has no import-time model or completion activity", async () => {
    await import("../src/model.js");
    expect(sdk.loadModel).not.toHaveBeenCalled();
    expect(sdk.completion).not.toHaveBeenCalled();
    expect(sdk.unloadModel).not.toHaveBeenCalled();
  });

  it("uses the actual 0.14.1 descriptor, canonical final output, and native JSON Schema", async () => {
    sdk.loadModel.mockResolvedValue("real-local-id");
    sdk.completion.mockReturnValue({
      events: (async function* () {})(),
      final: Promise.resolve({ contentText: "{}" }),
    });
    const { QvacSdkRuntime, INCIDENT_RESPONSE_JSON_SCHEMA } = await import("../src/model.js");
    const runtime = new QvacSdkRuntime();

    const loaded = await runtime.load();
    expect(sdk.loadModel).toHaveBeenCalledWith(expect.objectContaining({
      modelSrc: sdk.model,
      modelConfig: expect.objectContaining({ ctx_size: 4096 }),
    }));

    const completed = await runtime.complete({
      modelId: loaded.modelId,
      system: "system",
      user: "user",
      maxOutputTokens: 384,
    });
    expect(completed.text).toBe("{}");
    expect(sdk.completion).toHaveBeenCalledWith(expect.objectContaining({
      modelId: "real-local-id",
      stream: false,
      history: [
        { role: "system", content: "system" },
        { role: "user", content: "user" },
      ],
      responseFormat: {
        type: "json_schema",
        json_schema: {
          name: "matchseal_incident_draft",
          strict: true,
          schema: INCIDENT_RESPONSE_JSON_SCHEMA,
        },
      },
      generationParams: expect.objectContaining({
        temp: 0,
        seed: 7,
        predict: 384,
      }),
    }));

    await runtime.unload("real-local-id");
    expect(sdk.unloadModel).toHaveBeenCalledWith({
      modelId: "real-local-id",
      clearStorage: false,
      autoClose: true,
    });
  });

  it("does not accept endpoints, API keys, or cloud environment configuration", async () => {
    const { QvacSdkRuntime } = await import("../src/model.js");
    expect(Object.keys(new QvacSdkRuntime())).not.toEqual(
      expect.arrayContaining(["endpoint", "apiKey", "baseUrl"]),
    );
  });

  it("reports cache state without exposing cache paths", async () => {
    sdk.getModelInfo.mockResolvedValue({
      isCached: true,
      expectedSize: 382_156_480,
      actualSize: 382_156_480,
      cacheFiles: [{ path: "/private/cache/model.gguf" }],
    });
    const { QvacSdkRuntime } = await import("../src/model.js");
    const status = await new QvacSdkRuntime().cacheStatus();
    expect(sdk.getModelInfo).toHaveBeenCalledWith({ name: "QWEN3_600M_INST_Q4" });
    expect(status).toEqual({ isCached: true, expectedSize: 382_156_480, actualSize: 382_156_480 });
    expect(JSON.stringify(status)).not.toContain("/private/cache");
  });
});

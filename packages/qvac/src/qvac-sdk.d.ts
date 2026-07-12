import "@qvac/sdk";

declare module "@qvac/sdk" {
  export const QWEN3_600M_INST_Q4: {
    readonly name: "QWEN3_600M_INST_Q4";
    readonly src: string;
    readonly registryPath: string;
    readonly registrySource: "hf";
    readonly modelId: "Qwen3-0.6B-Q4_0.gguf";
    readonly expectedSize: 382156480;
    readonly sha256Checksum: string;
    readonly addon: "llm";
    readonly engine: "llamacpp-completion";
    readonly quantization: "q4";
    readonly params: "600M";
  };
}

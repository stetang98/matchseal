import { createHash } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { tsImport } from "tsx/esm/api";

const {
  LocalIncidentAssistant,
  QVAC_MODEL_CONSTANT,
  QVAC_SDK_VERSION,
  QvacSdkRuntime,
} = await tsImport("../packages/qvac/src/index.ts", import.meta.url);

const cachedOnly = process.argv.includes("--cached");
const unknownArguments = process.argv.slice(2).filter((argument) => argument !== "--cached");
if (unknownArguments.length > 0) {
  console.error("qvac-smoke: unsupported argument");
  process.exit(2);
}

let lastProgressBucket = -1;
const runtime = new QvacSdkRuntime({
  onProgress(progress) {
    const bucket = Math.min(10, Math.max(0, Math.floor(progress.percentage / 10)));
    if (bucket !== lastProgressBucket) {
      lastProgressBucket = bucket;
      console.log(`asset-progress: ${bucket * 10}%`);
    }
  },
});
const assistant = new LocalIncidentAssistant({ runtime });

function rounded(value) {
  return Math.round(value * 100) / 100;
}

function digestDraft(draft) {
  return createHash("sha256").update(JSON.stringify(draft)).digest("hex");
}

async function writeProof({ cacheConfirmed, draft, status }) {
  const scriptDirectory = dirname(fileURLToPath(import.meta.url));
  const proofPath = resolve(scriptDirectory, "../proof/qvac-smoke.json");
  const temporaryPath = `${proofPath}.tmp`;
  const proof = {
    version: 1,
    verifiedAt: new Date().toISOString(),
    sdkVersion: QVAC_SDK_VERSION,
    modelConstant: QVAC_MODEL_CONSTANT,
    timingMs: {
      load: rounded(status.loadMs),
      completion: rounded(status.lastCompletionMs),
    },
    outputSha256: digestDraft(draft),
    schemaValid: true,
    needsHumanReview: draft.needsHumanReview === true,
    source: draft.source,
    retrievalCapability: "local-rule-search",
    cacheAssetConfirmed: cacheConfirmed,
    closedCleanly: true,
    containsRawInputOutputOrPrompt: false,
  };
  await writeFile(temporaryPath, `${JSON.stringify(proof, null, 2)}\n`, { mode: 0o644 });
  await rename(temporaryPath, proofPath);
}

async function main() {
  console.log(`model-constant: ${QVAC_MODEL_CONSTANT}`);
  console.log(`sdk-version: ${QVAC_SDK_VERSION}`);
  const cacheBefore = await runtime.cacheStatus();
  console.log(`cache-before-load: ${cacheBefore.isCached ? "confirmed" : "not-present"}`);
  if (cachedOnly && !cacheBefore.isCached) {
    throw new Error("QVAC_CACHE_REQUIRED");
  }

  const lexicalResults = assistant.retrieveRuleCards("player pushed opponent after play stopped");
  if (lexicalResults.length === 0 || lexicalResults.some((result) => result.capability !== "local-rule-search")) {
    throw new Error("QVAC_LEXICAL_RETRIEVAL_FAILED");
  }
  console.log("retrieval-capability: local-rule-search");

  const draft = await assistant.draftIncident(
    "At minute 41, Jordan pushed an opponent after play had stopped.",
  );
  const readyStatus = assistant.status();
  if (draft.source !== "qvac-local" || draft.needsHumanReview !== true) {
    throw new Error("QVAC_SCHEMA_ASSERTION_FAILED");
  }
  console.log(`load-ms: ${rounded(readyStatus.loadMs)}`);
  console.log(`completion-ms: ${rounded(readyStatus.lastCompletionMs)}`);
  console.log("schema-valid: true");
  console.log("needs-human-review: true");

  const cacheAfter = await runtime.cacheStatus();
  if (!cacheAfter.isCached || cacheAfter.actualSize !== cacheAfter.expectedSize) {
    throw new Error("QVAC_CACHE_INCOMPLETE");
  }
  console.log("cache-after-load: confirmed-complete");

  await assistant.close();
  if (assistant.status().lifecycle !== "closed") {
    throw new Error("QVAC_UNLOAD_INCOMPLETE");
  }
  console.log("clean-unload: true");

  if (!cachedOnly) {
    await writeProof({ cacheConfirmed: true, draft, status: readyStatus });
    console.log("proof-written: true");
  } else {
    console.log("cached-assets-used: confirmed-by-sdk-cache-state");
  }
}

try {
  await main();
} catch (error) {
  try {
    await assistant.close();
  } catch {
    console.error("clean-unload: false");
  }
  const code = typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)
      ? error.message
      : "QVAC_SMOKE_FAILED";
  console.error(`qvac-smoke-failed: ${code}`);
  process.exitCode = 1;
}

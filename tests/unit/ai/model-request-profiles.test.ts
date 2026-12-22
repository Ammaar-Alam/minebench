import assert from "node:assert/strict";

import { MODEL_CATALOG } from "../../../lib/ai/modelCatalog";
import {
  modelOutputCeiling,
  modelUsesDefaultSampling,
} from "../../../lib/ai/modelRequestProfiles";
import { tokenBudgetCandidates } from "../../../lib/ai/tokenBudgets";

// Shared ceilings resolve through either route
for (const [direct, routed] of [
  ["gpt-6.3-astra", "openai/gpt-6.3-astra"],
  ["gpt-6.2-astra", "openai/gpt-6.2-astra-pro"],
  ["gpt-6.2-sol", "openai/gpt-6.2-sol-pro"],
  ["gpt-6.1-sol", "openai/gpt-6.1-sol-pro"],
  ["gpt-6-astra", "openai/gpt-6-astra-pro"],
  ["kimi-k3.1-pro", "moonshotai/kimi-k3.1-pro"],
  ["kimi-k3", "moonshotai/kimi-k3"],
  ["grok-4.7", "x-ai/grok-4.7"],
  ["grok-4.6", "x-ai/grok-4.6"],
  ["grok-4.5", "x-ai/grok-4.5"],
  ["deepseek-v4-pro", "deepseek/deepseek-v4-pro"],
  ["qwen3.8-max", "qwen/qwen3.8-max"],
  ["gemini-4-neon", "google/gemini-4-neon"],
  ["gemini-4-hydrogen", "google/gemini-4-hydrogen"],
  ["gemini-4-carbon", "google/gemini-4-carbon"],
  ["gemini-4-argon", "google/gemini-4-argon"],
  ["gemini-3.7-flash", "google/gemini-3.7-flash"],
  ["gemini-3.6-flash", "google/gemini-3.6-flash"],
  ["muse-wonder-1.0", "meta/muse-wonder"],
  ["muse-spark-1.3", "meta/muse-spark-1.3"],
  ["muse-spark-1.2", "meta/muse-spark-1.2"],
] as const) {
  assert.equal(
    modelOutputCeiling(direct),
    modelOutputCeiling(routed),
    `${routed} should share the ceiling of ${direct}`,
  );
}

assert.equal(modelOutputCeiling("kimi-k3.1-pro"), 1_048_576);
assert.equal(modelOutputCeiling("kimi-k3"), 1_048_576);
assert.equal(modelOutputCeiling("gemini-helium"), 1_048_576);
assert.equal(modelOutputCeiling("google/gemini-helium"), 65_536);
assert.equal(modelOutputCeiling("gemini-4-neon"), 1_048_576);
assert.equal(modelOutputCeiling("gemini-4-hydrogen"), 1_048_576);
assert.equal(modelOutputCeiling("gemini-4-carbon"), 1_048_576);
assert.equal(modelOutputCeiling("gemini-4-argon"), 1_048_576);
assert.equal(modelOutputCeiling("grok-4.3"), 1_000_000);
assert.equal(modelOutputCeiling("grok-4.7"), 500_000);
assert.equal(modelOutputCeiling("grok-4.6"), 496_000);
assert.equal(modelOutputCeiling("claude-opus-5"), 128_000);
assert.equal(modelOutputCeiling("qwen3.8-max"), 131_072);
assert.equal(modelOutputCeiling("qwen/qwen3.8-max"), 131_072);
assert.equal(modelOutputCeiling("MiniMax-M2.7"), 131_072);
assert.equal(modelOutputCeiling("grok-4-1-fast"), 30_000);
assert.equal(modelOutputCeiling("muse-wonder-1.0"), 943_718);
assert.equal(modelOutputCeiling("muse-spark-1.3"), 131_072);
assert.equal(modelOutputCeiling("meta/muse-spark-1.3"), 131_072);
assert.equal(modelOutputCeiling("muse-spark-1.2"), 131_072);
assert.equal(modelOutputCeiling("meta/muse-spark-1.2"), 131_072);
assert.deepEqual(tokenBudgetCandidates(500_000).slice(0, 3), [500_000, 496_000, 353_000]);

// A model with no declared ceiling runs on the MineBench default
assert.equal(modelOutputCeiling("gpt-4o"), undefined);
assert.equal(modelOutputCeiling("claude-opus-4-6"), undefined);

// GPT-5 raises the direct budget because the native ceiling covers reasoning
// plus output, while OpenRouter counts visible output alone
assert.equal(modelOutputCeiling("gpt-5.4"), 128_000);
assert.equal(modelOutputCeiling("gpt-5.6-luna"), 128_000);
assert.equal(modelOutputCeiling("gpt-6.3-astra"), 128_000);
assert.equal(modelOutputCeiling("gpt-6.2-astra"), 128_000);
assert.equal(modelOutputCeiling("gpt-6.2-sol"), 128_000);
assert.equal(modelOutputCeiling("gpt-6.1-sol"), 128_000);
assert.equal(modelOutputCeiling("gpt-6-astra"), 128_000);
assert.equal(modelOutputCeiling("gpt-5-pro"), 272_000);
assert.equal(modelOutputCeiling("openai/gpt-5.4"), undefined);

assert.equal(modelUsesDefaultSampling("kimi-k3.1-pro"), true);
assert.equal(modelUsesDefaultSampling("moonshotai/kimi-k3.1-pro"), true);
assert.equal(modelUsesDefaultSampling("kimi-k3"), true);
assert.equal(modelUsesDefaultSampling("grok-4.7"), true);
assert.equal(modelUsesDefaultSampling("x-ai/grok-4.7"), true);
assert.equal(modelUsesDefaultSampling("grok-4.6"), true);
assert.equal(modelUsesDefaultSampling("x-ai/grok-4.6"), true);
assert.equal(modelUsesDefaultSampling("gpt-5.6-sol"), true);
assert.equal(modelUsesDefaultSampling("gpt-6.3-astra"), true);
assert.equal(modelUsesDefaultSampling("gpt-6.2-astra"), true);
assert.equal(modelUsesDefaultSampling("gpt-6.2-sol"), true);
assert.equal(modelUsesDefaultSampling("gpt-6.1-sol"), true);
assert.equal(modelUsesDefaultSampling("gpt-6-astra"), true);
assert.equal(modelUsesDefaultSampling("gpt-5.6-luna"), true);
assert.equal(modelUsesDefaultSampling("openai/gpt-5.6-luna-pro"), true);
assert.equal(modelUsesDefaultSampling("claude-opus-5"), true);
assert.equal(modelUsesDefaultSampling("anthropic/claude-opus-4.8"), true);
assert.equal(modelUsesDefaultSampling("qwen3.8-max"), true);
assert.equal(modelUsesDefaultSampling("qwen/qwen3.8-max"), true);
assert.equal(modelUsesDefaultSampling("gpt-4o"), false);
assert.equal(modelUsesDefaultSampling("claude-sonnet-4-6"), false);

// Lookups are case-insensitive so a catalog entry's own casing cannot change the
// resolved request, as MiniMax-M2.7 mixes case
assert.equal(modelOutputCeiling("minimax-m2.7"), modelOutputCeiling("MiniMax-M2.7"));
assert.equal(modelUsesDefaultSampling("KIMI-K3"), modelUsesDefaultSampling("kimi-k3"));

// Every catalogued ID must resolve without throwing, and a declared ceiling has
// to be a usable positive budget
for (const model of MODEL_CATALOG) {
  for (const modelId of [model.modelId, model.openRouterModelId].filter(
    (id): id is string => typeof id === "string",
  )) {
    const ceiling = modelOutputCeiling(modelId);
    if (ceiling === undefined) continue;
    assert.ok(
      Number.isInteger(ceiling) && ceiling > 0,
      `${modelId} should declare a positive integer output ceiling`,
    );
  }
}

console.log("model request profile checks passed");

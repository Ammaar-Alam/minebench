import assert from "node:assert/strict";
import {
  HISTORICAL_BENCHMARK_OUTPUT_CAPS,
  MODEL_BENCHMARK_PROFILES,
  getAverageBenchmarkCostPerBuildUsd,
  getAverageBenchmarkInferenceTimeMs,
  getModelBenchmarkProfile,
  resolveBenchmarkOutputCap,
  resolveCurrentGeneratedBenchmarkMetrics,
  type GeneratedModelBenchmarkMetrics,
} from "../../../lib/ai/modelBenchmarkProfiles";
import {
  MODEL_CATALOG,
  resolveModelDisplayName,
} from "../../../lib/ai/modelCatalog";
import { promptCohortId } from "../../../lib/benchmark/promptCohortId";
import { BENCHMARK_PROMPT_COHORT_ID } from "../../../lib/benchmark/prompts";

const astra = getModelBenchmarkProfile("openai_gpt_6_astra");
assert.ok(astra);
assert.deepEqual(astra.parameters, [
  { label: "Reasoning mode", value: "Pro" },
  { label: "Reasoning effort", value: "Max" },
  { label: "Text verbosity", value: "High" },
]);
assert.deepEqual(astra.outputCap, { kind: "exact", tokens: 128_000 });
assert.deepEqual(astra.totalCost, { usd: 34.71, attemptCount: 15 });
assert.equal(astra.note, undefined);
assert.equal(astra.sourceRelease, "4.3.0");
assert.deepEqual(astra.averageInference, { milliseconds: 1_553_517 });
assert.equal(astra.averageJsonSizeBytes, 134_777_521);
assert.equal(astra.totalAttempts, 15);
assert.equal(astra.buildCount, 15);

const gpt6Sol = getModelBenchmarkProfile("openai_gpt_6_sol");
assert.ok(gpt6Sol);
assert.deepEqual(gpt6Sol.parameters, astra.parameters);
assert.deepEqual(gpt6Sol.totalCost, { usd: 7.91, attemptCount: 15 });
assert.deepEqual(gpt6Sol.outputCap, { kind: "exact", tokens: 128_000 });
assert.deepEqual(gpt6Sol.averageInference, { milliseconds: 862_746 });
assert.equal(gpt6Sol.averageJsonSizeBytes, 90_806_286);
assert.equal(gpt6Sol.totalAttempts, 15);
assert.equal(gpt6Sol.buildCount, 15);

const gpt63Astra = getModelBenchmarkProfile("openai_gpt_6_3_astra");
assert.ok(gpt63Astra);
assert.deepEqual(gpt63Astra.parameters, [
  { label: "Reasoning effort", value: "Max" },
  { label: "Text verbosity", value: "High" },
]);
assert.deepEqual(gpt63Astra.totalCost, { usd: 37.25, attemptCount: 15 });
assert.deepEqual(gpt63Astra.outputCap, { kind: "exact", tokens: 128_000 });
assert.deepEqual(gpt63Astra.averageInference, { milliseconds: 1_227_927 });
assert.equal(gpt63Astra.averageJsonSizeBytes, 104_020_066);
assert.equal(gpt63Astra.totalAttempts, 15);
assert.equal(gpt63Astra.buildCount, 15);

const gpt62Astra = getModelBenchmarkProfile("openai_gpt_6_2_astra");
assert.ok(gpt62Astra);
assert.deepEqual(gpt62Astra.parameters, astra.parameters);
assert.deepEqual(gpt62Astra.totalCost, { usd: 35.27, attemptCount: 16 });
assert.deepEqual(gpt62Astra.outputCap, { kind: "exact", tokens: 128_000 });
assert.deepEqual(gpt62Astra.averageInference, { milliseconds: 1_239_157 });
assert.equal(gpt62Astra.averageJsonSizeBytes, 61_515_302);
assert.equal(gpt62Astra.totalAttempts, 16);
assert.equal(gpt62Astra.buildCount, 15);

const gpt62Sol = getModelBenchmarkProfile("openai_gpt_6_2_sol");
assert.ok(gpt62Sol);
assert.deepEqual(gpt62Sol.parameters, astra.parameters);
assert.deepEqual(gpt62Sol.totalCost, { usd: 16.15, attemptCount: 16 });
assert.deepEqual(gpt62Sol.outputCap, { kind: "exact", tokens: 128_000 });
assert.deepEqual(gpt62Sol.averageInference, { milliseconds: 676_048 });
assert.equal(gpt62Sol.averageJsonSizeBytes, 85_089_843);
assert.equal(gpt62Sol.totalAttempts, 16);
assert.equal(gpt62Sol.buildCount, 15);

const gpt61Sol = getModelBenchmarkProfile("openai_gpt_6_1_sol");
assert.ok(gpt61Sol);
assert.deepEqual(gpt61Sol.parameters, astra.parameters);
assert.deepEqual(gpt61Sol.totalCost, { usd: 9.77, attemptCount: 18 });
assert.deepEqual(gpt61Sol.outputCap, { kind: "exact", tokens: 128_000 });
assert.deepEqual(gpt61Sol.averageInference, { milliseconds: 2_286_769 });
assert.equal(gpt61Sol.averageJsonSizeBytes, 107_847_214);
assert.equal(gpt61Sol.totalAttempts, 18);
assert.equal(gpt61Sol.buildCount, 15);

const opus56 = getModelBenchmarkProfile("anthropic_claude_opus_5_6");
assert.ok(opus56);
assert.deepEqual(opus56.totalCost, { usd: 22.15, attemptCount: 15 });
assert.equal(opus56.totalAttempts, 15);
assert.equal(opus56.buildCount, 15);
assert.deepEqual(opus56.outputCap, { kind: "exact", tokens: 128_000 });
assert.equal(opus56.taskBudget, "128,000 tokens");
assert.deepEqual(opus56.averageInference, { milliseconds: 608_347 });
assert.equal(opus56.averageJsonSizeBytes, 30_446_292);

const opus55 = getModelBenchmarkProfile("anthropic_claude_opus_5_5");
assert.ok(opus55);
assert.deepEqual(opus55.totalCost, { usd: 111.53, attemptCount: 63 });
assert.equal(opus55.totalAttempts, 63, "audited max attempts must override mixed-effort ledger totals");
assert.equal(opus55.buildCount, 15);
assert.deepEqual(opus55.outputCap, { kind: "exact", tokens: 128_000 });
assert.equal(opus55.taskBudget, "136,000 tokens");
assert.deepEqual(opus55.averageInference, { milliseconds: 926_908 });
assert.equal(getAverageBenchmarkInferenceTimeMs("anthropic_claude_opus_5_5"), 926_908);
assert.equal(opus55.averageJsonSizeBytes, 40_090_284);
assert.equal(opus55.note, undefined);

const sonnet56 = getModelBenchmarkProfile("anthropic_claude_sonnet_5_6");
assert.ok(sonnet56);
assert.deepEqual(sonnet56.totalCost, { usd: 9.63, attemptCount: 15 });
assert.equal(sonnet56.totalAttempts, 15);
assert.equal(sonnet56.buildCount, 15);
assert.deepEqual(sonnet56.outputCap, { kind: "exact", tokens: 128_000 });
assert.equal(sonnet56.taskBudget, "128,000 tokens");
assert.deepEqual(sonnet56.averageInference, { milliseconds: 394_978 });
assert.equal(sonnet56.averageJsonSizeBytes, 59_433_882);

const sonnet55 = getModelBenchmarkProfile("anthropic_claude_sonnet_5_5");
assert.ok(sonnet55);
assert.deepEqual(sonnet55.totalCost, { usd: 10.06, attemptCount: 16 });
assert.equal(sonnet55.totalAttempts, 16);
assert.equal(sonnet55.buildCount, 15);
assert.deepEqual(sonnet55.outputCap, { kind: "exact", tokens: 128_000 });
assert.equal(sonnet55.taskBudget, "136,000 tokens");
assert.deepEqual(sonnet55.averageInference, { milliseconds: 463_959 });
assert.equal(sonnet55.averageJsonSizeBytes, 36_650_720);

const gpt56Luna = getModelBenchmarkProfile("openai_gpt_5_6_luna");
assert.ok(gpt56Luna, "GPT 5.6 Luna Pro should have benchmark run details");
assert.deepEqual(gpt56Luna.parameters, [
  { label: "Reasoning mode", value: "Pro" },
  { label: "Reasoning effort", value: "Max" },
  { label: "Text verbosity", value: "High" },
]);
assert.deepEqual(gpt56Luna.outputCap, { kind: "exact", tokens: 128_000 });
assert.equal(gpt56Luna.sourceRelease, "3.12.0");
assert.deepEqual(gpt56Luna.averageInference, { milliseconds: 804_533 });
assert.equal(gpt56Luna.averageJsonSizeBytes, 59_966_032);
assert.deepEqual(gpt56Luna.totalCost, { usd: 1.15, attemptCount: 24 });
assert.equal(gpt56Luna.totalAttempts, 24);
assert.equal(gpt56Luna.buildCount, 15);

const grok46 = getModelBenchmarkProfile("xai_grok_4_6");
assert.ok(grok46, "Grok 4.6 should have verified benchmark details");
assert.deepEqual(grok46.parameters, [
  { label: "Reasoning effort", value: "XHigh" },
  { label: "Sampling", value: "Provider default" },
]);
assert.deepEqual(grok46.outputCap, { kind: "exact", tokens: 496_000 });
assert.equal(grok46.sourceRelease, "3.13.0");
assert.deepEqual(grok46.averageInference, { milliseconds: 623_697 });
assert.equal(grok46.averageJsonSizeBytes, 103_678_079);
assert.deepEqual(grok46.totalCost, { usd: 11.22, attemptCount: 20 });
assert.equal(grok46.totalAttempts, 20);
assert.equal(grok46.buildCount, 15);

const grok47 = getModelBenchmarkProfile("xai_grok_4_7");
assert.ok(grok47, "Grok 4.7 should have verified benchmark details");
assert.deepEqual(grok47.parameters, [
  { label: "Reasoning effort", value: "XHigh" },
  { label: "Sampling", value: "Provider default" },
]);
assert.deepEqual(grok47.outputCap, { kind: "exact", tokens: 500_000 });
assert.deepEqual(grok47.averageInference, { milliseconds: 2_728_796 });
assert.equal(grok47.averageJsonSizeBytes, 30_987_976);
assert.deepEqual(grok47.totalCost, { usd: 42.40, attemptCount: 20 });
assert.equal(grok47.totalAttempts, 20);
assert.equal(grok47.buildCount, 15);

const fable52 = getModelBenchmarkProfile("anthropic_claude_fable_5_2");
assert.ok(fable52, "Claude Fable 5.2 should have verified benchmark details");
assert.deepEqual(fable52.parameters, [
  { label: "Thinking", value: "Adaptive" },
  { label: "Reasoning effort", value: "Max" },
  { label: "Sampling", value: "Provider default" },
]);
assert.deepEqual(fable52.outputCap, { kind: "exact", tokens: 128_000 });
assert.equal(fable52.taskBudget, "128,000 tokens");
assert.deepEqual(fable52.averageInference, { milliseconds: 774_919 });
assert.equal(fable52.averageJsonSizeBytes, 43_778_882);
assert.deepEqual(fable52.totalCost, { usd: 38.08, attemptCount: 15 });
assert.equal(fable52.totalAttempts, 15);
assert.equal(fable52.buildCount, 15);

const haiku55 = getModelBenchmarkProfile("anthropic_claude_haiku_5_5");
assert.ok(haiku55, "Claude Haiku 5.5 should have verified benchmark details");
assert.deepEqual(haiku55.parameters, [
  { label: "Thinking", value: "Adaptive" },
  { label: "Reasoning effort", value: "Max" },
  { label: "Sampling", value: "Provider default" },
]);
assert.deepEqual(haiku55.outputCap, { kind: "exact", tokens: 128_000 });
assert.equal(haiku55.taskBudget, "128,000 tokens");
assert.deepEqual(haiku55.averageInference, { milliseconds: 301_862 });
assert.equal(haiku55.averageJsonSizeBytes, 14_095_685);
assert.deepEqual(haiku55.totalCost, { usd: 0.54, attemptCount: 20 });
assert.equal(haiku55.totalAttempts, 20);
assert.equal(haiku55.buildCount, 15);

const kimiK31Pro = getModelBenchmarkProfile("moonshot_kimi_k3_1_pro");
assert.ok(kimiK31Pro, "Kimi K3.1 Pro should have verified benchmark details");
assert.deepEqual(kimiK31Pro.parameters, [
  { label: "Reasoning effort", value: "Max" },
  { label: "Structured output", value: "Strict" },
]);
assert.deepEqual(kimiK31Pro.outputCap, { kind: "exact", tokens: 1_000_000 });
assert.deepEqual(kimiK31Pro.averageInference, { milliseconds: 661_654 });
assert.equal(kimiK31Pro.averageJsonSizeBytes, 39_964_193);
assert.deepEqual(kimiK31Pro.totalCost, { usd: 6.24, attemptCount: 16 });
assert.equal(kimiK31Pro.totalAttempts, 16);
assert.equal(kimiK31Pro.buildCount, 15);

const helium = getModelBenchmarkProfile("gemini_helium");
assert.ok(helium);
assert.deepEqual(helium.parameters, [
  { label: "Thinking level", value: "XHigh" },
  { label: "Sampling", value: "Provider default" },
]);
assert.deepEqual(helium.outputCap, { kind: "exact", tokens: 1_048_576 });
assert.deepEqual(helium.averageInference, { milliseconds: 239_019 });
assert.equal(helium.averageJsonSizeBytes, 32_048_898);
assert.deepEqual(helium.totalCost, { usd: 7.25, attemptCount: 23 });
assert.equal(helium.totalAttempts, 23);
assert.equal(helium.buildCount, 15);

const neon = getModelBenchmarkProfile("gemini_4_neon");
assert.ok(neon, "Gemini 4 Neon should have verified benchmark details");
assert.deepEqual(neon.parameters, [
  { label: "Thinking level", value: "XHigh" },
  { label: "Sampling", value: "Provider default" },
]);
assert.deepEqual(neon.outputCap, { kind: "exact", tokens: 1_048_576 });
assert.deepEqual(neon.averageInference, { milliseconds: 479_585 });
assert.equal(neon.averageJsonSizeBytes, 19_483_540);
assert.deepEqual(neon.totalCost, { usd: 3.9, attemptCount: 18 });
assert.equal(neon.totalAttempts, 18);
assert.equal(neon.buildCount, 15);

const hydrogen = getModelBenchmarkProfile("gemini_4_hydrogen");
assert.ok(hydrogen, "Gemini 4 Hydrogen should have verified benchmark details");
assert.deepEqual(hydrogen.parameters, [
  { label: "Thinking level", value: "XHigh" },
  { label: "Sampling", value: "Provider default" },
]);
assert.deepEqual(hydrogen.outputCap, { kind: "exact", tokens: 1_048_576 });
assert.deepEqual(hydrogen.averageInference, { milliseconds: 301_243 });
assert.equal(hydrogen.averageJsonSizeBytes, 50_319_253);
assert.deepEqual(hydrogen.totalCost, { usd: 6.96, attemptCount: 21 });
assert.equal(hydrogen.totalAttempts, 21);
assert.equal(hydrogen.buildCount, 15);

const carbon = getModelBenchmarkProfile("gemini_4_carbon");
assert.ok(carbon, "Gemini 4 Carbon should have verified benchmark details");
assert.deepEqual(carbon.parameters, [
  { label: "Thinking level", value: "High" },
  { label: "Sampling", value: "Provider default" },
]);
assert.deepEqual(carbon.outputCap, { kind: "exact", tokens: 1_048_576 });
assert.deepEqual(carbon.averageInference, { milliseconds: 960_925 });
assert.equal(carbon.averageJsonSizeBytes, 43_303_551);
assert.deepEqual(carbon.totalCost, { usd: 11.65, attemptCount: 25 });
assert.equal(carbon.totalAttempts, 25);
assert.equal(carbon.buildCount, 15);

const gpt56 = getModelBenchmarkProfile("openai_gpt_5_6_sol");
assert.ok(gpt56, "GPT 5.6 Sol Pro should have verified benchmark details");
assert.deepEqual(gpt56.parameters, [
  { label: "Reasoning mode", value: "Pro" },
  { label: "Reasoning effort", value: "Max" },
  { label: "Text verbosity", value: "High" },
]);
assert.deepEqual(gpt56.outputCap, { kind: "exact", tokens: 128_000 });
assert.equal(gpt56.sourceRelease, "3.9.0");
assert.deepEqual(gpt56.averageInference, { milliseconds: 1_516_200 });
assert.ok(
  Number.isInteger(gpt56.averageJsonSizeBytes) && (gpt56.averageJsonSizeBytes ?? 0) > 0,
  "GPT 5.6 Sol Pro should use the generated exact JSON-size aggregate",
);
assert.deepEqual(gpt56.totalCost, { usd: 710.82 });
assert.equal(gpt56.buildCount, 15);
assert.equal(getAverageBenchmarkCostPerBuildUsd("openai_gpt_5_6_sol"), 710.82 / 15);
assert.equal(getAverageBenchmarkCostPerBuildUsd("openai_gpt_5_4"), null);
assert.equal(getAverageBenchmarkInferenceTimeMs("openai_gpt_5_6_sol"), 1_516_200);
assert.equal(getAverageBenchmarkInferenceTimeMs("openai_gpt_4_5_web_harness"), null);

assert.equal(
  resolveBenchmarkOutputCap("openai_gpt_5_6_sol", {
    expectedBuildCount: 15,
    finalizedBuildCount: 15,
    inferenceSampleCount: 15,
    configurationSampleCount: 0,
    configurationIsConsistent: false,
  }).kind,
  "exact",
  "complete historical timing without cap telemetry should keep GPT 5.6's known cap",
);
assert.deepEqual(
  resolveBenchmarkOutputCap("openai_gpt_5_6_sol", {
    expectedBuildCount: 15,
    finalizedBuildCount: 15,
    inferenceSampleCount: 15,
    configurationSampleCount: 15,
    configurationIsConsistent: false,
    outputCapSampleCount: 0,
    outputCapIsConsistent: false,
  }),
  { kind: "unavailable", reason: "accepted-cap-unrecorded" },
  "complete current configuration telemetry should not masquerade as a pre-tracking cap",
);
assert.deepEqual(
  resolveBenchmarkOutputCap("openai_gpt_5_6_sol", {
    expectedBuildCount: 15,
    finalizedBuildCount: 15,
    inferenceSampleCount: 15,
    configurationSampleCount: 15,
    configurationIsConsistent: false,
    outputCapSampleCount: 15,
    outputCapIsConsistent: true,
    outputCapTokens: 64_000,
  }),
  { kind: "exact", tokens: 64_000 },
  "one consistent accepted cap should replace history despite other configuration differences",
);
assert.deepEqual(
  resolveBenchmarkOutputCap("openai_gpt_5_6_sol", {
    expectedBuildCount: 15,
    finalizedBuildCount: 15,
    inferenceSampleCount: 15,
    configurationSampleCount: 15,
    configurationIsConsistent: false,
    outputCapSampleCount: 15,
    outputCapIsConsistent: false,
  }),
  { kind: "unavailable", reason: "varied-across-builds" },
  "a complete mixed-cap cohort should not fall back to a single historical cap",
);

const identifiedGeneratedMetrics: GeneratedModelBenchmarkMetrics = {
  expectedBuildCount: 15,
  finalizedBuildCount: 15,
  promptCohortId: promptCohortId(),
  inferenceSampleCount: 15,
  completedAttemptTrackingJobCount: 15,
  completedAttemptCount: 20,
  averageInferenceMs: 100,
  averageJsonSizeBytes: 200,
  outputCapSampleCount: 15,
  outputCapIsConsistent: true,
  outputCapTokens: 64_000,
};
assert.equal(
  BENCHMARK_PROMPT_COHORT_ID,
  promptCohortId(),
  "the browser-safe prompt cohort identity should match the canonical prompt hash",
);
assert.equal(
  resolveCurrentGeneratedBenchmarkMetrics(identifiedGeneratedMetrics),
  identifiedGeneratedMetrics,
  "the current identified prompt cohort should remain available",
);
assert.equal(
  resolveCurrentGeneratedBenchmarkMetrics({
    ...identifiedGeneratedMetrics,
    promptCohortId: "prompts-v1:stale",
  }),
  undefined,
  "a stale identified prompt cohort should hide all generated metrics",
);
const legacyGeneratedMetrics = { ...identifiedGeneratedMetrics };
delete legacyGeneratedMetrics.promptCohortId;
assert.equal(
  resolveCurrentGeneratedBenchmarkMetrics(legacyGeneratedMetrics),
  legacyGeneratedMetrics,
  "legacy generated metrics without a cohort identity should retain count-based behavior",
);
assert.deepEqual(
  resolveBenchmarkOutputCap("openai_gpt_5_6_sol", {
    ...identifiedGeneratedMetrics,
    promptCohortId: "prompts-v1:stale",
  }),
  { kind: "exact", tokens: 128_000 },
  "a stale identified cohort should not publish its generated output cap",
);

const gemini36Flash = getModelBenchmarkProfile("gemini_3_6_flash");
assert.equal(gemini36Flash?.sourceRelease, "3.10.0");
assert.deepEqual(gemini36Flash?.averageInference, { milliseconds: 101_900 });
assert.deepEqual(gemini36Flash?.totalCost, { usd: 3.22 });
assert.equal(gemini36Flash?.buildCount, 15);

const gemini38Flash = getModelBenchmarkProfile("gemini_3_8_flash");
assert.deepEqual(gemini38Flash?.totalCost, { usd: 1.18, attemptCount: 20 });

const gemini37Flash = getModelBenchmarkProfile("gemini_3_7_flash");
assert.ok(gemini37Flash, "Gemini 3.7 Flash should have verified benchmark details");
assert.deepEqual(gemini37Flash.parameters, [
  { label: "Thinking level", value: "High" },
  { label: "Sampling", value: "Provider default" },
]);
assert.deepEqual(gemini37Flash.outputCap, { kind: "exact", tokens: 65_536 });
assert.deepEqual(gemini37Flash.averageInference, { milliseconds: 65_219 });
assert.equal(gemini37Flash.averageJsonSizeBytes, 51_459_756);
assert.deepEqual(gemini37Flash.totalCost, { usd: 1.46, attemptCount: 19 });
assert.equal(gemini37Flash.totalAttempts, 19);
assert.equal(gemini37Flash.buildCount, 15);

const gemini35FlashLite = getModelBenchmarkProfile("gemini_3_5_flash_lite");
assert.equal(gemini35FlashLite?.sourceRelease, "3.10.0");
assert.deepEqual(gemini35FlashLite?.averageInference, { milliseconds: 25_700 });
assert.deepEqual(gemini35FlashLite?.totalCost, { usd: 0.38 });
assert.equal(gemini35FlashLite?.buildCount, 15);

const gemini30Flash = getModelBenchmarkProfile("gemini_3_0_flash");
assert.deepEqual(gemini30Flash?.outputCap, { kind: "exact", tokens: 65_536 });

const fable51 = getModelBenchmarkProfile("anthropic_claude_fable_5_1");
assert.deepEqual(fable51?.totalCost, { usd: 147.55, attemptCount: 23 });

const fable5 = getModelBenchmarkProfile("anthropic_claude_fable_5");
assert.deepEqual(fable5?.averageInference, { milliseconds: 1_084_400 });
assert.deepEqual(fable5?.totalCost, { usd: 54.93 });
assert.equal(fable5?.buildCount, 15);

const opus48 = getModelBenchmarkProfile("anthropic_claude_4_8_opus");
assert.deepEqual(opus48?.averageInference, { milliseconds: 1_487_900 });
assert.deepEqual(opus48?.totalCost, { usd: 41.52 });
assert.equal(opus48?.buildCount, 15);

const opus5 = getModelBenchmarkProfile("anthropic_claude_opus_5");
assert.equal(opus5?.sourceRelease, "3.11.0");
assert.deepEqual(opus5?.outputCap, { kind: "exact", tokens: 128_000 });
assert.deepEqual(opus5?.averageInference, { milliseconds: 1_930_169 });
assert.equal(opus5?.averageJsonSizeBytes, 95_421_017);
assert.deepEqual(opus5?.totalCost, { usd: 89.97, attemptCount: 37 });
assert.equal(opus5?.totalAttempts, 37);
assert.equal(opus5?.buildCount, 15);

const gpt55 = getModelBenchmarkProfile("openai_gpt_5_5");
assert.deepEqual(gpt55?.averageInference, { milliseconds: 624_000 });
assert.deepEqual(gpt55?.totalCost, { usd: 19.98 });

const gpt55Pro = getModelBenchmarkProfile("openai_gpt_5_5_pro");
assert.deepEqual(gpt55Pro?.averageInference, { milliseconds: 1_283_300 });
assert.deepEqual(gpt55Pro?.totalCost, { usd: 223.9 });

const gpt54Pro = getModelBenchmarkProfile("openai_gpt_5_4_pro");
assert.deepEqual(gpt54Pro?.parameters, [
  { label: "Reasoning effort", value: "XHigh" },
  { label: "Text verbosity", value: "High" },
]);
assert.deepEqual(gpt54Pro?.outputCap, { kind: "exact", tokens: 128_000 });
assert.deepEqual(gpt54Pro?.averageInference, { milliseconds: 3_360_000 });
assert.deepEqual(gpt54Pro?.totalCost, { usd: 435 });

const gpt54 = getModelBenchmarkProfile("openai_gpt_5_4");
assert.equal(gpt54?.averageInference, undefined);
assert.equal(gpt54?.totalCost, undefined);

const gpt53Codex = getModelBenchmarkProfile("openai_gpt_5_3_codex");
assert.deepEqual(gpt53Codex?.parameters, [
  { label: "Reasoning effort", value: "XHigh" },
]);
assert.deepEqual(gpt53Codex?.outputCap, { kind: "exact", tokens: 128_000 });
assert.equal(gpt53Codex?.averageInference, undefined);
assert.equal(gpt53Codex?.totalCost, undefined);

const grok420 = getModelBenchmarkProfile("xai_grok_4_20");
assert.deepEqual(grok420?.averageInference, { milliseconds: 149_000 });

const opus47 = getModelBenchmarkProfile("anthropic_claude_4_7_opus");
assert.deepEqual(opus47?.averageInference, {
  milliseconds: 2_600_000,
});
assert.equal(opus47?.totalCost, undefined);

const opus46 = getModelBenchmarkProfile("anthropic_claude_4_6_opus");
assert.equal(opus46?.averageInference, undefined);
assert.equal(opus46?.totalCost, undefined);

const kimi26 = getModelBenchmarkProfile("moonshot_kimi_k2_6");
assert.equal(kimi26?.averageInference, undefined);
assert.deepEqual(kimi26?.totalCost, { usd: 2.35 });

const glm51 = getModelBenchmarkProfile("zai_glm_5_1");
assert.deepEqual(
  glm51?.averageInference,
  { milliseconds: 1_046_000 },
  "GLM 5.1's reported 17m 26s is exact",
);

assert.equal(
  getModelBenchmarkProfile("moonshot_kimi_k3")?.sourceRelease,
  "3.10.0",
  "release workflow state should not appear in user-facing version metadata",
);

const museSpark13 = getModelBenchmarkProfile("meta_muse_spark_1_3");
assert.deepEqual(museSpark13?.parameters, [
  { label: "Reasoning effort", value: "XHigh" },
]);
assert.deepEqual(
  museSpark13?.outputCap,
  { kind: "exact", tokens: 131_072 },
);
assert.equal(museSpark13?.sourceRelease, undefined);
assert.deepEqual(museSpark13?.averageInference, { milliseconds: 336_363 });
assert.equal(museSpark13?.averageJsonSizeBytes, 31_467_747);
assert.deepEqual(museSpark13?.totalCost, { usd: 6.57, attemptCount: 28 });
assert.equal(museSpark13?.totalAttempts, 28);
assert.equal(museSpark13?.buildCount, 15);

const museSpark12 = getModelBenchmarkProfile("meta_muse_spark_1_2");
assert.deepEqual(museSpark12?.parameters, [
  { label: "Reasoning effort", value: "XHigh" },
]);
assert.deepEqual(
  museSpark12?.outputCap,
  { kind: "exact", tokens: 131_072 },
);
assert.equal(museSpark12?.sourceRelease, undefined);
assert.deepEqual(museSpark12?.averageInference, { milliseconds: 237_533 });
assert.equal(museSpark12?.averageJsonSizeBytes, 15_042_435);
assert.deepEqual(museSpark12?.totalCost, { usd: 2.61, attemptCount: 17 });
assert.equal(museSpark12?.totalAttempts, 17);
assert.equal(museSpark12?.buildCount, 15);

const gpt45WebHarness = getModelBenchmarkProfile("openai_gpt_4_5_web_harness");
assert.deepEqual(gpt45WebHarness?.parameters, [
  { label: "Source", value: "ChatGPT web harness" },
]);
assert.equal(
  gpt45WebHarness?.note,
  "Imported from the web harness; not directly comparable to API-generated runs.",
);

assert.equal(
  resolveModelDisplayName("openai_gpt_5_6_sol", "stale database label"),
  "GPT 5.6 Sol Pro",
  "public responses should prefer the canonical catalog label",
);
assert.equal(
  resolveModelDisplayName("unknown_model", "Imported model"),
  "Imported model",
  "unknown persisted models should keep their database label",
);

const reconstructedExactOutputCaps = {
  openai_gpt_4_1: 32_768,
  openai_gpt_4o: 16_384,
  anthropic_claude_4_5_sonnet: 32_768,
  qwen_qwen3_max_thinking: 32_768,
  qwen_qwen3_5_397b_a17b: 32_768,
  gemini_3_1_pro: 65_536,
  gemini_2_5_pro: 65_536,
  gemma_4_31b: 32_768,
  moonshot_kimi_k2: 65_536,
  zai_glm_4_7: 65_536,
  minimax_m2_5: 131_072,
} as const;

const qwen38 = getModelBenchmarkProfile("qwen_qwen3_8_max");
assert.deepEqual(qwen38?.parameters, [
  { label: "Reasoning effort", value: "XHigh" },
]);
assert.equal(qwen38?.sourceRelease, "3.12.0");
assert.deepEqual(qwen38?.averageInference, { milliseconds: 1_463_039 });
assert.equal(qwen38?.averageJsonSizeBytes, 15_361_898);
assert.deepEqual(qwen38?.totalCost, { usd: 11.53, attemptCount: 40 });
assert.equal(qwen38?.totalAttempts, 40);
assert.deepEqual(
  qwen38?.outputCap,
  { kind: "unavailable", reason: "predates-tracking" },
  "Qwen 3.8 Max should not publish an accepted benchmark cap before generation",
);

for (const [modelKey, tokens] of Object.entries(reconstructedExactOutputCaps)) {
  assert.deepEqual(
    HISTORICAL_BENCHMARK_OUTPUT_CAPS[
      modelKey as keyof typeof reconstructedExactOutputCaps
    ],
    { kind: "exact", tokens },
    `${modelKey} should expose its reconstructed accepted cap`,
  );
}
assert.deepEqual(
  HISTORICAL_BENCHMARK_OUTPUT_CAPS.anthropic_claude_4_5_opus,
  { kind: "variants", tokens: [8_192, 32_768] },
);
assert.deepEqual(
  HISTORICAL_BENCHMARK_OUTPUT_CAPS.anthropic_claude_4_6_sonnet,
  { kind: "variants", tokens: [32_768, 64_000] },
);
assert.deepEqual(
  HISTORICAL_BENCHMARK_OUTPUT_CAPS.moonshot_kimi_k2_5,
  { kind: "unavailable", reason: "accepted-cap-unrecorded" },
);
assert.deepEqual(
  HISTORICAL_BENCHMARK_OUTPUT_CAPS.meta_llama_4_maverick,
  { kind: "unavailable", reason: "accepted-cap-unrecorded" },
);

const catalogKeys = MODEL_CATALOG.map((model) => model.key);
const gpt6Luna = getModelBenchmarkProfile("openai_gpt_6_luna");
assert.ok(gpt6Luna);
assert.deepEqual(gpt6Luna.parameters, gpt6Sol.parameters);
assert.deepEqual(gpt6Luna.totalCost, { usd: 0.50, attemptCount: 33 });
assert.deepEqual(gpt6Luna.outputCap, { kind: "exact", tokens: 128_000 });
assert.deepEqual(gpt6Luna.averageInference, { milliseconds: 1_274_578 });
assert.equal(gpt6Luna.averageJsonSizeBytes, 25_949_793);
assert.equal(gpt6Luna.totalAttempts, 33);
assert.equal(gpt6Luna.buildCount, 15);
assert.equal(gpt6Luna.sourceRelease, undefined);
assert.equal(
  new Set(catalogKeys).size,
  catalogKeys.length,
  "model catalog keys should be unique",
);
assert.deepEqual(
  Object.keys(MODEL_BENCHMARK_PROFILES).sort(),
  [...catalogKeys].sort(),
  "every catalog model should have exactly one benchmark profile",
);

for (const model of MODEL_CATALOG) {
  const profile = getModelBenchmarkProfile(model.key);
  assert.ok(profile, `${model.key} should have benchmark details`);
  assert.ok(profile.parameters.length > 0, `${model.key} should have run parameters`);

  const labels = profile.parameters.map((parameter) => {
    assert.ok(parameter.label.trim(), `${model.key} parameter labels should not be blank`);
    assert.ok(parameter.value.trim(), `${model.key} parameter values should not be blank`);
    return parameter.label;
  });
  assert.equal(
    new Set(labels).size,
    labels.length,
    `${model.key} parameter labels should be unique`,
  );
  assert.ok(
    labels.every(
      (label) =>
        !/requested output|accepted output|combined reasoning\/output|completion ceiling|output cap/i.test(
          label,
        ),
    ),
    `${model.key} should keep the normalized output cap outside free-form parameters`,
  );
  if (profile.outputCap.kind === "exact") {
    assert.ok(
      Number.isInteger(profile.outputCap.tokens) && profile.outputCap.tokens > 0,
      `${model.key} output cap should be a positive integer`,
    );
  } else if (profile.outputCap.kind === "variants") {
    assert.ok(
      profile.outputCap.tokens.length > 1 &&
        profile.outputCap.tokens.every(
          (tokens) => Number.isInteger(tokens) && tokens > 0,
        ),
      `${model.key} output cap variants should be positive integers`,
    );
  }
  if (profile.buildCount !== undefined) {
    assert.ok(
      Number.isInteger(profile.averageJsonSizeBytes) && (profile.averageJsonSizeBytes ?? 0) > 0,
      `${model.key} should have a generated average JSON size for its finalized cohort`,
    );
  }
}

assert.deepEqual(getModelBenchmarkProfile("gemini_3_1_pro")?.parameters, [
  { label: "Thinking level", value: "High" },
]);
assert.equal(
  Boolean(
    getModelBenchmarkProfile("openai_gpt_5_4")?.averageInference ||
      getModelBenchmarkProfile("openai_gpt_5_4")?.totalCost,
  ),
  false,
  "removed non-exact GPT 5.4 statistics should remain untracked",
);
assert.equal(
  Boolean(gpt45WebHarness?.averageInference || gpt45WebHarness?.totalCost),
  false,
  "the web-harness profile should keep all benchmark statistics untracked",
);

console.log("model benchmark profile checks passed");

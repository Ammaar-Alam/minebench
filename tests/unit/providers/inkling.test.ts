import assert from "node:assert/strict";
import { runGeneration, runProviderConfigTest } from "../../helpers/providerConfigHarness";

runProviderConfigTest("Inkling 2 Mini", {}, async (capture) => {
  const { requests } = await runGeneration(capture, {
    modelKey: "thinkingmachines_inkling_2_mini",
    providerKeys: { openrouter: "test-openrouter-key" },
  });
  const request = requests.find(({ url }) => url.includes("openrouter.test"))?.body;
  assert.ok(request);
  assert.equal(request.model, "thinkingmachines/inkling-2-mini");
  assert.equal(request.max_tokens, 65_536);
  assert.deepEqual(request.reasoning, { effort: "xhigh" });
});

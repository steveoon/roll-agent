import { test } from "node:test";
import assert from "node:assert/strict";
import { MODEL_CATALOG_SCHEMA_VERSION, modelCatalogDataSchema } from "./model-catalog.ts";
import { createDefaultModelCatalog } from "./model-catalog-default.ts";
import { MODEL_CATALOG_SNAPSHOT } from "./model-catalog-snapshot.ts";

test("bundled model catalog snapshot is valid and covers the default models and reasoning specs", () => {
  assert.doesNotThrow(() => modelCatalogDataSchema.parse(MODEL_CATALOG_SNAPSHOT));
  assert.equal(MODEL_CATALOG_SNAPSHOT.version, MODEL_CATALOG_SCHEMA_VERSION);
  const catalog = createDefaultModelCatalog();
  assert.equal(catalog.lookup("openai", "gpt-5.6-terra"), 922_000);
  assert.equal(catalog.lookup("openai", "gpt-5.5"), 922_000);
  assert.equal(catalog.lookup("google", "gemini-3.8-flash"), 1_048_576);
  assert.equal(catalog.lookup("qwen", "qwen3.8-max"), 1_000_000);
  assert.equal(catalog.lookup("qwen", "qwen4-max"), 1_000_000);
  assert.equal(catalog.lookup("xai", "grok-4.5"), 500_000);
  assert.equal(catalog.lookup("anthropic", "claude-sonnet-4-6"), 1_000_000);
  assert.equal(catalog.lookup("deepseek", "deepseek-v4-flash"), 1_048_576);

  const qwen4 = catalog.lookupEntry("qwen", "qwen4-max");
  assert.equal(qwen4?.reasoning, true);
  assert.ok(qwen4?.reasoningOptions?.some((option) => option.type === "budget_tokens"));
  assert.equal(catalog.lookupEntry("qwen", "qwen-max")?.reasoning, false);
  assert.deepEqual(catalog.lookupEntry("xai", "grok-4.20-0309-reasoning")?.reasoningOptions, []);
  assert.deepEqual(catalog.lookupEntry("openai", "gpt-5-pro")?.reasoningOptions, [
    { type: "effort", values: ["high"] },
  ]);
});

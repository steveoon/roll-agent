import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultModelCatalogCachePath,
  lookupCatalogContextWindow,
  lookupCatalogModelEntry,
  MODEL_CATALOG_PROVIDER_IDS,
  MODEL_CATALOG_REFRESH_RESULTS,
  MODEL_CATALOG_SCHEMA_VERSION,
  ModelCatalog,
  trimModelCatalog,
  type ModelCatalogData,
} from "./model-catalog.ts";

const DATA: ModelCatalogData = {
  fetchedAt: "2026-09-04T00:00:00.000Z",
  providers: {
    openai: {
      "gpt-5.6-terra": { context: 1_050_000, input: 922_000 },
      "gpt-5.5": { context: 1_050_000, input: 922_000 },
    },
    anthropic: { "claude-sonnet-4-6": { context: 1_000_000 } },
    google: { "gemini-3.8-flash": { context: 1_048_576 } },
    "alibaba-cn": { "qwen3.8-max": { context: 1_000_000 } },
    alibaba: { "qwen-plus": { context: 131_072 }, "qwen3.8-max": { context: 5 } },
  },
};

test("lookupCatalogContextWindow prefers input over context and maps roll provider names", () => {
  assert.equal(lookupCatalogContextWindow(DATA, "openai", "gpt-5.6-terra"), 922_000);
  assert.equal(lookupCatalogContextWindow(DATA, "google", "gemini-3.8-flash"), 1_048_576);
  assert.equal(lookupCatalogContextWindow(DATA, "qwen", "qwen3.8-max"), 1_000_000);
  assert.equal(lookupCatalogContextWindow(DATA, "qwen", "qwen-plus"), 131_072);
});

test("lookupCatalogContextWindow tolerates -latest and date suffixes", () => {
  assert.equal(
    lookupCatalogContextWindow(DATA, "anthropic", "claude-sonnet-4-6-latest"),
    1_000_000,
  );
  assert.equal(
    lookupCatalogContextWindow(DATA, "anthropic", "claude-sonnet-4-6-20260217"),
    1_000_000,
  );
  assert.equal(
    lookupCatalogContextWindow(DATA, "anthropic", "claude-sonnet-4-6-latest-20260217"),
    1_000_000,
  );
});

test("lookupCatalogContextWindow returns undefined for unknown provider or model", () => {
  assert.equal(lookupCatalogContextWindow(DATA, "openai", "gpt-9"), undefined);
  assert.equal(lookupCatalogContextWindow(DATA, "custom", "gpt-5.5"), undefined);
});

test("trimModelCatalog keeps only official providers and positive limits", () => {
  const raw = {
    openai: {
      models: {
        "gpt-5.5": { limit: { context: 1_050_000, input: 922_000, output: 128_000 }, cost: {} },
        "text-embedding-3": { limit: { context: 0 } },
        broken: { limit: { context: "big" } },
      },
    },
    "alibaba-cn": { models: { "qwen3.8-max": { limit: { context: 1_000_000 } } } },
    aihubmix: { models: { "gpt-5.5": { limit: { context: 1 } } } },
  };
  const trimmed = trimModelCatalog(raw, "2026-09-04T00:00:00.000Z");
  assert.deepEqual(Object.keys(trimmed.providers).sort(), ["alibaba-cn", "openai"]);
  assert.deepEqual(trimmed.providers.openai, {
    "gpt-5.5": { context: 1_050_000, input: 922_000 },
  });
  assert.equal(trimmed.fetchedAt, "2026-09-04T00:00:00.000Z");
  assert.throws(() => trimModelCatalog("nope", "2026-09-04T00:00:00.000Z"));
  assert.ok(MODEL_CATALOG_PROVIDER_IDS.includes("alibaba-cn"));
});

const SNAPSHOT: ModelCatalogData = {
  fetchedAt: "2026-09-01T00:00:00.000Z",
  providers: { openai: { "gpt-5.5": { context: 1_050_000, input: 922_000 } } },
};

function fakeFetch(body: unknown, status = 200): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
}

test("ModelCatalog falls back to the bundled snapshot without a cache path", () => {
  const catalog = new ModelCatalog({ snapshot: SNAPSHOT });
  assert.equal(catalog.lookup("openai", "gpt-5.5"), 922_000);
  assert.equal(catalog.data().fetchedAt, SNAPSHOT.fetchedAt);
});

test("ModelCatalog prefers a newer on-disk cache and ignores a corrupt one", () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-model-catalog-"));
  try {
    const cachePath = join(dir, "model-catalog.json");
    writeFileSync(
      cachePath,
      JSON.stringify({
        fetchedAt: "2026-09-03T00:00:00.000Z",
        providers: { openai: { "gpt-5.6-terra": { context: 1_050_000, input: 922_000 } } },
      }),
    );
    const fresh = new ModelCatalog({ snapshot: SNAPSHOT, cachePath });
    assert.equal(fresh.lookup("openai", "gpt-5.6-terra"), 922_000);
    assert.equal(fresh.lookup("openai", "gpt-5.5"), undefined);

    writeFileSync(cachePath, "{not json");
    const corrupt = new ModelCatalog({ snapshot: SNAPSHOT, cachePath });
    assert.equal(corrupt.lookup("openai", "gpt-5.5"), 922_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ModelCatalog ignores a future-dated cache and refreshes it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-model-catalog-"));
  try {
    const cachePath = join(dir, "model-catalog.json");
    writeFileSync(
      cachePath,
      JSON.stringify({
        fetchedAt: "9999-01-01T00:00:00.000Z",
        providers: { openai: { poisoned: { context: 999_999_999 } } },
      }),
    );
    let fetchCount = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({
          openai: { models: { "gpt-5.6-terra": { limit: { context: 1_050_000 } } } },
        }),
      );
    };
    const catalog = new ModelCatalog({
      snapshot: SNAPSHOT,
      cachePath,
      now: () => Date.parse("2026-09-04T00:00:00.000Z"),
      fetchImpl,
    });
    assert.equal(catalog.lookup("openai", "gpt-5.5"), 922_000);
    assert.equal(await catalog.refreshIfStale(), MODEL_CATALOG_REFRESH_RESULTS.refreshed);
    assert.equal(fetchCount, 1);
    assert.equal(catalog.lookup("openai", "poisoned"), undefined);
    assert.equal(catalog.lookup("openai", "gpt-5.6-terra"), 1_050_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ModelCatalog rejects an empty official refresh and preserves current data", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-model-catalog-"));
  try {
    const cachePath = join(dir, "model-catalog.json");
    const catalog = new ModelCatalog({
      snapshot: SNAPSHOT,
      cachePath,
      now: () => Date.parse("2026-09-04T00:00:00.000Z"),
      fetchImpl: fakeFetch({ unofficial: { models: { fake: { limit: { context: 123 } } } } }),
    });
    const before = catalog.data();
    assert.equal(await catalog.refreshIfStale(), MODEL_CATALOG_REFRESH_RESULTS.failed);
    assert.equal(catalog.data(), before);
    assert.equal(catalog.lookup("openai", "gpt-5.5"), 922_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ModelCatalog.refreshIfStale skips within ttl, refreshes when stale, and survives failures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-model-catalog-"));
  try {
    const cachePath = join(dir, "model-catalog.json");
    const dayMs = 24 * 60 * 60 * 1000;
    const now = Date.parse("2026-09-04T00:00:00.000Z");
    const raw = {
      openai: { models: { "gpt-5.6-terra": { limit: { context: 1_050_000, input: 922_000 } } } },
    };

    const withinTtl = new ModelCatalog({
      snapshot: { ...SNAPSHOT, fetchedAt: "2026-09-03T12:00:00.000Z" },
      cachePath,
      fetchImpl: fakeFetch(raw),
      now: () => now,
    });
    assert.equal(await withinTtl.refreshIfStale(), MODEL_CATALOG_REFRESH_RESULTS.skipped);

    const stale = new ModelCatalog({
      snapshot: SNAPSHOT,
      cachePath,
      ttlMs: dayMs,
      fetchImpl: fakeFetch(raw),
      now: () => now,
    });
    assert.equal(await stale.refreshIfStale(), MODEL_CATALOG_REFRESH_RESULTS.refreshed);
    assert.equal(stale.lookup("openai", "gpt-5.6-terra"), 922_000);
    const written = JSON.parse(readFileSync(cachePath, "utf8")) as ModelCatalogData;
    assert.equal(written.fetchedAt, new Date(now).toISOString());

    const failing = new ModelCatalog({
      snapshot: SNAPSHOT,
      cachePath: join(dir, "other.json"),
      fetchImpl: fakeFetch({ error: true }, 500),
      now: () => now,
    });
    assert.equal(await failing.refreshIfStale(), MODEL_CATALOG_REFRESH_RESULTS.failed);
    assert.equal(failing.lookup("openai", "gpt-5.5"), 922_000);

    const noCache = new ModelCatalog({
      snapshot: SNAPSHOT,
      fetchImpl: fakeFetch(raw),
      now: () => now,
    });
    assert.equal(await noCache.refreshIfStale(), MODEL_CATALOG_REFRESH_RESULTS.skipped);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ModelCatalog cancels background refresh on shutdown without writing a cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-model-catalog-abort-"));
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  let receivedSignal: AbortSignal | undefined;
  const cachePath = join(dir, "catalog.json");
  const catalog = new ModelCatalog({
    snapshot: SNAPSHOT,
    cachePath,
    ttlMs: 0,
    now: () => Date.parse("2030-01-01T00:00:00Z"),
    fetchImpl: async (_input, init) => {
      receivedSignal = init?.signal ?? undefined;
      assert.ok(receivedSignal);
      started.resolve();
      return await new Promise<Response>((_resolve, reject) => {
        receivedSignal?.addEventListener("abort", () => reject(receivedSignal?.reason), {
          once: true,
        });
      });
    },
  });
  try {
    const refreshing = catalog.refreshIfStale(controller.signal);
    await started.promise;
    controller.abort(new Error("chat exited"));
    assert.equal(await refreshing, MODEL_CATALOG_REFRESH_RESULTS.failed);
    assert.equal(receivedSignal?.aborted, true);
    assert.equal(existsSync(cachePath), false);
    assert.equal(
      await catalog.refreshIfStale(controller.signal),
      MODEL_CATALOG_REFRESH_RESULTS.skipped,
    );
  } finally {
    controller.abort();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("defaultModelCatalogCachePath lives under ~/.roll-agent/cache", () => {
  assert.match(defaultModelCatalogCachePath(), /\.roll-agent[\\/]cache[\\/]model-catalog\.json$/u);
});

test("trimModelCatalog preserves reasoning metadata and ignores unknown reasoning option types safely", () => {
  const raw = {
    "alibaba-cn": {
      models: {
        "qwen4-max": {
          limit: { context: 1_000_000 },
          reasoning: true,
          reasoning_options: [
            { type: "effort", values: ["none", "low", "high", "xhigh"] },
            { type: "budget_tokens", min: 1, max: 262_144 },
            { type: "future_control", mode: "adaptive" },
          ],
        },
        "qwen-max": {
          limit: { context: 32_768 },
          reasoning: false,
        },
      },
    },
    xai: {
      models: {
        "grok-fixed": {
          limit: { context: 1_000_000 },
          reasoning: true,
          reasoning_options: [],
        },
        "grok-future": {
          limit: { context: 1_000_000 },
          reasoning: true,
          reasoning_options: [{ type: "future_only", value: 1 }],
        },
      },
    },
  };

  const trimmed = trimModelCatalog(raw, "2026-12-01T00:00:00.000Z");
  assert.equal(trimmed.version, MODEL_CATALOG_SCHEMA_VERSION);
  assert.deepEqual(trimmed.providers["alibaba-cn"]?.["qwen4-max"], {
    context: 1_000_000,
    reasoning: true,
    reasoningOptions: [
      { type: "effort", values: ["none", "low", "high", "xhigh"] },
      { type: "budget_tokens", min: 1, max: 262_144 },
    ],
  });
  assert.deepEqual(trimmed.providers["alibaba-cn"]?.["qwen-max"], {
    context: 32_768,
    reasoning: false,
  });
  assert.deepEqual(trimmed.providers.xai?.["grok-fixed"], {
    context: 1_000_000,
    reasoning: true,
    reasoningOptions: [],
  });
  assert.deepEqual(trimmed.providers.xai?.["grok-future"], {
    context: 1_000_000,
    reasoning: true,
  });
});

test("lookupCatalogModelEntry normalizes case, Google resource prefixes and valid ISO dates", () => {
  const data: ModelCatalogData = {
    version: MODEL_CATALOG_SCHEMA_VERSION,
    fetchedAt: "2026-12-01T00:00:00.000Z",
    providers: {
      openai: {
        "gpt-5.4": {
          context: 1_050_000,
          input: 922_000,
          reasoning: true,
          reasoningOptions: [{ type: "effort", values: ["none", "low", "medium", "high"] }],
        },
      },
      google: {
        "gemini-4-neon": {
          context: 1_048_576,
          reasoning: true,
          reasoningOptions: [{ type: "effort", values: ["low", "medium", "high", "xhigh"] }],
        },
      },
      "alibaba-cn": {
        "qwen4-max": {
          context: 1_000_000,
          reasoning: true,
          reasoningOptions: [
            { type: "effort", values: ["none", "low", "high", "xhigh"] },
            { type: "budget_tokens", min: 1, max: 262_144 },
          ],
        },
      },
    },
  };

  assert.equal(lookupCatalogModelEntry(data, "openai", " GPT-5.4-2026-03-05 ")?.context, 1_050_000);
  assert.equal(lookupCatalogModelEntry(data, "openai", "gpt-5.4-2026-02-30"), undefined);
  assert.equal(lookupCatalogModelEntry(data, "openai", "gpt-5.4-2026-13-01"), undefined);
  assert.equal(
    lookupCatalogModelEntry(
      data,
      "google",
      "projects/demo-prod/locations/global/publishers/google/models/gemini-4-neon",
    )?.reasoning,
    true,
  );
  assert.equal(lookupCatalogModelEntry(data, "google", "google.gemini-4-neon")?.reasoning, true);
  assert.equal(lookupCatalogModelEntry(data, "qwen", "Qwen4-Max-2026-11-16")?.reasoning, true);
});

test("ModelCatalog rejects outdated v1 disk cache in favor of v2 snapshot and forces refresh", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-model-catalog-v1-upgrade-"));
  try {
    const cachePath = join(dir, "model-catalog.json");
    const v2Snapshot: ModelCatalogData = {
      version: MODEL_CATALOG_SCHEMA_VERSION,
      fetchedAt: "2026-12-01T00:00:00.000Z",
      providers: {
        "alibaba-cn": {
          "qwen4-max": {
            context: 1_000_000,
            reasoning: true,
            reasoningOptions: [{ type: "toggle" }, { type: "budget_tokens", max: 262_144 }],
          },
        },
      },
    };
    // Simulate a fresher v1 disk cache lacking reasoning metadata.
    writeFileSync(
      cachePath,
      JSON.stringify({
        fetchedAt: "2026-12-01T03:00:00.000Z",
        providers: {
          "alibaba-cn": {
            "qwen4-max": { context: 1_000_000 },
          },
        },
      }),
    );

    let fetchCount = 0;
    const catalog = new ModelCatalog({
      snapshot: v2Snapshot,
      cachePath,
      now: () => Date.parse("2026-12-01T04:00:00.000Z"),
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response(
          JSON.stringify({
            "alibaba-cn": {
              models: {
                "qwen4-max": {
                  limit: { context: 1_000_000 },
                  reasoning: true,
                  reasoning_options: [
                    { type: "effort", values: ["none", "low", "high", "xhigh"] },
                    { type: "budget_tokens", min: 1, max: 262_144 },
                  ],
                },
              },
            },
          }),
        );
      },
    });

    // Startup immediately falls back to v2 snapshot instead of using schema-outdated v1 cache.
    assert.equal(catalog.lookupEntry("qwen", "qwen4-max")?.reasoning, true);
    // Background refresh upgrades the outdated v1 cache even within the 24h TTL.
    assert.equal(await catalog.refreshIfStale(), MODEL_CATALOG_REFRESH_RESULTS.refreshed);
    assert.equal(fetchCount, 1);
    const upgraded = JSON.parse(readFileSync(cachePath, "utf8")) as ModelCatalogData;
    assert.equal(upgraded.version, MODEL_CATALOG_SCHEMA_VERSION);
    assert.equal(upgraded.providers["alibaba-cn"]?.["qwen4-max"]?.reasoning, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ModelCatalog adopts fresh v2 disk cache written by another process without redundant fetch and cleans up temp files on write failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-model-catalog-multiprocess-"));
  try {
    const cachePath = join(dir, "model-catalog.json");
    const staleSnapshot: ModelCatalogData = {
      version: MODEL_CATALOG_SCHEMA_VERSION,
      fetchedAt: "2026-11-01T00:00:00.000Z",
      providers: {
        "alibaba-cn": {
          "qwen4-max": {
            context: 1_000_000,
            reasoning: true,
            reasoningOptions: [{ type: "toggle" }],
          },
        },
      },
    };

    let fetchCount = 0;
    const catalog = new ModelCatalog({
      snapshot: staleSnapshot,
      cachePath,
      now: () => Date.parse("2026-12-01T04:00:00.000Z"),
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response(JSON.stringify({}));
      },
    });

    // Simulate another process (e.g. concurrent `roll chat` / `roll runtime serve`) refreshing the shared cache file.
    const peerData: ModelCatalogData = {
      version: MODEL_CATALOG_SCHEMA_VERSION,
      fetchedAt: "2026-12-01T03:30:00.000Z",
      providers: {
        "alibaba-cn": {
          "qwen5-max": {
            context: 2_000_000,
            reasoning: true,
            reasoningOptions: [{ type: "effort", values: ["none", "low", "high"] }],
          },
        },
      },
    };
    writeFileSync(cachePath, JSON.stringify(peerData));

    assert.equal(await catalog.refreshIfStale(), MODEL_CATALOG_REFRESH_RESULTS.skipped);
    assert.equal(fetchCount, 0);
    assert.equal(catalog.lookupEntry("qwen", "qwen5-max")?.context, 2_000_000);

    // Simulate rename failure (target path occupied by a directory) and verify unique `.tmp` cleanup.
    const blockedDir = join(dir, "blocked");
    const blockedCachePath = join(blockedDir, "model-catalog.json");
    mkdirSync(blockedCachePath, { recursive: true });
    const unwritableCatalog = new ModelCatalog({
      snapshot: staleSnapshot,
      cachePath: blockedCachePath,
      ttlMs: 0,
      now: () => Date.parse("2026-12-01T04:00:00.000Z"),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            "alibaba-cn": {
              models: {
                "qwen5-max": {
                  limit: { context: 2_000_000 },
                  reasoning: true,
                },
              },
            },
          }),
        ),
    });

    assert.equal(await unwritableCatalog.refreshIfStale(), MODEL_CATALOG_REFRESH_RESULTS.failed);
    assert.equal(unwritableCatalog.lookupEntry("qwen", "qwen4-max")?.context, 1_000_000);
    assert.deepEqual(readdirSync(blockedDir), ["model-catalog.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

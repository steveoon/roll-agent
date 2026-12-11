import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CONFIG } from "../config/defaults.ts";
import { listLlmModelChoices } from "./model-choices.ts";
import {
  discoverLmStudioInstances,
  isLoopbackLmStudioBaseUrl,
  LM_STUDIO_DISCOVERY_ERROR_CODES,
  LmStudioDiscoveryError,
  normalizeLmStudioBaseUrl,
  prepareLmStudioRuntime,
} from "./lmstudio.ts";
import {
  resolveChatOrSamplingProviderOptions,
  resolveLLMCall,
  resolveThreadEffortCapability,
  validateStructuredOutputThinkingLevel,
} from "./providers.ts";
import { apiSamplingThinkingLevel } from "./thinking-levels.ts";
import * as runtime from "@roll-agent/runtime";
import { MockLanguageModelV4 } from "ai/test";
import { resolveInteractiveChatLlm } from "../runtime-host/chatgpt-resolution.ts";
import { createHostModelCatalog } from "../runtime-host/host-model-catalog.ts";
import { createRuntimeModelConfig } from "../runtime-host/runtime-model-config.ts";
import { createThreadModelHost } from "../runtime-host/thread-model-host.ts";

const baseURL = "http://127.0.0.1:1234/proxy/v1/";
const config = {
  ...DEFAULT_CONFIG,
  llm: {
    defaultProvider: "lmstudio",
    defaultModel: "auto",
    providers: { lmstudio: { apiKey: "test", baseUrl: baseURL } },
  },
};
const models = [
  {
    type: "llm",
    key: "qwen",
    max_context_length: 131072,
    loaded_instances: [{ id: "alias", config: { context_length: 16384 } }],
  },
  { type: "llm", key: "unloaded", loaded_instances: [] },
  { type: "embedding", loaded_instances: [{ id: "embedding" }] },
];

test("normalizes root and /v1 URLs while classifying loopback addresses safely", () => {
  assert.equal(normalizeLmStudioBaseUrl(), "http://127.0.0.1:1234/v1");
  assert.equal(normalizeLmStudioBaseUrl("http://127.0.0.1:1234"), "http://127.0.0.1:1234/v1");
  assert.equal(normalizeLmStudioBaseUrl("http://localhost:2345/"), "http://localhost:2345/v1");
  assert.equal(
    normalizeLmStudioBaseUrl("http://127.0.0.1:1234/proxy/v1/"),
    "http://127.0.0.1:1234/proxy/v1",
  );
  assert.equal(isLoopbackLmStudioBaseUrl("http://127.0.0.1:1234"), true);
  assert.equal(isLoopbackLmStudioBaseUrl("http://localhost:1234/v1"), true);
  assert.equal(isLoopbackLmStudioBaseUrl("http://[::1]:1234"), true);
  assert.equal(isLoopbackLmStudioBaseUrl("http://192.168.1.20:1234/v1"), false);
  assert.throws(
    () => normalizeLmStudioBaseUrl("http://127.0.0.1:1234/custom"),
    (err: unknown) =>
      err instanceof LmStudioDiscoveryError &&
      err.code === LM_STUDIO_DISCOVERY_ERROR_CODES.invalidBaseUrl,
  );
});

test("native discovery works with or without an API token and exposes only selectable instance IDs", async () => {
  const found = await prepareLmStudioRuntime(config, async (url, init) => {
    assert.equal(String(url), "http://127.0.0.1:1234/proxy/api/v1/models");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test");
    assert.equal(init?.redirect, "error");
    return Response.json({ models });
  });
  assert.equal(found.config.runtime.model, "alias");
  assert.deepEqual([...found.instances], [["alias", 16384]]);
  assert.deepEqual(
    listLlmModelChoices(found.config).map((choice) => choice.id),
    ["lmstudio/alias"],
  );

  const noAuthConfig = {
    ...DEFAULT_CONFIG,
    llm: {
      defaultProvider: "openai",
      defaultModel: "gpt-5.5",
      providers: { lmstudio: { apiKey: "", baseUrl: "http://127.0.0.1:1234" } },
    },
    runtime: { ...DEFAULT_CONFIG.runtime, provider: "lmstudio", model: "auto" },
  };
  const unauthenticated = await prepareLmStudioRuntime(noAuthConfig, async (url, init) => {
    assert.equal(String(url), "http://127.0.0.1:1234/api/v1/models");
    assert.equal(new Headers(init?.headers).get("authorization"), null);
    return Response.json({ models });
  });
  assert.equal(unauthenticated.config.runtime.model, "alias");
  assert.equal(unauthenticated.config.llm.providers.lmstudio?.baseUrl, "http://127.0.0.1:1234/v1");
  assert.deepEqual(
    listLlmModelChoices(unauthenticated.config).map((choice) => choice.id),
    ["lmstudio/alias"],
  );
});

test("multiple or zero instances require explicit selection; unknown context never uses max_context_length", async () => {
  const multiple = async () =>
    Response.json({
      models: [
        ...models,
        { type: "llm", max_context_length: 131072, loaded_instances: [{ id: "second" }] },
      ],
    });
  await assert.rejects(prepareLmStudioRuntime(config, multiple), /alias, second/);
  const selected = await prepareLmStudioRuntime(
    { ...config, runtime: { ...config.runtime, model: "second" } },
    multiple,
  );
  assert.equal(selected.instances.get("second"), null);
  await assert.rejects(
    prepareLmStudioRuntime(config, async () => Response.json({ models: [] })),
    /没有已加载/,
  );
  await assert.rejects(
    discoverLmStudioInstances(baseURL, "test", async () => new Response(null, { status: 401 })),
    (err: unknown) =>
      err instanceof LmStudioDiscoveryError &&
      err.code === LM_STUDIO_DISCOVERY_ERROR_CODES.unauthorized,
  );
});

test("LM Studio uses Chat Completions, omits empty Bearer headers, and isolates dormant cloud effort", async (t) => {
  assert.deepEqual(resolveThreadEffortCapability("lmstudio", "gpt-5.5"), { kind: "fixed" });
  assert.equal(
    resolveChatOrSamplingProviderOptions("lmstudio", "alias", baseURL, "max"),
    undefined,
  );
  assert.equal(validateStructuredOutputThinkingLevel("lmstudio", "alias", "max"), undefined);
  const warnings: string[] = [];
  assert.equal(
    apiSamplingThinkingLevel(
      { provider: "lmstudio", model: "alias", thinkingLevel: "max" },
      "openai",
      (msg) => warnings.push(msg),
      "gpt-5.5",
    ),
    "medium",
  );
  assert.deepEqual(warnings, []);

  const chat = resolveLLMCall("lmstudio", "alias", "   ", "chat", "http://127.0.0.1:1234", "max");
  assert.equal(
    resolveLLMCall("lmstudio", "alias", "", "structured-output", baseURL, "high").reasoning,
    undefined,
  );
  const mock = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(String(url), "http://127.0.0.1:1234/v1/chat/completions");
    assert.equal(new Headers(init.headers).get("authorization"), null);
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, "alias");
    assert.equal(body.reasoning_effort, undefined);
    assert.equal(body.reasoning, undefined);
    return Response.json({
      id: "chatcmpl-test",
      created: 1,
      model: "alias",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    });
  });
  const result = await chat.model.doGenerate({
    prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  });
  assert.ok(result.content.some((part) => part.type === "text" && part.text === "ok"));
  assert.equal(mock.mock.callCount(), 1);
});

test("scheduler and runtime-serve entrypoints resolve model: auto and enforce host instance windows without cloud heuristics", async () => {
  const autoRuntimeConfig = {
    ...DEFAULT_CONFIG,
    llm: {
      defaultProvider: "openai",
      defaultModel: "gpt-5.5",
      providers: {
        openai: { apiKey: "sk-test" },
        lmstudio: { apiKey: "", baseUrl: "http://127.0.0.1:1234" },
      },
    },
    runtime: { ...DEFAULT_CONFIG.runtime, provider: "lmstudio", model: "auto" },
  };
  const localFetch: typeof fetch = async () =>
    Response.json({
      models: [
        {
          type: "llm",
          loaded_instances: [{ id: "qwen4-35b-a3b-uncensored", config: { context_length: 16384 } }],
        },
      ],
    });

  // Scheduler entrypoint (resolveInteractiveChatLlm without pre-supplied localInstances)
  const resolved = await resolveInteractiveChatLlm(autoRuntimeConfig, { localFetch });
  assert.equal(resolved.provider, "lmstudio");
  assert.equal(resolved.modelName, "qwen4-35b-a3b-uncensored");

  const baseCatalog = new runtime.ModelCatalog({
    snapshot: { fetchedAt: "2026-01-01T00:00:00.000Z", providers: {} },
  });
  let liveInstances: ReadonlyMap<string, number | null> | undefined = resolved.localInstances;
  const hostCatalog = createHostModelCatalog(runtime, baseCatalog, {
    getLocalInstances: () => liveInstances,
  });
  assert.deepEqual(
    runtime.resolveModelContextWindow({
      provider: "lmstudio",
      model: "qwen4-35b-a3b-uncensored",
      catalog: hostCatalog,
    }),
    { window: 16384, source: "catalog" },
  );
  // Unknown local model must NOT match cloud "qwen" -> 131072 rule
  assert.equal(
    runtime.resolveModelContextWindow({
      provider: "lmstudio",
      model: "qwen-unlisted",
      catalog: hostCatalog,
    }),
    undefined,
  );

  // Runtime-serve reload entrypoint
  let switchedModel = "";
  const modelConfig = createRuntimeModelConfig(
    autoRuntimeConfig,
    { provider: "openai", model: "gpt-5.5" },
    () => autoRuntimeConfig,
    {
      switchModel: (selection) => {
        switchedModel = `${selection.provider}/${selection.modelName}`;
        return undefined;
      },
    },
    {
      modelCatalog: hostCatalog,
      localFetch,
      onLocalInstancesChange: (next) => {
        liveInstances = next;
      },
    },
  );
  const reloadResult = await modelConfig.reload();
  assert.deepEqual(reloadResult, {
    status: "applied",
    model: { provider: "lmstudio", model: "qwen4-35b-a3b-uncensored" },
    reasoning: "text",
  });
  assert.equal(switchedModel, "lmstudio/qwen4-35b-a3b-uncensored");
});

test("runtime reload separates invalid-config from apply-failed and keeps local catalog consistent with engine adoption", async (t) => {
  const startupConfig = {
    ...DEFAULT_CONFIG,
    llm: {
      defaultProvider: "openai",
      defaultModel: "gpt-5.5",
      providers: {
        openai: { apiKey: "cloud-key" },
        lmstudio: { apiKey: "", baseUrl: "http://127.0.0.1:1234/v1", models: ["model-a"] },
      },
    },
    runtime: { ...DEFAULT_CONFIG.runtime, provider: "lmstudio", model: "model-a" },
  };
  const baseCatalog = new runtime.ModelCatalog({
    snapshot: { fetchedAt: "2026-01-01T00:00:00.000Z", providers: {} },
  });
  let liveInstances: ReadonlyMap<string, number | null> | undefined = new Map([
    ["model-a", 32_768],
  ]);
  const hostCatalog = createHostModelCatalog(runtime, baseCatalog, {
    getLocalInstances: () => liveInstances,
  });

  // Case 1: local discovery returns catalog B, but active cloud config fails readiness validation -> invalid-config, catalog stays A.
  const invalidCloudTarget = {
    ...DEFAULT_CONFIG,
    llm: {
      defaultProvider: "openai",
      defaultModel: "gpt-5.5",
      providers: {
        openai: { apiKey: "" },
        lmstudio: { apiKey: "", baseUrl: "http://127.0.0.1:1234/v1" },
      },
    },
    runtime: { ...DEFAULT_CONFIG.runtime, provider: "openai", model: "gpt-5.5" },
  };
  let commitCalls = 0;
  const fetchCatalogB: typeof fetch = async () =>
    Response.json({
      models: [
        { type: "llm", loaded_instances: [{ id: "model-b", config: { context_length: 8192 } }] },
      ],
    });

  const validationController = new runtime.ModelConfigController({
    isBusy: () => false,
    host: createRuntimeModelConfig(
      startupConfig,
      { provider: "lmstudio", model: "model-a" },
      () => invalidCloudTarget,
      {
        switchModel: () => {
          commitCalls += 1;
          return undefined;
        },
      },
      {
        modelCatalog: hostCatalog,
        localFetch: fetchCatalogB,
        getLocalInstances: () => liveInstances,
        onLocalInstancesChange: (next) => {
          liveInstances = next;
        },
      },
    ),
  });
  t.after(() => validationController.close());
  validationController.reload();
  const validationStatus = await validationController.whenSettled();
  assert.equal(validationStatus.status, "failed");
  assert.equal(validationStatus.reason, "invalid-config");
  assert.equal(commitCalls, 0);
  assert.deepEqual(
    runtime.resolveModelContextWindow({
      provider: "lmstudio",
      model: "model-a",
      catalog: hostCatalog,
    }),
    { window: 32_768, source: "catalog" },
  );
  assert.equal(
    runtime.resolveModelContextWindow({
      provider: "lmstudio",
      model: "model-b",
      catalog: hostCatalog,
    }),
    undefined,
  );

  // Case 2: synchronous ConversationEngine.switchModel rejects without adopting B -> apply-failed and catalog rolls back to A.
  const validLocalB = {
    ...DEFAULT_CONFIG,
    llm: {
      defaultProvider: "openai",
      defaultModel: "gpt-5.5",
      providers: {
        openai: { apiKey: "cloud-key" },
        lmstudio: { apiKey: "", baseUrl: "http://127.0.0.1:1234/v1" },
      },
    },
    runtime: { ...DEFAULT_CONFIG.runtime, provider: "lmstudio", model: "model-b" },
  };
  let sawCatalogBDuringCommit = false;
  const syncCommitController = new runtime.ModelConfigController({
    isBusy: () => false,
    host: createRuntimeModelConfig(
      startupConfig,
      { provider: "lmstudio", model: "model-a" },
      () => validLocalB,
      {
        switchModel: () => {
          sawCatalogBDuringCommit =
            runtime.resolveModelContextWindow({
              provider: "lmstudio",
              model: "model-b",
              catalog: hostCatalog,
            })?.window === 8_192;
          throw new Error("active turn in progress");
        },
      },
      {
        modelCatalog: hostCatalog,
        localFetch: fetchCatalogB,
        getLocalInstances: () => liveInstances,
        onLocalInstancesChange: (next) => {
          liveInstances = next;
        },
      },
    ),
  });
  t.after(() => syncCommitController.close());
  syncCommitController.reload();
  const syncStatus = await syncCommitController.whenSettled();
  assert.equal(syncStatus.status, "failed");
  assert.equal(syncStatus.reason, "apply-failed");
  assert.equal(sawCatalogBDuringCommit, true);
  assert.deepEqual(
    runtime.resolveModelContextWindow({
      provider: "lmstudio",
      model: "model-a",
      catalog: hostCatalog,
    }),
    { window: 32_768, source: "catalog" },
  );
  assert.equal(
    runtime.resolveModelContextWindow({
      provider: "lmstudio",
      model: "model-b",
      catalog: hostCatalog,
    }),
    undefined,
  );

  // Case 3: real ThreadModelEngine with two default sessions on A (32768) reloading B (8192)
  // where the second session's Sampling host rejects switching -> apply-failed, failure barrier active,
  // host/listModels and local window catalog stay aligned on B, and a subsequent reload recovers cleanly.
  const initialPrepared: runtime.PreparedThreadModel = {
    provider: "lmstudio",
    modelName: "model-a",
    model: new MockLanguageModelV4({ provider: "lmstudio.chat", modelId: "model-a" }),
    reasoning: "text",
    effort: startupConfig.runtime.thinkingLevel,
    effortCapability: resolveThreadEffortCapability("lmstudio", "model-a", hostCatalog.data()),
  };
  let hostCount = 0;
  let rejectSecondHostB = true;
  const threadEngine = new runtime.ThreadModelEngine({
    initial: initialPrepared,
    host: createThreadModelHost(startupConfig, initialPrepared, hostCatalog),
    createEngine: (selection, lifecycle) => {
      const hostIndex = ++hostCount;
      const agentHost: runtime.AgentHost = {
        prepare: async () => ({ sources: [] }),
        refresh: async () => {
          throw new Error("unused");
        },
        updateSampling: (model) => {
          if (rejectSecondHostB && hostIndex === 2 && model.modelId === "model-b") {
            throw new Error("sampling host rejected model-b");
          }
        },
        dispose: async () => {},
      };
      return new runtime.ConversationEngine({
        ...selection,
        ...lifecycle,
        modelCatalog: hostCatalog,
        settings: runtime.runtimeSettingsSchema.parse({ shell: { enabled: false } }),
        agentHost,
        skillLibrary: null,
        workspaceInstructions: null,
        fileToolsEnabled: false,
      });
    },
  });
  t.after(async () => {
    await threadEngine.dispose();
  });

  const s1 = await threadEngine.createSession();
  const s2 = await threadEngine.createSession();
  t.after(async () => {
    await s1.close();
    await s2.close();
  });
  assert.equal(s1.getContextWindow(), 32_768);
  assert.equal(s2.getContextWindow(), 32_768);

  const threadController = new runtime.ModelConfigController({
    isBusy: () => false,
    host: createRuntimeModelConfig(
      startupConfig,
      { provider: "lmstudio", model: "model-a" },
      () => validLocalB,
      threadEngine,
      {
        modelCatalog: hostCatalog,
        localFetch: fetchCatalogB,
        getLocalInstances: () => liveInstances,
        onLocalInstancesChange: (next) => {
          liveInstances = next;
        },
      },
    ),
  });
  t.after(() => threadController.close());

  threadController.reload();
  const partialStatus = await threadController.whenSettled();
  assert.equal(partialStatus.status, "failed");
  assert.equal(partialStatus.reason, "apply-failed");
  assert.throws(() => threadController.assertReady(), /应用失败/u);

  assert.deepEqual(threadEngine.getModelCatalog().defaultModel, {
    provider: "lmstudio",
    model: "model-b",
  });
  const s1Status = threadEngine.getThreadModel(s1.id);
  const s2Status = threadEngine.getThreadModel(s2.id);
  assert.equal(s1Status.status, "applied");
  assert.equal(s1Status.active?.model, "model-b");
  assert.equal(s1.getContextWindow(), 8_192);
  assert.equal(s2Status.status, "failed");
  assert.equal(s2Status.active?.model, "model-a");
  assert.equal(s2.getContextWindow(), 32_768);

  // Window catalog stays aligned with the adopted host (B: 8192) instead of reverting to stale A.
  assert.deepEqual(
    runtime.resolveModelContextWindow({
      provider: "lmstudio",
      model: "model-b",
      catalog: hostCatalog,
    }),
    { window: 8_192, source: "catalog" },
  );

  // Once the second Sampling host recovers, retrying reload converges both sessions onto B.
  rejectSecondHostB = false;
  threadController.reload();
  const recoveredStatus = await threadController.whenSettled();
  assert.equal(recoveredStatus.status, "applied");
  assert.equal(threadEngine.getThreadModel(s1.id).status, "applied");
  assert.equal(threadEngine.getThreadModel(s2.id).status, "applied");
  assert.equal(s1.getContextWindow(), 8_192);
  assert.equal(s2.getContextWindow(), 8_192);
});

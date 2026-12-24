import { join } from "node:path";
import {
  captureDesktopBrowserBridgeConfigFromEnv,
  stripDesktopBrowserBridgeEnv,
} from "@roll-agent/runtime/desktop-browser";
import { emitPerfTrace, startPerfSpan } from "@roll-agent/runtime/perf-trace";
import {
  captureHostAuthBridgeConfigFromEnv,
  stripHostAuthBridgeEnv,
} from "../auth/roll/host-bridge.ts";
import type { RuntimeConfigContext } from "../config/runtime-context.ts";
import type { RollConfig } from "../config/schema.ts";
import { prepareLmStudioRuntime } from "../llm/lmstudio.ts";
import { UnsupportedThinkingLevelError } from "../llm/providers.ts";
import { resolveReasoningPresentation } from "../llm/reasoning-presentation.ts";
import { backfillScheduledThreads } from "../scheduler-host/schedule-history.ts";
import { createHostModelCatalog } from "./host-model-catalog.ts";
import {
  createChatEngineSignalScope,
  type ChatEngineShutdownSignal,
  type ChatEngineSignalScope,
} from "../cli/chat/engine-signal-scope.ts";
import { installCurrentCliShim } from "../cli/utils/current-cli-shim.ts";
import { log } from "../cli/utils/output.ts";
import { readCorePackageVersion } from "../execution-environment/package-root.ts";
import {
  CHAT_ENGINE_SURFACES,
  createRuntimeChatEngine,
  loadRuntime,
  resolveChatLlmCalls,
  resolveChatLlmReadiness,
} from "./engine-factory.ts";
import { createRuntimeModelConfig } from "./runtime-model-config.ts";
import { captureSessionLibraryBinding, createOwnedThreadStore } from "./session-ownership.ts";

export interface ChatCliScope {
  readonly env: NodeJS.ProcessEnv;
  dispose(): void;
}

export function shutdownSignalExitCode(signal: ChatEngineShutdownSignal): number {
  return signal === "SIGINT" ? 130 : 143;
}

export function createChatCliScope(): ChatCliScope {
  const env = { ...stripHostAuthBridgeEnv(stripDesktopBrowserBridgeEnv(process.env)) };
  try {
    const shim = installCurrentCliShim({ env });
    return { env, dispose: () => shim.dispose() };
  } catch (error) {
    log.warn(
      `无法锁定当前 Roll CLI，子任务将继续按 PATH 查找 roll：${error instanceof Error ? error.message : String(error)}`,
    );
    return { env, dispose: () => undefined };
  }
}

export async function runServer(
  config: RollConfig,
  configContext?: RuntimeConfigContext,
  readBoundConfig?: () => RollConfig,
): Promise<void> {
  captureDesktopBrowserBridgeConfigFromEnv();
  captureHostAuthBridgeConfigFromEnv();
  captureSessionLibraryBinding();
  const startupConfig = config;
  const llmSpan = startPerfSpan("runtime.serve.llmResolve");
  let localInstances: ReadonlyMap<string, number | null> = new Map();
  let effectiveConfig = config;
  try {
    const prepared = await prepareLmStudioRuntime(config, {
      onInactiveWarning: (message) => log.warn(message),
    });
    effectiveConfig = prepared.config;
    localInstances = prepared.instances;
  } catch (error) {
    llmSpan.end({ ok: false });
    log.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  const llmStatus = resolveChatLlmReadiness(effectiveConfig);
  if (!llmStatus.configured || !llmStatus.providerConfig) {
    llmSpan.end({ ok: false });
    log.error(llmStatus.message);
    process.exitCode = 1;
    return;
  }
  const providerConfig = llmStatus.providerConfig;
  const provider = llmStatus.provider;
  const modelName = llmStatus.model;

  const runtimeImportSpan = startPerfSpan("runtime.serve.runtimeImport");
  const runtime = await loadRuntime();
  runtimeImportSpan.end();
  const {
    AttachmentStore,
    RuntimeClientRequestCoordinator,
    RuntimeService,
    RuntimeServer,
    createStdioConnection,
  } = runtime;
  const modelCatalog = createHostModelCatalog(
    runtime,
    runtime.createDefaultModelCatalog(runtime.defaultModelCatalogCachePath()),
    { getLocalInstances: () => localInstances },
  );
  let calls: ReturnType<typeof resolveChatLlmCalls>;
  try {
    calls = resolveChatLlmCalls(
      provider,
      modelName,
      providerConfig.apiKey,
      providerConfig.baseUrl,
      effectiveConfig.runtime.thinkingLevel,
      effectiveConfig.runtime.compaction.thinkingLevel,
      effectiveConfig.runtime.compaction.strategy === "summarize",
      modelCatalog.data(),
    );
  } catch (error) {
    llmSpan.end({ ok: false });
    if (!(error instanceof UnsupportedThinkingLevelError)) throw error;
    log.error(error.message);
    process.exitCode = 1;
    return;
  }
  const { model, providerOptions, structuredOutputProviderOptions, structuredOutputReasoning } =
    calls;
  const display = resolveReasoningPresentation(model, providerOptions);
  llmSpan.end({ ok: true, provider, model: modelName });

  const storeSpan = startPerfSpan("runtime.serve.threadStore");
  const store = createOwnedThreadStore(runtime, config.runtime.threadsDir, "runtime");
  storeSpan.end();

  const shimSpan = startPerfSpan("runtime.serve.cliShim");
  const chatCliScope = createChatCliScope();
  shimSpan.end();

  const catalogRefreshController = new AbortController();
  let engine: ReturnType<typeof createRuntimeChatEngine> | undefined;
  let signalScope: ChatEngineSignalScope | undefined;
  try {
    const backfillSpan = startPerfSpan("runtime.serve.backfill");
    backfillScheduledThreads(config, runtime, store);
    backfillSpan.end();

    const engineSpan = startPerfSpan("runtime.serve.engineCreate");
    engine = createRuntimeChatEngine({
      runtime,
      config: effectiveConfig,
      model,
      store,
      surface: CHAT_ENGINE_SURFACES.server,
      modelCatalog,
      ...(configContext === undefined ? {} : { configContext }),
      ...(display || readBoundConfig !== undefined ? { resolveReasoningPresentation } : {}),
      shellEnv: chatCliScope.env,
      ...(providerOptions ? { providerOptions } : {}),
      ...(structuredOutputProviderOptions ? { structuredOutputProviderOptions } : {}),
      ...(structuredOutputReasoning ? { structuredOutputReasoning } : {}),
    });
    const activeEngine = engine;
    const connection = createStdioConnection(process.stdin, process.stdout);
    const runtimeService = new RuntimeService(activeEngine, store, {
      serverVersion: "1.0",
      runtimeVersion: readCorePackageVersion(import.meta.dirname, "../.."),
      ...(display ? { providerReasoning: display.kind } : {}),
      ...(readBoundConfig === undefined
        ? {}
        : {
            modelConfig: createRuntimeModelConfig(
              startupConfig,
              { provider, model: modelName },
              readBoundConfig,
              activeEngine,
              {
                modelCatalog,
                getLocalInstances: () => localInstances,
                onLocalInstancesChange: (next) => {
                  localInstances = next ?? new Map<string, number | null>();
                },
              },
            ),
          }),
      attachmentStore: new AttachmentStore({
        dir: join(config.runtime.threadsDir, "attachments"),
      }),
    });
    const runtimeClientRequests = new RuntimeClientRequestCoordinator({
      onDiagnostic: (message) => {
        log.warn(message);
      },
    });
    const server = new RuntimeServer(activeEngine, connection, {
      runtimeService,
      runtimeClientRequests,
    });
    engineSpan.end();

    modelCatalog
      .refreshIfStale(catalogRefreshController.signal)
      .then((result) => {
        log.debug(`model catalog refresh: ${result}`);
      })
      .catch((error: unknown) => {
        log.debug(`model catalog refresh failed: ${String(error)}`);
      });

    connection.onClose(() => {
      catalogRefreshController.abort();
      server
        .abortAll()
        .then(() => activeEngine.dispose())
        .catch(() => {})
        .finally(() => {
          signalScope?.dispose();
          chatCliScope.dispose();
          store.close();
          // Let pending HTTP/libuv handle cleanup drain before exiting the stdio host.
          process.exitCode ??= 0;
        });
    });
    signalScope = createChatEngineSignalScope({
      onSignal: (signal) => {
        process.exitCode = shutdownSignalExitCode(signal);
        connection.close();
      },
      onDisposeError: (error) => {
        log.warn(
          `roll runtime-server 关闭 Engine 失败：${error instanceof Error ? error.message : String(error)}`,
        );
      },
    });
    signalScope.setEngine(activeEngine);
  } catch (error) {
    catalogRefreshController.abort();
    signalScope?.dispose();
    await engine?.dispose().catch(() => {});
    chatCliScope.dispose();
    store.close();
    throw error;
  }

  emitPerfTrace("runtime.serve.listening", { meta: { provider, model: modelName } });
  log.info("roll runtime serve 已启动（stdio JSON-RPC，等待客户端连接）");
}

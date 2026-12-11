import { isDeepStrictEqual } from "node:util";
import type {
  ConversationEngine,
  ModelCatalog,
  RuntimeModelConfigReloadResult,
  RuntimeServiceOptions,
  ThreadModelEngine,
} from "@roll-agent/runtime";
import type { RollConfig } from "../config/schema.ts";
import { prepareLmStudioRuntime } from "../llm/lmstudio.ts";
import { resolveReasoningPresentation } from "../llm/reasoning-presentation.ts";
import { resolveThreadEffortCapability } from "../llm/providers.ts";
import { createThreadModelHost } from "./thread-model-host.ts";
import { resolveChatLlmReadiness, resolveChatLlmSwitch } from "./engine-factory.ts";

function startupSettings(config: RollConfig) {
  const { llm: _llm, runtime, ...rest } = config;
  const { provider: _provider, model: _model, thinkingLevel: _thinking, ...settings } = runtime;
  return { ...rest, runtime: settings };
}

export function modelConfigRequiresRestart(startup: RollConfig, latest: RollConfig): boolean {
  return !isDeepStrictEqual(startupSettings(startup), startupSettings(latest));
}

export interface CreateRuntimeModelConfigOptions {
  readonly modelCatalog?: Pick<ModelCatalog, "data">;
  readonly localFetch?: typeof fetch;
  readonly getLocalInstances?: () => ReadonlyMap<string, number | null> | undefined;
  readonly onLocalInstancesChange?: (
    instances: ReadonlyMap<string, number | null> | undefined,
  ) => void;
}

function applyPreparedConfig(
  latest: RollConfig,
  engine: Pick<ConversationEngine, "switchModel"> | Pick<ThreadModelEngine, "reloadModelHost">,
  modelCatalog: Pick<ModelCatalog, "data"> | undefined,
  commitLocalCatalog?: {
    readonly apply: () => void;
    readonly rollbackSync: () => void;
  },
): RuntimeModelConfigReloadResult | Promise<RuntimeModelConfigReloadResult> {
  const catalogData = modelCatalog?.data();
  let selection: ReturnType<typeof resolveChatLlmSwitch>;
  try {
    const choice = resolveChatLlmReadiness(latest);
    selection = resolveChatLlmSwitch(latest, choice, latest.runtime.thinkingLevel, catalogData);
  } catch {
    // Loader and provider diagnostics can contain private configuration.
    return { status: "failed", reason: "invalid-config" };
  }
  const reasoning = resolveReasoningPresentation(selection.model, selection.providerOptions);
  const prepared = {
    ...selection,
    ...(reasoning ? { reasoning: reasoning.kind } : {}),
    effort: latest.runtime.thinkingLevel,
    effortCapability: resolveThreadEffortCapability(
      selection.provider,
      selection.modelName,
      catalogData,
    ),
  };
  const result: RuntimeModelConfigReloadResult = {
    status: "applied",
    model: { provider: selection.provider, model: selection.modelName },
    ...(reasoning === undefined ? {} : { reasoning: reasoning.kind }),
  };
  if ("reloadModelHost" in engine) {
    const host = createThreadModelHost(latest, prepared, modelCatalog);
    // ThreadModelEngine adopts the new host immediately on entry; align the local window
    // catalog with that host even if a thread later fails and triggers apply-failed.
    commitLocalCatalog?.apply();
    return engine.reloadModelHost(host, prepared).then(() => result);
  }
  commitLocalCatalog?.apply();
  try {
    engine.switchModel(selection);
  } catch (error) {
    commitLocalCatalog?.rollbackSync();
    throw error;
  }
  return result;
}

export function createRuntimeModelConfig(
  config: RollConfig,
  initial: NonNullable<RuntimeServiceOptions["modelConfig"]>["initial"],
  read: () => RollConfig,
  engine: Pick<ConversationEngine, "switchModel"> | Pick<ThreadModelEngine, "reloadModelHost">,
  options?: CreateRuntimeModelConfigOptions,
): NonNullable<RuntimeServiceOptions["modelConfig"]> {
  const modelCatalog = options?.modelCatalog;
  let committedLocalInstances = options?.getLocalInstances?.();
  return {
    initial,
    reload(signal?: AbortSignal) {
      let latest: RollConfig;
      try {
        latest = read();
        if (modelConfigRequiresRestart(config, latest)) {
          return { status: "failed", reason: "restart-required" };
        }
      } catch {
        return { status: "failed", reason: "invalid-config" };
      }

      const touchesLocalStudio =
        (latest.runtime.provider ?? latest.llm.defaultProvider) === "lmstudio" ||
        latest.llm.providers.lmstudio !== undefined;
      if (!touchesLocalStudio) {
        return applyPreparedConfig(latest, engine, modelCatalog);
      }

      return (async (): Promise<RuntimeModelConfigReloadResult> => {
        const previousInstances = options?.getLocalInstances?.() ?? committedLocalInstances;
        let prepared: Awaited<ReturnType<typeof prepareLmStudioRuntime>>;
        try {
          prepared = await prepareLmStudioRuntime(latest, {
            ...(options?.localFetch ? { fetchImpl: options.localFetch } : {}),
            ...(signal ? { signal } : {}),
          });
        } catch (error) {
          if (signal?.aborted) throw error;
          return { status: "failed", reason: "invalid-config" };
        }
        signal?.throwIfAborted();
        return applyPreparedConfig(prepared.config, engine, modelCatalog, {
          apply: () => {
            committedLocalInstances = prepared.instances;
            options?.onLocalInstancesChange?.(prepared.instances);
          },
          rollbackSync: () => {
            committedLocalInstances = previousInstances;
            options?.onLocalInstancesChange?.(previousInstances);
          },
        });
      })();
    },
  };
}

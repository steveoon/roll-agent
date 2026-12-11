import type { HostModelWindowLookup, ModelCatalog } from "@roll-agent/runtime";
import type { RuntimeModule } from "./engine-factory.ts";
import type { ChatGptModels } from "./chatgpt-resolution.ts";

export interface CreateHostModelCatalogOptions {
  readonly getChatGptModels?: () => ChatGptModels;
  readonly getLocalInstances?: () => ReadonlyMap<string, number | null> | undefined;
}

/**
 * Host-local ModelCatalog overlay for dynamically discovered models:
 * - ChatGPT OAuth subscription models (`provider === "chatgpt"`)
 * - LM Studio loaded local instances (`provider === "lmstudio"`)
 *
 * Neither enters the shared disk cache, and local models never fall back to cloud name heuristics.
 */
export function createHostModelCatalog(
  runtime: RuntimeModule,
  apiCatalog: ModelCatalog,
  options: CreateHostModelCatalogOptions = {},
): ModelCatalog {
  class HostModelCatalog extends runtime.ModelCatalog {
    override data() {
      return apiCatalog.data();
    }

    override lookupHostWindow(provider: string, modelName: string): HostModelWindowLookup {
      if (provider !== "lmstudio") {
        return { kind: runtime.HOST_MODEL_WINDOW_KINDS.unmanaged };
      }
      const window = options.getLocalInstances?.()?.get(modelName);
      return typeof window === "number"
        ? { kind: runtime.HOST_MODEL_WINDOW_KINDS.known, window }
        : { kind: runtime.HOST_MODEL_WINDOW_KINDS.unknown };
    }

    override lookup(provider: string, modelName: string): number | undefined {
      return provider === "chatgpt"
        ? options.getChatGptModels?.().find(({ slug }) => slug === modelName)?.contextWindow
        : apiCatalog.lookup(provider, modelName);
    }

    override lookupEntry(provider: string, modelName: string) {
      return provider === "chatgpt" || provider === "lmstudio"
        ? undefined
        : apiCatalog.lookupEntry(provider, modelName);
    }

    override refreshIfStale(signal?: AbortSignal) {
      return apiCatalog.refreshIfStale(signal);
    }
  }
  return new HostModelCatalog({ snapshot: apiCatalog.data() });
}

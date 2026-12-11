import type { ModelCatalog } from "@roll-agent/runtime";
import type { RuntimeModule } from "./engine-factory.ts";
import type { ChatGptModels } from "./chatgpt-resolution.ts";
import { createHostModelCatalog } from "./host-model-catalog.ts";

/** Thin compatibility wrapper delegating to `createHostModelCatalog`. */
export function createChatGptCatalog(
  runtime: RuntimeModule,
  apiCatalog: ModelCatalog,
  getModels: () => ChatGptModels,
  localInstances?:
    | ReadonlyMap<string, number | null>
    | (() => ReadonlyMap<string, number | null> | undefined),
): ModelCatalog {
  return createHostModelCatalog(runtime, apiCatalog, {
    getChatGptModels: getModels,
    getLocalInstances: typeof localInstances === "function" ? localInstances : () => localInstances,
  });
}

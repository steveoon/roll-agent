import type { ModelCatalogData } from "@roll-agent/runtime/model-catalog";
import { getChatGptAuthService, type ChatGptAuthService } from "../auth/chatgpt/service.ts";
import { hasUnresolvedEnvPlaceholder, hasUnresolvedThinkingIdentity } from "../config/helpers.ts";
import type { RollConfig } from "../config/schema.ts";
import { readDiskModelCatalogData } from "../llm/disk-model-catalog.ts";
import { apiThinkingLevels, chatGptThinkingLevels } from "../llm/thinking-levels.ts";

/** UI validation uses available capability data; inference still validates against live models. */
export function validateUiThinkingConfig(
  config: RollConfig,
  getModels: ChatGptAuthService["cachedModels"] = (accountId) =>
    getChatGptAuthService().cachedModels(accountId),
  catalogData: ModelCatalogData = readDiskModelCatalogData(),
): void {
  const provider = config.runtime.provider ?? config.llm.defaultProvider;
  if (provider === "lmstudio") return; // server-managed; preserve inactive cloud preferences
  const providerResolved = !hasUnresolvedEnvPlaceholder(provider);
  const canLookupChatGptModel =
    providerResolved &&
    provider === "chatgpt" &&
    (config.runtime.chatgptAccountId === undefined ||
      !hasUnresolvedEnvPlaceholder(config.runtime.chatgptAccountId)) &&
    (config.runtime.model === undefined || !hasUnresolvedEnvPlaceholder(config.runtime.model));
  const model = canLookupChatGptModel
    ? getModels(config.runtime.chatgptAccountId).find(({ slug }) => slug === config.runtime.model)
    : undefined;
  if (providerResolved && config.runtime.fastMode && model?.supportsFastMode === false) {
    throw new Error(
      "Config validation failed:\n  - runtime.fastMode: 当前 ChatGPT 模型不支持 Fast 模式。",
    );
  }
  const effectiveModel =
    provider === "chatgpt"
      ? config.runtime.model
      : (config.runtime.model ?? config.llm.defaultModel);
  if (
    hasUnresolvedThinkingIdentity({
      provider,
      model: effectiveModel,
      chatgptAccountId: config.runtime.chatgptAccountId,
    })
  ) {
    return;
  }
  // Missing model/effort data is unknown, not evidence that only the legacy four levels exist.
  if (provider === "chatgpt" && model?.reasoningEfforts === undefined) return;
  const options =
    provider === "chatgpt"
      ? chatGptThinkingLevels(model)
      : apiThinkingLevels(provider, effectiveModel, catalogData);
  const levels = [
    ["runtime.thinkingLevel", config.runtime.thinkingLevel],
    [
      "runtime.compaction.thinkingLevel",
      config.runtime.compaction.thinkingLevel ?? config.runtime.thinkingLevel,
    ],
  ] as const;
  const issues = levels
    .filter(([, level]) => !options.some((option) => option === level))
    .map(
      ([path, level]) =>
        `  - ${path}: 当前模型不支持推理强度 "${level}"；可选档位：${options.join(" / ") || "无"}。`,
    );
  if (issues.length > 0) throw new Error(`Config validation failed:\n${issues.join("\n")}`);
}

import {
  resolveModelContextWindow,
  type AgentSession,
  type EngineModelSwitch,
  type ModelCatalog,
} from "@roll-agent/runtime";
import type { RollConfig } from "../../config/schema.ts";
import { withChatGptFastMode } from "../../llm/chatgpt-fast-mode.ts";
import { findLlmModelChoice, listLlmModelChoices } from "../../llm/model-choices.ts";
import { resolveChatOrSamplingProviderOptions } from "../../llm/providers.ts";
import {
  apiThinkingLevels,
  chatGptThinkingLevels,
  type ThinkingLevel,
} from "../../llm/thinking-levels.ts";
import {
  chatGptModelChoices,
  chatGptThinkingOptions,
  chatModelPickerItems,
  resolveInteractiveChatSwitch,
  type ChatGptModels,
} from "../../runtime-host/chatgpt-resolution.ts";
import type { ChatGptConnection } from "../../runtime-host/chatgpt-connection.ts";
import type { ChatModelSwitchResult } from "./repl-types.ts";
import type { SessionPickerItem } from "./session-picker-format.ts";

/** Keep async resolution separate from the synchronous Engine/host-state commit. */
export async function resolveAndSwitchChatModel<T>(options: {
  resolve(): Promise<EngineModelSwitch>;
  getFastMode(): boolean;
  commit(selection: EngineModelSwitch): T;
}): Promise<T> {
  const selection = await options.resolve();
  if (selection.provider !== "chatgpt") return options.commit(selection);

  // Resolution can overlap a Fast change. Rebase both option sets immediately before
  // committing, with no await between the preference read and the Engine/host update.
  const enabled = options.getFastMode();
  return options.commit({
    ...selection,
    providerOptions: withChatGptFastMode(selection.providerOptions, enabled),
    structuredOutputProviderOptions: withChatGptFastMode(
      selection.structuredOutputProviderOptions,
      enabled,
    ),
  });
}

export interface InteractiveChatModelControlOptions {
  readonly config: RollConfig;
  readonly getConfig?: () => RollConfig;
  readonly getSession: () => Pick<AgentSession, "setProviderOptions"> &
    Partial<Pick<AgentSession, "canSwitchModel" | "getContextWindow">>;
  readonly switchEngineModel: (
    selection: EngineModelSwitch,
    options?: { readonly persistHistoryLabel?: boolean },
  ) =>
    | {
        readonly window: number;
        readonly source: NonNullable<ChatModelSwitchResult["contextWindowSource"]>;
      }
    | undefined;
  readonly getState: () => {
    readonly provider: string;
    readonly model: string;
    readonly thinkingLevel: ThinkingLevel;
    readonly fastMode: boolean;
    readonly selection: EngineModelSwitch;
    readonly subscriptionModels: ChatGptModels;
    readonly subscriptionAccountId: string | undefined;
  };
  readonly setSelection: (next: EngineModelSwitch) => void;
  readonly setThinkingLevel: (next: ThinkingLevel) => void;
  readonly setModelIdentity: (provider: string, model: string) => void;
  readonly refreshSubscriptionModels?: () => Promise<{
    readonly models: ChatGptModels;
    readonly accountId: string | undefined;
  }>;
  readonly refreshLocalInstances?: () => Promise<void>;
  readonly connection?: ChatGptConnection;
  readonly modelCatalog?: Pick<ModelCatalog, "data"> & Partial<ModelCatalog>;
}

function isFullModelCatalog(
  catalog: (Pick<ModelCatalog, "data"> & Partial<ModelCatalog>) | undefined,
): catalog is ModelCatalog {
  return (
    catalog !== undefined &&
    typeof catalog.lookup === "function" &&
    typeof catalog.lookupHostWindow === "function"
  );
}

/** Shared `/effort`, `/think` and `/model` control wiring used by fullscreen `roll chat`. */
export function createInteractiveChatModelControls(options: InteractiveChatModelControlOptions) {
  const currentConfig = (): RollConfig => options.getConfig?.() ?? options.config;
  const getCurrentSubscriptionModel = () => {
    const state = options.getState();
    const models = options.connection?.models ?? state.subscriptionModels;
    return models.find(({ slug }) => slug === state.model);
  };
  const syncActiveLocalWindow = (): void => {
    const state = options.getState();
    if (state.selection.provider !== "lmstudio") return;
    const session = options.getSession();
    if (!session.canSwitchModel || !session.getContextWindow || !session.canSwitchModel()) {
      return;
    }
    const catalog = options.modelCatalog;
    if (!isFullModelCatalog(catalog)) return;
    const hostWindow = catalog.lookupHostWindow("lmstudio", state.selection.modelName);
    if (hostWindow.kind === "unmanaged") return;
    const activeCfg = currentConfig();
    const nextResolution = resolveModelContextWindow({
      provider: "lmstudio",
      model: state.selection.modelName,
      ...(activeCfg.runtime.contextWindow !== undefined
        ? { override: activeCfg.runtime.contextWindow }
        : {}),
      catalog,
    });
    if (session.getContextWindow() !== nextResolution?.window) {
      options.switchEngineModel(state.selection, { persistHistoryLabel: false });
    }
  };
  const refreshLocal = async (): Promise<void> => {
    if (!options.refreshLocalInstances) return;
    await options.refreshLocalInstances();
    syncActiveLocalWindow();
  };

  return {
    loadCachedItems: (currentModel: string): readonly SessionPickerItem[] =>
      chatModelPickerItems(currentConfig(), options.getState().subscriptionModels, currentModel),
    loadItems: async (
      currentModel: string,
      onWarning?: (message: string) => void,
    ): Promise<readonly SessionPickerItem[]> => {
      const tasks: Array<Promise<void>> = [];
      if (options.refreshSubscriptionModels) {
        tasks.push(
          options.refreshSubscriptionModels().then(
            () => undefined,
            (error: unknown) => {
              onWarning?.(error instanceof Error ? error.message : String(error));
            },
          ),
        );
      }
      if (options.refreshLocalInstances) {
        tasks.push(
          refreshLocal().catch((error: unknown) => {
            onWarning?.(error instanceof Error ? error.message : String(error));
          }),
        );
      }
      if (tasks.length > 0) {
        await Promise.allSettled(tasks);
      }
      return chatModelPickerItems(
        currentConfig(),
        options.getState().subscriptionModels,
        currentModel,
      );
    },
    getThinkingLevels: (): readonly ThinkingLevel[] => {
      const state = options.getState();
      return state.provider === "chatgpt"
        ? chatGptThinkingLevels(getCurrentSubscriptionModel())
        : apiThinkingLevels(state.provider, state.model, options.modelCatalog?.data());
    },
    onThinkingChange: (level: ThinkingLevel): void => {
      const state = options.getState();
      if (state.provider === "lmstudio") {
        throw new Error(
          "LM Studio 使用服务端推理预设，请在 LM Studio 中调整 Thinking 或 Reasoning Budget。",
        );
      }
      const nextOptions =
        state.provider === "chatgpt"
          ? withChatGptFastMode(
              chatGptThinkingOptions(level, getCurrentSubscriptionModel()),
              state.fastMode,
            )
          : resolveChatOrSamplingProviderOptions(
              state.provider,
              state.model,
              currentConfig().llm.providers[state.provider]?.baseUrl,
              level,
              options.modelCatalog?.data(),
            );
      options.getSession().setProviderOptions(nextOptions);
      options.setSelection({ ...state.selection, providerOptions: nextOptions ?? {} });
      options.setThinkingLevel(level);
    },
    getTargetThinkingLevels: async (input: string): Promise<readonly ThinkingLevel[]> => {
      let state = options.getState();
      let selected = findLlmModelChoice(
        [...listLlmModelChoices(currentConfig()), ...chatGptModelChoices(state.subscriptionModels)],
        input,
      );
      if (
        options.refreshLocalInstances &&
        (input.startsWith("lmstudio/") ||
          (!selected && !input.startsWith("chatgpt/") && currentConfig().llm.providers.lmstudio))
      ) {
        await refreshLocal();
        state = options.getState();
        selected = findLlmModelChoice(
          [
            ...listLlmModelChoices(currentConfig()),
            ...chatGptModelChoices(state.subscriptionModels),
          ],
          input,
        );
      }
      if (selected?.provider !== "chatgpt" && !input.startsWith("chatgpt/")) {
        if (!selected) {
          throw new Error(`未知模型 "${input}"，输入 /model 查看可选项`);
        }
        // No effort picker: carry the current preference through an entirely server-managed model.
        if (selected.provider === "lmstudio") return [state.thinkingLevel];
        return apiThinkingLevels(selected.provider, selected.model, options.modelCatalog?.data());
      }
      const refreshed = await options.refreshSubscriptionModels?.();
      const models = refreshed?.models ?? options.getState().subscriptionModels;
      const model = models.find(
        ({ slug }) => `chatgpt/${slug}` === input || slug === selected?.model,
      );
      if (!model) throw new Error(`当前账号不提供模型 "${input}"`);
      return chatGptThinkingLevels(model);
    },
    switchTo: async (
      input: string,
      selectedEffort?: ThinkingLevel,
    ): Promise<ChatModelSwitchResult> => {
      if (input.startsWith("chatgpt/") && options.getState().subscriptionModels.length === 0) {
        await options.refreshSubscriptionModels?.();
      }
      let state = options.getState();
      let choice = findLlmModelChoice(
        [...listLlmModelChoices(currentConfig()), ...chatGptModelChoices(state.subscriptionModels)],
        input,
      );
      if (
        options.refreshLocalInstances &&
        (choice?.provider === "lmstudio" ||
          input.startsWith("lmstudio/") ||
          (!choice && !input.startsWith("chatgpt/")))
      ) {
        await refreshLocal();
        state = options.getState();
        choice = findLlmModelChoice(
          [
            ...listLlmModelChoices(currentConfig()),
            ...chatGptModelChoices(state.subscriptionModels),
          ],
          input,
        );
      }
      if (!choice) {
        throw new Error(`未知模型 "${input}"，输入 /model 查看可选项`);
      }
      const activeConfig = currentConfig();
      return resolveAndSwitchChatModel({
        resolve: () =>
          resolveInteractiveChatSwitch(
            { ...activeConfig, runtime: { ...activeConfig.runtime, fastMode: state.fastMode } },
            choice,
            selectedEffort ?? state.thinkingLevel,
            state.subscriptionAccountId,
            undefined,
            options.connection,
            options.modelCatalog?.data(),
          ),
        getFastMode: () => options.getState().fastMode,
        commit: (nextSelection) => {
          const resolution = options.switchEngineModel(nextSelection);
          options.setSelection(nextSelection);
          options.setModelIdentity(choice.provider, choice.model);
          const nextThinkingLevel = selectedEffort ?? options.getState().thinkingLevel;
          options.setThinkingLevel(nextThinkingLevel);
          return {
            thinkingLevel: nextThinkingLevel,
            id: choice.id,
            model: choice.model,
            contextWindow: resolution?.window,
            ...(resolution ? { contextWindowSource: resolution.source } : {}),
          };
        },
      });
    },
  };
}

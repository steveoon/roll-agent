import type { ThreadEffortCapability } from "@roll-agent/protocol";
import {
  isValidIsoCalendarDateSuffix,
  lookupCatalogModelEntry,
  MODEL_CATALOG_SNAPSHOT,
  normalizeGoogleModelId,
  type ModelCatalogData,
  type ModelCatalogEntry,
  type ModelCatalogReasoningOption,
} from "@roll-agent/runtime/model-catalog";

export { isValidIsoCalendarDateSuffix, normalizeGoogleModelId };

/** Browser-safe vocabulary; provider capabilities are separate from configuration syntax. */
export const legacyThinkingLevels = ["off", "low", "medium", "high"] as const;
export const googleNoOffThinkingLevels = ["low", "medium", "high"] as const;
export const googleXhighThinkingLevels = ["low", "medium", "high", "xhigh"] as const;
export const openaiProHighOnlyThinkingLevels = ["high"] as const;
export const openaiProMediumHighThinkingLevels = ["medium", "high"] as const;
export const runtimeThinkingLevels = [...legacyThinkingLevels, "xhigh", "max"] as const;
export type LegacyThinkingLevel = (typeof legacyThinkingLevels)[number];
export type GoogleNoOffThinkingLevel = (typeof googleNoOffThinkingLevels)[number];
export type GoogleXhighThinkingLevel = (typeof googleXhighThinkingLevels)[number];
export type ApiThinkingLevel = LegacyThinkingLevel | GoogleXhighThinkingLevel;
export type ThinkingLevel = (typeof runtimeThinkingLevels)[number];

export class UnsupportedThinkingLevelError extends Error {}

const ORDERED_API_LEVELS = [
  "off",
  "low",
  "medium",
  "high",
  "xhigh",
] as const satisfies readonly ApiThinkingLevel[];
const GOOGLE_LEGACY_3_OFF_ALIAS_PATTERN =
  /^gemini-(?:3(?:\.\d+)?-(?:pro|flash)(?:-(?!image(?:-|$))[a-z0-9.-]+)?|(?:pro|flash)-latest)$/u;
const GOOGLE_TRAILING_VERSION_ALIAS_PATTERN = /-(?:preview|\d{3})$/u;
const HYPHENATED_DATE_SUFFIX_PATTERN = /-(\d{4})-(\d{2})-(\d{2})$/u;
const COMPACT_DATE_SUFFIX_PATTERN = /-(\d{4})(\d{2})(\d{2})$/u;
const LATEST_SUFFIX_PATTERN = /-latest$/iu;

export const XAI_LEGACY_GROK_420_FIXED_NON_REASONING_PATTERN =
  /^grok-4\.20(?:-(?:beta|\d{4}|latest))*-non-reasoning(?:-[a-z0-9]+)?$/u;
export const XAI_LEGACY_GROK_420_MULTI_AGENT_PATTERN =
  /^grok-4\.20(?:-(?:beta|\d{4}|latest))*-multi-agent(?:-[a-z0-9]+)?$/u;
export const XAI_LEGACY_GROK_420_FIXED_REASONING_PATTERN =
  /^grok-4\.20(?:-(?:beta|\d{4}|latest))*-reasoning(?:-[a-z0-9]+)?$|^grok-4\.20-beta-latest$|^grok-4\.20$/u;

const LEVELS_WITH_OFF: ThreadEffortCapability = {
  kind: "levels",
  levels: [...legacyThinkingLevels],
};
const LEVELS_NO_OFF: ThreadEffortCapability = {
  kind: "levels",
  levels: [...googleNoOffThinkingLevels],
};
const TOGGLE_CAPABILITY: ThreadEffortCapability = {
  kind: "toggle",
  offLevel: "off",
  onLevel: "medium",
};
const FIXED_CAPABILITY: ThreadEffortCapability = { kind: "fixed" };
const UNKNOWN_CAPABILITY: ThreadEffortCapability = { kind: "unknown" };

/**
 * Frozen compatibility map for retired models or unversioned vendor rolling aliases
 * no longer listed in models.dev. Never add future model generations here; new models
 * resolve dynamically from ModelCatalog.
 */
const LEGACY_RETIRED_CAPABILITIES: Readonly<
  Record<string, Readonly<Record<string, ThreadEffortCapability>>>
> = {
  openai: {
    o1: LEVELS_NO_OFF,
    "o1-mini": LEVELS_NO_OFF,
    "o1-pro": LEVELS_NO_OFF,
    "o1-preview": LEVELS_NO_OFF,
    "o4-mini": LEVELS_NO_OFF,
    "gpt-3.5-turbo": FIXED_CAPABILITY,
    "gpt-4": FIXED_CAPABILITY,
    "gpt-4-turbo": FIXED_CAPABILITY,
    "gpt-5-chat": FIXED_CAPABILITY,
  },
  anthropic: {
    "claude-3-7-sonnet": LEVELS_WITH_OFF,
    "claude-2": FIXED_CAPABILITY,
    "claude-2.0": FIXED_CAPABILITY,
    "claude-2.1": FIXED_CAPABILITY,
    "claude-3-opus": FIXED_CAPABILITY,
    "claude-3-sonnet": FIXED_CAPABILITY,
    "claude-3-haiku": FIXED_CAPABILITY,
    "claude-3-5-opus": FIXED_CAPABILITY,
    "claude-3-5-sonnet": FIXED_CAPABILITY,
    "claude-3-5-haiku": FIXED_CAPABILITY,
  },
  google: {
    "gemini-1.5-pro": FIXED_CAPABILITY,
    "gemini-1.5-flash": FIXED_CAPABILITY,
    "gemini-2.0-flash": FIXED_CAPABILITY,
    "gemini-2.0-pro": FIXED_CAPABILITY,
  },
  deepseek: {
    "deepseek-chat": TOGGLE_CAPABILITY,
    "deepseek-reasoner": TOGGLE_CAPABILITY,
    "deepseek-r1": TOGGLE_CAPABILITY,
    "deepseek-v3": TOGGLE_CAPABILITY,
    "deepseek-v3.1": TOGGLE_CAPABILITY,
    "deepseek-v3.2": TOGGLE_CAPABILITY,
  },
  xai: {
    "grok-3": FIXED_CAPABILITY,
    "grok-4-1": FIXED_CAPABILITY,
    "grok-4.20": FIXED_CAPABILITY,
    "grok-4.20-reasoning": FIXED_CAPABILITY,
    "grok-4.20-non-reasoning": FIXED_CAPABILITY,
    "grok-4.20-multi-agent": LEVELS_NO_OFF,
    "grok-3-mini": LEVELS_WITH_OFF,
    "grok-3-mini-fast": LEVELS_WITH_OFF,
    "grok-3-mini-beta": LEVELS_WITH_OFF,
    "grok-4": LEVELS_WITH_OFF,
    "grok-4-reasoning": LEVELS_WITH_OFF,
    "grok-4-fast-reasoning": LEVELS_WITH_OFF,
  },
  qwen: {
    "qwen-turbo": LEVELS_WITH_OFF,
    "qwen3-max": LEVELS_WITH_OFF,
  },
};

function stripValidLegacyAliasSuffix(value: string): string | undefined {
  if (LATEST_SUFFIX_PATTERN.test(value)) {
    return value.replace(LATEST_SUFFIX_PATTERN, "");
  }
  const hyphenated = HYPHENATED_DATE_SUFFIX_PATTERN.exec(value);
  if (hyphenated !== null) {
    return isValidIsoCalendarDateSuffix(hyphenated[1], hyphenated[2], hyphenated[3])
      ? value.slice(0, hyphenated.index)
      : undefined;
  }
  const compact = COMPACT_DATE_SUFFIX_PATTERN.exec(value);
  if (compact !== null) {
    return isValidIsoCalendarDateSuffix(compact[1], compact[2], compact[3])
      ? value.slice(0, compact.index)
      : undefined;
  }
  return undefined;
}

function resolveLegacyRetiredCapability(
  provider: string,
  modelName: string,
): ThreadEffortCapability | undefined {
  const table = LEGACY_RETIRED_CAPABILITIES[provider];
  if (table === undefined) {
    return undefined;
  }
  const trimmed = modelName.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const initial = provider === "google" ? normalizeGoogleModelId(trimmed) : trimmed.toLowerCase();
  if (provider === "xai") {
    if (XAI_LEGACY_GROK_420_FIXED_NON_REASONING_PATTERN.test(initial)) {
      return FIXED_CAPABILITY;
    }
    if (XAI_LEGACY_GROK_420_MULTI_AGENT_PATTERN.test(initial)) {
      return LEVELS_NO_OFF;
    }
    if (XAI_LEGACY_GROK_420_FIXED_REASONING_PATTERN.test(initial)) {
      return FIXED_CAPABILITY;
    }
  }
  let current: string | undefined = initial;
  while (current !== undefined && current.length > 0) {
    const matched = table[current];
    if (matched !== undefined) {
      return matched;
    }
    current = stripValidLegacyAliasSuffix(current);
  }
  return undefined;
}

export function resolveModelCatalogEntry(
  provider: string,
  modelName: string,
  catalogData: ModelCatalogData = MODEL_CATALOG_SNAPSHOT,
): ModelCatalogEntry | undefined {
  const direct = lookupCatalogModelEntry(catalogData, provider, modelName);
  if (direct !== undefined) {
    return direct;
  }
  if (provider === "google") {
    const normalized = normalizeGoogleModelId(modelName);
    if (GOOGLE_TRAILING_VERSION_ALIAS_PATTERN.test(normalized)) {
      const base = normalized.replace(GOOGLE_TRAILING_VERSION_ALIAS_PATTERN, "");
      if (base.length > 0) {
        return lookupCatalogModelEntry(catalogData, provider, base);
      }
    }
  }
  return undefined;
}

interface ParsedReasoningSignals {
  readonly hasToggle: boolean;
  readonly effortValues: readonly string[] | undefined;
  readonly budgetOption:
    | Extract<ModelCatalogReasoningOption, { type: "budget_tokens" }>
    | undefined;
}

function parseReasoningSignals(
  options: readonly ModelCatalogReasoningOption[],
): ParsedReasoningSignals {
  let hasToggle = false;
  let effortValues: readonly string[] | undefined;
  let budgetOption: Extract<ModelCatalogReasoningOption, { type: "budget_tokens" }> | undefined;
  for (const option of options) {
    if (option.type === "toggle") {
      hasToggle = true;
    } else if (option.type === "effort") {
      effortValues = option.values;
    } else {
      budgetOption = option;
    }
  }
  return { hasToggle, effortValues, budgetOption };
}

function toOrderedUniqueLevels(levels: readonly ApiThinkingLevel[]): readonly ApiThinkingLevel[] {
  return ORDERED_API_LEVELS.filter((candidate) => levels.includes(candidate));
}

function toCapabilityFromLevels(levels: readonly ApiThinkingLevel[]): ThreadEffortCapability {
  const ordered = toOrderedUniqueLevels(levels);
  return ordered.length >= 2 ? { kind: "levels", levels: [...ordered] } : FIXED_CAPABILITY;
}

function intersectLegacyEffortValues(
  effortValues: readonly string[],
  allowNoneAsOff: boolean,
): readonly LegacyThinkingLevel[] {
  const result: LegacyThinkingLevel[] = [];
  if (allowNoneAsOff && effortValues.includes("none")) {
    result.push("off");
  }
  for (const level of googleNoOffThinkingLevels) {
    if (effortValues.includes(level)) {
      result.push(level);
    }
  }
  return result;
}

function isGemini3LegacyOffAlias(modelName: string): boolean {
  return GOOGLE_LEGACY_3_OFF_ALIAS_PATTERN.test(normalizeGoogleModelId(modelName));
}

function intersectGoogleEffortSignals(
  { hasToggle, effortValues }: Pick<ParsedReasoningSignals, "hasToggle" | "effortValues">,
  modelName: string,
): readonly ApiThinkingLevel[] | undefined {
  if (effortValues === undefined || effortValues.length === 0) {
    return undefined;
  }
  const levels: ApiThinkingLevel[] = [];
  for (const level of googleXhighThinkingLevels) {
    if (effortValues.includes(level)) {
      levels.push(level);
    }
  }
  const hasNativeOff =
    hasToggle || effortValues.includes("none") || effortValues.includes("minimal");
  if (hasNativeOff || (isGemini3LegacyOffAlias(modelName) && levels.includes("low"))) {
    levels.unshift("off");
  }
  const ordered = toOrderedUniqueLevels(levels);
  return ordered.length > 0 ? ordered : undefined;
}

type CatalogCapabilityResolver = (
  signals: ParsedReasoningSignals,
  modelName: string,
) => ThreadEffortCapability;

const CATALOG_CAPABILITY_RESOLVERS: Readonly<Record<string, CatalogCapabilityResolver>> = {
  qwen: ({ hasToggle, effortValues, budgetOption }) => {
    const canDisable =
      hasToggle || effortValues?.includes("none") === true || budgetOption?.min === 0;
    if (budgetOption !== undefined) {
      return canDisable ? LEVELS_WITH_OFF : LEVELS_NO_OFF;
    }
    if (canDisable) {
      return TOGGLE_CAPABILITY;
    }
    return FIXED_CAPABILITY;
  },
  openai: ({ effortValues }) => {
    if (effortValues === undefined) {
      return FIXED_CAPABILITY;
    }
    return toCapabilityFromLevels(intersectLegacyEffortValues(effortValues, true));
  },
  xai: ({ effortValues }) => {
    if (effortValues === undefined) {
      return FIXED_CAPABILITY;
    }
    return toCapabilityFromLevels(intersectLegacyEffortValues(effortValues, true));
  },
  anthropic: ({ hasToggle, effortValues, budgetOption }) => {
    const canDisable = hasToggle || effortValues?.includes("none") === true;
    if (effortValues !== undefined) {
      const levels: ApiThinkingLevel[] = [];
      if (canDisable) {
        levels.push("off");
      }
      for (const level of googleNoOffThinkingLevels) {
        if (effortValues.includes(level)) {
          levels.push(level);
        }
      }
      return toCapabilityFromLevels(levels);
    }
    if (budgetOption !== undefined) {
      return canDisable ? LEVELS_WITH_OFF : LEVELS_NO_OFF;
    }
    return canDisable ? TOGGLE_CAPABILITY : FIXED_CAPABILITY;
  },
  google: (signals, modelName) => {
    const effortLevels = intersectGoogleEffortSignals(signals, modelName);
    if (effortLevels !== undefined) {
      return toCapabilityFromLevels(effortLevels);
    }
    if (signals.budgetOption !== undefined) {
      const canDisable = signals.hasToggle || signals.budgetOption.min === 0;
      return canDisable ? LEVELS_WITH_OFF : LEVELS_NO_OFF;
    }
    return signals.hasToggle ? TOGGLE_CAPABILITY : FIXED_CAPABILITY;
  },
  deepseek: ({ hasToggle, effortValues }) => {
    if (hasToggle || effortValues?.includes("none") === true) {
      return TOGGLE_CAPABILITY;
    }
    return FIXED_CAPABILITY;
  },
};

function resolveEffortCapabilityFromCatalogEntry(
  provider: string,
  modelName: string,
  entry: ModelCatalogEntry | undefined,
): ThreadEffortCapability | undefined {
  if (entry === undefined) {
    return undefined;
  }
  if (entry.reasoning === false) {
    return FIXED_CAPABILITY;
  }
  if (entry.reasoningOptions === undefined) {
    return undefined;
  }
  if (entry.reasoningOptions.length === 0) {
    return FIXED_CAPABILITY;
  }
  const resolver = CATALOG_CAPABILITY_RESOLVERS[provider];
  if (resolver === undefined) {
    return undefined;
  }
  return resolver(parseReasoningSignals(entry.reasoningOptions), modelName);
}

/**
 * Resolves the public per-thread effort capability for an API provider/model pair by
 * intersecting ModelCatalog metadata with the protocol options Core's adapter actually sends.
 * Retired/rolling legacy aliases fall back to the frozen compatibility table; unknown custom
 * model IDs return `{ kind: "unknown" }`.
 */
export function resolveCatalogThreadEffortCapability(
  providerName: string,
  modelName: string,
  catalogData: ModelCatalogData = MODEL_CATALOG_SNAPSHOT,
): ThreadEffortCapability {
  if (providerName === "lmstudio") {
    return FIXED_CAPABILITY;
  }
  const trimmed = modelName.trim();
  if (trimmed.length === 0) {
    return UNKNOWN_CAPABILITY;
  }
  const entry = resolveModelCatalogEntry(providerName, trimmed, catalogData);
  const fromCatalog = resolveEffortCapabilityFromCatalogEntry(providerName, trimmed, entry);
  if (fromCatalog !== undefined) {
    return fromCatalog;
  }
  return resolveLegacyRetiredCapability(providerName, trimmed) ?? UNKNOWN_CAPABILITY;
}

/**
 * Intersects OpenAI reasoning models whose minimum effort exceeds `low` (such as Pro tiers:
 * `gpt-5-pro` -> `high`, `gpt-5.2/5.4/5.5-pro` -> `medium, high`) with Core-sendable levels.
 */
export function resolveOpenAiProThinkingLevels(
  modelName: string,
  catalogData: ModelCatalogData = MODEL_CATALOG_SNAPSHOT,
): readonly LegacyThinkingLevel[] | undefined {
  const entry = resolveModelCatalogEntry("openai", modelName, catalogData);
  if (entry?.reasoning !== true || entry.reasoningOptions === undefined) {
    return undefined;
  }
  const { effortValues } = parseReasoningSignals(entry.reasoningOptions);
  if (effortValues === undefined) {
    return undefined;
  }
  const intersected = intersectLegacyEffortValues(effortValues, true);
  if (intersected.length === 0 || intersected.includes("off") || intersected.includes("low")) {
    return undefined;
  }
  return intersected;
}

export function supportsGoogleXhighThinking(
  modelName: string,
  catalogData: ModelCatalogData = MODEL_CATALOG_SNAPSHOT,
): boolean {
  const entry = resolveModelCatalogEntry("google", modelName, catalogData);
  if (entry?.reasoning !== true || entry.reasoningOptions === undefined) {
    return false;
  }
  const { effortValues } = parseReasoningSignals(entry.reasoningOptions);
  return effortValues?.includes("xhigh") === true;
}

export function requiresGoogleThinking(
  modelName: string,
  catalogData: ModelCatalogData = MODEL_CATALOG_SNAPSHOT,
): boolean {
  if (isGemini3LegacyOffAlias(modelName)) {
    return false;
  }
  const entry = resolveModelCatalogEntry("google", modelName, catalogData);
  if (entry?.reasoning !== true || entry.reasoningOptions === undefined) {
    return false;
  }
  const { hasToggle, effortValues } = parseReasoningSignals(entry.reasoningOptions);
  if (effortValues === undefined || effortValues.length === 0) {
    return false;
  }
  return !hasToggle && !effortValues.includes("none") && !effortValues.includes("minimal");
}

export function requiresXaiChatThinking(
  modelName: string,
  catalogData: ModelCatalogData = MODEL_CATALOG_SNAPSHOT,
): boolean {
  const entry = resolveModelCatalogEntry("xai", modelName, catalogData);
  if (entry?.reasoning !== true || entry.reasoningOptions === undefined) {
    return false;
  }
  const { effortValues } = parseReasoningSignals(entry.reasoningOptions);
  return effortValues !== undefined && !effortValues.includes("none");
}

export function assertXaiChatThinkingSupported(
  modelName: string,
  level: LegacyThinkingLevel,
  catalogData: ModelCatalogData = MODEL_CATALOG_SNAPSHOT,
): void {
  if (level === "off" && requiresXaiChatThinking(modelName, catalogData)) {
    throw new UnsupportedThinkingLevelError(
      `模型 ${modelName} 不支持关闭思考。请将 runtime.thinking-level 设为 low 或更高。`,
    );
  }
}

function isAllowedThinkingLevel<T extends ThinkingLevel>(
  level: ThinkingLevel,
  allowed: readonly T[],
): level is T {
  return allowed.some((candidate) => candidate === level);
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return runtimeThinkingLevels.some((level) => level === value);
}

export function isLegacyThinkingLevel(level: ThinkingLevel): level is LegacyThinkingLevel {
  return isAllowedThinkingLevel(level, legacyThinkingLevels);
}

export function isGoogleXhighThinkingLevel(
  level: ThinkingLevel,
): level is GoogleXhighThinkingLevel {
  return isAllowedThinkingLevel(level, googleXhighThinkingLevels);
}

export function resolveGoogleEffortThinkingLevels(
  modelName: string,
  catalogData: ModelCatalogData = MODEL_CATALOG_SNAPSHOT,
): readonly ApiThinkingLevel[] | undefined {
  const entry = resolveModelCatalogEntry("google", modelName, catalogData);
  if (entry?.reasoning !== true || entry.reasoningOptions === undefined) {
    return undefined;
  }
  return intersectGoogleEffortSignals(parseReasoningSignals(entry.reasoningOptions), modelName);
}

export function requireGoogleEffortThinkingLevel(
  level: ThinkingLevel,
  modelName: string,
  allowed: readonly ApiThinkingLevel[],
): ApiThinkingLevel {
  if (!isAllowedThinkingLevel(level, allowed)) {
    throw new UnsupportedThinkingLevelError(
      `模型 ${modelName} 不支持推理强度 "${level}"；可选档位：${allowed.join(", ")}。`,
    );
  }
  return level;
}

export function apiThinkingLevels(
  provider: string,
  modelName?: string,
  catalogData: ModelCatalogData = MODEL_CATALOG_SNAPSHOT,
): readonly ApiThinkingLevel[] {
  if (provider === "google" && modelName !== undefined) {
    const googleEffortLevels = resolveGoogleEffortThinkingLevels(modelName, catalogData);
    if (googleEffortLevels !== undefined) {
      return googleEffortLevels;
    }
    if (supportsGoogleXhighThinking(modelName, catalogData)) {
      return googleXhighThinkingLevels;
    }
    if (requiresGoogleThinking(modelName, catalogData)) {
      return googleNoOffThinkingLevels;
    }
  }
  if (provider === "openai" && modelName !== undefined) {
    const proLevels = resolveOpenAiProThinkingLevels(modelName, catalogData);
    if (proLevels !== undefined) {
      return proLevels;
    }
  }
  return legacyThinkingLevels;
}

export function defaultApiThinkingLevel(
  provider: string,
  modelName?: string,
  catalogData: ModelCatalogData = MODEL_CATALOG_SNAPSHOT,
): ApiThinkingLevel {
  const allowed = apiThinkingLevels(provider, modelName, catalogData);
  if (allowed.includes("medium")) {
    return "medium";
  }
  return allowed[0] ?? "medium";
}

export function requireLegacyThinkingLevel(
  level: ThinkingLevel,
  provider: string,
): LegacyThinkingLevel {
  if (!isLegacyThinkingLevel(level)) {
    throw new UnsupportedThinkingLevelError(
      `API Provider "${provider}" 不支持推理强度 "${level}"；可选档位：${legacyThinkingLevels.join(", ")}。`,
    );
  }
  return level;
}

export function requireGoogleRequiredThinkingLevel(
  level: ThinkingLevel,
  modelName: string,
  catalogData: ModelCatalogData = MODEL_CATALOG_SNAPSHOT,
): GoogleXhighThinkingLevel {
  const allowed = supportsGoogleXhighThinking(modelName, catalogData)
    ? googleXhighThinkingLevels
    : googleNoOffThinkingLevels;
  if (!isAllowedThinkingLevel(level, allowed)) {
    throw new UnsupportedThinkingLevelError(
      `模型 ${modelName} 不支持推理强度 "${level}"；可选档位：${allowed.join(", ")}。`,
    );
  }
  return level;
}

export function requireOpenAiProThinkingLevel(
  level: ThinkingLevel,
  modelName: string,
  allowed: readonly LegacyThinkingLevel[],
): LegacyThinkingLevel {
  if (!isAllowedThinkingLevel(level, allowed)) {
    throw new UnsupportedThinkingLevelError(
      `模型 ${modelName} 不支持推理强度 "${level}"；可选档位：${allowed.join(", ")}。`,
    );
  }
  return level;
}

export function requireApiThinkingLevel(
  level: ThinkingLevel,
  provider: string,
  modelName?: string,
  catalogData: ModelCatalogData = MODEL_CATALOG_SNAPSHOT,
): ApiThinkingLevel {
  if (provider === "google" && modelName !== undefined) {
    const googleEffortLevels = resolveGoogleEffortThinkingLevels(modelName, catalogData);
    if (googleEffortLevels !== undefined) {
      return requireGoogleEffortThinkingLevel(level, modelName, googleEffortLevels);
    }
    if (requiresGoogleThinking(modelName, catalogData)) {
      return requireGoogleRequiredThinkingLevel(level, modelName, catalogData);
    }
  }
  if (provider === "openai" && modelName !== undefined) {
    const proLevels = resolveOpenAiProThinkingLevels(modelName, catalogData);
    if (proLevels !== undefined) {
      return requireOpenAiProThinkingLevel(level, modelName, proLevels);
    }
  }
  return requireLegacyThinkingLevel(level, provider);
}

function isSameEffectiveApiModel(
  leftProvider: string,
  leftModel: string | undefined,
  rightProvider: string,
  rightModel: string | undefined,
): boolean {
  if (leftProvider !== rightProvider) return false;
  if (leftModel === undefined || rightModel === undefined) return leftModel === rightModel;
  if (leftProvider === "google") {
    return normalizeGoogleModelId(leftModel) === normalizeGoogleModelId(rightModel);
  }
  return leftModel.trim().toLowerCase() === rightModel.trim().toLowerCase();
}

function requireChatOrSamplingThinkingLevel(
  level: ThinkingLevel,
  provider: string,
  modelName?: string,
  catalogData: ModelCatalogData = MODEL_CATALOG_SNAPSHOT,
): ApiThinkingLevel {
  const validated = requireApiThinkingLevel(level, provider, modelName, catalogData);
  if (provider === "xai" && modelName !== undefined && validated !== "xhigh") {
    assertXaiChatThinkingSupported(modelName, validated, catalogData);
  }
  return validated;
}

/** ask/run own an API model, not the subscription or distinct chat model selected in runtime. */
export function apiSamplingThinkingLevel(
  runtime: {
    readonly provider?: string | undefined;
    readonly model?: string | undefined;
    readonly thinkingLevel: ThinkingLevel;
  },
  apiProvider: string,
  warn: (message: string) => void,
  apiModel?: string,
  catalogData: ModelCatalogData = MODEL_CATALOG_SNAPSHOT,
): ApiThinkingLevel {
  const fallbackLevel = defaultApiThinkingLevel(apiProvider, apiModel, catalogData);
  const sourceProvider = runtime.provider ?? apiProvider;
  if (sourceProvider === "chatgpt" || sourceProvider === "lmstudio") {
    const sourceDisplay = sourceProvider === "chatgpt" ? "ChatGPT" : "LM Studio";
    if (runtime.thinkingLevel === "xhigh" || runtime.thinkingLevel === "max") {
      if (sourceProvider === "chatgpt") {
        warn(
          `${sourceDisplay} 聊天强度 ${runtime.thinkingLevel} 不适用于独立 API Sampling；ask/run 的 ${apiProvider} 模型使用默认 ${fallbackLevel}，不切换模型或授权通道。`,
        );
      }
      return fallbackLevel;
    }
    try {
      return requireChatOrSamplingThinkingLevel(
        runtime.thinkingLevel,
        apiProvider,
        apiModel,
        catalogData,
      );
    } catch (error) {
      if (!(error instanceof UnsupportedThinkingLevelError)) throw error;
      const targetLabel = apiModel ? `${apiProvider}/${apiModel}` : apiProvider;
      if (sourceProvider === "chatgpt") {
        warn(
          `${sourceDisplay} 聊天强度 ${runtime.thinkingLevel} 不适用于独立 API Sampling 模型 ${targetLabel}；ask/run 使用默认 ${fallbackLevel}，不切换模型或授权通道。`,
        );
      }
      return fallbackLevel;
    }
  }

  const sourceModel = runtime.model ?? apiModel;
  const validatedSourceLevel = requireChatOrSamplingThinkingLevel(
    runtime.thinkingLevel,
    sourceProvider,
    sourceModel,
    catalogData,
  );
  if (isSameEffectiveApiModel(sourceProvider, sourceModel, apiProvider, apiModel)) {
    return validatedSourceLevel;
  }

  try {
    return requireChatOrSamplingThinkingLevel(
      validatedSourceLevel,
      apiProvider,
      apiModel,
      catalogData,
    );
  } catch (error) {
    if (!(error instanceof UnsupportedThinkingLevelError)) throw error;
    const sourceLabel = sourceModel ? `${sourceProvider}/${sourceModel}` : sourceProvider;
    const targetLabel = apiModel ? `${apiProvider}/${apiModel}` : apiProvider;
    warn(
      `聊天模型 ${sourceLabel} 的推理强度 ${validatedSourceLevel} 不适用于独立 API Sampling 模型 ${targetLabel}；ask/run 使用默认 ${fallbackLevel}，不切换模型或授权通道。`,
    );
    return fallbackLevel;
  }
}

export function chatGptThinkingLevels(model?: {
  readonly reasoningEfforts?: readonly string[] | undefined;
}): readonly ThinkingLevel[] {
  const efforts = model?.reasoningEfforts;
  if (efforts === undefined) return legacyThinkingLevels;
  return runtimeThinkingLevels.filter((level) =>
    efforts.includes(level === "off" ? "none" : level),
  );
}

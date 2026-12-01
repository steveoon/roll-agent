import { z } from "zod";
import { MODEL_CATALOG_SNAPSHOT } from "./model-catalog-snapshot.ts";

export { MODEL_CATALOG_SNAPSHOT };

export const MODEL_CATALOG_SOURCE_URL = "https://models.dev/api.json";
export const MODEL_CATALOG_SCHEMA_VERSION = 2 as const;

export const MODEL_CATALOG_PROVIDER_IDS = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "xai",
  "alibaba-cn",
  "alibaba",
] as const;

export type ModelCatalogProviderId = (typeof MODEL_CATALOG_PROVIDER_IDS)[number];

const CATALOG_PROVIDER_KEYS: Readonly<Record<string, readonly ModelCatalogProviderId[]>> = {
  openai: ["openai"],
  anthropic: ["anthropic"],
  google: ["google"],
  deepseek: ["deepseek"],
  xai: ["xai"],
  qwen: ["alibaba-cn", "alibaba"],
};

const modelCatalogLimitSchema = z.object({
  context: z.number().int().positive(),
  input: z.number().int().positive().optional(),
});

export const modelCatalogReasoningOptionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("toggle") }),
  z.object({
    type: z.literal("effort"),
    values: z.array(z.string().min(1)).min(1),
  }),
  z.object({
    type: z.literal("budget_tokens"),
    min: z.number().int().nonnegative().optional(),
    max: z.number().int().positive().optional(),
  }),
]);

export const modelCatalogEntrySchema = z.object({
  context: z.number().int().positive(),
  input: z.number().int().positive().optional(),
  reasoning: z.boolean().optional(),
  reasoningOptions: z.array(modelCatalogReasoningOptionSchema).optional(),
});

export const modelCatalogDataSchema = z.object({
  version: z.number().int().positive().optional(),
  fetchedAt: z.string().datetime(),
  providers: z.record(z.string(), z.record(z.string(), modelCatalogEntrySchema)),
});

export type ModelCatalogReasoningOption = z.infer<typeof modelCatalogReasoningOptionSchema>;
export type ModelCatalogEntry = z.infer<typeof modelCatalogEntrySchema>;
export type ModelCatalogLimit = ModelCatalogEntry;
export type ModelCatalogData = z.infer<typeof modelCatalogDataSchema>;

const rawCatalogSchema = z.record(
  z.string(),
  z.object({
    models: z.record(
      z.string(),
      z.object({
        limit: z.unknown().optional(),
        reasoning: z.unknown().optional(),
        reasoning_options: z.unknown().optional(),
      }),
    ),
  }),
);

function isCatalogProviderId(value: string): value is ModelCatalogProviderId {
  return MODEL_CATALOG_PROVIDER_IDS.some((candidate) => candidate === value);
}

function parseRawReasoningOptions(
  rawOptions: unknown,
): readonly ModelCatalogReasoningOption[] | undefined {
  if (!Array.isArray(rawOptions)) {
    return undefined;
  }
  if (rawOptions.length === 0) {
    return [];
  }
  const parsed: ModelCatalogReasoningOption[] = [];
  for (const item of rawOptions) {
    const result = modelCatalogReasoningOptionSchema.safeParse(item);
    if (result.success) {
      parsed.push(result.data);
    }
  }
  return parsed.length > 0 ? parsed : undefined;
}

export function trimModelCatalog(raw: unknown, fetchedAt: string): ModelCatalogData {
  const parsed = rawCatalogSchema.parse(raw);
  const providers: Record<string, Record<string, ModelCatalogEntry>> = {};
  for (const [providerId, provider] of Object.entries(parsed)) {
    if (!isCatalogProviderId(providerId)) {
      continue;
    }
    const models: Record<string, ModelCatalogEntry> = {};
    for (const [modelId, model] of Object.entries(provider.models)) {
      const limit = modelCatalogLimitSchema.safeParse(model.limit);
      if (limit.success) {
        const reasoning = typeof model.reasoning === "boolean" ? model.reasoning : undefined;
        const reasoningOptions = parseRawReasoningOptions(model.reasoning_options);
        models[modelId] = {
          context: limit.data.context,
          ...(limit.data.input !== undefined ? { input: limit.data.input } : {}),
          ...(reasoning !== undefined ? { reasoning } : {}),
          ...(reasoningOptions !== undefined ? { reasoningOptions: [...reasoningOptions] } : {}),
        };
      }
    }
    if (Object.keys(models).length > 0) {
      providers[providerId] = models;
    }
  }
  const data = modelCatalogDataSchema.parse({
    version: MODEL_CATALOG_SCHEMA_VERSION,
    fetchedAt,
    providers,
  });
  if (!hasCatalogModels(data)) {
    throw new Error("model catalog contains no supported models");
  }
  return data;
}

function catalogModelCount(data: ModelCatalogData): number {
  return Object.values(data.providers).reduce(
    (count, models) => count + Object.keys(models).length,
    0,
  );
}

export function hasCatalogModels(data: ModelCatalogData): boolean {
  return catalogModelCount(data) > 0;
}

export function isValidIsoCalendarDateSuffix(
  yearText: string | undefined,
  monthText: string | undefined,
  dayText: string | undefined,
): boolean {
  if (yearText === undefined && monthText === undefined && dayText === undefined) {
    return true;
  }
  if (yearText === undefined || monthText === undefined || dayText === undefined) {
    return false;
  }
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * Normalize a Google model identifier to its terminal segment so resource prefixes like
 * `projects/<project>/.../models/<model>` cannot pollute capability matching, while keeping
 * `models/`, dot-prefixed aliases (e.g. `google.gemini-...`), and version suffixes intact.
 */
export function normalizeGoogleModelId(modelName: string): string {
  const trimmed = modelName.trim();
  const slashIndex = trimmed.lastIndexOf("/");
  const segment = (slashIndex === -1 ? trimmed : trimmed.slice(slashIndex + 1)).toLowerCase();
  if (segment.startsWith("gemini-")) {
    return segment;
  }
  const dotIndex = segment.lastIndexOf(".gemini-");
  return dotIndex === -1 ? segment : segment.slice(dotIndex + 1);
}

const COMPACT_DATE_SUFFIX_PATTERN = /-(\d{4})(\d{2})(\d{2})$/u;
const HYPHENATED_DATE_SUFFIX_PATTERN = /-(\d{4})-(\d{2})-(\d{2})$/u;
const LATEST_SUFFIX_PATTERN = /-latest$/iu;

function stripModelDateOrLatestSuffix(value: string): string | undefined {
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

function modelNameCandidates(provider: string, modelName: string): readonly string[] {
  const trimmed = modelName.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const initial = provider === "google" ? normalizeGoogleModelId(trimmed) : trimmed;
  if (initial.length === 0) {
    return [];
  }
  const candidates = [initial];
  let current = initial;
  while (true) {
    const next = stripModelDateOrLatestSuffix(current);
    if (next === undefined || next.length === 0) {
      return candidates;
    }
    candidates.push(next);
    current = next;
  }
}

function findProviderModelEntry(
  models: Readonly<Record<string, ModelCatalogEntry>>,
  candidate: string,
): ModelCatalogEntry | undefined {
  const exact = models[candidate];
  if (exact !== undefined) {
    return exact;
  }
  const lower = candidate.toLowerCase();
  if (lower !== candidate) {
    const lowerExact = models[lower];
    if (lowerExact !== undefined) {
      return lowerExact;
    }
  }
  for (const [id, entry] of Object.entries(models)) {
    if (id.toLowerCase() === lower) {
      return entry;
    }
  }
  return undefined;
}

export function lookupCatalogModelEntry(
  data: ModelCatalogData,
  provider: string,
  modelName: string,
): ModelCatalogEntry | undefined {
  const keys = CATALOG_PROVIDER_KEYS[provider] ?? [provider];
  const candidates = modelNameCandidates(provider, modelName);
  for (const key of keys) {
    const models = data.providers[key];
    if (!models) {
      continue;
    }
    for (const candidate of candidates) {
      const entry = findProviderModelEntry(models, candidate);
      if (entry !== undefined) {
        return entry;
      }
    }
  }
  return undefined;
}

export function lookupCatalogContextWindow(
  data: ModelCatalogData,
  provider: string,
  modelName: string,
): number | undefined {
  const entry = lookupCatalogModelEntry(data, provider, modelName);
  return entry === undefined ? undefined : (entry.input ?? entry.context);
}

export function catalogSchemaVersion(data: ModelCatalogData): number {
  return data.version ?? 1;
}

export function parseCachedModelCatalog(rawJson: string): ModelCatalogData | undefined {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    const result = modelCatalogDataSchema.safeParse(parsed);
    return result.success && hasCatalogModels(result.data) ? result.data : undefined;
  } catch {
    return undefined;
  }
}

export function isUsableCachedModelCatalog(
  cached: ModelCatalogData,
  snapshot: ModelCatalogData = MODEL_CATALOG_SNAPSHOT,
  nowMs: number = Date.now(),
): boolean {
  if (catalogSchemaVersion(cached) < catalogSchemaVersion(snapshot)) {
    return false;
  }
  const fetchedAtMs = Date.parse(cached.fetchedAt);
  return fetchedAtMs <= nowMs && fetchedAtMs > Date.parse(snapshot.fetchedAt);
}

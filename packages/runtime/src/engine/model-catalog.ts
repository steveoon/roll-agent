import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import {
  catalogSchemaVersion,
  hasCatalogModels,
  isUsableCachedModelCatalog,
  lookupCatalogContextWindow,
  lookupCatalogModelEntry,
  MODEL_CATALOG_PROVIDER_IDS,
  MODEL_CATALOG_SCHEMA_VERSION,
  MODEL_CATALOG_SNAPSHOT,
  MODEL_CATALOG_SOURCE_URL,
  modelCatalogDataSchema,
  modelCatalogEntrySchema,
  modelCatalogReasoningOptionSchema,
  normalizeGoogleModelId,
  isValidIsoCalendarDateSuffix,
  parseCachedModelCatalog,
  trimModelCatalog,
  type ModelCatalogData,
  type ModelCatalogEntry,
  type ModelCatalogLimit,
  type ModelCatalogProviderId,
  type ModelCatalogReasoningOption,
} from "./model-catalog-data.ts";

export {
  catalogSchemaVersion,
  hasCatalogModels,
  isUsableCachedModelCatalog,
  isValidIsoCalendarDateSuffix,
  lookupCatalogContextWindow,
  lookupCatalogModelEntry,
  MODEL_CATALOG_PROVIDER_IDS,
  MODEL_CATALOG_SCHEMA_VERSION,
  MODEL_CATALOG_SNAPSHOT,
  MODEL_CATALOG_SOURCE_URL,
  modelCatalogDataSchema,
  modelCatalogEntrySchema,
  modelCatalogReasoningOptionSchema,
  normalizeGoogleModelId,
  parseCachedModelCatalog,
  trimModelCatalog,
};
export type {
  ModelCatalogData,
  ModelCatalogEntry,
  ModelCatalogLimit,
  ModelCatalogProviderId,
  ModelCatalogReasoningOption,
};

export const MODEL_CATALOG_REFRESH_RESULTS = {
  skipped: "skipped",
  refreshed: "refreshed",
  failed: "failed",
} as const;

export type ModelCatalogRefreshResult =
  (typeof MODEL_CATALOG_REFRESH_RESULTS)[keyof typeof MODEL_CATALOG_REFRESH_RESULTS];

export const HOST_MODEL_WINDOW_KINDS = {
  unmanaged: "unmanaged",
  known: "known",
  unknown: "unknown",
} as const;

export type HostModelWindowKind =
  (typeof HOST_MODEL_WINDOW_KINDS)[keyof typeof HOST_MODEL_WINDOW_KINDS];

export type HostModelWindowLookup =
  | { readonly kind: typeof HOST_MODEL_WINDOW_KINDS.unmanaged }
  | { readonly kind: typeof HOST_MODEL_WINDOW_KINDS.known; readonly window: number }
  | { readonly kind: typeof HOST_MODEL_WINDOW_KINDS.unknown };

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10_000;

export interface ModelCatalogOptions {
  readonly snapshot: ModelCatalogData;
  readonly cachePath?: string;
  readonly ttlMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

export function defaultModelCatalogCachePath(): string {
  return resolve(homedir(), ".roll-agent", "cache", "model-catalog.json");
}

function readCachedCatalog(cachePath: string): ModelCatalogData | undefined {
  try {
    return parseCachedModelCatalog(readFileSync(cachePath, "utf8"));
  } catch {
    return undefined;
  }
}

export class ModelCatalog {
  private readonly snapshot: ModelCatalogData;
  private readonly cachePath: string | undefined;
  private readonly ttlMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private current: ModelCatalogData | undefined;

  constructor(options: ModelCatalogOptions) {
    this.snapshot = options.snapshot;
    this.cachePath = options.cachePath;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  data(): ModelCatalogData {
    if (this.current) {
      return this.current;
    }
    const cached = this.cachePath === undefined ? undefined : readCachedCatalog(this.cachePath);
    this.current =
      cached && isUsableCachedModelCatalog(cached, this.snapshot, this.now())
        ? cached
        : this.snapshot;
    return this.current;
  }

  lookupEntry(provider: string, modelName: string): ModelCatalogEntry | undefined {
    return lookupCatalogModelEntry(this.data(), provider, modelName);
  }

  lookup(provider: string, modelName: string): number | undefined {
    return lookupCatalogContextWindow(this.data(), provider, modelName);
  }

  lookupHostWindow(_provider: string, _modelName: string): HostModelWindowLookup {
    return { kind: HOST_MODEL_WINDOW_KINDS.unmanaged };
  }

  async refreshIfStale(signal?: AbortSignal): Promise<ModelCatalogRefreshResult> {
    if (signal?.aborted) return MODEL_CATALOG_REFRESH_RESULTS.skipped;
    const cachePath = this.cachePath;
    if (cachePath === undefined) {
      return MODEL_CATALOG_REFRESH_RESULTS.skipped;
    }
    const nowMs = this.now();
    const cached = readCachedCatalog(cachePath);
    if (cached !== undefined && isUsableCachedModelCatalog(cached, this.snapshot, nowMs)) {
      this.current = cached;
    }
    const cacheSchemaOutdated =
      cached !== undefined && catalogSchemaVersion(cached) < catalogSchemaVersion(this.snapshot);
    const ageMs = nowMs - Date.parse(this.data().fetchedAt);
    if (!cacheSchemaOutdated && ageMs >= 0 && ageMs < this.ttlMs) {
      return MODEL_CATALOG_REFRESH_RESULTS.skipped;
    }
    let tempPath: string | undefined;
    try {
      const response = await this.fetchImpl(MODEL_CATALOG_SOURCE_URL, {
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)])
          : AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        return MODEL_CATALOG_REFRESH_RESULTS.failed;
      }
      const next = trimModelCatalog(await response.json(), new Date(nowMs).toISOString());
      signal?.throwIfAborted();
      mkdirSync(dirname(cachePath), { recursive: true });
      tempPath = `${cachePath}.${randomUUID()}.tmp`;
      writeFileSync(tempPath, JSON.stringify(next));
      renameSync(tempPath, cachePath);
      tempPath = undefined;
      this.current = next;
      return MODEL_CATALOG_REFRESH_RESULTS.refreshed;
    } catch {
      return MODEL_CATALOG_REFRESH_RESULTS.failed;
    } finally {
      if (tempPath !== undefined) {
        try {
          rmSync(tempPath, { force: true });
        } catch {
          // Best-effort cleanup of unrenamed temp file.
        }
      }
    }
  }
}

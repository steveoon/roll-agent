import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  isUsableCachedModelCatalog,
  MODEL_CATALOG_SNAPSHOT,
  parseCachedModelCatalog,
  type ModelCatalogData,
} from "@roll-agent/runtime/model-catalog";

export function defaultDiskModelCatalogCachePath(): string {
  return resolve(homedir(), ".roll-agent", "cache", "model-catalog.json");
}

export function readDiskModelCatalogData(
  cachePath: string = defaultDiskModelCatalogCachePath(),
  nowMs: number = Date.now(),
): ModelCatalogData {
  try {
    const cached = parseCachedModelCatalog(readFileSync(cachePath, "utf8"));
    return cached !== undefined && isUsableCachedModelCatalog(cached, MODEL_CATALOG_SNAPSHOT, nowMs)
      ? cached
      : MODEL_CATALOG_SNAPSHOT;
  } catch {
    return MODEL_CATALOG_SNAPSHOT;
  }
}

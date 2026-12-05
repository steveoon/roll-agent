import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const CORE_PACKAGE_NAME = "@roll-agent/core";
const MAX_ANCESTOR_HOPS = 6;
const cachedPackageRoots = new Map<string, string>();

function isCorePackageRoot(dir: string): boolean {
  const manifestPath = join(dir, "package.json");
  if (!existsSync(manifestPath)) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf-8"));
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      "name" in parsed &&
      parsed.name === CORE_PACKAGE_NAME
    );
  } catch {
    return false;
  }
}

/**
 * Locate the `@roll-agent/core` package root from either nested `src/`/`dist/` modules
 * or bundled entrypoints whose directory depth differs from source layout.
 */
export function resolveCorePackageRoot(fromDir: string, fallbackRelative: string): string {
  const startDir = resolve(fromDir);
  const cached = cachedPackageRoots.get(startDir);
  if (cached !== undefined) {
    return cached;
  }

  let current = startDir;
  for (let hop = 0; hop <= MAX_ANCESTOR_HOPS; hop += 1) {
    if (isCorePackageRoot(current)) {
      cachedPackageRoots.set(startDir, current);
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return resolve(startDir, fallbackRelative);
}

export function readCorePackageVersion(fromDir: string, fallbackRelative: string): string {
  try {
    const manifestPath = join(resolveCorePackageRoot(fromDir, fallbackRelative), "package.json");
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf-8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "version" in parsed &&
      typeof parsed.version === "string"
    ) {
      return parsed.version;
    }
  } catch {
    // fallback
  }
  return "0.0.0";
}

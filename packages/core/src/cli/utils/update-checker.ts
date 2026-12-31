import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { homedir } from "node:os";
import { npmViewNetworkArgs, runPackageManager } from "./package-manager.ts";
import { getExecutionEnvironment } from "../../execution-environment/index.ts";
import { readCorePackageVersion } from "../../execution-environment/package-root.ts";
import {
  DISTRIBUTION_ORIGIN,
  fetchDistributionManifest,
  selectDistributionAsset,
} from "../../execution-environment/distribution.ts";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CORE_PACKAGE_NAME = "@roll-agent/core";
const DEFAULT_VIEW_TIMEOUT_MS = 10_000;

export const PUBLISHED_PACKAGE_UPDATE_STATUSES = [
  "up-to-date",
  "update-available",
  "pinned-behind",
  "unsupported-spec",
  "unknown",
] as const;
export type PublishedPackageUpdateStatus = (typeof PUBLISHED_PACKAGE_UPDATE_STATUSES)[number];

interface PackageVersionCacheEntry {
  readonly latestVersion: string;
  readonly checkedAt: number;
}

interface PackageVersionCacheFile {
  readonly packages: Readonly<Record<string, PackageVersionCacheEntry>>;
}

interface LegacyUpdateCache {
  readonly latestVersion: string;
  readonly checkedAt: number;
}

interface PackageVersionQueryOptions {
  readonly forceRefresh?: boolean;
  readonly allowNetwork?: boolean;
  /** 显式 registry（镜像源），透传给 `npm view`。 */
  readonly registry?: string;
  /** 透传给 npm 的 `--fetch-retries`。 */
  readonly fetchRetries?: number;
  /** `npm view` 单次超时（毫秒），默认 10s。慢网下仍有缓存兜底。 */
  readonly timeoutMs?: number;
}

export interface PublishedPackageUpdateInfo {
  readonly packageName: string;
  readonly currentVersion?: string;
  readonly latestVersion?: string;
  readonly status: PublishedPackageUpdateStatus;
}

export interface UpdateInfo {
  readonly current: string;
  readonly latest: string;
  readonly hasUpdate: boolean;
  readonly unavailable?: boolean;
}

function getCachePath(): string {
  return resolve(homedir(), ".roll-agent", "update-check.json");
}

function isPackageVersionCacheEntry(value: unknown): value is PackageVersionCacheEntry {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  if (!("latestVersion" in value) || !("checkedAt" in value)) {
    return false;
  }
  return (
    typeof value.latestVersion === "string" &&
    value.latestVersion.length > 0 &&
    typeof value.checkedAt === "number"
  );
}

function isPackageVersionCacheFile(value: unknown): value is PackageVersionCacheFile {
  if (typeof value !== "object" || value === null || !("packages" in value)) {
    return false;
  }
  if (typeof value.packages !== "object" || value.packages === null) {
    return false;
  }
  return Object.values(value.packages).every((entry) => isPackageVersionCacheEntry(entry));
}

function isLegacyUpdateCache(value: unknown): value is LegacyUpdateCache {
  return isPackageVersionCacheEntry(value);
}

function readCache(): PackageVersionCacheFile | undefined {
  const cachePath = getCachePath();
  if (!existsSync(cachePath)) {
    return undefined;
  }

  try {
    const raw = readFileSync(cachePath, "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (isPackageVersionCacheFile(parsed)) {
      return parsed;
    }
    if (isLegacyUpdateCache(parsed)) {
      return {
        packages: {
          [CORE_PACKAGE_NAME]: {
            latestVersion: parsed.latestVersion,
            checkedAt: parsed.checkedAt,
          },
        },
      };
    }
  } catch {
    // ignore invalid cache file
  }
  return undefined;
}

function writeCache(cache: PackageVersionCacheFile): void {
  try {
    const cachePath = getCachePath();
    const dir = dirname(cachePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(cachePath, JSON.stringify(cache), "utf-8");
  } catch {
    // cache write failure should not block the main flow
  }
}

function writePackageCacheEntry(packageName: string, latestVersion: string): void {
  const previous = readCache();
  const nextPackages = {
    ...(previous?.packages ?? {}),
    [packageName]: {
      latestVersion,
      checkedAt: Date.now(),
    },
  };
  writeCache({ packages: nextPackages });
}

function readPackageCacheEntry(packageName: string): PackageVersionCacheEntry | undefined {
  return readCache()?.packages[packageName];
}

async function fetchRegistryString(
  packageSpec: string,
  field: "version" | "engines.node",
  options: PackageVersionQueryOptions,
): Promise<string | undefined> {
  try {
    const networkArgs = npmViewNetworkArgs({
      ...(options.registry ? { registry: options.registry } : {}),
      ...(options.fetchRetries !== undefined ? { fetchRetries: options.fetchRetries } : {}),
    });
    // Match npm install -g: a project's .npmrc must not redirect either Core lookup.
    if (packageSpec === CORE_PACKAGE_NAME || packageSpec.startsWith(`${CORE_PACKAGE_NAME}@`)) {
      networkArgs.push("--global");
    }
    const { stdout } = await runPackageManager(
      {
        command: "npm",
        args: ["view", packageSpec, field, "--json", ...networkArgs],
      },
      {
        timeout: options.timeoutMs ?? DEFAULT_VIEW_TIMEOUT_MS,
      },
    );
    const trimmed = stdout.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "string" && parsed.length > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Check the exact release that npm will install, not a possibly moving dist-tag. */
export async function fetchCoreNodeMinimum(
  version: string,
  options: PackageVersionQueryOptions,
): Promise<string | undefined> {
  const range = await fetchRegistryString(
    `${CORE_PACKAGE_NAME}@${version}`,
    "engines.node",
    options,
  );
  // Core publishes a single >=x.y.z floor. Never guess at a different range syntax.
  return range?.trim().match(/^>=\s*(\d+\.\d+\.\d+)$/u)?.[1];
}

export async function fetchLatestPublishedVersion(
  packageName: string,
  options: PackageVersionQueryOptions = {},
): Promise<string | undefined> {
  return (await queryPublishedVersion(packageName, options)).latest;
}

async function queryPublishedVersion(
  packageName: string,
  options: PackageVersionQueryOptions,
): Promise<{ latest: string | undefined; unavailable: boolean }> {
  const cache = readPackageCacheEntry(packageName);
  if (!options.forceRefresh && cache && Date.now() - cache.checkedAt < CACHE_TTL_MS) {
    return { latest: cache.latestVersion, unavailable: false };
  }
  if (options.allowNetwork === false) return { latest: cache?.latestVersion, unavailable: false };
  const latest = await fetchRegistryString(packageName, "version", options);
  if (latest) {
    writePackageCacheEntry(packageName, latest);
    return { latest, unavailable: false };
  }
  return { latest: cache?.latestVersion, unavailable: true };
}

export function getCurrentVersion(): string {
  return readCorePackageVersion(import.meta.dirname, "../../..");
}

export function isNewerVersion(latest: string, current: string): boolean {
  const parse = (value: string): readonly number[] => {
    return value.replace(/^v/, "").split(".").map(Number);
  };
  const latestParts = parse(latest);
  const currentParts = parse(current);
  for (let i = 0; i < 3; i += 1) {
    const latestValue = latestParts[i] ?? 0;
    const currentValue = currentParts[i] ?? 0;
    if (latestValue > currentValue) {
      return true;
    }
    if (latestValue < currentValue) {
      return false;
    }
  }
  return false;
}

function isRegistryPublishedPackageSpec(packageName: string, packageSpec: string): boolean {
  const unsupportedPrefixes = [
    "file:",
    "git+",
    "http://",
    "https://",
    "link:",
    "workspace:",
    "npm:",
  ];
  if (unsupportedPrefixes.some((prefix) => packageSpec.startsWith(prefix))) {
    return false;
  }
  if (
    packageSpec.startsWith(".") ||
    packageSpec.startsWith("/") ||
    packageSpec.startsWith("~") ||
    packageSpec.endsWith(".tgz") ||
    packageSpec.endsWith(".tar.gz")
  ) {
    return false;
  }
  return packageSpec === packageName || packageSpec.startsWith(`${packageName}@`);
}

function getVersionSpecifier(packageName: string, packageSpec: string): string | undefined {
  if (!packageSpec.startsWith(`${packageName}@`)) {
    return undefined;
  }
  return packageSpec.slice(packageName.length + 1);
}

export function isPinnedPublishedPackageSpec(packageName: string, packageSpec: string): boolean {
  const versionSpecifier = getVersionSpecifier(packageName, packageSpec);
  if (!versionSpecifier) {
    return false;
  }
  const normalized = versionSpecifier.replace(/^v/, "");
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(normalized);
}

export async function checkPublishedPackageUpdate(
  input: {
    packageName: string;
    packageSpec: string;
    currentVersion?: string;
  },
  options: PackageVersionQueryOptions = {},
): Promise<PublishedPackageUpdateInfo> {
  const { packageName, packageSpec, currentVersion } = input;

  if (!isRegistryPublishedPackageSpec(packageName, packageSpec)) {
    return {
      packageName,
      ...(currentVersion ? { currentVersion } : {}),
      status: "unsupported-spec",
    };
  }

  if (!currentVersion) {
    return {
      packageName,
      status: "unknown",
    };
  }

  const latestVersion = await fetchLatestPublishedVersion(packageName, options);
  if (!latestVersion) {
    return {
      packageName,
      currentVersion,
      status: "unknown",
    };
  }

  if (!isNewerVersion(latestVersion, currentVersion)) {
    return {
      packageName,
      currentVersion,
      latestVersion,
      status: "up-to-date",
    };
  }

  if (isPinnedPublishedPackageSpec(packageName, packageSpec)) {
    return {
      packageName,
      currentVersion,
      latestVersion,
      status: "pinned-behind",
    };
  }

  return {
    packageName,
    currentVersion,
    latestVersion,
    status: "update-available",
  };
}

export async function checkForUpdate(
  options: PackageVersionQueryOptions = {},
): Promise<UpdateInfo> {
  const environment = getExecutionEnvironment();
  const current = environment.installation.version;
  if (environment.mode === "bundled") {
    const platform = environment.installation.platform!;
    const cacheKey = `standalone:${DISTRIBUTION_ORIGIN}:${platform}`;
    const cache = readPackageCacheEntry(cacheKey);
    let latest = cache?.latestVersion;
    if (
      options.allowNetwork !== false &&
      (options.forceRefresh || !cache || Date.now() - cache.checkedAt >= CACHE_TTL_MS)
    ) {
      try {
        const manifest = await fetchDistributionManifest({
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        });
        selectDistributionAsset(manifest, platform);
        latest = manifest.version;
        writePackageCacheEntry(cacheKey, latest);
      } catch {
        return { current, latest: latest ?? current, hasUpdate: false, unavailable: true };
      }
    }
    return {
      current,
      latest: latest ?? current,
      hasUpdate: latest !== undefined && isNewerVersion(latest, current),
    };
  }
  const result = await queryPublishedVersion(CORE_PACKAGE_NAME, options);
  const latest = result.latest ?? current;

  return {
    current,
    latest,
    hasUpdate: !result.unavailable && isNewerVersion(latest, current),
    ...(result.unavailable ? { unavailable: true } : {}),
  };
}

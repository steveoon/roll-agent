import { appendFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertVersion, assetFilename, PLATFORMS } from "./metadata.mjs";

const CDN_ORIGIN = "https://roll-dist.duliday.com";
const LEGACY_ORIGIN = "https://roll.duliday.com";
const CANONICAL_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function compareVersion(left, right) {
  const a = assertVersion(left).split(".").map(Number);
  const b = assertVersion(right).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function isValidManifest(manifest, expectedVersion) {
  if (
    manifest === null ||
    typeof manifest !== "object" ||
    manifest.schemaVersion !== 1 ||
    typeof manifest.version !== "string" ||
    !CANONICAL_VERSION.test(manifest.version) ||
    (expectedVersion !== undefined && manifest.version !== expectedVersion) ||
    !Array.isArray(manifest.assets) ||
    manifest.assets.length !== PLATFORMS.length
  ) {
    return false;
  }
  return PLATFORMS.every(
    (platform) =>
      manifest.assets.filter(
        (asset) =>
          asset?.platform === platform &&
          asset.filename === assetFilename(manifest.version, platform) &&
          /^[a-f0-9]{64}$/.test(asset.sha256) &&
          Number.isSafeInteger(asset.size) &&
          asset.size > 0,
      ).length === 1,
  );
}

async function fetchManifest(origin, target, request) {
  const response = await request(`${origin}/releases/${target}/manifest.json`, {
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Cannot determine distribution publication status: HTTP ${response.status}`);
  }
  const raw = await response.text();
  if (raw.length > 64 * 1024) throw new Error("Oversized distribution manifest");
  const manifest = JSON.parse(raw);
  const expectedVersion = target === "stable" ? undefined : target;
  if (!isValidManifest(manifest, expectedVersion)) {
    throw new Error(
      "Existing distribution manifest is incomplete or invalid; refusing to rebuild an immutable version",
    );
  }
  return manifest;
}

export async function needsDistributionBuild(current, request = globalThis.fetch) {
  assertVersion(current);
  const [cdnRelease, legacyRelease] = await Promise.all([
    fetchManifest(CDN_ORIGIN, current, request),
    fetchManifest(LEGACY_ORIGIN, current, request),
  ]);
  if (cdnRelease === null || legacyRelease === null) return true;
  const [cdnStable, legacyStable] = await Promise.all([
    fetchManifest(CDN_ORIGIN, "stable", request),
    fetchManifest(LEGACY_ORIGIN, "stable", request),
  ]);
  if (cdnStable === null || legacyStable === null) return true;
  return (
    compareVersion(cdnStable.version, current) < 0 ||
    compareVersion(legacyStable.version, current) < 0
  );
}

async function main() {
  const root = resolve(import.meta.dirname, "../..");
  const current = JSON.parse(
    await readFile(resolve(root, "packages/core/package.json"), "utf8"),
  ).version;
  const build = await needsDistributionBuild(current);
  console.log(
    build
      ? `Build standalone Roll ${current}`
      : `Skip already published standalone Roll ${current}`,
  );
  if (!process.env.GITHUB_OUTPUT) throw new Error("GITHUB_OUTPUT is required");
  await appendFile(process.env.GITHUB_OUTPUT, `build=${build}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}

import assert from "node:assert/strict";
import test from "node:test";
import { needsDistributionBuild } from "./check-release.mjs";
import { assetFilename, PLATFORMS } from "./metadata.mjs";

const CDN_ORIGIN = "https://roll-dist.duliday.com";
const LEGACY_ORIGIN = "https://roll.duliday.com";
const version = "1.2.3";
const manifestFor = (ver, digestChar = "a") => ({
  schemaVersion: 1,
  version: ver,
  assets: PLATFORMS.map((platform) => ({
    platform,
    filename: assetFilename(ver, platform),
    sha256: digestChar.repeat(64),
    size: 1,
  })),
});
const manifest = manifestFor(version);
const previousManifest = manifestFor("1.2.2", "b");
const newerManifest = manifestFor("1.2.4", "c");

function router(routes) {
  return async (url, options) => {
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    if (!(url in routes)) throw new Error(`Unexpected request URL: ${url}`);
    const entry = routes[url];
    return typeof entry === "function" ? entry() : entry.clone();
  };
}

test("same-version recovery builds a missing standalone release", async () => {
  const seen = [];
  assert.equal(
    await needsDistributionBuild(version, async (url, options) => {
      seen.push(url);
      assert.equal(options.redirect, "error");
      assert.ok(options.signal instanceof AbortSignal);
      return new Response("missing", { status: 404 });
    }),
    true,
  );
  assert.deepEqual(seen.sort(), [
    `${CDN_ORIGIN}/releases/1.2.3/manifest.json`,
    `${LEGACY_ORIGIN}/releases/1.2.3/manifest.json`,
  ]);
});

test("same-version main pushes and workflow retries skip complete immutable releases", async () => {
  assert.equal(await needsDistributionBuild(version, async () => Response.json(manifest)), false);
  assert.equal(
    await needsDistributionBuild(
      version,
      router({
        [`${CDN_ORIGIN}/releases/1.2.3/manifest.json`]: Response.json(manifest),
        [`${LEGACY_ORIGIN}/releases/1.2.3/manifest.json`]: Response.json(manifest),
        [`${CDN_ORIGIN}/releases/stable/manifest.json`]: Response.json(newerManifest),
        [`${LEGACY_ORIGIN}/releases/stable/manifest.json`]: Response.json(newerManifest),
      }),
    ),
    false,
  );
});

test("rebuilds when CDN versioned manifest exists before ECS or stable promotion completes", async () => {
  for (const routes of [
    {
      [`${CDN_ORIGIN}/releases/1.2.3/manifest.json`]: Response.json(manifest),
      [`${LEGACY_ORIGIN}/releases/1.2.3/manifest.json`]: new Response("missing", { status: 404 }),
    },
    {
      [`${CDN_ORIGIN}/releases/1.2.3/manifest.json`]: new Response("missing", { status: 404 }),
      [`${LEGACY_ORIGIN}/releases/1.2.3/manifest.json`]: Response.json(manifest),
    },
    {
      [`${CDN_ORIGIN}/releases/1.2.3/manifest.json`]: Response.json(manifest),
      [`${LEGACY_ORIGIN}/releases/1.2.3/manifest.json`]: Response.json(manifest),
      [`${CDN_ORIGIN}/releases/stable/manifest.json`]: Response.json(previousManifest),
      [`${LEGACY_ORIGIN}/releases/stable/manifest.json`]: Response.json(previousManifest),
    },
    {
      [`${CDN_ORIGIN}/releases/1.2.3/manifest.json`]: Response.json(manifest),
      [`${LEGACY_ORIGIN}/releases/1.2.3/manifest.json`]: Response.json(manifest),
      [`${CDN_ORIGIN}/releases/stable/manifest.json`]: Response.json(manifest),
      [`${LEGACY_ORIGIN}/releases/stable/manifest.json`]: Response.json(previousManifest),
    },
    {
      [`${CDN_ORIGIN}/releases/1.2.3/manifest.json`]: Response.json(manifest),
      [`${LEGACY_ORIGIN}/releases/1.2.3/manifest.json`]: Response.json(manifest),
      [`${CDN_ORIGIN}/releases/stable/manifest.json`]: new Response("missing", { status: 404 }),
      [`${LEGACY_ORIGIN}/releases/stable/manifest.json`]: Response.json(manifest),
    },
  ]) {
    assert.equal(await needsDistributionBuild(version, router(routes)), true);
  }
});

test("fails closed when stable manifest is unavailable or non-canonical", async () => {
  await assert.rejects(
    needsDistributionBuild(
      version,
      router({
        [`${CDN_ORIGIN}/releases/1.2.3/manifest.json`]: Response.json(manifest),
        [`${LEGACY_ORIGIN}/releases/1.2.3/manifest.json`]: Response.json(manifest),
        [`${CDN_ORIGIN}/releases/stable/manifest.json`]: Response.json({
          ...manifest,
          version: "1.02.3",
        }),
        [`${LEGACY_ORIGIN}/releases/stable/manifest.json`]: Response.json(manifest),
      }),
    ),
    /incomplete or invalid/,
  );
  await assert.rejects(
    needsDistributionBuild(
      version,
      router({
        [`${CDN_ORIGIN}/releases/1.2.3/manifest.json`]: Response.json(manifest),
        [`${LEGACY_ORIGIN}/releases/1.2.3/manifest.json`]: Response.json(manifest),
        [`${CDN_ORIGIN}/releases/stable/manifest.json`]: new Response("error", { status: 503 }),
        [`${LEGACY_ORIGIN}/releases/stable/manifest.json`]: Response.json(manifest),
      }),
    ),
    /publication status/,
  );
});

test("invalid or partial existing manifests fail closed without rebuilding", async () => {
  for (const invalid of [
    null,
    {},
    { ...manifest, version: "1.2.2" },
    { ...manifest, assets: manifest.assets.slice(1) },
    { ...manifest, assets: [null, ...manifest.assets.slice(1)] },
    { ...manifest, assets: [manifest.assets[1], ...manifest.assets.slice(1)] },
    { ...manifest, assets: manifest.assets.map((asset) => ({ ...asset, size: 0 })) },
    { ...manifest, assets: manifest.assets.map((asset) => ({ ...asset, sha256: "invalid" })) },
    {
      ...manifest,
      assets: manifest.assets.map((asset) => ({ ...asset, filename: "other.tar.gz" })),
    },
  ]) {
    await assert.rejects(
      needsDistributionBuild(version, async () => Response.json(invalid)),
      /incomplete or invalid/,
    );
  }
  await assert.rejects(
    needsDistributionBuild(version, async () => new Response("{")),
    SyntaxError,
  );
  await assert.rejects(
    needsDistributionBuild(version, async () => new Response("x".repeat(65_537))),
    /Oversized/,
  );
});

test("HTTP failures, redirects and timeouts never mean missing release", async () => {
  for (const status of [301, 403, 429, 500, 503]) {
    await assert.rejects(
      needsDistributionBuild(version, async () => new Response("unavailable", { status })),
      /publication status/,
    );
  }
  const timeout = new DOMException("request timed out", "TimeoutError");
  await assert.rejects(
    needsDistributionBuild(version, async () => {
      throw timeout;
    }),
    (error) => error === timeout,
  );
});

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { readCorePackageVersion, resolveCorePackageRoot } from "./package-root.ts";

test("resolveCorePackageRoot 可从任意嵌套子目录稳定定位 @roll-agent/core 根目录", () => {
  const expectedRoot = resolve(import.meta.dirname, "../..");
  assert.equal(resolveCorePackageRoot(import.meta.dirname, "../.."), expectedRoot);
  assert.equal(
    resolveCorePackageRoot(join(expectedRoot, "dist/runtime-serve"), "../.."),
    expectedRoot,
  );
  assert.equal(
    resolveCorePackageRoot(join(expectedRoot, "dist/runtime-serve/chunks"), "../../.."),
    expectedRoot,
  );

  const version = readCorePackageVersion(join(expectedRoot, "dist/runtime-serve"), "../..");
  assert.match(version, /^\d+\.\d+\.\d+/u);
  assert.notEqual(version, "0.0.0");
});

test("resolveCorePackageRoot 在隔离目录中找不到 core 包时回退到相对路径", () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-pkg-root-test-"));
  try {
    const nested = join(dir, "a/b");
    mkdirSync(nested, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "other-pkg", version: "9.9.9" }),
    );
    assert.equal(resolveCorePackageRoot(nested, "../.."), dir);
    assert.equal(readCorePackageVersion(nested, "../.."), "9.9.9");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  computeRollServerBundleDigest,
  resolveBundledRollServerApp,
  syncInstalledRollServerApp,
} from "./macos-server-host.ts";
import { installedRollServerAppPath, rollServerExecutablePath } from "./paths.ts";

function createFakeRollServerBundle(root: string, binaryContent = "fake-macho"): string {
  const appDir = join(root, "Roll Server.app");
  mkdirSync(join(appDir, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(appDir, "Contents", "MacOS", "RollServer"), binaryContent, "utf8");
  writeFileSync(
    join(appDir, "Contents", "Info.plist"),
    "<plist><dict><key>CFBundleIdentifier</key><string>com.roll-agent.server</string></dict></plist>",
    "utf8",
  );
  return appDir;
}

test("syncInstalledRollServerApp 幂等同步并在摘要一致时跳过覆盖", () => {
  const base = mkdtempSync(join(tmpdir(), "roll-server-sync-"));
  const srcRoot = join(base, "src");
  const homeDir = join(base, "home");
  mkdirSync(srcRoot, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  try {
    const srcApp = createFakeRollServerBundle(srcRoot, "v1-binary");
    const env = { ROLL_SERVER_APP_PATH: srcApp };

    const bundled = resolveBundledRollServerApp({ env, platform: "darwin" });
    assert.ok(bundled);
    assert.equal(bundled.appDir, srcApp);

    const first = syncInstalledRollServerApp({ homeDir, env, platform: "darwin" });
    assert.ok(first);
    assert.equal(first.updated, true);
    assert.equal(first.appDir, installedRollServerAppPath(homeDir));
    assert.equal(first.executablePath, rollServerExecutablePath(first.appDir));
    assert.equal(existsSync(first.executablePath), true);

    const second = syncInstalledRollServerApp({ homeDir, env, platform: "darwin" });
    assert.ok(second);
    assert.equal(second.updated, false);
    assert.equal(second.digest, first.digest);

    // Source binary updates -> sync replaces atomically and updates digest
    writeFileSync(join(srcApp, "Contents", "MacOS", "RollServer"), "v2-binary", "utf8");
    const third = syncInstalledRollServerApp({ homeDir, env, platform: "darwin" });
    assert.ok(third);
    assert.equal(third.updated, true);
    assert.notEqual(third.digest, first.digest);
    assert.equal(computeRollServerBundleDigest(third.appDir), third.digest);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("非 macOS 平台 resolveBundledRollServerApp 返回 undefined", () => {
  assert.equal(resolveBundledRollServerApp({ platform: "linux" }), undefined);
  assert.equal(resolveBundledRollServerApp({ platform: "win32" }), undefined);
});

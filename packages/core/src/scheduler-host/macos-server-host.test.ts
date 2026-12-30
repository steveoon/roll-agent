import assert from "node:assert/strict";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  computeRollServerBundleDigest,
  probeMacOsHostPermissions,
  resolveBundledRollServerApp,
  resolveRollServerAppDir,
  revealRollServerInFinder,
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

test(
  "同步修复旧包的 0644 宿主，摘要相同时原地修复，不改包内文件或已可执行副本",
  { skip: process.platform === "win32" },
  () => {
    const base = mkdtempSync(join(tmpdir(), "roll-server-mode-"));
    try {
      const srcApp = createFakeRollServerBundle(base);
      const source = rollServerExecutablePath(srcApp);
      const options = {
        homeDir: join(base, "home"),
        env: { ROLL_SERVER_APP_PATH: srcApp },
        platform: "darwin",
      } as const;
      chmodSync(source, 0o644);
      const first = syncInstalledRollServerApp(options);
      assert.ok(first);
      const target = first.executablePath;
      assert.equal(statSync(target).mode & 0o777, 0o755);
      accessSync(target, constants.X_OK);
      const inode = statSync(target).ino;

      chmodSync(target, 0o644);
      const repaired = syncInstalledRollServerApp(options);
      assert.equal(repaired?.updated, false);
      assert.equal(statSync(target).ino, inode);
      assert.equal(statSync(target).mode & 0o777, 0o755);
      accessSync(target, constants.X_OK);
      assert.equal(statSync(source).mode & 0o777, 0o644);

      chmodSync(target, 0o700);
      syncInstalledRollServerApp(options);
      assert.equal(statSync(target).mode & 0o777, 0o700);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test(
  "新宿主无法安全设置执行权限时保留原副本，不跟随符号链接修改外部文件",
  { skip: process.platform === "win32" },
  () => {
    const base = mkdtempSync(join(tmpdir(), "roll-server-stage-"));
    try {
      const srcApp = createFakeRollServerBundle(base);
      const options = {
        homeDir: join(base, "home"),
        env: { ROLL_SERVER_APP_PATH: srcApp },
        platform: "darwin",
      } as const;
      const first = syncInstalledRollServerApp(options);
      assert.ok(first);
      const external = join(base, "external");
      writeFileSync(external, "other-binary", { mode: 0o644 });
      const source = rollServerExecutablePath(srcApp);
      rmSync(source);
      symlinkSync(external, source);
      assert.throws(() => syncInstalledRollServerApp(options), /RollServer.*普通文件/u);
      assert.equal(computeRollServerBundleDigest(first.appDir), first.digest);
      assert.throws(() => accessSync(external, constants.X_OK), { code: "EACCES" });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test(
  "权限探针只读报告不可执行的旧副本并提示保留设置重启",
  { skip: process.platform === "win32" },
  async () => {
    const base = mkdtempSync(join(tmpdir(), "roll-server-probe-mode-"));
    try {
      const executable = rollServerExecutablePath(createFakeRollServerBundle(base));
      chmodSync(executable, 0o644);
      const result = await probeMacOsHostPermissions({
        platform: "darwin",
        installedAppExecutablePath: executable,
      });
      assert.equal(result?.source, "unavailable");
      assert.match(
        result.error ?? "",
        /执行权限.*roll schedule service restart --installed-settings/u,
      );
      assert.equal(statSync(executable).mode & 0o777, 0o644);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test("非 macOS 平台 resolveBundledRollServerApp 返回 undefined", () => {
  assert.equal(resolveBundledRollServerApp({ platform: "linux" }), undefined);
  assert.equal(resolveBundledRollServerApp({ platform: "win32" }), undefined);
});

test("resolveRollServerAppDir 正确推导 .app 路径且 revealRollServerInFinder 安全降级", async () => {
  assert.equal(
    resolveRollServerAppDir(
      "/Users/demo/Library/Application Support/Roll/Roll Server.app/Contents/MacOS/RollServer",
    ),
    "/Users/demo/Library/Application Support/Roll/Roll Server.app",
  );
  assert.equal(
    resolveRollServerAppDir("/Users/demo/Library/Application Support/Roll/Roll Server.app"),
    "/Users/demo/Library/Application Support/Roll/Roll Server.app",
  );
  assert.equal(resolveRollServerAppDir("/usr/local/bin/node"), undefined);
  assert.equal(resolveRollServerAppDir(undefined), undefined);

  assert.equal(await revealRollServerInFinder("/nonexistent/Roll Server.app", "darwin"), false);
  assert.equal(await revealRollServerInFinder("/Applications/Roll Server.app", "linux"), false);
});

test(
  "probeMacOsHostPermissions 校验 appPath 为 .app bundle 并支持从 executablePath 推导",
  { skip: process.platform === "win32" },
  async () => {
    const base = mkdtempSync(join(tmpdir(), "roll-server-probe-"));
    try {
      const appDir = join(base, "Roll Server.app");
      const execPath = rollServerExecutablePath(appDir);
      mkdirSync(join(appDir, "Contents", "MacOS"), { recursive: true });
      const payload = JSON.stringify({
        platform: "darwin",
        osMajorVersion: 26,
        bundleId: "com.roll-agent.server",
        displayName: "Roll Server",
        appPath: "/tmp/not-an-app-bundle",
        executablePath: execPath,
        pid: 1234,
        signingMode: "signed",
        accessibility: "full",
        screenRecording: "denied",
        screenLocked: false,
        checkedAt: "2026-12-30T00:00:00.000Z",
      });
      writeFileSync(execPath, `#!/bin/sh\nprintf '%s\\n' '${payload}'\n`, "utf8");
      chmodSync(execPath, 0o755);

      const probed = await probeMacOsHostPermissions({
        installedAppExecutablePath: execPath,
        platform: "darwin",
      });
      assert.ok(probed);
      assert.equal(probed.source, "standalone-probe");
      assert.equal(probed.osMajorVersion, 26);
      assert.equal(probed.appPath, appDir);
      assert.equal(probed.screenRecording, "denied");
      assert.equal(probed.readyForDesktopAutomation, false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
);

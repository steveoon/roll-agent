import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  DESKTOP_BROWSER_BRIDGE_ENV_PREFIX,
  DESKTOP_BROWSER_BRIDGE_TOKEN_ENV,
  DESKTOP_BROWSER_BRIDGE_URL_ENV,
  captureDesktopBrowserBridgeConfigFromEnv,
  getDesktopBrowserBridgeConfig,
  setDesktopBrowserBridgeConfigForTests,
  stripDesktopBrowserBridgeEnv,
} from "./desktop-browser-bridge.ts";
import { withCleanEnv } from "./bash/clean-env.ts";
import { runBashCommand } from "./bash/exec.ts";
import { escalateKillGroup } from "./bash/kill.ts";
import type { ShellProfile } from "./bash/profile.ts";

const TEST_SHELL_PROFILE: ShellProfile = {
  id: "posix",
  toolName: "bash",
  supportsSessionExec: true,
  supportsSafeCommandClassification: true,
  waitForTreeKillAfterRootExit: false,
  buildSpawn: (command, workdir, env) => ({
    file: "/bin/sh",
    args: ["-c", command],
    options: { cwd: workdir, detached: true, stdio: ["ignore", "pipe", "pipe"], env },
  }),
  classify: () => "unknown",
  killTree: async (pid) => {
    escalateKillGroup(pid);
  },
  systemPromptHints: () => [],
};

describe("desktop-browser-bridge env isolation", () => {
  afterEach(() => {
    setDesktopBrowserBridgeConfigForTests(undefined);
    delete process.env[DESKTOP_BROWSER_BRIDGE_URL_ENV];
    delete process.env[DESKTOP_BROWSER_BRIDGE_TOKEN_ENV];
    delete process.env[`${DESKTOP_BROWSER_BRIDGE_ENV_PREFIX}EXTRA`];
  });

  it("captures loopback bridge credentials into private memory and immediately deletes process.env keys", () => {
    const fakeEnv: NodeJS.ProcessEnv = {
      PATH: process.env["PATH"],
      [DESKTOP_BROWSER_BRIDGE_URL_ENV]: "http://127.0.0.1:43123/",
      [DESKTOP_BROWSER_BRIDGE_TOKEN_ENV]: "desktop-secret-token-1",
      [`${DESKTOP_BROWSER_BRIDGE_ENV_PREFIX}EXTRA`]: "should-also-be-removed",
    };

    const captured = captureDesktopBrowserBridgeConfigFromEnv(fakeEnv);
    assert.deepEqual(captured, {
      bridgeUrl: "http://127.0.0.1:43123",
      authToken: "desktop-secret-token-1",
    });
    assert.deepEqual(getDesktopBrowserBridgeConfig(), captured);

    // 环境变量中所有 ROLL_DESKTOP_BROWSER_BRIDGE_* 必须已立即删除
    assert.equal(fakeEnv[DESKTOP_BROWSER_BRIDGE_URL_ENV], undefined);
    assert.equal(fakeEnv[DESKTOP_BROWSER_BRIDGE_TOKEN_ENV], undefined);
    assert.equal(fakeEnv[`${DESKTOP_BROWSER_BRIDGE_ENV_PREFIX}EXTRA`], undefined);
    assert.equal(Object.hasOwn(fakeEnv, DESKTOP_BROWSER_BRIDGE_URL_ENV), false);
    assert.equal(Object.hasOwn(fakeEnv, DESKTOP_BROWSER_BRIDGE_TOKEN_ENV), false);
  });

  it("preserves CLI or the active host across repeated startup capture and unknown keys", () => {
    const extras = { roll_desktop_browser_bridge_extra: "private", OTHER: "keep" };
    assert.equal(captureDesktopBrowserBridgeConfigFromEnv({}), undefined);
    const cli = { ...extras };
    assert.equal(captureDesktopBrowserBridgeConfigFromEnv(cli), undefined);
    assert.deepEqual(cli, { OTHER: "keep" });

    const env = {
      [DESKTOP_BROWSER_BRIDGE_URL_ENV]: "http://127.0.0.1:43123/",
      [DESKTOP_BROWSER_BRIDGE_TOKEN_ENV]: "secret",
    };
    const captured = captureDesktopBrowserBridgeConfigFromEnv(env);
    assert.ok(captured);
    assert.equal(captureDesktopBrowserBridgeConfigFromEnv(env), captured);
    assert.equal(captureDesktopBrowserBridgeConfigFromEnv(extras), captured);
    assert.deepEqual(extras, { OTHER: "keep" });
  });

  it("rejects invalid or partial credentials even after all bridge keys are scrubbed", () => {
    const host = {
      [DESKTOP_BROWSER_BRIDGE_URL_ENV]: "http://localhost:4000",
      [DESKTOP_BROWSER_BRIDGE_TOKEN_ENV]: "secret",
    };
    const invalid = /Missing or invalid Desktop Browser Bridge credentials/;
    for (const env of [
      { ...host, [DESKTOP_BROWSER_BRIDGE_URL_ENV]: "https://evil.example.com/bridge" },
      { ...host, [DESKTOP_BROWSER_BRIDGE_URL_ENV]: "http://localhost:4000/app?secret=1" },
      { ...host, [DESKTOP_BROWSER_BRIDGE_URL_ENV]: "http://localhost:4000/app#tab" },
      { ...host, [DESKTOP_BROWSER_BRIDGE_TOKEN_ENV]: "   " },
      { roll_desktop_browser_bridge_url: "http://localhost:4000" },
      { [DESKTOP_BROWSER_BRIDGE_TOKEN_ENV]: "secret" },
    ]) {
      // A bad replacement must neither retain an old host nor silently select external Chrome.
      assert.deepEqual(captureDesktopBrowserBridgeConfigFromEnv({ ...host }), {
        bridgeUrl: "http://localhost:4000",
        authToken: "secret",
      });
      assert.throws(() => captureDesktopBrowserBridgeConfigFromEnv(env), invalid);
      assert.deepEqual(env, {});
      assert.throws(getDesktopBrowserBridgeConfig, invalid);
      assert.throws(() => captureDesktopBrowserBridgeConfigFromEnv(env), invalid);
      const extras = { ROLL_DESKTOP_BROWSER_BRIDGE_EXTRA: "private" };
      assert.throws(() => captureDesktopBrowserBridgeConfigFromEnv(extras), invalid);
      assert.deepEqual(extras, {});
    }
  });

  it("rejects conflicting credentials after removing all case variants", () => {
    for (const conflict of [
      { roll_desktop_browser_bridge_token: "different" },
      { roll_desktop_browser_bridge_url: "http://localhost" },
    ]) {
      const env = {
        [DESKTOP_BROWSER_BRIDGE_URL_ENV]: "http://localhost:4000",
        [DESKTOP_BROWSER_BRIDGE_TOKEN_ENV]: "secret",
        ...conflict,
      };
      assert.throws(() => captureDesktopBrowserBridgeConfigFromEnv(env), /Conflicting/);
      assert.deepEqual(env, {});
      assert.throws(getDesktopBrowserBridgeConfig, /Conflicting/);
    }
  });

  it("stripDesktopBrowserBridgeEnv removes all matching keys and keeps reference when clean", () => {
    const clean = { FOO: "bar" };
    assert.equal(stripDesktopBrowserBridgeEnv(clean), clean);

    const dirty: NodeJS.ProcessEnv = {
      FOO: "bar",
      [DESKTOP_BROWSER_BRIDGE_URL_ENV]: "http://127.0.0.1:9999",
      [DESKTOP_BROWSER_BRIDGE_TOKEN_ENV]: "top-secret",
      [`${DESKTOP_BROWSER_BRIDGE_ENV_PREFIX}CUSTOM`]: "123",
    };
    const stripped = stripDesktopBrowserBridgeEnv(dirty);
    assert.deepEqual(stripped, { FOO: "bar" });
  });

  it("withCleanEnv strips ROLL_DESKTOP_BROWSER_BRIDGE_* keys", () => {
    const cleaned = withCleanEnv({
      PATH: "/usr/bin",
      [DESKTOP_BROWSER_BRIDGE_URL_ENV]: "http://127.0.0.1:9999",
      [DESKTOP_BROWSER_BRIDGE_TOKEN_ENV]: "secret",
    });
    assert.equal(cleaned[DESKTOP_BROWSER_BRIDGE_URL_ENV], undefined);
    assert.equal(cleaned[DESKTOP_BROWSER_BRIDGE_TOKEN_ENV], undefined);
  });

  it("runBashCommand shell tool cannot read ROLL_DESKTOP_BROWSER_BRIDGE_* from inherited or explicit env", async () => {
    process.env[DESKTOP_BROWSER_BRIDGE_URL_ENV] = "http://127.0.0.1:44444";
    process.env[DESKTOP_BROWSER_BRIDGE_TOKEN_ENV] = "leaked-process-token";
    process.env[`${DESKTOP_BROWSER_BRIDGE_ENV_PREFIX}EXTRA`] = "leaked-extra";

    const result = await runBashCommand({
      command:
        `${JSON.stringify(process.execPath)} -e ` +
        `"process.stdout.write(JSON.stringify(Object.keys(process.env).filter((k) => k.startsWith('ROLL_DESKTOP_BROWSER_BRIDGE_'))))"`,
      workdir: process.cwd(),
      timeoutMs: 15_000,
      maxCaptureBytes: 64 * 1024,
      profile: TEST_SHELL_PROFILE,
      env: {
        ...process.env,
        [DESKTOP_BROWSER_BRIDGE_URL_ENV]: "http://127.0.0.1:55555",
        [DESKTOP_BROWSER_BRIDGE_TOKEN_ENV]: "leaked-explicit-token",
        SAFE_VISIBLE_ENV: "ok",
      },
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout.text, "[]");
  });

  it("matches, captures, and strips ROLL_DESKTOP_BROWSER_BRIDGE_* env keys case-insensitively (Windows safety)", async () => {
    const mixedEnv: NodeJS.ProcessEnv = {
      PATH: process.env["PATH"],
      roll_desktop_browser_bridge_url: "http://127.0.0.1:43210/",
      Roll_Desktop_Browser_Bridge_Token: "win-case-secret",
      roll_desktop_browser_bridge_extra: "win-extra",
      OTHER_VAR: "keep",
    };

    const captured = captureDesktopBrowserBridgeConfigFromEnv(mixedEnv);
    assert.deepEqual(captured, {
      bridgeUrl: "http://127.0.0.1:43210",
      authToken: "win-case-secret",
    });
    assert.equal(Object.hasOwn(mixedEnv, "roll_desktop_browser_bridge_url"), false);
    assert.equal(Object.hasOwn(mixedEnv, "Roll_Desktop_Browser_Bridge_Token"), false);
    assert.equal(Object.hasOwn(mixedEnv, "roll_desktop_browser_bridge_extra"), false);
    assert.equal(mixedEnv["OTHER_VAR"], "keep");

    const stripped = stripDesktopBrowserBridgeEnv({
      roll_desktop_browser_bridge_token: "lower-secret",
      Roll_Desktop_Browser_Bridge_Url: "http://127.0.0.1:43210",
      SAFE_KEY: "ok",
    });
    assert.deepEqual(stripped, { SAFE_KEY: "ok" });

    const cleaned = withCleanEnv({
      PATH: "/usr/bin",
      roll_desktop_browser_bridge_token: "lower-secret",
    });
    assert.equal(cleaned["roll_desktop_browser_bridge_token"], undefined);

    const bashResult = await runBashCommand({
      command:
        `${JSON.stringify(process.execPath)} -e ` +
        `"process.stdout.write(JSON.stringify(Object.keys(process.env).filter((k) => k.toUpperCase().startsWith('ROLL_DESKTOP_BROWSER_BRIDGE_'))))"`,
      workdir: process.cwd(),
      timeoutMs: 15_000,
      maxCaptureBytes: 64 * 1024,
      profile: TEST_SHELL_PROFILE,
      env: {
        ...process.env,
        roll_desktop_browser_bridge_url: "http://127.0.0.1:51234",
        roll_desktop_browser_bridge_token: "lower-leaked-token",
        Roll_Desktop_Browser_Bridge_Custom: "mixed-leaked",
      },
    });
    assert.equal(bashResult.exitCode, 0);
    assert.equal(bashResult.stdout.text, "[]");
  });
});

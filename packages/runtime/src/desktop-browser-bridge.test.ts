import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import {
  DESKTOP_BROWSER_BRIDGE_ENV_PREFIX,
  DESKTOP_BROWSER_BRIDGE_TOKEN_ENV,
  DESKTOP_BROWSER_BRIDGE_URL_ENV,
  DESKTOP_BROWSER_MODES,
  captureDesktopBrowserBridgeConfigFromEnv,
  getDesktopBrowserBridgeConfig,
  resolveDesktopBrowserMode,
  resolveDesktopBrowserToolMeta,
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

  it("rejects invalid or partial legacy credentials even after all bridge keys are scrubbed", () => {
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

describe("desktop-browser-bridge GET /v1/browser-mode routing", () => {
  let server: Server | undefined;

  afterEach(async () => {
    const active = server;
    server = undefined;
    if (active?.listening) {
      active.closeAllConnections?.();
      await new Promise<void>((resolve) => active.close(() => resolve()));
    }
  });

  async function startModeServer(
    handler: (
      req: import("node:http").IncomingMessage,
      res: import("node:http").ServerResponse,
    ) => void,
  ): Promise<string> {
    const srv = createServer(handler);
    server = srv;
    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.once("listening", () => {
        srv.off("error", reject);
        resolve();
      });
      srv.listen(0, "127.0.0.1");
    });
    const port = (srv.address() as AddressInfo).port;
    return `http://127.0.0.1:${String(port)}`;
  }

  it("routes external vs embedded per thread using auth/thread/turn headers and fails closed on 404, 5xx, invalid JSON, timeout, or connection errors", async () => {
    const recordedHeaders: Array<{
      readonly path?: string;
      readonly authorization?: string;
      readonly threadId?: string;
      readonly turnId?: string;
    }> = [];

    const bridgeUrl = await startModeServer((req, res) => {
      const threadId =
        typeof req.headers["x-roll-thread-id"] === "string"
          ? req.headers["x-roll-thread-id"]
          : undefined;
      recordedHeaders.push({
        ...(req.url !== undefined ? { path: req.url } : {}),
        ...(typeof req.headers.authorization === "string"
          ? { authorization: req.headers.authorization }
          : {}),
        ...(threadId !== undefined ? { threadId } : {}),
        ...(typeof req.headers["x-roll-turn-id"] === "string"
          ? { turnId: req.headers["x-roll-turn-id"] }
          : {}),
      });

      if (threadId === "thread-external") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ mode: "external" }));
        return;
      }
      if (threadId === "thread-embedded") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ mode: "embedded" }));
        return;
      }
      if (threadId === "thread-old-bridge-404") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not Found" }));
        return;
      }
      if (threadId === "thread-500") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Internal Error" }));
        return;
      }
      if (threadId === "thread-invalid-json") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("not-json");
        return;
      }
      if (threadId === "thread-invalid-mode") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ mode: "chrome-external" }));
        return;
      }
      if (threadId === "thread-timeout") {
        // 故意不响应，触发短超时
        return;
      }
      res.writeHead(503);
      res.end();
    });

    // 1) mode=external -> 返回 undefined 跳过注入 _meta
    const externalMeta = await resolveDesktopBrowserToolMeta({
      bridgeUrl,
      authToken: "mode-token",
      threadId: "thread-external",
      turnId: "turn-1",
    });
    assert.equal(externalMeta, undefined);
    assert.deepEqual(recordedHeaders[0], {
      path: "/v1/browser-mode",
      authorization: "Bearer mode-token",
      threadId: "thread-external",
      turnId: "turn-1",
    });

    // 2) mode=embedded -> 正常注入 _meta
    const embeddedMeta = await resolveDesktopBrowserToolMeta({
      bridgeUrl,
      authToken: "mode-token",
      threadId: "thread-embedded",
      turnId: "turn-2",
    });
    assert.deepEqual(embeddedMeta, {
      bridgeUrl,
      authToken: "mode-token",
      threadId: "thread-embedded",
      turnId: "turn-2",
    });

    // 3) 404（兼容旧 Bridge）、500、非法 JSON、非法 mode、超时 -> 全部 fail-closed 按 embedded 注入
    for (const threadId of [
      "thread-old-bridge-404",
      "thread-500",
      "thread-invalid-json",
      "thread-invalid-mode",
    ]) {
      const meta = await resolveDesktopBrowserToolMeta({
        bridgeUrl,
        authToken: "mode-token",
        threadId,
      });
      assert.equal(meta?.threadId, threadId, `${threadId} must fail closed to embedded`);
      assert.equal(meta?.bridgeUrl, bridgeUrl);
    }

    const timeoutMode = await resolveDesktopBrowserMode({
      bridgeUrl,
      authToken: "mode-token",
      threadId: "thread-timeout",
      timeoutMs: 80,
    });
    assert.equal(timeoutMode, DESKTOP_BROWSER_MODES.embedded);

    // 4) 断连（停止 server 后访问同一端口）-> fail-closed 按 embedded 注入
    const stoppedUrl = bridgeUrl;
    const active = server;
    server = undefined;
    active?.closeAllConnections?.();
    await new Promise<void>((resolve) => active?.close(() => resolve()));

    const disconnectedMeta = await resolveDesktopBrowserToolMeta({
      bridgeUrl: stoppedUrl,
      authToken: "mode-token",
      threadId: "thread-external",
    });
    assert.equal(disconnectedMeta?.threadId, "thread-external");
    assert.equal(disconnectedMeta?.bridgeUrl, stoppedUrl);
  });

  it("propagates caller abortSignal cancellation instead of swallowing it as a network error", async () => {
    const bridgeUrl = await startModeServer((_req, _res) => {
      // 挂起等待外部信号取消
    });

    const controller = new AbortController();
    const pending = resolveDesktopBrowserToolMeta({
      bridgeUrl,
      authToken: "mode-token",
      threadId: "thread-abort",
      signal: controller.signal,
      timeoutMs: 5_000,
    });
    setTimeout(() => controller.abort(new Error("user cancelled")), 25);

    await assert.rejects(() => pending, /user cancelled|abort/i);
  });
});

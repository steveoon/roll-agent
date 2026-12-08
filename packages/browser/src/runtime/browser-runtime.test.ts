import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Browser } from "playwright-core";
import type { ChildProcess } from "node:child_process";
import { BrowserRuntimeConfigSchema } from "../types/index.ts";
import { BrowserRuntime } from "./browser-runtime.ts";
import { BrowserActionPolicyError } from "./security.ts";
import type { NativeCdpController, NativeCdpWindowBounds } from "./native-cdp-controller.ts";

function makeTmpUserDataDir(): string {
  return mkdtempSync(join(tmpdir(), `roll-browser-runtime-${randomUUID()}-`));
}

function createManagedProcessState(): {
  readonly proc: ChildProcess;
  readonly getKillCalls: () => number;
} {
  let exitCode: number | null = null;
  let killCalls = 0;

  const proc = {
    get exitCode() {
      return exitCode;
    },
    kill() {
      killCalls += 1;
      exitCode = 0;
      return true;
    },
    stderr: undefined,
  } as unknown as ChildProcess;

  return {
    proc,
    getKillCalls: () => killCalls,
  };
}

function createBrowserState(): {
  readonly browser: Browser;
  readonly getCloseCalls: () => number;
} {
  let closeCalls = 0;

  return {
    browser: {
      isConnected() {
        return true;
      },
      async close() {
        closeCalls += 1;
      },
    } as unknown as Browser,
    getCloseCalls: () => closeCalls,
  };
}

type FetchCall = {
  readonly url: string;
  readonly method: string;
};

function createResponse(body: string, init?: ResponseInit): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
    ...init,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readNestedRecord(
  value: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const child = value[key];
  return isRecord(child) ? child : undefined;
}

test("managed-cdp start launches Chrome without eagerly attaching Playwright", async () => {
  const userDataDir = makeTmpUserDataDir();
  try {
    const managedProcess = createManagedProcessState();
    const connectedBrowser = createBrowserState();
    let spawnCalls = 0;
    let connectCalls = 0;

    const runtime = new BrowserRuntime(
      BrowserRuntimeConfigSchema.parse({
        mode: "managed-cdp",
        userDataDir,
      }),
      {
        spawn() {
          spawnCalls += 1;
          return managedProcess.proc;
        },
        async fetch() {
          return { ok: true } as Response;
        },
        async connectOverCDP() {
          connectCalls += 1;
          return connectedBrowser.browser;
        },
      },
    );

    await runtime.start();

    assert.equal(spawnCalls, 1);
    assert.equal(connectCalls, 0);
    assert.equal(runtime.isRunning(), true);

    const firstBrowser = await runtime.getBrowser();
    const secondBrowser = await runtime.getBrowser();

    assert.equal(firstBrowser, connectedBrowser.browser);
    assert.equal(secondBrowser, connectedBrowser.browser);
    assert.equal(connectCalls, 1);

    await runtime.stop();
    assert.equal(connectedBrowser.getCloseCalls(), 1);
    assert.equal(managedProcess.getKillCalls(), 1);
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("managed-cdp start applies instance profile label and window bounds", async () => {
  const userDataDir = makeTmpUserDataDir();
  try {
    const managedProcess = createManagedProcessState();
    const fetchCalls: FetchCall[] = [];
    let spawnedArgs: ReadonlyArray<string> = [];
    let connectedNativeBrowserWs: string | undefined;
    let requestedWindowTargetId: string | undefined;
    let appliedWindowBounds:
      | {
          readonly windowId: number;
          readonly bounds: NativeCdpWindowBounds;
        }
      | undefined;
    let nativeCloseCalls = 0;

    const runtime = new BrowserRuntime(
      BrowserRuntimeConfigSchema.parse({
        mode: "managed-cdp",
        executablePath: "/bin/chrome-for-test",
        userDataDir,
        cdpPort: 9888,
        instanceId: "boss-a",
        profileName: "boss-a",
        profileColor: "#dc2626",
        windowBounds: {
          x: 0,
          y: 24,
          width: 680,
          height: 1000,
        },
      }),
      {
        spawn(_command, args) {
          spawnedArgs = args;
          return managedProcess.proc;
        },
        async fetch(input, init) {
          const url = String(input);
          fetchCalls.push({
            url,
            method: init?.method ?? "GET",
          });

          if (url === "http://127.0.0.1:9888/json/version") {
            return createResponse(
              JSON.stringify({
                webSocketDebuggerUrl: "ws://127.0.0.1:9888/devtools/browser/root",
              }),
            );
          }
          if (url === "http://127.0.0.1:9888/json/list") {
            return createResponse(
              JSON.stringify([
                {
                  id: "target-boss",
                  type: "page",
                  title: "BOSS直聘",
                  url: "https://www.zhipin.com/web/chat/index",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9888/devtools/page/target-boss",
                },
              ]),
            );
          }

          throw new Error(`Unexpected fetch URL: ${url}`);
        },
        async connectOverCDP() {
          throw new Error("connectOverCDP should not be called");
        },
        async connectNativePage(options) {
          connectedNativeBrowserWs = options.webSocketDebuggerUrl;
          return {
            async getWindowIdForTarget(targetId: string) {
              requestedWindowTargetId = targetId;
              return 42;
            },
            async setWindowBounds(windowId: number, bounds: NativeCdpWindowBounds) {
              appliedWindowBounds = { windowId, bounds };
            },
            close() {
              nativeCloseCalls += 1;
            },
          } as unknown as NativeCdpController;
        },
      },
    );

    await runtime.start();

    assert.ok(spawnedArgs.includes("--window-name=boss-a"));
    assert.ok(spawnedArgs.includes("--window-position=0,24"));
    assert.ok(spawnedArgs.includes("--window-size=680,1000"));
    assert.ok(spawnedArgs.includes("--disable-background-timer-throttling"));
    assert.ok(spawnedArgs.includes("--disable-backgrounding-occluded-windows"));
    assert.ok(spawnedArgs.includes("--disable-renderer-backgrounding"));
    assert.equal(connectedNativeBrowserWs, "ws://127.0.0.1:9888/devtools/browser/root");
    assert.equal(requestedWindowTargetId, "target-boss");
    assert.deepEqual(appliedWindowBounds, {
      windowId: 42,
      bounds: {
        x: 0,
        y: 24,
        width: 680,
        height: 1000,
        state: "normal",
      },
    });
    assert.equal(nativeCloseCalls, 1);
    const localState: unknown = JSON.parse(readFileSync(join(userDataDir, "Local State"), "utf-8"));
    assert.ok(isRecord(localState));
    const profile = readNestedRecord(localState, "profile");
    const infoCache = profile ? readNestedRecord(profile, "info_cache") : undefined;
    const defaultProfile = infoCache ? readNestedRecord(infoCache, "Default") : undefined;
    assert.equal(defaultProfile?.["name"], "boss-a");
    assert.equal(defaultProfile?.["profile_color"], "#DC2626");
    assert.deepEqual(fetchCalls, [
      {
        url: "http://127.0.0.1:9888/json/version",
        method: "GET",
      },
      {
        url: "http://127.0.0.1:9888/json/version",
        method: "GET",
      },
      {
        url: "http://127.0.0.1:9888/json/list",
        method: "GET",
      },
    ]);

    await runtime.stop();
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("openNativePage enforces domain allowlist before native CDP requests", async () => {
  const runtime = new BrowserRuntime(
    BrowserRuntimeConfigSchema.parse({
      security: {
        domainAllowlist: ["zhipin.com"],
      },
    }),
  );

  await assert.rejects(runtime.openNativePage("https://example.com"), (error) => {
    assert.ok(error instanceof BrowserActionPolicyError);
    assert.equal(error.payload.code, "action_denied");
    return true;
  });
});

test("managed-cdp stop terminates the launched browser even before first attach", async () => {
  const userDataDir = makeTmpUserDataDir();
  try {
    const managedProcess = createManagedProcessState();
    let spawnCalls = 0;
    let connectCalls = 0;

    const runtime = new BrowserRuntime(
      BrowserRuntimeConfigSchema.parse({
        mode: "managed-cdp",
        userDataDir,
      }),
      {
        spawn() {
          spawnCalls += 1;
          return managedProcess.proc;
        },
        async fetch() {
          return { ok: true } as Response;
        },
        async connectOverCDP() {
          connectCalls += 1;
          throw new Error("connectOverCDP should not be called");
        },
      },
    );

    await runtime.start();
    await runtime.stop();

    assert.equal(spawnCalls, 1);
    assert.equal(connectCalls, 0);
    assert.equal(managedProcess.getKillCalls(), 1);
    assert.equal(runtime.isRunning(), false);
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("disconnect closes the Playwright connection without terminating a managed browser", async () => {
  const userDataDir = makeTmpUserDataDir();
  try {
    const managedProcess = createManagedProcessState();
    const connectedBrowser = createBrowserState();
    let connectCalls = 0;

    const runtime = new BrowserRuntime(
      BrowserRuntimeConfigSchema.parse({
        mode: "managed-cdp",
        userDataDir,
      }),
      {
        spawn() {
          return managedProcess.proc;
        },
        async fetch() {
          return { ok: true } as Response;
        },
        async connectOverCDP() {
          connectCalls += 1;
          return connectedBrowser.browser;
        },
      },
    );

    await runtime.start();
    await runtime.getBrowser();
    await runtime.disconnect();

    assert.equal(connectCalls, 1);
    assert.equal(connectedBrowser.getCloseCalls(), 1);
    assert.equal(managedProcess.getKillCalls(), 0);
    assert.equal(runtime.isRunning(), true);

    await runtime.stop();
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("managed-cdp can inspect pages via native CDP without attaching Playwright", async () => {
  const userDataDir = makeTmpUserDataDir();
  try {
    const managedProcess = createManagedProcessState();
    let connectCalls = 0;
    const fetchCalls: FetchCall[] = [];

    const runtime = new BrowserRuntime(
      BrowserRuntimeConfigSchema.parse({
        mode: "managed-cdp",
        userDataDir,
        cdpPort: 9333,
      }),
      {
        spawn() {
          return managedProcess.proc;
        },
        async fetch(input, init) {
          const url = String(input);
          fetchCalls.push({
            url,
            method: init?.method ?? "GET",
          });

          if (url === "http://127.0.0.1:9333/json/version") {
            return createResponse("{}");
          }
          if (url === "http://127.0.0.1:9333/json/list") {
            return createResponse(
              JSON.stringify([
                {
                  id: "target-boss",
                  type: "page",
                  title: "BOSS直聘",
                  url: "https://www.zhipin.com/web/chat/index",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/target-boss",
                },
                {
                  id: "target-worker",
                  type: "worker",
                  title: "worker",
                  url: "devtools://worker",
                },
              ]),
            );
          }

          throw new Error(`Unexpected fetch URL: ${url}`);
        },
        async connectOverCDP() {
          connectCalls += 1;
          throw new Error("connectOverCDP should not be called");
        },
      },
    );

    await runtime.start();
    const pages = await runtime.listNativePages();

    assert.deepEqual(pages, [
      {
        targetId: "target-boss",
        type: "page",
        title: "BOSS直聘",
        url: "https://www.zhipin.com/web/chat/index",
        webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/target-boss",
      },
    ]);
    assert.equal(connectCalls, 0);
    assert.deepEqual(fetchCalls, [
      {
        url: "http://127.0.0.1:9333/json/version",
        method: "GET",
      },
      {
        url: "http://127.0.0.1:9333/json/list",
        method: "GET",
      },
    ]);

    await runtime.stop();
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("managed-cdp can open and activate tabs via native CDP without attaching Playwright", async () => {
  const userDataDir = makeTmpUserDataDir();
  try {
    const managedProcess = createManagedProcessState();
    let connectCalls = 0;
    const fetchCalls: FetchCall[] = [];

    const runtime = new BrowserRuntime(
      BrowserRuntimeConfigSchema.parse({
        mode: "managed-cdp",
        userDataDir,
        cdpPort: 9444,
      }),
      {
        spawn() {
          return managedProcess.proc;
        },
        async fetch(input, init) {
          const url = String(input);
          fetchCalls.push({
            url,
            method: init?.method ?? "GET",
          });

          if (url === "http://127.0.0.1:9444/json/version") {
            return createResponse("{}");
          }
          if (url === "http://127.0.0.1:9444/json/activate/target-boss") {
            return createResponse(JSON.stringify({}));
          }
          if (url === "http://127.0.0.1:9444/json/new?https%3A%2F%2Fwww.zhipin.com") {
            return createResponse(
              JSON.stringify({
                id: "target-new",
                type: "page",
                title: "BOSS直聘",
                url: "https://www.zhipin.com",
              }),
            );
          }

          throw new Error(`Unexpected fetch URL: ${url}`);
        },
        async connectOverCDP() {
          connectCalls += 1;
          throw new Error("connectOverCDP should not be called");
        },
      },
    );

    await runtime.start();
    await runtime.activateNativePage("target-boss");
    await runtime.openNativePage("https://www.zhipin.com");

    assert.equal(connectCalls, 0);
    assert.deepEqual(fetchCalls, [
      {
        url: "http://127.0.0.1:9444/json/version",
        method: "GET",
      },
      {
        url: "http://127.0.0.1:9444/json/activate/target-boss",
        method: "GET",
      },
      {
        url: "http://127.0.0.1:9444/json/new?https%3A%2F%2Fwww.zhipin.com",
        method: "PUT",
      },
    ]);

    await runtime.stop();
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("managed-cdp can connect a native page WebSocket without attaching Playwright", async () => {
  const userDataDir = makeTmpUserDataDir();
  try {
    const managedProcess = createManagedProcessState();
    let connectOverCdpCalls = 0;
    let nativeConnectCalls = 0;
    const fetchCalls: FetchCall[] = [];
    const connectedController = {} as NativeCdpController;

    const runtime = new BrowserRuntime(
      BrowserRuntimeConfigSchema.parse({
        mode: "managed-cdp",
        userDataDir,
        cdpPort: 9555,
      }),
      {
        spawn() {
          return managedProcess.proc;
        },
        async fetch(input, init) {
          const url = String(input);
          fetchCalls.push({
            url,
            method: init?.method ?? "GET",
          });

          if (url === "http://127.0.0.1:9555/json/version") {
            return createResponse("{}");
          }
          if (url === "http://127.0.0.1:9555/json/list") {
            return createResponse(
              JSON.stringify([
                {
                  id: "target-boss",
                  type: "page",
                  title: "BOSS直聘",
                  url: "https://www.zhipin.com/web/chat/index",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9555/devtools/page/target-boss",
                },
              ]),
            );
          }

          throw new Error(`Unexpected fetch URL: ${url}`);
        },
        async connectOverCDP() {
          connectOverCdpCalls += 1;
          throw new Error("connectOverCDP should not be called");
        },
        async connectNativePage(options) {
          nativeConnectCalls += 1;
          assert.equal(
            options.webSocketDebuggerUrl,
            "ws://127.0.0.1:9555/devtools/page/target-boss",
          );
          return connectedController;
        },
      },
    );

    await runtime.start();
    const controller = await runtime.connectNativePage("target-boss");

    assert.equal(controller, connectedController);
    assert.equal(connectOverCdpCalls, 0);
    assert.equal(nativeConnectCalls, 1);
    assert.deepEqual(fetchCalls, [
      {
        url: "http://127.0.0.1:9555/json/version",
        method: "GET",
      },
      {
        url: "http://127.0.0.1:9555/json/list",
        method: "GET",
      },
    ]);

    await runtime.stop();
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("getNativePageWindowState reads window state through the browser CDP target", async () => {
  let closeCalls = 0;
  const connectCalls: string[] = [];
  const fetchCalls: FetchCall[] = [];
  const runtime = new BrowserRuntime(
    BrowserRuntimeConfigSchema.parse({
      mode: "existing-session",
      cdpUrl: "http://127.0.0.1:9666",
    }),
    {
      async fetch(input, init) {
        const url = String(input);
        fetchCalls.push({
          url,
          method: init?.method ?? "GET",
        });
        if (url === "http://127.0.0.1:9666/json/version") {
          return createResponse(
            JSON.stringify({
              webSocketDebuggerUrl: "ws://127.0.0.1:9666/devtools/browser/root",
            }),
          );
        }
        return createResponse("{}", { status: 404 });
      },
      async connectNativePage(options) {
        connectCalls.push(options.webSocketDebuggerUrl);
        return {
          async getWindowStateForTarget(targetId: string) {
            assert.equal(targetId, "target-boss");
            return "minimized";
          },
          close() {
            closeCalls += 1;
          },
        } as unknown as NativeCdpController;
      },
    },
  );

  const windowState = await runtime.getNativePageWindowState("target-boss");

  assert.equal(windowState, "minimized");
  assert.deepEqual(connectCalls, ["ws://127.0.0.1:9666/devtools/browser/root"]);
  assert.equal(closeCalls, 1);
  assert.equal(fetchCalls[0]?.url, "http://127.0.0.1:9666/json/version");
});

test("getNativePageWindowState returns unknown when browser window inspection fails", async () => {
  const runtime = new BrowserRuntime(
    BrowserRuntimeConfigSchema.parse({
      mode: "existing-session",
      cdpUrl: "http://127.0.0.1:9777",
    }),
    {
      async fetch() {
        return createResponse("{}", { status: 500 });
      },
      async connectNativePage() {
        throw new Error("connectNativePage should not be called");
      },
    },
  );

  assert.equal(await runtime.getNativePageWindowState("target-boss"), "unknown");
});

test("Issue #339: existing-session start and native tools do not eagerly call connectOverCDP", async () => {
  let connectOverCdpCalls = 0;
  let browserCloseCalls = 0;
  const fakeBrowser = {
    isConnected: () => true,
    close: async () => {
      browserCloseCalls += 1;
    },
  } as unknown as Browser;

  const runtime = new BrowserRuntime(
    BrowserRuntimeConfigSchema.parse({
      mode: "existing-session",
      cdpUrl: "http://127.0.0.1:9555",
    }),
    {
      async fetch(input) {
        const url = String(input);
        if (url === "http://127.0.0.1:9555/json/version") {
          return createResponse(
            JSON.stringify({
              webSocketDebuggerUrl: "ws://127.0.0.1:9555/devtools/browser/root",
            }),
          );
        }
        if (url === "http://127.0.0.1:9555/json/list") {
          return createResponse(
            JSON.stringify([
              {
                id: "page-1",
                type: "page",
                title: "BOSS直聘",
                url: "https://www.zhipin.com/web/chat/index",
                webSocketDebuggerUrl: "ws://127.0.0.1:9555/devtools/page/page-1",
              },
              {
                id: "page-2",
                type: "page",
                title: "Docs",
                url: "https://example.com/docs",
                webSocketDebuggerUrl: "ws://127.0.0.1:9555/devtools/page/page-2",
              },
            ]),
          );
        }
        return createResponse("{}", { status: 404 });
      },
      async connectOverCDP() {
        connectOverCdpCalls += 1;
        return fakeBrowser;
      },
    },
  );

  // 冷启动 start() 只校验 CDP 端点可达，零 Playwright 连接
  await runtime.start();
  assert.equal(connectOverCdpCalls, 0);
  assert.equal(runtime.isRunning(), true);
  assert.equal(runtime.isPlaywrightConnected(), false);

  // 原生工具（如 list_pages）同样保持零 Playwright 连接
  const pages = await runtime.listNativePages();
  assert.equal(pages.length, 2);
  assert.equal(connectOverCdpCalls, 0);
  assert.equal(runtime.isRunning(), true);
  assert.equal(runtime.isPlaywrightConnected(), false);

  // 只有真正需要 Playwright 的工具调用 getBrowser() 时才按需懒连
  const attached = await runtime.getBrowser();
  assert.equal(attached, fakeBrowser);
  assert.equal(connectOverCdpCalls, 1);
  assert.equal(runtime.isPlaywrightConnected(), true);

  await runtime.disconnect();
  assert.equal(browserCloseCalls, 1);
  assert.equal(runtime.isPlaywrightConnected(), false);
  assert.equal(runtime.isRunning(), false);
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AgentDesktopClient,
  defaultProcessRunner,
  matchWindowByAppQuery,
  resolveLaunchCandidates,
  type DesktopApp,
  type DesktopWindow,
} from "./client.ts";

const sampleWindows: readonly DesktopWindow[] = [
  {
    id: "w-100",
    appName: "访达",
    title: "下载",
    pid: 100,
    bounds: { x: 100, y: 100, width: 900, height: 600 },
    isFocused: false,
    visible: true,
    accessible: true,
  },
  {
    id: "w-200",
    appName: "微信",
    title: "微信",
    pid: 200,
    bounds: { x: 451, y: 1473, width: 872, height: 902 },
    isFocused: false,
    visible: true,
    accessible: true,
  },
  {
    id: "w-201",
    appName: "微信",
    title: "微信",
    pid: 200,
    bounds: { x: 0, y: 0, width: 2560, height: 30 },
    isFocused: false,
    visible: false,
    accessible: false,
  },
];

const sampleApps: readonly DesktopApp[] = [
  { name: "微信", bundleId: "com.tencent.xinWeChat", pid: 200 },
  { name: "访达", bundleId: "com.apple.finder", pid: 100 },
];

describe("matchWindowByAppQuery", () => {
  it("matches Chinese WeChat window from English query 'WeChat'", () => {
    const matched = matchWindowByAppQuery(sampleWindows, "WeChat", sampleApps);
    assert.equal(matched?.id, "w-200");
    assert.equal(matched?.appName, "微信");
  });

  it("matches Chinese Finder window from 'Finder'", () => {
    const matched = matchWindowByAppQuery(sampleWindows, "Finder", sampleApps);
    assert.equal(matched?.id, "w-100");
  });

  it("prefers visible large windows over hidden menu-bar ghost windows", () => {
    const matched = matchWindowByAppQuery(sampleWindows, "微信");
    assert.equal(matched?.id, "w-200");
  });

  it("does not over-match unrelated apps via short aliases or bundle substrings", () => {
    const windowsWithVsCode: readonly DesktopWindow[] = [
      ...sampleWindows,
      {
        id: "w-300",
        appName: "Visual Studio Code",
        title: "nano-agent",
        pid: 300,
        bounds: { x: 0, y: 0, width: 1200, height: 800 },
        isFocused: false,
        visible: true,
        accessible: true,
      },
    ];
    assert.equal(matchWindowByAppQuery(windowsWithVsCode, "Codex", sampleApps), undefined);
    assert.equal(matchWindowByAppQuery(windowsWithVsCode, "Apple", sampleApps), undefined);
    assert.equal(matchWindowByAppQuery(windowsWithVsCode, "e", sampleApps), undefined);
  });
});

describe("resolveLaunchCandidates", () => {
  it("falls back to macOS bundle ID for Chinese app aliases", () => {
    assert.deepEqual(resolveLaunchCandidates("微信", "darwin"), ["微信", "com.tencent.xinWeChat"]);
    assert.deepEqual(resolveLaunchCandidates("地图", "darwin"), ["地图", "com.apple.Maps"]);
    assert.deepEqual(resolveLaunchCandidates("Activity Monitor", "darwin"), [
      "Activity Monitor",
      "com.apple.ActivityMonitor",
    ]);
    assert.deepEqual(resolveLaunchCandidates("微信", "win32"), ["微信"]);
  });
});

describe("defaultProcessRunner", () => {
  it("handles child exit without unhandled EPIPE when writing stdin", async () => {
    const res = await defaultProcessRunner(
      process.execPath,
      ["-e", "process.exit(0)"],
      {},
      {
        stdin: "x".repeat(64 * 1024),
        timeoutMs: 5_000,
      },
    );
    assert.equal(res.exitCode, 0);
  });

  it("times out hung child processes cleanly", async () => {
    await assert.rejects(
      () =>
        defaultProcessRunner(
          process.execPath,
          ["-e", "setTimeout(() => {}, 10_000)"],
          {},
          {
            timeoutMs: 120,
          },
        ),
      (err: unknown) => err instanceof Error && err.message.includes("超时"),
    );
  });
});

describe("AgentDesktopClient", () => {
  it("filters hidden ghost windows by default in listWindows", async () => {
    const client = new AgentDesktopClient({
      binary: { binaryPath: "mock-bin", env: {}, source: "env" },
      runner: async () => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          ok: true,
          command: "list-windows",
          data: [
            {
              id: "w-ghost",
              app_name: "微信",
              title: "微信",
              pid: 200,
              bounds: { x: 0, y: 0, width: 2560, height: 30 },
              is_focused: false,
              visible: false,
              accessible: false,
            },
            {
              id: "w-real",
              app_name: "微信",
              title: "微信",
              pid: 200,
              bounds: { x: 451, y: 1473, width: 872, height: 902 },
              is_focused: true,
              visible: true,
              accessible: true,
            },
          ],
        }),
      }),
    });

    const visible = await client.listWindows();
    assert.equal(visible.length, 1);
    assert.equal(visible[0]?.id, "w-real");

    const all = await client.listWindows({ includeHidden: true });
    assert.equal(all.length, 2);
  });

  it("throws StructuredToolError when agent-desktop returns ok: false", async () => {
    const client = new AgentDesktopClient({
      binary: { binaryPath: "mock-bin", env: {}, source: "env" },
      runner: async () => ({
        exitCode: 1,
        stderr: "",
        stdout: JSON.stringify({
          ok: false,
          error: {
            code: "STALE_REF",
            message: "Element not found",
            suggestion: "Take a fresh snapshot",
          },
        }),
      }),
    });

    await assert.rejects(
      () => client.clickRef("@s1:e2"),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("Element not found") &&
        err.message.includes("Take a fresh snapshot"),
    );
  });

  it("uses scoped list-windows --app via list-apps so unresponsive unrelated apps cannot block resolveTargetWindow", async () => {
    const calls: string[][] = [];
    const client = new AgentDesktopClient({
      binary: { binaryPath: "mock-bin", env: {}, source: "env" },
      runner: async (_bin, args) => {
        calls.push([...args]);
        if (args[0] === "list-apps") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              ok: true,
              data: { apps: [{ name: "微信", bundle_id: "com.tencent.xinWeChat", pid: 200 }] },
            }),
          };
        }
        if (args[0] === "list-windows" && args.includes("--app") && args.includes("微信")) {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              ok: true,
              data: [
                {
                  id: "w-200",
                  app_name: "微信",
                  title: "微信",
                  pid: 200,
                  bounds: { x: 451, y: 1473, width: 872, height: 902 },
                  is_focused: false,
                  visible: true,
                  accessible: true,
                },
              ],
            }),
          };
        }
        // Global list-windows simulates timeout caused by another hung app.
        return {
          exitCode: 1,
          stderr: "",
          stdout: JSON.stringify({
            ok: false,
            error: {
              code: "TIMEOUT",
              message: "Global application window inventory did not stabilize",
              details: { retryable: true },
            },
          }),
        };
      },
    });

    const win = await client.resolveTargetWindow({ app: "WeChat" });
    assert.equal(win?.id, "w-200");
    assert.equal(win?.appName, "微信");
    assert.ok(calls.some((args) => args[0] === "list-windows" && args.includes("--app")));
    assert.ok(!calls.some((args) => args[0] === "list-windows" && !args.includes("--app")));
  });

  it("retries global list-windows once on retryable timeout", async () => {
    let attempts = 0;
    const client = new AgentDesktopClient({
      binary: { binaryPath: "mock-bin", env: {}, source: "env" },
      runner: async () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            exitCode: 1,
            stderr: "",
            stdout: JSON.stringify({
              ok: false,
              error: {
                code: "TIMEOUT",
                message: "Global inventory unstable",
                details: { retryable: true },
              },
            }),
          };
        }
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            ok: true,
            data: [
              {
                id: "w-1",
                app_name: "微信",
                title: "微信",
                pid: 1,
                bounds: { x: 0, y: 0, width: 800, height: 600 },
                is_focused: true,
                visible: true,
                accessible: true,
              },
            ],
          }),
        };
      },
    });

    const windows = await client.listWindows();
    assert.equal(attempts, 2);
    assert.equal(windows.length, 1);
  });

  it("prefers foreground bundle-matched app over background helper processes and skips global scan on APP_NOT_FOUND", async () => {
    const calls: string[][] = [];
    const client = new AgentDesktopClient({
      binary: { binaryPath: "mock-bin", env: {}, source: "env" },
      runner: async (_bin, args) => {
        calls.push([...args]);
        if (args[0] === "list-apps") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              ok: true,
              data: {
                apps: [
                  { name: "WeChat", pid: 71968 },
                  {
                    name: "微信",
                    bundle_id: "com.tencent.flue.WeChatAppEx",
                    pid: 71637,
                    presentation: "background",
                  },
                  {
                    name: "微信",
                    bundle_id: "com.tencent.xinWeChat",
                    pid: 71096,
                    presentation: "foreground",
                  },
                ],
              },
            }),
          };
        }
        if (args[0] === "list-windows" && args.includes("--app") && args.includes("TextEdit")) {
          return {
            exitCode: 1,
            stderr: "",
            stdout: JSON.stringify({
              ok: false,
              error: {
                code: "APP_NOT_FOUND",
                message: "No running application matches 'TextEdit'",
              },
            }),
          };
        }
        throw new Error(`Unexpected fallback call: ${args.join(" ")}`);
      },
    });

    const resolvedName = await client.resolveAppDisplayName("WeChat");
    assert.equal(resolvedName, "微信");

    const missingWin = await client.resolveTargetWindow({ app: "TextEdit" });
    assert.equal(missingWin, undefined);
    assert.ok(!calls.some((args) => args[0] === "list-windows" && !args.includes("--app")));
  });

  it("reuses cached windowId -> appName to perform scoped list-windows without global scan", async () => {
    const calls: string[][] = [];
    const client = new AgentDesktopClient({
      binary: { binaryPath: "mock-bin", env: {}, source: "env" },
      runner: async (_bin, args) => {
        calls.push([...args]);
        if (args[0] === "list-apps") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              ok: true,
              data: {
                apps: [
                  {
                    name: "微信",
                    bundle_id: "com.tencent.xinWeChat",
                    pid: 7474,
                    presentation: "foreground",
                  },
                ],
              },
            }),
          };
        }
        if (args[0] === "list-windows" && args.includes("--app")) {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              ok: true,
              data: [
                {
                  id: "w-7624",
                  app_name: "微信",
                  title: "微信 (窗口)",
                  pid: 7474,
                  bounds: { x: 100, y: 100, width: 532, height: 1001 },
                  is_focused: false,
                  visible: true,
                  accessible: true,
                },
              ],
            }),
          };
        }
        throw new Error(`Global list-windows must not be called: ${args.join(" ")}`);
      },
    });

    const initial = await client.listWindows({ app: "微信" });
    assert.equal(initial[0]?.id, "w-7624");

    const resolved = await client.resolveTargetWindow({ windowId: "w-7624" });
    assert.equal(resolved?.id, "w-7624");
    assert.equal(resolved?.appName, "微信");
    assert.ok(!calls.some((args) => args[0] === "list-windows" && !args.includes("--app")));
  });
});

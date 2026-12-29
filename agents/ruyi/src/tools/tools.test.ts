import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createAgentLogger,
  isStructuredToolError,
  type AgentContext,
  type ToolResultImage,
} from "@roll-agent/sdk";
import { AgentDesktopClient, type CommandRunOptions } from "../client.ts";
import { createMacDesktopOverlay, createNoopOverlay } from "../overlay.ts";
import { createDesktopRuntime, defaultSleep } from "../runtime.ts";
import { createRuyiTools } from "../index.ts";
import { createDesktopStatusTool } from "./desktop-status.ts";
import type { WindowAtPointInfo } from "../vision.ts";
import { normalizeKeyCombo } from "./schemas.ts";

interface RecordedCall {
  readonly args: readonly string[];
  readonly stdin?: string;
}

function createFakeCtx(): AgentContext {
  return {
    llm: {
      generateText: async () => "",
    },
    logger: createAgentLogger("ruyi-test", "error"),
  };
}

function createTestHarness(
  options: {
    readonly platform?: NodeJS.Platform;
    readonly wechatSparseAx?: boolean;
    readonly initialClipboard?: string;
    readonly failAxWrite?: boolean;
    readonly failPaste?: boolean;
    readonly failLaunchName?: string;
    readonly frontmostPid?: number;
    readonly macActivateSucceeds?: boolean;
    readonly failFocusWindow?: boolean;
    readonly focusWindowLeavesFrontmostPid?: number;
    readonly ocrTexts?: readonly string[];
    readonly enableOverlayRecording?: boolean;
    readonly useRealAbortableSleep?: boolean;
    readonly atomicClickSucceeds?: boolean;
    readonly windowAtPointHandler?: (x: number, y: number) => WindowAtPointInfo | undefined;
    readonly onAtomicClick?: (x: number, y: number) => void;
  } = {},
) {
  const calls: RecordedCall[] = [];
  const overlayEvents: Array<Record<string, unknown>> = [];
  const atomicClicks: Array<{ readonly x: number; readonly y: number; readonly button?: string }> =
    [];
  const stopListeners = new Set<() => void>();
  const activateCalls: Array<{ readonly pid?: number; readonly bundleId?: string }> = [];
  const captureRegions: Array<{ x: number; y: number; width: number; height: number } | undefined> =
    [];
  let clipboardText = options.initialClipboard ?? "原始剪贴板内容";
  let launched = false;
  let wechatBounds = { x: 400, y: 200, width: 900, height: 700 };
  let wechatClosed = false;
  let currentFrontmostPid = options.frontmostPid;
  const platform = options.platform ?? "darwin";

  const client = new AgentDesktopClient({
    binary: {
      binaryPath: "mock-agent-desktop",
      env: {},
      source: "bundled",
      packageVersion: "1.4.0",
    },
    runner: async (_bin, args, _env, runOpts: CommandRunOptions) => {
      calls.push({
        args,
        ...(runOpts.stdin !== undefined ? { stdin: runOpts.stdin } : {}),
      });
      const cmd = args[0];

      if (cmd === "status") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            ok: true,
            data: {
              platform: "macos",
              version: "1.4.0",
              permissions: {
                accessibility: { state: "granted" },
                screen_recording: { state: "denied" },
              },
              supported_surfaces: ["window", "menu"],
            },
          }),
        };
      }

      if (cmd === "list-windows") {
        const windows: Array<Record<string, unknown>> = [];
        if (!wechatClosed) {
          windows.push({
            id: "w-wechat",
            app_name: "微信",
            title: "微信",
            pid: 500,
            bounds: wechatBounds,
            is_focused: true,
            visible: true,
            accessible: true,
          });
        }
        if (launched) {
          windows.push({
            id: "w-notes",
            app_name: "备忘录",
            title: "备忘录",
            pid: 600,
            bounds: { x: 100, y: 100, width: 800, height: 600 },
            is_focused: true,
            visible: true,
            accessible: true,
          });
        }
        const appFlagIdx = args.indexOf("--app");
        const appFilter = appFlagIdx >= 0 ? args[appFlagIdx + 1]?.toLowerCase() : undefined;
        const filteredWindows =
          appFilter !== undefined
            ? windows.filter((w) => String(w["app_name"]).toLowerCase() === appFilter)
            : windows;
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({ ok: true, data: filteredWindows }),
        };
      }

      if (cmd === "list-apps") {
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
                  pid: 500,
                  presentation: "foreground",
                },
                {
                  name: "访达",
                  bundle_id: "com.apple.finder",
                  pid: 683,
                  presentation: "foreground",
                },
              ],
            },
          }),
        };
      }

      if (cmd === "list-displays") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            ok: true,
            data: [
              {
                id: "1",
                is_primary: true,
                scale: 2,
                bounds: { x: 0, y: 0, width: 1512, height: 982 },
              },
            ],
          }),
        };
      }

      if (cmd === "launch") {
        if (options.failLaunchName && args[1] === options.failLaunchName) {
          return {
            exitCode: 1,
            stderr: "",
            stdout: JSON.stringify({
              ok: false,
              error: { code: "APP_NOT_FOUND", message: `App not found: ${args[1]}` },
            }),
          };
        }
        launched = true;
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({ ok: true, data: { pid: 600 } }),
        };
      }

      if (cmd === "snapshot") {
        const sparse = options.wechatSparseAx ?? true;
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            ok: true,
            data: {
              app: "微信",
              snapshot_id: "s1",
              ref_count: sparse ? 3 : 24,
              complete: true,
              tree: {
                role: "window",
                name: "微信",
                children: [
                  {
                    role: "button",
                    name: "关闭",
                    ref_id: "@s1:e1",
                    bounds: { x: 412, y: 212, width: 14, height: 14 },
                  },
                ],
              },
            },
          }),
        };
      }

      if (cmd === "clipboard-get") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({ ok: true, data: { text: clipboardText } }),
        };
      }

      if (cmd === "clipboard-set") {
        clipboardText = runOpts.stdin ?? "";
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, data: {} }) };
      }

      if (cmd === "focus-window") {
        if (options.focusWindowLeavesFrontmostPid !== undefined) {
          currentFrontmostPid = options.focusWindowLeavesFrontmostPid;
        }
        if (options.failFocusWindow) {
          return {
            exitCode: 1,
            stderr: "",
            stdout: JSON.stringify({
              ok: false,
              error: { code: "TIMEOUT", message: "Window focus did not settle" },
            }),
          };
        }
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, data: {} }) };
      }

      if ((cmd === "set-value" || cmd === "type") && options.failAxWrite) {
        return {
          exitCode: 1,
          stderr: "",
          stdout: JSON.stringify({
            ok: false,
            error: { code: "ACTION_NOT_SUPPORTED", message: "Unsupported AX write" },
          }),
        };
      }

      if (cmd === "press" && options.failPaste && args[1]?.includes("+v")) {
        return {
          exitCode: 1,
          stderr: "",
          stdout: JSON.stringify({
            ok: false,
            error: { code: "ACTION_FAILED", message: "Paste failed" },
          }),
        };
      }

      return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, data: {} }) };
    },
  });

  let captureOcrRequested = false;
  const overlay = options.enableOverlayRecording
    ? createMacDesktopOverlay("full", {
        send: (payload) => {
          overlayEvents.push(payload);
        },
        subscribeUserStop: (listener) => {
          stopListeners.add(listener);
          return () => {
            stopListeners.delete(listener);
          };
        },
      })
    : createNoopOverlay();

  const runtime = createDesktopRuntime({
    client,
    overlay,
    platform,
    sleep: options.useRealAbortableSleep
      ? defaultSleep
      : async (_ms, signal) => {
          if (signal?.aborted) {
            throw signal.reason ?? new Error("Aborted");
          }
        },
    checkVisionReady: async () => true,
    getFrontmostApp: async () =>
      currentFrontmostPid !== undefined ? { pid: currentFrontmostPid } : undefined,
    activateApp: async (target) => {
      activateCalls.push(target);
      if (options.macActivateSucceeds) {
        if (target.pid !== undefined) {
          currentFrontmostPid = target.pid;
        }
        return {
          activated: true,
          ...(target.pid !== undefined ? { pid: target.pid, frontmostPid: target.pid } : {}),
          elapsedMs: 12,
        };
      }
      return undefined;
    },
    windowAtPoint: async (x, y) => options.windowAtPointHandler?.(x, y),
    atomicClick: async (clickOpts) => {
      if (!options.atomicClickSucceeds) {
        return undefined;
      }
      atomicClicks.push({
        x: clickOpts.x,
        y: clickOpts.y,
        ...(clickOpts.button !== undefined ? { button: clickOpts.button } : {}),
      });
      options.onAtomicClick?.(clickOpts.x, clickOpts.y);
      return { restoredCursor: true, yieldedMs: 0, elapsedMs: 18 };
    },
    shutdown: () => {},
    capture: async (capOpts) => {
      captureOcrRequested = capOpts.runOcr;
      captureRegions.push(capOpts.region);
      const baseBounds = capOpts.window?.bounds ?? { x: 0, y: 0, width: 1512, height: 982 };
      const bounds = capOpts.region
        ? {
            x: baseBounds.x + capOpts.region.x,
            y: baseBounds.y + capOpts.region.y,
            width: capOpts.region.width,
            height: capOpts.region.height,
          }
        : baseBounds;
      const texts = options.ocrTexts ?? ["文件传输助手"];
      return {
        fullBounds: baseBounds,
        captureBounds: bounds,
        origPixelWidth: bounds.width * 2,
        origPixelHeight: bounds.height * 2,
        ocrAvailable: true,
        ocrBlocks: capOpts.runOcr
          ? texts.map((text, idx) => ({
              ref: `ocr_${capOpts.observationId}_${String(idx + 1)}`,
              text,
              confidence: 0.99,
              localBounds: { x: 80, y: 120 + idx * 30, width: 140, height: 24 },
              screenBounds: {
                x: baseBounds.x + 80,
                y: baseBounds.y + 120 + idx * 30,
                width: 140,
                height: 24,
              },
              center: { x: baseBounds.x + 150, y: baseBounds.y + 132 + idx * 30 },
            }))
          : [],
        ...(capOpts.includeImage
          ? {
              image: { data: "ZmFrZS1qcGVn", mimeType: "image/jpeg" },
              imageWidth: 900,
              imageHeight: 700,
            }
          : {}),
      };
    },
  });

  const tools = new Map(createRuyiTools(runtime).map((tool) => [tool.name, tool]));
  const callTool = async (name: string, input: Record<string, unknown>) => {
    const tool = tools.get(name);
    assert.ok(tool, `Missing tool ${name}`);
    const parsedInput = tool.input.parse(input);
    try {
      const execute = tool.execute as (
        args: unknown,
        ctx: AgentContext,
      ) => Promise<Record<string, unknown>>;
      const raw = await execute(parsedInput, createFakeCtx());
      const rawImages = raw["mcpImages"];
      const images: readonly ToolResultImage[] = Array.isArray(rawImages)
        ? (rawImages as readonly ToolResultImage[])
        : [];
      const { mcpImages: _dropped, ...payload } = raw;
      return { isError: false, payload, images };
    } catch (error) {
      if (isStructuredToolError(error)) {
        return {
          isError: true,
          payload: error.payload as Record<string, unknown>,
          images: [] as readonly ToolResultImage[],
        };
      }
      throw error;
    }
  };

  return {
    calls,
    overlayEvents,
    atomicClicks,
    triggerUserStop: () => {
      for (const fn of [...stopListeners]) {
        fn();
      }
    },
    activateCalls,
    captureRegions,
    callTool,
    getClipboard: () => clipboardText,
    wasOcrRequested: () => captureOcrRequested,
    setFrontmostPid: (pid: number | undefined) => {
      currentFrontmostPid = pid;
    },
    moveWechatWindow: (next: { x: number; y: number; width: number; height: number }) => {
      wechatBounds = next;
    },
    closeWechatWindow: () => {
      wechatClosed = true;
    },
  };
}

describe("Ruyi desktop tools", () => {
  it("reports missing screen recording guidance in desktop_status", async () => {
    const h = createTestHarness();
    const res = await h.callTool("desktop_status", {});
    assert.equal(res.isError, false);
    assert.equal(res.payload["agent"], "ruyi-agent");
    assert.equal(res.payload["binarySource"], "bundled");
    const guidance = res.payload["guidance"] as string[];
    assert.ok(guidance.some((line) => line.includes("屏幕录制")));
  });

  it("auto-enables Vision OCR for sparse AX apps (WeChat) and emits mcpImages", async () => {
    const h = createTestHarness({ wechatSparseAx: true });
    const res = await h.callTool("desktop_observe", { app: "WeChat" });
    assert.equal(res.isError, false);
    assert.equal(h.wasOcrRequested(), true);
    assert.equal(res.images.length, 1);
    const ocr = res.payload["ocr"] as Array<{ ref: string; text: string }>;
    assert.equal(ocr[0]?.ref, "ocr_1_1");
    assert.equal(ocr[0]?.text, "文件传输助手");

    // Clicking OCR ref focuses target window and clicks exact center in screen coordinates.
    const clickRes = await h.callTool("desktop_click", { ref: "ocr_1_1" });
    assert.equal(clickRes.isError, false);
    assert.equal(clickRes.payload["method"], "ocr-ref");
    assert.deepEqual(clickRes.payload["screenPoint"], { x: 550, y: 332 });
    assert.ok(h.calls.some((c) => c.args[0] === "focus-window" && c.args.includes("w-wechat")));
    assert.ok(h.calls.some((c) => c.args[0] === "mouse-click" && c.args.includes("--xy=550,332")));
  });

  it("skips Vision OCR in auto mode when AX tree already has rich refs", async () => {
    const h = createTestHarness({ wechatSparseAx: false });
    const res = await h.callTool("desktop_observe", { app: "微信" });
    assert.equal(res.isError, false);
    assert.equal(h.wasOcrRequested(), false);
    assert.equal(res.payload["ocr"], undefined);
  });

  it("pastes Chinese text safely and restores previous clipboard even on failure", async () => {
    const h = createTestHarness({ initialClipboard: "请保留我的原剪贴板" });
    const res = await h.callTool("desktop_type", { text: "明天下午三点可以" });
    assert.equal(res.isError, false);
    assert.equal(res.payload["method"], "clipboard-paste");
    assert.equal(res.payload["submitted"], false);
    assert.equal(res.payload["clipboardRestored"], true);
    assert.equal(h.getClipboard(), "请保留我的原剪贴板");
    assert.ok(!h.calls.some((c) => c.args[0] === "press" && c.args[1] === "return"));

    const failing = createTestHarness({ initialClipboard: "保护内容", failPaste: true });
    const failRes = await failing.callTool("desktop_type", { text: "新内容" });
    assert.equal(failRes.isError, true);
    assert.equal(failing.getClipboard(), "保护内容");
  });

  it("falls back from AX write failure to clipboard paste in auto mode", async () => {
    const h = createTestHarness({ failAxWrite: true });
    const res = await h.callTool("desktop_type", { ref: "@s1:e1", text: "hello" });
    assert.equal(res.isError, false);
    assert.equal(res.payload["method"], "clipboard-paste");
  });

  it("launches missing app in desktop_focus when launchIfNotRunning is true", async () => {
    const h = createTestHarness();
    const res = await h.callTool("desktop_focus", { app: "Notes" });
    assert.equal(res.isError, false);
    assert.equal(res.payload["launched"], true);
    assert.equal((res.payload["window"] as { appName: string }).appName, "备忘录");
  });

  it("normalizes key combos across macOS and Windows", () => {
    assert.equal(normalizeKeyCombo("Primary+F", "darwin"), "cmd+f");
    assert.equal(normalizeKeyCombo("Primary+F", "win32"), "ctrl+f");
    assert.equal(normalizeKeyCombo("Enter", "darwin"), "return");
    assert.equal(normalizeKeyCombo("Esc", "darwin"), "escape");
  });

  it("scrolls at center of last observed window when no coordinates given", async () => {
    const h = createTestHarness();
    await h.callTool("desktop_observe", { app: "WeChat" });
    const res = await h.callTool("desktop_scroll", { direction: "down", amount: 6 });
    assert.equal(res.isError, false);
    assert.deepEqual(res.payload["screenPoint"], { x: 850, y: 550 });
    assert.ok(h.calls.some((c) => c.args[0] === "mouse-wheel" && c.args.includes("--dy=-6")));
  });

  it("recomputes OCR click point when window moves and rejects stale_ref when resized", async () => {
    const h = createTestHarness({ wechatSparseAx: true });
    await h.callTool("desktop_observe", { app: "WeChat" });

    // Window translated by (+100, +50), same dimensions -> dynamically adjusted click point
    h.moveWechatWindow({ x: 500, y: 250, width: 900, height: 700 });
    const movedClick = await h.callTool("desktop_click", { ref: "ocr_1_1" });
    assert.equal(movedClick.isError, false);
    assert.deepEqual(movedClick.payload["screenPoint"], { x: 650, y: 382 });

    // Window resized -> must reject stale_ref to avoid clicking shifted layout
    h.moveWechatWindow({ x: 500, y: 250, width: 1100, height: 700 });
    const resizedClick = await h.callTool("desktop_click", { ref: "ocr_1_1" });
    assert.equal(resizedClick.isError, true);
    assert.equal(resizedClick.payload["code"], "stale_ref");

    // Window closed -> must reject window_not_found
    h.closeWechatWindow();
    const closedClick = await h.callTool("desktop_click", { ref: "ocr_1_1" });
    assert.equal(closedClick.isError, true);
    assert.equal(closedClick.payload["code"], "window_not_found");
  });

  it("targets the AX snapshot window when desktop_type submits in AX mode", async () => {
    const h = createTestHarness({ wechatSparseAx: false });
    await h.callTool("desktop_observe", { app: "WeChat" });
    const res = await h.callTool("desktop_type", {
      ref: "@s1:e1",
      text: "hello",
      clearFirst: true,
      submit: true,
    });
    assert.equal(res.isError, false);
    assert.equal(res.payload["method"], "ax-set-value");
    const pressCall = h.calls.find((c) => c.args[0] === "press" && c.args[1] === "return");
    assert.ok(pressCall, "Expected return key press");
    assert.ok(pressCall.args.includes("--window-id"));
    assert.ok(pressCall.args.includes("w-wechat"));
    assert.ok(!pressCall.args.includes("--headed"));
  });

  it("falls back to bundle ID when launching Chinese alias fails and errors cleanly when launch disabled", async () => {
    const h = createTestHarness({ failLaunchName: "备忘录" });
    const noLaunch = await h.callTool("desktop_focus", {
      app: "备忘录",
      launchIfNotRunning: false,
    });
    assert.equal(noLaunch.isError, true);
    assert.equal(noLaunch.payload["code"], "window_not_found");

    const launched = await h.callTool("desktop_focus", { app: "备忘录" });
    assert.equal(launched.isError, false);
    assert.equal(launched.payload["launched"], true);
    const launchCall = h.calls.find(
      (c) => c.args[0] === "launch" && c.args[1] === "com.apple.Notes",
    );
    assert.ok(launchCall, "Expected bundle ID fallback launch call");
    assert.ok(
      launchCall.args.includes("--headed"),
      "Expected --headed when launching with activate",
    );
  });

  it("avoids duplicate list-windows IPC in desktop_list_windows and marks display origin on screen observe", async () => {
    const h = createTestHarness();
    const listRes = await h.callTool("desktop_list_windows", { app: "WeChat" });
    assert.equal(listRes.isError, false);
    const listWindowCalls = h.calls.filter((c) => c.args[0] === "list-windows");
    assert.equal(listWindowCalls.length, 1);

    const screenObs = await h.callTool("desktop_observe", { screen: 0 });
    assert.equal(screenObs.isError, false);
    assert.equal((screenObs.payload["coordinateSpace"] as { origin: string }).origin, "display");
  });

  it("passes --headed on agent-desktop clipboard-set to avoid POLICY_DENIED", async () => {
    const h = createTestHarness({ initialClipboard: "旧内容" });
    const res = await h.callTool("desktop_type", { text: "测试中文输入" });
    assert.equal(res.isError, false);
    const clipSetCalls = h.calls.filter((c) => c.args[0] === "clipboard-set");
    assert.equal(clipSetCalls.length, 2);
    for (const call of clipSetCalls) {
      assert.ok(call.args.includes("--headed"), `Expected --headed in ${call.args.join(" ")}`);
    }
  });

  it("uses fast frontmost path, macOS native activation, and focus-window false-negative recovery", async () => {
    // 1) Already frontmost -> 0ms fast path (skips activateApp and focus-window)
    const fast = createTestHarness({ frontmostPid: 500, macActivateSucceeds: true });
    const fastFocus = await fast.callTool("desktop_focus", { app: "微信" });
    assert.equal(fastFocus.isError, false);
    assert.equal(fastFocus.payload["fastPath"], true);
    assert.equal(fast.activateCalls.length, 0);
    assert.ok(!fast.calls.some((c) => c.args[0] === "focus-window"));

    // 2) Not frontmost on macOS -> native Cocoa activateApp avoids slow focus-window
    const nativeAct = createTestHarness({ frontmostPid: 999, macActivateSucceeds: true });
    const actRes = await nativeAct.callTool("desktop_focus", { app: "微信" });
    assert.equal(actRes.isError, false);
    assert.equal(actRes.payload["fastPath"], false);
    assert.deepEqual(nativeAct.activateCalls, [
      { pid: 500, windowBounds: { x: 400, y: 200, width: 900, height: 700 } },
    ]);
    assert.ok(!nativeAct.calls.some((c) => c.args[0] === "focus-window"));

    // 3) Fallback focus-window false negative recovers when frontmost PID actually switched
    const fallback = createTestHarness({
      frontmostPid: 999,
      macActivateSucceeds: false,
      failFocusWindow: true,
      focusWindowLeavesFrontmostPid: 500,
    });
    const recRes = await fallback.callTool("desktop_focus", { app: "微信" });
    assert.equal(recRes.isError, false);
    assert.ok(fallback.calls.some((c) => c.args[0] === "focus-window"));
  });

  it("caches sparse AX apps to skip redundant snapshots and flags security alerts with region observe", async () => {
    const h = createTestHarness({
      wechatSparseAx: true,
      ocrTexts: ["提示", "为了你的账号安全，请重新登录。"],
    });
    const first = await h.callTool("desktop_observe", { app: "微信" });
    assert.equal(first.isError, false);
    assert.equal(first.payload["axSkippedReason"], undefined);
    assert.ok(
      typeof first.payload["securityAlert"] === "string" &&
        first.payload["securityAlert"].includes("账号安全"),
    );

    const second = await h.callTool("desktop_observe", {
      app: "微信",
      region: { x: 20, y: 40, width: 300, height: 200 },
    });
    assert.equal(second.isError, false);
    assert.ok(typeof second.payload["axSkippedReason"] === "string");
    assert.equal((second.payload["coordinateSpace"] as { cropped?: boolean }).cropped, true);
    assert.deepEqual(h.captureRegions[1], { x: 20, y: 40, width: 300, height: 200 });
    // Snapshot should only have been invoked once across both observations.
    assert.equal(h.calls.filter((c) => c.args[0] === "snapshot").length, 1);
  });

  it("executes desktop_batch in one round-trip, hoists mcpImages to top level, and stops on error", async () => {
    const h = createTestHarness({
      frontmostPid: 500,
      macActivateSucceeds: true,
      wechatSparseAx: true,
    });
    const res = await h.callTool("desktop_batch", {
      app: "微信",
      steps: [
        { action: "press_key", combo: "cmd+f" },
        { action: "wait", ms: 200 },
        { action: "type", text: "文件传输助手", clearFirst: true },
        { action: "wait", ms: 300 },
        { action: "press_key", combo: "return" },
      ],
      observeAfter: true,
    });

    assert.equal(res.isError, false);
    assert.equal(res.payload["completed"], true);
    assert.equal(res.payload["executedSteps"], 5);
    assert.equal(res.payload["prefocused"], true);
    // mcpImages must be hoisted to top level (extracted into res.images) and stripped from nested observation
    assert.equal(res.images.length, 1);
    const observation = res.payload["observation"] as Record<string, unknown>;
    assert.ok(observation);
    assert.equal(observation["mcpImages"], undefined);
    assert.ok(Array.isArray(observation["ocr"]));

    // Error handling: stops immediately when stopOnError=true (default)
    const errRes = await h.callTool("desktop_batch", {
      app: "微信",
      steps: [
        { action: "wait", ms: 10 },
        { action: "click", ref: "ocr_missing_999" },
        { action: "press_key", combo: "escape" },
      ],
      observeAfter: true,
    });
    assert.equal(errRes.isError, false);
    assert.equal(errRes.payload["completed"], false);
    assert.equal(errRes.payload["executedSteps"], 2);
    const stepResults = errRes.payload["results"] as Array<{ ok: boolean; error?: string }>;
    assert.equal(stepResults[0]?.ok, true);
    assert.equal(stepResults[1]?.ok, false);
    assert.ok(stepResults[1]?.error?.includes("stale_ref"));
    // Even on step failure, observeAfter captures latest state so LLM can recover in 1 turn
    assert.ok(errRes.payload["observation"]);
    assert.equal(errRes.images.length, 1);
  });

  it("activates running macOS app with zero visible windows (e.g. Finder) without slow launch timeout", async () => {
    const h = createTestHarness({ frontmostPid: 500, macActivateSucceeds: true });
    const res = await h.callTool("desktop_focus", { app: "Finder" });
    assert.equal(res.isError, false);
    assert.equal(res.payload["focused"], true);
    assert.equal(res.payload["launched"], false);
    assert.equal(res.payload["hasVisibleWindow"], false);
    assert.ok(typeof res.payload["note"] === "string" && res.payload["note"].includes("cmd+n"));
    assert.deepEqual(h.activateCalls, [{ pid: 683, bundleId: "com.apple.finder" }]);
    assert.ok(!h.calls.some((c) => c.args[0] === "launch"), "Must not call launch for running app");

    // Batch with prefocus on zero-window Finder returns promptly with actionable observeError hint
    const batchRes = await h.callTool("desktop_batch", {
      app: "Finder",
      steps: [{ action: "wait", ms: 10 }],
      observeAfter: true,
    });
    assert.equal(batchRes.isError, false);
    assert.equal(batchRes.payload["completed"], true);
    assert.ok(
      typeof batchRes.payload["observeError"] === "string" &&
        batchRes.payload["observeError"].includes("cmd+n"),
    );
  });

  it("emits full visual feedback telemetry during desktop_batch and halts immediately on user stop button", async () => {
    const h = createTestHarness({
      frontmostPid: 500,
      macActivateSucceeds: true,
      enableOverlayRecording: true,
    });
    await h.callTool("desktop_observe", { app: "微信" });
    h.overlayEvents.length = 0;

    const okBatch = await h.callTool("desktop_batch", {
      intent: "搜索并点击文件传输助手",
      app: "微信",
      steps: [
        { action: "click", ref: "ocr_1_1" },
        { action: "press_key", combo: "cmd+f" },
        { action: "type", text: "测试反馈" },
      ],
      observeAfter: true,
    });
    assert.equal(okBatch.isError, false);
    assert.equal(okBatch.payload["completed"], true);

    const cmds = h.overlayEvents.map((e) => e["cmd"]);
    assert.ok(cmds.includes("overlay_status"), "Expected HUD status updates");
    assert.ok(cmds.includes("overlay_halo"), "Expected target window halo");
    assert.ok(cmds.includes("overlay_highlight"), "Expected OCR element highlight box");
    assert.ok(cmds.includes("overlay_cursor"), "Expected virtual cursor flight");
    assert.ok(cmds.includes("overlay_click"), "Expected click ripple");
    assert.ok(cmds.includes("overlay_badge"), "Expected key/type action badges");

    const firstStatus = h.overlayEvents.find(
      (e) => e["cmd"] === "overlay_status" && String(e["progress"]) === "1/3",
    );
    assert.ok(firstStatus);
    assert.ok(String(firstStatus["title"]).includes("搜索并点击文件传输助手"));
    assert.ok(String(firstStatus["subtitle"]).includes("下一步："));

    // User clicks "停止" button mid-batch during a wait step -> immediately aborts remaining steps & skips observe
    const stoppable = createTestHarness({
      frontmostPid: 500,
      macActivateSucceeds: true,
      enableOverlayRecording: true,
      useRealAbortableSleep: true,
    });
    setTimeout(() => {
      stoppable.triggerUserStop();
    }, 45);
    const stoppedRes = await stoppable.callTool("desktop_batch", {
      intent: "测试急停",
      app: "微信",
      steps: [
        { action: "wait", ms: 400 },
        { action: "press_key", combo: "return" },
      ],
      observeAfter: true,
    });
    assert.equal(stoppedRes.isError, false);
    assert.equal(stoppedRes.payload["completed"], false);
    assert.equal(stoppedRes.payload["stoppedByUser"], true);
    assert.equal(stoppedRes.payload["executedSteps"], 1);
    assert.equal(stoppedRes.payload["observation"], undefined);
    assert.ok(!stoppable.calls.some((c) => c.args[0] === "press" && c.args[1] === "return"));
  });

  it("decouples user mouse: headless AX click animates virtual cursor without moving physical mouse, and physical click uses atomicClick restore", async () => {
    const h = createTestHarness({
      frontmostPid: 500,
      macActivateSucceeds: true,
      enableOverlayRecording: true,
      atomicClickSucceeds: true,
      wechatSparseAx: false,
    });
    await h.callTool("desktop_observe", { app: "微信" });
    h.overlayEvents.length = 0;

    // 1) Headless AX ref click: animates virtual cursor at AX bounds without touching physical mouse
    const axClick = await h.callTool("desktop_click", { ref: "@s1:e1" });
    assert.equal(axClick.isError, false);
    assert.equal(axClick.payload["method"], "ax-ref");
    assert.equal(axClick.payload["cursorRestored"], true);
    assert.ok(String(axClick.payload["target"]).includes("关闭"));
    assert.equal(h.atomicClicks.length, 0);
    assert.ok(!h.calls.some((c) => c.args[0] === "mouse-click"));
    assert.ok(h.overlayEvents.some((e) => e["cmd"] === "overlay_cursor"));
    assert.ok(h.overlayEvents.some((e) => e["cmd"] === "overlay_highlight"));

    // 2) Headless Chinese AX set-value (clearFirst: true) avoids clipboard swap
    const axChineseType = await h.callTool("desktop_type", {
      ref: "@s1:e1",
      text: "无头中文写入测试",
      clearFirst: true,
    });
    assert.equal(axChineseType.isError, false);
    assert.equal(axChineseType.payload["method"], "ax-set-value");

    // 3) Coordinate physical click uses atomicClick (instant restore) instead of agent-desktop mouse-click
    const coordClick = await h.callTool("desktop_click", { x: 100, y: 120 });
    assert.equal(coordClick.isError, false);
    assert.equal(coordClick.payload["cursorRestored"], true);
    assert.equal(h.atomicClicks.length, 1);
    assert.ok(!h.calls.some((c) => c.args[0] === "mouse-click"));

    // 4) desktop_batch exposes cursorRestored per click step and runs AX+OCR concurrently when ocr='always'
    const batchClick = await h.callTool("desktop_batch", {
      intent: "验证批量点击透出归位标记",
      app: "微信",
      steps: [{ action: "click", x: 120, y: 140 }],
      observeAfter: true,
      observeOptions: { includeAx: true, ocr: "always" },
    });
    assert.equal(batchClick.isError, false);
    const stepResults = batchClick.payload["results"] as Array<{ cursorRestored?: boolean }>;
    assert.equal(stepResults[0]?.cursorRestored, true);
  });

  it("keeps coordinateSpace='window' anchored to full window after region observe, supports explicit 'region', and blocks out-of-bounds clicks", async () => {
    const h = createTestHarness({
      frontmostPid: 500,
      macActivateSucceeds: true,
      atomicClickSucceeds: true,
    });
    // Window bounds in harness: (400, 200, 900x700)
    const obs = await h.callTool("desktop_observe", {
      app: "微信",
      region: { x: 500, y: 80, width: 380, height: 500 },
      ocr: "never",
    });
    assert.equal(obs.isError, false);
    const space = obs.payload["coordinateSpace"] as {
      width: number;
      height: number;
      cropped?: boolean;
      cropRegion?: { x: number; y: number; width: number; height: number };
    };
    assert.equal(space.width, 900);
    assert.equal(space.height, 700);
    assert.equal(space.cropped, true);
    assert.deepEqual(space.cropRegion, { x: 500, y: 80, width: 380, height: 500 });

    // Default coordinateSpace='window' must NOT drift by crop offset (500, 80)
    const winClick = await h.callTool("desktop_click", { x: 750, y: 640 });
    assert.equal(winClick.isError, false);
    assert.deepEqual(winClick.payload["screenPoint"], { x: 400 + 750, y: 200 + 640 });

    // Scroll with window coordinates after region observe also stays anchored to full window
    const winScroll = await h.callTool("desktop_scroll", {
      direction: "up",
      amount: 10,
      x: 700,
      y: 300,
    });
    assert.equal(winScroll.isError, false);
    assert.deepEqual(winScroll.payload["screenPoint"], { x: 400 + 700, y: 200 + 300 });

    // Explicit coordinateSpace='region' uses cropRegion origin (400+500=900, 200+80=280)
    const regClick = await h.callTool("desktop_click", {
      x: 100,
      y: 120,
      coordinateSpace: "region",
    });
    assert.equal(regClick.isError, false);
    assert.deepEqual(regClick.payload["screenPoint"], { x: 1000, y: 400 });

    // Out-of-bounds window coordinate is rejected before firing any physical click
    const beforeCount = h.atomicClicks.length;
    const oobClick = await h.callTool("desktop_click", { x: 1250, y: 800 });
    assert.equal(oobClick.isError, true);
    assert.equal(oobClick.payload["code"], "target_out_of_bounds");
    assert.equal(h.atomicClicks.length, beforeCount);
  });

  it("auto-heals overlapping window occlusion by raising target window, and fails only on persistent cross-app occlusion", async () => {
    let occluded = true;
    const h = createTestHarness({
      frontmostPid: 500,
      macActivateSucceeds: true,
      atomicClickSucceeds: true,
      windowAtPointHandler: () => {
        if (occluded) {
          return {
            found: true,
            windowId: "w-9999",
            pid: 999,
            appName: "Rex",
            bounds: { x: 300, y: 100, width: 1200, height: 900 },
          };
        }
        // Co-located sibling layer (e.g. Electron dual-layer window like Feishu) is accepted immediately
        return {
          found: true,
          windowId: "w-102",
          pid: 500,
          appName: "微信",
          bounds: { x: 400, y: 200, width: 900, height: 700 },
        };
      },
    });
    await h.callTool("desktop_observe", { app: "微信", ocr: "never" });

    // Simulate raising target window clears occlusion on first activateApp call
    const origLength = h.activateCalls.length;
    const healedHarness = createTestHarness({
      frontmostPid: 500,
      macActivateSucceeds: true,
      atomicClickSucceeds: true,
      windowAtPointHandler: () =>
        healedHarness.activateCalls.length > 0
          ? {
              found: true,
              windowId: "w-102",
              pid: 500,
              appName: "微信",
              bounds: { x: 400, y: 200, width: 900, height: 700 },
            }
          : {
              found: true,
              windowId: "w-9999",
              pid: 999,
              appName: "Rex",
              bounds: { x: 300, y: 100, width: 1200, height: 900 },
            },
    });
    await healedHarness.callTool("desktop_observe", { app: "微信", ocr: "never" });
    const healedClick = await healedHarness.callTool("desktop_click", { x: 200, y: 200 });
    assert.equal(healedClick.isError, false);
    assert.equal(healedHarness.activateCalls.length, 1);
    assert.equal(healedHarness.atomicClicks.length, 1);

    // Persistent cross-app occlusion that cannot be raised is rejected with target_occluded
    const blockedClick = await h.callTool("desktop_click", { x: 200, y: 200 });
    assert.equal(blockedClick.isError, true);
    assert.equal(blockedClick.payload["code"], "target_occluded");
    assert.ok(h.activateCalls.length > origLength);
    assert.equal(h.atomicClicks.length, 0);
    occluded = false;
  });

  it("aborts batch type/press_key with focus_lost when foreground unexpectedly switches to another app", async () => {
    const h = createTestHarness({
      frontmostPid: 500,
      macActivateSucceeds: true,
      atomicClickSucceeds: true,
      onAtomicClick: () => {
        // Simulate an accidental focus switch to another app (PID 999) right after clicking
        h.setFrontmostPid(999);
      },
    });
    const res = await h.callTool("desktop_batch", {
      app: "微信",
      steps: [
        { action: "click", x: 100, y: 100 },
        { action: "type", text: "绝不能粘到 Rex 里的消息", submit: false },
        { action: "press_key", combo: "return" },
      ],
      observeAfter: false,
    });

    assert.equal(res.isError, false);
    assert.equal(res.payload["completed"], false);
    assert.equal(res.payload["executedSteps"], 2);
    const stepResults = res.payload["results"] as Array<{
      action: string;
      ok: boolean;
      error?: string;
    }>;
    assert.equal(stepResults[0]?.ok, true);
    assert.equal(stepResults[1]?.ok, false);
    assert.ok(stepResults[1]?.error?.includes("[focus_lost]"));
    // Must not paste or send return once foreground drifted away
    assert.ok(!h.calls.some((c) => c.args[0] === "press"));
    assert.equal(h.getClipboard(), "原始剪贴板内容");
  });

  it("checks foreground right before paste, submit return, and repeated key presses, and halts even when stopOnError=false", async () => {
    // 1) Focus drifts during clipboard preparation -> aborts before Cmd+V and restores original clipboard
    let frontPid = 500;
    const pressLog: string[] = [];
    let clipboard = "用户原有剪贴板";
    const client = new AgentDesktopClient({
      binary: {
        binaryPath: "mock-agent-desktop",
        env: {},
        source: "bundled",
        packageVersion: "1.4.0",
      },
      runner: async (_bin, args, _env, runOpts: CommandRunOptions) => {
        if (args[0] === "list-apps") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              version: "1.0",
              ok: true,
              command: "list-apps",
              data: { apps: [{ name: "微信", pid: 500, bundle_id: "com.tencent.xinWeChat" }] },
            }),
          };
        }
        if (args[0] === "list-windows") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              version: "1.0",
              ok: true,
              command: "list-windows",
              data: [
                {
                  id: "w-101",
                  app_name: "微信",
                  title: "微信",
                  pid: 500,
                  bounds: { x: 400, y: 200, width: 900, height: 700 },
                  is_focused: frontPid === 500,
                  visible: true,
                  accessible: true,
                },
              ],
            }),
          };
        }
        if (args[0] === "clipboard-get") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              version: "1.0",
              ok: true,
              command: "clipboard-get",
              data: { text: clipboard },
            }),
          };
        }
        if (args[0] === "clipboard-set") {
          clipboard = runOpts.stdin ?? args[1] ?? "";
          // Inject focus loss right when clipboard is swapped for paste
          if (clipboard === "敏感草稿") {
            frontPid = 999;
          }
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              version: "1.0",
              ok: true,
              command: "clipboard-set",
              data: { ok: true },
            }),
          };
        }
        if (args[0] === "press") {
          const combo = args[1] ?? "";
          pressLog.push(`${combo}@${String(frontPid)}`);
          if (combo === "ctrl+v" && clipboard === "仅粘贴不提交草稿") {
            frontPid = 999; // Focus jumps right after paste before submit return
          }
          if (combo === "cmd+w" && pressLog.length === 1) {
            frontPid = 999; // Focus jumps after first cmd+w in repeat=2
          }
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({ version: "1.0", ok: true, command: "press", data: {} }),
          };
        }
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({ version: "1.0", ok: true, command: args[0], data: {} }),
        };
      },
    });
    const rt = createDesktopRuntime({
      client,
      platform: "linux", // Use client clipboard path so fault injection hooks clipboard-set deterministically
      sleep: async () => {},
      getFrontmostApp: async () => ({ pid: frontPid, name: frontPid === 500 ? "微信" : "Rex" }),
      activateApp: async () => ({ activated: true, pid: 500, frontmostPid: 500, elapsedMs: 5 }),
      windowAtPoint: async () => undefined,
      shutdown: () => {},
    });
    const batchTool = createRuyiTools(rt).find((t) => t.name === "desktop_batch");
    assert.ok(batchTool);
    const executeBatch = batchTool.execute as (
      args: unknown,
      ctx: AgentContext,
    ) => Promise<Record<string, unknown>>;

    // Even with stopOnError=false, focus_lost halts the batch and restores clipboard without pasting/submitting
    const pasteRes = (await executeBatch(
      batchTool.input.parse({
        app: "微信",
        stopOnError: false,
        steps: [
          { action: "type", text: "敏感草稿", submit: true },
          { action: "press_key", combo: "return" },
        ],
        observeAfter: false,
      }),
      createFakeCtx(),
    )) as {
      completed: boolean;
      executedSteps: number;
      results: Array<{ ok: boolean; error?: string }>;
    };
    assert.equal(pasteRes.completed, false);
    assert.equal(pasteRes.executedSteps, 1);
    assert.ok(pasteRes.results[0]?.error?.includes("[focus_lost]"));
    assert.deepEqual(pressLog, []);
    assert.equal(clipboard, "用户原有剪贴板");

    // 2) Focus drifts during post-paste settle -> clipboard restored and submit Return is blocked
    frontPid = 500;
    pressLog.length = 0;
    const postPasteRes = (await executeBatch(
      batchTool.input.parse({
        app: "微信",
        steps: [{ action: "type", text: "仅粘贴不提交草稿", submit: true }],
        observeAfter: false,
      }),
      createFakeCtx(),
    )) as { completed: boolean; results: Array<{ ok: boolean; error?: string }> };
    assert.equal(postPasteRes.completed, false);
    assert.deepEqual(pressLog, ["ctrl+v@500"]);
    assert.ok(postPasteRes.results[0]?.error?.includes("[focus_lost]"));
    assert.equal(clipboard, "用户原有剪贴板");

    // 3) repeat=2 press_key: stops before second cmd+w when foreground switches after first press
    frontPid = 500;
    pressLog.length = 0;
    const repeatRes = (await executeBatch(
      batchTool.input.parse({
        app: "微信",
        steps: [{ action: "press_key", combo: "cmd+w", repeat: 2 }],
        observeAfter: false,
      }),
      createFakeCtx(),
    )) as { completed: boolean; results: Array<{ ok: boolean; error?: string }> };
    assert.equal(repeatRes.completed, false);
    assert.deepEqual(pressLog, ["cmd+w@500"]);
    assert.ok(repeatRes.results[0]?.error?.includes("[focus_lost]"));
  });

  it("handles same-app sibling window occlusion vs in-app modal sheets, native final hit rejection, and exact windowId closure", async () => {
    // 1) Same-PID independent large sibling window that stays on top after raise -> target_occluded
    const siblingBlocked = createTestHarness({
      frontmostPid: 500,
      macActivateSucceeds: true,
      atomicClickSucceeds: true,
      windowAtPointHandler: () => ({
        found: true,
        windowId: "w-202",
        pid: 500,
        appName: "微信",
        bounds: { x: 460, y: 240, width: 880, height: 680 },
      }),
    });
    await siblingBlocked.callTool("desktop_observe", { app: "微信", ocr: "never" });
    const sibRes = await siblingBlocked.callTool("desktop_click", { x: 200, y: 200 });
    assert.equal(sibRes.isError, true);
    assert.equal(sibRes.payload["code"], "target_occluded");
    assert.equal(siblingBlocked.atomicClicks.length, 0);

    // 2) Same-PID small centered modal sheet -> allowed without false refusal
    const modalAllowed = createTestHarness({
      frontmostPid: 500,
      macActivateSucceeds: true,
      atomicClickSucceeds: true,
      windowAtPointHandler: () => ({
        found: true,
        windowId: "w-modal",
        pid: 500,
        appName: "微信",
        bounds: { x: 600, y: 380, width: 420, height: 220 },
      }),
    });
    await modalAllowed.callTool("desktop_observe", { app: "微信", ocr: "never" });
    const modalRes = await modalAllowed.callTool("desktop_click", { x: 350, y: 250 });
    assert.equal(modalRes.isError, false);
    assert.equal(modalAllowed.atomicClicks.length, 1);

    // 3) Native atomicClick final hit rejection (window switched during glide/yield) -> target_occluded
    const client = new AgentDesktopClient({
      binary: {
        binaryPath: "mock-agent-desktop",
        env: {},
        source: "bundled",
        packageVersion: "1.4.0",
      },
      runner: async (_bin, args) => {
        if (args[0] === "list-apps") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              version: "1.0",
              ok: true,
              command: "list-apps",
              data: { apps: [{ name: "微信", pid: 500 }] },
            }),
          };
        }
        if (args[0] === "list-windows") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              version: "1.0",
              ok: true,
              command: "list-windows",
              data: [
                {
                  id: "w-101",
                  app_name: "微信",
                  title: "微信",
                  pid: 500,
                  bounds: { x: 400, y: 200, width: 900, height: 700 },
                  is_focused: true,
                  visible: true,
                  accessible: true,
                },
                {
                  id: "w-102",
                  app_name: "微信",
                  title: "独立聊天窗",
                  pid: 500,
                  bounds: { x: 100, y: 100, width: 500, height: 500 },
                  is_focused: false,
                  visible: true,
                  accessible: true,
                },
              ],
            }),
          };
        }
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({ version: "1.0", ok: true, command: args[0], data: {} }),
        };
      },
    });
    // Exact windowId that does not exist must NOT silently fall back to sibling window w-101/w-102
    const missingExact = await client.resolveTargetWindow({ windowId: "w-closed", app: "微信" });
    assert.equal(missingExact, undefined);

    const rtFinalReject = createDesktopRuntime({
      client,
      platform: "darwin",
      sleep: async () => {},
      getFrontmostApp: async () => ({ pid: 500, name: "微信" }),
      activateApp: async () => ({ activated: true, pid: 500, frontmostPid: 500, elapsedMs: 5 }),
      windowAtPoint: async () => ({
        found: true,
        windowId: "w-101",
        pid: 500,
        appName: "微信",
        bounds: { x: 400, y: 200, width: 900, height: 700 },
      }),
      atomicClick: async () => ({
        clicked: false,
        restoredCursor: true,
        yieldedMs: 50,
        elapsedMs: 55,
        occludedBy: { pid: 999, appName: "Rex", windowId: "w-999" },
      }),
      shutdown: () => {},
    });
    rtFinalReject.observations.record({
      id: "1",
      window: {
        id: "w-101",
        appName: "微信",
        title: "微信",
        pid: 500,
        bounds: { x: 400, y: 200, width: 900, height: 700 },
        isFocused: true,
        visible: true,
        accessible: true,
      },
      ocrByRef: new Map(),
    });
    const clickTool = createRuyiTools(rtFinalReject).find((t) => t.name === "desktop_click");
    assert.ok(clickTool);
    await assert.rejects(
      () =>
        (clickTool.execute as (args: unknown, ctx: AgentContext) => Promise<unknown>)(
          clickTool.input.parse({ x: 100, y: 100 }),
          createFakeCtx(),
        ),
      (err: unknown) => isStructuredToolError(err) && err.payload.code === "target_occluded",
    );
  });

  it("does not inherit stale observed window in app-less batch and keeps display region coords consistent", async () => {
    const h = createTestHarness({
      frontmostPid: 999, // User focused another app B (PID 999) after observing app A (PID 500)
      macActivateSucceeds: true,
      atomicClickSucceeds: true,
    });
    // Observe WeChat (PID 500), then call app-less desktop_batch to press cmd+n in currently focused app (PID 999)
    await h.callTool("desktop_observe", { app: "微信", ocr: "never" });
    const appLessBatch = await h.callTool("desktop_batch", {
      steps: [{ action: "press_key", combo: "cmd+n" }],
      observeAfter: false,
    });
    assert.equal(appLessBatch.isError, false);
    assert.equal(appLessBatch.payload["completed"], true);

    // Calling coordinateSpace='region' with no prior cropped observation fails cleanly instead of clicking raw screen coords
    const noObsHarness = createTestHarness({ atomicClickSucceeds: true });
    const noRegClick = await noObsHarness.callTool("desktop_click", {
      x: 50,
      y: 50,
      coordinateSpace: "region",
    });
    assert.equal(noRegClick.isError, true);
    assert.equal(noRegClick.payload["code"], "invalid_input");
    assert.equal(noObsHarness.atomicClicks.length, 0);

    // Display-level region observe keeps coordinateSpace='window' anchored to full display (0,0), matching OCR bounds
    const dispHarness = createTestHarness({ atomicClickSucceeds: true });
    await dispHarness.callTool("desktop_observe", {
      screen: 0,
      region: { x: 180, y: 120, width: 600, height: 450 },
      ocr: "always",
    });
    const dispWinClick = await dispHarness.callTool("desktop_click", { x: 270, y: 210 });
    assert.equal(dispWinClick.isError, false);
    assert.deepEqual(dispWinClick.payload["screenPoint"], { x: 270, y: 210 });
    const dispRegClick = await dispHarness.callTool("desktop_click", {
      x: 90,
      y: 90,
      coordinateSpace: "region",
    });
    assert.equal(dispRegClick.isError, false);
    assert.deepEqual(dispRegClick.payload["screenPoint"], { x: 270, y: 210 });
  });

  it("desktop_status downgrades macOS accessibility to partial when global list-windows hits perm_denied (-25211)", async () => {
    const client = new AgentDesktopClient({
      binary: { binaryPath: "mock-bin", env: {}, source: "bundled", packageVersion: "1.4.0" },
      runner: async (_bin, args) => {
        if (args[0] === "status") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              ok: true,
              data: {
                platform: "macos",
                version: "1.4.0",
                permissions: {
                  accessibility: { state: "granted" },
                  screen_recording: { state: "granted" },
                },
                supported_surfaces: ["window"],
              },
            }),
          };
        }
        return {
          exitCode: 1,
          stderr: "",
          stdout: JSON.stringify({
            ok: false,
            error: {
              code: "PERM_DENIED",
              message: "Accessibility surface read failed for AXFrontmost (ax_error -25211)",
            },
          }),
        };
      },
    });
    const runtime = createDesktopRuntime({
      platform: "darwin",
      client,
      checkVisionReady: async () => true,
      overlay: createNoopOverlay(),
    });
    const statusTool = createDesktopStatusTool(runtime);
    const result = (await statusTool.execute({}, createFakeCtx())) as Record<string, unknown>;
    const perms = result["permissions"] as Record<string, { state: string; detail?: string }>;
    assert.equal(perms["accessibility"]?.state, "partial");
    assert.match(perms["accessibility"]?.detail ?? "", /-25211/u);
    const guidance = result["guidance"] as string[];
    assert.ok(guidance.some((item) => item.includes("部分授权")));
  });
});

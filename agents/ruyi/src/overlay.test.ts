import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isStructuredToolError } from "@roll-agent/sdk";
import {
  createMacDesktopOverlay,
  formatKeyComboBadge,
  formatKeyComboCaps,
  formatTypePreview,
  looksSensitiveText,
  resolveOverlayMode,
  runWithOverlaySession,
} from "./overlay.ts";

describe("overlay helpers and controller", () => {
  it("resolves RUYI_OVERLAY mode across env vars, test contexts, and platforms", () => {
    assert.equal(resolveOverlayMode({}, "darwin"), "full");
    assert.equal(resolveOverlayMode({ NODE_TEST_CONTEXT: "child" }, "darwin"), "off");
    assert.equal(
      resolveOverlayMode({ NODE_TEST_CONTEXT: "child", RUYI_OVERLAY: "full" }, "darwin"),
      "full",
    );
    assert.equal(resolveOverlayMode({ RUYI_OVERLAY: "minimal" }, "darwin"), "minimal");
    assert.equal(resolveOverlayMode({ RUYI_OVERLAY: "off" }, "darwin"), "off");
    assert.equal(resolveOverlayMode({}, "linux"), "off");
  });

  it("formats key combo badges and text previews cleanly", () => {
    assert.equal(formatKeyComboBadge("cmd+f", "darwin"), "⌘ F");
    assert.deepEqual(formatKeyComboCaps("cmd+shift+tab", "darwin"), ["⌘", "⇧", "⇥ Tab"]);
    assert.equal(formatKeyComboBadge("cmd+shift+tab", "darwin"), "⌘ ⇧ ⇥ Tab");
    assert.equal(formatKeyComboBadge("return", "darwin"), "↩ Return");
    assert.equal(formatKeyComboBadge("ctrl+a", "win32"), "Ctrl A");

    assert.equal(formatTypePreview("你好\n世界"), "⌨️ 输入 5 字：「你好 ↵ 世界」");
    const longPreview = formatTypePreview("这是一段超过十八个字的长文本输入预览验证内容");
    assert.ok(longPreview.includes("…"));

    // Sensitive API keys / tokens / password fields are redacted from on-screen preview
    const fakeKey = "sk-proj1234567890abcdef1234";
    assert.equal(looksSensitiveText(fakeKey), true);
    assert.equal(formatTypePreview(fakeKey), `⌨️ 输入敏感内容（${String(fakeKey.length)} 字）`);
    assert.equal(formatTypePreview("mysecret", { sensitive: true }), "⌨️ 输入敏感内容（8 字）");
  });

  it("respects full vs minimal overlay modes and aborts session on user_stop event", () => {
    const sent: Array<Record<string, unknown>> = [];
    const listeners = new Set<() => void>();
    const transport = {
      send: (payload: Record<string, unknown>) => {
        sent.push(payload);
      },
      subscribeUserStop: (fn: () => void) => {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
    };

    const minimal = createMacDesktopOverlay("minimal", transport);
    assert.equal(minimal.cursorGlideMs, 0);
    minimal.showStatus({ title: "测试中", subtitle: "下一步：回车", progress: "1/2" });
    minimal.moveCursor(100, 200);
    minimal.showKeyBadge("cmd+f", "darwin");
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.["cmd"], "overlay_status");

    sent.length = 0;
    const full = createMacDesktopOverlay("full", transport);
    assert.equal(full.cursorGlideMs, 85);
    full.moveCursor(300, 400, { label: "如意 · 点击" });
    full.showClickRipple(300, 400, { button: "left", clickCount: 2 });
    full.showKeyBadge("cmd+n", "darwin");
    assert.deepEqual(
      sent.map((m) => m["cmd"]),
      ["overlay_cursor", "overlay_click", "overlay_badge"],
    );

    const session = full.beginActionSession();
    assert.equal(session.signal.aborted, false);
    assert.equal(session.isUserStopped(), false);
    for (const fn of listeners) fn();
    assert.equal(session.signal.aborted, true);
    assert.equal(session.isUserStopped(), true);
    assert.ok(isStructuredToolError(session.signal.reason));
    assert.equal(session.signal.reason.payload.code, "user_stopped");
    session.dispose();
    assert.equal(listeners.size, 0);
  });

  it("runWithOverlaySession transitions HUD to auto-hiding error state on failure and preserves user_stopped", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const listeners = new Set<() => void>();
    const overlay = createMacDesktopOverlay("full", {
      send: (payload) => sent.push(payload),
      subscribeUserStop: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    });

    await assert.rejects(
      () =>
        runWithOverlaySession(
          overlay,
          undefined,
          { title: "测试点击" },
          async () => {
            throw new Error("boom");
          },
          () => "done",
        ),
      /boom/,
    );
    const errEvent = sent.at(-1);
    assert.equal(errEvent?.["state"], "error");
    assert.equal(errEvent?.["showStop"], false);
    assert.equal(errEvent?.["autoHideMs"], 4000);

    sent.length = 0;
    await assert.rejects(
      () =>
        runWithOverlaySession(
          overlay,
          undefined,
          { title: "测试急停" },
          async (signal) => {
            for (const fn of listeners) fn();
            if (signal.aborted) {
              throw new Error("wrapped-generic-cancel");
            }
          },
          () => "done",
        ),
      (err: unknown) => isStructuredToolError(err) && err.payload.code === "user_stopped",
    );
    // Must not overwrite the red stopped banner with generic error banner
    assert.ok(!sent.some((e) => e["state"] === "error"));
  });
});

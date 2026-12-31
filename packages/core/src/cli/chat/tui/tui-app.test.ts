import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentSession, SessionEvent } from "@roll-agent/runtime";
import { createTestApp } from "tui";
import { CHAT_PHASES, type HistoryItem } from "../state.ts";
import { ChatSessionRunner } from "../session-runner.ts";
import { extractSelectedText, normalizeSelectionRange } from "./text-selection.ts";
import { createTuiChatApp } from "./tui-app.ts";

function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started >= timeoutMs) {
        clearInterval(timer);
        reject(new Error("Timed out waiting for condition"));
      }
    }, 10);
  });
}

function sendSgrMouse(
  app: ReturnType<typeof createTestApp>,
  buttonCode: number,
  x: number,
  y: number,
  finalChar: "M" | "m",
): void {
  // SGR 1006 mouse coordinates are 1-based.
  app.input(`\x1b[<${String(buttonCode)};${String(x + 1)};${String(y + 1)}${finalChar}`);
  app.settle();
}

describe("TUI Chat App (Phase 1 vertical slice)", () => {
  it("streams real session output and handles modal tool confirmation", async () => {
    const approvals: string[] = [];
    const session = {
      id: "tui-sess-1",
      async *send(input: string): AsyncIterable<SessionEvent> {
        yield { type: "message-start", messageId: "m-1" };
        yield {
          type: "confirmation-required",
          approvalId: "ap-confirm-1",
          agentName: "fs",
          toolName: "write_file",
          input: { path: "demo.txt" },
          reason: "写入文件确认",
          sessionGrantLabel: "本会话允许 fs.write_file",
          expiresAt: new Date(Date.now() + 10_000).toISOString(),
        };
        yield { type: "text-delta", delta: `已处理：**${input}**` };
        yield {
          type: "message-finish",
          text: `已处理：**${input}**`,
          totalUsage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
        };
      },
      approve(approvalId: string, scope?: "session") {
        approvals.push(`${approvalId}:${scope ?? "once"}`);
        return true;
      },
      reject: () => true,
      cancel: () => false,
    } as unknown as AgentSession;

    const runner = new ChatSessionRunner(session, {
      model: "gpt-5",
      contextWindow: 128_000,
      streamFlushMs: 0,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const submitted: string[] = [];
    const tuiApp = createTuiChatApp({
      runner,
      onUserSubmit: (value) => submitted.push(value),
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 90,
      rows: 24,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    app.type("帮我写文件");
    app.press("enter");
    app.settle();

    await waitFor(() => runner.getState().phase === CHAT_PHASES.confirm);
    app.frame.redraw();
    app.settle();
    assert.ok(app.screen().join("\n").includes("执行 fs.write_file"));

    // Press "a" shortcut to approve for session
    app.type("a");
    app.settle();

    await waitFor(() => runner.getState().phase === CHAT_PHASES.idle && !runner.isBusy());
    app.frame.redraw();
    app.settle();

    assert.deepEqual(submitted, ["帮我写文件"]);
    assert.deepEqual(approvals, ["ap-confirm-1:session"]);
    assert.ok(app.screen().join("\n").includes("已处理：帮我写文件"));

    tuiApp.dispose();
    runner.dispose();
  });

  it("scrolls transcript with mouse wheel without touching focused draft and copies dragged CJK text directly", () => {
    const initialHistory: HistoryItem[] = Array.from({ length: 30 }, (_, index) => ({
      kind: index % 2 === 0 ? "user" : "assistant",
      id: `h-${String(index)}`,
      text: `历史消息第${String(index).padStart(2, "0")}条：Hello中文测试`,
    }));

    const session = {
      id: "tui-sess-mouse",
      async *send(): AsyncIterable<SessionEvent> {
        yield { type: "message-finish", text: "" };
      },
      approve: () => true,
      reject: () => true,
      cancel: () => false,
    } as unknown as AgentSession;

    const runner = new ChatSessionRunner(session, {
      model: "gpt-5",
      contextWindow: 128_000,
      initialHistory,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const fallbackCopied: string[] = [];
    const tuiApp = createTuiChatApp({
      runner,
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
      copyToClipboard: async (text) => {
        fallbackCopied.push(text);
        return true;
      },
    });
    const app = createTestApp({
      columns: 90,
      rows: 22,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // 1. Type draft text into the focused prompt
    app.type("草稿不动");
    app.settle();
    const cursorBefore = app.frame.cursor ? { ...app.frame.cursor } : null;
    assert.ok(cursorBefore, "prompt hardware cursor must be active");

    // 2. Wheel up over the transcript viewport while prompt remains focused
    const beforeScreen = app.screen().slice(0, 16).join("\n");
    app.wheel(10, 5, "up");
    app.wheel(10, 5, "up");
    app.settle();
    const afterWheelScreen = app.screen().slice(0, 16).join("\n");

    assert.notEqual(afterWheelScreen, beforeScreen, "mouse wheel should scroll transcript");
    assert.equal(runner.getState().draft, "草稿不动", "scrolling must not alter prompt draft");
    assert.deepEqual(
      app.frame.cursor,
      cursorBefore,
      "scrolling must keep prompt focus and cursor position unchanged",
    );

    // 3. Direct mouse drag-to-select on a transcript row containing CJK text (no Ctrl+T toggle!)
    const target = app.find("Hello中文测试");
    assert.ok(target, "expected target line visible in transcript");
    // Left button press (0), drag (32), release (0 + 'm')
    sendSgrMouse(app, 0, target.x, target.y, "M");
    sendSgrMouse(app, 32, target.x + 12, target.y, "M");
    sendSgrMouse(app, 0, target.x + 12, target.y, "m");

    const oscCopied = app.copied();
    assert.equal(oscCopied.length, 1, "mouse drag release must emit OSC 52 copy");
    assert.equal(oscCopied[0], "Hello中文测试");
    assert.deepEqual(fallbackCopied, ["Hello中文测试"]);
    assert.equal(runner.getState().draft, "草稿不动", "drag-copying must not alter draft");
    assert.ok(app.frame.cursor, "drag-copying must keep prompt focus intact");

    // Also verify pure helper expands selection safely when starting on trailing cell of CJK glyph
    const range = normalizeSelectionRange(
      { x: target.x + 6, y: target.y },
      { x: target.x + 12, y: target.y },
    );
    const partial = extractSelectedText(
      app.frame.cells,
      { x: 0, y: 0, columns: 88, rows: 18 },
      range,
    );
    assert.equal(partial, "中文测试");

    tuiApp.dispose();
    runner.dispose();
  });

  it("supports slash command filtering, /exit, and Ctrl+C cancel/clear semantics", async () => {
    let exited = false;
    let cancelCalled = false;
    let releaseTurn: (() => void) | undefined;

    const session = {
      id: "tui-sess-ctrlc",
      async *send(): AsyncIterable<SessionEvent> {
        yield { type: "message-start", messageId: "m-cancel" };
        if (!cancelCalled) {
          await new Promise<void>((resolve) => {
            releaseTurn = resolve;
          });
        }
        yield { type: "turn-cancelled", reason: "user", message: "已中断" };
      },
      approve: () => true,
      reject: () => true,
      cancel() {
        cancelCalled = true;
        releaseTurn?.();
        return true;
      },
    } as unknown as AgentSession;

    const runner = new ChatSessionRunner(session, {
      model: "gpt-5",
      contextWindow: 128_000,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      onUserSubmit: () => {},
      onExit: () => {
        exited = true;
      },
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 80,
      rows: 22,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // Start busy turn and cancel via Esc
    app.type("长任务");
    app.press("enter");
    await waitFor(() => runner.getState().phase === CHAT_PHASES.busy);
    app.press("escape");
    await waitFor(() => runner.getState().phase === CHAT_PHASES.idle && !runner.isBusy());
    assert.equal(cancelCalled, true);

    // Ctrl+C with non-empty draft clears draft instead of exiting
    app.type("临时内容");
    app.settle();
    app.press("ctrl+c");
    app.settle();
    assert.equal(runner.getState().draft, "");
    assert.equal(exited, false);

    // Slash popup + /exit triggers clean exit
    app.type("/ex");
    app.settle();
    assert.ok(app.screen().join("\n").includes("/exit"));
    app.press("enter");
    app.settle();
    assert.equal(exited, true);

    tuiApp.dispose();
    runner.dispose();
  });

  it("aligns short transcripts to bottom, shows live reasoning immediately, and truncates long tool args", async () => {
    const gates: Array<() => void> = [];
    const nextGate = (): Promise<void> =>
      new Promise((resolve) => {
        gates.push(resolve);
      });

    const session = {
      id: "tui-sess-live",
      async *send(): AsyncIterable<SessionEvent> {
        yield { type: "message-start", messageId: "m-live" };
        yield { type: "reasoning-start", reasoningId: "r-1" };
        await nextGate();
        yield { type: "reasoning-delta", reasoningId: "r-1", delta: "第一步核对定时任务配置" };
        await nextGate();
        yield { type: "reasoning-end", reasoningId: "r-1" };
        yield {
          type: "tool-input-activity",
          calls: [{ toolCallId: "tc-1", name: "roll.bash" }],
        };
        await nextGate();
        yield {
          type: "tool-call",
          toolCallId: "tc-1",
          agentName: "roll",
          toolName: "bash",
          input: {
            command:
              "roll schedule list --json --very-long-flag-name-that-must-truncate-cleanly-with-ellipsis",
          },
        };
        await nextGate();
        yield {
          type: "tool-result",
          toolCallId: "tc-1",
          agentName: "roll",
          toolName: "bash",
          output: { ok: true },
          isError: false,
        };
        yield { type: "text-delta", delta: "全部任务均已核对完成。" };
        yield {
          type: "message-finish",
          text: "全部任务均已核对完成。",
          totalUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        };
      },
      approve: () => true,
      reject: () => true,
      cancel: () => false,
    } as unknown as AgentSession;

    const runner = new ChatSessionRunner(session, {
      model: "gpt-6.1-sol",
      contextWindow: 922_000,
      streamFlushMs: 0,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 72,
      rows: 24,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    app.type("查一下定时任务");
    app.press("enter");
    app.settle();

    // 1. Wait for reasoning-start (before any reasoning-delta text arrives)
    await waitFor(() => gates.length >= 1);
    app.frame.redraw();
    app.settle();
    const userPos = app.find("查一下定时任务");
    assert.ok(userPos, "submitted user prompt should be visible");
    assert.ok(
      userPos.y >= 10,
      `short transcript must align near the bottom above prompt, got row ${String(userPos.y)}`,
    );
    const duringSilentReasoning = app.screen().join("\n");
    assert.ok(
      duringSilentReasoning.includes("思考中…"),
      "TurnStatusLine must show active thinking",
    );
    assert.ok(
      duringSilentReasoning.includes("◇ 推理中…"),
      "live transcript must indicate reasoning even before reasoning-delta arrives",
    );

    // 2. Emit reasoning-delta and verify live preview block with left border
    gates.shift()?.();
    await waitFor(() => gates.length >= 1);
    app.frame.redraw();
    app.settle();
    const duringStreamingReasoning = app.screen().join("\n");
    assert.ok(duringStreamingReasoning.includes("◇ 推理过程"));
    assert.ok(duringStreamingReasoning.includes("│ 第一步核对定时任务配置"));

    // 3. Finish reasoning & enter tool-input-activity
    gates.shift()?.();
    await waitFor(() => gates.length >= 1);
    app.frame.redraw();
    app.settle();
    const duringToolInput = app.screen().join("\n");
    assert.ok(duringToolInput.includes("正在生成工具参数 roll.bash…"));
    assert.ok(duringToolInput.includes("◇ 推理过程 ·") && duringToolInput.includes("已折叠"));

    // 4. Enter active tool-call and verify single-line truncated args
    gates.shift()?.();
    await waitFor(() => gates.length >= 1);
    app.frame.redraw();
    app.settle();
    const duringToolExec = app.screen().join("\n");
    assert.ok(duringToolExec.includes("执行 roll.bash…"));
    assert.ok(duringToolExec.includes("· roll.bash"));
    assert.ok(duringToolExec.includes("…"), "overlong tool args must truncate with ellipsis");

    // 5. Complete turn and verify idle status bar returns above prompt
    gates.shift()?.();
    await waitFor(() => runner.getState().phase === CHAT_PHASES.idle && !runner.isBusy());
    app.frame.redraw();
    app.settle();
    const finished = app.screen().join("\n");
    assert.ok(finished.includes("✓ roll.bash"));
    assert.ok(finished.includes("全部任务均已核对完成。"));
    assert.ok(finished.includes("gpt-6.1-sol"));

    tuiApp.dispose();
    runner.dispose();
  });
});

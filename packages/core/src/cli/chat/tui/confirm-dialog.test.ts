import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { AgentSession, FileChangeDiff, SessionEvent } from "@roll-agent/runtime";
import { createTestApp } from "tui";
import { ChatSessionRunner } from "../session-runner.ts";
import type { HistoryItem } from "../state.ts";
import { deadlineStatusFixture } from "./fixtures/deadline-status.e2e-harness.ts";
import { createTuiChatApp } from "./tui-app.ts";

function mount(t: TestContext, session: AgentSession, initialHistory: HistoryItem[] = []) {
  const runner = new ChatSessionRunner(session, {
    model: "offline",
    contextWindow: undefined,
    initialHistory,
  });
  runner.start();
  const ui = createTuiChatApp({
    runner,
    onUserSubmit() {},
    onExit: () => assert.fail("a confirmation key closed the session"),
    onRedraw: () => app.frame.redraw(),
  });
  const app = createTestApp({ columns: 90, rows: 24, mouse: true, view: ui.view, keys: ui.keys });
  t.after(() => {
    ui.dispose();
    runner.dispose();
  });
  return { app, runner, screen: () => app.screen().join("\n") };
}

test("Enter alone rejects a real Runtime write request without touching the file", async (t) => {
  const runtime = deadlineStatusFixture(true, 5000);
  t.after(() => runtime.close());
  const { app, runner } = mount(t, runtime.session);
  runner.submit("write");
  await t.waitFor(() => assert.equal(runner.getState().phase, "confirm"), { timeout: 3000 });
  app.settle();
  app.press("enter");
  await t.waitFor(() =>
    assert.ok(runner.getState().history.some((item) => item.kind === "denied")),
  );
  assert.equal(runtime.executed(), false);
});

type ConfirmEvent = Extract<SessionEvent, { type: "confirmation-required" }>;
async function request(t: TestContext, ...events: Partial<ConfirmEvent>[]) {
  const decisions: string[] = [];
  const session = {
    id: "test",
    async *send(): AsyncIterable<SessionEvent> {
      for (const [index, event] of events.entries()) {
        yield {
          type: "confirmation-required",
          agentName: "roll",
          toolName: "bash",
          approvalId: String(index),
          input: {},
          ...event,
        };
      }
    },
    approve: (_id: string, scope?: string) => decisions.push(scope ?? "once"),
    reject: () => decisions.push("reject"),
  } as unknown as AgentSession;
  const mounted = mount(t, session);
  mounted.runner.submit("test");
  await tick();
  mounted.app.settle();
  assert.equal(mounted.runner.getState().phase, "confirm");
  return { ...mounted, decisions };
}

test("successive prompts reset the choice and retain explicit approval and cancellation keys", async (t) => {
  const steps = [
    ["enter", "once"],
    ["enter", "reject"],
    ["ctrl+c", "reject"],
    ["escape", "reject"],
    ["y", "once"],
    ["n", "reject"],
    ["shift+tab", "once"],
  ] as const;
  const { app, decisions, runner } = await request(t, ...steps.map(() => ({})), {});
  app.press("down");
  for (const [key, decision] of steps) {
    app.press(key);
    await tick();
    app.settle();
    assert.equal(decisions.shift(), decision);
  }
  assert.deepEqual(decisions, ["once"], "Shift+Tab must approve the next tool too");
  assert.equal(runner.getState().status.autoApprove, true);
});

test("typing a burst into an arriving prompt does not grant permission", async (t) => {
  const { app, decisions } = await request(t, { sessionGrantLabel: "本会话内允许写入" });
  app.input("any");
  await tick();
  assert.deepEqual(decisions, []);
  for (const key of ["right", "right", "enter"]) {
    app.press(key);
  }
  await tick();
  assert.deepEqual(decisions, ["session"]);
});

test("page keys and wheel reveal full redacted parameters without changing the decision", async (t) => {
  const { app, screen, decisions } = await request(t, {
    input: {
      command: "FIRST\n" + "检查项目\n".repeat(20) + "LAST",
      apiKey: "sensitive-secret-token",
    },
    sessionGrantLabel: "本会话内允许访问工作目录之外的任意路径",
  });
  app.resize(44, 12);
  app.settle();
  assert.match(screen(), /FIRST/);
  assert.match(screen(), /PgDn/);
  app.type("a");
  app.press("pagedown");
  assert.doesNotMatch(screen(), /FIRST/);
  app.press("pageup");
  assert.match(screen(), /FIRST/);
  app.wheel(20, 4, "down");
  app.settle();
  assert.doesNotMatch(screen(), /FIRST/);
  app.press("end");
  assert.match(screen(), /LAST/);
  assert.doesNotMatch(screen(), /sensitive-secret-token/);
  app.press("home");
  app.press("enter");
  await tick();
  assert.deepEqual(decisions, ["reject"]);
});

const diff: FileChangeDiff = {
  path: "settings.txt",
  change: "modify",
  added: 1,
  removed: 1,
  hunks: 1,
  truncated: false,
  unified:
    "--- a/settings.txt\n+++ b/settings.txt\n@@ -1,4 +1,4 @@\n a\n b\n c\n-option4 = true\n+option4 = false\n",
};

test("last-line replacement shows both sides, with a complete snapshot taking priority over clipped preview", async (t) => {
  const { app, screen } = await request(
    t,
    { toolName: "edit_file", diff },
    {
      toolName: "edit_file",
      diff: { ...diff, truncated: true, unified: "preview" },
      fullDiff: "start\n" + "context\n".repeat(30) + "REVIEW_END",
    },
  );
  assert.match(screen(), /-option4 = true/);
  assert.match(screen(), /\+option4 = false/);
  app.press("n");
  await tick();
  app.settle();
  assert.match(screen(), /start/);
  app.press("end");
  assert.match(screen(), /REVIEW_END/);
});

test("/diff on renders every available line past the collapse threshold", (t) => {
  const unified =
    "@@ -0,0 +1,60 @@\n" + Array.from({ length: 60 }, (_, i) => "+row-" + String(i + 1)).join("\n");
  const { app, screen } = mount(t, { id: "test" } as AgentSession, [
    {
      id: "edit",
      kind: "tool",
      name: "roll.edit_file",
      args: "",
      ok: true,
      diff: { ...diff, added: 60, removed: 0, unified },
    },
  ]);
  assert.doesNotMatch(screen(), /row-60/);
  app.type("/diff on");
  app.press("enter");
  app.settle();
  assert.match(screen(), /row-60/);
});

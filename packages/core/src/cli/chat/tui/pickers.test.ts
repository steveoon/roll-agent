import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { AgentSession } from "@roll-agent/runtime";
import { createTestApp } from "tui";
import { buildSessionPickerItems } from "../session-picker-format.ts";
import { ChatSessionRunner } from "../session-runner.ts";
import { createTuiChatApp, type TuiChatAppOptions } from "./tui-app.ts";

function openPicker(
  t: TestContext,
  options: Pick<TuiChatAppOptions, "modelSwitching" | "sessionSwitching">,
) {
  const session = {
    id: "current",
    getSkillSummaries: () => [],
    close: () => assert.fail("the current session must remain open"),
  } as unknown as AgentSession;
  const runner = new ChatSessionRunner(session, { model: "old", contextWindow: 128_000 });
  runner.start();
  const tui = createTuiChatApp({
    ...options,
    runner,
    onUserSubmit: () => assert.fail("picker input reached chat"),
    onExit: () => assert.fail("picker closed chat"),
    onRedraw: () => {
      app.frame.redraw();
      app.settle();
    },
  });
  const app = createTestApp({ columns: 96, rows: 25, mouse: true, view: tui.view, keys: tui.keys });
  t.after(() => {
    tui.dispose();
    runner.dispose();
  });
  app.type(options.modelSwitching ? "/model" : "/resume");
  app.press("enter");
  return { app, runner, session, screen: () => app.screen().join("\n") };
}

test("/model allows Esc during discovery but keeps a pending switch and save visible", async (t) => {
  const list = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  const save = Promise.withResolvers<string>();
  let switches = 0;
  const { app, screen, runner } = openPicker(t, {
    modelSwitching: {
      loadItems: async () => {
        await list.promise;
        return [{ id: "local/new", title: "local/new", meta: "" }];
      },
      switchTo: async (id) => {
        switches += 1;
        await commit.promise;
        return { id, model: "new", contextWindow: 32_000 };
      },
      setAsDefault: () => save.promise,
    },
  });
  assert.match(screen(), /正在加载可用模型/u);
  app.press("escape");
  list.resolve();
  await nextTurn();
  assert.doesNotMatch(screen(), /选择聊天模型/u);

  app.type("/model");
  app.press("enter");
  await nextTurn();
  const row = app.screen().findIndex((line) => line.includes("local/new"));
  assert.notEqual(row, -1);
  app.input(`\x1b[<0;12;${String(row + 1)}M\x1b[<0;12;${String(row + 1)}m`);
  assert.match(screen(), /正在切换模型/u);
  app.press("escape");
  app.press("enter");
  assert.match(screen(), /正在切换模型/u);
  commit.resolve();
  await nextTurn();
  assert.equal(switches, 1);
  assert.equal(runner.getState().status.model, "new");
  assert.equal(runner.getState().status.contextWindow, 32_000);
  assert.match(screen(), /是否设为默认/u);
  app.press("down");
  app.press("enter");
  app.press("escape");
  assert.match(screen(), /正在保存默认模型/u);
  save.resolve("保存完成");
  await nextTurn();
  assert.match(screen(), /保存完成/u);
});

test("/resume assigns the current legacy session in place and keeps the picker until commit", async (t) => {
  const pending = Promise.withResolvers<AgentSession>();
  const calls: Array<[string, boolean | undefined]> = [];
  const { app, screen, session, runner } = openPicker(t, {
    sessionSwitching: {
      loadItems: (currentSessionId) =>
        buildSessionPickerItems(
          [
            { id: "other", title: "项目会话", workspace: "/project", updatedAt: "" },
            { id: currentSessionId, title: "未归类对话", updatedAt: "" },
          ],
          { currentSessionId, workspace: "/project", countMessages: () => 1, now: new Date() },
        ),
      resume: (id, assign) => {
        calls.push([id, assign]);
        return pending.promise;
      },
      onRetired: () => assert.fail("assignment must not retire the active session"),
    },
  });
  assert.match(screen(), /❯ ● 未归类对话/u);
  app.press("enter");
  assert.match(screen(), /返回当前会话/u);
  app.press("enter");
  assert.deepEqual(calls, []);
  app.type("/resume");
  app.press("enter");
  app.press("enter");
  app.press("down");
  app.press("enter");
  app.press("escape");
  app.press("enter");
  assert.match(screen(), /正在归入当前项目/u);
  assert.deepEqual(calls, [["current", true]]);
  pending.resolve(session);
  await nextTurn();
  assert.equal(runner.getSession(), session);
  assert.doesNotMatch(screen(), /正在归入当前项目/u);
  assert.match(screen(), /已将当前会话归入本项目/u);
});

test("/resume keeps the current conversation on assignment failure and Esc returns to chat", async (t) => {
  const { app, runner, session, screen } = openPicker(t, {
    sessionSwitching: {
      loadItems: (id) => [
        { id, title: "原会话", meta: "", isCurrent: true, canAssignToProject: true },
      ],
      resume: async () => {
        throw new Error("归类失败");
      },
      onRetired: () => assert.fail("the active session should stay open"),
    },
  });
  app.press("enter");
  app.press("down");
  app.press("enter");
  await nextTurn();
  assert.match(screen(), /归类失败/u);
  app.press("escape");
  assert.match(screen(), /切换 \/ 恢复历史会话/u);
  assert.doesNotMatch(screen(), /归类失败/u);
  app.press("escape");
  assert.doesNotMatch(screen(), /切换 \/ 恢复历史会话/u);
  assert.equal(runner.getSession(), session);
});

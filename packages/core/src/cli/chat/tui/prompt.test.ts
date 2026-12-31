import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import type { AgentSession, SessionEvent } from "@roll-agent/runtime";
import { createTestApp } from "tui";
import { ChatGptConnection } from "../../../runtime-host/chatgpt-connection.ts";
import { createChatFastModeControl } from "../fast-mode.ts";
import { ChatSessionRunner, type ChatSessionRunnerOptions } from "../session-runner.ts";
import { createTuiChatApp, type TuiChatAppOptions } from "./tui-app.ts";

function prompt(
  t: TestContext,
  options: Partial<TuiChatAppOptions> = {},
  runnerOptions: Partial<ChatSessionRunnerOptions> = {},
) {
  const sent: unknown[] = [];
  const submitted: string[] = [];
  const done = Promise.withResolvers<void>();
  const session = {
    id: "prompt",
    getSkillSummaries: () => [],
    async *send(value: unknown): AsyncIterable<SessionEvent> {
      sent.push(value);
      await done.promise;
      yield { type: "message-finish", text: "ok" };
    },
    cancel: () => true,
  } as unknown as AgentSession;
  const runner = new ChatSessionRunner(session, {
    model: "offline",
    contextWindow: undefined,
    ...runnerOptions,
  });
  runner.start();
  const host: { app?: ReturnType<typeof createTestApp> } = {};
  const tui = createTuiChatApp({
    runner,
    onUserSubmit: (text) => submitted.push(text),
    onExit: () => assert.fail("unexpected exit"),
    onRedraw: () => host.app?.frame.redraw(),
    ...options,
  });
  const app = createTestApp({ columns: 95, rows: 24, mouse: true, view: tui.view, keys: tui.keys });
  host.app = app;
  t.after(() => {
    done.resolve();
    tui.dispose();
    runner.dispose();
  });
  const send = (text: string) => {
    app.type(text);
    app.press("enter");
  };
  return { app, runner, send, sent, submitted, done };
}

test("busy and cancelling turns keep the next draft and attachments until explicit resubmission", async (t) => {
  const { app, runner, send, sent, submitted, done } = prompt(t, {
    readClipboardImage: async () => ({ kind: "image", mediaType: "image/png", data: "AAAA" }),
  });
  send("first");
  send("/auto on");
  assert.equal(runner.getState().status.autoApprove, false);
  assert.equal(runner.getState().draft, "/auto on");
  app.press("ctrl+u");
  app.press("ctrl+v");
  await setImmediate();
  send("next");
  assert.equal(runner.getState().draft, "next");
  app.press("ctrl+c");
  assert.equal(runner.getState().phase, "cancelling");
  app.press("enter");
  done.resolve();
  await setImmediate();
  assert.equal(runner.getState().phase, "idle");
  assert.deepEqual(submitted, ["first"]);
  assert.deepEqual(sent, ["first"]);
  assert.equal(runner.getState().draft, "next");
  assert.ok(app.find("剪贴板图像1.png"));
  app.press("enter");
  assert.deepEqual(sent, [
    "first",
    { text: "next", attachments: [{ mediaType: "image/png", data: "AAAA" }] },
  ]);
});

for (const phase of ["idle", "busy", "cancelling"] as const) {
  test(`palette commands never submit the draft or consume its image while ${phase}`, async (t) => {
    let statusCalls = 0;
    const { app, runner, send, sent, submitted, done } = prompt(t, {
      getStatus: () => {
        statusCalls += 1;
        return "local status";
      },
      readClipboardImage: async () => ({ kind: "image", mediaType: "image/png", data: "AAAA" }),
    });
    if (phase !== "idle") send("first");
    if (phase === "cancelling") app.press("ctrl+c");
    app.press("ctrl+v");
    await setImmediate();
    app.type("draft");
    assert.equal(runner.getState().phase, phase);
    app.press("ctrl+k");
    app.settle();
    app.type("/status");
    app.settle();
    assert.ok(app.find("/status"));
    app.press("enter");
    app.settle();
    const previous = phase === "idle" ? [] : ["first"];
    assert.deepEqual(submitted, previous);
    assert.deepEqual(sent, previous);
    assert.equal(statusCalls, phase === "idle" ? 1 : 0);
    assert.equal(runner.getState().draft, "draft");
    done.resolve();
    await setImmediate();
    app.press("enter");
    assert.deepEqual(sent, [
      ...previous,
      { text: "draft", attachments: [{ mediaType: "image/png", data: "AAAA" }] },
    ]);
  });
}

test("slash completion with a pending image runs locally and preserves the image", async (t) => {
  const { app, send, sent, submitted } = prompt(t, {
    readClipboardImage: async () => ({ kind: "image", mediaType: "image/png", data: "AAAA" }),
    getStatus: () => "local status",
  });
  app.press("ctrl+v");
  await setImmediate();
  send("/stat");
  app.settle();
  assert.deepEqual(submitted, []);
  assert.ok(app.find("local status"));
  send("caption");
  assert.deepEqual(sent, [
    { text: "caption", attachments: [{ mediaType: "image/png", data: "AAAA" }] },
  ]);
});

test("cancelled preparation restores text and image only while the next draft is empty", async (t) => {
  let ready = false;
  const { app, runner, send, sent } = prompt(
    t,
    {
      readClipboardImage: async () => ({ kind: "image", mediaType: "image/png", data: "AAAA" }),
    },
    {
      beforeSend: async (signal) => {
        if (!ready) await delay(5000, undefined, { signal });
      },
    },
  );
  app.press("ctrl+v");
  await setImmediate();
  send("first");
  app.press("ctrl+c");
  await setImmediate();
  assert.equal(runner.getState().draft, "first");
  assert.ok(app.find("剪贴板图像1.png ("));

  app.press("enter");
  app.press("ctrl+v");
  await setImmediate();
  app.press("ctrl+c");
  await setImmediate();
  assert.equal(runner.getState().draft, "");
  assert.ok(app.find("剪贴板图像2.png ("));
  send("second");
  app.type("third");
  app.press("ctrl+c");
  await setImmediate();
  assert.equal(runner.getState().draft, "third");
  ready = true;
  app.press("enter");
  await setImmediate();
  assert.deepEqual(sent, ["third"]);
});

test("history starts on empty input, navigates both ways and stops on edit", (t) => {
  const { app, runner } = prompt(
    t,
    {},
    {
      initialHistory: ["one", "/help", "three"].map((text) => ({ kind: "user", text, id: text })),
    },
  );
  app.type("draft");
  app.press("up");
  assert.equal(runner.getState().draft, "draft");
  app.press("ctrl+u");
  for (const [key, expected] of [
    ["up", "three"],
    ["up", "/help"],
    ["down", "three"],
    ["down", ""],
  ] as const) {
    app.press(key);
    assert.equal(runner.getState().draft, expected);
  }
  app.press("up");
  app.type("!");
  app.press("down");
  assert.equal(runner.getState().draft, "three!");
});

test("terminal Tab, Shift+Tab and Ctrl+End reach chat before textarea editing", (t) => {
  const { app, runner } = prompt(
    t,
    {},
    {
      initialHistory: Array.from({ length: 40 }, (_, i) => ({
        kind: "assistant",
        text: `row-${i}`,
        id: String(i),
      })),
    },
  );
  app.type("/he");
  app.input("\t");
  assert.equal(runner.getState().draft, "/help");
  app.input("\x1b[Z");
  assert.equal(runner.getState().status.autoApprove, true);
  app.input("\x1b[9;2u");
  assert.equal(runner.getState().status.autoApprove, false);
  app.press("pageup");
  assert.equal(app.find("row-39"), null);
  app.input("\x1b[1;5F");
  assert.ok(app.find("row-39"));
  assert.equal(runner.getState().draft, "/help");
});

test("Alt shortcuts keep the draft and display only the actual thinking level", (t) => {
  const { app, runner } = prompt(
    t,
    {},
    {
      onThinkingChange(level) {
        if (level === "off") throw new Error("不能关闭推理");
      },
    },
  );
  app.type("未发送的内容");
  app.input("\x1b.");
  assert.equal(runner.getState().status.thinkingLevel, "high");
  app.input("\x1b,");
  assert.equal(runner.getState().status.thinkingLevel, "medium");
  app.input("\x1b,");
  app.input("\x1b,");
  assert.equal(runner.getState().draft, "未发送的内容");
  assert.equal(runner.getState().status.thinkingLevel, "low");
  assert.ok(app.find("不能关闭推理"));
  assert.equal(app.find("已设为 off"), null);
});

test("Ctrl+G respects Fast availability and preserves an unsent draft", async (t) => {
  let available = false;
  let enabled = false;
  const { app, runner } = prompt(t, {
    fastMode: createChatFastModeControl({
      isAvailable: () => available,
      getEnabled: () => enabled,
      prepareEnable: async () => {},
      apply: (next) => {
        enabled = next;
      },
    }),
  });
  app.type("draft");
  app.press("ctrl+g");
  await setImmediate();
  assert.equal(enabled, false);
  available = true;
  app.press("ctrl+g");
  await setImmediate();
  assert.equal(enabled, true);
  assert.equal(runner.getState().draft, "draft");
});

test("/think toggles, /think on keeps an active effort and /effort selects a level", (t) => {
  const { runner, send } = prompt(t);
  send("/think");
  assert.equal(runner.getState().status.thinkingLevel, "off");
  send("/think on");
  assert.equal(runner.getState().status.thinkingLevel, "medium");
  send("/effort high");
  send("/think on");
  assert.equal(runner.getState().status.thinkingLevel, "high");
});

test("/reconnect leaves the failed snapshot and a usable prompt on repeated failure", async (t) => {
  let attempts = 0;
  const connection = new ChatGptConnection(
    {
      status: async () => ({ accounts: [], usageUrl: "" }),
      getAccessToken: async () => "offline",
      models: async () => {
        attempts++;
        throw new Error("private failure");
      },
    },
    "offline",
    [],
  );
  t.after(() => connection.dispose());
  const { app, runner, send, sent } = prompt(t, { connection });
  await setImmediate();
  assert.equal(connection.getSnapshot().state, "failed");
  send("/reconnect");
  app.type("下一条");
  await setImmediate();
  assert.equal(attempts, 2);
  assert.equal(connection.getSnapshot().state, "failed");
  assert.ok(app.find("ChatGPT 请求失败"));
  assert.equal(app.find("private failure"), null);
  assert.equal(runner.getState().draft, "下一条");
  assert.deepEqual(sent, []);
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { ThreadStore, type AgentSession, type SessionEvent } from "@roll-agent/runtime";
import { createTestApp } from "tui";
import { ChatSessionRunner } from "../session-runner.ts";
import { createTranscriptHistorySource } from "../transcript-history.ts";
import { createTuiChatApp } from "./tui-app.ts";

test("streaming keeps a reader's position, including across SQLite prepends, and follows the tail again at the end", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "roll-chat-scroll-"));
  const store = new ThreadStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const id = store.createThread();
  store.appendMessages(
    id,
    Array.from({ length: 100 }, (_, i) => ({
      role: "user" as const,
      content: `history-${String(i).padStart(2, "0")}`,
    })),
  );

  const more = Promise.withResolvers<void>();
  const whilePaging = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const lines = Array.from({ length: 12 }, (_, i) => `- line ${String(i)}`).join("\n");
  const session = {
    id,
    async *send(): AsyncIterable<SessionEvent> {
      yield { type: "text-delta", delta: "- start\n" };
      await more.promise;
      yield { type: "text-delta", delta: lines };
      await whilePaging.promise;
      yield { type: "text-delta", delta: "\n- during page load" };
      await done.promise;
      yield { type: "text-delta", delta: "\n- finished" };
      yield { type: "message-finish", text: `- start\n${lines}\n- during page load\n- finished` };
    },
  } as unknown as AgentSession;
  const runner = new ChatSessionRunner(session, {
    model: "offline",
    contextWindow: undefined,
    streamFlushMs: 0,
  });
  runner.start();
  const tui = createTuiChatApp({
    runner,
    banner: { version: "test", model: "offline", agentCount: 0, skillCount: 0 },
    onUserSubmit() {},
    onExit() {},
    onRedraw: () => app.frame.redraw(),
    historySource: createTranscriptHistorySource(store),
  });
  const app = createTestApp({ columns: 80, rows: 22, mouse: true, view: tui.view, keys: tui.keys });
  t.after(() => {
    more.resolve();
    whilePaging.resolve();
    done.resolve();
    tui.dispose();
    runner.dispose();
  });

  app.type("stream");
  app.press("enter");
  await setImmediate();
  app.settle();
  assert.ok(app.find("start"));
  app.press("pageup");
  app.settle();
  const reading = app
    .screen()
    .join("\n")
    .match(/history-\d+/u)?.[0];
  assert.ok(reading);
  const position = app.find(reading);
  more.resolve();
  await setImmediate();
  app.settle();
  assert.ok(runner.getState().live.streamingText.endsWith("line 11"));
  assert.deepEqual(app.find(reading), position);

  for (let i = 0; i < 25; i += 1) app.press("pageup");
  app.settle();
  const first = app.find("history-50");
  assert.ok(first);
  whilePaging.resolve();
  await setImmediate();
  app.settle();
  assert.deepEqual(app.find("history-50"), first);
  app.wheel(10, 5, "up");
  app.settle();
  assert.ok(app.find("history-49"));

  for (let i = 0; i < 50; i += 1) app.press("pagedown");
  app.settle();
  assert.ok(app.find("during page load"));
  done.resolve();
  await setImmediate();
  app.settle();
  assert.ok(app.find("finished"));
});

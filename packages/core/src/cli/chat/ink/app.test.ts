import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createElement as h } from "react";
import { Box } from "ink";
import { cleanup, render } from "ink-testing-library";
import type { AgentSession, SessionEvent } from "@roll-agent/runtime";
import { ChatApp } from "./app.ts";
import { createTerminalAgentStatus } from "../terminal-agent-status.ts";
import { createChatFastModeControl } from "../fast-mode.ts";
import { HistoryItemView } from "./history-item.ts";
import { GLYPHS } from "../../utils/glyphs.ts";
import type { SessionPickerItem } from "../session-picker-format.ts";
import type { ThinkingLevel } from "../../../llm/thinking-levels.ts";
import type { TranscriptHistorySource } from "./transcript-history.ts";

// A failed assertion must not leave Ink mounts/timers alive and hang the test worker.
afterEach(() => cleanup());

type PendingUserInput = Extract<SessionEvent, { readonly type: "user-input-required" }>;
type UserInputResult = Parameters<AgentSession["resolveUserInput"]>[1];

function literalPattern(text: string): RegExp {
  return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
}

const AUTO_BADGE_PATTERN = literalPattern(`${GLYPHS.auto} auto`);

interface Sink {
  approved: string[];
  sentInputs?: unknown[];
  approvals?: Array<{ id: string; scope: "once" | "session" | undefined }>;
  rejected: string[];
  cancelled?: number;
  userInputAvailability?: boolean[];
  resolvedUserInputs?: Array<{
    requestId: PendingUserInput["requestId"];
    result: UserInputResult;
  }>;
  cancelledUserInputs?: Array<{
    requestId: PendingUserInput["requestId"];
    reason: string | undefined;
  }>;
}

interface MakeSessionOptions {
  readonly contextWindow?: number;
  readonly skills?: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly source: string;
  }>;
}

function makeSession(
  send: (input: string) => AsyncIterable<SessionEvent>,
  sink: Sink,
  onCancel?: () => void,
  options?: MakeSessionOptions,
): AgentSession {
  return {
    id: "s1",
    getContextWindow() {
      return options?.contextWindow;
    },
    getSkillSummaries() {
      return options?.skills ?? [];
    },
    send(input: string) {
      sink.sentInputs ??= [];
      sink.sentInputs.push(input);
      return send(input);
    },
    approve(id: string, scope?: "once" | "session") {
      sink.approved.push(id);
      sink.approvals ??= [];
      sink.approvals.push({ id, scope });
      return true;
    },
    reject(id: string) {
      sink.rejected.push(id);
      return true;
    },
    cancel() {
      sink.cancelled = (sink.cancelled ?? 0) + 1;
      onCancel?.();
      return true;
    },
    setUserInputAvailable(available: boolean) {
      sink.userInputAvailability ??= [];
      sink.userInputAvailability.push(available);
    },
    resolveUserInput(requestId: PendingUserInput["requestId"], result: UserInputResult) {
      sink.resolvedUserInputs ??= [];
      sink.resolvedUserInputs.push({ requestId, result });
      return true;
    },
    cancelUserInput(requestId: PendingUserInput["requestId"], reason?: string) {
      sink.cancelledUserInputs ??= [];
      sink.cancelledUserInputs.push({ requestId, reason });
      return true;
    },
    abort() {},
  } as unknown as AgentSession;
}

const ANSI_STYLE_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

const TYPE_SKILL = {
  name: "typescript-magician",
  description: "严格处理 TypeScript 类型",
  source: "user",
} as const;

function plain(frame: string): string {
  return frame.replace(ANSI_STYLE_PATTERN, "");
}

async function waitFor(assertion: () => void, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await delay(10);
    }
  }
  if (lastError instanceof Error) {
    throw lastError;
  }
  assert.fail("Timed out waiting for assertion");
}

async function submitDraft(
  view: Pick<ReturnType<typeof render>, "stdin" | "lastFrame">,
  sink: Sink,
  text: string,
): Promise<void> {
  await waitFor(() =>
    assert.equal(sink.userInputAvailability?.at(-1), true, "ChatApp not mounted"),
  );
  view.stdin.write(text);
  await waitFor(() =>
    assert.match(plain(view.lastFrame() ?? ""), literalPattern(text), "Draft not rendered"),
  );
  view.stdin.write("\r");
  await waitFor(() =>
    assert.equal(sink.sentInputs?.at(-1), text, "Enter did not reach session.send"),
  );
}

test("ChatApp streams an assistant reply into history and shows status", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-start", messageId: "m" };
    yield { type: "text-delta", delta: "你好" };
    yield {
      type: "message-finish",
      text: "你好",
      totalUsage: { inputTokens: 10, outputTokens: 4 },
      sessionUsage: { totalTokens: 14 },
      contextInputTokens: 10,
    };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink, undefined, { contextWindow: 200000 }),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("hi");
  await delay(10);
  stdin.write("\r");
  await delay(40);

  const frame = lastFrame() ?? "";
  assert.match(frame, /你好/);
  assert.match(frame, /qwen/);
  assert.match(frame, /left/);
  assert.match(plain(frame), /qwen[^\n]*\n╭/);
  unmount();
});

test("ChatApp previews Markdown before the assistant stream finishes", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  let releaseFinish: (() => void) | undefined;
  const finishGate = new Promise<void>((resolve) => {
    releaseFinish = resolve;
  });
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-start", messageId: "m" };
    yield { type: "text-delta", delta: "## 流式标题\n\n**正在加粗**\n\n- 第一项" };
    await finishGate;
    yield {
      type: "message-finish",
      text: "## 流式标题\n\n**正在加粗**\n\n- 第一项",
    };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  try {
    await delay(10);
    stdin.write("preview");
    await delay(10);
    stdin.write("\r");

    await waitFor(() => {
      const frame = plain(lastFrame() ?? "");
      assert.match(frame, /流式标题/);
      assert.match(frame, /正在加粗/);
      assert.match(frame, /• 第一项/);
      assert.doesNotMatch(frame, /## |\*\*/);
    });
  } finally {
    releaseFinish?.();
    await delay(40);
    unmount();
  }
});

test("ChatApp shows model-waiting status separately from the submitted user message", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-start", messageId: "m" };
    await delay(80);
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("刚才我不小心取消了，你重来一下");
  await delay(10);
  stdin.write("\r");
  await delay(20);

  assert.match(plain(lastFrame() ?? ""), /刚才我不小心取消了，你重来一下\n.*等待模型响应…/s);
  unmount();
});

test("ChatApp recalls recent submitted inputs with the up arrow", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const submitted: string[] = [];
  async function* send(): AsyncIterable<SessionEvent> {
    await delay(30);
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      initialHistory: [{ kind: "user", id: "history-first", text: "first" }],
      onUserSubmit: (text: string) => submitted.push(text),
      onExit: () => {},
    }),
  );
  await delay(10);

  stdin.write("second");
  await delay(10);
  stdin.write("\r");
  await waitFor(() => assert.deepEqual(submitted, ["second"]));
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /Esc 中断本轮/));
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /Enter 发送/));
  await delay(30);

  stdin.write("\x1b[A");
  await delay(10);
  stdin.write("\x1b[A");
  await delay(10);
  stdin.write("\r");
  await waitFor(() => assert.deepEqual(submitted, ["second", "first"]));
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /Esc 中断本轮/));
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /Enter 发送/));
  unmount();
});

for (const [label, escapeSequence] of [
  ["legacy VT", "\x1b"],
  ["kitty keyboard", "\x1b[27u"],
] as const) {
  test(`ChatApp ${label} Esc 中断执行中的工具`, async (t) => {
    const sink: Sink = { approved: [], rejected: [], cancelled: 0 };
    let releaseCancellation: (() => void) | undefined;
    const cancellation = new Promise<void>((resolve) => {
      releaseCancellation = resolve;
    });
    t.after(() => releaseCancellation?.());
    async function* send(): AsyncIterable<SessionEvent> {
      yield { type: "message-start", messageId: "m" };
      yield {
        type: "tool-call",
        toolCallId: "c1",
        agentName: "roll",
        toolName: "powershell",
        input: { command: "Start-Sleep -Seconds 30" },
      };
      await cancellation;
      yield {
        type: "turn-cancelled",
        reason: "user",
        message: "已停止本轮操作。正在进行的任务也已请求停止。",
      };
    }
    const { stdin, lastFrame, unmount } = render(
      h(ChatApp, {
        session: makeSession(send, sink, () => releaseCancellation?.()),
        model: "qwen",
        onUserSubmit: () => {},
        onExit: () => {},
      }),
    );
    await submitDraft({ stdin, lastFrame }, sink, "run");
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /Esc 中断本轮/));

    stdin.write(escapeSequence);
    await waitFor(() => assert.equal(sink.cancelled, 1));
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /roll\.powershell.*已中断/s));
    assert.match(plain(lastFrame() ?? ""), /已停止本轮操作/);
    unmount();
  });
}

test("ChatApp Esc 中断 token streaming", async (t) => {
  const sink: Sink = { approved: [], rejected: [], cancelled: 0 };
  let releaseCancellation: (() => void) | undefined;
  const cancellation = new Promise<void>((resolve) => {
    releaseCancellation = resolve;
  });
  let releaseFinish: (() => void) | undefined;
  const finish = new Promise<void>((resolve) => {
    releaseFinish = resolve;
  });
  t.after(() => {
    releaseCancellation?.();
    releaseFinish?.();
  });
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-start", messageId: "m" };
    yield { type: "text-delta", delta: "尚未完成的输出" };
    await cancellation;
    await finish;
    yield {
      type: "turn-cancelled",
      reason: "user",
      message: "已停止本轮回复。之前的对话会保留，你可以继续输入。",
    };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink, () => releaseCancellation?.()),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await submitDraft({ stdin, lastFrame }, sink, "stream");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /尚未完成的输出/));

  stdin.write("\x1b");
  await waitFor(() => assert.equal(sink.cancelled, 1));
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /正在中断…/));
  releaseFinish?.();
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /已停止本轮回复/));
  assert.doesNotMatch(plain(lastFrame() ?? ""), /尚未完成的输出/);
  unmount();
});

test("turn-cancelled 窄宽度换行保持前缀列与正文列对齐", () => {
  const message =
    "已停止本轮操作。正在进行的任务也已请求停止。之前的对话和已完成进度会保留；部分已经完成的操作不会自动撤销，请检查结果。";
  for (const [reason, prefix] of [
    ["user", "■"],
    ["timeout", "⚠"],
    ["runtime", "✗"],
  ] as const) {
    const { lastFrame, unmount } = render(
      h(
        Box,
        { width: 40 },
        h(HistoryItemView, {
          item: { kind: "turn-cancelled", id: reason, reason, text: message },
        }),
      ),
    );
    const lines = plain(lastFrame() ?? "").split("\n");

    assert.ok(lines.length > 1);
    assert.equal(lines[0]?.slice(0, 2), `${prefix} `);
    for (const line of lines.slice(1)) {
      assert.match(line, /^ {2}\S/u);
    }
    assert.equal(lines.map((line) => line.slice(2)).join(""), message);
    unmount();
  }
});

test("ChatApp confirm flow shows the cleaned AI explanation and tool args, then approves on y", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield {
      type: "confirmation-required",
      approvalId: "a1",
      agentName: "browser-use-agent",
      toolName: "click_ref",
      input: { ref: "node-42" },
      explanation: "  点击目标按钮，\n继续完成当前任务\u0000  ",
    };
    yield { type: "message-finish", text: "done" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("go");
  await delay(10);
  stdin.write("\r");
  await waitFor(() => assert.match(lastFrame() ?? "", /执行 browser-use-agent\.click_ref/));
  assert.match(lastFrame() ?? "", /AI 说明：点击目标按钮， 继续完成当前任务/u);
  assert.match(lastFrame() ?? "", /ref: node-42/);
  const confirmationLines = plain(lastFrame() ?? "").split("\n");
  const optionRow = confirmationLines.findIndex(
    (line) => line.includes("Yes") && line.includes("No"),
  );
  assert.notEqual(optionRow, -1);
  assert.match(confirmationLines[optionRow + 1] ?? "", /^╰/u);
  await delay(100);

  stdin.write("y");
  await waitFor(() => assert.deepEqual(sink.approved, ["a1"]));
  unmount();
});

test("ChatApp confirm flow remembers approval for the session on 'a'", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield {
      type: "confirmation-required",
      approvalId: "a1",
      agentName: "browser-use-agent",
      toolName: "click_ref",
      input: { ref: "node-42" },
      sessionGrantLabel: "本会话内不再询问：修改工作目录内的文件",
    };
    yield { type: "message-finish", text: "done" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("go");
  await delay(10);
  stdin.write("\r");
  await waitFor(() => assert.match(lastFrame() ?? "", /执行 browser-use-agent\.click_ref/));
  await delay(100);

  stdin.write("a");
  await waitFor(() => assert.deepEqual(sink.approved, ["a1"]));
  assert.deepEqual(sink.approvals, [{ id: "a1", scope: "session" }]);
  assert.deepEqual(sink.rejected, []);
  unmount();
});

test("ChatApp Esc cancels a user input form without cancelling the turn", async () => {
  const sink: Sink = {
    approved: [],
    rejected: [],
    cancelled: 0,
    userInputAvailability: [],
    resolvedUserInputs: [],
    cancelledUserInputs: [],
  };
  const requestId = "00000000-0000-4000-8000-000000000185" as PendingUserInput["requestId"];
  async function* send(): AsyncIterable<SessionEvent> {
    yield {
      type: "user-input-required",
      requestId,
      form: {
        title: "部署配置",
        controls: [
          {
            type: "text",
            id: "workspace",
            label: "目标 Workspace",
            required: true,
          },
        ],
      },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    yield { type: "message-finish", text: "已取消输入" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await waitFor(() => assert.deepEqual(sink.userInputAvailability, [true]));
  stdin.write("go");
  stdin.write("\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /目标 Workspace/));

  stdin.write("\x1b");
  await waitFor(() => assert.equal(sink.cancelledUserInputs?.length, 1));
  assert.deepEqual(sink.cancelledUserInputs, [{ requestId, reason: "用户取消" }]);
  assert.deepEqual(sink.resolvedUserInputs, []);
  assert.equal(sink.cancelled, 0);
  unmount();
  await delay(10);
  assert.deepEqual(sink.userInputAvailability, [true, false]);
});

test("ChatApp auto-approve never fills or submits user input", async () => {
  const sink: Sink = {
    approved: [],
    rejected: [],
    userInputAvailability: [],
    resolvedUserInputs: [],
    cancelledUserInputs: [],
  };
  const requestId = "00000000-0000-4000-8000-000000000186" as PendingUserInput["requestId"];
  async function* send(): AsyncIterable<SessionEvent> {
    yield {
      type: "user-input-required",
      requestId,
      form: {
        title: "部署配置",
        controls: [
          {
            type: "text",
            id: "workspace",
            label: "目标 Workspace",
            required: true,
          },
        ],
      },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    yield { type: "message-finish", text: "完成" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("\x1b[Z");
  await waitFor(() => assert.match(lastFrame() ?? "", AUTO_BADGE_PATTERN));
  stdin.write("go");
  stdin.write("\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /目标 Workspace/));

  stdin.write("\x1b[Z");
  await delay(30);
  assert.deepEqual(sink.resolvedUserInputs, []);
  assert.deepEqual(sink.cancelledUserInputs, []);

  stdin.write("team-green");
  stdin.write("\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /确认提交/));
  stdin.write("\x1b[Z");
  await delay(30);
  assert.deepEqual(sink.resolvedUserInputs, []);
  stdin.write("\r");
  await waitFor(() => assert.equal(sink.resolvedUserInputs?.length, 1));
  assert.deepEqual(sink.resolvedUserInputs, [
    {
      requestId,
      result: {
        status: "submitted",
        values: [{ id: "workspace", value: "team-green" }],
      },
    },
  ]);
  unmount();
});

test("ChatApp expires a pending user input once without waiting for another key", async () => {
  const sink: Sink = {
    approved: [],
    rejected: [],
    cancelled: 0,
    resolvedUserInputs: [],
    cancelledUserInputs: [],
  };
  const requestId = "00000000-0000-4000-8000-000000000187" as PendingUserInput["requestId"];
  async function* send(): AsyncIterable<SessionEvent> {
    yield {
      type: "user-input-required",
      requestId,
      form: {
        controls: [
          {
            type: "text",
            id: "workspace",
            label: "目标 Workspace",
            required: true,
          },
        ],
      },
      expiresAt: new Date(Date.now() + 80).toISOString(),
    };
    yield { type: "message-finish", text: "已超时" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("go");
  stdin.write("\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /目标 Workspace/));
  await waitFor(() => assert.equal(sink.cancelledUserInputs?.length, 1));

  assert.deepEqual(sink.cancelledUserInputs, [{ requestId, reason: "用户输入请求已超时" }]);
  assert.deepEqual(sink.resolvedUserInputs, []);
  assert.equal(sink.cancelled, 0);
  await delay(30);
  assert.equal(sink.cancelledUserInputs?.length, 1);
  unmount();
});

test("Shift+Tab enables auto mode and confirmations are approved silently", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield {
      type: "confirmation-required",
      approvalId: "a1",
      agentName: "browser-use-agent",
      toolName: "click_ref",
      input: {},
      explanation: "点击目标按钮并继续当前任务",
    };
    yield { type: "message-finish", text: "done" };
  }
  const { stdin, lastFrame, frames, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("\x1b[Z");
  await waitFor(() => assert.match(lastFrame() ?? "", AUTO_BADGE_PATTERN));
  await submitDraft({ stdin, lastFrame }, sink, "go");
  await waitFor(() => assert.deepEqual(sink.approved, ["a1"]));
  assert.ok(frames.every((frame) => !frame.includes("执行 browser-use-agent")));
  unmount();
});

test("Shift+Tab during a pending confirmation approves it immediately", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield {
      type: "confirmation-required",
      approvalId: "a1",
      agentName: "browser-use-agent",
      toolName: "click_ref",
      input: {},
      explanation: "点击目标按钮并继续当前任务",
    };
    yield { type: "message-finish", text: "done" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await submitDraft({ stdin, lastFrame }, sink, "go");
  await waitFor(() => assert.match(lastFrame() ?? "", /执行 browser-use-agent\.click_ref/));
  assert.match(lastFrame() ?? "", /AI 说明：点击目标按钮并继续当前任务/u);
  await delay(100);

  stdin.write("\x1b[Z");
  await waitFor(() => assert.deepEqual(sink.approved, ["a1"]));
  assert.match(lastFrame() ?? "", AUTO_BADGE_PATTERN);
  unmount();
});

test("Shift+Tab twice turns auto mode back off and manual confirm returns", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield {
      type: "confirmation-required",
      approvalId: "a1",
      agentName: "browser-use-agent",
      toolName: "click_ref",
      input: {},
    };
    yield { type: "message-finish", text: "done" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("\x1b[Z");
  await waitFor(() => assert.match(lastFrame() ?? "", AUTO_BADGE_PATTERN));
  stdin.write("\x1b[Z");
  await waitFor(() => assert.doesNotMatch(lastFrame() ?? "", AUTO_BADGE_PATTERN));
  await submitDraft({ stdin, lastFrame }, sink, "go");
  await waitFor(() => assert.match(lastFrame() ?? "", /执行 browser-use-agent\.click_ref/));
  await delay(100);

  stdin.write("y");
  await waitFor(() => assert.deepEqual(sink.approved, ["a1"]));
  unmount();
});

test("kitty-encoded Shift+Tab toggles auto mode", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("\x1b[9;2u");
  await waitFor(() => assert.match(lastFrame() ?? "", AUTO_BADGE_PATTERN));
  unmount();
});

test("Shift+Tab in the slash popup toggles auto without completing", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("/th");
  await delay(20);
  stdin.write("\x1b[Z");
  await delay(20);
  let frame = plain(lastFrame() ?? "");
  assert.match(frame, AUTO_BADGE_PATTERN);
  assert.doesNotMatch(frame, /› \/think/);
  stdin.write("\t");
  await delay(20);
  frame = plain(lastFrame() ?? "");
  assert.match(frame, /› \/think/);
  unmount();
});

test("/auto slash command toggles auto mode", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  for (const ch of "/auto") {
    stdin.write(ch);
  }
  await delay(20);
  stdin.write("\r");
  await waitFor(() => assert.match(lastFrame() ?? "", AUTO_BADGE_PATTERN));
  unmount();
});

test("ChatApp collapses committed inline thinking and never shows literal think tags", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "text-delta", delta: "<think>内部思考</think>最终答案" };
    yield { type: "message-finish", text: "<think>内部思考</think>最终答案" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("q");
  await delay(10);
  stdin.write("\r");
  await delay(50);
  const frame = lastFrame() ?? "";
  assert.match(frame, /最终答案/);
  assert.match(frame, /推理过程 · 4 字 · 已折叠/);
  assert.doesNotMatch(frame, /内部思考/);
  assert.doesNotMatch(frame, /<\/think>/);
  unmount();
});

test("ChatApp keeps inline thinking visible when thinking display is expanded", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "text-delta", delta: "<think>内部思考</think>最终答案" };
    yield { type: "message-finish", text: "<think>内部思考</think>最终答案" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      initialThinkingDisplay: "expanded",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("q");
  await delay(10);
  stdin.write("\r");
  await delay(50);
  const frame = lastFrame() ?? "";
  assert.match(frame, /最终答案/);
  assert.match(frame, /内部思考/);
  assert.doesNotMatch(frame, /已折叠/);
  assert.doesNotMatch(frame, /<\/think>/);
  unmount();
});

test("ChatApp streams provider reasoning separately from tool activity", async (t) => {
  const sink: Sink = { approved: [], rejected: [] };
  let releaseReasoning: (() => void) | undefined;
  let releaseTool: (() => void) | undefined;
  const reasoningDone = new Promise<void>((resolve) => {
    releaseReasoning = resolve;
  });
  const toolDone = new Promise<void>((resolve) => {
    releaseTool = resolve;
  });
  t.after(() => {
    releaseReasoning?.();
    releaseTool?.();
  });
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-start", messageId: "m" };
    yield { type: "reasoning-start", reasoningId: "r1" };
    yield {
      type: "reasoning-delta",
      reasoningId: "r1",
      delta: "先检查输入状态，再定位工具调用边界。",
    };
    await reasoningDone;
    yield { type: "reasoning-end", reasoningId: "r1" };
    yield {
      type: "tool-call",
      toolCallId: "c1",
      agentName: "roll",
      toolName: "search",
      input: { query: "input state" },
    };
    await toolDone;
    yield {
      type: "tool-result",
      toolCallId: "c1",
      agentName: "roll",
      toolName: "search",
      output: "found",
      isError: false,
    };
    yield { type: "text-delta", delta: "已经定位并修复。" };
    yield { type: "message-finish", text: "已经定位并修复。" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await submitDraft({ stdin, lastFrame }, sink, "debug");

  await waitFor(() => {
    const frame = plain(lastFrame() ?? "");
    assert.match(frame, /思考中…/);
    assert.match(frame, /先检查输入状态，再定位工具调用边界/);
    assert.match(frame, /推理过程\n\s*│ 先检查输入状态，再定位工具调用边界。\n\n.*思考中…/s);
    assert.match(frame, /思考中…[^\n]*\n╭/);
    assert.doesNotMatch(frame, /roll\.search/);
  });

  releaseReasoning?.();
  await waitFor(() => {
    const frame = plain(lastFrame() ?? "");
    assert.match(frame, /执行 roll\.search/);
    assert.match(frame, /推理过程/);
    assert.match(frame, /已折叠/);
    assert.doesNotMatch(frame, /先检查输入状态/);
    assert.match(frame, /已折叠\n\n\s+· roll\.search/);
    assert.doesNotMatch(frame, /已折叠\n\n\n/);
    assert.ok(frame.indexOf("已折叠") < frame.indexOf("roll.search"));
  });

  releaseTool?.();
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /已经定位并修复/));
  unmount();
});

test("ChatApp keeps committed reasoning fully visible when thinking display is expanded", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "reasoning-start", reasoningId: "r1" };
    yield {
      type: "reasoning-delta",
      reasoningId: "r1",
      delta: "先检查输入状态，再定位工具调用边界。",
    };
    yield { type: "reasoning-end", reasoningId: "r1" };
    yield { type: "text-delta", delta: "已经定位并修复。" };
    yield { type: "message-finish", text: "已经定位并修复。" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      initialThinkingDisplay: "expanded",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("debug");
  await delay(10);
  stdin.write("\r");
  await waitFor(() => {
    const frame = plain(lastFrame() ?? "");
    assert.match(frame, /已经定位并修复/);
    assert.match(frame, /先检查输入状态，再定位工具调用边界/);
    assert.doesNotMatch(frame, /已折叠/);
  });
  unmount();
});

test("local effort is server-managed even for a cloud-looking model name", async () => {
  const changes: ThinkingLevel[] = [];
  const { stdin, lastFrame } = render(
    h(ChatApp, {
      session: makeSession(async function* () {}, { approved: [], rejected: [] }),
      model: "gpt-5.5",
      getProvider: () => "lmstudio",
      initialThinkingLevel: "high",
      onThinkingChange: (level) => changes.push(level),
      onUserSubmit() {},
      onExit() {},
    }),
  );
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /跟随 LM Studio/));
  for (const command of ["/effort high", "/think off"]) {
    for (const ch of command) stdin.write(ch);
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), literalPattern(command)));
    stdin.write("\r");
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /Reasoning Budget/));
  }
  assert.deepEqual(changes, []);
});

test("/show-think toggles committed reasoning between collapsed and expanded", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "reasoning-start", reasoningId: "r1" };
    yield { type: "reasoning-delta", reasoningId: "r1", delta: "内部推演过程" };
    yield { type: "reasoning-end", reasoningId: "r1" };
    yield { type: "text-delta", delta: "答案" };
    yield { type: "message-finish", text: "答案" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("q");
  await delay(10);
  stdin.write("\r");
  await waitFor(() => {
    const frame = plain(lastFrame() ?? "");
    assert.match(frame, /已折叠/);
    assert.doesNotMatch(frame, /内部推演过程/);
  });
  // 等待 turn-end 落回 idle，否则 busy 阶段的输入会被禁用的输入框丢弃
  await delay(50);

  for (const ch of "/show-think on") {
    stdin.write(ch);
  }
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), literalPattern("/show-think on")));
  stdin.write("\r");
  await waitFor(() => {
    const frame = plain(lastFrame() ?? "");
    assert.match(frame, /已完成的思考将完整显示/);
    assert.match(frame, /内部推演过程/);
    assert.doesNotMatch(frame, /已折叠/);
  });

  for (const ch of "/show-think off") {
    stdin.write(ch);
  }
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), literalPattern("/show-think off")));
  stdin.write("\r");
  await waitFor(() => {
    const frame = plain(lastFrame() ?? "");
    assert.match(frame, /已折叠/);
    assert.doesNotMatch(frame, /内部推演过程/);
  });
  unmount();
});

test("/diff 切换 diff 折叠模式并给出提示", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "text-delta", delta: "好的" };
    yield { type: "message-finish", text: "好的" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);

  for (const ch of "/diff") {
    stdin.write(ch);
  }
  await delay(20);
  stdin.write("\r");
  await waitFor(() => {
    const frame = plain(lastFrame() ?? "");
    assert.match(frame, /完整显示/);
  });

  for (const ch of "/diff off") {
    stdin.write(ch);
  }
  await delay(20);
  stdin.write("\r");
  await waitFor(() => {
    const frame = plain(lastFrame() ?? "");
    assert.match(frame, /折叠为一行摘要/);
  });
  unmount();
});

test("ChatApp renders many tool rows in history", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    for (let i = 0; i < 5; i += 1) {
      yield {
        type: "tool-call",
        toolCallId: `c${String(i)}`,
        agentName: "browser-use-agent",
        toolName: `act-${String(i)}`,
        input: {},
      };
      yield {
        type: "tool-result",
        toolCallId: `c${String(i)}`,
        agentName: "browser-use-agent",
        toolName: `act-${String(i)}`,
        output: { ok: true },
        isError: false,
      };
    }
    yield { type: "text-delta", delta: "全部完成" };
    yield { type: "message-finish", text: "全部完成" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("run");
  await delay(10);
  stdin.write("\r");
  await delay(60);

  const frame = lastFrame() ?? "";
  assert.match(frame, /act-0/);
  assert.match(frame, /act-4/);
  assert.match(frame, /全部完成/);
  unmount();
});

test("ChatApp shows a slash popup that filters as you type", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("/");
  await delay(20);
  let frame = lastFrame() ?? "";
  assert.match(frame, /\/compact/);
  assert.match(frame, /\/think/);
  stdin.write("th");
  await delay(20);
  frame = lastFrame() ?? "";
  assert.match(frame, /\/think/);
  assert.doesNotMatch(frame, /\/compact/);
  unmount();
});

test("ChatApp /skills lists loadable skills", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink, undefined, { skills: [TYPE_SKILL] }),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("/skills");
  await delay(20);
  stdin.write("\r");
  await delay(20);

  const frame = plain(lastFrame() ?? "");
  assert.match(frame, /可加载 SKILL/);
  assert.match(frame, /\/typescript-magician/);
  assert.match(frame, /严格处理 TypeScript 类型/);
  unmount();
});

test("ChatApp completes skill names from the slash popup", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink, undefined, { skills: [TYPE_SKILL] }),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("/typ");
  await delay(20);
  stdin.write("\t");
  await delay(20);

  assert.match(plain(lastFrame() ?? ""), /› \/typescript-magician/);
  unmount();
});

test("ChatApp 把显式 skill 原始输入交给 AgentSession，由 Harness 预加载", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const sent: string[] = [];
  const submitted: string[] = [];
  async function* send(input: string): AsyncIterable<SessionEvent> {
    sent.push(input);
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink, undefined, { skills: [TYPE_SKILL] }),
      model: "qwen",
      onUserSubmit: (text: string) => submitted.push(text),
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("/typescript-magician 修一下类型");
  await delay(20);
  stdin.write("\r");
  await waitFor(() => assert.equal(sent.length, 1));

  assert.deepEqual(submitted, ["/typescript-magician 修一下类型"]);
  assert.equal(sent[0], "/typescript-magician 修一下类型");
  assert.match(plain(lastFrame() ?? ""), /\/typescript-magician 修一下类型/);
  unmount();
});

test("Ctrl+J inserts a newline instead of submitting", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  let sendCount = 0;
  async function* send(): AsyncIterable<SessionEvent> {
    sendCount += 1;
    yield { type: "message-finish", text: "" };
  }
  const { stdin, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("ab");
  await delay(10);
  stdin.write("\n");
  await delay(20);
  assert.equal(sendCount, 0);
  unmount();
});

test("ChatApp ignores leaked keyboard protocol response text", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const submitted: string[] = [];
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: (text: string) => submitted.push(text),
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("[?0u");
  await delay(20);
  assert.doesNotMatch(lastFrame() ?? "", /\[\?0u/);

  stdin.write("hi");
  await delay(10);
  stdin.write("\r");
  await delay(20);
  assert.deepEqual(submitted, ["hi"]);
  unmount();
});

test("Alt+. raises the thinking level in the status line", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  assert.match(lastFrame() ?? "", literalPattern(`${GLYPHS.think} medium`));
  stdin.write("\x1b[46;3u");
  await delay(20);
  assert.match(lastFrame() ?? "", literalPattern(`${GLYPHS.think} high`));
  unmount();
});

test("ChatApp seeds resumed conversation history", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      initialHistory: [
        { kind: "user", id: "h-0", text: "之前的问题" },
        { kind: "assistant", id: "h-1", text: "之前的回答" },
      ],
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(20);
  const frame = lastFrame() ?? "";
  assert.match(frame, /之前的问题/);
  assert.match(frame, /之前的回答/);
  unmount();
});

test("rapid char-by-char typing accumulates without dropping chars", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const submitted: string[] = [];
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: (text: string) => submitted.push(text),
      onExit: () => {},
    }),
  );
  await delay(10);
  for (const ch of "你abc好") {
    stdin.write(ch);
  }
  await delay(20);
  stdin.write("\r");
  await delay(20);
  assert.deepEqual(submitted, ["你abc好"]);
  unmount();
});

test("plain 'exit' is sent as a message; only /exit quits", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const submitted: string[] = [];
  let exited = false;
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: (text: string) => submitted.push(text),
      onExit: () => {
        exited = true;
      },
    }),
  );
  await delay(10);
  stdin.write("exit");
  await delay(10);
  stdin.write("\r");
  await waitFor(() => {
    assert.equal(exited, false);
    assert.deepEqual(submitted, ["exit"]);
  });
  unmount();

  const second = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: (text: string) => submitted.push(text),
      onExit: () => {
        exited = true;
      },
    }),
  );
  await delay(10);
  // A real PTY may deliver the whole command and Enter in one input chunk, before React has
  // rendered a slash-active frame. The submitted value must still route through runSlash().
  second.stdin.write("/exit\r");
  await waitFor(() => assert.equal(exited, true));
  second.unmount();
});

test("ChatApp submits text corrected with arrow-key cursor editing", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const submitted: string[] = [];
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: (text: string) => submitted.push(text),
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("helo");
  await delay(10);
  stdin.write("\x1b[D");
  await delay(10);
  stdin.write("l");
  await delay(10);
  stdin.write("\r");
  await waitFor(() => assert.deepEqual(submitted, ["hello"]));
  unmount();
});

test("ChatApp slash popup arrows keep selecting candidates instead of moving the cursor", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("/");
  await delay(20);
  const before = plain(lastFrame() ?? "").match(/❯ (\/\S+)/)?.[1];
  stdin.write("\x1b[B");
  await delay(20);
  const frame = plain(lastFrame() ?? "");
  const after = frame.match(/❯ (\/\S+)/)?.[1];
  assert.ok(before !== undefined && after !== undefined);
  assert.notEqual(after, before);
  assert.match(frame, /› \//);
  unmount();
});

test("ChatApp enter submits the whole multiline draft with cursor on an upper line", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const submitted: string[] = [];
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: (text: string) => submitted.push(text),
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("ab");
  await delay(10);
  stdin.write("\n");
  await delay(10);
  stdin.write("cd");
  await delay(10);
  stdin.write("\x1b[A");
  await delay(10);
  stdin.write("\r");
  await waitFor(() => assert.deepEqual(submitted, ["ab\ncd"]));
  unmount();
});

function switchableFakeSession(
  id: string,
  messages: readonly { role: string; content: string }[] = [],
): {
  readonly session: AgentSession;
  readonly sent: () => readonly string[];
  readonly isClosed: () => boolean;
} {
  let closed = false;
  const sent: string[] = [];
  const session = {
    id,
    send: (text: string) => {
      sent.push(text);
      return (async function* (): AsyncGenerator<never> {})();
    },
    compact: () => (async function* (): AsyncGenerator<never> {})(),
    cancel: () => false,
    approve: () => {},
    reject: () => {},
    close: async () => {
      closed = true;
    },
    getMessages: () => messages,
    getContextWindow: () => undefined,
    getSkillSummaries: () => [],
    setUserInputAvailable: () => {},
    resolveUserInput: () => {},
    cancelUserInput: () => {},
  } as unknown as AgentSession;
  return { session, sent: () => sent, isClosed: () => closed };
}

test("ChatApp switches sessions via /resume picker", async () => {
  const statuses: string[] = [];
  const terminalAgentStatus = createTerminalAgentStatus({
    enabled: true,
    write: (s) => {
      statuses.push(s);
    },
  });
  terminalAgentStatus.beginTurn().finish("failed");
  const first = switchableFakeSession("s1");
  const second = switchableFakeSession("s2", [
    { role: "user", content: "旧消息" },
    { role: "assistant", content: "旧回复" },
  ]);
  const retired: string[] = [];
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      terminalAgentStatus,
      session: first.session,
      model: "test-model",
      onUserSubmit: () => {},
      onExit: () => {},
      sessionSwitching: {
        loadItems: () => [{ id: "t2", title: "发布计划", meta: "2 小时前 · 2 条消息" }],
        resume: async () => second.session,
        onRetired: (threadId: string) => retired.push(threadId),
      },
    }),
  );
  await delay(20);
  stdin.write("/resume");
  await delay(20);
  stdin.write("\r");
  await delay(20);
  assert.match(lastFrame() ?? "", /对话历史/);
  assert.match(lastFrame() ?? "", /发布计划/);
  stdin.write("\r");
  await delay(50);
  await waitFor(() => {
    assert.match(lastFrame() ?? "", /旧消息/);
    assert.equal(first.isClosed(), true);
    assert.deepEqual(retired, ["s1"]);
    assert.equal(statuses.at(-1), "\u001B]7501;state=idle:app=roll\u001B\\");
  });
  stdin.write("hello");
  await delay(20);
  stdin.write("\r");
  await delay(30);
  assert.deepEqual(second.sent(), ["hello"]);
  assert.deepEqual(first.sent(), []);
  assert.equal(statuses.at(-1), "\u001B]7501;state=done:app=roll\u001B\\");
  unmount();
  assert.ok(!statuses.some((s) => s.includes("state=clear")));
});

test("ChatApp keeps the switched model in its status after /resume", async () => {
  const first = switchableFakeSession("s1");
  const second = switchableFakeSession("s2", [{ role: "user", content: "旧消息" }]);
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: first.session,
      model: "old-model",
      onUserSubmit: () => {},
      onExit: () => {},
      sessionSwitching: {
        loadItems: () => [{ id: "s2", title: "历史会话", meta: "刚刚 · 1 条消息" }],
        resume: async () => second.session,
        onRetired: () => {},
      },
      modelSwitching: {
        loadItems: () => [{ id: "google/new-model", title: "google/new-model", meta: "已配置" }],
        switchTo: async () => ({
          id: "google/new-model",
          model: "new-model",
          contextWindow: undefined,
        }),
        setAsDefault: async () => "",
      },
    }),
  );
  await delay(20);
  stdin.write("/model");
  await delay(20);
  stdin.write("\r");
  await delay(20);
  stdin.write("\r");
  await waitFor(() => assert.match(lastFrame() ?? "", /仅本次 roll chat 生效/));
  stdin.write("\r");
  await delay(20);
  stdin.write("/resume");
  await delay(20);
  stdin.write("\r");
  await delay(20);
  stdin.write("\r");
  await waitFor(() => assert.match(lastFrame() ?? "", /旧消息/));
  assert.match(lastFrame() ?? "", /new-model/);
  assert.doesNotMatch(lastFrame() ?? "", /old-model/);
  unmount();
});

test("ChatApp preserves model-selected and manually changed efforts across resume", async () => {
  const first = switchableFakeSession("effort-first");
  const second = switchableFakeSession("effort-second", [
    { role: "user", content: "恢复第二会话" },
  ]);
  const third = switchableFakeSession("effort-third", [{ role: "user", content: "恢复第三会话" }]);
  let requestEffort: ThinkingLevel = "max";
  let levels: readonly ThinkingLevel[] = ["low", "medium", "high", "xhigh", "max"];
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: first.session,
      model: "subscription",
      initialThinkingLevel: "max",
      onUserSubmit: () => {},
      onExit: () => {},
      getThinkingLevels: () => levels,
      onThinkingChange: (effort) => {
        if (!levels.includes(effort)) throw new Error("unsupported");
        requestEffort = effort;
      },
      sessionSwitching: {
        loadItems: (id) => [
          {
            id: id === "effort-first" ? "effort-second" : "effort-third",
            title: "下一会话",
            meta: "历史",
          },
        ],
        resume: async (id) => (id === "effort-second" ? second.session : third.session),
        onRetired: () => {},
      },
      modelSwitching: {
        loadItems: () => [],
        getThinkingLevels: async () => ["low", "medium", "high"] as const,
        switchTo: async (input, effort) => {
          requestEffort = effort ?? requestEffort;
          levels = ["low", "medium", "high"];
          return {
            id: input,
            model: "api-target",
            contextWindow: undefined,
            thinkingLevel: requestEffort,
          };
        },
        setAsDefault: async () => "saved",
      },
    }),
  );
  try {
    await delay(20);
    stdin.write("/model openai/target\r");
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /请选择推理档位/));
    stdin.write("\r");
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /是否设为默认/));
    assert.equal(requestEffort, "low");
    stdin.write("\u001b");
    await delay(20);
    stdin.write("/resume\r");
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /对话历史/));
    stdin.write("\r");
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /恢复第二会话/));
    assert.match(plain(lastFrame() ?? ""), literalPattern(`${GLYPHS.think} low`));
    await delay(20);
    stdin.write("/effort\r");
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /当前推理强度：low/));
    assert.equal(requestEffort, "low");
    stdin.write("\x1b[46;3u");
    await waitFor(() => assert.equal(requestEffort, "medium"));
    stdin.write("/resume\r");
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /对话历史/));
    stdin.write("\r");
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /恢复第三会话/));
    assert.match(plain(lastFrame() ?? ""), literalPattern(`${GLYPHS.think} medium`));
    await delay(20);
    stdin.write("/effort\r");
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /当前推理强度：medium/));
    assert.match(plain(lastFrame() ?? ""), /api-target/);
    stdin.write("/model openai/target\r");
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /是否设为默认/));
    assert.doesNotMatch(plain(lastFrame() ?? ""), /请选择推理档位/);
  } finally {
    unmount();
  }
});

test("ChatApp keeps current session when resume fails", async () => {
  const first = switchableFakeSession("s1");
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: first.session,
      model: "test-model",
      onUserSubmit: () => {},
      onExit: () => {},
      sessionSwitching: {
        loadItems: () => [{ id: "t2", title: "发布计划", meta: "2 小时前 · 2 条消息" }],
        resume: async () => {
          throw new Error("线程不存在");
        },
        onRetired: () => {},
      },
    }),
  );
  await delay(20);
  stdin.write("/resume");
  await delay(20);
  stdin.write("\r");
  await delay(20);
  stdin.write("\r");
  await waitFor(() => {
    assert.match(lastFrame() ?? "", /切换失败：线程不存在/);
  });
  assert.equal(first.isClosed(), false);
  stdin.write("\x1b");
  await delay(30);
  stdin.write("hi");
  await delay(20);
  stdin.write("\r");
  await delay(30);
  assert.deepEqual(first.sent(), ["hi"]);
  unmount();
});

test("ChatApp reports notice when session switching is unavailable", async () => {
  const first = switchableFakeSession("s1");
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: first.session,
      model: "test-model",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(20);
  stdin.write("/resume");
  await delay(20);
  stdin.write("\r");
  await delay(30);
  assert.match(lastFrame() ?? "", /当前界面不支持会话切换/);
  unmount();
});

test("ChatApp 以绝对路径开头的输入按普通消息提交", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const submitted: string[] = [];
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: (text: string) => submitted.push(text),
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("/Users/gt/yc/supplier2.0/AGENTS.md 依据规则审核仓库代码质量");
  await delay(20);
  assert.doesNotMatch(plain(lastFrame() ?? ""), /无匹配命令/);
  stdin.write("\r");
  await waitFor(() =>
    assert.deepEqual(submitted, ["/Users/gt/yc/supplier2.0/AGENTS.md 依据规则审核仓库代码质量"]),
  );
  assert.doesNotMatch(plain(lastFrame() ?? ""), /未知命令/);
  unmount();
});

test("ChatApp PTY 整串投递的路径输入也按普通消息提交", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const submitted: string[] = [];
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: (text: string) => submitted.push(text),
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("/Users/gt/yc/AGENTS.md 审核\r");
  await waitFor(() => assert.deepEqual(submitted, ["/Users/gt/yc/AGENTS.md 审核"]));
  unmount();
});

test("ChatApp 未知命令提示后保留草稿", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const submitted: string[] = [];
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: (text: string) => submitted.push(text),
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("/thnik on");
  await delay(20);
  stdin.write("\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /未知命令 \/thnik/));
  assert.match(plain(lastFrame() ?? ""), /\/thnik on/);
  assert.deepEqual(submitted, []);
  unmount();
});

for (const [name, first, last] of [
  ["explicit commands", "/fast on\r", "/fast off\r"],
  ["bare commands", "/fast\r", "/fast\r"],
  ["keyboard", "\x07", "\x07"],
  ["mixed keyboard and command", "\x07", "/fast\r"],
] as const) {
  test(`ChatApp preserves the latest Fast choice while connecting via ${name}`, async () => {
    const sink: Sink = { approved: [], rejected: [] };
    let finish: (() => void) | undefined;
    const connected = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let enabled = false;
    let preparing = false;
    const applied: boolean[] = [];
    const fastMode = createChatFastModeControl({
      getEnabled: () => enabled,
      prepareEnable: async () => {
        preparing = true;
        await connected;
      },
      apply: (next) => {
        enabled = next;
        applied.push(next);
      },
    });
    async function* send(): AsyncIterable<SessionEvent> {
      yield { type: "message-finish", text: "" };
    }
    const { stdin, lastFrame, unmount } = render(
      h(ChatApp, {
        session: makeSession(send, sink),
        model: "subscription-model",
        fastMode,
        onUserSubmit: () => {},
        onExit: () => {},
      }),
    );
    await waitFor(() => assert.equal(sink.userInputAvailability?.at(-1), true));
    stdin.write(first);
    await waitFor(() => assert.equal(preparing, true));
    stdin.write(last);
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /Fast 已关闭/));
    assert.ok(finish);
    finish();
    await connected;
    await delay(20);
    assert.equal(fastMode.getEnabled(), false);
    assert.deepEqual(applied, [false]);
    assert.doesNotMatch(plain(lastFrame() ?? ""), /Fast 已开启/);
    assert.ok(!plain(lastFrame() ?? "").includes(GLYPHS.fast));
    assert.deepEqual(sink.sentInputs ?? [], []);
    unmount();
  });
}

for (const [protocol, shortcut] of [
  ["legacy", "\x07"],
  ["Kitty", "\x1b[103;5u"],
  ["Kitty control codepoint", "\x1b[7;5u"],
] as const) {
  test(`Ctrl+G toggles Fast without changing the draft via ${protocol}`, async () => {
    const sink: Sink = { approved: [], rejected: [] };
    const submitted: string[] = [];
    const initialDraft = "检查中文🙂代码";
    const draft = `${initialDraft}，还有这一处`;
    let enabled = false;
    let supported = true;
    let finishFirst: (() => void) | undefined;
    const firstPreparation = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    let prepares = 0;
    const fastMode = createChatFastModeControl({
      getEnabled: () => enabled,
      prepareEnable: async () => {
        if (++prepares === 1) await firstPreparation;
      },
      apply: (next) => {
        if (next && !supported) throw new Error("当前模型不支持 Fast");
        enabled = next;
      },
    });
    async function* send(): AsyncIterable<SessionEvent> {
      yield { type: "message-finish", text: "" };
    }
    const { stdin, lastFrame, unmount } = render(
      h(ChatApp, {
        session: makeSession(send, sink),
        model: "subscription-model",
        fastMode,
        onUserSubmit: (text: string) => submitted.push(text),
        onExit: () => {},
      }),
    );
    await waitFor(() => assert.equal(sink.userInputAvailability?.at(-1), true));
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /Ctrl\+G 加速/));
    stdin.write(initialDraft);
    await waitFor(() => assert.ok(plain(lastFrame() ?? "").includes(initialDraft)));
    stdin.write(shortcut);
    await waitFor(() => assert.equal(prepares, 1));
    stdin.write("，还有这一处");
    await waitFor(() => assert.ok(plain(lastFrame() ?? "").includes(draft)));
    assert.ok(finishFirst);
    finishFirst();
    await waitFor(() => assert.ok(plain(lastFrame() ?? "").includes(`${GLYPHS.fast} ${draft}`)));
    assert.equal(enabled, true);
    assert.deepEqual(submitted, []);
    stdin.write("\x1b[103;5:2u"); // Held-key repeat must not toggle a mode.
    stdin.write("\x1b[103;5:3u"); // Key release must not undo the key press.
    await delay(20);
    assert.equal(enabled, true);
    stdin.write(shortcut);
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /Fast 已关闭/));
    assert.equal(enabled, false);
    supported = false;
    stdin.write(shortcut);
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /当前模型不支持 Fast/));
    assert.equal(enabled, false);
    assert.ok(plain(lastFrame() ?? "").includes(draft));
    stdin.write("\r");
    await waitFor(() => assert.deepEqual(submitted, [draft]));
    unmount();
  });
}

for (const withControl of [false, true]) {
  test(`unavailable Fast hides Ctrl+G in hints/help and ignores the key (control=${withControl})`, async () => {
    const sink: Sink = { approved: [], rejected: [] };
    let changes = 0;
    const fastMode = createChatFastModeControl({
      isAvailable: () => false,
      getEnabled: () => false,
      prepareEnable: async () => {},
      apply: () => {
        changes++;
      },
    });
    async function* send(): AsyncIterable<SessionEvent> {
      yield { type: "message-finish", text: "" };
    }
    const { stdin, lastFrame, unmount } = render(
      h(ChatApp, {
        session: makeSession(send, sink),
        model: "same-slug-as-a-subscription-model",
        ...(withControl ? { fastMode } : {}),
        onUserSubmit: () => {},
        onExit: () => {},
      }),
    );
    await waitFor(() => assert.equal(sink.userInputAvailability?.at(-1), true));
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /Enter 发送/));
    assert.doesNotMatch(plain(lastFrame() ?? ""), /Ctrl\+G/);
    stdin.write("草稿");
    for (const key of ["\x07", "\x1b[103;5u", "\x1b[7;5u"]) stdin.write(key);
    await delay(30);
    assert.equal(changes, 0);
    assert.match(plain(lastFrame() ?? ""), /草稿/);
    assert.doesNotMatch(plain(lastFrame() ?? ""), /Fast 切换|不支持切换 Fast/);
    stdin.write("\x15"); // Clear the draft before opening the shortcut panel.
    stdin.write("?");
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /释放\/恢复鼠标/));
    assert.doesNotMatch(plain(lastFrame() ?? ""), /Ctrl\+G/);
    stdin.write("?");
    await delay(20);
    stdin.write("/help\r");
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /快捷键:/));
    assert.doesNotMatch(plain(lastFrame() ?? ""), /Ctrl\+G/);
    unmount();
  });
}

test("Fast shortcut availability follows provider switches even when model slugs match", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  let available = false;
  let enabled = false;
  const fastMode = createChatFastModeControl({
    isAvailable: () => available,
    getEnabled: () => available && enabled,
    prepareEnable: async () => {},
    apply: (next) => {
      enabled = next;
    },
  });
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "same-slug",
      fastMode,
      onUserSubmit: () => {},
      onExit: () => {},
      modelSwitching: {
        loadItems: () => [],
        switchTo: async (id: string) => {
          available = id.startsWith("chatgpt/");
          return { id, model: "same-slug", contextWindow: undefined };
        },
        setAsDefault: async () => "saved",
      },
    }),
  );
  await waitFor(() => assert.equal(sink.userInputAvailability?.at(-1), true));
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /Enter 发送/));
  assert.doesNotMatch(plain(lastFrame() ?? ""), /Ctrl\+G/);
  for (const provider of ["chatgpt", "openai"]) {
    stdin.write(`/model ${provider}/same-slug\r`);
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /是否设为默认/));
    stdin.write("\x1b");
    await waitFor(() => assert.doesNotMatch(plain(lastFrame() ?? ""), /是否设为默认/));
    if (provider === "chatgpt") {
      assert.match(plain(lastFrame() ?? ""), /Ctrl\+G 加速/);
      stdin.write("?");
      await waitFor(() => assert.match(plain(lastFrame() ?? ""), /Ctrl\+G {2}开关 Fast/));
      stdin.write("?");
      await delay(20);
      stdin.write("/fast on\r"); // Fallback when the terminal intercepts Ctrl+G.
      await waitFor(() => assert.equal(enabled, true));
      await waitFor(() => assert.ok(plain(lastFrame() ?? "").includes(GLYPHS.fast)));
    } else {
      assert.doesNotMatch(plain(lastFrame() ?? ""), /Ctrl\+G/);
      stdin.write("\x07");
      await delay(20);
      assert.equal(enabled, true, "an unavailable shortcut must not change the saved preference");
    }
  }
  unmount();
});

test("Ctrl+G leaves the model unchanged while a turn is running", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  let finish: (() => void) | undefined;
  const running = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let changes = 0;
  const fastMode = createChatFastModeControl({
    getEnabled: () => false,
    prepareEnable: async () => {},
    apply: () => {
      changes++;
    },
  });
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "text-delta", delta: "正在执行" };
    await running;
    yield { type: "message-finish", text: "正在执行" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "subscription-model",
      fastMode,
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  try {
    await waitFor(() => assert.equal(sink.userInputAvailability?.at(-1), true));
    stdin.write("go\r");
    await waitFor(() => assert.match(plain(lastFrame() ?? ""), /正在执行/));
    stdin.write("\x07");
    await delay(20);
    assert.equal(changes, 0);
  } finally {
    finish?.();
    await delay(20);
    unmount();
  }
});

test("ChatApp toggles Fast locally, renders its badge, and preserves the state on rejection", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  let enabled = false;
  let supported = true;
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "subscription-model",
      fastMode: {
        isAvailable: () => true,
        getEnabled: () => enabled,
        getRequestedEnabled: () => enabled,
        setEnabled: async (next) => {
          if (next && !supported) throw new Error("当前模型不支持 Fast");
          enabled = next;
          return true;
        },
      },
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await waitFor(() => assert.equal(sink.userInputAvailability?.at(-1), true));
  stdin.write("/fast on\r");
  await waitFor(() => assert.ok(plain(lastFrame() ?? "").includes(GLYPHS.fast)));
  assert.ok(plain(lastFrame() ?? "").includes(`${GLYPHS.info} Fast 已开启`));
  assert.doesNotMatch(plain(lastFrame() ?? ""), /subscription-model · Fast/);
  assert.equal(enabled, true);
  stdin.write("/fast off\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /Fast 已关闭/));
  assert.ok(!plain(lastFrame() ?? "").includes(GLYPHS.fast));
  supported = false;
  stdin.write("/fast on\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /当前模型不支持 Fast/));
  assert.ok(plain(lastFrame() ?? "").includes(`${GLYPHS.warning} Fast 切换失败`));
  assert.equal(enabled, false);
  assert.deepEqual(sink.sentInputs ?? [], []);
  unmount();
});

test("ChatApp rejects unsupported thinking without changing the displayed or active level", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const selected: string[] = [];
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "subscription-model",
      initialThinkingLevel: "medium",
      onThinkingChange: (level) => {
        if (level === "off") throw new Error("模型不支持 off，请使用 low");
        selected.push(level);
      },
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(20);
  stdin.write("/think off\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /模型不支持 off/));
  assert.deepEqual(selected, []);
  stdin.write("/think on\r");
  await waitFor(() => assert.deepEqual(selected, ["medium"]));
  unmount();
});

test("ChatApp lists subscription efforts and accepts xhigh/max while preserving invalid changes", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const selected: string[] = [];
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "subscription",
      initialThinkingLevel: "high",
      getThinkingLevels: () => ["low", "medium", "high", "xhigh", "max"] as const,
      onThinkingChange: (level) => {
        selected.push(level);
      },
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(20);
  stdin.write("/effort\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /xhigh.*max/));
  stdin.write("/effort xhigh\r");
  await waitFor(() => assert.deepEqual(selected, ["xhigh"]));
  stdin.write("/effort max\r");
  await waitFor(() => assert.deepEqual(selected, ["xhigh", "max"]));
  stdin.write("/effort unknown\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /用法: \/effort/));
  assert.deepEqual(selected, ["xhigh", "max"]);
  unmount();
});

test("ChatApp incompatible model switch requires effort selection and cancellation leaves model intact", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const switches: Array<{ input: string; effort: string | undefined }> = [];
  let activeLevels: readonly ThinkingLevel[] = ["low", "medium", "high", "xhigh", "max"];
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "subscription",
      initialThinkingLevel: "max",
      getThinkingLevels: () => activeLevels,
      modelSwitching: {
        loadItems: () => [],
        getThinkingLevels: async () => ["low", "medium", "high"] as const,
        switchTo: async (input, effort) => {
          switches.push({ input, effort });
          activeLevels = ["low", "medium", "high"];
          return {
            id: input,
            model: "api-target",
            contextWindow: undefined,
            ...(effort ? { thinkingLevel: effort } : {}),
          };
        },
        setAsDefault: async () => "saved",
      },
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(20);
  stdin.write("/model openai/target\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /请选择推理档位/));
  assert.deepEqual(switches, []);
  stdin.write("\u001b");
  await delay(30);
  assert.deepEqual(switches, []);
  assert.match(plain(lastFrame() ?? ""), /subscription/);
  stdin.write("/model openai/target\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /请选择推理档位/));
  stdin.write("\r");
  await waitFor(() => assert.equal(switches.length, 1));
  assert.deepEqual(switches, [{ input: "openai/target", effort: "low" }]);
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /api-target/));
  stdin.write("\u001b");
  await delay(20);
  stdin.write("/effort\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /当前推理强度：low/));
  stdin.write("/effort max\r");
  await waitFor(() =>
    assert.match(plain(lastFrame() ?? ""), /用法: \/effort low \| medium \| high/),
  );
  assert.equal(switches.length, 1);
  unmount();
});

test("ChatApp 输入命令参数时不渲染空弹窗", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("/think o");
  await delay(20);
  assert.doesNotMatch(plain(lastFrame() ?? ""), /无匹配命令/);
  unmount();
});

test("ChatApp Ctrl+T 释放鼠标上报并显示恢复提示", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, frames, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write(String.fromCharCode(20));
  await delay(20);
  assert.ok(frames.some((item) => plain(item).includes("鼠标已释放:选中即可复制")));
  assert.ok(frames.some((item) => plain(item).includes("Ctrl+T 恢复滚轮")));
  assert.ok(frames.some((item) => item.includes("[?1003l")));
  stdin.write(String.fromCharCode(20));
  await delay(20);
  stdin.write("x");
  await delay(20);
  assert.doesNotMatch(plain(lastFrame() ?? ""), /鼠标已释放/);
  unmount();
});

test("ChatApp /share 在本机打开分享工作台并传入多轮问答与模型名，不发送请求或改写剪贴板", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const previews: unknown[] = [];
  const copies: string[] = [];
  const { stdin, lastFrame } = render(
    h(ChatApp, {
      session: makeSession(async function* () {
        yield { type: "message-finish", text: "unexpected" };
      }, sink),
      initialHistory: [
        { kind: "user", id: "old", text: "未回复的问题" },
        { kind: "user", id: "q1", text: "第一轮" },
        { kind: "assistant", id: "a1", text: "第一轮回答" },
        { kind: "user", id: "q2", text: "这一轮" },
        { kind: "assistant", id: "a", text: "**第一段**" },
        { kind: "notice", id: "n", text: "本机提示" },
        { kind: "assistant", id: "b", text: "第二段" },
      ],
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
      copyToClipboard: async (text) => {
        copies.push(text);
        return true;
      },
      sharePreview: async (payload) => {
        previews.push(payload);
      },
    }),
  );
  await delay(20);
  stdin.write("/share");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /打开分享工作台/));
  stdin.write("\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /已在本机浏览器打开分享工作台/));
  assert.deepEqual(previews, [
    {
      model: "qwen",
      rounds: [
        { question: "第一轮", replies: ["第一轮回答"] },
        { question: "这一轮", replies: ["**第一段**", "第二段"] },
      ],
    },
  ]);
  assert.deepEqual(copies, []);
  assert.equal(sink.sentInputs, undefined);
});

test("ChatApp /share 未收到回答时不打开预览", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  let opened = false;
  const { stdin, lastFrame } = render(
    h(ChatApp, {
      session: makeSession(async function* () {
        yield { type: "message-finish", text: "unexpected" };
      }, sink),
      initialHistory: [{ kind: "user", id: "q", text: "还没回答" }],
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
      sharePreview: async () => {
        opened = true;
      },
    }),
  );
  await delay(20);
  stdin.write("/share");
  await delay(20);
  stdin.write("\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /暂无可分享的问答/));
  assert.equal(opened, false);
  assert.equal(sink.sentInputs, undefined);
});

test("ChatApp Ctrl+Y 只写入排好版的本轮对话，无附加内容", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const copied: string[] = [];
  const reply = "## 进度\n\n- **构建**完成\n- 测试通过";
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-start", messageId: "m1" };
    yield { type: "text-delta", delta: reply };
    yield { type: "message-finish", text: reply };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
      copyToClipboard: (text: string) => {
        copied.push(text);
        return Promise.resolve(true);
      },
    }),
  );
  await delay(10);
  stdin.write("hi");
  await delay(10);
  stdin.write("\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /测试通过/));
  stdin.write(String.fromCharCode(25));
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /已复制本轮对话/));
  assert.deepEqual(copied, ["【用户】\nhi\n\n【助手】\n▎进度\n\n• 构建完成\n• 测试通过"]);
  unmount();
});

test("ChatApp Ctrl+Y 无历史时提示暂无可复制", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const copied: string[] = [];
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
      copyToClipboard: (text: string) => {
        copied.push(text);
        return Promise.resolve(true);
      },
    }),
  );
  await delay(10);
  stdin.write(String.fromCharCode(25));
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /暂无可复制的消息/));
  assert.deepEqual(copied, []);
  unmount();
});

test("ChatApp 空输入按 ? 打开快捷键面板,再按 ? 关闭", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("?");
  await delay(20);
  let frame = plain(lastFrame() ?? "");
  assert.doesNotMatch(frame, /Ctrl\+G/);
  assert.match(frame, /Ctrl\+Y \/ Ctrl\+V {2}复制本轮对话/);
  assert.match(frame, /Ctrl\+T {2}释放\/恢复鼠标/);
  stdin.write("?");
  await delay(20);
  frame = plain(lastFrame() ?? "");
  assert.doesNotMatch(frame, /释放\/恢复鼠标/);
  unmount();
});

test("ChatApp 输入非空时 ? 作为普通字符进入草稿", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("a");
  await delay(10);
  stdin.write("?");
  await delay(20);
  const frame = plain(lastFrame() ?? "");
  assert.match(frame, /› a\?/);
  assert.doesNotMatch(frame, /释放\/恢复鼠标/);
  unmount();
});

test("ChatApp 首轮回复完成后提示 Ctrl+Y 复制", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-start", messageId: "m1" };
    yield { type: "text-delta", delta: "回答完毕" };
    yield { type: "message-finish", text: "回答完毕" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write("问题");
  await delay(10);
  stdin.write("\r");
  await waitFor(() => assert.match(plain(lastFrame() ?? ""), /Ctrl\+Y 复制本轮对话/));
  unmount();
});

test("ChatApp 滚轮滚动后提示 Ctrl+T 释放鼠标", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      initialHistory: [
        { kind: "user", id: "u1", text: "旧消息" },
        { kind: "notice", id: "n1", text: "占位" },
      ],
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(10);
  stdin.write(`${String.fromCharCode(27)}[<64;10;5M`);
  await delay(20);
  assert.match(plain(lastFrame() ?? ""), /Ctrl\+T 释放鼠标后可直接选中复制/);
  unmount();
});

test("ChatApp 已持久化的提示不再重复出现", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  async function* send(): AsyncIterable<SessionEvent> {
    yield { type: "message-finish", text: "" };
  }
  const shownAll = {
    isShown: () => true,
    markShown: () => {},
  };
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: makeSession(send, sink),
      model: "qwen",
      initialHistory: [
        { kind: "user", id: "u1", text: "旧问题" },
        { kind: "assistant", id: "a1", text: "旧回答" },
      ],
      hintFlags: shownAll,
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  await delay(30);
  let frame = plain(lastFrame() ?? "");
  assert.doesNotMatch(frame, /Ctrl\+Y 复制本轮对话/);
  stdin.write(`${String.fromCharCode(27)}[<64;10;5M`);
  await delay(20);
  frame = plain(lastFrame() ?? "");
  assert.doesNotMatch(frame, /Ctrl\+T 释放鼠标/);
  unmount();
});

test("ChatApp switches model via /model picker and offers set-as-default", async () => {
  const session = switchableFakeSession("s1");
  const switched: string[] = [];
  const defaults: string[] = [];
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: session.session,
      model: "qwen3.8-max",
      onUserSubmit: () => {},
      onExit: () => {},
      modelSwitching: {
        loadItems: () => [
          { id: "qwen/qwen3.8-max", title: "qwen/qwen3.8-max", meta: "配置默认 · 当前" },
          { id: "google/gemini-3.8-flash", title: "google/gemini-3.8-flash", meta: "内置默认" },
        ],
        switchTo: async (input: string) => {
          switched.push(input);
          return {
            id: input,
            model: "gemini-3.8-flash",
            contextWindow: 1_000_000,
            contextWindowSource: "catalog" as const,
          };
        },
        setAsDefault: async (id: string) => {
          defaults.push(id);
          return "已写入 roll.config.yaml";
        },
      },
    }),
  );
  await delay(20);
  stdin.write("/model");
  await delay(20);
  stdin.write("\r");
  await delay(20);
  assert.match(lastFrame() ?? "", /切换模型/);
  stdin.write("\x1b[B");
  await delay(10);
  stdin.write("\r");
  await waitFor(() => {
    assert.deepEqual(switched, ["google/gemini-3.8-flash"]);
    assert.match(lastFrame() ?? "", /同时设为默认 LLM/);
  });
  stdin.write("\x1b[B");
  await delay(10);
  stdin.write("\r");
  await waitFor(() => {
    assert.deepEqual(defaults, ["google/gemini-3.8-flash"]);
    assert.match(plain(lastFrame() ?? ""), /已写入 roll\.config\.yaml/);
    assert.match(plain(lastFrame() ?? ""), /gemini-3\.8-flash/);
    assert.match(plain(lastFrame() ?? ""), /ctx 1M · 模型目录/);
    assert.ok(plain(lastFrame() ?? "").includes(`${GLYPHS.info} 已切换到`));
    assert.ok(plain(lastFrame() ?? "").includes(`${GLYPHS.info} 已写入`));
    assert.ok(!plain(lastFrame() ?? "").includes(GLYPHS.warning));
  });
  unmount();
});

test("subscription model loading is deferred until /model and a cancelled load cannot reopen the picker", async () => {
  const session = switchableFakeSession("s1");
  let loads = 0;
  let complete: ((items: { id: string; title: string; meta: string }[]) => void) | undefined;
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: session.session,
      model: "api-model",
      onUserSubmit: () => {},
      onExit: () => {},
      modelSwitching: {
        loadItems: () => {
          loads++;
          return new Promise<SessionPickerItem[]>((resolve) => {
            complete = resolve;
          });
        },
        switchTo: async () => ({
          id: "chatgpt/subscription",
          model: "subscription",
          contextWindow: 8192,
        }),
        setAsDefault: async () => "saved",
      },
    }),
  );
  try {
    await delay(30);
    assert.equal(loads, 0);
    assert.match(plain(lastFrame() ?? ""), /api-model/);
    stdin.write("/model");
    await delay(20);
    stdin.write("\r");
    await waitFor(() => assert.equal(loads, 1));
    stdin.write("\x1b");
    await delay(20);
    complete?.([{ id: "chatgpt/subscription", title: "Subscription", meta: "fixture" }]);
    await delay(30);
    assert.doesNotMatch(plain(lastFrame() ?? ""), /切换模型/);
    assert.match(plain(lastFrame() ?? ""), /api-model/);
  } finally {
    unmount();
  }
});

test("subscription default confirmation describes service limitations before saving", async () => {
  const session = switchableFakeSession("s1");
  let saves = 0;
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: session.session,
      model: "api-model",
      onUserSubmit: () => {},
      onExit: () => {},
      modelSwitching: {
        loadItems: () => [],
        switchTo: async () => ({
          id: "chatgpt/subscription",
          model: "subscription",
          contextWindow: 8192,
        }),
        setAsDefault: async () => {
          saves++;
          return "saved";
        },
      },
    }),
  );
  try {
    await delay(20);
    stdin.write("/model chatgpt/subscription");
    await delay(20);
    stdin.write("\r");
    await waitFor(() =>
      assert.match(plain(lastFrame() ?? ""), /Runtime 服务 \/ Companion 暂不可用/),
    );
    assert.equal(saves, 0);
    stdin.write("\r");
    await delay(20);
    assert.equal(saves, 0);
  } finally {
    unmount();
  }
});

test("ChatApp /model with an argument switches directly and reports failures", async () => {
  const session = switchableFakeSession("s1");
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: session.session,
      model: "qwen3.8-max",
      onUserSubmit: () => {},
      onExit: () => {},
      modelSwitching: {
        loadItems: () => [],
        switchTo: async (input: string) => {
          throw new Error(`未知模型 "${input}"`);
        },
        setAsDefault: async () => "",
      },
    }),
  );
  await delay(20);
  stdin.write("/model nope");
  await delay(20);
  stdin.write("\r");
  await waitFor(() => {
    assert.match(plain(lastFrame() ?? ""), /未知模型 "nope"/);
  });
  assert.match(plain(lastFrame() ?? ""), /qwen3\.8-max/);
  unmount();
});

test("ChatApp set-as-default prompt starts on keep even after moving the model cursor", async () => {
  const session = switchableFakeSession("s1");
  const defaults: string[] = [];
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: session.session,
      model: "qwen3.8-max",
      onUserSubmit: () => {},
      onExit: () => {},
      modelSwitching: {
        loadItems: () => [
          { id: "qwen/qwen3.8-max", title: "qwen/qwen3.8-max", meta: "配置默认 · 当前" },
          { id: "google/gemini-3.8-flash", title: "google/gemini-3.8-flash", meta: "内置默认" },
        ],
        switchTo: async (input: string) => ({
          id: input,
          model: "gemini-3.8-flash",
          contextWindow: 1_000_000,
        }),
        setAsDefault: async (id: string) => {
          defaults.push(id);
          return "已写入";
        },
      },
    }),
  );
  await delay(20);
  stdin.write("/model");
  await delay(20);
  stdin.write("\r");
  await delay(20);
  stdin.write("\x1b[B");
  await delay(10);
  stdin.write("\r");
  await waitFor(() => {
    assert.match(lastFrame() ?? "", /❯ 仅本次 roll chat 生效/);
  });
  stdin.write("\r");
  await delay(30);
  assert.deepEqual(defaults, []);
  assert.doesNotMatch(lastFrame() ?? "", /是否设为默认 LLM/);
  unmount();
});

test("formatContextWindowNotice renders window with its source", async () => {
  const { formatContextWindowNotice } = await import("./app.ts");
  assert.equal(formatContextWindowNotice(922_000, "catalog"), "ctx 922k · 模型目录");
  assert.equal(formatContextWindowNotice(1_000_000, "rule"), "ctx 1M · 内置规则");
  assert.equal(formatContextWindowNotice(8_000, "override"), "ctx 8k · 配置覆盖");
  assert.equal(formatContextWindowNotice(undefined, undefined), "ctx 未知");
});

test("ChatApp pages archived history, retries failures and keeps live output separate", async () => {
  const sink: Sink = { approved: [], rejected: [] };
  const session = makeSession(async function* () {
    yield { type: "text-delta", delta: "live answer" };
    yield { type: "message-finish", text: "live answer" };
  }, sink);
  let attempts = 0;
  const source: TranscriptHistorySource = () => ({
    legacy: false,
    read: (before) => {
      if (before === undefined) {
        return {
          items: [{ kind: "user", id: "saved-2", text: "saved latest" }],
          nextBeforeSequence: 2,
        };
      }
      attempts++;
      if (attempts === 1) throw new Error("temporary read failure");
      assert.equal(before, 2);
      return {
        items: [{ kind: "user", id: "saved-1", text: "saved earlier" }],
        nextBeforeSequence: undefined,
      };
    },
  });
  const view = render(
    h(ChatApp, {
      session,
      model: "test",
      onUserSubmit: () => {},
      onExit: () => {},
      historySource: source,
    }),
  );
  await waitFor(() => assert.match(view.lastFrame() ?? "", /saved latest/));
  await delay(60);
  view.stdin.write("\u001b[5~");
  await waitFor(() => assert.match(view.lastFrame() ?? "", /历史加载失败/));
  view.stdin.write("\u001b[5~");
  await waitFor(() => assert.match(view.lastFrame() ?? "", /saved earlier/));
  assert.equal(attempts, 2);
  assert.deepEqual(sink.sentInputs, undefined);
  await submitDraft(view, sink, "new prompt");
  await waitFor(() => assert.match(view.lastFrame() ?? "", /live answer/));
  const frame = plain(view.lastFrame() ?? "");
  assert.equal(frame.match(/saved latest/g)?.length, 1);
  assert.equal(frame.match(/saved earlier/g)?.length, 1);
  assert.deepEqual(sink.sentInputs, ["new prompt"]);
});

test("ChatApp session switching reads the selected archive instead of active context", async () => {
  const first = switchableFakeSession("s1", [{ role: "user", content: "active-only-first" }]);
  const second = switchableFakeSession("s2", [{ role: "user", content: "active-only-second" }]);
  const opened: string[] = [];
  const view = render(
    h(ChatApp, {
      session: first.session,
      model: "test",
      onUserSubmit: () => {},
      onExit: () => {},
      historySource: (id) => {
        opened.push(id);
        return {
          legacy: false,
          read: () => ({
            items: [{ kind: "user", id: `archive-${id}`, text: `archive ${id}` }],
            nextBeforeSequence: undefined,
          }),
        };
      },
      sessionSwitching: {
        loadItems: () => [{ id: "s2", title: "second archive", meta: "" }],
        resume: async () => second.session,
        onRetired: () => {},
      },
    }),
  );
  await waitFor(() => assert.match(view.lastFrame() ?? "", /archive s1/));
  view.stdin.write("/resume");
  await delay(30);
  view.stdin.write("\r");
  await waitFor(() => assert.match(view.lastFrame() ?? "", /second archive/));
  view.stdin.write("\r");
  await waitFor(() => assert.match(view.lastFrame() ?? "", /archive s2/));
  assert.doesNotMatch(view.lastFrame() ?? "", /archive s1|active-only/);
  assert.deepEqual(opened, ["s1", "s2"]);
  assert.deepEqual(second.sent(), []);
});

test("ChatApp does not retire/delete a session whose cleanup failed", async () => {
  const first = switchableFakeSession("s1");
  const second = switchableFakeSession("s2");
  let failed = false;
  Object.defineProperty(first.session, "close", {
    value: async () => {
      failed = true;
      throw new Error("cleanup remains unknown");
    },
  });
  const retired: string[] = [];
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: first.session,
      model: "fixture",
      onUserSubmit: () => {},
      onExit: () => {},
      sessionSwitching: {
        loadItems: () => [{ id: "t2", title: "next", meta: "fixture" }],
        resume: async () => second.session,
        onRetired: (id: string) => retired.push(id),
      },
    }),
  );
  try {
    await delay(20);
    stdin.write("/resume");
    await delay(20);
    stdin.write("\r");
    await waitFor(() => assert.match(lastFrame() ?? "", /对话历史/u));
    stdin.write("\r");
    await waitFor(() => assert.equal(failed, true));
    await delay(10);
    assert.deepEqual(retired, []);
  } finally {
    unmount();
  }
});

test("status reads the active model without subscribing to configuration changes", async () => {
  const fake = switchableFakeSession("status");
  let activeModel = "test-model";
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: fake.session,
      model: activeModel,
      onUserSubmit: () => {},
      onExit: () => {},
      getStatus: () =>
        `项目：/project\n配置：/settings/roll.config.yaml\n有效模型：test/${activeModel}`,
    }),
  );
  try {
    await delay(30);
    stdin.write("/status");
    await delay(20);
    stdin.write("\r");
    await waitFor(() => assert.match(lastFrame() ?? "", /有效模型：test\/test-model/u));
    activeModel = "selected-model";
    stdin.write("/status");
    await delay(20);
    stdin.write("\r");
    await waitFor(() => assert.match(lastFrame() ?? "", /有效模型：test\/selected-model/u));
    assert.deepEqual(fake.sent(), []);
  } finally {
    unmount();
  }
});

test("removed reload command stays local and leaves the next message usable", async () => {
  const fake = switchableFakeSession("no-reload");
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: fake.session,
      model: "test-model",
      onUserSubmit: () => {},
      onExit: () => {},
    }),
  );
  try {
    await delay(30);
    stdin.write("/reload");
    await delay(20);
    stdin.write("\r");
    await waitFor(() => assert.match(lastFrame() ?? "", /未知命令 \/reload/u));
    assert.deepEqual(fake.sent(), []);
    stdin.write("\u0015");
    stdin.write("continue-after-removal");
    await delay(20);
    stdin.write("\r");
    await waitFor(() => assert.deepEqual(fake.sent(), ["continue-after-removal"]));
  } finally {
    unmount();
  }
});

test("resume all forwards explicit global scope to the session picker", async () => {
  const fake = switchableFakeSession("scope");
  const scopes: Array<boolean | undefined> = [];
  const { stdin, unmount } = render(
    h(ChatApp, {
      session: fake.session,
      model: "test",
      onUserSubmit: () => {},
      onExit: () => {},
      sessionSwitching: {
        loadItems: (_id, all) => {
          scopes.push(all);
          return [];
        },
        resume: async () => fake.session,
        onRetired: () => {},
      },
    }),
  );
  await delay(30);
  stdin.write("/resume all");
  await delay(20);
  stdin.write("\r");
  await waitFor(() => assert.deepEqual(scopes, [true]));
  unmount();
});

test("assigning old history preserves the current session on failure and switches only after success", async () => {
  const first = switchableFakeSession("current-project");
  const second = switchableFakeSession("old-history", [
    { role: "user", content: "old context proof" },
  ]);
  const attempts: Array<[string, boolean | undefined]> = [];
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: first.session,
      model: "test",
      onUserSubmit: () => {},
      onExit: () => {},
      sessionSwitching: {
        loadItems: () => [
          { id: "old-history", title: "old", meta: "", group: "旧会话", canAssignToProject: true },
        ],
        resume: async (id, assign) => {
          attempts.push([id, assign]);
          if (attempts.length === 1) throw new Error("另一个客户端正在使用");
          return second.session;
        },
        onRetired: () => {},
      },
    }),
  );
  await delay(30);
  stdin.write("/resume");
  await delay(20);
  stdin.write("\r");
  await waitFor(() => assert.match(lastFrame() ?? "", /旧会话/u));
  stdin.write("m");
  await waitFor(() => assert.match(lastFrame() ?? "", /另一个客户端正在使用/u));
  assert.equal(first.isClosed(), false);
  stdin.write("m");
  await waitFor(() => {
    assert.match(lastFrame() ?? "", /old context proof/u);
    assert.equal(first.isClosed(), true);
  });
  assert.deepEqual(attempts, [
    ["old-history", true],
    ["old-history", true],
  ]);
  unmount();
});

test("selecting the visible current conversation returns without resuming or retiring it", async () => {
  const current = switchableFakeSession("current");
  let resumes = 0;
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: current.session,
      model: "test",
      onUserSubmit: () => {},
      onExit: () => {},
      sessionSwitching: {
        loadItems: () => [
          { id: "other", title: "other", meta: "" },
          { id: "current", title: "current", meta: "", isCurrent: true },
        ],
        resume: async () => {
          resumes += 1;
          throw new Error("must not resume current");
        },
        onRetired: () => {
          throw new Error("must not retire current");
        },
      },
    }),
  );
  await delay(30);
  stdin.write("/resume");
  await delay(20);
  stdin.write("\r");
  await waitFor(() => assert.match(lastFrame() ?? "", /❯ current[^\n]*当前打开/u));
  assert.match(lastFrame() ?? "", /Enter 返回聊天/u);
  stdin.write("\r");
  await waitFor(() => assert.doesNotMatch(lastFrame() ?? "", /对话历史/u));
  assert.equal(resumes, 0);
  assert.equal(current.isClosed(), false);
  stdin.write("continue current");
  await delay(20);
  stdin.write("\r");
  await waitFor(() => assert.deepEqual(current.sent(), ["continue current"]));
  unmount();
});

test("assigning the current old conversation keeps its session open on failure and success", async () => {
  const current = switchableFakeSession("current-old", [
    { role: "user", content: "current context proof" },
  ]);
  let attempts = 0;
  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      session: current.session,
      model: "test",
      initialHistory: [{ kind: "user", id: "current-proof", text: "current context proof" }],
      onUserSubmit: () => {},
      onExit: () => {},
      sessionSwitching: {
        loadItems: () => [
          {
            id: current.session.id,
            title: "old",
            meta: "",
            group: "旧会话",
            canAssignToProject: true,
            isCurrent: true,
          },
        ],
        resume: async (id, assign) => {
          assert.equal(id, current.session.id);
          assert.equal(assign, true);
          if (++attempts === 1) throw new Error("assignment failed");
          return current.session;
        },
        onRetired: () => {
          throw new Error("must not retire active conversation");
        },
      },
    }),
  );
  await delay(30);
  stdin.write("/resume");
  await delay(20);
  stdin.write("\r");
  await waitFor(() => assert.match(lastFrame() ?? "", /当前打开/u));
  stdin.write("m");
  await waitFor(() => assert.match(lastFrame() ?? "", /assignment failed/u));
  assert.equal(current.isClosed(), false);
  stdin.write("m");
  await waitFor(() => assert.doesNotMatch(lastFrame() ?? "", /对话历史/u));
  assert.equal(current.isClosed(), false);
  assert.equal(attempts, 2);
  assert.match(lastFrame() ?? "", /current context proof/u);
  unmount();
});

test("ChatApp initialAutoApprove=true respects scheduled origin and derivedFrom across startup and /resume", async () => {
  const scheduledDerivedOrigin = {
    threadId: "sched-thread",
    origin: {
      kind: "scheduled" as const,
      scheduleId: "sched-1",
      invocationId: "inv-1",
      attempt: 1,
      name: "定时清理",
      cwd: "/tmp",
      scheduledFor: "2026-12-02T08:00:00.000Z",
      ledgerDir: "/tmp/schedules",
    },
    capturedAt: "2026-12-02T08:05:00.000Z",
  };
  const initialForked = switchableFakeSession("forked-from-scheduled");
  (
    initialForked.session as unknown as {
      getDerivedFrom: () => typeof scheduledDerivedOrigin;
    }
  ).getDerivedFrom = () => scheduledDerivedOrigin;

  const normalInteractive = switchableFakeSession("normal-interactive", [
    { role: "user", content: "普通会话上下文证明" },
  ]);
  const reopenedForked = switchableFakeSession("reopened-scheduled-discussion", [
    { role: "user", content: "定时讨论上下文证明" },
  ]);
  (
    reopenedForked.session as unknown as {
      getDerivedFrom: () => typeof scheduledDerivedOrigin;
    }
  ).getDerivedFrom = () => scheduledDerivedOrigin;

  const sessions = new Map<string, AgentSession>([
    [initialForked.session.id, initialForked.session],
    [normalInteractive.session.id, normalInteractive.session],
    [reopenedForked.session.id, reopenedForked.session],
  ]);

  const statuses: string[] = [];
  const terminalAgentStatus = createTerminalAgentStatus({
    enabled: true,
    write: (s) => {
      statuses.push(s);
    },
  });

  const { stdin, lastFrame, unmount } = render(
    h(ChatApp, {
      terminalAgentStatus,
      session: initialForked.session,
      model: "test",
      initialAutoApprove: true,
      onUserSubmit: () => {},
      onExit: () => {},
      sessionSwitching: {
        loadItems: (currentId) =>
          [
            { id: normalInteractive.session.id, title: "普通交互会话", meta: "1 条" },
            { id: reopenedForked.session.id, title: "讨论：定时清理", meta: "2 条" },
          ].filter((item) => item.id !== currentId),
        resume: async (id) => {
          const next = sessions.get(id);
          assert.ok(next);
          return next;
        },
        onRetired: () => {},
      },
    }),
  );

  await waitFor(() => assert.equal(statuses.length, 1));
  // 1. 启动打开 derivedFrom.origin.kind === "scheduled" 的讨论线程时，不自动点亮 ⚡ auto
  assert.doesNotMatch(plain(lastFrame() ?? ""), AUTO_BADGE_PATTERN);

  // 2. /resume 切换到普通交互会话后，按配置自动点亮 ⚡ auto
  stdin.write("/resume");
  await waitFor(() => assert.match(lastFrame() ?? "", /\/resume/u));
  stdin.write("\r");
  await waitFor(() => assert.match(lastFrame() ?? "", /普通交互会话/u));
  stdin.write("\r");
  await waitFor(() => {
    const frame = plain(lastFrame() ?? "");
    assert.match(frame, /普通会话上下文证明/u);
    assert.match(frame, AUTO_BADGE_PATTERN);
    assert.equal(initialForked.isClosed(), true);
  });
  await delay(50);

  // 3. 再次 /resume 切换到 derivedFrom.origin.kind === "scheduled" 的讨论线程时，自动关闭 ⚡ auto
  stdin.write("/resume");
  await waitFor(() => assert.match(lastFrame() ?? "", /\/resume/u));
  stdin.write("\r");
  await waitFor(() => assert.match(lastFrame() ?? "", /讨论：定时清理/u));
  stdin.write("\r");
  await waitFor(() => {
    const frame = plain(lastFrame() ?? "");
    assert.match(frame, /定时讨论上下文证明/u);
    assert.doesNotMatch(frame, AUTO_BADGE_PATTERN);
    assert.equal(normalInteractive.isClosed(), true);
  });
  await delay(50);
  stdin.write("confirm switched");
  await waitFor(() => assert.match(lastFrame() ?? "", /confirm switched/u));
  stdin.write("\r");
  await waitFor(() => assert.deepEqual(reopenedForked.sent(), ["confirm switched"]));

  unmount();
});

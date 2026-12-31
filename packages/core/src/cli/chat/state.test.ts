import { test } from "node:test";
import assert from "node:assert/strict";
import { TOOL_OUTCOME_KINDS, type SessionEvent } from "@roll-agent/runtime";
import { chatReducer, createInitialState, type ChatUiState } from "./state.ts";

const FIXED_AT = 1_700_000_000_000;

test("ctx follows latest completed step even when a later dispatch fails without message-finish", () => {
  let state = createInitialState("fixture", 500000);
  state = event(state, "previous", {
    type: "message-finish",
    text: "",
    contextInputTokens: 259900,
  });
  state = event(state, "latest", {
    type: "step-finish",
    finishReason: "tool-calls",
    usage: { inputTokens: 310000, outputTokens: 42, totalTokens: 310042 },
  });
  state = event(state, "failed", { type: "error", stage: "plan", message: "budget denied" });
  assert.equal(state.status.contextInputTokens, 310000);
  state = event(state, "missing", { type: "step-finish", finishReason: "stop" });
  assert.equal(state.status.contextInputTokens, 310000);
  state = event(state, "smaller", {
    type: "step-finish",
    finishReason: "stop",
    usage: { inputTokens: 150000, outputTokens: 1, totalTokens: 150001 },
  });
  assert.equal(state.status.contextInputTokens, 150000, "latest occupancy, not a high-water mark");
});

function event(state: ChatUiState, id: string, e: SessionEvent, at = FIXED_AT): ChatUiState {
  return chatReducer(state, { type: "session-event", id, at, event: e });
}

test("createInitialState seeds model + idle phase", () => {
  const state = createInitialState("qwen", 131072);
  assert.equal(state.phase, "idle");
  assert.equal(state.status.model, "qwen");
  assert.equal(state.status.contextWindow, 131072);
  assert.deepEqual(state.history, []);
});

test("createInitialState defaults thinking display to collapsed and honors overrides", () => {
  assert.equal(createInitialState("qwen", undefined).thinkingDisplay, "collapsed");
  assert.equal(
    createInitialState("qwen", undefined, { thinkingDisplay: "expanded" }).thinkingDisplay,
    "expanded",
  );
  assert.equal(createInitialState("qwen", undefined).status.autoApprove, false);
  assert.equal(
    createInitialState("qwen", undefined, { autoApprove: true }).status.autoApprove,
    true,
  );
});

test("set-thinking-display switches how completed thinking is rendered", () => {
  let state = createInitialState("qwen", undefined);
  state = chatReducer(state, { type: "set-thinking-display", value: "expanded" });
  assert.equal(state.thinkingDisplay, "expanded");
  state = chatReducer(state, { type: "set-thinking-display", value: "collapsed" });
  assert.equal(state.thinkingDisplay, "collapsed");
});

test("submit-user commits a user bubble and goes busy", () => {
  const state = chatReducer(createInitialState("qwen", undefined), {
    type: "submit-user",
    id: "u1",
    text: "hello",
  });
  assert.equal(state.phase, "busy");
  assert.deepEqual(state.history, [{ kind: "user", id: "u1", text: "hello" }]);
});

test("message-start remains a neutral lifecycle event and text-delta accumulates output", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "x", { type: "message-start", messageId: "m" });
  assert.equal(state.live.reasoningActive, false);
  state = event(state, "x", { type: "text-delta", delta: "Hel" });
  state = event(state, "x", { type: "text-delta", delta: "lo" });
  assert.equal(state.live.reasoningActive, false);
  assert.equal(state.live.streamingText, "Hello");
});

test("reasoning tokens stream separately and flush before a tool call", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "rs", { type: "reasoning-start", reasoningId: "r1" });
  state = event(state, "rd", {
    type: "reasoning-delta",
    reasoningId: "r1",
    delta: "先定位代码路径",
  });
  assert.equal(state.live.reasoningActive, true);
  assert.equal(state.live.reasoningText, "先定位代码路径");
  assert.equal(state.live.streamingText, "");

  state = event(state, "tc", {
    type: "tool-call",
    toolCallId: "c1",
    agentName: "roll",
    toolName: "search",
    input: { query: "input" },
  });

  assert.deepEqual(state.history, [
    { kind: "reasoning", id: "tc-reasoning", text: "先定位代码路径", durationMs: 0 },
  ]);
  assert.equal(state.live.reasoningActive, false);
  assert.equal(state.live.reasoningText, "");
  assert.equal(state.live.activeTools[0]?.name, "roll.search");
});

test("reasoning-end commits a dedicated block before the final assistant reply", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "rs", { type: "reasoning-start", reasoningId: "r1" });
  state = event(state, "rd", {
    type: "reasoning-delta",
    reasoningId: "r1",
    delta: "验证边界",
  });
  state = event(state, "re", { type: "reasoning-end", reasoningId: "r1" });
  state = event(state, "td", { type: "text-delta", delta: "结论" });
  state = event(state, "mf", { type: "message-finish", text: "结论" });

  assert.deepEqual(state.history, [
    { kind: "reasoning", id: "re-reasoning", text: "验证边界", durationMs: 0 },
    { kind: "assistant", id: "mf", text: "结论" },
  ]);
});

test("reasoning durationMs is the elapsed time between reasoning-start and reasoning-end", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "rs", { type: "reasoning-start", reasoningId: "r1" }, 10_000);
  assert.equal(state.live.reasoningStartedAt, 10_000);
  state = event(state, "rd", { type: "reasoning-delta", reasoningId: "r1", delta: "推演" }, 12_500);
  state = event(state, "re", { type: "reasoning-end", reasoningId: "r1" }, 18_250);

  assert.deepEqual(state.history, [
    { kind: "reasoning", id: "re-reasoning", text: "推演", durationMs: 8_250 },
  ]);
  assert.equal(state.live.reasoningStartedAt, undefined);
});

test("reasoning durationMs never goes negative when timestamps regress", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "rs", { type: "reasoning-start", reasoningId: "r1" }, 20_000);
  state = event(state, "rd", { type: "reasoning-delta", reasoningId: "r1", delta: "推演" }, 20_100);
  state = event(state, "re", { type: "reasoning-end", reasoningId: "r1" }, 19_000);
  assert.deepEqual(state.history, [
    { kind: "reasoning", id: "re-reasoning", text: "推演", durationMs: 0 },
  ]);
});

test("tool-call adds a live row; tool-result commits it to history", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "x", {
    type: "tool-call",
    toolCallId: "c1",
    agentName: "browser-use-agent",
    toolName: "click_ref",
    input: { ref: "a" },
  });
  assert.equal(state.live.activeTools.length, 1);
  assert.equal(state.live.activeTools[0]?.name, "browser-use-agent.click_ref");
  state = event(state, "t1", {
    type: "tool-result",
    toolCallId: "c1",
    agentName: "browser-use-agent",
    toolName: "click_ref",
    output: { ok: true },
    isError: false,
  });
  assert.equal(state.live.activeTools.length, 0);
  assert.deepEqual(state.history, [
    { kind: "tool", id: "t1", name: "browser-use-agent.click_ref", args: '{"ref":"a"}', ok: true },
  ]);
});

test("tool-result with denial output commits a denied row instead of a red failure", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "x", {
    type: "tool-call",
    toolCallId: "c1",
    agentName: "browser-use-agent",
    toolName: "click_ref",
    input: {},
  });
  state = event(state, "d1", {
    type: "tool-result",
    toolCallId: "c1",
    agentName: "browser-use-agent",
    toolName: "click_ref",
    output: { output: "已取消执行: 用户取消", isError: true },
    isError: true,
  });
  assert.equal(state.live.activeTools.length, 0);
  assert.deepEqual(state.history, [
    { kind: "denied", id: "d1", name: "browser-use-agent.click_ref", label: "已取消" },
  ]);
});

test("tool-result with policy denial output commits a denied row", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "d1", {
    type: "tool-result",
    toolCallId: "c1",
    agentName: "browser-use-agent",
    toolName: "click_ref",
    output: "策略拒绝执行: 只读模式",
    isError: true,
  });
  assert.deepEqual(state.history, [
    { kind: "denied", id: "d1", name: "browser-use-agent.click_ref", label: "策略拒绝" },
  ]);
});

test("tool-result uses typed outcome instead of localized display text", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "d1", {
    type: "tool-result",
    toolCallId: "c1",
    agentName: "browser-use-agent",
    toolName: "click_ref",
    outcome: { kind: TOOL_OUTCOME_KINDS.userRejected, reason: "declined" },
    display: "arbitrary localized message",
    output: "arbitrary localized message",
    isError: true,
  });
  assert.deepEqual(state.history, [
    { kind: "denied", id: "d1", name: "browser-use-agent.click_ref", label: "已取消" },
  ]);
});

test("tool-result with ordinary error output keeps the red failure row", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "t1", {
    type: "tool-result",
    toolCallId: "c1",
    agentName: "browser-use-agent",
    toolName: "click_ref",
    output: { output: "element not found", isError: true },
    isError: true,
  });
  assert.deepEqual(state.history, [
    { kind: "tool", id: "t1", name: "browser-use-agent.click_ref", args: "", ok: false },
  ]);
});

test("turn-cancelled marks active tools as interrupted and records the reason", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "x", {
    type: "tool-call",
    toolCallId: "c1",
    agentName: "roll",
    toolName: "powershell",
    input: { command: "Start-Sleep -Seconds 30" },
  });
  state = event(state, "cancel-1", {
    type: "turn-cancelled",
    reason: "user",
    message: "已取消本轮；工具已收到中断请求。",
  });

  assert.equal(state.live.activeTools.length, 0);
  assert.deepEqual(state.history, [
    {
      kind: "cancelled",
      id: "cancel-1-tool-0",
      name: "roll.powershell",
      args: '{"command":"Start-Sleep -Seconds 30"}',
    },
    {
      kind: "turn-cancelled",
      id: "cancel-1",
      text: "已取消本轮；工具已收到中断请求。",
      reason: "user",
    },
  ]);
});

test("Chat reducer 保留 batch success/tool_failed/cancelled 的类型化事件语义", () => {
  let state = createInitialState("qwen", undefined);
  for (const [toolCallId, toolName] of [
    ["batch-ok", "read_ok"],
    ["batch-fail", "read_fail"],
    ["batch-running", "wait"],
  ] as const) {
    state = event(state, `call-${toolCallId}`, {
      type: "tool-call",
      toolCallId,
      agentName: "batch-agent",
      toolName,
      input: {},
    });
  }
  state = event(state, "result-ok", {
    type: "tool-result",
    toolCallId: "batch-ok",
    agentName: "batch-agent",
    toolName: "read_ok",
    outcome: { kind: TOOL_OUTCOME_KINDS.success },
    display: "ok",
    output: "ok",
    isError: false,
  });
  state = event(state, "result-fail", {
    type: "tool-result",
    toolCallId: "batch-fail",
    agentName: "batch-agent",
    toolName: "read_fail",
    outcome: { kind: TOOL_OUTCOME_KINDS.toolFailed, reason: "boom" },
    display: "boom",
    output: "boom",
    isError: true,
  });
  state = event(state, "batch-cancel", {
    type: "turn-cancelled",
    reason: "user",
    message: "已取消本轮。",
  });

  assert.equal(state.live.activeTools.length, 0);
  assert.deepEqual(state.history, [
    { kind: "tool", id: "result-ok", name: "batch-agent.read_ok", args: "{}", ok: true },
    {
      kind: "tool",
      id: "result-fail",
      name: "batch-agent.read_fail",
      args: "{}",
      ok: false,
    },
    {
      kind: "cancelled",
      id: "batch-cancel-tool-0",
      name: "batch-agent.wait",
      args: "{}",
    },
    {
      kind: "turn-cancelled",
      id: "batch-cancel",
      text: "已取消本轮。",
      reason: "user",
    },
  ]);
});

test("think tag spanning a tool call carries into the next segment", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "x", { type: "text-delta", delta: "先看页面<think>用户想登录" });
  state = event(state, "n1", {
    type: "tool-call",
    toolCallId: "c1",
    agentName: "browser-use-agent",
    toolName: "browser_snapshot",
    input: {},
  });
  assert.equal(state.live.thinkTagOpen, true);
  state = event(state, "t1", {
    type: "tool-result",
    toolCallId: "c1",
    agentName: "browser-use-agent",
    toolName: "browser_snapshot",
    output: "ok",
    isError: false,
  });
  state = event(state, "x", { type: "text-delta", delta: "快照拿到了</think>页面已打开" });
  state = event(state, "m1", {
    type: "message-finish",
    text: "页面已打开",
  });
  const assistants = state.history.filter((item) => item.kind === "assistant");
  assert.deepEqual(assistants, [
    { kind: "assistant", id: "n1", text: "先看页面<think>用户想登录" },
    { kind: "assistant", id: "m1", text: "<think>快照拿到了</think>页面已打开" },
  ]);
  assert.equal(state.live.thinkTagOpen, false);
});

test("narration commits ahead of the tool it triggers (correct order)", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "x", { type: "text-delta", delta: "我来点击按钮" });
  state = event(state, "tc", {
    type: "tool-call",
    toolCallId: "c1",
    agentName: "browser-use-agent",
    toolName: "click_ref",
    input: {},
  });
  state = event(state, "tr", {
    type: "tool-result",
    toolCallId: "c1",
    agentName: "browser-use-agent",
    toolName: "click_ref",
    output: {},
    isError: false,
  });
  assert.equal(state.history.length, 2);
  assert.deepEqual(state.history[0], { kind: "assistant", id: "tc", text: "我来点击按钮" });
  assert.equal(state.history[1]?.kind, "tool");
  assert.equal(state.live.streamingText, "");
});

test("message-finish with stoppedAtStepLimit appends a step-limit notice", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "x", { type: "text-delta", delta: "做了一半" });
  state = event(state, "f1", {
    type: "message-finish",
    text: "做了一半",
    stoppedAtStepLimit: true,
  });
  assert.equal(state.history.length, 2);
  assert.equal(state.history[0]?.kind, "assistant");
  const notice = state.history[1];
  assert.equal(notice?.kind, "notice");
  assert.match(notice?.kind === "notice" ? notice.text : "", /最大工具步数/);
});

test("confirmation-required enters confirm phase; confirm-resolved returns to busy", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "x", {
    type: "confirmation-required",
    approvalId: "a1",
    agentName: "browser-use-agent",
    toolName: "click_ref",
    input: {},
    reason: "高风险",
    explanation: "  点击目标按钮，\n\t继续完成当前任务\u0000  ",
  });
  assert.equal(state.phase, "confirm");
  assert.deepEqual(state.pendingConfirm, {
    approvalId: "a1",
    prompt: "执行 browser-use-agent.click_ref（高风险）?",
    args: "",
    explanation: "点击目标按钮， 继续完成当前任务",
  });
  state = chatReducer(state, { type: "confirm-resolved" });
  assert.equal(state.phase, "busy");
  assert.equal(state.pendingConfirm, undefined);
});

test("confirmation-required remains compatible when explanation is absent", () => {
  const state = event(createInitialState("qwen", undefined), "x", {
    type: "confirmation-required",
    approvalId: "legacy-a1",
    agentName: "browser-use-agent",
    toolName: "click_ref",
    input: { ref: "node-42" },
  });

  assert.deepEqual(state.pendingConfirm, {
    approvalId: "legacy-a1",
    prompt: "执行 browser-use-agent.click_ref?",
    args: "ref: node-42",
  });
});

test("compaction events toggle spinner and commit a notice", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "x", { type: "compaction-start", reason: "auto" });
  assert.equal(state.live.compacting, true);
  state = event(state, "k1", {
    type: "context-compacted",
    reason: "auto",
    strategy: "summarize",
    removed: 58,
    kept: 14,
    truncatedTools: 3,
    checkpointId: "8ba32466-1cb6-4166-a496-fdd8ff048891",
    checkpointGeneration: 2,
    checkpointSummaryStatus: "fallback",
  });
  assert.equal(state.live.compacting, false);
  const notice = state.history.at(-1);
  assert.match(
    notice?.kind === "compaction" ? notice.notice : "",
    /移除 58 条 → 保留 14 条，精简 3 个工具结果，checkpoint #2\(fallback\)/,
  );
});

for (const reason of ["auto", "manual"] as const) {
  test(`${reason} compaction without progress does not claim compression is unnecessary`, () => {
    const state = event(createInitialState("deepseek-flash", 1_000_000), "no-progress", {
      type: "context-compacted",
      reason,
      strategy: "summarize",
      removed: 0,
      kept: 44,
      beforeInputTokens: 1_000_000,
    });
    const item = state.history.at(-1);
    assert.ok(item?.kind === "compaction");
    assert.match(item.notice, /未减少上下文/u);
    assert.match(item.notice, /已保留原上下文/u);
    assert.doesNotMatch(item.notice, /无需压缩|保留策略|安全检查|超时|失败/u);
  });

  for (const [failure, expected] of [
    [{ reason: "timeout", timeoutMs: 120_000 }, /压缩超时（等待上限 120 秒）/u],
    [{ reason: "error" }, /压缩失败/u],
  ] as const) {
    test(`${reason} ${failure.reason} compaction shows the failure and clears the spinner`, () => {
      let state = event(createInitialState("fixture", 272_000), "start", {
        type: "compaction-start",
        reason,
      });
      state = event(state, "failed-compaction", {
        type: "context-compacted",
        reason,
        strategy: "summarize",
        removed: 0,
        kept: 44,
        failure,
        recoveryNotice: "legacy generic notice",
      });
      assert.equal(state.live.compacting, false);
      const item = state.history.at(-1);
      assert.ok(item?.kind === "compaction");
      assert.match(item.notice, expected);
      assert.match(item.notice, reason === "auto" ? /自动压缩/u : /手动压缩/u);
      assert.match(item.notice, /已保留原上下文/u);
      assert.doesNotMatch(item.notice, /保留策略|安全检查|legacy generic notice/u);
      if (failure.reason === "timeout") {
        assert.match(item.notice, /调高压缩模型超时.*降低压缩推理强度/u);
      } else {
        assert.doesNotMatch(item.notice, /超时/u);
      }
    });
  }
}

test("message-finish commits streamed assistant text and updates status", () => {
  let state = createInitialState("qwen", 200000);
  state = event(state, "x", { type: "text-delta", delta: "答案" });
  state = event(state, "a1", {
    type: "message-finish",
    text: "答案",
    totalUsage: { inputTokens: 100, outputTokens: 20 },
    sessionUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    contextInputTokens: 100,
  });
  assert.deepEqual(state.history, [{ kind: "assistant", id: "a1", text: "答案" }]);
  assert.equal(state.live.streamingText, "");
  assert.equal(state.status.contextInputTokens, 100);
  assert.equal(state.status.sessionUsage?.totalTokens, 120);
});

test("message-finish with empty text but output tokens commits a notice", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "n1", {
    type: "message-finish",
    text: "",
    totalUsage: { outputTokens: 12 },
  });
  assert.equal(state.history.at(-1)?.kind, "notice");
});

test("error commits an error row and clears the live region", () => {
  let state = createInitialState("qwen", undefined);
  state = event(state, "x", { type: "text-delta", delta: "partial" });
  state = event(state, "e1", { type: "error", stage: "execute", message: "boom" });
  assert.deepEqual(state.history.at(-1), { kind: "error", id: "e1", message: "boom" });
  assert.equal(state.live.streamingText, "");
});

test("turn-end returns to idle", () => {
  let state = chatReducer(createInitialState("qwen", undefined), {
    type: "submit-user",
    id: "u1",
    text: "hi",
  });
  state = chatReducer(state, { type: "turn-end" });
  assert.equal(state.phase, "idle");
});

test("cancel-requested exposes the pending cancellation phase", () => {
  let state = chatReducer(createInitialState("qwen", undefined), {
    type: "submit-user",
    id: "u1",
    text: "hi",
  });
  state = chatReducer(state, { type: "cancel-requested" });
  assert.equal(state.phase, "cancelling");
});

test("createInitialState seeds provided history and thinking level", () => {
  const state = createInitialState("qwen", 200000, {
    history: [{ kind: "user", id: "h-0", text: "hi" }],
    thinkingLevel: "high",
  });
  assert.equal(state.history.length, 1);
  assert.equal(state.status.thinkingLevel, "high");
  assert.equal(state.draft, "");
});

test("createInitialState defaults thinking level to medium and empty draft", () => {
  const state = createInitialState("qwen", undefined);
  assert.equal(state.status.thinkingLevel, "medium");
  assert.equal(state.draft, "");
});

test("thinking changes and notices leave the current draft intact", () => {
  let state = createInitialState("qwen", undefined);
  state = chatReducer(state, { type: "set-draft", value: "/th" });
  assert.equal(state.draft, "/th");
  state = chatReducer(state, { type: "set-thinking", level: "off" });
  assert.equal(state.status.thinkingLevel, "off");
  state = chatReducer(state, {
    type: "commit-history",
    item: { kind: "notice", id: "n1", text: "hi" },
  });
  assert.equal(state.history.at(-1)?.kind, "notice");
  assert.equal(state.draft, "/th");
});

test("set-auto toggles status.autoApprove without touching confirm state", () => {
  let state = createInitialState("qwen", undefined);
  assert.equal(state.status.autoApprove, false);
  state = chatReducer(state, { type: "set-auto", value: true });
  assert.equal(state.status.autoApprove, true);
  assert.equal(state.phase, "idle");
  assert.equal(state.pendingConfirm, undefined);
  state = chatReducer(state, { type: "set-auto", value: false });
  assert.equal(state.status.autoApprove, false);
});

test("user input has an independent phase and only the matching request can clear it", () => {
  type PendingUserInput = Extract<SessionEvent, { readonly type: "user-input-required" }>;
  const requestId = "00000000-0000-4000-8000-000000000185" as PendingUserInput["requestId"];
  const otherRequestId = "00000000-0000-4000-8000-000000000186" as PendingUserInput["requestId"];
  let state = event(createInitialState("qwen", undefined), "input", {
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
    expiresAt: "2099-01-01T00:00:00.000Z",
  });

  assert.equal(state.phase, "user-input");
  assert.equal(state.pendingUserInput?.requestId, requestId);
  assert.equal(state.pendingConfirm, undefined);

  state = event(state, "other", {
    type: "user-input-settled",
    requestId: otherRequestId,
    status: "cancelled",
  });
  assert.equal(state.phase, "user-input");

  state = chatReducer(state, { type: "user-input-resolved", requestId });
  assert.equal(state.phase, "busy");
  assert.equal(state.pendingUserInput, undefined);
});

test("submit-user 携带附件标注时记录到 user 历史项", () => {
  const state = chatReducer(createInitialState("qwen", undefined), {
    type: "submit-user",
    id: "u1",
    text: "看下这张截图",
    attachmentLabels: ["shot.png", "b.jpg"],
  });
  assert.deepEqual(state.history, [
    { kind: "user", id: "u1", text: "看下这张截图", attachmentLabels: ["shot.png", "b.jpg"] },
  ]);
});

const STATE_DIFF = {
  path: "a.txt",
  change: "modify",
  added: 1,
  removed: 1,
  hunks: 1,
  unified: "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n",
  truncated: false,
} as const;

test("tool-result 的 {text, diff} display 让 tool 历史项携带 diff；纯文本 display 不带", () => {
  let state = createInitialState("m", undefined);
  state = event(state, "e1", {
    type: "tool-call",
    toolCallId: "c1",
    agentName: "roll",
    toolName: "edit_file",
    input: { file_path: "a.txt" },
  });
  state = event(state, "e2", {
    type: "tool-result",
    toolCallId: "c1",
    agentName: "roll",
    toolName: "edit_file",
    output: "",
    isError: false,
    display: { text: "已完成", diff: STATE_DIFF },
  });
  const item = state.history.at(-1);
  assert.ok(item?.kind === "tool");
  assert.deepEqual(item.diff, STATE_DIFF);

  let plain = createInitialState("m", undefined);
  plain = event(plain, "e3", {
    type: "tool-call",
    toolCallId: "c2",
    agentName: "roll",
    toolName: "bash",
    input: {},
  });
  plain = event(plain, "e4", {
    type: "tool-result",
    toolCallId: "c2",
    agentName: "roll",
    toolName: "bash",
    output: "ok",
    isError: false,
    display: "ok",
  });
  const plainItem = plain.history.at(-1);
  assert.ok(plainItem?.kind === "tool");
  assert.equal(Object.hasOwn(plainItem, "diff"), false);
});

test("confirmation-required 的 diff 进入 pendingConfirm", () => {
  let state = createInitialState("m", undefined);
  state = event(state, "e1", {
    type: "confirmation-required",
    approvalId: "ap",
    agentName: "roll",
    toolName: "edit_file",
    input: { file_path: "a.txt" },
    diff: STATE_DIFF,
  });
  assert.deepEqual(state.pendingConfirm?.diff, STATE_DIFF);
});

test("set-diff-display 切换会话级 diff 折叠模式，默认 collapsed", () => {
  const state = createInitialState("m", undefined);
  assert.equal(state.diffDisplay, "collapsed");
  const next = chatReducer(state, { type: "set-diff-display", value: "expanded" });
  assert.equal(next.diffDisplay, "expanded");
});

test("set-model updates the status model and context window", () => {
  const state = createInitialState("qwen3.8-max", 100);
  const next = chatReducer(state, {
    type: "set-model",
    model: "gemini-3.8-flash",
    contextWindow: 200,
  });
  assert.equal(next.status.model, "gemini-3.8-flash");
  assert.equal(next.status.contextWindow, 200);
  const cleared = chatReducer(next, {
    type: "set-model",
    model: "custom",
    contextWindow: undefined,
  });
  assert.equal(cleared.status.contextWindow, undefined);
});

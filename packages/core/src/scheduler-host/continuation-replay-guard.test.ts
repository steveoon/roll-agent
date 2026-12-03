import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ConfigurableToolPolicy,
  UnattendedToolPolicy,
  type AgentSession,
  type SessionEvent,
  type ThreadSnapshot,
} from "@roll-agent/runtime";
import { formatApprovalBlock, serializeApproval } from "../cli/commands/schedule-command-utils.ts";
import { runJsonTurn, type JsonTurnConfirmationEvent } from "../runtime-host/json-turn.ts";
import {
  CONTINUATION_REPLAY_DENIED_REASON,
  ContinuationReplayGuardPolicy,
  collectCompletedActionFingerprints,
} from "./continuation-replay-guard.ts";

test("ContinuationReplayGuardPolicy 拦截已完成非只读动作（含跨 shell 工具/省略默认值），放行只读与全新写动作", () => {
  const workdir = mkdtempSync(join(tmpdir(), "roll-replay-guard-"));
  try {
    const snapshot: ThreadSnapshot = {
      capturedAt: "2026-12-03T00:00:00.000Z",
      thread: {
        id: "thr-1",
        title: undefined,
        model: undefined,
        origin: { kind: "interactive" },
        createdAt: "2026-12-03T00:00:00.000Z",
        updatedAt: "2026-12-03T00:00:00.000Z",
      },
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "tc-a",
              toolName: "roll__bash",
              input: { command: "printf A >> counter.log" },
            },
            {
              type: "tool-call",
              toolCallId: "tc-write",
              toolName: "roll__write_file",
              input: { path: "note.txt", content: "hello" },
            },
          ],
        },
      ],
      transcript: [],
      transcriptCompleteness: "complete",
      checkpoints: [],
      toolExecutions: [
        {
          version: 1,
          sequence: 0,
          id: "01960000-0000-7000-8000-000000000001" as never,
          toolCallId: "tc-a",
          agentName: "roll",
          toolName: "bash",
          createdAt: "2026-12-03T00:00:00.000Z",
          input: { version: 1, encoding: "json", value: { command: "printf A >> counter.log" } },
          raw: { version: 1, encoding: "json", value: {} },
          model: { type: "text", value: "ok" },
          display: { version: 1, encoding: "json", value: "ok" },
          outcome: { kind: "success" },
        },
        {
          version: 1,
          sequence: 1,
          id: "01960000-0000-7000-8000-000000000002" as never,
          toolCallId: "tc-write",
          agentName: "roll",
          toolName: "write_file",
          createdAt: "2026-12-03T00:00:00.000Z",
          input: {
            version: 1,
            encoding: "json",
            value: { path: "note.txt", content: "hello" },
          },
          raw: { version: 1, encoding: "json", value: {} },
          model: { type: "text", value: "ok" },
          display: { version: 1, encoding: "json", value: "ok" },
          outcome: { kind: "success" },
        },
      ],
      toolExecutionCoverage: [],
      nextToolExecutionSequence: 2,
    };

    const fingerprints = collectCompletedActionFingerprints({
      snapshot,
      approvedAction: {
        agentName: "roll",
        toolName: "bash",
        input: { command: "rm -f step-b.tmp", workdir, timeout_ms: 10_000 },
      },
      baseCwd: workdir,
    });
    const unattended = new UnattendedToolPolicy(
      new ConfigurableToolPolicy({ defaultMode: "auto" }),
    );
    const guard = new ContinuationReplayGuardPolicy(unattended, fingerprints, workdir);

    // 1. 重放 A（补齐了 workdir/timeout_ms，甚至换用 exec_command）直接被 deny 且不进 deniedConfirmations
    const replayA = guard.check({
      agentName: "roll",
      toolName: "bash",
      input: { command: "printf A >> counter.log", workdir, timeout_ms: 10_000 },
      annotations: { readOnlyHint: false },
    });
    assert.equal(replayA.action, "deny");
    assert.equal(replayA.reason, CONTINUATION_REPLAY_DENIED_REASON);

    const replayAViaExec = guard.check({
      agentName: "roll",
      toolName: "exec_command",
      input: { command: "printf A >> counter.log", workdir, yield_time_ms: 250 },
      annotations: { readOnlyHint: false },
    });
    assert.equal(replayAViaExec.action, "deny");

    // 2. 重放相对/绝对路径等价的 write_file 被 deny
    const replayWrite = guard.check({
      agentName: "roll",
      toolName: "write_file",
      input: { path: join(workdir, "note.txt"), content: "hello", explanation: "再写一次" },
      annotations: { readOnlyHint: false },
    });
    assert.equal(replayWrite.action, "deny");

    // 3. 重放刚刚执行过的 B（即使原本需要 confirm）被直接 deny，绝不污染 deniedConfirmations
    const replayB = guard.check({
      agentName: "roll",
      toolName: "bash",
      input: { command: "rm -f step-b.tmp", workdir },
      annotations: { destructiveHint: true, readOnlyHint: false },
    });
    assert.equal(replayB.action, "deny");
    assert.equal(unattended.deniedConfirmations.length, 0);

    // 4. 只读查询放行
    const readCheck = guard.check({
      agentName: "roll",
      toolName: "bash",
      input: { command: "printf A >> counter.log", workdir },
      annotations: { readOnlyHint: true },
    });
    assert.equal(readCheck.action, "allow");

    // 5. 全新危险操作 C 透传给 UnattendedToolPolicy 并正常进入 deniedConfirmations
    const newC = guard.check({
      agentName: "roll",
      toolName: "bash",
      input: { command: "rm -f step-c.tmp", workdir },
      annotations: { destructiveHint: true, readOnlyHint: false },
    });
    assert.equal(newC.action, "deny");
    assert.equal(unattended.deniedConfirmations.length, 1);
    assert.equal(unattended.deniedConfirmations[0]?.input.command, "rm -f step-c.tmp");

    // 6. 多条历史已批准动作（B + C）与 file_path 相对/绝对路径等价均被统一拦截
    const multiFingerprints = collectCompletedActionFingerprints({
      snapshot,
      approvedActions: [
        {
          agentName: "roll",
          toolName: "bash",
          input: { command: "rm -f step-b.tmp", workdir },
        },
        {
          agentName: "roll",
          toolName: "edit_file",
          input: {
            file_path: "config.txt",
            edits: [{ old_string: "a", new_string: "b" }],
          },
        },
      ],
      baseCwd: workdir,
    });
    const multiUnattended = new UnattendedToolPolicy(
      new ConfigurableToolPolicy({ defaultMode: "guarded" }),
    );
    const multiGuard = new ContinuationReplayGuardPolicy(
      multiUnattended,
      multiFingerprints,
      workdir,
    );
    const replayPriorB = multiGuard.check({
      agentName: "roll",
      toolName: "bash",
      input: { command: "rm -f step-b.tmp", workdir },
      annotations: { destructiveHint: true, readOnlyHint: false },
    });
    assert.equal(replayPriorB.action, "deny");
    assert.equal(replayPriorB.reason, CONTINUATION_REPLAY_DENIED_REASON);

    const replayEditAbs = multiGuard.check({
      agentName: "roll",
      toolName: "edit_file",
      input: {
        file_path: join(workdir, "config.txt"),
        edits: [{ old_string: "a", new_string: "b" }],
      },
      annotations: {},
    });
    assert.equal(replayEditAbs.action, "deny");
    assert.equal(replayEditAbs.reason, CONTINUATION_REPLAY_DENIED_REASON);
    assert.equal(multiUnattended.deniedConfirmations.length, 0);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("runJsonTurn 保持公开 pendingActions 不泄露原始 input，同时允许内部回调采集完整参数", async () => {
  const events: SessionEvent[] = [
    {
      type: "confirmation-required",
      approvalId: "ap-1",
      agentName: "calendar",
      toolName: "create_event",
      input: {
        title: "季度复盘",
        attendees: ["alice@example.com", "bob@example.com"],
        secretToken: "super-secret-token",
      },
      reason: "外部写操作需要确认",
    },
  ];
  const fakeSession = {
    id: "sess-json-1",
    async *send() {
      for (const event of events) {
        yield event;
      }
    },
    reject() {
      return true;
    },
    cancel() {
      return false;
    },
    getContextWindow() {
      return undefined;
    },
  } as unknown as AgentSession;

  const captured: JsonTurnConfirmationEvent[] = [];
  const result = await runJsonTurn(fakeSession, "创建会议", undefined, {
    onConfirmationRequired: (event) => captured.push(event),
  });
  assert.equal(result.status, "needs_confirmation");
  if (result.status === "needs_confirmation") {
    assert.deepEqual(result.pendingActions, [
      {
        summary: "calendar.create_event",
        agentName: "calendar",
        toolName: "create_event",
      },
    ]);
    const jsonOutput = JSON.stringify(result);
    assert.doesNotMatch(jsonOutput, /super-secret-token/u);
    assert.doesNotMatch(jsonOutput, /alice@example\.com/u);
  }
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0]?.input.attendees, ["alice@example.com", "bob@example.com"]);
});

test("formatApprovalBlock 在 includeInput=true 时展示完整参数预览并清理控制字符", () => {
  const now = 1_770_000_000_000;
  const serialized = serializeApproval({
    id: "apr_cal_1",
    scheduleId: "sch_cal",
    scheduleName: "自动邀约",
    invocationId: "inv_cal",
    attempt: 1,
    actionIndex: 0,
    threadId: "thr_cal",
    threadsDir: "/tmp/threads",
    cwd: "/workspace/cal",
    agentName: "calendar",
    toolName: "create_event",
    summary: "calendar.create_event (title, attendees)",
    inputJson: JSON.stringify({
      title: "架构评审",
      attendees: ["alice@example.com", "bob@example.com"],
    }),
    inputHash: "h1",
    reason: "写操作需要确认",
    replayable: true,
    nonReplayableReason: undefined,
    decision: "pending",
    decidedAtMs: undefined,
    decisionNote: undefined,
    executionStatus: "not_started",
    executor: undefined,
    executionStartedAtMs: undefined,
    executionFinishedAtMs: undefined,
    executionExitCode: undefined,
    executionOutputExcerpt: undefined,
    executionError: undefined,
    continuationStatus: "not_started",
    continuationThreadId: undefined,
    continuationOutputExcerpt: undefined,
    continuationError: undefined,
    notifiedAtMs: undefined,
    createdAtMs: now,
    expiresAtMs: now + 86_400_000,
    updatedAtMs: now,
  });

  const compact = formatApprovalBlock(serialized);
  assert.doesNotMatch(compact, /alice@example\.com/u);

  const preview = formatApprovalBlock(serialized, { includeInput: true });
  assert.match(preview, /参数（原样）：/u);
  assert.match(preview, /"title": "架构评审"/u);
  assert.match(preview, /"alice@example\.com"/u);
  assert.equal(preview.includes("\u001b["), false);
});

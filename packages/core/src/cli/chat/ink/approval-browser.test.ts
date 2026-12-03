import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createElement as h } from "react";
import { render } from "ink-testing-library";
import {
  REJECT_APPROVAL_OUTCOMES,
  type AgentSession,
  type ScheduleApprovalRecord,
} from "@roll-agent/runtime";
import { EXECUTE_APPROVAL_OUTCOMES } from "../../../scheduler-host/execute-approval.ts";
import type { ScheduleApprovalPort } from "../approval-browser.ts";
import { ChatApp } from "./app.ts";

async function waitFor(check: () => void, timeoutMs = 2500): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() > end) throw error;
      await delay(10);
    }
  }
}

function sessionFixture(
  id: string,
  text: string,
): { session: AgentSession; sent: string[]; closed: () => boolean } {
  const sent: string[] = [];
  let closed = false;
  return {
    sent,
    closed: () => closed,
    session: {
      id,
      getMessages: () => [{ role: "user", content: text }],
      getSkillSummaries: () => [],
      getContextWindow: () => undefined,
      setUserInputAvailable: () => {},
      send: (message: string) => {
        sent.push(message);
        return (async function* () {})();
      },
      close: async () => {
        closed = true;
      },
      cancel: () => false,
    } as unknown as AgentSession,
  };
}

function approvalFixture(overrides: Partial<ScheduleApprovalRecord> = {}): ScheduleApprovalRecord {
  const now = 1_770_000_000_000;
  return {
    id: "apr_ink_1",
    scheduleId: "sch_1",
    scheduleName: "夜间清理任务",
    invocationId: "inv_1",
    attempt: 1,
    actionIndex: 0,
    threadId: "thr_1",
    threadsDir: "/tmp/threads",
    cwd: "/workspace/app",
    agentName: "roll",
    toolName: "bash",
    summary: "roll.bash: rm -rf tmp-cache",
    inputJson: JSON.stringify({ command: "rm -rf tmp-cache", workdir: "/workspace/app" }),
    inputHash: "hash1",
    reason: "命令具有破坏性",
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
    ...overrides,
  };
}

test("ChatApp 启动展示待确认提醒与状态栏徽标，支持 /approvals 放行二次确认并实时更新计数", async () => {
  const primary = sessionFixture("chat-main", "原聊天消息");
  const secondary = sessionFixture("chat-other", "另一个会话");
  const pendingItem = approvalFixture({ id: "apr_ink_1" });
  const historyItem = approvalFixture({
    id: "apr_hist_1",
    scheduleName: "历史归档任务",
    decision: "rejected",
    continuationStatus: "skipped",
  });

  let pendingRecords: ScheduleApprovalRecord[] = [pendingItem];
  let allRecords: ScheduleApprovalRecord[] = [pendingItem, historyItem];
  const approveCalls: Array<{ id: string; skipContinuation?: boolean }> = [];

  const port: ScheduleApprovalPort = {
    async countActionable() {
      return {
        pendingCount: pendingRecords.length,
        uncertainCount: 0,
        previewItems: pendingRecords,
      };
    },
    async list(options) {
      return options?.includeHistory === true ? allRecords : pendingRecords;
    },
    async approve(id, options) {
      approveCalls.push({
        id,
        ...(options?.skipContinuation === undefined
          ? {}
          : { skipContinuation: options.skipContinuation }),
      });
      const done = approvalFixture({
        ...pendingItem,
        id,
        decision: "approved",
        executionStatus: "succeeded",
        executionExitCode: 0,
        executionOutputExcerpt: "cleaned tmp-cache",
        continuationStatus: "completed",
        continuationOutputExcerpt: "清理已完成并校验通过",
        updatedAtMs: pendingItem.updatedAtMs + 500,
      });
      pendingRecords = [];
      allRecords = [done, historyItem];
      return {
        outcome: EXECUTE_APPROVAL_OUTCOMES.completed,
        approval: done,
      };
    },
    async reject(id) {
      return {
        outcome: REJECT_APPROVAL_OUTCOMES.notFound,
        ...(id ? {} : {}),
      };
    },
  };

  const ui = render(
    h(ChatApp, {
      session: primary.session,
      model: "test-model",
      initialHistory: [{ kind: "user", id: "u1", text: "原聊天消息" }],
      onUserSubmit: () => {},
      onExit: () => {},
      sessionSwitching: {
        loadItems: () => [
          { id: primary.session.id, title: "当前会话", meta: "当前", isCurrent: true },
          { id: secondary.session.id, title: "另一个会话", meta: "刚刚" },
        ],
        resume: async (id) => (id === secondary.session.id ? secondary.session : primary.session),
        onRetired: () => {},
      },
      approvalBrowser: port,
    }),
  );

  const key = async (value: string): Promise<void> => {
    ui.stdin.write(value);
    await delay(35);
  };
  const frame = (): string =>
    stripVTControlCharacters(
      ui.frames.findLast((value) => stripVTControlCharacters(value).trim().length > 0) ?? "",
    );

  try {
    // 1. 启动自动显示 warning notice 和状态栏徽标
    await waitFor(() => {
      const text = frame();
      assert.match(text, /定时任务有 1 项待确认操作/);
      assert.match(text, /夜间清理任务 · roll\.bash/);
      assert.match(text, /1 待确认/);
    });

    // 2. 切换会话后不重复刷出启动提醒
    await key("/resume");
    await key("\r");
    await waitFor(() => assert.match(frame(), /另一个会话/));
    await key("\x1b[B");
    await key("\r");
    await waitFor(() => assert.match(frame(), /另一个会话/));
    await delay(80);
    assert.doesNotMatch(frame(), /定时任务有 1 项待确认操作/);
    assert.match(frame(), /1 待确认/);

    // 3. 输入 /approvals 打开列表，测试筛选切换与详情放行
    await key("/approvals");
    await key("\r");
    await waitFor(() => assert.match(frame(), /定时任务待确认操作/));
    assert.match(frame(), /\[待确认\] 夜间清理任务/);
    assert.doesNotMatch(frame(), /历史归档任务/);

    await key("a");
    await waitFor(() => assert.match(frame(), /定时任务审批（全部历史）/));
    assert.match(frame(), /历史归档任务/);

    await key("a");
    await waitFor(() => assert.match(frame(), /定时任务待确认操作/));

    // 进入详情页，查看原样参数并测试 Y → Esc 取消不执行
    await key("\r");
    await waitFor(() => assert.match(frame(), /"command": "rm -rf tmp-cache"/));
    await key("y");
    await waitFor(() => assert.match(frame(), /确认在原任务目录精确执行该操作并续跑收尾/));
    await key("\x1b");
    await waitFor(() => assert.match(frame(), /放行并续跑/));
    assert.equal(approveCalls.length, 0);

    // 再次按 Y → Enter 真正执行放行
    await key("y");
    await waitFor(() => assert.match(frame(), /Enter 确认执行/));
    await key("\r");
    await waitFor(() => assert.match(frame(), /操作已确定性执行成功（退出码 0），续跑收尾已完成/));
    assert.deepEqual(approveCalls, [{ id: "apr_ink_1" }]);

    // 返回列表（应为空态），再返回聊天（状态栏待确认徽标应消失）
    await key("\x1b");
    await waitFor(() => assert.match(frame(), /当前没有待确认或待核实的定时任务操作/));
    await key("\x1b");
    await waitFor(() => {
      const text = frame();
      assert.match(text, /另一个会话/);
      assert.doesNotMatch(text, /1 待确认/);
    });
    assert.equal(secondary.closed(), false);
  } finally {
    ui.unmount();
  }
});

test("ChatApp /approvals 对不可重放项仅提供拒绝，并支持 /approvals all 与非法参数提示", async () => {
  const session = sessionFixture("chat-nr", "聊天内容");
  const nonReplayable = approvalFixture({
    id: "apr_nr_1",
    scheduleName: "受限审批任务",
    replayable: false,
    nonReplayableReason: "工具自带一次性确认上下文，不可自动重放",
  });
  let pendingRecords: ScheduleApprovalRecord[] = [nonReplayable];
  let approveCalled = false;
  const rejectedIds: string[] = [];

  const port: ScheduleApprovalPort = {
    async countActionable() {
      return {
        pendingCount: pendingRecords.length,
        uncertainCount: 0,
        previewItems: pendingRecords,
      };
    },
    async list(options) {
      return options?.includeHistory === true ? [nonReplayable] : pendingRecords;
    },
    async approve() {
      approveCalled = true;
      return { outcome: EXECUTE_APPROVAL_OUTCOMES.notReplayable, approval: nonReplayable };
    },
    async reject(id) {
      rejectedIds.push(id);
      const rejected = approvalFixture({
        ...nonReplayable,
        id,
        decision: "rejected",
        continuationStatus: "skipped",
        updatedAtMs: nonReplayable.updatedAtMs + 100,
      });
      pendingRecords = [];
      return { outcome: REJECT_APPROVAL_OUTCOMES.rejected, record: rejected };
    },
  };

  const ui = render(
    h(ChatApp, {
      session: session.session,
      model: "test-model",
      initialHistory: [{ kind: "user", id: "u1", text: "聊天内容" }],
      onUserSubmit: () => {},
      onExit: () => {},
      approvalBrowser: port,
    }),
  );

  const key = async (value: string): Promise<void> => {
    ui.stdin.write(value);
    await delay(35);
  };
  const frame = (): string =>
    stripVTControlCharacters(
      ui.frames.findLast((value) => stripVTControlCharacters(value).trim().length > 0) ?? "",
    );

  try {
    await waitFor(() => assert.match(frame(), /1 待确认/));

    // 非法参数报用法提示
    await key("/approvals bogus");
    await key("\r");
    await waitFor(() => assert.match(frame(), /用法: \/approvals \[all\]/));

    // /approvals all 直接进入历史模式
    await key("/approvals all");
    await key("\r");
    await waitFor(() => assert.match(frame(), /定时任务审批（全部历史）/));

    // 进入不可重放项详情：按 y 无效，按 n + Enter 拒绝成功
    await key("\r");
    await waitFor(() => assert.match(frame(), /拒绝（消除提醒）/));
    assert.doesNotMatch(frame(), /放行并续跑/);
    await key("y");
    await delay(40);
    assert.equal(approveCalled, false);

    await key("n");
    await waitFor(() => assert.match(frame(), /确认拒绝该待确认操作/));
    await key("\r");
    await waitFor(() => assert.match(frame(), /已拒绝待确认操作 apr_nr_1/));
    assert.deepEqual(rejectedIds, ["apr_nr_1"]);

    // 返回聊天后原会话未关闭且状态栏已清空待确认计数
    await key("\x1b");
    await waitFor(() => assert.match(frame(), /定时任务审批（全部历史）/));
    await key("\x1b");
    await waitFor(() => {
      const text = frame();
      assert.match(text, /聊天内容/);
      assert.doesNotMatch(text, /1 待确认/);
    });
    assert.equal(session.closed(), false);
  } finally {
    ui.unmount();
  }
});

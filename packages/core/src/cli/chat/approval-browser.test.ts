import { test } from "node:test";
import assert from "node:assert/strict";
import { REJECT_APPROVAL_OUTCOMES, type ScheduleApprovalRecord } from "@roll-agent/runtime";
import { EXECUTE_APPROVAL_OUTCOMES } from "../../scheduler-host/execute-approval.ts";
import {
  ApprovalBrowserController,
  describeApprovalExecuteResult,
  describeApprovalRejectResult,
  formatApprovalDetailText,
  formatApprovalItemMeta,
  formatApprovalItemTitle,
  formatApprovalRecordStatus,
  formatStartupApprovalNotice,
  type ScheduleApprovalPort,
} from "./approval-browser.ts";

function makeApproval(overrides: Partial<ScheduleApprovalRecord> = {}): ScheduleApprovalRecord {
  const now = 1_770_000_000_000;
  return {
    id: "apr_001",
    scheduleId: "sch_001",
    scheduleName: "每晚日志清理",
    invocationId: "inv_001",
    attempt: 1,
    actionIndex: 0,
    threadId: "thr_001",
    threadsDir: "/tmp/threads",
    cwd: "/workspace/demo",
    agentName: "roll",
    toolName: "bash",
    summary: "roll.bash: rm -rf old.log",
    inputJson: JSON.stringify({ command: "rm -rf old.log", workdir: "/workspace/demo" }),
    inputHash: "abc123",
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

test("formatStartupApprovalNotice 精准汇总 pending/uncertain 且不泄露敏感参数", () => {
  assert.equal(
    formatStartupApprovalNotice({ pendingCount: 0, uncertainCount: 0, previewItems: [] }),
    undefined,
  );

  const secretItem = makeApproval({
    id: "apr_secret",
    scheduleName: "自动发布",
    agentName: "roll",
    toolName: "bash",
    summary: "roll.bash: curl -H 'Authorization: Bearer SUPER_SECRET_TOKEN'",
    inputJson: JSON.stringify({ command: "curl -H 'Authorization: Bearer SUPER_SECRET_TOKEN'" }),
  });
  const secondItem = makeApproval({
    id: "apr_second",
    scheduleName: "数据库清理",
    agentName: "roll",
    toolName: "exec_command",
  });
  const thirdItem = makeApproval({
    id: "apr_third",
    scheduleName: "备份巡检",
  });

  const pendingOnly = formatStartupApprovalNotice({
    pendingCount: 3,
    uncertainCount: 0,
    previewItems: [secretItem, secondItem, thirdItem],
  });
  assert.ok(pendingOnly);
  assert.match(pendingOnly, /3 项待确认操作/);
  assert.match(pendingOnly, /自动发布 · roll\.bash/);
  assert.match(pendingOnly, /数据库清理 · roll\.exec_command/);
  assert.match(pendingOnly, /等/);
  assert.match(pendingOnly, /\/approvals 立即处理/);
  assert.doesNotMatch(pendingOnly, /SUPER_SECRET_TOKEN/);

  const uncertainOnly = formatStartupApprovalNotice({
    pendingCount: 0,
    uncertainCount: 1,
    previewItems: [
      makeApproval({
        decision: "approved",
        executionStatus: "uncertain",
        scheduleName: "夜间同步",
      }),
    ],
  });
  assert.ok(uncertainOnly);
  assert.match(uncertainOnly, /1 项结果待核实/);
  assert.match(uncertainOnly, /\/approvals 查看详情/);

  const mixed = formatStartupApprovalNotice({
    pendingCount: 1,
    uncertainCount: 2,
    previewItems: [secretItem],
  });
  assert.ok(mixed);
  assert.match(mixed, /1 项待确认操作、2 项结果待核实/);
  assert.match(mixed, /\/approvals 立即处理/);
});

test("formatApprovalDetailText 清理控制字符并展示原始参数、不可重放原因与续跑新增项", () => {
  const item = makeApproval({
    summary: "\x1b[31mroll.bash: rm old.log\x1b[0m",
    replayable: false,
    nonReplayableReason: "工具自定义确认包含一次性上下文令牌",
    executionStatus: "uncertain",
    executionError: "执行进程异常退出",
  });
  const followUp = makeApproval({
    id: "apr_next",
    summary: "roll.bash: rm -rf step-c.tmp",
    reason: "危险删除命令",
  });
  const detail = formatApprovalDetailText(item, [followUp]);
  assert.equal(detail.includes("\u001b["), false);
  assert.match(detail, /每晚日志清理 · 待确认/);
  assert.match(detail, /待执行参数（原样）：/);
  assert.match(detail, /"command": "rm -rf old\.log"/);
  assert.match(detail, /不可直接重放：工具自定义确认包含一次性上下文令牌/);
  assert.match(detail, /结果待核实：执行进程异常退出/);
  assert.match(detail, /apr_next · roll\.bash: rm -rf step-c\.tmp/);
});

test("formatApprovalRecordStatus 与列表文案保持本地化且不泄露原始枚举", () => {
  const item = makeApproval({
    decision: "approved",
    executionStatus: "succeeded",
    continuationStatus: "needs_confirmation",
  });
  assert.equal(formatApprovalRecordStatus(item), "已批准 · 已执行成功 · 续跑产生新待确认项");
  const title = formatApprovalItemTitle(item);
  const meta = formatApprovalItemMeta(item);
  assert.match(title, /\[已批准 · 已执行成功 · 续跑产生新待确认项\] 每晚日志清理/);
  assert.match(meta, /apr_001 · 命令具有破坏性/);
  assert.doesNotMatch(`${title} ${meta}`, /\b(?:approved|succeeded|needs_confirmation|null)\b/);
});

test("ApprovalBrowserController 支持筛选切换、放行续跑更新、拒绝、不可重放保护与防退出", async () => {
  const pending = makeApproval({ id: "apr_b", summary: "roll.bash: rm step-b.tmp" });
  const nonReplayable = makeApproval({
    id: "apr_nr",
    summary: "custom.pay",
    replayable: false,
    nonReplayableReason: "一次性令牌不可重放",
  });
  const historyDone = makeApproval({
    id: "apr_old",
    decision: "rejected",
    executionStatus: "not_started",
    continuationStatus: "skipped",
  });
  const followUpC = makeApproval({
    id: "apr_c",
    summary: "roll.bash: rm step-c.tmp",
    reason: "命令具有破坏性",
  });

  let approvedList: ScheduleApprovalRecord[] = [pending, nonReplayable];
  let historyList: ScheduleApprovalRecord[] = [pending, nonReplayable, historyDone];
  let mutatedCount = 0;
  let resolveApproveGate: (() => void) | undefined;
  const approveGate = new Promise<void>((resolve) => {
    resolveApproveGate = resolve;
  });

  const port: ScheduleApprovalPort = {
    async countActionable() {
      return { pendingCount: approvedList.length, uncertainCount: 0, previewItems: approvedList };
    },
    async list(options) {
      return options?.includeHistory === true ? historyList : approvedList;
    },
    async approve(id) {
      await approveGate;
      const updated = makeApproval({
        id,
        decision: "approved",
        executionStatus: "succeeded",
        executionExitCode: 0,
        executionOutputExcerpt: "removed step-b.tmp",
        continuationStatus: "needs_confirmation",
        updatedAtMs: pending.updatedAtMs + 1000,
      });
      approvedList = [followUpC, nonReplayable];
      historyList = [followUpC, nonReplayable, updated, historyDone];
      return {
        outcome: EXECUTE_APPROVAL_OUTCOMES.needsConfirmation,
        approval: updated,
        followUpApprovals: [followUpC],
      };
    },
    async reject(id) {
      const updated = makeApproval({
        ...nonReplayable,
        id,
        decision: "rejected",
        continuationStatus: "skipped",
        updatedAtMs: nonReplayable.updatedAtMs + 1000,
      });
      approvedList = approvedList.filter((item) => item.id !== id);
      historyList = historyList.map((item) => (item.id === id ? updated : item));
      return { outcome: REJECT_APPROVAL_OUTCOMES.rejected, record: updated };
    },
  };

  const controller = new ApprovalBrowserController(port, {
    onMutated: () => {
      mutatedCount += 1;
    },
  });
  await controller.refresh();
  const initialView = controller.getSnapshot().view;
  assert.equal(initialView.kind, "list");
  if (initialView.kind === "list") {
    assert.equal(initialView.items.length, 2);
  }

  await controller.toggleHistory();
  const historyView = controller.getSnapshot().view;
  assert.equal(historyView.kind, "list");
  if (historyView.kind === "list") {
    assert.equal(historyView.includeHistory, true);
    assert.equal(historyView.items.length, 3);
  }
  await controller.toggleHistory();

  // 进入 pending 项并触发放行；执行过程中 back() 应保持阻断
  controller.choose("apr_b");
  const approvePromise = controller.approve();
  assert.equal(controller.getSnapshot().busy, true);
  assert.equal(controller.isMutating(), true);
  assert.equal(controller.back(), true);
  assert.equal(controller.getSnapshot().view.kind, "detail");

  resolveApproveGate?.();
  const result = await approvePromise;
  assert.equal(result?.outcome, EXECUTE_APPROVAL_OUTCOMES.needsConfirmation);
  assert.equal(mutatedCount, 1);
  const afterApprove = controller.getSnapshot();
  assert.equal(afterApprove.view.kind, "detail");
  assert.match(afterApprove.feedback?.text ?? "", /新增 1 项待确认/);

  // 返回列表自动拉取最新数据，应看到新生成的 apr_c
  assert.equal(await controller.backAndRefresh(), true);
  const refreshedList = controller.getSnapshot();
  assert.equal(refreshedList.view.kind, "list");
  if (refreshedList.view.kind === "list") {
    assert.deepEqual(
      refreshedList.view.items.map((item) => item.id),
      ["apr_c", "apr_nr"],
    );
  }

  // 不可重放项不能 approve，但可以 reject
  controller.choose("apr_nr");
  assert.equal(await controller.approve(), undefined);
  const rejectResult = await controller.reject();
  assert.equal(rejectResult?.outcome, REJECT_APPROVAL_OUTCOMES.rejected);
  assert.equal(mutatedCount, 2);
  assert.match(controller.getSnapshot().feedback?.text ?? "", /已拒绝待确认操作 apr_nr/);

  // 返回列表后，根列表再 back() 返回 false 关闭面板
  assert.equal(await controller.backAndRefresh(), true);
  assert.equal(controller.back(), false);
});

test("describeApprovalExecuteResult 与 describeApprovalRejectResult 覆盖常见结果", () => {
  const denied = describeApprovalExecuteResult({
    outcome: EXECUTE_APPROVAL_OUTCOMES.policyDenied,
    approval: makeApproval(),
    error: "当前配置策略显式拒绝",
  });
  assert.equal(denied.tone, "warning");
  assert.match(denied.text, /实时策略复核拒绝执行/);

  const skipped = describeApprovalExecuteResult({
    outcome: EXECUTE_APPROVAL_OUTCOMES.completed,
    approval: makeApproval({
      decision: "approved",
      executionStatus: "succeeded",
      executionExitCode: 0,
      continuationStatus: "skipped",
    }),
  });
  assert.equal(skipped.tone, "info");
  assert.match(skipped.text, /已按要求跳过续跑/);

  const notFound = describeApprovalRejectResult({
    outcome: REJECT_APPROVAL_OUTCOMES.notFound,
  });
  assert.equal(notFound.tone, "warning");
  assert.match(notFound.text, /不存在/);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXECUTOR_LIVENESS,
  REJECT_APPROVAL_OUTCOMES,
  SCHEDULE_APPROVAL_DECISIONS,
  SCHEDULE_APPROVAL_EXECUTION_STATUSES,
  ScheduleStore,
  createIntervalTrigger,
  prepareScheduleApprovalActions,
} from "@roll-agent/runtime";
import { DEFAULT_CONFIG } from "../config/defaults.ts";
import { loadRuntime } from "../runtime-host/engine-factory.ts";
import { createScheduleApprovalPort } from "./schedule-approval-port.ts";

test("createScheduleApprovalPort 在账本不存在时不写文件，存在待确认/待核实记录时精准统计与拒绝", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-approval-port-"));
  try {
    const dataDir = join(dir, "scheduler");
    const dbPath = join(dataDir, "schedules.db");
    const config = {
      ...DEFAULT_CONFIG,
      scheduler: {
        ...DEFAULT_CONFIG.scheduler,
        dataDir,
      },
    };
    const runtime = await loadRuntime();
    const nowMs = Date.now();
    const port = createScheduleApprovalPort({ config, runtime, now: () => nowMs });

    // 1. 数据库不存在时只读返回空，且绝不在磁盘创建数据库文件
    const emptySummary = await port.countActionable();
    assert.equal(emptySummary.pendingCount, 0);
    assert.equal(emptySummary.uncertainCount, 0);
    assert.deepEqual(emptySummary.previewItems, []);
    assert.equal(existsSync(dbPath), false);

    // 2. 写入一条 pending 与一条崩溃变成 uncertain 的审批
    const store = new ScheduleStore(dataDir, {
      executorLiveness: () => EXECUTOR_LIVENESS.dead,
    });
    try {
      store.createSchedule(
        {
          name: "自动清理",
          prompt: "清理临时文件",
          cwd: dir,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
        },
        nowMs,
      );
      const [claimed] = store.claimDue({ workerId: "worker-1", nowMs, limit: 1 });
      assert.ok(claimed);
      store.beginInvocation(claimed.invocation.id, claimed.ownershipToken, nowMs, {
        pid: 123,
        startToken: "tok",
      });
      const prepared = prepareScheduleApprovalActions([
        {
          agentName: "roll",
          toolName: "bash",
          input: { command: "rm a" },
          reason: "危险删除命令",
        },
        {
          agentName: "roll",
          toolName: "bash",
          input: { command: "rm b" },
          reason: "危险删除命令",
        },
      ]);
      store.completeInvocation({
        id: claimed.invocation.id,
        ownershipToken: claimed.ownershipToken,
        status: "needs_confirmation",
        nowMs,
        pendingActions: ["roll.bash: rm a", "roll.bash: rm b"],
        pendingApprovalActions: prepared,
      });
      const approvals = store.listApprovals({ nowMs });
      assert.equal(approvals.length, 2);
      const firstId = approvals[0]!.id;
      const secondId = approvals[1]!.id;

      // 模拟第一条执行中途进程死亡 → reconcile 标记为 uncertain
      store.beginApprovalExecution({
        id: firstId,
        executor: { pid: 999999, startToken: "dead-token" },
        nowMs,
      });
      const reconciled = store.reconcileStaleRunningApprovals(nowMs + 100);
      assert.equal(reconciled.length, 1);
      assert.equal(reconciled[0]?.executionStatus, SCHEDULE_APPROVAL_EXECUTION_STATUSES.uncertain);

      // 3. 验证 port 只读汇总与默认筛选
      const summary = await port.countActionable();
      assert.equal(summary.pendingCount, 1);
      assert.equal(summary.uncertainCount, 1);
      assert.equal(summary.previewItems.length, 2);

      const actionable = await port.list();
      assert.equal(actionable.length, 2);

      // 4. 拒绝剩余 pending 项 → pendingCount 归零，uncertainCount 仍为 1
      const rejected = await port.reject(secondId, "暂不需要");
      assert.equal(rejected.outcome, REJECT_APPROVAL_OUTCOMES.rejected);
      assert.equal(rejected.record.decision, SCHEDULE_APPROVAL_DECISIONS.rejected);

      const afterReject = await port.countActionable();
      assert.equal(afterReject.pendingCount, 0);
      assert.equal(afterReject.uncertainCount, 1);

      const defaultListAfter = await port.list();
      assert.deepEqual(
        defaultListAfter.map((item) => item.id),
        [firstId],
      );
      const fullListAfter = await port.list({ includeHistory: true });
      assert.equal(fullListAfter.length, 2);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

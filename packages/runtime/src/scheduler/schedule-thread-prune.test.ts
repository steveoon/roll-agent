import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ScheduleStore } from "./schedule-store.ts";
import { createIntervalTrigger } from "./trigger.ts";
import { prepareScheduleApprovalActions } from "./approval-utils.ts";

const DAY_MS = 86_400_000;

test("listPrunableThreadReferences 与 removeThreadReferences 遵循时间/条数双重上限并保护活跃运行与未决审批", () => {
  const root = mkdtempSync(join(tmpdir(), "roll-schedule-thread-prune-"));
  const threadsDir = join(root, "threads");
  const store = new ScheduleStore(root);
  try {
    const t0 = Date.parse("2026-09-01T00:00:00.000Z");
    const sched = store.createSchedule(
      {
        name: "巡检任务",
        prompt: "巡检",
        cwd: root,
        trigger: createIntervalTrigger("1h"),
        fireImmediately: true,
      },
      t0,
    );

    const recordCompletedRun = (atMs: number, threadId: string) => {
      const inv = store.enqueueManualInvocation(sched.id, atMs);
      const [claim] = store.claimDue({ workerId: "w1", nowMs: atMs, limit: 1 });
      assert.ok(claim && claim.invocation.id === inv.id);
      store.beginInvocation(inv.id, claim.ownershipToken, atMs + 10);
      store.registerThreadReference(
        {
          invocationId: inv.id,
          expectedAttempt: 1,
          ownershipToken: claim.ownershipToken,
          threadId,
          threadsDir,
        },
        atMs + 10,
      );
      store.completeInvocation({
        id: inv.id,
        ownershipToken: claim.ownershipToken,
        status: "completed",
        threadId,
        threadsDir,
        nowMs: atMs + 20,
      });
      return inv.id;
    };

    // 第 1 条：40 天前完成（超期）
    const oldInvId = recordCompletedRun(t0, "thr-old");
    // 第 2 条：40 天前创建，但带有未过期 pending 审批（必须受保护！）
    const pendingInv = store.enqueueManualInvocation(sched.id, t0 + 1_000);
    const [pendingClaim] = store.claimDue({ workerId: "w1", nowMs: t0 + 1_000, limit: 1 });
    assert.ok(pendingClaim && pendingClaim.invocation.id === pendingInv.id);
    store.beginInvocation(pendingInv.id, pendingClaim.ownershipToken, t0 + 1_010);
    store.registerThreadReference(
      {
        invocationId: pendingInv.id,
        expectedAttempt: 1,
        ownershipToken: pendingClaim.ownershipToken,
        threadId: "thr-pending-approval",
        threadsDir,
      },
      t0 + 1_010,
    );
    store.completeInvocation({
      id: pendingInv.id,
      ownershipToken: pendingClaim.ownershipToken,
      status: "needs_confirmation",
      threadId: "thr-pending-approval",
      threadsDir,
      nowMs: t0 + 1_020,
      pendingActions: ["roll.bash"],
      pendingApprovalActions: prepareScheduleApprovalActions([
        { agentName: "roll", toolName: "bash", input: { command: "rm a" }, reason: "需要确认" },
      ]),
      approvalTtlMs: 60 * DAY_MS,
    });

    // 第 3–5 条：都在近 5 天内完成，但 maxPerSchedule=2 时最老的一条会超条数上限
    const recent1 = recordCompletedRun(t0 + 36 * DAY_MS, "thr-recent-1");
    recordCompletedRun(t0 + 37 * DAY_MS, "thr-recent-2");
    recordCompletedRun(t0 + 38 * DAY_MS, "thr-recent-3");

    // 第 6 条：正在运行中（必须受保护）
    const liveInv = store.enqueueManualInvocation(sched.id, t0 + 39 * DAY_MS);
    const [liveClaim] = store.claimDue({ workerId: "w1", nowMs: t0 + 39 * DAY_MS, limit: 1 });
    assert.ok(liveClaim && liveClaim.invocation.id === liveInv.id);
    store.beginInvocation(liveInv.id, liveClaim.ownershipToken, t0 + 39 * DAY_MS + 10);
    store.registerThreadReference(
      {
        invocationId: liveInv.id,
        expectedAttempt: 1,
        ownershipToken: liveClaim.ownershipToken,
        threadId: "thr-running",
        threadsDir,
      },
      t0 + 39 * DAY_MS + 10,
    );

    const nowMs = t0 + 40 * DAY_MS;
    const prunable = store.listPrunableThreadReferences({
      nowMs,
      maxAgeMs: 30 * DAY_MS,
      maxPerSchedule: 3, // 前 3 为 thr-running、thr-recent-3、thr-recent-2；thr-recent-1 超数量，thr-old 超期，thr-pending-approval 受保护
    });
    assert.deepEqual(prunable.map((item) => item.threadId).sort(), ["thr-old", "thr-recent-1"]);

    // 尝试删除包含受保护项的 key：只会删除真正无保护的两条，活跃项被事务二次保护
    const removed = store.removeThreadReferences(
      [
        { invocationId: oldInvId, attempt: 1 },
        { invocationId: recent1, attempt: 1 },
        { invocationId: pendingInv.id, attempt: 1 },
        { invocationId: liveInv.id, attempt: 1 },
      ],
      nowMs,
    );
    assert.equal(removed, 2);

    const protectedIds = store.listProtectedScheduledThreadIds(nowMs);
    assert.equal(protectedIds.has("thr-old"), false);
    assert.equal(protectedIds.has("thr-recent-1"), false);
    assert.equal(protectedIds.has("thr-pending-approval"), true);
    assert.equal(protectedIds.has("thr-running"), true);
    assert.equal(protectedIds.has("thr-recent-2"), true);
    assert.equal(protectedIds.has("thr-recent-3"), true);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("pruneInvocations 即使条数上限为 1 或超期也绝不删除仍有未决审批的 needs_confirmation 运行记录", () => {
  const root = mkdtempSync(join(tmpdir(), "roll-schedule-inv-approval-guard-"));
  const threadsDir = join(root, "threads");
  const store = new ScheduleStore(root);
  try {
    const t0 = Date.parse("2026-09-01T00:00:00.000Z");
    store.createSchedule(
      {
        name: "审批保护账本清理",
        prompt: "巡检",
        cwd: root,
        trigger: createIntervalTrigger("1h"),
        fireImmediately: true,
      },
      t0,
    );

    // 第 1 轮：停在 needs_confirmation 且带有未过期 pending 审批
    const [claim1] = store.claimDue({ workerId: "w1", nowMs: t0, limit: 1 });
    assert.ok(claim1);
    store.beginInvocation(claim1.invocation.id, claim1.ownershipToken, t0 + 10);
    store.completeInvocation({
      id: claim1.invocation.id,
      ownershipToken: claim1.ownershipToken,
      status: "needs_confirmation",
      threadId: "thr-round-1",
      threadsDir,
      nowMs: t0 + 20,
      pendingActions: ["roll.bash"],
      pendingApprovalActions: prepareScheduleApprovalActions([
        { agentName: "roll", toolName: "bash", input: { command: "rm a" }, reason: "需要确认" },
      ]),
      approvalTtlMs: 60 * DAY_MS,
    });

    // 第 2 轮：较晚完成，第 1 轮在条数上限=1 下排第 2 位
    const [claim2] = store.claimDue({ workerId: "w1", nowMs: t0 + 2 * DAY_MS, limit: 1 });
    assert.ok(claim2);
    store.beginInvocation(claim2.invocation.id, claim2.ownershipToken, t0 + 2 * DAY_MS + 10);
    store.completeInvocation({
      id: claim2.invocation.id,
      ownershipToken: claim2.ownershipToken,
      status: "completed",
      threadId: "thr-round-2",
      threadsDir,
      nowMs: t0 + 2 * DAY_MS + 20,
    });

    // 条数上限=1 且 40 天后执行清理：第 1 轮因存在未过期 pending 审批必须保留
    const pruned = store.pruneInvocations(t0 + 40 * DAY_MS, {
      maxAgeMs: 30 * DAY_MS,
      maxPerSchedule: 1,
    });
    assert.equal(pruned, 1); // 仅第 2 轮（超 30 天）被删，第 1 轮受 pending 审批保护
    assert.ok(store.getInvocation(claim1.invocation.id));
    assert.equal(store.getInvocation(claim2.invocation.id), undefined);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

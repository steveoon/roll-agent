import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DELETE_SCHEDULED_THREAD_OUTCOMES, ThreadStore } from "./thread-store.ts";
import { scheduledThreadOriginSchema } from "./thread-origin.ts";

function makeOrigin(
  ledgerDir: string,
  scheduleId: string,
  invocationId: string,
  attempt: number = 1,
) {
  return scheduledThreadOriginSchema.parse({
    kind: "scheduled",
    scheduleId,
    invocationId,
    attempt,
    name: `任务 ${scheduleId}`,
    cwd: "/workspace/test",
    scheduledFor: "2026-09-01T00:00:00.000Z",
    ledgerDir,
  });
}

test("deleteScheduledThread 仅删除匹配的 scheduled 线程，绝不删 interactive 或占用中会话", () => {
  const root = mkdtempSync(join(tmpdir(), "roll-thread-prune-delete-"));
  const threadsDir = join(root, "threads");
  const ledgerDir = join(root, "scheduler");
  const store = new ThreadStore(threadsDir, {
    ownership: {
      identity: "writer-a",
      owner: { kind: "scheduler", label: "writer-a" },
      probe: () => "alive",
    },
  });
  const peer = new ThreadStore(threadsDir, {
    ownership: {
      identity: "peer-b",
      owner: { kind: "chat", label: "peer-b" },
      probe: () => "alive",
    },
  });
  try {
    const interactiveId = store.createThread({ title: "用户对话" });
    const scheduledId = store.createThread({
      title: "[定时] A",
      origin: makeOrigin(ledgerDir, "sched-a", "inv-1", 1),
    });
    store.appendMessages(scheduledId, [{ role: "user", content: "hello" }]);
    const busyId = store.createThread({
      title: "[定时] B",
      origin: makeOrigin(ledgerDir, "sched-b", "inv-2", 1),
    });
    const forkedDiscussionId = store.forkSnapshot(store.readSnapshot(scheduledId), {
      title: "讨论：A",
    });

    // 交互会话与人工 fork 讨论会话绝不被删除
    assert.equal(
      store.deleteScheduledThread(interactiveId),
      DELETE_SCHEDULED_THREAD_OUTCOMES.skipped,
    );
    assert.equal(
      store.deleteScheduledThread(forkedDiscussionId),
      DELETE_SCHEDULED_THREAD_OUTCOMES.skipped,
    );
    assert.equal(store.hasThread(interactiveId), true);
    assert.equal(store.hasThread(forkedDiscussionId), true);

    // 不存在的线程返回 missing
    assert.equal(
      store.deleteScheduledThread("non-existent"),
      DELETE_SCHEDULED_THREAD_OUTCOMES.missing,
    );

    // 三元组不匹配时跳过
    assert.equal(
      store.deleteScheduledThread(scheduledId, {
        scheduleId: "sched-a",
        invocationId: "inv-other",
        attempt: 1,
      }),
      DELETE_SCHEDULED_THREAD_OUTCOMES.skipped,
    );
    // 三元组全匹配但 ledgerDir 不匹配时同样 fail-closed 跳过（防止备份/迁移账本跨库误删）
    assert.equal(
      store.deleteScheduledThread(scheduledId, {
        scheduleId: "sched-a",
        invocationId: "inv-1",
        attempt: 1,
        ledgerDir: join(root, "other-scheduler"),
      }),
      DELETE_SCHEDULED_THREAD_OUTCOMES.skipped,
    );
    assert.equal(store.hasThread(scheduledId), true);

    // 被其他进程占用时跳过
    const hold = peer.retainSession(busyId);
    try {
      assert.equal(
        store.deleteScheduledThread(busyId, {
          scheduleId: "sched-b",
          invocationId: "inv-2",
          attempt: 1,
        }),
        DELETE_SCHEDULED_THREAD_OUTCOMES.skipped,
      );
      assert.equal(store.hasThread(busyId), true);
    } finally {
      hold?.release();
    }

    // 匹配且空闲的 scheduled 线程级联删除成功
    assert.equal(
      store.deleteScheduledThread(scheduledId, {
        scheduleId: "sched-a",
        invocationId: "inv-1",
        attempt: 1,
      }),
      DELETE_SCHEDULED_THREAD_OUTCOMES.deleted,
    );
    assert.equal(store.hasThread(scheduledId), false);
    assert.equal(store.countMessages(scheduledId), 0);
  } finally {
    peer.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("pruneOrphanScheduledThreads 仅清理同账本超期/超上限孤儿 scheduled 线程，绝不误删旧行或异库线程", () => {
  const root = mkdtempSync(join(tmpdir(), "roll-thread-prune-orphan-"));
  const threadsDir = join(root, "threads");
  const ledgerA = join(root, "scheduler-a");
  const ledgerB = join(root, "scheduler-b");
  let clockMs = Date.parse("2026-09-01T00:00:00.000Z");
  const store = new ThreadStore(threadsDir, { now: () => new Date(clockMs) });
  try {
    // 1. 同账本、已超期的孤儿线程
    const oldOrphan = store.createThread({
      title: "[定时] 旧孤儿",
      origin: makeOrigin(ledgerA, "sched-1", "inv-old", 1),
    });
    // 2. 同账本、未超期但被 excludeThreadIds 保护的线程
    clockMs = Date.parse("2026-09-20T00:00:00.000Z");
    const protectedThread = store.createThread({
      title: "[定时] 受保护",
      origin: makeOrigin(ledgerA, "sched-1", "inv-protected", 1),
    });
    // 3. 同账本、同 schedule 超过 maxPerSchedule=2 的最新 3 条（第 3 老的虽在保留期内但超数量上限）
    clockMs = Date.parse("2026-09-25T00:00:00.000Z");
    const excessCountOrphan = store.createThread({
      title: "[定时] 超条数",
      origin: makeOrigin(ledgerA, "sched-2", "inv-c1", 1),
    });
    clockMs = Date.parse("2026-09-26T00:00:00.000Z");
    const keepC2 = store.createThread({
      title: "[定时] 保留2",
      origin: makeOrigin(ledgerA, "sched-2", "inv-c2", 1),
    });
    clockMs = Date.parse("2026-09-27T00:00:00.000Z");
    const keepC3 = store.createThread({
      title: "[定时] 保留3",
      origin: makeOrigin(ledgerA, "sched-2", "inv-c3", 1),
    });
    // 4. 另一个账本目录的旧 scheduled 线程（不得跨账本误删）
    clockMs = Date.parse("2026-09-01T00:00:00.000Z");
    const otherLedgerThread = store.createThread({
      title: "[定时] 异库",
      origin: makeOrigin(ledgerB, "sched-1", "inv-other-ledger", 1),
    });
    // 5. 普通 interactive 线程和未迁移 origin_json IS NULL 的历史行（不得删）
    const interactiveOld = store.createThread({ title: "老聊天" });
    const legacyNullOrigin = store.createThread({ title: "遗留未迁移" });
    const raw = new DatabaseSync(join(threadsDir, "threads.db"));
    try {
      raw.prepare("UPDATE threads SET origin_json = NULL WHERE id = ?").run(legacyNullOrigin);
    } finally {
      raw.close();
    }

    const result = store.pruneOrphanScheduledThreads({
      ledgerDir: ledgerA,
      cutoffIso: "2026-09-15T00:00:00.000Z",
      maxPerSchedule: 2,
      excludeThreadIds: new Set([protectedThread]),
    });

    assert.deepEqual([...result.deletedIds].sort(), [excessCountOrphan, oldOrphan].sort());
    assert.deepEqual(result.skippedIds, []);
    assert.equal(store.hasThread(oldOrphan), false);
    assert.equal(store.hasThread(excessCountOrphan), false);
    assert.equal(store.hasThread(protectedThread), true);
    assert.equal(store.hasThread(keepC2), true);
    assert.equal(store.hasThread(keepC3), true);
    assert.equal(store.hasThread(otherLedgerThread), true);
    assert.equal(store.hasThread(interactiveOld), true);
    assert.equal(store.hasThread(legacyNullOrigin), true);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("compactIfReclaimable 在空闲时通过维护锁执行 VACUUM 缩容，有活跃会话占用时安全跳过", () => {
  const root = mkdtempSync(join(tmpdir(), "roll-thread-compact-"));
  const threadsDir = join(root, "threads");
  const ledgerDir = join(root, "scheduler");
  const store = new ThreadStore(threadsDir, {
    ownership: {
      identity: "maintenance-owner",
      owner: { kind: "scheduler", label: "maintenance-owner" },
      probe: () => "alive",
    },
  });
  const peer = new ThreadStore(threadsDir, {
    ownership: {
      identity: "chat-peer",
      owner: { kind: "chat", label: "chat-peer" },
      probe: () => "alive",
    },
  });
  try {
    const activeInteractive = store.createThread({ title: "活跃聊天" });
    const bulkPayload = "x".repeat(64_000);
    const createdIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const id = store.createThread({
        title: `[定时] 大载荷 ${String(i)}`,
        origin: makeOrigin(ledgerDir, "sched-bulk", `inv-${String(i)}`, 1),
      });
      store.appendMessages(id, [{ role: "assistant", content: bulkPayload }]);
      createdIds.push(id);
    }
    const peakSize = statSync(join(threadsDir, "threads.db")).size;
    for (const id of createdIds) {
      assert.equal(store.deleteScheduledThread(id), DELETE_SCHEDULED_THREAD_OUTCOMES.deleted);
    }

    // 默认高阈值（8 MiB）下不会触发压缩
    const skippedThreshold = store.compactIfReclaimable();
    assert.equal(skippedThreshold.compacted, false);
    assert.equal(skippedThreshold.skippedBusy, false);
    assert.ok(skippedThreshold.freelistBytes > 0);

    // 有其他进程占着普通聊天会话时，即使 force=true 也安全跳过，不阻塞用户
    const hold = peer.retainSession(activeInteractive);
    try {
      const skippedBusy = store.compactIfReclaimable({ force: true });
      assert.equal(skippedBusy.compacted, false);
      assert.equal(skippedBusy.skippedBusy, true);
    } finally {
      hold?.release();
    }

    // 释放占用后，force=true 成功执行 VACUUM 并真正缩小文件体积
    const compacted = store.compactIfReclaimable({ force: true });
    assert.equal(compacted.compacted, true);
    assert.equal(compacted.skippedBusy, false);
    assert.ok(compacted.reclaimedBytes > 0);
    assert.ok(compacted.afterBytes < compacted.beforeBytes);
    assert.ok(statSync(join(threadsDir, "threads.db")).size < peakSize);
    assert.equal(store.hasThread(activeInteractive), true);
  } finally {
    peer.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

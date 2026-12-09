import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as runtime from "@roll-agent/runtime";
import { ScheduleStore, createIntervalTrigger } from "@roll-agent/runtime";
import { loadConfig } from "../config/loader.ts";
import { SchedulerDaemon } from "./daemon.ts";
import { THREAD_COMPACTION_MODES, pruneScheduledThreads } from "./prune-scheduled-threads.ts";

const DAY_MS = 86_400_000;

function makeScheduledOrigin(input: {
  readonly ledgerDir: string;
  readonly scheduleId: string;
  readonly invocationId: string;
  readonly attempt?: number;
  readonly name: string;
  readonly cwd: string;
  readonly scheduledForMs: number;
}) {
  return runtime.scheduledThreadOriginSchema.parse({
    kind: "scheduled",
    scheduleId: input.scheduleId,
    invocationId: input.invocationId,
    attempt: input.attempt ?? 1,
    name: input.name,
    cwd: input.cwd,
    scheduledFor: new Date(input.scheduledForMs).toISOString(),
    ledgerDir: input.ledgerDir,
  });
}

test("pruneScheduledThreads 跨库清理过期与超上限定时线程、收走孤儿并压缩磁盘，且绝不误删交互会话或活跃运行", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-prune-e2e-")));
  const ledgerDir = join(root, "scheduler");
  const threadsDir = join(root, "threads");
  const missingDir = join(root, "deleted-project-threads");
  const t0 = Date.parse("2026-09-01T00:00:00.000Z");

  let threadClockMs = t0;
  const store = new ScheduleStore(ledgerDir);
  const threadStore = new runtime.ThreadStore(threadsDir, {
    now: () => new Date(threadClockMs),
    ownership: {
      identity: "seed-owner",
      owner: { kind: "scheduler", label: "seed-owner" },
      probe: () => "alive",
    },
  });
  try {
    const sched = store.createSchedule(
      {
        name: "巡检与汇总",
        prompt: "巡检",
        cwd: root,
        trigger: createIntervalTrigger("1h"),
        fireImmediately: true,
      },
      t0,
    );

    const seedRun = (atMs: number, threadId: string, dir: string, payloadBytes = 32_000) => {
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
          threadsDir: dir,
        },
        atMs + 10,
      );
      if (dir === threadsDir) {
        threadClockMs = atMs + 15;
        threadStore.createThread({
          id: threadId,
          title: `[定时] ${sched.name}`,
          origin: makeScheduledOrigin({
            ledgerDir,
            scheduleId: sched.id,
            invocationId: inv.id,
            name: sched.name,
            cwd: root,
            scheduledForMs: atMs,
          }),
        });
        threadStore.appendMessages(threadId, [
          { role: "assistant", content: "A".repeat(payloadBytes) },
        ]);
      }
      store.completeInvocation({
        id: inv.id,
        ownershipToken: claim.ownershipToken,
        status: "completed",
        threadId,
        threadsDir: dir,
        nowMs: atMs + 20,
      });
      return inv.id;
    };

    // 1. 已超期（40 天前）的定时线程 + 指向不存在目录的死引用
    const oldInv = seedRun(t0, "thr-old-1", threadsDir, 128_000);
    const missingDirInv = seedRun(t0 + 1_000, "thr-missing-dir", missingDir, 0);

    // 2. 从旧定时线程人工 fork 的讨论会话 + 普通聊天会话 + 历史旧续跑会话（均必须完好无损！）
    threadClockMs = t0 + 2_000;
    const interactiveChatId = threadStore.createThread({ title: "日常聊天" });
    const forkedDiscussionId = threadStore.forkSnapshot(threadStore.readSnapshot("thr-old-1"), {
      title: "讨论：巡检与汇总",
    });
    const legacyContinuationId = threadStore.forkSnapshot(threadStore.readSnapshot("thr-old-1"), {
      title: "续跑：巡检与汇总",
    });

    // 3. 失去账本引用的孤儿 scheduled 线程（40 天前）
    threadClockMs = t0 + 3_000;
    const orphanId = threadStore.createThread({
      title: "[定时] 孤儿记录",
      origin: makeScheduledOrigin({
        ledgerDir,
        scheduleId: "deleted-schedule",
        invocationId: "inv-orphan",
        name: "已删除任务",
        cwd: root,
        scheduledForMs: t0,
      }),
    });
    threadStore.appendMessages(orphanId, [{ role: "assistant", content: "B".repeat(128_000) }]);

    // 4. 近期 3 条（maxPerSchedule = 2 时最老的 thr-recent-1 会超条数上限）
    seedRun(t0 + 36 * DAY_MS, "thr-recent-1", threadsDir, 64_000);
    seedRun(t0 + 37 * DAY_MS, "thr-recent-2", threadsDir, 4_000);
    seedRun(t0 + 38 * DAY_MS, "thr-recent-3", threadsDir, 4_000);

    // 关闭 seed 写入句柄后再将孤儿线程的 updated_at 还原为 40 天前（appendMessages 默认写系统当前时钟）
    threadStore.close();
    const rawThreadsDb = new DatabaseSync(join(threadsDir, "threads.db"));
    try {
      rawThreadsDb
        .prepare("UPDATE threads SET updated_at = ? WHERE id = ?")
        .run(new Date(t0 + 3_000).toISOString(), orphanId);
    } finally {
      rawThreadsDb.close();
    }
    const sizeBefore = statSync(join(threadsDir, "threads.db")).size;

    const nowMs = t0 + 40 * DAY_MS;
    const result = pruneScheduledThreads({
      store,
      runtime,
      dataDir: ledgerDir,
      extraThreadsDirs: [threadsDir],
      nowMs,
      maxAgeMs: 30 * DAY_MS,
      maxPerSchedule: 2,
      pruneLedgerInvocations: true,
      compactMode: THREAD_COMPACTION_MODES.force,
    });

    assert.equal(result.deletedThreads, 2); // thr-old-1 & thr-recent-1
    assert.equal(result.deletedOrphans, 1); // orphanId
    assert.equal(result.removedReferences, 3); // thr-old-1, thr-missing-dir, thr-recent-1
    assert.equal(result.skippedThreads, 0);
    assert.equal(result.compactedLibraries, 1);
    assert.ok(result.reclaimedBytes > 0);
    assert.ok(statSync(join(threadsDir, "threads.db")).size < sizeBefore);

    // 验证调度历史引用已同步清理
    assert.equal(runtime.readScheduleRun(ledgerDir, oldInv).run, undefined);
    assert.equal(runtime.readScheduleRun(ledgerDir, missingDirInv).run, undefined);

    // 验证线程库状态：仅清理了过期/超上限/孤儿 scheduled 线程，所有交互与保留窗口内线程完好
    const verifyStore = new runtime.ThreadStore(threadsDir, { readOnly: true });
    try {
      assert.equal(verifyStore.hasThread("thr-old-1"), false);
      assert.equal(verifyStore.hasThread("thr-recent-1"), false);
      assert.equal(verifyStore.hasThread(orphanId), false);
      assert.equal(verifyStore.hasThread("thr-recent-2"), true);
      assert.equal(verifyStore.hasThread("thr-recent-3"), true);
      assert.equal(verifyStore.hasThread(interactiveChatId), true);
      assert.equal(verifyStore.hasThread(forkedDiscussionId), true);
      assert.equal(verifyStore.hasThread(legacyContinuationId), true);
    } finally {
      verifyStore.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("SchedulerDaemon.tick 按 threadPruneIntervalMs 节流触发定时线程清理并输出清理日志", () => {
  const root = mkdtempSync(join(tmpdir(), "roll-daemon-thread-prune-"));
  const store = new ScheduleStore(root);
  try {
    let nowMs = 1_000_000;
    const calls: number[] = [];
    const logs: string[] = [];
    const daemon = new SchedulerDaemon({
      store,
      workerId: "w-prune",
      maxConcurrentRuns: 1,
      spawnInvocation: () => {
        throw new Error("unexpected spawn");
      },
      now: () => nowMs,
      threadPruneIntervalMs: 60_000,
      pruneScheduledThreads: (at) => {
        calls.push(at);
        return {
          deletedThreads: 2,
          deletedOrphans: 1,
          removedReferences: 2,
          reclaimedBytes: 2_097_152,
        };
      },
      logger: {
        info: (msg) => logs.push(msg),
        error: (msg) => logs.push(`ERR:${msg}`),
      },
    });

    // 首次 tick 立即执行一次
    daemon.tick();
    assert.deepEqual(calls, [1_000_000]);
    assert.equal(
      logs.some((line) => line.includes("已清理 3 条过期定时会话")),
      true,
    );
    assert.equal(
      logs.some((line) => line.includes("2.00 MB")),
      true,
    );

    // 30 秒后再 tick：仍在节流窗口内，不重复触发
    nowMs += 30_000;
    daemon.tick();
    assert.deepEqual(calls, [1_000_000]);

    // 满 60 秒后再 tick：再次触发
    nowMs += 30_000;
    daemon.tick();
    assert.deepEqual(calls, [1_000_000, 1_060_000]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("配置解析支持 scheduler.retention 且 roll schedule prune --json 命令端到端可用", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-cli-schedule-prune-")));
  const configPath = join(root, "roll.config.yaml");
  const schedulerDir = join(root, "scheduler");
  const threadsDir = join(root, "threads");
  mkdirSync(root, { recursive: true });
  try {
    writeFileSync(
      configPath,
      [
        "llm:",
        "  default-provider: anthropic",
        "  default-model: claude-sonnet-4-6",
        "  providers:",
        "    anthropic:",
        "      api-key: test-key",
        "ask: {}",
        "agents:",
        `  data-dir: ${join(root, "agents")}`,
        "runtime:",
        `  threads-dir: ${threadsDir}`,
        "scheduler:",
        `  data-dir: ${schedulerDir}`,
        "  retention:",
        "    max-age-days: 14",
        "    max-threads-per-schedule: 25",
        "",
      ].join("\n"),
      "utf8",
    );

    const loaded = loadConfig({ configPath });
    assert.equal(loaded.config.scheduler.retention.maxAgeDays, 14);
    assert.equal(loaded.config.scheduler.retention.maxThreadsPerSchedule, 25);

    const cliEntry = resolvePath(import.meta.dirname, "../cli/index.ts");
    // 1. 尚无 schedules.db 时执行 roll schedule prune --json，安全返回全 0 且不创建空库
    const emptyOut = execFileSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--experimental-strip-types",
        "--experimental-sqlite",
        cliEntry,
        "schedule",
        "prune",
        "--config",
        configPath,
        "--json",
      ],
      { encoding: "utf8", env: { ...process.env, HOME: root } },
    );
    const emptyParsed = JSON.parse(emptyOut) as {
      readonly deletedThreads: number;
      readonly retention: { readonly maxAgeDays: number; readonly maxPerSchedule: number };
    };
    assert.equal(emptyParsed.deletedThreads, 0);
    assert.deepEqual(emptyParsed.retention, { maxAgeDays: 14, maxPerSchedule: 25 });

    // 2. 写入一条 45 天前的定时运行与对应定时线程，再通过 CLI 手动清理
    const pastMs = Date.now() - 45 * DAY_MS;
    const scheduleStore = new ScheduleStore(schedulerDir);
    const threadStore = new runtime.ThreadStore(threadsDir, { now: () => new Date(pastMs) });
    try {
      const sched = scheduleStore.createSchedule(
        {
          name: "CLI 清理验证",
          prompt: "test",
          cwd: root,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
        },
        pastMs,
      );
      const [claim] = scheduleStore.claimDue({ workerId: "w1", nowMs: pastMs, limit: 1 });
      assert.ok(claim);
      scheduleStore.beginInvocation(claim.invocation.id, claim.ownershipToken, pastMs + 10);
      scheduleStore.registerThreadReference(
        {
          invocationId: claim.invocation.id,
          expectedAttempt: 1,
          ownershipToken: claim.ownershipToken,
          threadId: "thr-cli-old",
          threadsDir,
        },
        pastMs + 10,
      );
      threadStore.createThread({
        id: "thr-cli-old",
        title: "[定时] CLI 清理验证",
        origin: makeScheduledOrigin({
          ledgerDir: schedulerDir,
          scheduleId: sched.id,
          invocationId: claim.invocation.id,
          name: sched.name,
          cwd: root,
          scheduledForMs: pastMs,
        }),
      });
      threadStore.appendMessages("thr-cli-old", [
        { role: "assistant", content: "Z".repeat(32_000) },
      ]);
      scheduleStore.completeInvocation({
        id: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        status: "completed",
        threadId: "thr-cli-old",
        threadsDir,
        nowMs: pastMs + 20,
      });
    } finally {
      threadStore.close();
      scheduleStore.close();
    }

    const pruneOut = execFileSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--experimental-strip-types",
        "--experimental-sqlite",
        cliEntry,
        "schedule",
        "prune",
        "--config",
        configPath,
        "--json",
      ],
      { encoding: "utf8", env: { ...process.env, HOME: root } },
    );
    const pruneParsed = JSON.parse(pruneOut) as {
      readonly prunedInvocations: number;
      readonly deletedThreads: number;
      readonly removedReferences: number;
      readonly compactedLibraries: number;
    };
    assert.equal(pruneParsed.prunedInvocations, 1);
    assert.equal(pruneParsed.deletedThreads, 1);
    assert.equal(pruneParsed.removedReferences, 1);
    assert.equal(pruneParsed.compactedLibraries, 1);

    const reader = new runtime.ThreadStore(threadsDir, { readOnly: true });
    try {
      assert.equal(reader.hasThread("thr-cli-old"), false);
    } finally {
      reader.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("跨账本 ledgerDir 隔离、--skip-compact 不压缩、忙后空闲自动补压，以及服务模式与配置损坏 fail-closed", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-prune-regressions-")));
  const cliEntry = resolvePath(import.meta.dirname, "../cli/index.ts");
  try {
    // 1. 跨账本隔离：账本 B 持有指向账本 A 所属线程的同名索引，用 B 清理绝不得删除 A 的正文
    const ledgerA = join(root, "ledger-a");
    const ledgerB = join(root, "ledger-b");
    const sharedThreadsDir = join(root, "shared-threads");
    const pastMs = Date.now() - 45 * DAY_MS;
    const storeB = new ScheduleStore(ledgerB);
    const tsShared = new runtime.ThreadStore(sharedThreadsDir, { now: () => new Date(pastMs) });
    try {
      const sched = storeB.createSchedule(
        {
          name: "迁移账本任务",
          prompt: "test",
          cwd: root,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
        },
        pastMs,
      );
      const [claim] = storeB.claimDue({ workerId: "w1", nowMs: pastMs, limit: 1 });
      assert.ok(claim);
      storeB.beginInvocation(claim.invocation.id, claim.ownershipToken, pastMs + 10);
      storeB.registerThreadReference(
        {
          invocationId: claim.invocation.id,
          expectedAttempt: 1,
          ownershipToken: claim.ownershipToken,
          threadId: "thr-owned-by-a",
          threadsDir: sharedThreadsDir,
        },
        pastMs + 10,
      );
      // 正文的 origin.ledgerDir 归属账本 A，尽管三元组与账本 B 的索引完全一致
      tsShared.createThread({
        id: "thr-owned-by-a",
        title: "[定时] A 的正文",
        origin: makeScheduledOrigin({
          ledgerDir: ledgerA,
          scheduleId: sched.id,
          invocationId: claim.invocation.id,
          name: sched.name,
          cwd: root,
          scheduledForMs: pastMs,
        }),
      });
      storeB.completeInvocation({
        id: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        status: "completed",
        threadId: "thr-owned-by-a",
        threadsDir: sharedThreadsDir,
        nowMs: pastMs + 20,
      });
    } finally {
      tsShared.close();
    }
    try {
      const crossRes = pruneScheduledThreads({
        store: storeB,
        runtime,
        dataDir: ledgerB,
        nowMs: Date.now(),
        maxAgeMs: 30 * DAY_MS,
        maxPerSchedule: 100,
        compactMode: THREAD_COMPACTION_MODES.skip,
      });
      assert.equal(crossRes.deletedThreads, 0);
      assert.equal(crossRes.skippedThreads, 1);
      const checkA = new runtime.ThreadStore(sharedThreadsDir, { readOnly: true });
      try {
        assert.equal(checkA.hasThread("thr-owned-by-a"), true);
      } finally {
        checkA.close();
      }
    } finally {
      storeB.close();
    }

    // 2. --skip-compact 大载荷删除时绝不执行 VACUUM；以及忙时跳过压缩后，释放占用在无新删除时自动补压
    const compactRoot = join(root, "compact-case");
    const compactLedger = join(compactRoot, "scheduler");
    const compactThreads = join(compactRoot, "threads");
    const compactConfigPath = join(compactRoot, "roll.config.yaml");
    mkdirSync(compactRoot, { recursive: true });
    writeFileSync(
      compactConfigPath,
      [
        "llm:",
        "  default-provider: anthropic",
        "  default-model: claude-sonnet-4-6",
        "  providers:",
        "    anthropic:",
        "      api-key: test-key",
        "ask: {}",
        "agents:",
        `  data-dir: ${join(compactRoot, "agents")}`,
        "runtime:",
        `  threads-dir: ${compactThreads}`,
        "scheduler:",
        `  data-dir: ${compactLedger}`,
        "",
      ].join("\n"),
      "utf8",
    );
    const compactStore = new ScheduleStore(compactLedger);
    const compactTs = new runtime.ThreadStore(compactThreads, { now: () => new Date(pastMs) });
    let busyInteractiveId = "";
    try {
      busyInteractiveId = compactTs.createThread({ title: "占锁普通对话" });
      const sched = compactStore.createSchedule(
        {
          name: "大载荷定时任务",
          prompt: "test",
          cwd: compactRoot,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
        },
        pastMs,
      );
      const bigText = "M".repeat(9_000_000); // > 8 MiB，确保超过自动压缩阈值
      const [claim] = compactStore.claimDue({ workerId: "w1", nowMs: pastMs, limit: 1 });
      assert.ok(claim);
      compactStore.beginInvocation(claim.invocation.id, claim.ownershipToken, pastMs + 10);
      compactStore.registerThreadReference(
        {
          invocationId: claim.invocation.id,
          expectedAttempt: 1,
          ownershipToken: claim.ownershipToken,
          threadId: "thr-big-1",
          threadsDir: compactThreads,
        },
        pastMs + 10,
      );
      compactTs.createThread({
        id: "thr-big-1",
        title: "[定时] 大载荷",
        origin: makeScheduledOrigin({
          ledgerDir: compactLedger,
          scheduleId: sched.id,
          invocationId: claim.invocation.id,
          name: sched.name,
          cwd: compactRoot,
          scheduledForMs: pastMs,
        }),
      });
      compactTs.appendMessages("thr-big-1", [{ role: "assistant", content: bigText }]);
      compactStore.completeInvocation({
        id: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        status: "completed",
        threadId: "thr-big-1",
        threadsDir: compactThreads,
        nowMs: pastMs + 20,
      });
    } finally {
      compactTs.close();
      compactStore.close();
    }

    const sizeBeforeSkipCompact = statSync(join(compactThreads, "threads.db")).size;
    assert.ok(sizeBeforeSkipCompact > 8_388_608);

    // 2a. --skip-compact：删除大载荷但绝不 VACUUM
    const skipOut = execFileSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--experimental-strip-types",
        "--experimental-sqlite",
        cliEntry,
        "schedule",
        "prune",
        "--config",
        compactConfigPath,
        "--skip-compact",
        "--json",
      ],
      { encoding: "utf8", env: { ...process.env, HOME: compactRoot } },
    );
    const skipParsed = JSON.parse(skipOut) as {
      readonly deletedThreads: number;
      readonly compactedLibraries: number;
      readonly reclaimedBytes: number;
    };
    assert.equal(skipParsed.deletedThreads, 1);
    assert.equal(skipParsed.compactedLibraries, 0);
    assert.equal(skipParsed.reclaimedBytes, 0);
    assert.equal(statSync(join(compactThreads, "threads.db")).size, sizeBeforeSkipCompact);

    // 2b. 自动模式首次巡检遇到活跃聊天占用 → 跳过压缩；释放后第二次巡检无新删除也能自动补压缩容
    const reopenStore = new ScheduleStore(compactLedger);
    const chatPeer = new runtime.ThreadStore(compactThreads, {
      ownership: {
        identity: `chat-${String(process.pid)}`,
        owner: { kind: "chat", label: "chat" },
        probe: () => "alive",
      },
    });
    const hold = chatPeer.retainSession(busyInteractiveId);
    try {
      const busyPass = pruneScheduledThreads({
        store: reopenStore,
        runtime,
        dataDir: compactLedger,
        extraThreadsDirs: [compactThreads],
        nowMs: Date.now(),
        compactMode: THREAD_COMPACTION_MODES.auto,
      });
      assert.equal(busyPass.deletedThreads, 0);
      assert.equal(busyPass.compactedLibraries, 0);
      assert.equal(busyPass.compactSkippedBusyLibraries, 1);
    } finally {
      hold?.release();
      chatPeer.close();
    }
    try {
      const idlePass = pruneScheduledThreads({
        store: reopenStore,
        runtime,
        dataDir: compactLedger,
        extraThreadsDirs: [compactThreads],
        nowMs: Date.now(),
        compactMode: THREAD_COMPACTION_MODES.auto,
      });
      assert.equal(idlePass.deletedThreads, 0);
      assert.equal(idlePass.deletedOrphans, 0);
      assert.equal(idlePass.compactedLibraries, 1);
      assert.ok(idlePass.reclaimedBytes > 8_000_000);
      assert.ok(statSync(join(compactThreads, "threads.db")).size < 1_000_000);
    } finally {
      reopenStore.close();
    }

    // 3. 服务模式参数启动 daemon + 90 天配置：45 天前的运行记录与会话正文必须共同保留
    const svcRoot = join(root, "service-mode");
    const svcLedger = join(svcRoot, "scheduler");
    const svcThreads = join(svcRoot, "threads");
    mkdirSync(svcRoot, { recursive: true });
    writeFileSync(
      join(svcRoot, "roll.config.yaml"),
      [
        "llm:",
        "  default-provider: anthropic",
        "  default-model: claude-sonnet-4-6",
        "  providers:",
        "    anthropic:",
        "      api-key: test-key",
        "ask: {}",
        "agents:",
        `  data-dir: ${join(svcRoot, "agents")}`,
        "runtime:",
        `  threads-dir: ${svcThreads}`,
        "scheduler:",
        `  data-dir: ${svcLedger}`,
        "  retention:",
        "    max-age-days: 90",
        "    max-threads-per-schedule: 100",
        "",
      ].join("\n"),
      "utf8",
    );
    const svcStore = new ScheduleStore(svcLedger);
    const svcTs = new runtime.ThreadStore(svcThreads, { now: () => new Date(pastMs) });
    let svcInvId = "";
    try {
      const sched = svcStore.createSchedule(
        {
          name: "90天保留任务",
          prompt: "test",
          cwd: svcRoot,
          trigger: createIntervalTrigger("365d"),
          fireImmediately: false,
        },
        pastMs,
      );
      const inv = svcStore.enqueueManualInvocation(sched.id, pastMs);
      svcInvId = inv.id;
      const [claim] = svcStore.claimDue({ workerId: "w1", nowMs: pastMs, limit: 1 });
      assert.ok(claim);
      svcStore.beginInvocation(inv.id, claim.ownershipToken, pastMs + 10);
      svcStore.registerThreadReference(
        {
          invocationId: inv.id,
          expectedAttempt: 1,
          ownershipToken: claim.ownershipToken,
          threadId: "thr-45d-keep",
          threadsDir: svcThreads,
        },
        pastMs + 10,
      );
      svcTs.createThread({
        id: "thr-45d-keep",
        title: "[定时] 45天前保留",
        origin: makeScheduledOrigin({
          ledgerDir: svcLedger,
          scheduleId: sched.id,
          invocationId: inv.id,
          name: sched.name,
          cwd: svcRoot,
          scheduledForMs: pastMs,
        }),
      });
      svcStore.completeInvocation({
        id: inv.id,
        ownershipToken: claim.ownershipToken,
        status: "completed",
        threadId: "thr-45d-keep",
        threadsDir: svcThreads,
        nowMs: pastMs + 20,
      });
    } finally {
      svcTs.close();
      svcStore.close();
    }

    // 用服务模式固化参数（--data-dir + --max-concurrent-runs）启动前台 daemon，待首轮 tick 写入 daemon.json 后优雅停止
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          "--experimental-strip-types",
          "--experimental-sqlite",
          cliEntry,
          "schedule",
          "daemon",
          "--foreground",
          "--data-dir",
          svcLedger,
          "--max-concurrent-runs",
          "2",
        ],
        {
          cwd: svcRoot,
          env: { ...process.env, HOME: svcRoot },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const stopTimer = setTimeout(() => {
        child.kill("SIGTERM");
      }, 1_200);
      child.on("error", (err) => {
        clearTimeout(stopTimer);
        reject(err);
      });
      child.on("exit", (code, signal) => {
        clearTimeout(stopTimer);
        if (code === 0 || signal === "SIGTERM") {
          resolve();
        } else {
          reject(new Error(`daemon exited unexpectedly (${String(code)}): ${stderr}`));
        }
      });
    });

    const svcVerifyStore = new ScheduleStore(svcLedger, { readOnly: true });
    const svcVerifyThreads = new runtime.ThreadStore(svcThreads, { readOnly: true });
    try {
      // 45 天前的运行记录与线程正文均按 90 天保留策略完好留存
      assert.ok(svcVerifyStore.getInvocation(svcInvId));
      assert.equal(svcVerifyThreads.hasThread("thr-45d-keep"), true);
    } finally {
      svcVerifyThreads.close();
      svcVerifyStore.close();
    }

    // 4. 配置无法解析时（resolveRetention 返回 undefined），daemon.tick 必须跳过账本与会话清理，绝不降级删数据
    const failClosedStore = new ScheduleStore(svcLedger);
    try {
      let threadPruneCalled = false;
      const failClosedDaemon = new SchedulerDaemon({
        store: failClosedStore,
        workerId: "w-fail-closed",
        maxConcurrentRuns: 1,
        spawnInvocation: () => {
          throw new Error("unexpected spawn");
        },
        now: () => Date.now() + 200 * DAY_MS, // 即便时钟已过 200 天
        resolveRetention: () => undefined,
        pruneScheduledThreads: () => {
          threadPruneCalled = true;
        },
        logger: { info: () => {}, error: () => {} },
      });
      failClosedDaemon.tick();
      assert.equal(threadPruneCalled, false);
      assert.ok(failClosedStore.getInvocation(svcInvId));
    } finally {
      failClosedStore.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

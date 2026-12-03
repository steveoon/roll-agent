import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { ScheduleStore } from "./schedule-store.ts";
import { createIntervalTrigger } from "./trigger.ts";
import { SCHEDULER_SCHEMA_VERSION } from "./database-version.ts";
import {
  prepareScheduleApprovalActions,
  TOOL_REQUESTED_CONFIRMATION_REASON,
} from "./approval-utils.ts";
import {
  BEGIN_APPROVAL_EXECUTION_OUTCOMES,
  COMPLETE_INVOCATION_OUTCOMES,
  EXECUTOR_LIVENESS,
  INVOCATION_STATUSES,
  REJECT_APPROVAL_OUTCOMES,
  SCHEDULE_APPROVAL_CONTINUATION_STATUSES,
  SCHEDULE_APPROVAL_DECISIONS,
  SCHEDULE_APPROVAL_EXECUTION_STATUSES,
} from "./types.ts";
import { ConfigurableToolPolicy } from "../policy/configurable-policy.ts";
import { ConversationEngine } from "../engine/conversation-engine.ts";
import { runtimeSettingsSchema } from "../host-contracts/runtime-settings.ts";

function fakeModel(): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: "test",
    modelId: "test-model",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("doGenerate should not be called in executeApprovedTool unit test");
    },
    doStream: async () => {
      throw new Error("doStream should not be called in executeApprovedTool unit test");
    },
  };
}

test("prepareScheduleApprovalActions 去重并准确区分可重放与不可重放动作", () => {
  const prepared = prepareScheduleApprovalActions([
    {
      agentName: "roll",
      toolName: "bash",
      input: { workdir: "/repo", command: "rm -rf ./tmp-cache" },
      reason: "破坏性操作",
    },
    {
      agentName: "roll",
      toolName: "bash",
      input: { command: "rm -rf ./tmp-cache", workdir: "/repo" },
      reason: "破坏性操作",
    },
    {
      agentName: "browser-use-agent",
      toolName: "click_ref",
      input: { ref: "e12" },
      reason: TOOL_REQUESTED_CONFIRMATION_REASON,
    },
    {
      agentName: "roll",
      toolName: "exec_poll",
      input: { session_id: "s1" },
      reason: "未知操作",
    },
  ]);

  assert.equal(prepared.length, 3);
  assert.equal(prepared[0]?.replayable, true);
  assert.match(prepared[0]?.summary ?? "", /rm -rf \.\/tmp-cache/u);
  assert.equal(prepared[1]?.replayable, false);
  assert.match(prepared[1]?.nonReplayableReason ?? "", /临时执行上下文/u);
  assert.equal(prepared[2]?.replayable, false);
  assert.match(prepared[2]?.nonReplayableReason ?? "", /不支持离线一键重放/u);
});

test("ScheduleStore v11 事务写入审批、CAS 挡双击、崩溃标记 uncertain 且永不自动重试", () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-schedule-approvals-"));
  let alivePid = 99001;
  const store = new ScheduleStore(dir, {
    executorLiveness: (executor) =>
      executor.pid === alivePid ? EXECUTOR_LIVENESS.alive : EXECUTOR_LIVENESS.dead,
  });
  try {
    const schedule = store.createSchedule(
      {
        name: "清理构建缓存",
        prompt: "检查并清理缓存",
        cwd: dir,
        trigger: createIntervalTrigger("1h"),
        fireImmediately: true,
      },
      1_000,
    );
    assert.ok(schedule.id);
    const [claim] = store.claimDue({ workerId: "w1", nowMs: 1_000, limit: 1 });
    assert.ok(claim);
    const began = store.beginInvocation(claim.invocation.id, claim.ownershipToken, 1_100, {
      pid: 12345,
      startToken: "tok-exec",
    });
    assert.ok(began);

    const actions = prepareScheduleApprovalActions([
      {
        agentName: "roll",
        toolName: "bash",
        input: { command: "rm -rf ./dist-old", workdir: dir },
        reason: "破坏性操作",
      },
      {
        agentName: "browser-use-agent",
        toolName: "click_ref",
        input: { ref: "e4" },
        reason: TOOL_REQUESTED_CONFIRMATION_REASON,
      },
    ]);

    const outcome = store.completeInvocation({
      id: claim.invocation.id,
      ownershipToken: claim.ownershipToken,
      status: INVOCATION_STATUSES.needsConfirmation,
      nowMs: 2_000,
      threadId: "thread-run-1",
      threadsDir: dir,
      outputExcerpt: "已发现旧产物，清理命令被拦截",
      pendingActions: ["roll.bash", "browser-use-agent.click_ref"],
      pendingApprovalActions: actions,
    });
    assert.equal(outcome, COMPLETE_INVOCATION_OUTCOMES.written);

    const list = store.listApprovalsByInvocation(
      claim.invocation.id,
      claim.invocation.attempt,
      2_100,
    );
    assert.equal(list.length, 2);
    assert.equal(store.countPendingApprovals(2_100), 2);
    const [bashApproval, browserApproval] = list;
    assert.ok(bashApproval && browserApproval);
    assert.equal(bashApproval.replayable, true);
    assert.equal(browserApproval.replayable, false);

    // 不可重放项拒绝开始一键执行
    const rejectedNonReplayable = store.beginApprovalExecution({
      id: browserApproval.id,
      executor: { pid: alivePid, startToken: "tok-a" },
      nowMs: 2_200,
    });
    assert.equal(rejectedNonReplayable.outcome, BEGIN_APPROVAL_EXECUTION_OUTCOMES.notReplayable);

    // 第一次点击放行成功占位并进入 running
    const started = store.beginApprovalExecution({
      id: bashApproval.id,
      executor: { pid: alivePid, startToken: "tok-approve-1" },
      nowMs: 2_300,
    });
    assert.equal(started.outcome, BEGIN_APPROVAL_EXECUTION_OUTCOMES.started);
    assert.equal(started.record.decision, SCHEDULE_APPROVAL_DECISIONS.approved);
    assert.equal(started.record.executionStatus, SCHEDULE_APPROVAL_EXECUTION_STATUSES.running);

    // 重复双击被 CAS 挡住
    const duplicate = store.beginApprovalExecution({
      id: bashApproval.id,
      executor: { pid: alivePid, startToken: "tok-approve-2" },
      nowMs: 2_301,
    });
    assert.equal(duplicate.outcome, BEGIN_APPROVAL_EXECUTION_OUTCOMES.alreadyDecided);

    // 进程仍存活时巡检保持 running
    assert.equal(store.reconcileStaleRunningApprovals(2_400).length, 0);

    // 模拟中途崩溃：原执行进程退出后，巡检转为 uncertain，绝不自动重试
    alivePid = -1;
    const reconciled = store.reconcileStaleRunningApprovals(2_500);
    assert.equal(reconciled.length, 1);
    assert.equal(reconciled[0]?.id, bashApproval.id);
    assert.equal(reconciled[0]?.executionStatus, SCHEDULE_APPROVAL_EXECUTION_STATUSES.uncertain);
    assert.equal(
      reconciled[0]?.continuationStatus,
      SCHEDULE_APPROVAL_CONTINUATION_STATUSES.skipped,
    );

    // 拒绝第二项
    const rejected = store.rejectApproval({
      id: browserApproval.id,
      note: "无需处理",
      nowMs: 2_600,
    });
    assert.equal(rejected.outcome, REJECT_APPROVAL_OUTCOMES.rejected);
    assert.equal(store.countPendingApprovals(2_600), 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("只读打开 v10 旧账本不升级且安全返回空审批列表，写打开无缝迁移至 v11", () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-schedule-v10-compat-"));
  let store = new ScheduleStore(dir);
  try {
    store.createSchedule({
      name: "legacy",
      prompt: "echo hi",
      cwd: dir,
      trigger: createIntervalTrigger("1h"),
    });
    store.close();

    // 降级为 v10（删除 schedule_approvals 表与对应触发器）
    const raw = new DatabaseSync(join(dir, "schedules.db"));
    for (const r of raw.prepare("SELECT name FROM sqlite_schema WHERE type='trigger'").all()) {
      raw.exec(`DROP TRIGGER ${String(r.name)}`);
    }
    raw.exec("DROP TABLE schedule_approvals; PRAGMA user_version = 10;");
    raw.close();

    const beforeBytes = readFileSync(join(dir, "schedules.db"));
    const reader = new ScheduleStore(dir, { readOnly: true });
    try {
      assert.deepEqual(reader.listApprovals(), []);
      assert.equal(reader.countPendingApprovals(), 0);
      assert.equal(reader.getApproval("apr_missing"), undefined);
    } finally {
      reader.close();
    }
    // 只读打开绝不改写旧库文件
    assert.deepEqual(readFileSync(join(dir, "schedules.db")), beforeBytes);

    // 写打开自动升级到 v11 并可正常读写审批表
    store = new ScheduleStore(dir);
    assert.equal(store.listSchedules().length, 1);
    assert.deepEqual(store.listApprovals(), []);
    store.close();

    const check = new DatabaseSync(join(dir, "schedules.db"), { readOnly: true });
    try {
      const version = check.prepare("PRAGMA user_version").get() as { user_version: number };
      assert.equal(version.user_version, SCHEDULER_SCHEMA_VERSION);
    } finally {
      check.close();
    }
  } finally {
    try {
      store.close();
    } catch {
      /* already closed */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentSession.executeApprovedTool 在指定 workdir 精确执行并遵守显式 deny 红线", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "roll-approved-tool-"));
  const targetFile = join(workdir, "stale.txt");
  writeFileSync(targetFile, "old data", "utf8");
  const previousHome = process.env.HOME;
  process.env.HOME = workdir;

  try {
    // 1. auto 模式下对 rm（dangerous -> confirm）精确批准执行成功
    const allowEngine = new ConversationEngine({
      settings: runtimeSettingsSchema.parse({ instructions: "off", shell: { enabled: true } }),
      provider: "test",
      modelName: "test-model",
      model: fakeModel(),
      workdir,
      policy: new ConfigurableToolPolicy({ defaultMode: "auto" }),
    });
    const session = await allowEngine.createSession();
    try {
      const result = await session.executeApprovedTool({
        agentName: "roll",
        toolName: "bash",
        input: { command: "rm stale.txt", workdir },
      });
      assert.equal(result.status, "succeeded", result.error);
      assert.equal(result.exitCode, 0);
      assert.equal(existsSync(targetFile), false);
    } finally {
      await session.close();
      await allowEngine.dispose();
    }

    // 2. 配置中显式将 roll.bash 设为 deny 时，executeApprovedTool 仍必须拒绝执行
    writeFileSync(targetFile, "must survive", "utf8");
    const denyEngine = new ConversationEngine({
      settings: runtimeSettingsSchema.parse({ instructions: "off", shell: { enabled: true } }),
      provider: "test",
      modelName: "test-model",
      model: fakeModel(),
      workdir,
      policy: new ConfigurableToolPolicy({
        defaultMode: "auto",
        overrides: { "roll.bash": "deny" },
      }),
    });
    const denySession = await denyEngine.createSession();
    try {
      const denied = await denySession.executeApprovedTool({
        agentName: "roll",
        toolName: "bash",
        input: { command: "rm stale.txt", workdir },
      });
      assert.equal(denied.status, "denied");
      assert.equal(existsSync(targetFile), true);
    } finally {
      await denySession.close();
      await denyEngine.dispose();
    }

    // 3. shell 已关闭时拒绝执行
    const disabledEngine = new ConversationEngine({
      settings: runtimeSettingsSchema.parse({ instructions: "off", shell: { enabled: false } }),
      provider: "test",
      modelName: "test-model",
      model: fakeModel(),
      workdir,
      policy: new ConfigurableToolPolicy({ defaultMode: "auto" }),
    });
    const disabledSession = await disabledEngine.createSession();
    try {
      const failed = await disabledSession.executeApprovedTool({
        agentName: "roll",
        toolName: "bash",
        input: { command: "rm stale.txt", workdir },
      });
      assert.equal(failed.status, "failed");
      assert.equal(existsSync(targetFile), true);
    } finally {
      await disabledSession.close();
      await disabledEngine.dispose();
    }

    // 4. 长跑 exec_command（首窗 250ms 返回 running）必须等到真正退出再判成功或失败
    const markerFile = join(workdir, "long-exec-marker.txt");
    const execEngine = new ConversationEngine({
      settings: runtimeSettingsSchema.parse({
        instructions: "off",
        shell: { enabled: true, session: { enabled: true } },
      }),
      provider: "test",
      modelName: "test-model",
      model: fakeModel(),
      workdir,
      policy: new ConfigurableToolPolicy({ defaultMode: "auto" }),
    });
    const execSession = await execEngine.createSession();
    try {
      const okLong = await execSession.executeApprovedTool({
        agentName: "roll",
        toolName: "exec_command",
        input: {
          command: `sleep 0.7 && printf long-ok > "${markerFile}" && echo completed-long`,
          workdir,
          yield_time_ms: 250,
        },
        timeoutMs: 10_000,
      });
      assert.equal(okLong.status, "succeeded", okLong.error);
      assert.equal(okLong.exitCode, 0);
      assert.equal(existsSync(markerFile), true);
      assert.match(okLong.output, /completed-long/u);

      const failLong = await execSession.executeApprovedTool({
        agentName: "roll",
        toolName: "exec_command",
        input: {
          command: "sleep 0.6 && echo delayed-boom >&2 && exit 7",
          workdir,
          yield_time_ms: 250,
        },
        timeoutMs: 10_000,
      });
      assert.equal(failLong.status, "failed");
      assert.equal(failLong.exitCode, 7);
      assert.match(failLong.output, /delayed-boom/u);
    } finally {
      await execSession.close();
      await execEngine.dispose();
    }
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("ScheduleStore.reconcileStaleRunningApprovals 在 B 已成功但续跑中途进程退出时保留成功并标续跑失败", () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-schedule-cont-crash-"));
  let liveness: typeof EXECUTOR_LIVENESS.alive | typeof EXECUTOR_LIVENESS.dead =
    EXECUTOR_LIVENESS.alive;
  const store1 = new ScheduleStore(dir, {
    executorLiveness: () => liveness,
  });
  let approvalId: string;
  try {
    store1.createSchedule(
      {
        name: "续跑崩溃恢复",
        prompt: "删除并汇总",
        cwd: dir,
        trigger: createIntervalTrigger("1h"),
        fireImmediately: true,
      },
      1_000,
    );
    const [claim] = store1.claimDue({ workerId: "w1", nowMs: 1_000, limit: 1 });
    assert.ok(claim);
    store1.beginInvocation(claim.invocation.id, claim.ownershipToken, 1_100, {
      pid: 1001,
      startToken: "exec-1",
    });
    store1.completeInvocation({
      id: claim.invocation.id,
      ownershipToken: claim.ownershipToken,
      status: INVOCATION_STATUSES.needsConfirmation,
      nowMs: 1_200,
      threadId: "thread-1",
      threadsDir: dir,
      pendingActions: ["roll.bash"],
      pendingApprovalActions: prepareScheduleApprovalActions([
        {
          agentName: "roll",
          toolName: "bash",
          input: { command: "rm -f tmp.log", workdir: dir },
          reason: "破坏性操作",
        },
      ]),
    });
    const [pending] = store1.listApprovals({ decision: "pending", nowMs: 1_300 });
    assert.ok(pending);
    approvalId = pending.id;

    const started = store1.beginApprovalExecution({
      id: approvalId,
      executor: { pid: 88_001, startToken: "cont-proc" },
      nowMs: 1_400,
    });
    assert.equal(started.outcome, "started");

    // 动作 B 已成功执行并落账，进入续跑中
    const afterB = store1.finishApprovalExecution({
      id: approvalId,
      status: SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded,
      exitCode: 0,
      outputExcerpt: "removed tmp.log",
      continuationStatus: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running,
      nowMs: 1_500,
    });
    assert.equal(afterB?.executionStatus, SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded);
    assert.equal(afterB?.continuationStatus, SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running);

    // 进程仍存活时不应误判中断
    assert.equal(store1.reconcileStaleRunningApprovals(1_600).length, 0);
  } finally {
    store1.close();
  }

  // 重新打开数据库并模拟进程已 dead
  liveness = EXECUTOR_LIVENESS.dead;
  const store2 = new ScheduleStore(dir, {
    executorLiveness: () => liveness,
  });
  try {
    const recovered = store2.reconcileStaleRunningApprovals(2_000);
    assert.equal(recovered.length, 1);
    const row = recovered[0]!;
    assert.equal(row.id, approvalId);
    assert.equal(row.decision, SCHEDULE_APPROVAL_DECISIONS.approved);
    // 完整保留 B 的成功结果与退出码、输出
    assert.equal(row.executionStatus, SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded);
    assert.equal(row.executionExitCode, 0);
    assert.equal(row.executionOutputExcerpt, "removed tmp.log");
    // 续跑明确收口为失败，不再永远停留在 running
    assert.equal(row.continuationStatus, SCHEDULE_APPROVAL_CONTINUATION_STATUSES.failed);
    assert.match(row.continuationError ?? "", /续跑进程在中途异常退出/u);
  } finally {
    store2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

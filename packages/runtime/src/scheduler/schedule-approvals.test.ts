import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { ScheduleStore } from "./schedule-store.ts";
import { createIntervalTrigger } from "./trigger.ts";
import { SCHEDULER_SCHEMA_VERSION } from "./database-version.ts";
import {
  APPROVAL_PRECONDITION_KINDS,
  parseApprovalPreconditions,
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

test("AgentSession.executeApprovedTool 严格校验文件审批基线：未变则放行、等待期变更或缺少基线均 fail-closed 保留用户内容", async () => {
  const workdir = realpathSync(mkdtempSync(join(tmpdir(), "roll-exec-approved-file-")));
  const targetFile = join(workdir, "config.txt");
  const newFile = join(workdir, "created.txt");
  const sha256 = (text: string) =>
    createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
  writeFileSync(targetFile, "mode=draft\ncount=1\n", "utf8");
  const previousHome = process.env.HOME;
  process.env.HOME = workdir;

  try {
    const guardedEngine = new ConversationEngine({
      settings: runtimeSettingsSchema.parse({ instructions: "off", shell: { enabled: false } }),
      provider: "test",
      modelName: "test-model",
      model: fakeModel(),
      workdir,
      policy: new ConfigurableToolPolicy({ defaultMode: "guarded" }),
    });
    const session = await guardedEngine.createSession();
    try {
      // 1. 缺少基线的旧审批单绝不能在空会话里盲覆盖已有文件
      const withoutBaseline = await session.executeApprovedTool({
        agentName: "roll",
        toolName: "write_file",
        input: {
          file_path: "config.txt",
          content: "mode=clobbered\n",
        },
      });
      assert.equal(withoutBaseline.status, "failed");
      assert.equal(readFileSync(targetFile, "utf8"), "mode=draft\ncount=1\n");

      // 2. 基线匹配时 edit_file 合法放行成功
      const edited = await session.executeApprovedTool({
        agentName: "roll",
        toolName: "edit_file",
        input: {
          file_path: "config.txt",
          edits: [{ old_string: "mode=draft", new_string: "mode=release" }],
        },
        preconditions: {
          kind: APPROVAL_PRECONDITION_KINDS.fileWrite,
          baselineDigest: sha256("mode=draft\ncount=1\n"),
          admittedExternal: false,
          admittedTarget: targetFile,
        },
      });
      assert.equal(edited.status, "succeeded", edited.error);
      assert.equal(readFileSync(targetFile, "utf8"), "mode=release\ncount=1\n");

      // 3. 文件在等待期间被用户追加内容：旧基线覆写被阻止且保留用户改动
      const expectedBeforeUserEdit = sha256("mode=release\ncount=1\n");
      writeFileSync(targetFile, "mode=release\ncount=1\nuser_note=hello\n", "utf8");
      const staleOverwrite = await session.executeApprovedTool({
        agentName: "roll",
        toolName: "write_file",
        input: {
          file_path: "config.txt",
          content: "mode=final\n",
        },
        preconditions: {
          kind: APPROVAL_PRECONDITION_KINDS.fileWrite,
          baselineDigest: expectedBeforeUserEdit,
          admittedExternal: false,
          admittedTarget: targetFile,
        },
      });
      assert.equal(staleOverwrite.status, "failed");
      assert.match(staleOverwrite.error ?? "", /已被修改|不一致/u);
      assert.equal(readFileSync(targetFile, "utf8"), "mode=release\ncount=1\nuser_note=hello\n");

      // 4. 基于最新基线且文件未再变化时，合法覆写成功
      const freshOverwrite = await session.executeApprovedTool({
        agentName: "roll",
        toolName: "write_file",
        input: {
          file_path: "config.txt",
          content: "mode=final\ncount=2\n",
        },
        preconditions: {
          kind: APPROVAL_PRECONDITION_KINDS.fileWrite,
          baselineDigest: sha256("mode=release\ncount=1\nuser_note=hello\n"),
          admittedExternal: false,
          admittedTarget: targetFile,
        },
      });
      assert.equal(freshOverwrite.status, "succeeded", freshOverwrite.error);
      assert.equal(readFileSync(targetFile, "utf8"), "mode=final\ncount=2\n");

      // 5. 新建文件基线（baselineDigest=null）：等待期间被用户抢先创建时必须拒绝覆盖
      writeFileSync(newFile, "user_created=true\n", "utf8");
      const conflictCreate = await session.executeApprovedTool({
        agentName: "roll",
        toolName: "write_file",
        input: {
          file_path: "created.txt",
          content: "ai_created=true\n",
        },
        preconditions: {
          kind: APPROVAL_PRECONDITION_KINDS.fileWrite,
          baselineDigest: null,
          admittedExternal: false,
          admittedTarget: newFile,
        },
      });
      assert.equal(conflictCreate.status, "failed");
      assert.equal(readFileSync(newFile, "utf8"), "user_created=true\n");
    } finally {
      await session.close();
      await guardedEngine.dispose();
    }

    // 6. 显式 deny 时拒绝执行且不改动文件
    const denyEngine = new ConversationEngine({
      settings: runtimeSettingsSchema.parse({ instructions: "off", shell: { enabled: false } }),
      provider: "test",
      modelName: "test-model",
      model: fakeModel(),
      workdir,
      policy: new ConfigurableToolPolicy({
        defaultMode: "guarded",
        overrides: { "roll.edit_file": "deny", "roll.write_file": "deny" },
      }),
    });
    const denySession = await denyEngine.createSession();
    try {
      const deniedEdit = await denySession.executeApprovedTool({
        agentName: "roll",
        toolName: "edit_file",
        input: {
          file_path: "config.txt",
          edits: [{ old_string: "mode=final", new_string: "mode=hacked" }],
        },
        preconditions: {
          kind: APPROVAL_PRECONDITION_KINDS.fileWrite,
          baselineDigest: sha256("mode=final\ncount=2\n"),
          admittedExternal: false,
          admittedTarget: targetFile,
        },
      });
      assert.equal(deniedEdit.status, "denied");
      const deniedWrite = await denySession.executeApprovedTool({
        agentName: "roll",
        toolName: "write_file",
        input: {
          file_path: "config.txt",
          content: "hacked\n",
        },
        preconditions: {
          kind: APPROVAL_PRECONDITION_KINDS.fileWrite,
          baselineDigest: sha256("mode=final\ncount=2\n"),
          admittedExternal: false,
          admittedTarget: targetFile,
        },
      });
      assert.equal(deniedWrite.status, "denied");
      assert.equal(readFileSync(targetFile, "utf8"), "mode=final\ncount=2\n");
    } finally {
      await denySession.close();
      await denyEngine.dispose();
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

test("ScheduleStore 兼容缺 preconditions_json 列的早期 v11 账本：只读返回 undefined，写打开自动补列", () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-v11-preconditions-compat-"));
  const dbPath = join(dir, "schedules.db");
  try {
    // 先创建一个完整的 v11 账本，再把 schedule_approvals 重建为缺少 preconditions_json 的旧列结构
    const bootstrap = new ScheduleStore(dir);
    bootstrap.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TRIGGER IF EXISTS scheduler_writer_schedule_approvals_insert;
      DROP TRIGGER IF EXISTS scheduler_writer_schedule_approvals_update;
      DROP TRIGGER IF EXISTS scheduler_writer_schedule_approvals_delete;
      DROP TABLE schedule_approvals;
      CREATE TABLE schedule_approvals (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        schedule_name TEXT NOT NULL,
        invocation_id TEXT NOT NULL,
        attempt INTEGER NOT NULL CHECK (attempt > 0),
        action_index INTEGER NOT NULL CHECK (action_index >= 0),
        thread_id TEXT,
        threads_dir TEXT,
        cwd TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        summary TEXT NOT NULL,
        input_json TEXT,
        input_hash TEXT NOT NULL,
        reason TEXT,
        replayable INTEGER NOT NULL CHECK (replayable IN (0, 1)),
        non_replayable_reason TEXT,
        decision TEXT NOT NULL CHECK (decision IN ('pending', 'approved', 'rejected', 'expired')),
        decided_at INTEGER,
        decision_note TEXT,
        execution_status TEXT NOT NULL CHECK (execution_status IN ('not_started', 'running', 'succeeded', 'failed', 'uncertain')),
        executor_pid INTEGER,
        executor_start_token TEXT,
        execution_started_at INTEGER,
        execution_finished_at INTEGER,
        execution_exit_code INTEGER,
        execution_output_excerpt TEXT,
        execution_error TEXT,
        continuation_status TEXT NOT NULL CHECK (continuation_status IN ('not_started', 'running', 'completed', 'needs_confirmation', 'failed', 'skipped')),
        continuation_thread_id TEXT,
        continuation_output_excerpt TEXT,
        continuation_error TEXT,
        notified_at INTEGER,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (invocation_id, attempt, action_index)
      );
      INSERT INTO schedule_approvals (
        id, schedule_id, schedule_name, invocation_id, attempt, action_index,
        cwd, agent_name, tool_name, summary, input_json, input_hash, replayable,
        decision, execution_status, continuation_status, created_at, expires_at, updated_at
      ) VALUES (
        'apr_legacy_1', 'sched_1', 'legacy', 'inv_1', 1, 0,
        '/tmp', 'roll', 'write_file', 'roll.write_file: a.txt', '{}', 'hash1', 1,
        'pending', 'not_started', 'not_started', 1000, 999999, 1000
      );
    `);
    raw.close();

    const ro = new ScheduleStore(dir, { readOnly: true });
    try {
      const legacy = ro.getApproval("apr_legacy_1", 2000);
      assert.equal(legacy?.id, "apr_legacy_1");
      assert.equal(legacy?.preconditionsJson, undefined);
      assert.deepEqual(parseApprovalPreconditions(legacy?.preconditionsJson), {
        ok: true,
        preconditions: undefined,
      });
    } finally {
      ro.close();
    }

    const rw = new ScheduleStore(dir);
    try {
      const created = rw.createFollowUpApprovals({
        scheduleId: "sched_1",
        scheduleName: "legacy",
        invocationId: "inv_1",
        attempt: 1,
        cwd: "/tmp",
        actions: prepareScheduleApprovalActions([
          {
            agentName: "roll",
            toolName: "write_file",
            input: { file_path: "b.txt", content: "hi\n" },
            preconditions: {
              kind: APPROVAL_PRECONDITION_KINDS.fileWrite,
              baselineDigest: null,
              admittedExternal: false,
            },
          },
        ]),
        nowMs: 3000,
      });
      assert.equal(created.length, 1);
      const parsed = parseApprovalPreconditions(created[0]?.preconditionsJson);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.ok && parsed.preconditions?.baselineDigest, null);
    } finally {
      rw.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ScheduleStore v11→v12 只读兼容与自动迁移：旧库缺 notify_on_complete 兜底 inherit，写打开无缝迁移并支持任务级覆盖", () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-sched-v11-to-v12-"));
  try {
    const dbPath = join(dir, "schedules.db");
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      PRAGMA user_version = 11;
      CREATE TABLE schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        cwd TEXT NOT NULL,
        trigger_json TEXT NOT NULL,
        status TEXT NOT NULL,
        authority_digest TEXT,
        host_context TEXT,
        max_run_ms INTEGER,
        max_rounds INTEGER,
        rounds_started INTEGER NOT NULL DEFAULT 0,
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE invocations (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        scheduled_for INTEGER NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        executor_pid INTEGER,
        executor_start_token TEXT,
        executor_probed_at INTEGER,
        claimed_by TEXT,
        ownership_token TEXT,
        lease_until INTEGER,
        retry_at INTEGER,
        thread_id TEXT,
        output_excerpt TEXT,
        error TEXT,
        pending_actions_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        tree_tracked_pgids TEXT,
        tree_unsettled INTEGER NOT NULL DEFAULT 0,
        tree_survivor_pids TEXT
      );
      INSERT INTO schedules (
        id, name, prompt, cwd, trigger_json, status, rounds_started, created_at, updated_at
      ) VALUES (
        'sched_v11', '旧版巡检', 'check', '/tmp', '{"kind":"interval","everyMs":60000}', 'active', 1, 1000, 1000
      );
      INSERT INTO invocations (
        id, schedule_id, mode, status, scheduled_for, attempt, max_attempts, created_at
      ) VALUES (
        'inv_v11', 'sched_v11', 'scheduled', 'needs_confirmation', 1000, 1, 3, 1000
      );
    `);
    raw.close();

    // 只读打开 v11 账本不改版本号，且 notifyOnComplete 安全兜底 inherit、旧 invocation 无 roundNumber
    const ro = new ScheduleStore(dir, { readOnly: true });
    try {
      const legacy = ro.getSchedule("sched_v11");
      assert.equal(legacy?.notifyOnComplete, "inherit");
      assert.equal(ro.getInvocation("inv_v11")?.roundNumber, undefined);
    } finally {
      ro.close();
    }
    const checkVersion = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(
      (checkVersion.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      11,
    );
    checkVersion.close();

    // 写打开自动迁移至 v12，支持更新 notifyOnComplete 并补齐 round_number 列（旧行仍为 undefined）
    const rw = new ScheduleStore(dir);
    try {
      assert.equal(rw.getInvocation("inv_v11")?.roundNumber, undefined);
      const updated = rw.setScheduleNotifyOnComplete("sched_v11", "on", 2_000);
      assert.equal(updated?.notifyOnComplete, "on");
      const dupWithDifferentNotify = rw.createScheduleIdempotent(
        {
          name: "旧版巡检",
          prompt: "check",
          cwd: "/tmp",
          trigger: createIntervalTrigger("1m"),
          notifyOnComplete: "off",
        },
        2_500,
      );
      assert.equal(dupWithDifferentNotify.created, true);
      assert.equal(dupWithDifferentNotify.schedule.notifyOnComplete, "off");
    } finally {
      rw.close();
    }
    const migratedVersion = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(
      (migratedVersion.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version,
      SCHEDULER_SCHEMA_VERSION,
    );
    migratedVersion.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ScheduleStore.claimInvocationCompletionNotification 原子 CAS 保证双窗口并发收尾每轮最多一次，且阻止未决项与手动 run-now", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-sched-completion-claim-"));
  const store1 = new ScheduleStore(dir);
  const store2 = new ScheduleStore(dir);
  try {
    const schedule = store1.createSchedule(
      {
        name: "并发双审批收尾",
        prompt: "执行 A 和 B",
        cwd: dir,
        trigger: createIntervalTrigger("1h"),
        fireImmediately: true,
        notifyOnComplete: "on",
      },
      1_000,
    );

    // 1. 自动调度轮次同时产生 A、B 两个待审批项，且 claimDue 持久化 1-based roundNumber
    const [claim] = store1.claimDue({ workerId: "w1", nowMs: 1_000, limit: 1 });
    assert.ok(claim);
    assert.equal(claim.invocation.roundNumber, 1);
    store1.beginInvocation(claim.invocation.id, claim.ownershipToken, 1_010, {
      pid: process.pid,
      startToken: "tok-1",
    });
    store1.completeInvocation({
      id: claim.invocation.id,
      ownershipToken: claim.ownershipToken,
      status: INVOCATION_STATUSES.needsConfirmation,
      nowMs: 1_020,
      threadId: "t-1",
      threadsDir: dir,
      outputExcerpt: "needs approval",
      pendingActions: ["roll.bash", "roll.write_file"],
      pendingApprovalActions: prepareScheduleApprovalActions([
        { agentName: "roll", toolName: "bash", input: { command: "echo a" }, reason: "cmd" },
        {
          agentName: "roll",
          toolName: "write_file",
          input: { file_path: "a.txt", content: "hi" },
          reason: "write",
        },
      ]),
    });
    const approvals = store1.listApprovalsByInvocation(claim.invocation.id, 1, 1_025);
    assert.equal(approvals.length, 2);
    const [a, b] = approvals;
    assert.ok(a && b);

    // 窗口 1 完成 A 并续跑成功，但 B 仍在 pending：不能认领完成通知
    store1.beginApprovalExecution({
      id: a.id,
      executor: { pid: process.pid, startToken: "tok-a" },
      nowMs: 1_030,
    });
    store1.finishApprovalExecution({
      id: a.id,
      status: SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded,
      continuationStatus: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running,
      nowMs: 1_040,
    });
    store1.finishApprovalContinuation({
      id: a.id,
      status: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.completed,
      threadId: "t-cont-a",
      nowMs: 1_050,
    });
    assert.equal(
      store1.claimInvocationCompletionNotification(claim.invocation.id, 1, 1_050),
      false,
    );

    // 窗口 2 批准并完成 B；此时两个连接并发尝试认领同一轮的完成通知，必须严格有且仅有 1 个成功
    store2.beginApprovalExecution({
      id: b.id,
      executor: { pid: process.pid, startToken: "tok-b" },
      nowMs: 1_060,
    });
    store2.finishApprovalExecution({
      id: b.id,
      status: SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded,
      continuationStatus: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running,
      nowMs: 1_070,
    });
    store2.finishApprovalContinuation({
      id: b.id,
      status: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.completed,
      threadId: "t-cont-b",
      nowMs: 1_080,
    });
    const [win1, win2] = await Promise.all([
      Promise.resolve().then(() =>
        store1.claimInvocationCompletionNotification(claim.invocation.id, 1, 1_081),
      ),
      Promise.resolve().then(() =>
        store2.claimInvocationCompletionNotification(claim.invocation.id, 1, 1_081),
      ),
    ]);
    assert.equal(Number(win1) + Number(win2), 1);
    assert.equal(
      store1.claimInvocationCompletionNotification(claim.invocation.id, 1, 1_082),
      false,
    );

    // 2. 手动 run-now 无 roundNumber 且即使成功完成也绝不能认领完成通知
    const manual = store1.enqueueManualInvocation(schedule.id, 2_000);
    assert.equal(manual.roundNumber, undefined);
    const [manualClaim] = store1.claimDue({ workerId: "w1", nowMs: 2_001, limit: 1 });
    assert.ok(manualClaim);
    assert.equal(manualClaim.invocation.roundNumber, undefined);
    store1.beginInvocation(manual.id, manualClaim.ownershipToken, 2_002, {
      pid: process.pid,
      startToken: "tok-m",
    });
    store1.completeInvocation({
      id: manual.id,
      ownershipToken: manualClaim.ownershipToken,
      status: INVOCATION_STATUSES.completed,
      nowMs: 2_010,
      threadId: "t-manual",
      outputExcerpt: "manual done",
    });
    assert.equal(store1.claimInvocationCompletionNotification(manual.id, 1, 2_010), false);
  } finally {
    store1.close();
    store2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ScheduleStore.claimInvocationCompletionNotification 对部分拒绝/过期/失败/跳过顺序无关地拦截，且保留 A→C 连续放行与多轮 roundNumber", () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-sched-completion-partial-"));
  const store = new ScheduleStore(dir);
  try {
    const createTwoApprovalRound = (name: string, startMs: number) => {
      const sched = store.createSchedule(
        {
          name,
          prompt: "执行两项写文件",
          cwd: dir,
          trigger: createIntervalTrigger("1m"),
          maxRounds: 2,
          fireImmediately: true,
          notifyOnComplete: "on",
        },
        startMs,
      );
      const [claim] = store.claimDue({ workerId: "w1", nowMs: startMs, limit: 1 });
      assert.ok(claim);
      store.beginInvocation(claim.invocation.id, claim.ownershipToken, startMs + 10, {
        pid: process.pid,
        startToken: `tok-${name}`,
      });
      store.completeInvocation({
        id: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        status: INVOCATION_STATUSES.needsConfirmation,
        nowMs: startMs + 20,
        threadId: `t-${name}`,
        threadsDir: dir,
        outputExcerpt: "wait",
        pendingActions: ["roll.write_file", "roll.write_file"],
        pendingApprovalActions: prepareScheduleApprovalActions([
          {
            agentName: "roll",
            toolName: "write_file",
            input: { file_path: `${name}-a.txt`, content: "a" },
            reason: "配置要求确认",
          },
          {
            agentName: "roll",
            toolName: "write_file",
            input: { file_path: `${name}-b.txt`, content: "b" },
            reason: "配置要求确认",
          },
        ]),
        approvalTtlMs: 1_000,
      });
      const approvals = store.listApprovalsByInvocation(claim.invocation.id, 1, startMs + 25);
      assert.equal(approvals.length, 2);
      return { sched, claim, a: approvals[0]!, b: approvals[1]! };
    };

    const completeApproval = (
      id: string,
      nowMs: number,
      status: "completed" | "needs_confirmation" | "skipped" | "failed" = "completed",
    ) => {
      store.beginApprovalExecution({
        id,
        executor: { pid: process.pid, startToken: `exec-${id}` },
        nowMs,
      });
      store.finishApprovalExecution({
        id,
        status: SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded,
        continuationStatus:
          status === "skipped"
            ? SCHEDULE_APPROVAL_CONTINUATION_STATUSES.skipped
            : SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running,
        nowMs: nowMs + 10,
      });
      if (status !== "skipped") {
        store.finishApprovalContinuation({
          id,
          status,
          threadId: `cont-${id}`,
          nowMs: nowMs + 20,
        });
      }
    };

    // 1. 先拒 A 再批 B：不得认领整轮完成
    const rejectFirst = createTwoApprovalRound("reject-first", 10_000);
    store.rejectApproval({ id: rejectFirst.a.id, note: "不需要 A", nowMs: 10_050 });
    completeApproval(rejectFirst.b.id, 10_060, "completed");
    assert.equal(
      store.claimInvocationCompletionNotification(rejectFirst.claim.invocation.id, 1, 10_100),
      false,
    );

    // 2. 先批 B 再拒 A：最终账本相同，同样不得认领整轮完成
    const approveFirst = createTwoApprovalRound("approve-first", 20_000);
    completeApproval(approveFirst.b.id, 20_050, "completed");
    assert.equal(
      store.claimInvocationCompletionNotification(approveFirst.claim.invocation.id, 1, 20_080),
      false,
    );
    store.rejectApproval({ id: approveFirst.a.id, note: "不需要 A", nowMs: 20_090 });
    assert.equal(
      store.claimInvocationCompletionNotification(approveFirst.claim.invocation.id, 1, 20_100),
      false,
    );

    // 3. A 已过有效期（即使数据库里尚未主动刷 expired），批 B 也不得误报整轮完成
    const expiredSibling = createTwoApprovalRound("expired-sibling", 30_000);
    completeApproval(expiredSibling.b.id, 30_050, "completed");
    assert.equal(
      store.claimInvocationCompletionNotification(expiredSibling.claim.invocation.id, 1, 35_000),
      false,
    );

    // 4. A 仅执行不续跑（skipped），批 B 完整续跑也不得误报整轮完成
    const skippedSibling = createTwoApprovalRound("skipped-sibling", 40_000);
    completeApproval(skippedSibling.a.id, 40_050, "skipped");
    completeApproval(skippedSibling.b.id, 40_100, "completed");
    assert.equal(
      store.claimInvocationCompletionNotification(skippedSibling.claim.invocation.id, 1, 40_150),
      false,
    );

    // 5. 正常 A→C 连续放行：A 停在 needs_confirmation 时不发，C 完成后严格认领 1 次
    const chain = createTwoApprovalRound("chain", 50_000);
    completeApproval(chain.a.id, 50_050, "needs_confirmation");
    completeApproval(chain.b.id, 50_100, "needs_confirmation");
    // 仅有 needs_confirmation、无任何 completed 续跑项时不得误报
    assert.equal(
      store.claimInvocationCompletionNotification(chain.claim.invocation.id, 1, 50_150),
      false,
    );
    const [followUpC] = store.createFollowUpApprovals({
      scheduleId: chain.sched.id,
      scheduleName: chain.sched.name,
      invocationId: chain.claim.invocation.id,
      attempt: 1,
      threadId: "cont-a",
      threadsDir: dir,
      cwd: dir,
      actions: prepareScheduleApprovalActions([
        {
          agentName: "roll",
          toolName: "write_file",
          input: { file_path: "chain-c.txt", content: "c" },
          reason: "续跑新写入",
        },
      ]),
      nowMs: 50_160,
    });
    assert.ok(followUpC);
    // C 仍 pending 时不发
    assert.equal(
      store.claimInvocationCompletionNotification(chain.claim.invocation.id, 1, 50_170),
      false,
    );
    completeApproval(followUpC.id, 50_200, "completed");
    assert.equal(
      store.claimInvocationCompletionNotification(chain.claim.invocation.id, 1, 50_250),
      true,
    );
    assert.equal(
      store.claimInvocationCompletionNotification(chain.claim.invocation.id, 1, 50_260),
      false,
    );

    // 6. 第 2 轮 claimDue 独立记录 roundNumber = 2，不污染第 1 轮的 roundNumber = 1
    assert.equal(store.getInvocation(chain.claim.invocation.id)?.roundNumber, 1);
    const secondClaims = store.claimDue({ workerId: "w1", nowMs: 120_000, limit: 10 });
    const secondClaim = secondClaims.find((c) => c.schedule.id === chain.sched.id);
    assert.ok(secondClaim);
    assert.equal(secondClaim.invocation.roundNumber, 2);
    assert.equal(store.getInvocation(chain.claim.invocation.id)?.roundNumber, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneInvocations 在短保留期与跨天链式续跑下不拆散存活 invocation 的已拒审批，防止误发整轮完成通知", () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-sched-prune-sibling-approvals-"));
  const store = new ScheduleStore(dir);
  const HOUR_MS = 3_600_000;
  const DAY_MS = 24 * HOUR_MS;
  try {
    const t0 = Date.parse("2026-09-01T00:00:00.000Z");
    const sched = store.createSchedule(
      {
        name: "跨天审批不拆散",
        prompt: "执行两项写文件",
        cwd: dir,
        trigger: createIntervalTrigger("6h"),
        fireImmediately: true,
        notifyOnComplete: "on",
      },
      t0,
    );
    const [claim] = store.claimDue({ workerId: "w1", nowMs: t0, limit: 1 });
    assert.ok(claim);
    store.beginInvocation(claim.invocation.id, claim.ownershipToken, t0 + 10, {
      pid: process.pid,
      startToken: "tok-cross-day",
    });
    store.completeInvocation({
      id: claim.invocation.id,
      ownershipToken: claim.ownershipToken,
      status: INVOCATION_STATUSES.needsConfirmation,
      nowMs: t0 + 20,
      threadId: "thr-cross-day",
      threadsDir: dir,
      outputExcerpt: "wait",
      pendingActions: ["roll.write_file", "roll.write_file"],
      pendingApprovalActions: prepareScheduleApprovalActions([
        {
          agentName: "roll",
          toolName: "write_file",
          input: { file_path: "a.txt", content: "a" },
          reason: "配置要求确认",
        },
        {
          agentName: "roll",
          toolName: "write_file",
          input: { file_path: "b.txt", content: "b" },
          reason: "配置要求确认",
        },
      ]),
      approvalTtlMs: DAY_MS,
    });

    const initialApprovals = store.listApprovalsByInvocation(claim.invocation.id, 1, t0 + 30);
    assert.equal(initialApprovals.length, 2);
    const [approvalA, approvalB] = initialApprovals;
    assert.ok(approvalA && approvalB);

    // 第 0 小时拒绝 A
    store.rejectApproval({ id: approvalA.id, note: "拒绝 A", nowMs: t0 + 100 });

    // 第 12 小时批准 B 并续跑产生后续审批 C（C 的有效期顺延 24 小时至第 36 小时）
    const t12h = t0 + 12 * HOUR_MS;
    store.beginApprovalExecution({
      id: approvalB.id,
      executor: { pid: process.pid, startToken: "exec-b" },
      nowMs: t12h,
    });
    store.finishApprovalExecution({
      id: approvalB.id,
      status: SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded,
      continuationStatus: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running,
      nowMs: t12h + 10,
    });
    store.finishApprovalContinuation({
      id: approvalB.id,
      status: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.needsConfirmation,
      threadId: "thr-cross-day",
      nowMs: t12h + 20,
    });
    const [approvalC] = store.createFollowUpApprovals({
      scheduleId: sched.id,
      scheduleName: sched.name,
      invocationId: claim.invocation.id,
      attempt: 1,
      threadId: "thr-cross-day",
      threadsDir: dir,
      cwd: dir,
      actions: prepareScheduleApprovalActions([
        {
          agentName: "roll",
          toolName: "write_file",
          input: { file_path: "c.txt", content: "c" },
          reason: "续跑新写入",
        },
      ]),
      ttlMs: DAY_MS,
      nowMs: t12h + 30,
    });
    assert.ok(approvalC);

    // 第 25 小时按 1 天保留期清理：因 C 仍 pending，invocation 存活，已拒绝的 A 也不得被拆散删除
    const t25h = t0 + 25 * HOUR_MS;
    assert.equal(store.pruneInvocations(t25h, { maxAgeMs: DAY_MS, maxPerSchedule: 100 }), 0);
    assert.equal(store.listApprovalsByInvocation(claim.invocation.id, 1, t25h).length, 3);

    // 第 26 小时批准 C 并完成续跑：因同轮 A 曾被拒绝，绝不能误判整轮全部成功
    const t26h = t0 + 26 * HOUR_MS;
    store.beginApprovalExecution({
      id: approvalC.id,
      executor: { pid: process.pid, startToken: "exec-c" },
      nowMs: t26h,
    });
    store.finishApprovalExecution({
      id: approvalC.id,
      status: SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded,
      continuationStatus: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running,
      nowMs: t26h + 10,
    });
    store.finishApprovalContinuation({
      id: approvalC.id,
      status: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.completed,
      threadId: "thr-cross-day",
      nowMs: t26h + 20,
    });
    assert.equal(
      store.claimInvocationCompletionNotification(claim.invocation.id, 1, t26h + 30),
      false,
    );

    // 整轮全部终结且均超过 1 天保留期后，invocation 与同轮全部审批一并回收
    const t3d = t0 + 3 * DAY_MS;
    assert.equal(store.pruneInvocations(t3d, { maxAgeMs: DAY_MS, maxPerSchedule: 100 }), 1);
    assert.equal(store.getInvocation(claim.invocation.id), undefined);
    assert.deepEqual(store.listApprovalsByInvocation(claim.invocation.id, 1, t3d), []);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

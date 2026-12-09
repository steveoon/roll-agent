import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import * as runtime from "@roll-agent/runtime";
import {
  EXECUTOR_LIVENESS,
  SCHEDULE_APPROVAL_CONTINUATION_STATUSES,
  SCHEDULE_APPROVAL_DECISIONS,
  SCHEDULE_APPROVAL_EXECUTION_STATUSES,
  ScheduleStore,
  createIntervalTrigger,
} from "@roll-agent/runtime";
import { DEFAULT_CONFIG } from "../config/defaults.ts";
import type { RollConfig } from "../config/schema.ts";
import { resolveSessionAutoApprove } from "../cli/chat/auto-approve.ts";
import { computeAuthorityDigest } from "./authority.ts";
import { EXECUTE_APPROVAL_OUTCOMES, executeScheduledApproval } from "./execute-approval.ts";
import { EXECUTE_INVOCATION_KINDS, executeInvocation } from "./execute-invocation.ts";
import { INVOCATION_TREE_TEARDOWN_OUTCOMES } from "./invocation-tree.ts";
import { dispatchApprovalNotifications, type DesktopNotificationMessage } from "./notifications.ts";
import { createScheduledTurnRunner } from "./run-scheduled-turn.ts";

function streamFromParts(
  parts: readonly LanguageModelV4StreamPart[],
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      for (const part of parts) {
        controller.enqueue(part);
      }
      controller.close();
    },
  });
}

function createScriptedModel(
  responder: (
    options: LanguageModelV4CallOptions,
    callIndex: number,
  ) => readonly LanguageModelV4StreamPart[],
): { readonly model: LanguageModelV4; readonly calls: LanguageModelV4CallOptions[] } {
  const calls: LanguageModelV4CallOptions[] = [];
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "scripted-model",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("unexpected doGenerate");
    },
    doStream: async (options) => {
      const index = calls.length;
      calls.push(options);
      return { stream: streamFromParts(responder(options, index)) };
    },
  };
  return { model, calls };
}

function toolCallParts(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
): readonly LanguageModelV4StreamPart[] {
  return [
    {
      type: "tool-call",
      toolCallId,
      toolName,
      input: JSON.stringify(input),
    },
    {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 10, text: 10, reasoning: 0 },
      },
    },
  ];
}

function textReplyParts(text: string): readonly LanguageModelV4StreamPart[] {
  return [
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: text },
    { type: "text-end", id: "t1" },
    {
      type: "finish",
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 10, text: 10, reasoning: 0 },
      },
    },
  ];
}

function makeConfig(
  root: string,
  overrides: Readonly<Record<string, "auto" | "confirm" | "deny">> = {},
): RollConfig {
  return {
    ...DEFAULT_CONFIG,
    chat: { ...DEFAULT_CONFIG.chat, instructions: "off" },
    runtime: {
      ...DEFAULT_CONFIG.runtime,
      threadsDir: join(root, "threads"),
      approval: {
        default: "auto",
        overrides: { ...overrides },
      },
      shell: {
        ...DEFAULT_CONFIG.runtime.shell,
        enabled: true,
        autoApproveSafe: true,
      },
    },
    scheduler: {
      ...DEFAULT_CONFIG.scheduler,
      dataDir: join(root, "scheduler"),
    },
  };
}

test("黄金验收场景：先执行 A 再拦截 B → 脱敏通知 → 一键放行 B 后 A 不重复、B 确定生效且续跑完成", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-stage2a-golden-")));
  const workdir = join(root, "workspace");
  const ledgerDir = join(root, "scheduler");
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const aCounterFile = join(workdir, "step-a.log");
  const bTargetFile = join(workdir, "stale-b.txt");
  const cleanTeardown = async () => ({
    outcome: INVOCATION_TREE_TEARDOWN_OUTCOMES.clean,
    terminatedPids: [],
    survivorPids: [],
    skippedReusedGroups: [],
  });

  try {
    rmSync(workdir, { recursive: true, force: true });
    const { mkdirSync } = await import("node:fs");
    mkdirSync(workdir, { recursive: true });
    writeFileSync(bTargetFile, "old artifact", "utf8");

    const config = makeConfig(root);
    const store = new ScheduleStore(ledgerDir, {
      executorLiveness: () => EXECUTOR_LIVENESS.dead,
    });
    const notifications: DesktopNotificationMessage[] = [];
    try {
      store.createSchedule(
        {
          name: "产物巡检与清理",
          prompt: "先记录巡检日志 A，再删除 stale-b.txt 并总结",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
          authorityDigest: computeAuthorityDigest(config),
        },
        10_000,
      );
      const [claim] = store.claimDue({ workerId: "w1", nowMs: 10_000, limit: 1 });
      assert.ok(claim);

      // 第 1 轮：先自动放行 A（向 step-a.log 写入一行），再尝试危险操作 B（rm stale-b.txt）被拦截
      const initialLlm = createScriptedModel((_opts, index) => {
        if (index === 0) {
          return toolCallParts("call-a", "roll__bash", {
            command: `printf 'A\\n' >> "${aCounterFile}"`,
            workdir,
          });
        }
        if (index === 1) {
          return toolCallParts("call-b", "roll__bash", {
            command: `rm "${bTargetFile}"`,
            workdir,
          });
        }
        return textReplyParts("已完成步骤 A，但删除 stale-b.txt 因无人值守被拦截，等待人工放行。");
      });

      const runTurn = createScheduledTurnRunner({
        config,
        runtime,
        ledgerDir,
        registerThreadReference: (ref) =>
          store.registerThreadReference({ ...ref, ownershipToken: claim.ownershipToken }) !==
          undefined,
        resolveLlm: async () => ({
          provider: "test",
          modelName: "scripted-model",
          model: initialLlm.model,
          toolSchemaPolicy: () => true,
        }),
      });

      const execResult = await executeInvocation({
        store,
        invocationId: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        executor: { pid: process.pid, startToken: "tok-run-1" },
        runTurn,
        teardownTree: cleanTeardown,
        onApprovalsCreated: async (_sched, created) => {
          await dispatchApprovalNotifications({
            store,
            approvals: created,
            config: config.scheduler.notifications,
            deps: {
              sendDesktop: async (msg) => {
                notifications.push(msg);
              },
            },
          });
        },
        now: () => 10_500,
      });

      assert.equal(execResult.kind, EXECUTE_INVOCATION_KINDS.needsConfirmation);
      // 验证：A 恰好执行了 1 次，B 尚未执行，推送通知已发出且不含命令原文
      assert.equal(readFileSync(aCounterFile, "utf8").trim().split("\n").length, 1);
      assert.equal(existsSync(bTargetFile), true);
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0]!.body.includes("stale-b.txt"), false);

      const pendingApprovals = store.listApprovals({ decision: "pending", nowMs: 11_000 });
      assert.equal(pendingApprovals.length, 1);
      const approvalB = pendingApprovals[0]!;
      assert.equal(approvalB.replayable, true);
      assert.equal(approvalB.cwd, workdir);
      assert.match(approvalB.summary, /rm/u);

      // 续跑阶段 LLM：收到 B 的确定性执行结果后直接输出最终总结，绝不重跑 A 或 B
      const continuationLlm = createScriptedModel(() =>
        textReplyParts("已收到 stale-b.txt 删除成功的结果，巡检与清理任务全部收尾完成。"),
      );

      const approvedResult = await executeScheduledApproval({
        store,
        runtime,
        approvalId: approvalB.id,
        executor: { pid: process.pid, startToken: "tok-approve-1" },
        loadConfigForApproval: () => config,
        resolveLlm: async () => ({
          provider: "test",
          modelName: "scripted-model",
          model: continuationLlm.model,
          toolSchemaPolicy: () => true,
        }),
        now: () => 12_000,
      });

      assert.equal(approvedResult.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      // 核心断言 1：A 绝不重复（仍为 1 次）
      assert.equal(readFileSync(aCounterFile, "utf8").trim().split("\n").length, 1);
      // 核心断言 2：B 确实已执行生效，且退出码与状态明确落账可查
      assert.equal(existsSync(bTargetFile), false);
      assert.equal(approvedResult.approval.decision, SCHEDULE_APPROVAL_DECISIONS.approved);
      assert.equal(
        approvedResult.approval.executionStatus,
        SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded,
      );
      assert.equal(approvedResult.approval.executionExitCode, 0);
      // 核心断言 3：续跑原地写回原定时会话（不派生新的交互会话、不污染对话列表）
      assert.equal(
        approvedResult.approval.continuationStatus,
        SCHEDULE_APPROVAL_CONTINUATION_STATUSES.completed,
      );
      assert.equal(approvedResult.approval.continuationThreadId, approvalB.threadId);
      assert.match(approvedResult.approval.continuationOutputExcerpt ?? "", /全部收尾完成/u);
      const threadReader = new runtime.ThreadStore(join(root, "threads"), { readOnly: true });
      try {
        assert.equal(threadReader.listThreads().length, 1);
        assert.equal(threadReader.listThreads({ origin: "interactive" }).length, 0);
        assert.equal(threadReader.getThread(approvalB.threadId!)?.origin.kind, "scheduled");
      } finally {
        threadReader.close();
      }
      // 续跑 prompt 中明确注入了 B 的真实执行结果
      const promptText = JSON.stringify(continuationLlm.calls[0]?.prompt ?? []);
      assert.match(promptText, /退出码：0/u);
    } finally {
      store.close();
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});

test("显式 deny 红线仍生效：配置改为 roll.bash=deny 后放行被拒且不执行 B", async () => {
  const root = mkdtempSync(join(tmpdir(), "roll-stage2a-deny-"));
  const workdir = join(root, "workspace");
  const ledgerDir = join(root, "scheduler");
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const targetFile = join(workdir, "keep-me.txt");

  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(workdir, { recursive: true });
    writeFileSync(targetFile, "must not delete", "utf8");

    const store = new ScheduleStore(ledgerDir);
    try {
      store.createSchedule(
        {
          name: "清理任务",
          prompt: "删除文件",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
        },
        10_000,
      );
      const [claim] = store.claimDue({ workerId: "w1", nowMs: 10_000, limit: 1 });
      assert.ok(claim);
      store.beginInvocation(claim.invocation.id, claim.ownershipToken, 10_100, {
        pid: process.pid,
        startToken: "tok",
      });
      store.completeInvocation({
        id: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        status: "needs_confirmation",
        nowMs: 10_200,
        threadId: "t1",
        threadsDir: join(root, "threads"),
        pendingActions: ["roll.bash"],
        pendingApprovalActions: runtime.prepareScheduleApprovalActions([
          {
            agentName: "roll",
            toolName: "bash",
            input: { command: `rm "${targetFile}"`, workdir },
            reason: "破坏性操作",
          },
        ]),
      });
      const [approval] = store.listApprovals({ decision: "pending", nowMs: 10_300 });
      assert.ok(approval);

      const deniedConfig = makeConfig(root, { "roll.bash": "deny" });
      const result = await executeScheduledApproval({
        store,
        runtime,
        approvalId: approval.id,
        executor: { pid: process.pid, startToken: "tok-deny" },
        loadConfigForApproval: () => deniedConfig,
        now: () => 10_400,
      });
      assert.equal(result.outcome, EXECUTE_APPROVAL_OUTCOMES.policyDenied);
      assert.equal(existsSync(targetFile), true);
      assert.equal(store.getApproval(approval.id, 10_500)?.decision, "pending");
    } finally {
      store.close();
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});

test("续跑撞到新危险操作 C：B 保持 succeeded，系统为 C 生成独立待审批项并通知", async () => {
  const root = mkdtempSync(join(tmpdir(), "roll-stage2a-followup-c-"));
  const workdir = join(root, "workspace");
  const ledgerDir = join(root, "scheduler");
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const targetB = join(workdir, "b.txt");
  const targetC = join(workdir, "c.txt");
  const cleanTeardown = async () => ({
    outcome: INVOCATION_TREE_TEARDOWN_OUTCOMES.clean,
    terminatedPids: [],
    survivorPids: [],
    skippedReusedGroups: [],
  });

  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(workdir, { recursive: true });
    writeFileSync(targetB, "b", "utf8");
    writeFileSync(targetC, "c", "utf8");

    const config = makeConfig(root);
    const store = new ScheduleStore(ledgerDir);
    const followUpNotifications: DesktopNotificationMessage[] = [];
    try {
      store.createSchedule(
        {
          name: "两步清理",
          prompt: "先删 b 再删 c",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
          authorityDigest: computeAuthorityDigest(config),
        },
        10_000,
      );
      const [claim] = store.claimDue({ workerId: "w1", nowMs: 10_000, limit: 1 });
      assert.ok(claim);

      const firstModel = createScriptedModel((_opts, idx) =>
        idx === 0
          ? toolCallParts("call-b", "roll__bash", { command: `rm "${targetB}"`, workdir })
          : textReplyParts("删除 b 被拦截。"),
      );
      await executeInvocation({
        store,
        invocationId: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        executor: { pid: process.pid, startToken: "tok-1" },
        runTurn: createScheduledTurnRunner({
          config,
          runtime,
          ledgerDir,
          registerThreadReference: (ref) =>
            store.registerThreadReference({ ...ref, ownershipToken: claim.ownershipToken }) !==
            undefined,
          resolveLlm: async () => ({
            provider: "test",
            modelName: "scripted-model",
            model: firstModel.model,
            toolSchemaPolicy: () => true,
          }),
        }),
        teardownTree: cleanTeardown,
        now: () => 10_500,
      });

      const [approvalB] = store.listApprovals({ decision: "pending", nowMs: 11_000 });
      assert.ok(approvalB);

      // 续跑模型在 B 完成后尝试危险操作 C（rm c.txt）
      const secondModel = createScriptedModel((_opts, idx) =>
        idx === 0
          ? toolCallParts("call-c", "roll__bash", { command: `rm "${targetC}"`, workdir })
          : textReplyParts("删除 c 同样需要人工放行。"),
      );
      const result = await executeScheduledApproval({
        store,
        runtime,
        approvalId: approvalB.id,
        executor: { pid: process.pid, startToken: "tok-2" },
        loadConfigForApproval: () => config,
        resolveLlm: async () => ({
          provider: "test",
          modelName: "scripted-model",
          model: secondModel.model,
          toolSchemaPolicy: () => true,
        }),
        notificationDeps: {
          sendDesktop: async (msg) => {
            followUpNotifications.push(msg);
          },
        },
        now: () => 12_000,
      });

      assert.equal(result.outcome, EXECUTE_APPROVAL_OUTCOMES.needsConfirmation);
      assert.equal(existsSync(targetB), false);
      assert.equal(existsSync(targetC), true);
      assert.equal(result.approval.executionStatus, SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded);
      assert.equal(
        result.approval.continuationStatus,
        SCHEDULE_APPROVAL_CONTINUATION_STATUSES.needsConfirmation,
      );
      assert.equal(result.followUpApprovals?.length, 1);
      assert.notEqual(result.followUpApprovals?.[0]?.id, approvalB.id);
      assert.equal(followUpNotifications.length, 1);
      assert.equal(followUpNotifications[0]!.body.includes("c.txt"), false);
    } finally {
      store.close();
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});

test("中途崩溃重启 fail-closed：原执行进程退出未落账时标为 uncertain，绝不自动重试 B", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-stage2a-crash-")));
  const workdir = join(root, "workspace");
  const ledgerDir = join(root, "scheduler");
  const targetFile = join(workdir, "b-crash.txt");
  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(workdir, { recursive: true });
    writeFileSync(targetFile, "untouched", "utf8");

    const store1 = new ScheduleStore(ledgerDir);
    let approvalId: string;
    try {
      store1.createSchedule(
        {
          name: "崩溃恢复验证",
          prompt: "删除文件",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
        },
        10_000,
      );
      const [claim] = store1.claimDue({ workerId: "w1", nowMs: 10_000, limit: 1 });
      assert.ok(claim);
      store1.beginInvocation(claim.invocation.id, claim.ownershipToken, 10_100, {
        pid: process.pid,
        startToken: "tok",
      });
      store1.completeInvocation({
        id: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        status: "needs_confirmation",
        nowMs: 10_200,
        threadId: "t1",
        threadsDir: join(root, "threads"),
        pendingActions: ["roll.bash"],
        pendingApprovalActions: runtime.prepareScheduleApprovalActions([
          {
            agentName: "roll",
            toolName: "bash",
            input: { command: `rm "${targetFile}"`, workdir },
            reason: "破坏性操作",
          },
        ]),
      });
      const [approval] = store1.listApprovals({ decision: "pending", nowMs: 10_300 });
      assert.ok(approval);
      approvalId = approval.id;

      // 模拟放行时先原子落盘 running，随后执行进程崩溃退出（未写 finishApprovalExecution）
      const begun = store1.beginApprovalExecution({
        id: approvalId,
        executor: { pid: 999_999, startToken: "dead-proc-token" },
        nowMs: 10_400,
      });
      assert.equal(begun.outcome, "started");
    } finally {
      store1.close();
    }

    // 模拟重启后重新打开账本（探活原进程已 dead）
    const store2 = new ScheduleStore(ledgerDir, {
      executorLiveness: () => EXECUTOR_LIVENESS.dead,
    });
    try {
      const retryAttempt = await executeScheduledApproval({
        store: store2,
        runtime,
        approvalId,
        loadConfigForApproval: () => makeConfig(root),
        now: () => 11_000,
      });
      assert.equal(retryAttempt.outcome, EXECUTE_APPROVAL_OUTCOMES.alreadyDecided);
      assert.equal(
        retryAttempt.approval.executionStatus,
        SCHEDULE_APPROVAL_EXECUTION_STATUSES.uncertain,
      );
      assert.match(retryAttempt.approval.executionError ?? "", /结果无法确认|核实/u);
      // 绝不自动重试 B
      assert.equal(existsSync(targetFile), true);
    } finally {
      store2.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("长跑 exec_command 审批放行等待终态退出（首窗 running 后正确写入标记文件，延迟非零退出记为失败）", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-stage2a-long-exec-")));
  const workdir = join(root, "workspace");
  const ledgerDir = join(root, "scheduler");
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const markerFile = join(workdir, "delayed-marker.txt");

  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(workdir, { recursive: true });
    const base = makeConfig(root);
    const config: RollConfig = {
      ...base,
      runtime: {
        ...base.runtime,
        shell: {
          ...base.runtime.shell,
          enabled: true,
          session: { ...base.runtime.shell.session, enabled: true },
        },
      },
    };
    const store = new ScheduleStore(ledgerDir);
    try {
      store.createSchedule(
        {
          name: "长跑后台命令",
          prompt: "执行耗时命令",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
        },
        10_000,
      );
      const [claim] = store.claimDue({ workerId: "w1", nowMs: 10_000, limit: 1 });
      assert.ok(claim);
      store.beginInvocation(claim.invocation.id, claim.ownershipToken, 10_100, {
        pid: process.pid,
        startToken: "tok-exec",
      });
      store.completeInvocation({
        id: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        status: "needs_confirmation",
        nowMs: 10_200,
        pendingActions: ["roll.exec_command", "roll.exec_command"],
        pendingApprovalActions: runtime.prepareScheduleApprovalActions([
          {
            agentName: "roll",
            toolName: "exec_command",
            input: {
              command: `sleep 0.7 && printf ok > "${markerFile}"`,
              workdir,
              yield_time_ms: 250,
            },
            reason: "需要确认",
          },
          {
            agentName: "roll",
            toolName: "exec_command",
            input: {
              command: "sleep 0.6 && echo fail-after-yield >&2 && exit 9",
              workdir,
              yield_time_ms: 250,
            },
            reason: "需要确认",
          },
        ]),
      });

      const approvals = store.listApprovals({ decision: "pending", nowMs: 10_300 });
      assert.equal(approvals.length, 2);
      const okApproval = approvals.find((item) => item.inputJson?.includes("delayed-marker.txt"));
      const failApproval = approvals.find((item) => item.inputJson?.includes("exit 9"));
      assert.ok(okApproval);
      assert.ok(failApproval);

      const okRes = await executeScheduledApproval({
        store,
        runtime,
        approvalId: okApproval.id,
        skipContinuation: true,
        loadConfigForApproval: () => config,
        now: () => 11_000,
      });
      assert.equal(okRes.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      assert.equal(okRes.approval.executionStatus, SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded);
      assert.equal(okRes.approval.executionExitCode, 0);
      assert.equal(existsSync(markerFile), true);
      assert.equal(readFileSync(markerFile, "utf8"), "ok");

      const failRes = await executeScheduledApproval({
        store,
        runtime,
        approvalId: failApproval.id,
        skipContinuation: true,
        loadConfigForApproval: () => config,
        now: () => 12_000,
      });
      assert.equal(failRes.outcome, EXECUTE_APPROVAL_OUTCOMES.executionFailed);
      assert.equal(failRes.approval.executionStatus, SCHEDULE_APPROVAL_EXECUTION_STATUSES.failed);
      assert.equal(failRes.approval.executionExitCode, 9);
      assert.equal(
        failRes.approval.continuationStatus,
        SCHEDULE_APPROVAL_CONTINUATION_STATUSES.skipped,
      );
    } finally {
      store.close();
    }
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("续跑模型刻意重发已完成步骤 A 与刚完成的 B 时由运行时机制硬阻止，计数保持 1 且连续批准 B→C 保留 scheduled 血统", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-stage2a-replay-lineage-")));
  const workdir = join(root, "workspace");
  const ledgerDir = join(root, "scheduler");
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const counterFile = join(workdir, "counter-a.log");
  const targetB = join(workdir, "file-b.tmp");
  const targetC = join(workdir, "file-c.tmp");
  const cleanTeardown = async () => ({
    outcome: INVOCATION_TREE_TEARDOWN_OUTCOMES.clean,
    terminatedPids: [],
    survivorPids: [],
    skippedReusedGroups: [],
  });

  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(workdir, { recursive: true });
    writeFileSync(targetB, "b", "utf8");
    writeFileSync(targetC, "c", "utf8");

    const config = makeConfig(root);
    const store = new ScheduleStore(ledgerDir);
    try {
      const schedule = store.createSchedule(
        {
          name: "多步连环清理",
          prompt: "记录 A，删除 B，再删除 C",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          authorityDigest: computeAuthorityDigest(config),
          fireImmediately: true,
        },
        10_000,
      );
      const [claim] = store.claimDue({ workerId: "w1", nowMs: 10_000, limit: 1 });
      assert.ok(claim);

      // 原始调度轮：执行 A（向 counterFile 追加 1 次），再请求危险命令 B 被拦截
      const firstModel = createScriptedModel((_opts, callIndex) => {
        if (callIndex === 0) {
          return toolCallParts("tc-a", "roll__bash", {
            command: `printf 'A\\n' >> "${counterFile}"`,
          });
        }
        if (callIndex === 1) {
          return toolCallParts("tc-b", "roll__bash", {
            command: `rm "${targetB}"`,
          });
        }
        return textReplyParts("B 被拦截");
      });
      const turnRunner = createScheduledTurnRunner({
        config,
        runtime,
        ledgerDir,
        registerThreadReference: (ref) =>
          store.registerThreadReference({ ...ref, ownershipToken: claim.ownershipToken }) !==
          undefined,
        resolveLlm: async () => ({
          provider: "test",
          modelName: "scripted-model",
          model: firstModel.model,
          toolSchemaPolicy: () => true,
        }),
      });
      const runResult = await executeInvocation({
        store,
        invocationId: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        executor: { pid: process.pid, startToken: "tok-run-replay" },
        runTurn: turnRunner,
        now: () => 10_500,
        teardownTree: cleanTeardown,
      });
      assert.equal(runResult.kind, EXECUTE_INVOCATION_KINDS.needsConfirmation);
      assert.equal(readFileSync(counterFile, "utf8").trim().split("\n").length, 1);

      const [approvalB] = store.listApprovals({ decision: "pending", nowMs: 11_000 });
      assert.ok(approvalB);

      // 批准 B：故意让续跑模型先重发完全相同的 A、再重发 B、再发只读检查、最后触发新危险动作 C
      const contBModel = createScriptedModel((_opts, callIndex) => {
        if (callIndex === 0) {
          return toolCallParts("cont-b-replay-a", "roll__bash", {
            command: `printf 'A\\n' >> "${counterFile}"`,
          });
        }
        if (callIndex === 1) {
          return toolCallParts("cont-b-replay-b", "roll__bash", {
            command: `rm "${targetB}"`,
          });
        }
        if (callIndex === 2) {
          return toolCallParts("cont-b-read", "roll__bash", {
            command: `cat "${counterFile}"`,
          });
        }
        if (callIndex === 3) {
          return toolCallParts("cont-b-trigger-c", "roll__bash", {
            command: `rm "${targetC}"`,
          });
        }
        return textReplyParts("续跑遇到 C 被拦截");
      });
      const resB = await executeScheduledApproval({
        store,
        runtime,
        approvalId: approvalB.id,
        loadConfigForApproval: () => config,
        resolveLlm: async () => ({
          provider: "test",
          modelName: "scripted-model",
          model: contBModel.model,
          toolSchemaPolicy: () => true,
        }),
        notificationDeps: {
          sendDesktop: async () => {},
        },
        now: () => 12_000,
      });
      assert.equal(resB.outcome, EXECUTE_APPROVAL_OUTCOMES.needsConfirmation);
      assert.equal(existsSync(targetB), false);
      // 关键断言 1：尽管续跑模型强行重发了 A，counterFile 仍严格只有 1 行！
      assert.equal(readFileSync(counterFile, "utf8").trim().split("\n").length, 1);
      // 关键断言 2：重发 A/B 不产生假待确认，只有全新的 C 进入 followUpApprovals！
      assert.equal(resB.followUpApprovals?.length, 1);
      const approvalC = resB.followUpApprovals![0]!;
      assert.match(approvalC.summary, /file-c\.tmp/u);
      const firstContinuationThreadId = resB.approval.continuationThreadId;
      assert.ok(firstContinuationThreadId);

      // 再批准 C：故意让第二次续跑模型再次请求已经执行过的 B（以及 A、C），验证跨轮防重放不会重开审批单也不会重复执行
      const contCModel = createScriptedModel((_opts, callIndex) => {
        if (callIndex === 0) {
          return toolCallParts("cont-c-replay-b", "roll__bash", {
            command: `rm "${targetB}"`,
          });
        }
        if (callIndex === 1) {
          return toolCallParts("cont-c-replay-a", "roll__bash", {
            command: `printf 'A\\n' >> "${counterFile}"`,
          });
        }
        if (callIndex === 2) {
          return toolCallParts("cont-c-replay-c", "roll__bash", {
            command: `rm "${targetC}"`,
          });
        }
        return textReplyParts("全部清理完成");
      });
      const resC = await executeScheduledApproval({
        store,
        runtime,
        approvalId: approvalC.id,
        loadConfigForApproval: () => config,
        resolveLlm: async () => ({
          provider: "test",
          modelName: "scripted-model",
          model: contCModel.model,
          toolSchemaPolicy: () => true,
        }),
        now: () => 13_000,
      });
      assert.equal(resC.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      assert.equal(resC.followUpApprovals, undefined);
      assert.equal(store.listApprovals({ decision: "pending", nowMs: 13_500 }).length, 0);
      assert.equal(existsSync(targetC), false);
      assert.equal(readFileSync(counterFile, "utf8").trim().split("\n").length, 1);
      const secondContinuationThreadId = resC.approval.continuationThreadId;
      assert.ok(secondContinuationThreadId);

      // 关键断言 3：连续批准 B→C 全程原地写回原 scheduled 线程（不污染 interactive 列表），
      // 并且基于该线程人工派生讨论时仍保留 scheduled 血统（chat.autoApprove=true 时关闭自动批准）
      assert.equal(firstContinuationThreadId, approvalB.threadId);
      assert.equal(secondContinuationThreadId, approvalB.threadId);
      const threadStore = new runtime.ThreadStore(join(root, "threads"));
      try {
        assert.equal(threadStore.listThreads().length, 1);
        assert.equal(threadStore.listThreads({ origin: "interactive" }).length, 0);
        const original = threadStore.getThread(secondContinuationThreadId);
        assert.equal(original?.origin.kind, "scheduled");
        assert.equal(
          resolveSessionAutoApprove(true, { id: secondContinuationThreadId }, threadStore),
          false,
        );
        const discussionId = threadStore.forkSnapshot(
          threadStore.readSnapshot(secondContinuationThreadId),
          { title: "讨论：定时清理" },
        );
        const discussion = threadStore.getThread(discussionId);
        assert.equal(discussion?.origin.kind, "interactive");
        assert.equal(discussion?.derivedFrom?.origin.kind, "scheduled");
        assert.equal(discussion?.derivedFrom?.threadId, secondContinuationThreadId);
        assert.equal(resolveSessionAutoApprove(true, { id: discussionId }, threadStore), false);
      } finally {
        threadStore.close();
      }
      assert.ok(schedule.id);
    } finally {
      store.close();
    }
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("guarded 模式下放行 roll.edit_file 与覆写型 roll.write_file 端到端生效，且续跑重发同路径写文件会被防重放拦住", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-stage2a-file-approve-")));
  const workdir = join(root, "workspace");
  const ledgerDir = join(root, "scheduler");
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const targetFile = join(workdir, "app.env");
  const cleanTeardown = async () => ({
    outcome: INVOCATION_TREE_TEARDOWN_OUTCOMES.clean,
    terminatedPids: [],
    survivorPids: [],
    skippedReusedGroups: [],
  });

  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(workdir, { recursive: true });
    writeFileSync(targetFile, "MODE=staging\n", "utf8");
    const base = makeConfig(root);
    const config: RollConfig = {
      ...base,
      runtime: {
        ...base.runtime,
        approval: { default: "guarded", overrides: {} },
      },
    };
    const store = new ScheduleStore(ledgerDir);
    try {
      store.createSchedule(
        {
          name: "更新配置并收尾",
          prompt: "读取并更新 app.env",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          authorityDigest: computeAuthorityDigest(config),
          fireImmediately: true,
        },
        10_000,
      );
      const [claim] = store.claimDue({ workerId: "w1", nowMs: 10_000, limit: 1 });
      assert.ok(claim);

      const firstModel = createScriptedModel((_opts, callIndex) => {
        if (callIndex === 0) {
          return toolCallParts("tc-read", "roll__read_file", { path: "app.env" });
        }
        if (callIndex === 1) {
          return toolCallParts("tc-edit", "roll__edit_file", {
            file_path: "app.env",
            edits: [{ old_string: "MODE=staging", new_string: "MODE=production" }],
          });
        }
        return textReplyParts("等待确认编辑 app.env");
      });
      const runResult = await executeInvocation({
        store,
        invocationId: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        executor: { pid: process.pid, startToken: "tok-file-run" },
        runTurn: createScheduledTurnRunner({
          config,
          runtime,
          ledgerDir,
          registerThreadReference: (ref) =>
            store.registerThreadReference({ ...ref, ownershipToken: claim.ownershipToken }) !==
            undefined,
          resolveLlm: async () => ({
            provider: "test",
            modelName: "scripted-model",
            model: firstModel.model,
            toolSchemaPolicy: () => true,
          }),
        }),
        now: () => 10_500,
        teardownTree: cleanTeardown,
      });
      assert.equal(runResult.kind, EXECUTE_INVOCATION_KINDS.needsConfirmation);
      assert.equal(readFileSync(targetFile, "utf8"), "MODE=staging\n");

      const [editApproval] = store.listApprovals({ decision: "pending", nowMs: 11_000 });
      assert.ok(editApproval);
      assert.ok(editApproval.preconditionsJson);

      // 放行 edit_file，并在续跑中：
      // 1) 故意用绝对路径重发同一 edit_file（应被防重放拦截，不生成新单）；
      // 2) 未先 read_file 直接覆写 app.env（应被 overwriteGuard 当轮拦截，不生成非法审批单）；
      // 3) 先 read_file 读取最新内容，再发起合法覆写 write_file（生成带新基线的第二张待审批单）。
      const contEditModel = createScriptedModel((_opts, callIndex) => {
        if (callIndex === 0) {
          return toolCallParts("cont-replay-edit", "roll__edit_file", {
            file_path: targetFile,
            edits: [{ old_string: "MODE=staging", new_string: "MODE=production" }],
          });
        }
        if (callIndex === 1) {
          return toolCallParts("cont-unread-overwrite", "roll__write_file", {
            file_path: "app.env",
            content: "MODE=should-not-create-approval\n",
          });
        }
        if (callIndex === 2) {
          return toolCallParts("cont-read-latest", "roll__read_file", {
            path: "app.env",
          });
        }
        if (callIndex === 3) {
          return toolCallParts("cont-overwrite", "roll__write_file", {
            file_path: "app.env",
            content: "MODE=production\nVERIFIED=true\n",
          });
        }
        return textReplyParts("等待确认覆写 app.env");
      });
      const editRes = await executeScheduledApproval({
        store,
        runtime,
        approvalId: editApproval.id,
        loadConfigForApproval: () => config,
        resolveLlm: async () => ({
          provider: "test",
          modelName: "scripted-model",
          model: contEditModel.model,
          toolSchemaPolicy: () => true,
        }),
        notificationDeps: { sendDesktop: async () => {} },
        now: () => 12_000,
      });
      assert.equal(editRes.outcome, EXECUTE_APPROVAL_OUTCOMES.needsConfirmation);
      assert.equal(
        editRes.approval.executionStatus,
        SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded,
      );
      assert.equal(readFileSync(targetFile, "utf8"), "MODE=production\n");
      assert.equal(editRes.followUpApprovals?.length, 1);
      const writeApproval = editRes.followUpApprovals![0]!;
      assert.equal(writeApproval.toolName, "write_file");
      assert.ok(writeApproval.preconditionsJson);
      assert.match(writeApproval.inputJson ?? "", /VERIFIED=true/u);

      // 再放行覆写型 write_file（文件期间未变，合法成功），并在第二次续跑里重发此前的 edit_file，验证既不报错也不重复开单
      const contWriteModel = createScriptedModel((_opts, callIndex) => {
        if (callIndex === 0) {
          return toolCallParts("cont2-replay-edit", "roll__edit_file", {
            file_path: "app.env",
            edits: [{ old_string: "MODE=staging", new_string: "MODE=production" }],
          });
        }
        return textReplyParts("app.env 更新完成");
      });
      const writeRes = await executeScheduledApproval({
        store,
        runtime,
        approvalId: writeApproval.id,
        loadConfigForApproval: () => config,
        resolveLlm: async () => ({
          provider: "test",
          modelName: "scripted-model",
          model: contWriteModel.model,
          toolSchemaPolicy: () => true,
        }),
        now: () => 13_000,
      });
      assert.equal(writeRes.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      assert.equal(readFileSync(targetFile, "utf8"), "MODE=production\nVERIFIED=true\n");
      assert.equal(store.listApprovals({ decision: "pending", nowMs: 13_500 }).length, 0);
    } finally {
      store.close();
    }
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("等待审批期间文件被用户修改后，批准旧 roll.write_file 审批单会被阻止并完整保留用户改动", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-stage2a-file-stale-")));
  const workdir = join(root, "workspace");
  const ledgerDir = join(root, "scheduler");
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const targetFile = join(workdir, "app.env");
  const cleanTeardown = async () => ({
    outcome: INVOCATION_TREE_TEARDOWN_OUTCOMES.clean,
    terminatedPids: [],
    survivorPids: [],
    skippedReusedGroups: [],
  });

  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(workdir, { recursive: true });
    writeFileSync(targetFile, "mode=old\n", "utf8");
    const base = makeConfig(root);
    const config: RollConfig = {
      ...base,
      runtime: {
        ...base.runtime,
        approval: { default: "guarded", overrides: {} },
      },
    };
    const store = new ScheduleStore(ledgerDir);
    try {
      store.createSchedule(
        {
          name: "更新配置文件",
          prompt: "读取 app.env 并将 mode 改成 new",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          authorityDigest: computeAuthorityDigest(config),
          fireImmediately: true,
        },
        10_000,
      );
      const [claim] = store.claimDue({ workerId: "w1", nowMs: 10_000, limit: 1 });
      assert.ok(claim);

      const firstModel = createScriptedModel((_opts, callIndex) => {
        if (callIndex === 0) {
          return toolCallParts("tc-read", "roll__read_file", { path: "app.env" });
        }
        if (callIndex === 1) {
          return toolCallParts("tc-write", "roll__write_file", {
            file_path: "app.env",
            content: "mode=new\n",
          });
        }
        return textReplyParts("等待确认覆写 app.env");
      });
      const runResult = await executeInvocation({
        store,
        invocationId: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        executor: { pid: process.pid, startToken: "tok-stale-run" },
        runTurn: createScheduledTurnRunner({
          config,
          runtime,
          ledgerDir,
          registerThreadReference: (ref) =>
            store.registerThreadReference({ ...ref, ownershipToken: claim.ownershipToken }) !==
            undefined,
          resolveLlm: async () => ({
            provider: "test",
            modelName: "scripted-model",
            model: firstModel.model,
            toolSchemaPolicy: () => true,
          }),
        }),
        now: () => 10_500,
        teardownTree: cleanTeardown,
      });
      assert.equal(runResult.kind, EXECUTE_INVOCATION_KINDS.needsConfirmation);
      const [writeApproval] = store.listApprovals({ decision: "pending", nowMs: 11_000 });
      assert.ok(writeApproval);
      assert.ok(writeApproval.preconditionsJson);

      // 等待审批期间，用户自己往配置文件保存了一行 user_note=hello
      writeFileSync(targetFile, "mode=old\nuser_note=hello\n", "utf8");

      const res = await executeScheduledApproval({
        store,
        runtime,
        approvalId: writeApproval.id,
        loadConfigForApproval: () => config,
        resolveLlm: async () => {
          throw new Error("执行阶段已因版本冲突中止，不应调用续跑模型");
        },
        now: () => 12_000,
      });
      assert.equal(res.outcome, EXECUTE_APPROVAL_OUTCOMES.executionFailed);
      assert.equal(res.approval.executionStatus, SCHEDULE_APPROVAL_EXECUTION_STATUSES.failed);
      assert.equal(
        res.approval.continuationStatus,
        SCHEDULE_APPROVAL_CONTINUATION_STATUSES.skipped,
      );
      assert.match(res.error ?? "", /已被修改|不一致/u);
      // 用户保存的内容必须原样保留，绝不被旧审批覆写
      assert.equal(readFileSync(targetFile, "utf8"), "mode=old\nuser_note=hello\n");
    } finally {
      store.close();
    }
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("等待审批期间用户新建了同名文件后，批准旧的新建型 roll.write_file 审批单会被阻止并保留用户文件", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-stage2a-file-create-conflict-")));
  const workdir = join(root, "workspace");
  const ledgerDir = join(root, "scheduler");
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const newFile = join(workdir, "notes.txt");
  const cleanTeardown = async () => ({
    outcome: INVOCATION_TREE_TEARDOWN_OUTCOMES.clean,
    terminatedPids: [],
    survivorPids: [],
    skippedReusedGroups: [],
  });

  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(workdir, { recursive: true });
    const base = makeConfig(root);
    const config: RollConfig = {
      ...base,
      runtime: {
        ...base.runtime,
        approval: { default: "guarded", overrides: {} },
      },
    };
    const store = new ScheduleStore(ledgerDir);
    try {
      store.createSchedule(
        {
          name: "生成 notes.txt",
          prompt: "新建 notes.txt",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          authorityDigest: computeAuthorityDigest(config),
          fireImmediately: true,
        },
        10_000,
      );
      const [claim] = store.claimDue({ workerId: "w1", nowMs: 10_000, limit: 1 });
      assert.ok(claim);

      const firstModel = createScriptedModel((_opts, callIndex) => {
        if (callIndex === 0) {
          return toolCallParts("tc-create", "roll__write_file", {
            file_path: "notes.txt",
            content: "generated=by-schedule\n",
          });
        }
        return textReplyParts("等待确认新建 notes.txt");
      });
      const runResult = await executeInvocation({
        store,
        invocationId: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        executor: { pid: process.pid, startToken: "tok-create-run" },
        runTurn: createScheduledTurnRunner({
          config,
          runtime,
          ledgerDir,
          registerThreadReference: (ref) =>
            store.registerThreadReference({ ...ref, ownershipToken: claim.ownershipToken }) !==
            undefined,
          resolveLlm: async () => ({
            provider: "test",
            modelName: "scripted-model",
            model: firstModel.model,
            toolSchemaPolicy: () => true,
          }),
        }),
        now: () => 10_500,
        teardownTree: cleanTeardown,
      });
      assert.equal(runResult.kind, EXECUTE_INVOCATION_KINDS.needsConfirmation);
      const [createApproval] = store.listApprovals({ decision: "pending", nowMs: 11_000 });
      assert.ok(createApproval);
      const parsedPre = runtime.parseApprovalPreconditions(createApproval.preconditionsJson);
      assert.equal(parsedPre.ok, true);
      assert.equal(parsedPre.ok && parsedPre.preconditions?.baselineDigest, null);

      // 等待审批期间用户先手动创建了同名文件
      writeFileSync(newFile, "user_draft=keep-me\n", "utf8");

      const res = await executeScheduledApproval({
        store,
        runtime,
        approvalId: createApproval.id,
        loadConfigForApproval: () => config,
        resolveLlm: async () => {
          throw new Error("新建目标已存在冲突，不应调用续跑模型");
        },
        now: () => 12_000,
      });
      assert.equal(res.outcome, EXECUTE_APPROVAL_OUTCOMES.executionFailed);
      assert.equal(res.approval.executionStatus, SCHEDULE_APPROVAL_EXECUTION_STATUSES.failed);
      assert.equal(readFileSync(newFile, "utf8"), "user_draft=keep-me\n");
    } finally {
      store.close();
    }
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("runtime.approval.default=deny 预检直接返回 policyDenied 且不消费审批，显式 override 可恢复放行", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-stage2a-default-deny-")));
  const workdir = join(root, "workspace");
  const ledgerDir = join(root, "scheduler");
  const targetFile = join(workdir, "keep-me.txt");

  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(workdir, { recursive: true });
    writeFileSync(targetFile, "safe", "utf8");
    const store = new ScheduleStore(ledgerDir);
    try {
      store.createSchedule(
        {
          name: "全局拒绝预检验证",
          prompt: "删除文件",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
        },
        10_000,
      );
      const [claim] = store.claimDue({ workerId: "w1", nowMs: 10_000, limit: 1 });
      assert.ok(claim);
      store.beginInvocation(claim.invocation.id, claim.ownershipToken, 10_100, {
        pid: process.pid,
        startToken: "tok-default-deny",
      });
      store.completeInvocation({
        id: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        status: "needs_confirmation",
        nowMs: 10_200,
        pendingActions: ["roll.bash"],
        pendingApprovalActions: runtime.prepareScheduleApprovalActions([
          {
            agentName: "roll",
            toolName: "bash",
            input: { command: `rm "${targetFile}"`, workdir },
            reason: "破坏性操作",
          },
        ]),
      });
      const [pending] = store.listApprovals({ decision: "pending", nowMs: 10_300 });
      assert.ok(pending);

      const base = makeConfig(root);
      const defaultDenyConfig: RollConfig = {
        ...base,
        runtime: {
          ...base.runtime,
          approval: { default: "deny", overrides: {} },
        },
      };
      const blocked = await executeScheduledApproval({
        store,
        runtime,
        approvalId: pending.id,
        skipContinuation: true,
        loadConfigForApproval: () => defaultDenyConfig,
        now: () => 11_000,
      });
      assert.equal(blocked.outcome, EXECUTE_APPROVAL_OUTCOMES.policyDenied);
      assert.equal(blocked.approval.decision, "pending");
      assert.equal(blocked.approval.executionStatus, "not_started");
      assert.equal(existsSync(targetFile), true);

      // 给 roll.bash 配了显式 override=confirm 时不受 default=deny 阻断，仍可放行执行
      const overrideAllowedConfig: RollConfig = {
        ...base,
        runtime: {
          ...base.runtime,
          approval: { default: "deny", overrides: { "roll.bash": "confirm" } },
        },
      };
      const approved = await executeScheduledApproval({
        store,
        runtime,
        approvalId: pending.id,
        skipContinuation: true,
        loadConfigForApproval: () => overrideAllowedConfig,
        now: () => 12_000,
      });
      assert.equal(approved.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      assert.equal(
        approved.approval.executionStatus,
        SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded,
      );
      assert.equal(existsSync(targetFile), false);
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("审批续跑完成通知：双窗口最后两审批并发收尾每轮仅发一次、仅开桌面亦可达、跳过续跑/手跑/任务关闭均不误报、多轮 A→C 收尾正常触发", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-completion-approval-e2e-")));
  const workdir = join(root, "workspace");
  const ledgerDir = join(root, "scheduler");
  const threadsDir = join(root, "threads");
  const previousHome = process.env.HOME;
  process.env.HOME = root;

  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(workdir, { recursive: true });

    const seedThread = async (
      threadId: string,
      title: string,
      target: {
        readonly scheduleId: string;
        readonly invocationId: string;
        readonly attempt: number;
        readonly name: string;
        readonly scheduledForMs: number;
      },
    ) => {
      const threadStore = new runtime.ThreadStore(threadsDir);
      try {
        const engine = new runtime.ConversationEngine({
          settings: {
            maxSteps: 4,
            turnTimeoutMs: 30_000,
            compaction: DEFAULT_CONFIG.runtime.compaction,
            shell: { ...DEFAULT_CONFIG.runtime.shell, enabled: false },
            instructions: "off",
          },
          provider: "test",
          modelName: "scripted-model",
          model: createScriptedModel(() => textReplyParts("seed")).model,
          sources: [],
          store: threadStore,
          hostMode: "background",
          workdir,
        });
        const session = await engine.createSession({
          id: threadId,
          title,
          origin: {
            kind: "scheduled",
            scheduleId: target.scheduleId,
            invocationId: target.invocationId,
            attempt: target.attempt,
            name: target.name,
            cwd: workdir,
            scheduledFor: new Date(target.scheduledForMs).toISOString(),
            ledgerDir,
          },
        });
        await session.close();
        await engine.dispose();
      } finally {
        threadStore.close();
      }
    };

    // 场景 1：双窗口并发收尾同轮最后两个审批 A & B（两个独立 ScheduleStore 连接同时执行 executeScheduledApproval）
    const store1 = new ScheduleStore(ledgerDir);
    const store2 = new ScheduleStore(ledgerDir);
    try {
      const schedConcurrent = store1.createSchedule(
        {
          name: "双审批并发",
          prompt: "执行 A 和 B",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
          notifyOnComplete: "on",
        },
        10_000,
      );
      const [claim] = store1.claimDue({ workerId: "w1", nowMs: 10_000, limit: 1 });
      assert.ok(claim);
      await seedThread("thr-concurrent", "[定时] 双审批并发", {
        scheduleId: schedConcurrent.id,
        invocationId: claim.invocation.id,
        attempt: claim.invocation.attempt,
        name: schedConcurrent.name,
        scheduledForMs: claim.invocation.scheduledForMs,
      });
      store1.beginInvocation(claim.invocation.id, claim.ownershipToken, 10_010, {
        pid: process.pid,
        startToken: "tok-conc",
      });
      store1.completeInvocation({
        id: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        status: "needs_confirmation",
        nowMs: 10_020,
        threadId: "thr-concurrent",
        threadsDir,
        outputExcerpt: "wait",
        pendingActions: ["roll.bash", "roll.bash"],
        pendingApprovalActions: runtime.prepareScheduleApprovalActions([
          {
            agentName: "roll",
            toolName: "bash",
            input: { command: `touch "${join(workdir, "a.done")}"`, workdir },
            reason: "需要确认 A",
          },
          {
            agentName: "roll",
            toolName: "bash",
            input: { command: `touch "${join(workdir, "b.done")}"`, workdir },
            reason: "需要确认 B",
          },
        ]),
      });
      const [approvalA, approvalB] = store1.listApprovalsByInvocation(
        claim.invocation.id,
        1,
        10_025,
      );
      assert.ok(approvalA && approvalB);

      const base = makeConfig(root, { "roll.bash": "confirm" });
      const notifyConfig: RollConfig = {
        ...base,
        scheduler: {
          ...base.scheduler,
          notifications: {
            desktop: true,
            onComplete: false, // 由任务 notifyOnComplete="on" 覆盖开启
            cooldownMs: 1_800_000,
            webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/conc",
            webhookFormat: "feishu",
          },
        },
      };

      const desktops: DesktopNotificationMessage[] = [];
      const feishuBodies: Array<Record<string, unknown>> = [];
      const sharedNotifyDeps = {
        sendDesktop: async (msg: DesktopNotificationMessage) => {
          desktops.push(msg);
        },
        fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
          feishuBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(JSON.stringify({ code: 0 }), { status: 200 });
        }) as typeof fetch,
      };
      const fakeResolveLlm = async () => ({
        provider: "test",
        modelName: "scripted-model",
        model: createScriptedModel(() => textReplyParts("SECRET_CONT_BODY_NEVER_LEAK")).model,
        toolSchemaPolicy: () => true,
      });

      const [resA, resB] = await Promise.all([
        executeScheduledApproval({
          store: store1,
          runtime,
          approvalId: approvalA.id,
          loadConfigForApproval: () => notifyConfig,
          resolveLlm: fakeResolveLlm,
          notificationDeps: sharedNotifyDeps,
          now: () => 11_000,
        }),
        executeScheduledApproval({
          store: store2,
          runtime,
          approvalId: approvalB.id,
          loadConfigForApproval: () => notifyConfig,
          resolveLlm: fakeResolveLlm,
          notificationDeps: sharedNotifyDeps,
          now: () => 11_005,
        }),
      ]);
      assert.equal(resA.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      assert.equal(resB.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      assert.equal(existsSync(join(workdir, "a.done")), true);
      assert.equal(existsSync(join(workdir, "b.done")), true);
      // 并发双窗口收尾，桌面与飞书均严格只发 1 次，且绝不泄露续跑正文
      assert.equal(desktops.length, 1);
      assert.equal(feishuBodies.length, 1);
      assert.equal(feishuBodies[0]?.msg_type, "interactive");
      const cardJson = JSON.stringify(feishuBodies[0]?.card);
      assert.match(cardJson, /Roll 定时任务已完成/u);
      assert.match(cardJson, /续跑完成/u);
      assert.match(cardJson, /roll chat --view /u);
      assert.equal(cardJson.includes("SECRET_CONT_BODY_NEVER_LEAK"), false);
      assert.equal((desktops[0]?.body ?? "").includes("SECRET_CONT_BODY_NEVER_LEAK"), false);

      // 场景 2：仅开桌面（无 Webhook）+ 多轮连续审批 A → C：A 续跑产生 C 时不发完成通知，C 续跑完成时仅发 1 次桌面完成提醒
      const chainSched = store1.createSchedule(
        {
          name: "多轮连续审批",
          prompt: "A 然后 C",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
          notifyOnComplete: "inherit",
        },
        20_000,
      );
      const [chainClaim] = store1.claimDue({ workerId: "w1", nowMs: 20_000, limit: 1 });
      assert.ok(chainClaim);
      await seedThread("thr-chain", "[定时] 多轮连续审批", {
        scheduleId: chainSched.id,
        invocationId: chainClaim.invocation.id,
        attempt: chainClaim.invocation.attempt,
        name: chainSched.name,
        scheduledForMs: chainClaim.invocation.scheduledForMs,
      });
      store1.beginInvocation(chainClaim.invocation.id, chainClaim.ownershipToken, 20_010, {
        pid: process.pid,
        startToken: "tok-chain",
      });
      store1.completeInvocation({
        id: chainClaim.invocation.id,
        ownershipToken: chainClaim.ownershipToken,
        status: "needs_confirmation",
        nowMs: 20_020,
        threadId: "thr-chain",
        threadsDir,
        outputExcerpt: "wait-a",
        pendingActions: ["roll.bash"],
        pendingApprovalActions: runtime.prepareScheduleApprovalActions([
          {
            agentName: "roll",
            toolName: "bash",
            input: { command: `touch "${join(workdir, "chain-a.done")}"`, workdir },
            reason: "阶段 A",
          },
        ]),
      });
      const [chainA] = store1.listApprovalsByInvocation(chainClaim.invocation.id, 1, 20_025);
      assert.ok(chainA);

      const desktopOnlyConfig: RollConfig = {
        ...base,
        scheduler: {
          ...base.scheduler,
          notifications: {
            desktop: true,
            onComplete: true,
            cooldownMs: 1_800_000,
            webhookFormat: "json",
          },
        },
      };
      const chainDesktops: DesktopNotificationMessage[] = [];
      const chainStep1 = await executeScheduledApproval({
        store: store1,
        runtime,
        approvalId: chainA.id,
        loadConfigForApproval: () => desktopOnlyConfig,
        resolveLlm: async () => ({
          provider: "test",
          modelName: "scripted-model",
          model: createScriptedModel((_opts, callIdx) =>
            callIdx === 0
              ? toolCallParts("tc-c", "roll__bash", {
                  command: `touch "${join(workdir, "chain-c.done")}"`,
                  workdir,
                })
              : textReplyParts("需要继续确认 C"),
          ).model,
          toolSchemaPolicy: () => true,
        }),
        notificationDeps: {
          sendDesktop: async (msg) => {
            chainDesktops.push(msg);
          },
        },
        now: () => 21_000,
      });
      assert.equal(chainStep1.outcome, EXECUTE_APPROVAL_OUTCOMES.needsConfirmation);
      assert.equal(chainStep1.followUpApprovals?.length, 1);
      // 仅收到 C 的待放行桌面通知，没有收到完成通知
      assert.equal(chainDesktops.filter((m) => m.title.includes("完成")).length, 0);

      const chainC = chainStep1.followUpApprovals![0]!;
      const chainStep2 = await executeScheduledApproval({
        store: store1,
        runtime,
        approvalId: chainC.id,
        loadConfigForApproval: () => desktopOnlyConfig,
        resolveLlm: async () => ({
          provider: "test",
          modelName: "scripted-model",
          model: createScriptedModel(() => textReplyParts("全部收尾完毕")).model,
          toolSchemaPolicy: () => true,
        }),
        notificationDeps: {
          sendDesktop: async (msg) => {
            chainDesktops.push(msg);
          },
        },
        now: () => 22_000,
      });
      assert.equal(chainStep2.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      const completionDesktops = chainDesktops.filter((m) => m.title.includes("续跑完成"));
      assert.equal(completionDesktops.length, 1);
      assert.match(completionDesktops[0]?.title ?? "", /多轮连续审批/u);

      // 场景 3：仅执行不续跑（skipContinuation）与手动 run-now（mode=manual）与任务关闭（notifyOnComplete=off）均不发完成通知
      const offDesktops: DesktopNotificationMessage[] = [];
      const manualInv = store1.enqueueManualInvocation(schedConcurrent.id, 30_000);
      const [manualClaim] = store1.claimDue({ workerId: "w1", nowMs: 30_000, limit: 1 });
      assert.ok(manualClaim && manualClaim.invocation.id === manualInv.id);
      store1.beginInvocation(manualInv.id, manualClaim.ownershipToken, 30_010, {
        pid: process.pid,
        startToken: "tok-manual",
      });
      await seedThread("thr-manual", "[定时] 手动运行", {
        scheduleId: schedConcurrent.id,
        invocationId: manualInv.id,
        attempt: manualClaim.invocation.attempt,
        name: schedConcurrent.name,
        scheduledForMs: manualClaim.invocation.scheduledForMs,
      });
      store1.completeInvocation({
        id: manualInv.id,
        ownershipToken: manualClaim.ownershipToken,
        status: "needs_confirmation",
        nowMs: 30_020,
        threadId: "thr-manual",
        threadsDir,
        outputExcerpt: "manual-wait",
        pendingActions: ["roll.bash"],
        pendingApprovalActions: runtime.prepareScheduleApprovalActions([
          {
            agentName: "roll",
            toolName: "bash",
            input: { command: `touch "${join(workdir, "manual.done")}"`, workdir },
            reason: "手动试跑",
          },
        ]),
      });
      const [manualApproval] = store1.listApprovalsByInvocation(manualInv.id, 1, 30_025);
      assert.ok(manualApproval);
      const manualRes = await executeScheduledApproval({
        store: store1,
        runtime,
        approvalId: manualApproval.id,
        loadConfigForApproval: () => desktopOnlyConfig,
        resolveLlm: fakeResolveLlm,
        notificationDeps: {
          sendDesktop: async (msg) => {
            offDesktops.push(msg);
          },
        },
        now: () => 31_000,
      });
      assert.equal(manualRes.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      assert.equal(offDesktops.length, 0);

      // skipContinuation（仅执行不续跑）不发完成通知
      const schedSkip = store1.createSchedule(
        {
          name: "仅执行不续跑任务",
          prompt: "p",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
          notifyOnComplete: "on",
        },
        35_000,
      );
      const [skipClaim] = store1.claimDue({ workerId: "w1", nowMs: 35_000, limit: 1 });
      assert.ok(skipClaim && skipClaim.schedule.id === schedSkip.id);
      store1.beginInvocation(skipClaim.invocation.id, skipClaim.ownershipToken, 35_010, {
        pid: process.pid,
        startToken: "tok-skip",
      });
      await seedThread("thr-skip", "[定时] 仅执行不续跑任务", {
        scheduleId: schedSkip.id,
        invocationId: skipClaim.invocation.id,
        attempt: skipClaim.invocation.attempt,
        name: schedSkip.name,
        scheduledForMs: skipClaim.invocation.scheduledForMs,
      });
      store1.completeInvocation({
        id: skipClaim.invocation.id,
        ownershipToken: skipClaim.ownershipToken,
        status: "needs_confirmation",
        nowMs: 35_020,
        threadId: "thr-skip",
        threadsDir,
        outputExcerpt: "skip-wait",
        pendingActions: ["roll.bash"],
        pendingApprovalActions: runtime.prepareScheduleApprovalActions([
          {
            agentName: "roll",
            toolName: "bash",
            input: { command: `touch "${join(workdir, "skip.done")}"`, workdir },
            reason: "跳过续跑测试",
          },
        ]),
      });
      const [skipApproval] = store1.listApprovalsByInvocation(skipClaim.invocation.id, 1, 35_025);
      assert.ok(skipApproval);
      const skipRes = await executeScheduledApproval({
        store: store1,
        runtime,
        approvalId: skipApproval.id,
        skipContinuation: true,
        loadConfigForApproval: () => desktopOnlyConfig,
        resolveLlm: fakeResolveLlm,
        notificationDeps: {
          sendDesktop: async (msg) => {
            offDesktops.push(msg);
          },
        },
        now: () => 36_000,
      });
      assert.equal(skipRes.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      assert.equal(skipRes.approval.continuationStatus, "skipped");
      assert.equal(existsSync(join(workdir, "skip.done")), true);
      assert.equal(offDesktops.length, 0);

      // notifyOnComplete="off" 抑制全局 onComplete=true
      const schedOff = store1.createSchedule(
        {
          name: "关闭完成通知的任务",
          prompt: "p",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
          notifyOnComplete: "off",
        },
        40_000,
      );
      const [offClaim] = store1.claimDue({ workerId: "w1", nowMs: 40_000, limit: 1 });
      assert.ok(offClaim && offClaim.schedule.id === schedOff.id);
      store1.beginInvocation(offClaim.invocation.id, offClaim.ownershipToken, 40_010, {
        pid: process.pid,
        startToken: "tok-off",
      });
      await seedThread("thr-off", "[定时] 关闭完成通知的任务", {
        scheduleId: schedOff.id,
        invocationId: offClaim.invocation.id,
        attempt: offClaim.invocation.attempt,
        name: schedOff.name,
        scheduledForMs: offClaim.invocation.scheduledForMs,
      });
      store1.completeInvocation({
        id: offClaim.invocation.id,
        ownershipToken: offClaim.ownershipToken,
        status: "needs_confirmation",
        nowMs: 40_020,
        threadId: "thr-off",
        threadsDir,
        outputExcerpt: "off-wait",
        pendingActions: ["roll.bash"],
        pendingApprovalActions: runtime.prepareScheduleApprovalActions([
          {
            agentName: "roll",
            toolName: "bash",
            input: { command: `touch "${join(workdir, "off.done")}"`, workdir },
            reason: "关闭测试",
          },
        ]),
      });
      const [offApproval] = store1.listApprovalsByInvocation(offClaim.invocation.id, 1, 40_025);
      assert.ok(offApproval);
      const offRes = await executeScheduledApproval({
        store: store1,
        runtime,
        approvalId: offApproval.id,
        loadConfigForApproval: () => desktopOnlyConfig,
        resolveLlm: fakeResolveLlm,
        notificationDeps: {
          sendDesktop: async (msg) => {
            offDesktops.push(msg);
          },
        },
        now: () => 41_000,
      });
      assert.equal(offRes.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      assert.equal(offDesktops.length, 0);

      // 场景 4：同轮两项审批部分拒绝（先拒 A 再批 B vs 先批 B 再拒 A）两种顺序均不误报整轮完成
      const mixedJsonEvents: Array<Record<string, unknown>> = [];
      const mixedDesktops: DesktopNotificationMessage[] = [];
      const mixedJsonConfig: RollConfig = {
        ...base,
        scheduler: {
          ...base.scheduler,
          notifications: {
            desktop: true,
            onComplete: true,
            cooldownMs: 1_800_000,
            webhookUrl: "https://hook.example.test/mixed",
            webhookFormat: "json",
          },
        },
      };
      const mixedDeps = {
        sendDesktop: async (msg: DesktopNotificationMessage) => {
          mixedDesktops.push(msg);
        },
        fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
          mixedJsonEvents.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response("ok", { status: 200 });
        }) as typeof fetch,
      };
      const setupTwoWriteApprovals = async (tag: string, nowBase: number) => {
        const sched = store1.createSchedule(
          {
            name: `MIXED-${tag}`,
            prompt: "写两个文件",
            cwd: workdir,
            trigger: createIntervalTrigger("1h"),
            maxRounds: 1,
            fireImmediately: true,
            notifyOnComplete: "on",
          },
          nowBase,
        );
        const [cl] = store1.claimDue({ workerId: "w1", nowMs: nowBase, limit: 1 });
        assert.ok(cl && cl.schedule.id === sched.id);
        store1.beginInvocation(cl.invocation.id, cl.ownershipToken, nowBase + 10, {
          pid: process.pid,
          startToken: `tok-${tag}`,
        });
        await seedThread(`thr-mixed-${tag}`, `[定时] MIXED-${tag}`, {
          scheduleId: sched.id,
          invocationId: cl.invocation.id,
          attempt: cl.invocation.attempt,
          name: sched.name,
          scheduledForMs: cl.invocation.scheduledForMs,
        });
        store1.completeInvocation({
          id: cl.invocation.id,
          ownershipToken: cl.ownershipToken,
          status: "needs_confirmation",
          nowMs: nowBase + 20,
          threadId: `thr-mixed-${tag}`,
          threadsDir,
          outputExcerpt: "wait-two",
          pendingActions: ["roll.bash", "roll.bash"],
          pendingApprovalActions: runtime.prepareScheduleApprovalActions([
            {
              agentName: "roll",
              toolName: "bash",
              input: { command: `touch "${join(workdir, `mixed-${tag}-a.done`)}"`, workdir },
              reason: "配置要求确认",
            },
            {
              agentName: "roll",
              toolName: "bash",
              input: { command: `touch "${join(workdir, `mixed-${tag}-b.done`)}"`, workdir },
              reason: "配置要求确认",
            },
          ]),
        });
        const [apA, apB] = store1.listApprovalsByInvocation(cl.invocation.id, 1, nowBase + 25);
        assert.ok(apA && apB);
        return { apA, apB };
      };

      // 顺序 1：先拒绝 A，再批准 B 并续跑完成 → 0 次完成通知
      const order1 = await setupTwoWriteApprovals("reject-then-approve", 50_000);
      const rej1 = store1.rejectApproval({ id: order1.apA.id, note: "跳过 A", nowMs: 50_100 });
      assert.equal(rej1.outcome, "rejected");
      const app1 = await executeScheduledApproval({
        store: store1,
        runtime,
        approvalId: order1.apB.id,
        loadConfigForApproval: () => mixedJsonConfig,
        resolveLlm: fakeResolveLlm,
        notificationDeps: mixedDeps,
        now: () => 50_200,
      });
      assert.equal(app1.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      assert.equal(existsSync(join(workdir, "mixed-reject-then-approve-a.done")), false);
      assert.equal(existsSync(join(workdir, "mixed-reject-then-approve-b.done")), true);
      assert.equal(mixedDesktops.length, 0);
      assert.equal(mixedJsonEvents.length, 0);

      // 顺序 2：先批准 B 并续跑完成，再拒绝 A → 最终账本一致，同样 0 次完成通知
      const order2 = await setupTwoWriteApprovals("approve-then-reject", 60_000);
      const app2 = await executeScheduledApproval({
        store: store1,
        runtime,
        approvalId: order2.apB.id,
        loadConfigForApproval: () => mixedJsonConfig,
        resolveLlm: fakeResolveLlm,
        notificationDeps: mixedDeps,
        now: () => 60_100,
      });
      assert.equal(app2.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      const rej2 = store1.rejectApproval({ id: order2.apA.id, note: "跳过 A", nowMs: 60_200 });
      assert.equal(rej2.outcome, "rejected");
      assert.equal(existsSync(join(workdir, "mixed-approve-then-reject-a.done")), false);
      assert.equal(existsSync(join(workdir, "mixed-approve-then-reject-b.done")), true);
      assert.equal(mixedDesktops.length, 0);
      assert.equal(mixedJsonEvents.length, 0);

      // 场景 5：共 2 轮任务：第 1 轮挂起等审批、第 2 轮自动完成（任务累计 2/2 已结束），之后再放行第 1 轮，
      // 补发的第 1 轮必须携带 rounds={round:1,max:2,isFinal:false}，桌面与飞书绝不将其说成第 2/2 轮或最后一轮
      const lateSched = store1.createSchedule(
        {
          name: "REPLAY",
          prompt: "每分钟一次共两轮",
          cwd: workdir,
          trigger: createIntervalTrigger("1m"),
          maxRounds: 2,
          fireImmediately: true,
          notifyOnComplete: "on",
        },
        70_000,
      );
      const [round1Claim] = store1.claimDue({ workerId: "w1", nowMs: 70_000, limit: 1 });
      assert.ok(round1Claim && round1Claim.schedule.id === lateSched.id);
      assert.equal(round1Claim.invocation.roundNumber, 1);
      store1.beginInvocation(round1Claim.invocation.id, round1Claim.ownershipToken, 70_010, {
        pid: process.pid,
        startToken: "tok-late-r1",
      });
      await seedThread("thr-late-r1", "[定时] REPLAY", {
        scheduleId: lateSched.id,
        invocationId: round1Claim.invocation.id,
        attempt: round1Claim.invocation.attempt,
        name: lateSched.name,
        scheduledForMs: round1Claim.invocation.scheduledForMs,
      });
      store1.completeInvocation({
        id: round1Claim.invocation.id,
        ownershipToken: round1Claim.ownershipToken,
        status: "needs_confirmation",
        nowMs: 70_020,
        threadId: "thr-late-r1",
        threadsDir,
        outputExcerpt: "round 1 waiting",
        pendingActions: ["roll.bash"],
        pendingApprovalActions: runtime.prepareScheduleApprovalActions([
          {
            agentName: "roll",
            toolName: "bash",
            input: { command: `touch "${join(workdir, "late-r1.done")}"`, workdir },
            reason: "配置要求确认",
          },
        ]),
      });
      const [round1Approval] = store1.listApprovalsByInvocation(
        round1Claim.invocation.id,
        1,
        70_025,
      );
      assert.ok(round1Approval);

      // 第 2 轮自动触发并直接完成（任务累计 roundsStarted 变为 2，status 变为 completed）
      const [round2Claim] = store1.claimDue({ workerId: "w1", nowMs: 130_000, limit: 1 });
      assert.ok(round2Claim && round2Claim.schedule.id === lateSched.id);
      assert.equal(round2Claim.invocation.roundNumber, 2);
      store1.beginInvocation(round2Claim.invocation.id, round2Claim.ownershipToken, 130_010, {
        pid: process.pid,
        startToken: "tok-late-r2",
      });
      store1.completeInvocation({
        id: round2Claim.invocation.id,
        ownershipToken: round2Claim.ownershipToken,
        status: "completed",
        nowMs: 130_050,
        threadId: "thr-late-r2",
        outputExcerpt: "round 2 done",
      });
      const exhaustedSchedule = store1.getSchedule(lateSched.id);
      assert.equal(exhaustedSchedule?.roundsStarted, 2);
      assert.equal(exhaustedSchedule?.status, "completed");

      // 现在才放行第 1 轮审批：验证 JSON 与桌面/飞书卡片均准确显示第 1/2 轮，而非第 2/2 轮或最后一轮
      const lateDesktops: DesktopNotificationMessage[] = [];
      const lateJsonPayloads: Array<Record<string, unknown>> = [];
      const lateRes = await executeScheduledApproval({
        store: store1,
        runtime,
        approvalId: round1Approval.id,
        loadConfigForApproval: () => mixedJsonConfig,
        resolveLlm: fakeResolveLlm,
        notificationDeps: {
          sendDesktop: async (msg) => {
            lateDesktops.push(msg);
          },
          fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
            lateJsonPayloads.push(
              JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
            );
            return new Response("ok", { status: 200 });
          }) as typeof fetch,
        },
        now: () => 131_000,
      });
      assert.equal(lateRes.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      assert.equal(lateDesktops.length, 1);
      assert.equal(lateJsonPayloads.length, 1);
      assert.deepEqual(lateJsonPayloads[0]?.rounds, { round: 1, max: 2, isFinal: false });
      assert.match(lateDesktops[0]?.body ?? "", /第 1\/2 轮/u);
      assert.equal((lateDesktops[0]?.body ?? "").includes("第 2/2 轮"), false);
      assert.equal((lateDesktops[0]?.body ?? "").includes("最后一轮"), false);
      assert.equal((lateDesktops[0]?.body ?? "").includes("已结束"), false);
    } finally {
      store1.close();
      store2.close();
    }
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("兼容升级过渡期遗留的旧派生续跑线程：原地续跑完成且不再克隆新会话，原线程被占用超时时清晰报错", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-approval-legacy-and-lock-")));
  const workdir = join(root, "workspace");
  const ledgerDir = join(root, "scheduler");
  const threadsDir = join(root, "threads");
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(workdir, { recursive: true });
    const config = makeConfig(root, { "roll.bash": "confirm" });
    const store = new ScheduleStore(ledgerDir);
    try {
      const sched = store.createSchedule(
        {
          name: "过渡兼容测试",
          prompt: "执行两步",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
        },
        10_000,
      );
      const [claim] = store.claimDue({ workerId: "w1", nowMs: 10_000, limit: 1 });
      assert.ok(claim);
      store.beginInvocation(claim.invocation.id, claim.ownershipToken, 10_010, {
        pid: process.pid,
        startToken: "tok-legacy",
      });

      // 构造原定时线程与升级前旧版 fork 出来的派生续跑线程
      const ts = new runtime.ThreadStore(threadsDir);
      let legacyForkId = "";
      try {
        const origId = ts.createThread({
          title: "[定时] 过渡兼容测试",
          origin: {
            kind: "scheduled",
            scheduleId: sched.id,
            invocationId: claim.invocation.id,
            attempt: 1,
            name: sched.name,
            cwd: workdir,
            scheduledFor: new Date(10_000).toISOString(),
            ledgerDir,
          },
        });
        legacyForkId = ts.forkSnapshot(ts.readSnapshot(origId), {
          title: "续跑：过渡兼容测试",
        });
      } finally {
        ts.close();
      }

      store.completeInvocation({
        id: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        status: "needs_confirmation",
        nowMs: 10_020,
        threadId: legacyForkId,
        threadsDir,
        outputExcerpt: "wait",
        pendingActions: ["roll.bash"],
        pendingApprovalActions: runtime.prepareScheduleApprovalActions([
          {
            agentName: "roll",
            toolName: "bash",
            input: { command: `touch "${join(workdir, "legacy.done")}"`, workdir },
            reason: "遗留二级审批",
          },
          {
            agentName: "roll",
            toolName: "bash",
            input: { command: `touch "${join(workdir, "busy.done")}"`, workdir },
            reason: "占用超时验证",
          },
        ]),
      });

      const [apLegacy, apBusy] = store.listApprovalsByInvocation(claim.invocation.id, 1, 10_025);
      assert.ok(apLegacy && apBusy);

      const resLegacy = await executeScheduledApproval({
        store,
        runtime,
        approvalId: apLegacy.id,
        loadConfigForApproval: () => config,
        resolveLlm: async () => ({
          provider: "test",
          modelName: "scripted-model",
          model: createScriptedModel(() => textReplyParts("过渡续跑完成")).model,
          toolSchemaPolicy: () => true,
        }),
        now: () => 11_000,
      });
      assert.equal(resLegacy.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      assert.equal(resLegacy.approval.continuationThreadId, legacyForkId);
      assert.equal(existsSync(join(workdir, "legacy.done")), true);

      // 总线程数保持 2（原线程 + 遗留旧 fork），没有新增第 3 条会话
      const reader = new runtime.ThreadStore(threadsDir, { readOnly: true });
      try {
        assert.equal(reader.listThreads().length, 2);
      } finally {
        reader.close();
      }

      // 模拟原线程持续被外部会话占用，验证在 continuationLockWaitMs 内超时并返回 continuation-failed（但已批操作本身成功保留）
      const blocker = new runtime.ThreadStore(threadsDir, {
        ownership: {
          identity: `peer-${String(process.pid)}`,
          owner: { kind: "chat", label: "peer" },
          probe: () => "alive",
        },
      });
      const hold = blocker.retainSession(legacyForkId);
      try {
        const resBusy = await executeScheduledApproval({
          store,
          runtime,
          approvalId: apBusy.id,
          loadConfigForApproval: () => config,
          resolveLlm: async () => ({
            provider: "test",
            modelName: "scripted-model",
            model: createScriptedModel(() => textReplyParts("unreachable")).model,
            toolSchemaPolicy: () => true,
          }),
          continuationLockWaitMs: 60,
          continuationLockPollMs: 20,
          now: () => 12_000,
        });
        assert.equal(resBusy.outcome, EXECUTE_APPROVAL_OUTCOMES.continuationFailed);
        assert.equal(
          resBusy.approval.executionStatus,
          SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded,
        );
        assert.equal(existsSync(join(workdir, "busy.done")), true);
        assert.match(resBusy.error ?? "", /占用/u);
        assert.match(resBusy.error ?? "", /roll chat --from-run /u);
        assert.equal((resBusy.error ?? "").includes("请稍后重试"), false);
      } finally {
        hold?.release();
        blocker.close();
      }
    } finally {
      store.close();
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});

test("持锁后刷新防重放快照：B 拿锁前另一进程 A 提交新动作并释放后，B 无需冲突重试也能硬拦截 A 已完成的动作", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-approval-toctou-")));
  const workdir = join(root, "workspace");
  const ledgerDir = join(root, "scheduler");
  const threadsDir = join(root, "threads");
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const sideEffectLog = join(workdir, "peer-step-x.log");
  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(workdir, { recursive: true });
    const config = makeConfig(root, { "roll.bash": "confirm" });
    const store = new ScheduleStore(ledgerDir);
    try {
      const sched = store.createSchedule(
        {
          name: "持锁快照防重放",
          prompt: "并发执行两项审批",
          cwd: workdir,
          trigger: createIntervalTrigger("1h"),
          fireImmediately: true,
        },
        10_000,
      );
      const [claim] = store.claimDue({ workerId: "w1", nowMs: 10_000, limit: 1 });
      assert.ok(claim);
      store.beginInvocation(claim.invocation.id, claim.ownershipToken, 10_010, {
        pid: process.pid,
        startToken: "tok-toctou",
      });

      const threadId = "thr-toctou-1";
      const seedStore = new runtime.ThreadStore(threadsDir);
      try {
        seedStore.createThread({
          id: threadId,
          title: "[定时] 持锁快照防重放",
          origin: {
            kind: "scheduled",
            scheduleId: sched.id,
            invocationId: claim.invocation.id,
            attempt: 1,
            name: sched.name,
            cwd: workdir,
            scheduledFor: new Date(10_000).toISOString(),
            ledgerDir,
          },
        });
      } finally {
        seedStore.close();
      }

      store.completeInvocation({
        id: claim.invocation.id,
        ownershipToken: claim.ownershipToken,
        status: "needs_confirmation",
        nowMs: 10_020,
        threadId,
        threadsDir,
        outputExcerpt: "wait",
        pendingActions: ["roll.bash"],
        pendingApprovalActions: runtime.prepareScheduleApprovalActions([
          {
            agentName: "roll",
            toolName: "bash",
            input: { command: `touch "${join(workdir, "b-approved.done")}"`, workdir },
            reason: "待审批 B",
          },
        ]),
      });
      const [approvalB] = store.listApprovalsByInvocation(claim.invocation.id, 1, 10_025);
      assert.ok(approvalB);

      const replayCmd = `printf 'X\\n' >> "${sideEffectLog}"`;
      const contModel = createScriptedModel((_opts, idx) => {
        if (idx === 0) {
          // 续跑模型试图重放同轮另一并发续跑 A 刚刚提交进线程的动作
          return toolCallParts("replay-peer-x", "roll__bash", {
            command: replayCmd,
            workdir,
          });
        }
        return textReplyParts("已跳过重复动作并完成收尾");
      });

      const res = await executeScheduledApproval({
        store,
        runtime,
        approvalId: approvalB.id,
        loadConfigForApproval: () => config,
        resolveLlm: async () => {
          // 精确交错窗口：B 已打开 ThreadStore、尚未获取线程锁；此时另一进程 A 抢先通过真实引擎
          // 原地续写该线程并成功执行 step-x，随后释放锁，让 B 接下来无冲突直接拿锁。
          const peerConfig = makeConfig(root, { "roll.bash": "auto" });
          const peerStore = new runtime.ThreadStore(threadsDir);
          const peerEngine = new runtime.ConversationEngine({
            settings: {
              maxSteps: 4,
              turnTimeoutMs: 30_000,
              compaction: DEFAULT_CONFIG.runtime.compaction,
              shell: peerConfig.runtime.shell,
              instructions: "off",
            },
            provider: "test",
            modelName: "scripted-model",
            model: createScriptedModel((_opts, peerIdx) =>
              peerIdx === 0
                ? toolCallParts("peer-call-x", "roll__bash", { command: replayCmd, workdir })
                : textReplyParts("A 已完成 step-x"),
            ).model,
            sources: [],
            store: peerStore,
            policy: new runtime.ConfigurableToolPolicy({
              defaultMode: "auto",
              overrides: { "roll.bash": "auto" },
            }),
            hostMode: "background",
            workdir,
          });
          try {
            const peerSession = await peerEngine.resumeScheduledContinuationSession(threadId, {
              scheduleId: sched.id,
              invocationId: claim.invocation.id,
              attempt: 1,
            });
            try {
              const peerEvents: unknown[] = [];
              for await (const event of peerSession.send("执行 step-x")) {
                peerEvents.push(event);
              }
              assert.ok(peerEvents.length > 0);
            } finally {
              await peerSession.close();
            }
          } finally {
            await peerEngine.dispose();
            peerStore.close();
          }
          assert.equal(readFileSync(sideEffectLog, "utf8").trim().split("\n").length, 1);
          return {
            provider: "test",
            modelName: "scripted-model",
            model: contModel.model,
            toolSchemaPolicy: () => true,
          };
        },
        now: () => 11_000,
      });

      assert.equal(res.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
      assert.equal(res.followUpApprovals, undefined);
      assert.equal(existsSync(join(workdir, "b-approved.done")), true);
      // 关键断言：A 刚刚落盘的 step-x 被持锁后刷新的防重放指纹硬拦截，日志严格保持 1 行
      assert.equal(readFileSync(sideEffectLog, "utf8").trim().split("\n").length, 1);
    } finally {
      store.close();
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});

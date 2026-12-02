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
      // 核心断言 3：续跑成功完成并派生了独立线程（原执行线程只读不变）
      assert.equal(
        approvedResult.approval.continuationStatus,
        SCHEDULE_APPROVAL_CONTINUATION_STATUSES.completed,
      );
      assert.ok(approvedResult.approval.continuationThreadId);
      assert.notEqual(approvedResult.approval.continuationThreadId, approvalB.threadId);
      assert.match(approvedResult.approval.continuationOutputExcerpt ?? "", /全部收尾完成/u);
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

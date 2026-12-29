import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import {
  APPROVED_TOOL_EXECUTION_STATUSES,
  BEGIN_APPROVAL_EXECUTION_OUTCOMES,
  SCHEDULER_LIMITS,
  SCHEDULE_APPROVAL_CONTINUATION_STATUSES,
  SCHEDULE_APPROVAL_EXECUTION_STATUSES,
  type ApprovedToolExecutionResult,
  type ExecutorIdentity,
  type RawPendingApprovalAction,
  type ScheduleApprovalRecord,
  type ScheduleRecord,
  type ScheduleStore,
} from "@roll-agent/runtime";
import { loadConfig } from "../config/loader.ts";
import type { RollConfig } from "../config/schema.ts";
import { CoreAgentHost } from "../runtime-host/agent-host.ts";
import { resolveInteractiveChatLlm } from "../runtime-host/chatgpt-resolution.ts";
import { createHostModelCatalog } from "../runtime-host/host-model-catalog.ts";
import {
  CHAT_ENGINE_SURFACES,
  createChatEngine,
  createToolPolicy,
  type RuntimeModule,
} from "../runtime-host/engine-factory.ts";
import { runJsonTurn, type JsonTurnConfirmationEvent } from "../runtime-host/json-turn.ts";
import { createOwnedThreadStore } from "../runtime-host/session-ownership.ts";
import { decodeScheduleHostContext, loadScheduleConfig } from "./config-context.ts";
import {
  ContinuationReplayGuardPolicy,
  collectCompletedActionFingerprints,
  type CompletedApprovedActionInput,
} from "./continuation-replay-guard.ts";
import { readExecutorIdentityWithRetry } from "./executor-liveness.ts";
import {
  COMPLETION_NOTIFICATION_SOURCES,
  dispatchApprovalNotifications,
  dispatchCompletionNotifications,
  summarizeScheduleRoundsForNotification,
  type ApprovalNotificationDeps,
} from "./notifications.ts";

export const EXECUTE_APPROVAL_OUTCOMES = {
  completed: "completed",
  needsConfirmation: "needs_confirmation",
  executionFailed: "execution-failed",
  continuationFailed: "continuation-failed",
  policyDenied: "policy-denied",
  notFound: "not-found",
  alreadyDecided: "already-decided",
  expired: "expired",
  notReplayable: "not-replayable",
  uncertain: "uncertain",
} as const;
export type ExecuteApprovalOutcome =
  (typeof EXECUTE_APPROVAL_OUTCOMES)[keyof typeof EXECUTE_APPROVAL_OUTCOMES];

export interface RememberedScheduleGrantOutcome {
  readonly applied: boolean;
  readonly description?: string;
  readonly skippedReason?: string;
}

export type ExecuteScheduledApprovalResult =
  | {
      readonly outcome: typeof EXECUTE_APPROVAL_OUTCOMES.notFound;
      readonly approvalId: string;
    }
  | {
      readonly outcome:
        | typeof EXECUTE_APPROVAL_OUTCOMES.alreadyDecided
        | typeof EXECUTE_APPROVAL_OUTCOMES.expired
        | typeof EXECUTE_APPROVAL_OUTCOMES.notReplayable
        | typeof EXECUTE_APPROVAL_OUTCOMES.policyDenied
        | typeof EXECUTE_APPROVAL_OUTCOMES.executionFailed
        | typeof EXECUTE_APPROVAL_OUTCOMES.continuationFailed
        | typeof EXECUTE_APPROVAL_OUTCOMES.uncertain
        | typeof EXECUTE_APPROVAL_OUTCOMES.completed
        | typeof EXECUTE_APPROVAL_OUTCOMES.needsConfirmation;
      readonly approval: ScheduleApprovalRecord;
      readonly followUpApprovals?: readonly ScheduleApprovalRecord[];
      readonly rememberedGrant?: RememberedScheduleGrantOutcome;
      readonly error?: string;
    };

export interface ExecuteScheduledApprovalOptions {
  readonly store: ScheduleStore;
  readonly runtime: RuntimeModule;
  readonly approvalId: string;
  readonly skipContinuation?: boolean;
  /** 放行成功后将该非破坏性操作范围追加到所属任务的永久 toolGrants 白名单。 */
  readonly rememberForSchedule?: boolean;
  readonly stopSignal?: AbortSignal;
  readonly now?: () => number;
  readonly executor?: ExecutorIdentity;
  readonly loadConfigForApproval?: (
    approval: ScheduleApprovalRecord,
    schedule: ScheduleRecord | undefined,
  ) => RollConfig;
  readonly resolveLlm?: typeof resolveInteractiveChatLlm;
  readonly notificationDeps?: ApprovalNotificationDeps;
  readonly warn?: (message: string) => void;
  /** 同轮多审批并发续跑等待原线程锁释放的上限（毫秒），缺省跟随 runtime.turnTimeoutMs。 */
  readonly continuationLockWaitMs?: number;
  /** 等待原线程锁释放时的轮询间隔（毫秒），默认 200ms。 */
  readonly continuationLockPollMs?: number;
}

const DEFAULT_CONTINUATION_LOCK_POLL_MS = 200;

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error("审批续跑已中止"),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("审批续跑已中止"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clipExcerpt(text: string): string {
  return text.slice(0, SCHEDULER_LIMITS.maxOutputExcerptChars);
}

function parseApprovalInputJson(inputJson: string | undefined): Record<string, unknown> {
  if (inputJson === undefined) {
    throw new Error("审批记录缺少可重放的原始参数");
  }
  const parsed: unknown = JSON.parse(inputJson);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("审批记录的原始参数格式损坏");
  }
  return parsed as Record<string, unknown>;
}

function defaultLoadConfigForApproval(
  approval: ScheduleApprovalRecord,
  schedule: ScheduleRecord | undefined,
): RollConfig {
  if (schedule !== undefined) {
    return loadScheduleConfig(schedule).config;
  }
  return loadConfig({ cwd: approval.cwd }).config;
}

function checkExplicitLivePolicyDenial(
  config: RollConfig,
  approval: ScheduleApprovalRecord,
): string | undefined {
  const key = `${approval.agentName}.${approval.toolName}`;
  const override = config.runtime.approval.overrides[key];
  if (override === "deny") {
    return `当前配置策略显式拒绝执行 ${key}（deny）`;
  }
  if (override === undefined && config.runtime.approval.default === "deny") {
    return `当前配置默认策略拒绝执行 ${key}（runtime.approval.default=deny）`;
  }
  if (
    approval.agentName === "roll" &&
    (approval.toolName === "bash" ||
      approval.toolName === "powershell" ||
      approval.toolName === "exec_command") &&
    !config.runtime.shell.enabled
  ) {
    return `当前配置已关闭 Shell 工具（runtime.shell.enabled=false），拒绝执行 ${key}`;
  }
  if (
    approval.agentName === "roll" &&
    approval.toolName === "exec_command" &&
    !config.runtime.shell.session.enabled
  ) {
    return `当前配置已关闭持久化 Shell 会话（runtime.shell.session.enabled=false），拒绝执行 ${key}`;
  }
  return undefined;
}

function buildContinuationPrompt(
  approval: ScheduleApprovalRecord,
  execution: ApprovedToolExecutionResult,
): string {
  const outputBlock =
    execution.output.trim().length > 0 ? execution.output.trim().slice(0, 12_000) : "（无输出）";
  const exitLine =
    execution.exitCode === undefined ? "" : `\n退出码：${String(execution.exitCode)}`;
  return [
    "以下此前被无人值守策略拦截的操作已由用户显式批准，并已由系统直接确定性执行完成：",
    `- 工具：${approval.agentName}.${approval.toolName}`,
    `- 摘要：${approval.summary}`,
    `- 工作目录：${approval.cwd}`,
    `- 执行结果：成功${exitLine}`,
    `- 输出：\n\`\`\`\n${outputBlock}\n\`\`\``,
    "",
    "请严格遵守以下要求继续收尾：",
    "1. 不要重复执行之前已经完成的步骤，也不要重复执行刚刚由系统完成的这一步。",
    "2. 仅基于原定时任务目标和上述执行结果，继续完成剩余必要步骤并给出最终结果汇总。",
  ].join("\n");
}

function createDirectActionAgentHost(config: RollConfig, warn: (message: string) => void) {
  return new CoreAgentHost({
    config,
    onAgentBootstrapIssue: (issue) => warn(`Agent "${issue.agentName}" 启动失败：${issue.message}`),
    onSkillLibraryIssue: (message) => warn(`skill 目录加载警告：${message}`),
  });
}

function createInertToolOnlyModel(): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: "roll-approval-direct",
    modelId: "direct-tool-execution",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("直接工具执行阶段不应调用语言模型");
    },
    doStream: async () => {
      throw new Error("直接工具执行阶段不应调用语言模型");
    },
  };
}

function buildShellEnv(config: RollConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(config.scheduler.env)) {
    env[key] = value;
  }
  return env;
}

function resolveThreadsDirForApproval(
  runtime: RuntimeModule,
  config: RollConfig,
  approval: ScheduleApprovalRecord,
): string {
  return approval.threadsDir !== undefined
    ? resolve(runtime.expandTilde(approval.threadsDir))
    : resolve(approval.cwd, runtime.expandTilde(config.runtime.threadsDir));
}

export async function executeScheduledApproval(
  options: ExecuteScheduledApprovalOptions,
): Promise<ExecuteScheduledApprovalResult> {
  const now = options.now ?? Date.now;
  const warn = options.warn ?? (() => {});

  // First reconcile any dead running approval from a prior crash before making decisions.
  options.store.reconcileStaleRunningApprovals(now());

  const existing = options.store.getApproval(options.approvalId, now());
  if (existing === undefined) {
    return { outcome: EXECUTE_APPROVAL_OUTCOMES.notFound, approvalId: options.approvalId };
  }
  if (existing.decision === "expired") {
    return { outcome: EXECUTE_APPROVAL_OUTCOMES.expired, approval: existing };
  }
  if (existing.decision !== "pending") {
    return { outcome: EXECUTE_APPROVAL_OUTCOMES.alreadyDecided, approval: existing };
  }
  if (!existing.replayable || existing.inputJson === undefined) {
    return { outcome: EXECUTE_APPROVAL_OUTCOMES.notReplayable, approval: existing };
  }
  if (!existsSync(existing.cwd)) {
    return {
      outcome: EXECUTE_APPROVAL_OUTCOMES.executionFailed,
      approval: existing,
      error: `原任务工作目录不存在：${existing.cwd}`,
    };
  }

  const schedule = options.store.getSchedule(existing.scheduleId);
  const baseConfig = (options.loadConfigForApproval ?? defaultLoadConfigForApproval)(
    existing,
    schedule,
  );
  const explicitDenial = checkExplicitLivePolicyDenial(baseConfig, existing);
  if (explicitDenial !== undefined) {
    return {
      outcome: EXECUTE_APPROVAL_OUTCOMES.policyDenied,
      approval: existing,
      error: explicitDenial,
    };
  }

  let parsedInput: Record<string, unknown>;
  try {
    parsedInput = parseApprovalInputJson(existing.inputJson);
  } catch (error) {
    return {
      outcome: EXECUTE_APPROVAL_OUTCOMES.notReplayable,
      approval: existing,
      error: errorMessage(error),
    };
  }
  const parsedPreconditions = options.runtime.parseApprovalPreconditions(
    existing.preconditionsJson,
  );
  if (!parsedPreconditions.ok) {
    return {
      outcome: EXECUTE_APPROVAL_OUTCOMES.notReplayable,
      approval: existing,
      error: parsedPreconditions.reason,
    };
  }

  const executor = options.executor ?? readExecutorIdentityWithRetry();
  if (executor === undefined) {
    throw new Error(`无法验证审批执行进程 (PID: ${String(process.pid)}) 的 OS 启动身份`);
  }

  // Persist `approved` + `execution_status=running` atomically BEFORE any side-effectful tool runs.
  const begun = options.store.beginApprovalExecution({
    id: existing.id,
    executor,
    nowMs: now(),
  });
  if (begun.outcome === BEGIN_APPROVAL_EXECUTION_OUTCOMES.notFound) {
    return { outcome: EXECUTE_APPROVAL_OUTCOMES.notFound, approvalId: options.approvalId };
  }
  if (begun.outcome === BEGIN_APPROVAL_EXECUTION_OUTCOMES.alreadyDecided) {
    return { outcome: EXECUTE_APPROVAL_OUTCOMES.alreadyDecided, approval: begun.record };
  }
  if (begun.outcome === BEGIN_APPROVAL_EXECUTION_OUTCOMES.expired) {
    return { outcome: EXECUTE_APPROVAL_OUTCOMES.expired, approval: begun.record };
  }
  if (begun.outcome === BEGIN_APPROVAL_EXECUTION_OUTCOMES.notReplayable) {
    return { outcome: EXECUTE_APPROVAL_OUTCOMES.notReplayable, approval: begun.record };
  }

  const approval = begun.record;
  const shellEnv = buildShellEnv(baseConfig);

  // Stage 1: Deterministic direct execution of approved action B with live base policy.
  // Intentionally avoids LLM resolution and ThreadStore writes so direct execution stays isolated.
  let actionResult: ApprovedToolExecutionResult;
  let actionEngine: ReturnType<typeof createChatEngine> | undefined;
  let actionSession:
    | Awaited<ReturnType<ReturnType<typeof createChatEngine>["createSession"]>>
    | undefined;
  try {
    actionEngine = new options.runtime.ConversationEngine({
      settings: {
        maxSteps: baseConfig.runtime.maxSteps,
        turnTimeoutMs: baseConfig.runtime.turnTimeoutMs,
        ...(baseConfig.runtime.contextWindow === undefined
          ? {}
          : { contextWindow: baseConfig.runtime.contextWindow }),
        compaction: baseConfig.runtime.compaction,
        shell: baseConfig.runtime.shell,
        instructions: "off",
      },
      provider: baseConfig.runtime.provider ?? baseConfig.llm.defaultProvider,
      modelName: baseConfig.runtime.model ?? baseConfig.llm.defaultModel,
      model: createInertToolOnlyModel(),
      ...(approval.agentName === "roll"
        ? { sources: [] }
        : { agentHost: createDirectActionAgentHost(baseConfig, warn) }),
      hostMode: "background",
      policy: createToolPolicy(options.runtime, baseConfig),
      workdir: approval.cwd,
      shellEnv,
      skillLibrary: null,
      scheduleTools: null,
      workspaceInstructions: null,
    });
    actionSession = await actionEngine.createSession({
      title: `[审批执行] ${approval.scheduleName}`,
    });
    const executionTimeoutMs =
      schedule?.maxRunMs ??
      Math.max(baseConfig.runtime.turnTimeoutMs, baseConfig.runtime.shell.maxTimeoutMs);
    actionResult = await actionSession.executeApprovedTool({
      agentName: approval.agentName,
      toolName: approval.toolName,
      input: parsedInput,
      ...(parsedPreconditions.preconditions !== undefined
        ? { preconditions: parsedPreconditions.preconditions }
        : {}),
      timeoutMs: executionTimeoutMs,
      ...(options.stopSignal !== undefined ? { signal: options.stopSignal } : {}),
    });
  } catch (error) {
    const interrupted = options.stopSignal?.aborted === true;
    const updated =
      options.store.finishApprovalExecution({
        id: approval.id,
        status: interrupted
          ? SCHEDULE_APPROVAL_EXECUTION_STATUSES.uncertain
          : SCHEDULE_APPROVAL_EXECUTION_STATUSES.failed,
        error: errorMessage(error),
        continuationStatus: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.skipped,
        nowMs: now(),
      }) ?? approval;
    return {
      outcome: interrupted
        ? EXECUTE_APPROVAL_OUTCOMES.uncertain
        : EXECUTE_APPROVAL_OUTCOMES.executionFailed,
      approval: updated,
      error: errorMessage(error),
    };
  } finally {
    try {
      await actionSession?.close();
    } finally {
      await actionEngine?.dispose();
    }
  }

  const shouldContinue =
    actionResult.status === APPROVED_TOOL_EXECUTION_STATUSES.succeeded &&
    options.skipContinuation !== true;

  const afterExecution =
    options.store.finishApprovalExecution({
      id: approval.id,
      status:
        actionResult.status === APPROVED_TOOL_EXECUTION_STATUSES.succeeded
          ? SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded
          : SCHEDULE_APPROVAL_EXECUTION_STATUSES.failed,
      ...(actionResult.exitCode !== undefined ? { exitCode: actionResult.exitCode } : {}),
      ...(actionResult.output.length > 0
        ? { outputExcerpt: clipExcerpt(actionResult.output) }
        : {}),
      ...(actionResult.error !== undefined ? { error: actionResult.error } : {}),
      continuationStatus: shouldContinue
        ? SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running
        : SCHEDULE_APPROVAL_CONTINUATION_STATUSES.skipped,
      nowMs: now(),
    }) ?? approval;

  if (actionResult.status === APPROVED_TOOL_EXECUTION_STATUSES.denied) {
    return {
      outcome: EXECUTE_APPROVAL_OUTCOMES.policyDenied,
      approval: afterExecution,
      ...(actionResult.error !== undefined ? { error: actionResult.error } : {}),
    };
  }
  if (actionResult.status !== APPROVED_TOOL_EXECUTION_STATUSES.succeeded) {
    return {
      outcome: EXECUTE_APPROVAL_OUTCOMES.executionFailed,
      approval: afterExecution,
      ...(actionResult.error !== undefined ? { error: actionResult.error } : {}),
    };
  }

  let rememberedGrant: RememberedScheduleGrantOutcome | undefined;
  let effectiveSchedule = schedule;
  if (options.rememberForSchedule === true) {
    const derived = options.runtime.derivePermanentGrantPatchFromApproval(approval);
    if (!derived.eligible) {
      rememberedGrant = { applied: false, skippedReason: derived.reason };
    } else {
      const updatedSchedule = options.store.appendScheduleToolGrant(
        approval.scheduleId,
        derived.patch,
        now(),
      );
      if (updatedSchedule !== undefined) {
        effectiveSchedule = updatedSchedule;
        rememberedGrant = { applied: true, description: derived.description };
      } else {
        rememberedGrant = { applied: false, skippedReason: "原定时任务已不存在，无法追加白名单" };
      }
    }
  }

  if (!shouldContinue) {
    return {
      outcome: EXECUTE_APPROVAL_OUTCOMES.completed,
      approval: afterExecution,
      ...(rememberedGrant !== undefined ? { rememberedGrant } : {}),
    };
  }

  // Stage 2: Continue the remaining task steps in-place on the original scheduled thread.
  // The thread keeps its scheduled origin (never polluting interactive chat sessions), while
  // SessionClaims serializes concurrent approval continuations on the same run.
  const threadsDir = resolveThreadsDirForApproval(options.runtime, baseConfig, approval);
  let store: ReturnType<typeof createOwnedThreadStore> | undefined;
  let continuationEngine: ReturnType<typeof createChatEngine> | undefined;
  let continuationSession:
    | Awaited<ReturnType<ReturnType<typeof createChatEngine>["resumeScheduledContinuationSession"]>>
    | undefined;
  let unattendedPolicy: InstanceType<RuntimeModule["UnattendedToolPolicy"]> | undefined;
  try {
    if (approval.threadId === undefined || !existsSync(join(threadsDir, "threads.db"))) {
      const updated =
        options.store.finishApprovalContinuation({
          id: approval.id,
          status: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.skipped,
          error: "未找到原执行会话快照，已跳过模型续跑（已批准操作本身已成功执行）",
          nowMs: now(),
        }) ?? afterExecution;
      return {
        outcome: EXECUTE_APPROVAL_OUTCOMES.completed,
        approval: updated,
        ...(rememberedGrant !== undefined ? { rememberedGrant } : {}),
      };
    }
    store = createOwnedThreadStore(options.runtime, threadsDir, "scheduler");
    if (!store.hasThread(approval.threadId)) {
      const updated =
        options.store.finishApprovalContinuation({
          id: approval.id,
          status: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.skipped,
          error: "未找到原执行会话快照，已跳过模型续跑（已批准操作本身已成功执行）",
          nowMs: now(),
        }) ?? afterExecution;
      return {
        outcome: EXECUTE_APPROVAL_OUTCOMES.completed,
        approval: updated,
        ...(rememberedGrant !== undefined ? { rememberedGrant } : {}),
      };
    }

    const llm = await (options.resolveLlm ?? resolveInteractiveChatLlm)(baseConfig);
    const config: RollConfig = {
      ...baseConfig,
      runtime: {
        ...baseConfig.runtime,
        provider: llm.provider,
        model: llm.modelName,
        ...(llm.accountId ? { chatgptAccountId: llm.accountId } : {}),
      },
    };

    const lockWaitMs = Math.max(0, options.continuationLockWaitMs ?? config.runtime.turnTimeoutMs);
    const lockPollMs = Math.max(
      10,
      options.continuationLockPollMs ?? DEFAULT_CONTINUATION_LOCK_POLL_MS,
    );
    const lockDeadlineMs = Date.now() + lockWaitMs;

    for (;;) {
      if (options.stopSignal?.aborted === true) {
        throw options.stopSignal.reason instanceof Error
          ? options.stopSignal.reason
          : new Error("审批续跑已中止");
      }
      const occupancy = store.inspectSessionOccupancy(approval.threadId);
      if (occupancy.status === "occupied" && Date.now() < lockDeadlineMs) {
        await sleepWithAbort(
          Math.min(lockPollMs, Math.max(1, lockDeadlineMs - Date.now())),
          options.stopSignal,
        );
        continue;
      }

      const continuationBasePolicy = createToolPolicy(options.runtime, config);
      const continuationGrantPolicy = new options.runtime.ScheduleToolGrantPolicy({
        inner: continuationBasePolicy,
        grants: effectiveSchedule?.toolGrants,
        workdir: approval.cwd,
      });
      const attemptUnattendedPolicy = new options.runtime.UnattendedToolPolicy(
        continuationGrantPolicy,
      );
      // 先创建空指纹集合，待真正持有原线程独占锁后再读取最新快照并填充，彻底消除锁前读快照 TOCTOU 竞态。
      const continuationPolicy = new ContinuationReplayGuardPolicy(
        attemptUnattendedPolicy,
        new Set<string>(),
        approval.cwd,
      );
      const attemptEngine = createChatEngine({
        runtime: options.runtime,
        config,
        ...(schedule?.hostContext === undefined
          ? {}
          : { configContext: decodeScheduleHostContext(schedule.hostContext) }),
        model: llm.model,
        store,
        surface: CHAT_ENGINE_SURFACES.background,
        policy: continuationPolicy,
        workdir: approval.cwd,
        modelCatalog: createHostModelCatalog(
          options.runtime,
          options.runtime.createDefaultModelCatalog(options.runtime.defaultModelCatalogCachePath()),
          {
            getChatGptModels: () => llm.models ?? [],
            getLocalInstances: () => llm.localInstances,
          },
        ),
        resolveDynamicCapabilityContext: () => ({
          origin: {
            kind: "scheduled",
            scheduleId: approval.scheduleId,
            invocationId: approval.invocationId,
            scheduledFor: new Date(approval.createdAtMs).toISOString(),
            unattended: true,
          },
        }),
        ...(llm.providerOptions ? { providerOptions: llm.providerOptions } : {}),
        ...(llm.structuredOutputProviderOptions
          ? { structuredOutputProviderOptions: llm.structuredOutputProviderOptions }
          : {}),
        ...(llm.structuredOutputReasoning
          ? { structuredOutputReasoning: llm.structuredOutputReasoning }
          : {}),
        shellEnv,
      });
      continuationEngine = attemptEngine;
      try {
        continuationSession = await attemptEngine.resumeScheduledContinuationSession(
          approval.threadId,
          {
            scheduleId: approval.scheduleId,
            invocationId: approval.invocationId,
            attempt: approval.attempt,
          },
        );
        // 已持有原线程独占锁：此时读取的快照与已完成审批记录严格反映全部已落盘动作。
        const snapshot = store.readSnapshot(approval.threadId);
        const completedApprovedActions: CompletedApprovedActionInput[] = [
          {
            agentName: approval.agentName,
            toolName: approval.toolName,
            input: parsedInput,
            baseCwd: approval.cwd,
          },
        ];
        for (const prior of options.store.listApprovalsByInvocation(
          approval.invocationId,
          approval.attempt,
        )) {
          if (
            prior.id === approval.id ||
            prior.executionStatus !== SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded ||
            prior.inputJson === undefined
          ) {
            continue;
          }
          try {
            completedApprovedActions.push({
              agentName: prior.agentName,
              toolName: prior.toolName,
              input: parseApprovalInputJson(prior.inputJson),
              baseCwd: prior.cwd,
            });
          } catch {
            // Ignore corrupted historical input payloads without losing other replay fingerprints.
          }
        }
        continuationPolicy.replaceCompletedFingerprints(
          collectCompletedActionFingerprints({
            snapshot,
            approvedActions: completedApprovedActions,
            baseCwd: approval.cwd,
          }),
        );
        unattendedPolicy = attemptUnattendedPolicy;
        break;
      } catch (error) {
        await continuationSession?.close().catch(() => undefined);
        continuationSession = undefined;
        await attemptEngine.dispose().catch(() => undefined);
        continuationEngine = undefined;
        if (error instanceof options.runtime.SessionOccupiedError) {
          if (Date.now() < lockDeadlineMs) {
            await sleepWithAbort(
              Math.min(lockPollMs, Math.max(1, lockDeadlineMs - Date.now())),
              options.stopSignal,
            );
            continue;
          }
          throw new Error(
            `已批准操作本身已执行成功，但原定时会话持续被同轮另一项续跑占用，本次模型收尾超时未执行；可执行 roll chat --from-run ${approval.invocationId} 查看最新记录或继续处理`,
          );
        }
        throw error;
      }
    }

    const confirmationEvents: JsonTurnConfirmationEvent[] = [];
    const turnResult = await runJsonTurn(
      continuationSession,
      buildContinuationPrompt(approval, actionResult),
      options.stopSignal,
      { onConfirmationRequired: (event) => confirmationEvents.push(event) },
    );

    const deniedRaw: RawPendingApprovalAction[] = (unattendedPolicy?.deniedConfirmations ?? []).map(
      (item) => ({
        agentName: item.agentName,
        toolName: item.toolName,
        input: item.input,
        ...(item.reason !== undefined ? { reason: item.reason } : {}),
        ...(item.fileWriteBaseline !== undefined
          ? {
              preconditions: {
                kind: options.runtime.APPROVAL_PRECONDITION_KINDS.fileWrite,
                baselineDigest: item.fileWriteBaseline.baselineDigest,
                admittedExternal: item.fileWriteBaseline.admittedExternal,
                ...(item.fileWriteBaseline.admittedTarget !== undefined
                  ? { admittedTarget: item.fileWriteBaseline.admittedTarget }
                  : {}),
              },
            }
          : {}),
      }),
    );
    const eventRaw: RawPendingApprovalAction[] = confirmationEvents.map((event) => ({
      agentName: event.agentName,
      toolName: event.toolName,
      input: event.input,
      ...(event.reason !== undefined ? { reason: event.reason } : {}),
    }));
    const followUpRaw = [...eventRaw, ...deniedRaw];

    if (followUpRaw.length > 0) {
      const preparedFollowUps = options.runtime.prepareScheduleApprovalActions(followUpRaw);
      const createdAtMs = now();
      const followUpApprovals = options.store.createFollowUpApprovals({
        scheduleId: approval.scheduleId,
        scheduleName: approval.scheduleName,
        invocationId: approval.invocationId,
        attempt: approval.attempt,
        threadId: continuationSession.id,
        threadsDir,
        cwd: approval.cwd,
        actions: preparedFollowUps,
        nowMs: createdAtMs,
      });
      const updated =
        options.store.finishApprovalContinuation({
          id: approval.id,
          status: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.needsConfirmation,
          threadId: continuationSession.id,
          ...(turnResult.status === "completed" && turnResult.output.length > 0
            ? { outputExcerpt: clipExcerpt(turnResult.output) }
            : {}),
          nowMs: createdAtMs,
        }) ?? afterExecution;
      if (followUpApprovals.length > 0) {
        await dispatchApprovalNotifications({
          store: options.store,
          approvals: followUpApprovals,
          config: config.scheduler.notifications,
          deps: {
            warn,
            now,
            ...(options.notificationDeps ?? {}),
          },
        });
      }
      return {
        outcome: EXECUTE_APPROVAL_OUTCOMES.needsConfirmation,
        approval: updated,
        followUpApprovals,
        ...(rememberedGrant !== undefined ? { rememberedGrant } : {}),
      };
    }

    if (turnResult.status === "completed") {
      const completedAtMs = now();
      const updated =
        options.store.finishApprovalContinuation({
          id: approval.id,
          status: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.completed,
          threadId: continuationSession.id,
          outputExcerpt: clipExcerpt(turnResult.output),
          nowMs: completedAtMs,
        }) ?? afterExecution;
      const latestSchedule = options.store.getSchedule(approval.scheduleId) ?? schedule;
      const latestInvocation = options.store.getInvocation(approval.invocationId);
      const rounds = summarizeScheduleRoundsForNotification(latestSchedule, latestInvocation);
      const startedAtMs = updated.executionStartedAtMs ?? approval.executionStartedAtMs;
      try {
        await dispatchCompletionNotifications({
          store: options.store,
          completion: {
            source: COMPLETION_NOTIFICATION_SOURCES.approvalContinuation,
            scheduleId: approval.scheduleId,
            scheduleName: approval.scheduleName,
            invocationId: approval.invocationId,
            attempt: approval.attempt,
            completedAtMs,
            ...(startedAtMs !== undefined
              ? { durationMs: Math.max(0, completedAtMs - startedAtMs) }
              : {}),
            ...(rounds !== undefined ? { rounds } : {}),
            approvalId: approval.id,
            continuationThreadId: continuationSession.id,
          },
          notifyOnComplete: latestSchedule?.notifyOnComplete,
          config: config.scheduler.notifications,
          deps: {
            warn,
            now: () => completedAtMs,
            ...(options.notificationDeps ?? {}),
          },
        });
      } catch (error) {
        warn(`定时任务续跑完成通知发送失败（已忽略）：${errorMessage(error)}`);
      }
      return {
        outcome: EXECUTE_APPROVAL_OUTCOMES.completed,
        approval: updated,
        ...(rememberedGrant !== undefined ? { rememberedGrant } : {}),
      };
    }

    const continuationError =
      turnResult.status === "needs_input" ? "续跑过程需要用户输入" : turnResult.message;
    const updated =
      options.store.finishApprovalContinuation({
        id: approval.id,
        status: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.failed,
        threadId: continuationSession.id,
        error: continuationError,
        nowMs: now(),
      }) ?? afterExecution;
    return {
      outcome: EXECUTE_APPROVAL_OUTCOMES.continuationFailed,
      approval: updated,
      ...(rememberedGrant !== undefined ? { rememberedGrant } : {}),
      error: continuationError,
    };
  } catch (error) {
    const updated =
      options.store.finishApprovalContinuation({
        id: approval.id,
        status: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.failed,
        ...(continuationSession !== undefined ? { threadId: continuationSession.id } : {}),
        error: errorMessage(error),
        nowMs: now(),
      }) ?? afterExecution;
    return {
      outcome: EXECUTE_APPROVAL_OUTCOMES.continuationFailed,
      approval: updated,
      ...(rememberedGrant !== undefined ? { rememberedGrant } : {}),
      error: errorMessage(error),
    };
  } finally {
    try {
      await continuationSession?.close();
    } finally {
      try {
        await continuationEngine?.dispose();
      } finally {
        store?.close();
      }
    }
  }
}

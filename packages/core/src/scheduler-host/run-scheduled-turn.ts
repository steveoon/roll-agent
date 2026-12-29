import { decodeScheduleHostContext } from "./config-context.ts";
import { createOwnedThreadStore } from "../runtime-host/session-ownership.ts";
import { existsSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type {
  BackfillThreadReferenceInput,
  RawPendingApprovalAction,
  UnattendedDeniedConfirmation,
} from "@roll-agent/runtime";
import { extractTextContent } from "@roll-agent/runtime/tool-contracts";
import type { RollConfig } from "../config/schema.ts";
import type { ChatCommandResult } from "../types/chat.ts";
import {
  CHAT_ENGINE_SURFACES,
  createChatEngine,
  createToolPolicy,
  type RuntimeModule,
} from "../runtime-host/engine-factory.ts";
import { resolveInteractiveChatLlm } from "../runtime-host/chatgpt-resolution.ts";
import { createHostModelCatalog } from "../runtime-host/host-model-catalog.ts";
import {
  runJsonTurn,
  type JsonTurnConfirmationEvent,
  type JsonTurnToolResultEvent,
} from "../runtime-host/json-turn.ts";
import { computeAuthorityDigest, describeAuthorityDrift } from "./authority.ts";
import {
  SCHEDULED_TURN_STATUSES,
  type ScheduledTurnOutcome,
  type ScheduledTurnRunner,
} from "./execute-invocation.ts";

export interface CreateScheduledTurnRunnerInput {
  readonly config: RollConfig;
  readonly runtime: RuntimeModule;
  readonly ledgerDir: string;
  readonly registerThreadReference: (reference: BackfillThreadReferenceInput) => boolean;
  readonly shellEnv?: NodeJS.ProcessEnv;
  readonly stopSignal?: AbortSignal;
  readonly onShellCommandSpawn?: (child: ChildProcess) => void;
  readonly resolveLlm?: typeof resolveInteractiveChatLlm;
}

const DESKTOP_SPECIFIC_PERMISSION_PATTERNS: readonly RegExp[] = [
  /Accessibility surface read failed/iu,
  /ax_error[^0-9-]*-25211/iu,
  /kTCCService(?:Accessibility|ScreenCapture)/u,
];

const DESKTOP_TOOL_PERM_DENIED_PATTERNS: readonly RegExp[] = [
  /"code"\s*:\s*"perm_denied"/u,
  /\bperm_denied\b/u,
  ...DESKTOP_SPECIFIC_PERMISSION_PATTERNS,
];

function isDesktopAutomationTool(
  event: Pick<JsonTurnToolResultEvent, "agentName" | "toolName">,
): boolean {
  if (event.toolName.startsWith("desktop_")) {
    return true;
  }
  const normalizedAgent = event.agentName.toLowerCase();
  return normalizedAgent.includes("ruyi") || normalizedAgent.includes("desktop");
}

function serializeToolOutputForInspection(output: unknown): string {
  if (typeof output === "string") {
    return output;
  }
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

export function detectSystemPermissionBlockedToolResult(
  event: JsonTurnToolResultEvent,
): string | undefined {
  if (!event.isError && event.toolName !== "desktop_status") return undefined;
  const text = serializeToolOutputForInspection(event.output);
  const desktopTool = isDesktopAutomationTool(event);
  if (
    desktopTool &&
    event.toolName === "desktop_status" &&
    /"accessibility"\s*:\s*\{\s*"state"\s*:\s*"(?:denied|partial)"/u.test(text)
  ) {
    return `${event.agentName}.${event.toolName} 检测到 macOS 辅助功能权限未就绪（denied/partial）`;
  }
  if (!event.isError) {
    return undefined;
  }
  const patterns = desktopTool
    ? DESKTOP_TOOL_PERM_DENIED_PATTERNS
    : DESKTOP_SPECIFIC_PERMISSION_PATTERNS;
  if (patterns.some((pattern) => pattern.test(text))) {
    return `${event.agentName}.${event.toolName} 被系统权限拦截（perm_denied）`;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBatch(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  }
  return isRecord(value) ? value : undefined;
}

// 一次列窗成功不能证明截图、聚焦等操作已恢复。批量与单步工具共用同一操作名。
function recordPermissionResult(
  blocks: Map<string, string>,
  event: JsonTurnToolResultEvent,
  readRaw: (executionId: string) => unknown,
): void {
  const { agentName, toolName, isError, output } = event;
  function record(name: string, failed: boolean, result?: unknown): void {
    const key = `${agentName}.${name}`;
    const blocked = detectSystemPermissionBlockedToolResult({
      agentName,
      toolName: name,
      isError: failed,
      output: result,
    });
    if (blocked !== undefined) {
      blocks.set(key, blocked);
    } else if (!failed && name !== "desktop_status") {
      blocks.delete(key);
      if (name.startsWith("desktop_") && name !== "desktop_list_windows") {
        blocks.delete(`${agentName}.desktop_status`);
      }
    }
  }

  if (toolName !== "desktop_batch" || isError) {
    record(toolName, isError, output);
    return;
  }
  // MCP 的外层调用成功仍可能包含失败的动作。只读取错误字段，避免匹配到 OCR 正文。
  let batch = parseBatch(output);
  if (!batch && event.executionId !== undefined) {
    // 大段 OCR 会使展示文本截断，必要时才从本轮工具记录读取完整 JSON。
    const raw = readRaw(event.executionId);
    if (isRecord(raw)) batch = parseBatch(extractTextContent(raw["content"])[0]);
  }
  if (!batch) return;
  if (Array.isArray(batch["results"])) {
    for (const step of batch["results"]) {
      if (!isRecord(step) || step["action"] === "wait") continue;
      const name = typeof step["action"] === "string" ? `desktop_${step["action"]}` : toolName;
      if (step["ok"] === false) record(name, true, step["error"]);
      else if (step["ok"] === true) record(name, false);
    }
  }
  if (typeof batch["observeError"] === "string") {
    record("desktop_observe", true, batch["observeError"]);
  } else if (isRecord(batch["observation"])) {
    record("desktop_observe", false);
  }
  if (batch["completed"] === true && !batch["observeError"]) {
    blocks.delete(`${agentName}.desktop_batch`);
  }
}

function mapTurnResult(
  result: ChatCommandResult,
  deniedConfirmations: readonly UnattendedDeniedConfirmation[],
  confirmationEvents: readonly JsonTurnConfirmationEvent[],
  unresolvedPermissionBlocks: readonly string[],
  runtime: RuntimeModule,
  threadsDir: string,
): ScheduledTurnOutcome {
  const deniedLabels = deniedConfirmations.map((item) => `${item.agentName}.${item.toolName}`);
  const deniedRawActions: RawPendingApprovalAction[] = deniedConfirmations.map((item) => ({
    agentName: item.agentName,
    toolName: item.toolName,
    input: item.input,
    ...(item.reason !== undefined ? { reason: item.reason } : {}),
    ...(item.fileWriteBaseline !== undefined
      ? {
          preconditions: {
            kind: runtime.APPROVAL_PRECONDITION_KINDS.fileWrite,
            baselineDigest: item.fileWriteBaseline.baselineDigest,
            admittedExternal: item.fileWriteBaseline.admittedExternal,
            ...(item.fileWriteBaseline.admittedTarget !== undefined
              ? { admittedTarget: item.fileWriteBaseline.admittedTarget }
              : {}),
          },
        }
      : {}),
  }));
  const eventRawActions: RawPendingApprovalAction[] = confirmationEvents.map((event) => ({
    agentName: event.agentName,
    toolName: event.toolName,
    input: event.input,
    ...(event.reason !== undefined ? { reason: event.reason } : {}),
  }));
  switch (result.status) {
    case "completed":
      if (deniedLabels.length > 0) {
        return {
          status: SCHEDULED_TURN_STATUSES.needsConfirmation,
          threadId: result.sessionId,
          threadsDir,
          output: result.output,
          pendingActions: deniedLabels,
          pendingApprovalActions: runtime.prepareScheduleApprovalActions(deniedRawActions),
        };
      }
      if (unresolvedPermissionBlocks.length > 0) {
        const detail = unresolvedPermissionBlocks.slice(0, 2).join("；");
        return {
          status: SCHEDULED_TURN_STATUSES.failed,
          threadId: result.sessionId,
          terminal: true,
          failureKind: "permission_denied",
          error: `因系统权限不足被阻断，已自动暂停任务避免空转（${detail}）。请运行 roll schedule setup 或打开 roll ui「定时任务管理」完成 Roll Server 完整授权后恢复任务。`,
        };
      }
      return {
        status: SCHEDULED_TURN_STATUSES.completed,
        threadId: result.sessionId,
        output: result.output,
      };
    case "needs_confirmation": {
      return {
        status: SCHEDULED_TURN_STATUSES.needsConfirmation,
        threadId: result.sessionId,
        threadsDir,
        output: "",
        pendingActions: [...result.pendingActions.map((action) => action.summary), ...deniedLabels],
        pendingApprovalActions: runtime.prepareScheduleApprovalActions([
          ...eventRawActions,
          ...deniedRawActions,
        ]),
      };
    }
    case "needs_input":
      return {
        status: SCHEDULED_TURN_STATUSES.failed,
        threadId: result.sessionId,
        error: "需要用户输入",
      };
    case "failed":
      return {
        status: SCHEDULED_TURN_STATUSES.failed,
        ...(result.sessionId !== undefined ? { threadId: result.sessionId } : {}),
        error: result.message,
      };
    case "unavailable":
      return { status: SCHEDULED_TURN_STATUSES.failed, error: result.message };
  }
}

export function createScheduledTurnRunner(
  input: CreateScheduledTurnRunnerInput,
): ScheduledTurnRunner {
  return async (schedule, invocation) => {
    if (input.stopSignal?.aborted) {
      return { status: SCHEDULED_TURN_STATUSES.failed, error: "本轮执行已收到停止请求" };
    }
    const currentAuthority = computeAuthorityDigest(input.config);
    if (schedule.authorityDigest !== currentAuthority) {
      return {
        status: SCHEDULED_TURN_STATUSES.failed,
        error: describeAuthorityDrift(schedule.id, schedule.authorityDigest, currentAuthority),
        terminal: true,
      };
    }
    const llm = await (input.resolveLlm ?? resolveInteractiveChatLlm)(input.config);
    if (input.stopSignal?.aborted) {
      return { status: SCHEDULED_TURN_STATUSES.failed, error: "本轮执行已收到停止请求" };
    }
    const config: RollConfig = {
      ...input.config,
      runtime: {
        ...input.config.runtime,
        provider: llm.provider,
        model: llm.modelName,
        ...(llm.accountId ? { chatgptAccountId: llm.accountId } : {}),
      },
    };
    const threadId = randomUUID();
    const threadsDir = resolve(input.runtime.expandTilde(input.config.runtime.threadsDir));
    if (
      !input.registerThreadReference({
        invocationId: invocation.id,
        expectedAttempt: invocation.attempt,
        threadId,
        threadsDir,
      })
    ) {
      return {
        status: SCHEDULED_TURN_STATUSES.failed,
        error: "运行会话登记失败：执行所有权已变化",
      };
    }
    const store = createOwnedThreadStore(input.runtime, threadsDir, "scheduler");
    let engine: ReturnType<typeof createChatEngine> | undefined;
    let session:
      | Awaited<ReturnType<ReturnType<typeof createChatEngine>["createSession"]>>
      | undefined;
    try {
      const basePolicy = createToolPolicy(input.runtime, input.config);
      const grantedPolicy = new input.runtime.ScheduleToolGrantPolicy({
        inner: basePolicy,
        grants: schedule.toolGrants,
        workdir: schedule.cwd,
      });
      const policy = new input.runtime.UnattendedToolPolicy(grantedPolicy);
      engine = createChatEngine({
        runtime: input.runtime,
        config,
        ...(schedule.hostContext === undefined
          ? {}
          : { configContext: decodeScheduleHostContext(schedule.hostContext) }),
        model: llm.model,
        store,
        surface: CHAT_ENGINE_SURFACES.background,
        policy,
        ...(existsSync(schedule.cwd) ? { workdir: schedule.cwd } : {}),
        modelCatalog: createHostModelCatalog(
          input.runtime,
          input.runtime.createDefaultModelCatalog(input.runtime.defaultModelCatalogCachePath()),
          {
            getChatGptModels: () => llm.models ?? [],
            getLocalInstances: () => llm.localInstances,
          },
        ),
        resolveDynamicCapabilityContext: () => ({
          origin: {
            kind: "scheduled",
            scheduleId: schedule.id,
            invocationId: invocation.id,
            scheduledFor: new Date(invocation.scheduledForMs).toISOString(),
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
        ...(input.shellEnv ? { shellEnv: input.shellEnv } : {}),
        ...(input.onShellCommandSpawn ? { onShellCommandSpawn: input.onShellCommandSpawn } : {}),
      });
      session = await engine.createSession({
        id: threadId,
        title: `[定时] ${schedule.name}`,
        origin: {
          kind: "scheduled",
          scheduleId: schedule.id,
          invocationId: invocation.id,
          attempt: invocation.attempt,
          name: schedule.name,
          cwd: schedule.cwd,
          scheduledFor: new Date(invocation.scheduledForMs).toISOString(),
          ledgerDir: resolve(input.runtime.expandTilde(input.ledgerDir)),
        },
      });
      const confirmationEvents: JsonTurnConfirmationEvent[] = [];
      const permissionBlocks = new Map<string, string>();
      const result = await runJsonTurn(session, schedule.prompt, input.stopSignal, {
        onConfirmationRequired: (event) => confirmationEvents.push(event),
        onToolResult: (event) => {
          recordPermissionResult(
            permissionBlocks,
            event,
            (id) => store.getToolExecution(threadId, id)?.raw.value,
          );
        },
      });
      return mapTurnResult(
        result,
        policy.deniedConfirmations,
        confirmationEvents,
        [...permissionBlocks.values()],
        input.runtime,
        threadsDir,
      );
    } finally {
      try {
        await session?.close();
      } finally {
        try {
          await engine?.dispose();
        } finally {
          store.close();
        }
      }
    }
  };
}

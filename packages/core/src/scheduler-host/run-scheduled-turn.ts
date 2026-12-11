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
import { runJsonTurn, type JsonTurnConfirmationEvent } from "../runtime-host/json-turn.ts";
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

function mapTurnResult(
  result: ChatCommandResult,
  deniedConfirmations: readonly UnattendedDeniedConfirmation[],
  confirmationEvents: readonly JsonTurnConfirmationEvent[],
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
      return deniedLabels.length > 0
        ? {
            status: SCHEDULED_TURN_STATUSES.needsConfirmation,
            threadId: result.sessionId,
            threadsDir,
            output: result.output,
            pendingActions: deniedLabels,
            pendingApprovalActions: runtime.prepareScheduleApprovalActions(deniedRawActions),
          }
        : {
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
      const policy = new input.runtime.UnattendedToolPolicy(
        createToolPolicy(input.runtime, input.config),
      );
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
      const result = await runJsonTurn(session, schedule.prompt, input.stopSignal, {
        onConfirmationRequired: (event) => confirmationEvents.push(event),
      });
      return mapTurnResult(
        result,
        policy.deniedConfirmations,
        confirmationEvents,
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

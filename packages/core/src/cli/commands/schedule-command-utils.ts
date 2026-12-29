import { stripVTControlCharacters } from "node:util";
import {
  SCHEDULE_COMPLETION_NOTIFICATION_MODES,
  derivePermanentGrantPatchFromApproval,
  describeScheduleToolGrants,
  describeTrigger,
  formatDuration,
  type InvocationRecord,
  type ScheduleApprovalRecord,
  type ScheduleCompletionNotificationMode,
  type ScheduleRecord,
} from "@roll-agent/runtime";
import type { RollConfig } from "../../config/schema.ts";
import { log } from "../utils/output.ts";
import { loadRuntime, type RuntimeModule } from "../../runtime-host/engine-factory.ts";
import { probeExecutorLiveness } from "../../scheduler-host/executor-liveness.ts";
import {
  probeInvocationTreeSettled,
  trackedGroupsFromPersisted,
  type InvocationTreeScope,
} from "../../scheduler-host/invocation-tree.ts";
import { describeScheduleRounds } from "../../scheduler-host/schedule-rounds.ts";
import { describeScheduleTiming } from "../../scheduler-host/schedule-display.ts";
import { SCHEDULE_TOKEN_ENV, createSchedulerPaths } from "../../scheduler-host/paths.ts";
import { assertCompatibleSchedulerDaemon } from "../../scheduler-host/daemon-record.ts";
import { backfillScheduleThreadReferences } from "../../scheduler-host/schedule-history.ts";

export type ScheduleStoreInstance = InstanceType<RuntimeModule["ScheduleStore"]>;
export type ScheduleReaderInstance = Pick<
  ScheduleStoreInstance,
  | "listSchedules"
  | "getSchedule"
  | "listInvocations"
  | "listApprovals"
  | "getApproval"
  | "countPendingApprovals"
  | "listApprovalsByInvocation"
  | "findLiveRun"
  | "nextWakeAtMs"
  | "close"
>;

export function openScheduleReader(
  config: RollConfig,
  runtime: RuntimeModule,
): ScheduleReaderInstance {
  return new runtime.ScheduleStore(config.scheduler.dataDir, { readOnly: true });
}

export interface OpenScheduleStoreOptions {
  readonly dataDir?: string;
  readonly requireExistingDatabase?: boolean;
  /** Caller must hold the exclusive daemon lock (startup or fenced Windows teardown). */
  readonly daemonLockHeld?: boolean;
}

export function openScheduleStore(
  config: RollConfig | undefined,
  runtime: RuntimeModule,
  options: OpenScheduleStoreOptions = {},
): ScheduleStoreInstance {
  const dataDir = options.dataDir ?? config?.scheduler.dataDir;
  if (dataDir === undefined) {
    throw new Error("无法确定 scheduler data-dir");
  }
  if (options.daemonLockHeld !== true) {
    assertCompatibleSchedulerDaemon(
      createSchedulerPaths(dataDir).daemonRecordPath,
      runtime.SCHEDULER_SCHEMA_VERSION,
    );
  }
  const store = new runtime.ScheduleStore(dataDir, {
    ...(config
      ? {
          maxSchedules: config.scheduler.maxSchedules,
          invocationRetentionMs: config.scheduler.retention.maxAgeDays * 86_400_000,
          invocationRetentionPerSchedule: config.scheduler.retention.maxThreadsPerSchedule,
        }
      : {}),
    executorLiveness: probeExecutorLiveness,
    treeLiveness: (record) => probeInvocationTreeSettled(invocationTreeScopeFor(record)),
    ...(options.requireExistingDatabase === true ? { requireExistingDatabase: true } : {}),
  });
  try {
    backfillScheduleThreadReferences(config, runtime, store, dataDir);
    return store;
  } catch (error) {
    store.close();
    throw error;
  }
}

export async function runScheduleCommand(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error: unknown) {
    log.error(error instanceof Error ? error.message : "roll schedule 命令执行失败");
    process.exitCode = 1;
  }
}

export function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

export { loadRuntime, SCHEDULE_TOKEN_ENV };

function isoOrUndefined(ms: number | undefined): string | undefined {
  return ms === undefined ? undefined : new Date(ms).toISOString();
}

export function invocationTreeScopeFor(
  record: Pick<InvocationRecord, "id" | "executor" | "treeTrackedGroups">,
): InvocationTreeScope {
  return {
    invocationId: record.id,
    selfPid: 0,
    trackedGroups: trackedGroupsFromPersisted(record.treeTrackedGroups),
    ...(record.executor !== undefined ? { previousExecutorPid: record.executor.pid } : {}),
  };
}

const NOTIFY_ON_COMPLETE_DISPLAY = {
  [SCHEDULE_COMPLETION_NOTIFICATION_MODES.inherit]: "跟随全局",
  [SCHEDULE_COMPLETION_NOTIFICATION_MODES.on]: "开启",
  [SCHEDULE_COMPLETION_NOTIFICATION_MODES.off]: "关闭",
} as const satisfies Record<ScheduleCompletionNotificationMode, string>;

export function describeNotifyOnComplete(
  mode: ScheduleCompletionNotificationMode | undefined,
): string {
  return NOTIFY_ON_COMPLETE_DISPLAY[mode ?? SCHEDULE_COMPLETION_NOTIFICATION_MODES.inherit];
}

export function serializeSchedule(record: ScheduleRecord) {
  const notifyOnComplete =
    record.notifyOnComplete ?? SCHEDULE_COMPLETION_NOTIFICATION_MODES.inherit;
  return {
    ...describeScheduleTiming(record),
    id: record.id,
    name: record.name,
    status: record.status,
    trigger: describeTrigger(record.trigger),
    cwd: record.cwd,
    prompt: record.prompt,
    nextRunAt: isoOrUndefined(record.nextRunAtMs),
    lastRunAt: isoOrUndefined(record.lastRunAtMs),
    lastError: record.lastError,
    authorityDigest: record.authorityDigest,
    maxRun: record.maxRunMs === undefined ? undefined : formatDuration(record.maxRunMs),
    maxRunMs: record.maxRunMs,
    rounds: { max: record.maxRounds ?? null, started: record.roundsStarted },
    roundsDisplay: describeScheduleRounds(record),
    notifyOnComplete,
    notifyOnCompleteDisplay: describeNotifyOnComplete(notifyOnComplete),
    ...(record.toolGrants === undefined
      ? {}
      : {
          toolGrants: record.toolGrants,
          toolGrantsDisplay: describeScheduleToolGrants(record.toolGrants),
        }),
    createdAt: new Date(record.createdAtMs).toISOString(),
  };
}

export function serializeInvocation(record: InvocationRecord) {
  return {
    id: record.id,
    scheduleId: record.scheduleId,
    mode: record.mode,
    status: record.status,
    scheduledFor: new Date(record.scheduledForMs).toISOString(),
    attempt: record.attempt,
    maxAttempts: record.maxAttempts,
    executorPid: record.executor?.pid,
    threadId: record.threadId,
    error: record.error,
    ...(record.failureKind === undefined ? {} : { failureKind: record.failureKind }),
    pendingActions: record.pendingActions,
    outputExcerpt: record.outputExcerpt,
    treeUnsettled: record.treeUnsettled,
    treeSurvivorPids: record.treeSurvivorPids,
    treeTrackedGroups: record.treeTrackedGroups,
    startedAt: isoOrUndefined(record.startedAtMs),
    finishedAt: isoOrUndefined(record.finishedAtMs),
  };
}

export function serializeApproval(record: ScheduleApprovalRecord) {
  const permanentGrant = record.replayable
    ? derivePermanentGrantPatchFromApproval(record)
    : undefined;
  return {
    id: record.id,
    scheduleId: record.scheduleId,
    scheduleName: record.scheduleName,
    invocationId: record.invocationId,
    attempt: record.attempt,
    actionIndex: record.actionIndex,
    threadId: record.threadId,
    cwd: record.cwd,
    agentName: record.agentName,
    toolName: record.toolName,
    tool: `${record.agentName}.${record.toolName}`,
    summary: record.summary,
    inputJson: record.inputJson,
    inputHash: record.inputHash,
    reason: record.reason,
    replayable: record.replayable,
    nonReplayableReason: record.nonReplayableReason,
    canRememberForSchedule: permanentGrant?.eligible === true,
    ...(permanentGrant?.eligible === true
      ? { rememberGrantDescription: permanentGrant.description }
      : {}),
    decision: record.decision,
    decidedAt: isoOrUndefined(record.decidedAtMs),
    decisionNote: record.decisionNote,
    executionStatus: record.executionStatus,
    executionStartedAt: isoOrUndefined(record.executionStartedAtMs),
    executionFinishedAt: isoOrUndefined(record.executionFinishedAtMs),
    executionExitCode: record.executionExitCode,
    executionOutputExcerpt: record.executionOutputExcerpt,
    executionError: record.executionError,
    continuationStatus: record.continuationStatus,
    continuationThreadId: record.continuationThreadId,
    continuationOutputExcerpt: record.continuationOutputExcerpt,
    continuationError: record.continuationError,
    notifiedAt: isoOrUndefined(record.notifiedAtMs),
    createdAt: new Date(record.createdAtMs).toISOString(),
    expiresAt: new Date(record.expiresAtMs).toISOString(),
    updatedAt: new Date(record.updatedAtMs).toISOString(),
  };
}

export type SerializedSchedule = ReturnType<typeof serializeSchedule>;
export type SerializedInvocation = ReturnType<typeof serializeInvocation>;
export type SerializedApproval = ReturnType<typeof serializeApproval>;

const APPROVAL_DECISION_LABELS = {
  pending: "待确认",
  approved: "已批准",
  rejected: "已拒绝",
  expired: "已过期",
} as const;

const APPROVAL_EXECUTION_LABELS = {
  not_started: "未执行",
  running: "执行中",
  succeeded: "已执行成功",
  failed: "执行失败",
  uncertain: "结果待核实",
} as const;

const APPROVAL_CONTINUATION_LABELS = {
  not_started: "未续跑",
  running: "续跑中",
  completed: "续跑完成",
  needs_confirmation: "续跑产生新待确认项",
  failed: "续跑失败",
  skipped: "已跳过续跑",
} as const;

export function formatApprovalStatusLabel(
  row: Pick<SerializedApproval, "decision" | "executionStatus" | "continuationStatus">,
): string {
  if (row.decision !== "approved") {
    return APPROVAL_DECISION_LABELS[row.decision];
  }
  const execLabel = APPROVAL_EXECUTION_LABELS[row.executionStatus];
  if (row.executionStatus !== "succeeded") {
    return `${APPROVAL_DECISION_LABELS.approved} · ${execLabel}`;
  }
  return `${APPROVAL_DECISION_LABELS.approved} · ${execLabel} · ${APPROVAL_CONTINUATION_LABELS[row.continuationStatus]}`;
}

const MAX_CLI_APPROVAL_INPUT_CHARS = 4_000;

function formatApprovalInputPreview(inputJson: string | undefined): string | undefined {
  if (inputJson === undefined) return undefined;
  let formatted = inputJson;
  try {
    formatted = JSON.stringify(JSON.parse(inputJson), null, 2);
  } catch {
    /* Fall back to raw JSON string if malformed. */
  }
  const clean = stripVTControlCharacters(formatted).replaceAll("\r", "");
  const bounded =
    clean.length <= MAX_CLI_APPROVAL_INPUT_CHARS
      ? clean
      : `${clean.slice(0, MAX_CLI_APPROVAL_INPUT_CHARS)}\n…（已截断，完整参数共 ${String(clean.length)} 字符）`;
  return bounded
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
}

export interface FormatApprovalBlockOptions {
  readonly includeInput?: boolean;
}

export function formatApprovalBlock(
  row: SerializedApproval,
  options: FormatApprovalBlockOptions = {},
): string {
  const lines = [
    `${row.id}  [${formatApprovalStatusLabel(row)}]  ${row.scheduleName}`,
    `  操作：${row.summary}${row.reason ? `（原因：${row.reason}）` : ""}`,
    `  目录：${row.cwd}  ·  运行：${row.invocationId}（第 ${String(row.attempt)} 次尝试）`,
  ];
  if (options.includeInput === true) {
    const preview = formatApprovalInputPreview(row.inputJson);
    if (preview !== undefined) {
      lines.push("  参数（原样）：", preview);
    }
  }
  if (!row.replayable) {
    lines.push(`  说明：${row.nonReplayableReason ?? "不可直接重放，请手动处理或忽略"}`);
  }
  if (row.executionStatus === "uncertain") {
    lines.push(
      `  ⚠ ${row.executionError ?? "结果待核实：原执行进程在中途退出，请人工确认操作是否已生效"}`,
    );
  } else if (row.executionStatus === "succeeded") {
    const exit =
      row.executionExitCode === undefined ? "" : `（退出码 ${String(row.executionExitCode)}）`;
    lines.push(`  执行结果：成功${exit}`);
    if (row.executionOutputExcerpt) {
      lines.push(`  执行输出：${row.executionOutputExcerpt.replace(/\s+/gu, " ").slice(0, 200)}`);
    }
  } else if (row.executionStatus === "failed" && row.executionError) {
    lines.push(`  执行失败：${row.executionError}`);
  }
  if (row.continuationStatus === "completed" && row.continuationOutputExcerpt) {
    lines.push(`  续跑摘要：${row.continuationOutputExcerpt.replace(/\s+/gu, " ").slice(0, 200)}`);
  } else if (row.continuationStatus === "failed" && row.continuationError) {
    lines.push(`  续跑失败：${row.continuationError}`);
  }
  if (row.decision === "pending") {
    lines.push(
      row.replayable
        ? `  处理：roll schedule approve ${row.id}  或  roll schedule reject ${row.id}`
        : `  处理：roll schedule reject ${row.id}`,
    );
  }
  return lines.join("\n");
}

export function describeUnsettledTree(
  row: Pick<SerializedInvocation, "treeUnsettled" | "treeSurvivorPids">,
): string | undefined {
  if (!row.treeUnsettled) {
    return undefined;
  }
  return row.treeSurvivorPids.length > 0
    ? `tree=unsettled(pid ${row.treeSurvivorPids.join(", ")})`
    : "tree=unsettled";
}

export function formatInvocationLine(row: SerializedInvocation): string {
  const tree = describeUnsettledTree(row);
  const pending =
    row.status === "needs_confirmation" && row.pendingActions.length > 0
      ? `  pending=${row.pendingActions.join(",")}`
      : "";
  return `${row.status.padEnd(19)} ${row.scheduledFor}  attempt=${String(row.attempt)}  thread=${row.threadId ?? "-"}${tree === undefined ? "" : `  ${tree}`}${pending}${row.error ? `  ${row.error}` : ""}`;
}

export type ScheduleLiveRunHint =
  | {
      readonly kind: "held";
      readonly invocationId: string;
      readonly status: string;
      readonly survivorPids: readonly number[];
    }
  | { readonly kind: "unreadable"; readonly message: string };

export function liveRunHint(
  store: Pick<ScheduleStoreInstance, "findLiveRun">,
  scheduleId: string,
): ScheduleLiveRunHint | undefined {
  try {
    const live = store.findLiveRun(scheduleId);
    if (live === undefined || !live.treeUnsettled) {
      return undefined;
    }
    return {
      kind: "held",
      invocationId: live.id,
      status: live.status,
      survivorPids: live.treeSurvivorPids,
    };
  } catch (error) {
    return { kind: "unreadable", message: error instanceof Error ? error.message : String(error) };
  }
}

export function formatScheduleLine(row: SerializedSchedule, hint?: ScheduleLiveRunHint): string {
  const maxRun = row.maxRun === undefined ? "" : `max-run=${row.maxRun}  `;
  const notify =
    row.notifyOnComplete === SCHEDULE_COMPLETION_NOTIFICATION_MODES.inherit
      ? ""
      : `notify=${row.notifyOnComplete}  `;
  const base = `${row.id}  ${row.status.padEnd(6)}  ${row.trigger.padEnd(10)}  next=${row.nextRunAt ?? "-"}  ${maxRun}${notify}${row.roundsDisplay}  ${row.name}${row.lastError ? `  ⚠ ${row.lastError}` : ""}`;
  if (hint === undefined) {
    return base;
  }
  if (hint.kind === "unreadable") {
    return `${base}  ⚠ ${hint.message}`;
  }
  const pids = hint.survivorPids.length > 0 ? `，残留 pid ${hint.survivorPids.join(", ")}` : "";
  return `${base}  ⚠ 运行 ${hint.invocationId}（${hint.status}）进程树未清${pids}；任务不再触发，用 roll schedule cancel ${hint.invocationId} --kill 清场`;
}

export function requireSchedule(
  store: Pick<ScheduleStoreInstance, "getSchedule">,
  id: string,
): ScheduleRecord {
  const record = store.getSchedule(id);
  if (record === undefined) {
    throw new Error(`定时任务 ${id} 不存在；用 roll schedule list 查看`);
  }
  return record;
}

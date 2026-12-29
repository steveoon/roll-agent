import { scheduleHostContextSchema } from "../host-contracts/schedule-context.ts";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expandTilde } from "../store/thread-store.ts";
import { DEFAULT_APPROVAL_TTL_MS } from "./approval-utils.ts";
import { SCHEDULER_LIMITS } from "./limits.ts";
import { openReadOnlySchedulerDatabase, enableSchedulerQueryOnly } from "./read-only-sqlite.ts";
import {
  SCHEDULER_SCHEMA_VERSION as SCHEMA_VERSION,
  registerSchedulerWriter,
  installSchedulerWriterGuards,
} from "./database-version.ts";
import {
  TRIGGER_KINDS,
  computeNextRunAtMs,
  computeFirstRunAtMs,
  parseTriggerJson,
  triggerSpecSchema,
  type TriggerSpec,
} from "./trigger.ts";
import {
  BEGIN_APPROVAL_EXECUTION_OUTCOMES,
  CANCEL_INVOCATION_OUTCOMES,
  COMPLETE_INVOCATION_OUTCOMES,
  EXECUTOR_LIVENESS,
  INVOCATION_FAILURE_KINDS,
  INVOCATION_FAILURE_OUTCOMES,
  INVOCATION_LIVE_STATUSES,
  INVOCATION_MODES,
  INVOCATION_STATUSES,
  INVOCATION_TERMINAL_STATUSES,
  INVOCATION_TREE_LIVENESS,
  REJECT_APPROVAL_OUTCOMES,
  SCHEDULE_APPROVAL_CONTINUATION_STATUSES,
  SCHEDULE_APPROVAL_DECISIONS,
  SCHEDULE_APPROVAL_EXECUTION_STATUSES,
  SCHEDULE_COMPLETION_NOTIFICATION_MODES,
  TRACKED_LEADER_STATES,
  SCHEDULE_STATUSES,
  SCHEDULE_STORE_ERROR_CODES,
  ScheduleStoreError,
  type BackfillThreadReferenceInput,
  type BeginApprovalExecutionResult,
  type CancelInvocationOptions,
  type CancelInvocationOutcome,
  type ClaimedInvocation,
  type CompleteInvocationInput,
  type CompleteInvocationOutcome,
  type CreateFollowUpApprovalsInput,
  type CreateScheduleInput,
  type EnqueueManualInvocationOptions,
  type ExtendScheduleInput,
  type FinishApprovalContinuationInput,
  type FinishApprovalExecutionInput,
  type ListPrunableThreadReferencesOptions,
  type ListScheduleApprovalsOptions,
  type RejectApprovalResult,
  type ScheduleApprovalContinuationStatus,
  type ScheduleApprovalDecision,
  type ScheduleApprovalExecutionStatus,
  type ScheduleApprovalRecord,
  type ScheduleExtensionRecord,
  type ScheduleExtensionResult,
  type ExecutorIdentity,
  type ExecutorLiveness,
  type ExecutorLivenessProbe,
  type FailInvocationOptions,
  type FinalizeCancellationInput,
  type InvocationFailureKind,
  type InvocationFailureOutcome,
  type InvocationMode,
  type InvocationRecord,
  type InvocationStatus,
  type InvocationTreeLivenessProbe,
  type PersistedTrackedGroup,
  type RecordInvocationTreeInput,
  type RegisterThreadReferenceInput,
  type RemoveScheduleOptions,
  type ScheduleCompletionNotificationMode,
  type ScheduleRecord,
  type ScheduleStatus,
  type ScheduleThreadReference,
  type ScheduleThreadReferenceKey,
  type ScheduleHistoryTask,
  type ScheduleRunHistoryEntry,
} from "./types.ts";

import {
  mergeScheduleToolGrantPatch,
  normalizeScheduleToolGrants,
  parseScheduleToolGrantsJson,
  serializeScheduleToolGrants,
  type ScheduleToolGrantPatch,
  type ScheduleToolGrants,
} from "./tool-grants.ts";

const BUSY_TIMEOUT_MS = 15_000;
const READABLE_SCHEMA_VERSIONS: readonly number[] = [5, 6, 7, 8, 9, 10, 11, 12, SCHEMA_VERSION];
const TERMINAL_STATUS_PLACEHOLDERS = INVOCATION_TERMINAL_STATUSES.map(() => "?").join(", ");

const LIVENESS_PROBE_RESULTS = {
  dead: "dead",
  notDead: "not-dead",
  deferred: "deferred",
} as const;
type LivenessProbeResult = (typeof LIVENESS_PROBE_RESULTS)[keyof typeof LIVENESS_PROBE_RESULTS];

const TRACKED_GROUP_PARSE_RESULTS = {
  valid: "valid",
  invalid: "invalid",
} as const;
type TrackedGroupParseResult =
  | {
      readonly kind: typeof TRACKED_GROUP_PARSE_RESULTS.valid;
      readonly groups: readonly PersistedTrackedGroup[];
    }
  | { readonly kind: typeof TRACKED_GROUP_PARSE_RESULTS.invalid };

function unsupportedSchemaVersionError(version: number): Error {
  return new Error(
    `ScheduleStore schema v${String(version)} 高于当前支持的 v${String(SCHEMA_VERSION)}`,
  );
}

function validateAuthoritativeSchedulerDatabase(db: DatabaseSync): void {
  const version = db.prepare("PRAGMA user_version").get() as { readonly user_version: number };
  if (version.user_version > SCHEMA_VERSION) {
    throw unsupportedSchemaVersionError(version.user_version);
  }
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('schedules', 'invocations')",
    )
    .all() as Array<{ readonly name: string }>;
  const names = new Set(tables.map((row) => row.name));
  if (version.user_version < 1 || !names.has("schedules") || !names.has("invocations")) {
    throw new Error("not a valid authoritative scheduler database");
  }
}

export interface ScheduleStoreOptions {
  /** Query-only connection: existing ledgers are never initialized, migrated, or chmod'ed. */
  readonly readOnly?: boolean;
  readonly maxSchedules?: number;
  readonly claimLeaseMs?: number;
  readonly retryBudget?: number;
  readonly retryBackoffMs?: number;
  readonly executorLiveness?: ExecutorLivenessProbe;
  readonly treeLiveness?: InvocationTreeLivenessProbe;
  readonly maxLivenessProbesPerClaim?: number;
  readonly livenessProbeDeferralMs?: number;
  readonly invocationRetentionPerSchedule?: number;
  readonly invocationRetentionMs?: number;
  readonly requireExistingDatabase?: boolean;
}

interface ScheduleRow {
  readonly id: string;
  readonly name: string;
  readonly prompt: string;
  readonly cwd: string;
  readonly trigger_json: string;
  readonly status: string;
  readonly authority_digest: string | null;
  readonly host_context?: string | null;
  readonly tool_grants_json?: string | null;
  readonly max_run_ms: unknown;
  readonly max_rounds?: unknown;
  readonly rounds_started?: unknown;
  readonly notify_on_complete?: unknown;
  readonly next_run_at: number | null;
  readonly last_run_at: number | null;
  readonly last_error: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

interface InvocationRow {
  readonly id: string;
  readonly schedule_id: string;
  readonly mode: string;
  readonly status: string;
  readonly scheduled_for: number;
  readonly attempt: number;
  readonly max_attempts: number;
  readonly executor_pid: number | null;
  readonly executor_start_token: string | null;
  readonly executor_probed_at: number | null;
  readonly claimed_by: string | null;
  readonly ownership_token: string | null;
  readonly lease_until: number | null;
  readonly retry_at: number | null;
  readonly thread_id: string | null;
  readonly output_excerpt: string | null;
  readonly error: string | null;
  readonly failure_kind?: string | null;
  readonly pending_actions_json: string;
  readonly created_at: number;
  readonly started_at: number | null;
  readonly finished_at: number | null;
  readonly tree_tracked_pgids: string | null;
  readonly tree_unsettled: number | null;
  readonly tree_survivor_pids: string | null;
  readonly completion_notified_attempt?: number | null;
  readonly round_number?: number | null;
}

interface ScheduleThreadReferenceRow {
  readonly invocation_id: string;
  readonly attempt: number;
  readonly schedule_id: string;
  readonly thread_id: string;
  readonly threads_dir: string;
  readonly name: string;
  readonly cwd: string;
  readonly scheduled_for: number;
  readonly mode: string;
  readonly created_at: number;
}

interface ScheduleApprovalRow {
  readonly id: string;
  readonly schedule_id: string;
  readonly schedule_name: string;
  readonly invocation_id: string;
  readonly attempt: number;
  readonly action_index: number;
  readonly thread_id: string | null;
  readonly threads_dir: string | null;
  readonly cwd: string;
  readonly agent_name: string;
  readonly tool_name: string;
  readonly summary: string;
  readonly input_json: string | null;
  readonly input_hash: string;
  readonly reason: string | null;
  readonly preconditions_json?: string | null;
  readonly replayable: number;
  readonly non_replayable_reason: string | null;
  readonly decision: string;
  readonly decided_at: number | null;
  readonly decision_note: string | null;
  readonly execution_status: string;
  readonly executor_pid: number | null;
  readonly executor_start_token: string | null;
  readonly execution_started_at: number | null;
  readonly execution_finished_at: number | null;
  readonly execution_exit_code: number | null;
  readonly execution_output_excerpt: string | null;
  readonly execution_error: string | null;
  readonly continuation_status: string;
  readonly continuation_thread_id: string | null;
  readonly continuation_output_excerpt: string | null;
  readonly continuation_error: string | null;
  readonly notified_at: number | null;
  readonly created_at: number;
  readonly expires_at: number;
  readonly updated_at: number;
}

const APPROVAL_DECISION_SET = new Set<string>(Object.values(SCHEDULE_APPROVAL_DECISIONS));
const APPROVAL_EXECUTION_SET = new Set<string>(Object.values(SCHEDULE_APPROVAL_EXECUTION_STATUSES));
const APPROVAL_CONTINUATION_SET = new Set<string>(
  Object.values(SCHEDULE_APPROVAL_CONTINUATION_STATUSES),
);

function isApprovalDecision(value: string): value is ScheduleApprovalDecision {
  return APPROVAL_DECISION_SET.has(value);
}

function isApprovalExecutionStatus(value: string): value is ScheduleApprovalExecutionStatus {
  return APPROVAL_EXECUTION_SET.has(value);
}

function isApprovalContinuationStatus(value: string): value is ScheduleApprovalContinuationStatus {
  return APPROVAL_CONTINUATION_SET.has(value);
}

function generateApprovalId(): string {
  return `apr_${randomBytes(6).toString("hex")}`;
}

function toApprovalRecord(row: ScheduleApprovalRow, nowMs?: number): ScheduleApprovalRecord {
  if (!isApprovalDecision(row.decision)) {
    throw new ScheduleStoreError(
      SCHEDULE_STORE_ERROR_CODES.invalid,
      `Invalid approval decision: ${row.decision}`,
    );
  }
  if (!isApprovalExecutionStatus(row.execution_status)) {
    throw new ScheduleStoreError(
      SCHEDULE_STORE_ERROR_CODES.invalid,
      `Invalid approval execution_status: ${row.execution_status}`,
    );
  }
  if (!isApprovalContinuationStatus(row.continuation_status)) {
    throw new ScheduleStoreError(
      SCHEDULE_STORE_ERROR_CODES.invalid,
      `Invalid approval continuation_status: ${row.continuation_status}`,
    );
  }
  const effectiveDecision =
    row.decision === SCHEDULE_APPROVAL_DECISIONS.pending &&
    nowMs !== undefined &&
    nowMs >= row.expires_at
      ? SCHEDULE_APPROVAL_DECISIONS.expired
      : row.decision;
  const executor =
    row.executor_pid !== null && row.executor_start_token !== null
      ? { pid: row.executor_pid, startToken: row.executor_start_token }
      : undefined;
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    scheduleName: row.schedule_name,
    invocationId: row.invocation_id,
    attempt: row.attempt,
    actionIndex: row.action_index,
    threadId: row.thread_id ?? undefined,
    threadsDir: row.threads_dir ?? undefined,
    cwd: row.cwd,
    agentName: row.agent_name,
    toolName: row.tool_name,
    summary: row.summary,
    inputJson: row.input_json ?? undefined,
    inputHash: row.input_hash,
    reason: row.reason ?? undefined,
    preconditionsJson: row.preconditions_json ?? undefined,
    replayable: row.replayable === 1,
    nonReplayableReason: row.non_replayable_reason ?? undefined,
    decision: effectiveDecision,
    decidedAtMs: row.decided_at ?? undefined,
    decisionNote: row.decision_note ?? undefined,
    executionStatus: row.execution_status,
    executor,
    executionStartedAtMs: row.execution_started_at ?? undefined,
    executionFinishedAtMs: row.execution_finished_at ?? undefined,
    executionExitCode: row.execution_exit_code ?? undefined,
    executionOutputExcerpt: row.execution_output_excerpt ?? undefined,
    executionError: row.execution_error ?? undefined,
    continuationStatus: row.continuation_status,
    continuationThreadId: row.continuation_thread_id ?? undefined,
    continuationOutputExcerpt: row.continuation_output_excerpt ?? undefined,
    continuationError: row.continuation_error ?? undefined,
    notifiedAtMs: row.notified_at ?? undefined,
    createdAtMs: row.created_at,
    expiresAtMs: row.expires_at,
    updatedAtMs: row.updated_at,
  };
}

function toThreadReference(row: ScheduleThreadReferenceRow): ScheduleThreadReference {
  if (!isInvocationMode(row.mode)) {
    throw new ScheduleStoreError(SCHEDULE_STORE_ERROR_CODES.invalid, "Invalid reference mode");
  }
  return {
    invocationId: row.invocation_id,
    attempt: row.attempt,
    scheduleId: row.schedule_id,
    threadId: row.thread_id,
    threadsDir: row.threads_dir,
    name: row.name,
    cwd: row.cwd,
    scheduledForMs: row.scheduled_for,
    mode: row.mode,
    createdAtMs: row.created_at,
  };
}

function validateThreadReferenceInput(input: BackfillThreadReferenceInput): void {
  if (
    !Number.isSafeInteger(input.expectedAttempt) ||
    input.expectedAttempt < 1 ||
    input.threadId.trim().length === 0 ||
    !isAbsolute(input.threadsDir)
  ) {
    throw new ScheduleStoreError(
      SCHEDULE_STORE_ERROR_CODES.invalid,
      "会话关联需要有效的 attempt、会话 ID 和绝对存储路径",
    );
  }
}

const INVOCATION_MODE_VALUES: readonly string[] = Object.values(INVOCATION_MODES);
const INVOCATION_STATUS_VALUES: readonly string[] = Object.values(INVOCATION_STATUSES);

function isInvocationMode(value: string): value is InvocationMode {
  return INVOCATION_MODE_VALUES.includes(value);
}

function isInvocationStatus(value: string): value is InvocationStatus {
  return INVOCATION_STATUS_VALUES.includes(value);
}

function parsePendingActions(json: string): readonly string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function parsePidList(json: string | null): readonly number[] {
  if (json === null) {
    return [];
  }
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter(isPositivePid) : [];
  } catch {
    return [];
  }
}

function isPositivePid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isTrackedLeaderState(value: unknown): value is PersistedTrackedGroup["leaderState"] {
  return (
    value === TRACKED_LEADER_STATES.alive ||
    value === TRACKED_LEADER_STATES.exited ||
    value === TRACKED_LEADER_STATES.unknown
  );
}

function parseTrackedGroup(value: unknown): PersistedTrackedGroup | undefined {
  if (isPositivePid(value)) {
    return { pgid: value, leaderState: TRACKED_LEADER_STATES.unknown };
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("pgid" in value) ||
    !isPositivePid(value.pgid) ||
    !("leaderState" in value) ||
    !isTrackedLeaderState(value.leaderState)
  ) {
    return undefined;
  }
  if (!("startToken" in value)) {
    return { pgid: value.pgid, leaderState: value.leaderState };
  }
  return typeof value.startToken === "string" && value.startToken.length > 0
    ? { pgid: value.pgid, leaderState: value.leaderState, startToken: value.startToken }
    : undefined;
}

function parseTrackedGroupsResult(json: string | null): TrackedGroupParseResult {
  if (json === null) {
    return { kind: TRACKED_GROUP_PARSE_RESULTS.valid, groups: [] };
  }
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) {
      return { kind: TRACKED_GROUP_PARSE_RESULTS.invalid };
    }
    const byPgid = new Map<number, PersistedTrackedGroup>();
    for (const item of parsed) {
      const group = parseTrackedGroup(item);
      if (group === undefined) {
        return { kind: TRACKED_GROUP_PARSE_RESULTS.invalid };
      }
      byPgid.set(group.pgid, group);
    }
    return { kind: TRACKED_GROUP_PARSE_RESULTS.valid, groups: [...byPgid.values()] };
  } catch {
    return { kind: TRACKED_GROUP_PARSE_RESULTS.invalid };
  }
}

function invalidTreeOwnershipMetadataError(invocationId: string): ScheduleStoreError {
  return new ScheduleStoreError(
    SCHEDULE_STORE_ERROR_CODES.invalid,
    `invocation ${invocationId} 的进程树所有权元数据无效；拒绝按空树继续，仅可显式 roll schedule cancel ${invocationId} --abandon 放弃追踪`,
  );
}

function parseTrackedGroups(
  json: string | null,
  invocationId: string,
): readonly PersistedTrackedGroup[] {
  const result = parseTrackedGroupsResult(json);
  if (result.kind === TRACKED_GROUP_PARSE_RESULTS.invalid) {
    throw invalidTreeOwnershipMetadataError(invocationId);
  }
  return result.groups;
}

function encodeTrackedGroups(groups: readonly PersistedTrackedGroup[]): string {
  const byPgid = new Map<number, PersistedTrackedGroup>();
  for (const group of groups) {
    if (!Number.isInteger(group.pgid) || group.pgid <= 0) {
      continue;
    }
    byPgid.set(
      group.pgid,
      group.startToken !== undefined && group.startToken.length > 0
        ? { pgid: group.pgid, leaderState: group.leaderState, startToken: group.startToken }
        : { pgid: group.pgid, leaderState: group.leaderState },
    );
  }
  return JSON.stringify([...byPgid.values()]);
}

function encodePidList(pids: readonly number[]): string {
  return JSON.stringify([...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))]);
}

const OCCUPYING_RUN_SQL = `(status IN (?, ?) OR (status = ? AND (tree_unsettled = 1 OR (tree_tracked_pgids IS NOT NULL AND trim(tree_tracked_pgids) != '[]'))))`;
const OCCUPYING_RUN_PARAMS = [
  INVOCATION_STATUSES.claimed,
  INVOCATION_STATUSES.running,
  INVOCATION_STATUSES.retry,
] as const;
const TREE_BEARING_STATUSES: readonly string[] = OCCUPYING_RUN_PARAMS;

function toExecutorIdentity(row: InvocationRow): ExecutorIdentity | undefined {
  return row.executor_pid !== null && row.executor_start_token !== null
    ? { pid: row.executor_pid, startToken: row.executor_start_token }
    : undefined;
}

function normalizeFailureKind(value: unknown): InvocationFailureKind | undefined {
  if (typeof value !== "string") return undefined;
  return Object.values(INVOCATION_FAILURE_KINDS).find((kind) => kind === value);
}

function toInvocationRecord(row: InvocationRow): InvocationRecord {
  if (!isInvocationMode(row.mode) || !isInvocationStatus(row.status)) {
    throw new ScheduleStoreError(
      SCHEDULE_STORE_ERROR_CODES.invalid,
      `invocation ${row.id} 的 mode/status 非法: ${row.mode}/${row.status}`,
    );
  }
  const treeTrackedGroups = parseTrackedGroups(row.tree_tracked_pgids, row.id);
  const failureKind = normalizeFailureKind(row.failure_kind);
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    mode: row.mode,
    status: row.status,
    scheduledForMs: row.scheduled_for,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    ...(typeof row.round_number === "number" &&
    Number.isSafeInteger(row.round_number) &&
    row.round_number >= 1
      ? { roundNumber: row.round_number }
      : {}),
    executor: toExecutorIdentity(row),
    claimedBy: row.claimed_by ?? undefined,
    leaseUntilMs: row.lease_until ?? undefined,
    retryAtMs: row.retry_at ?? undefined,
    threadId: row.thread_id ?? undefined,
    outputExcerpt: row.output_excerpt ?? undefined,
    error: row.error ?? undefined,
    ...(failureKind !== undefined ? { failureKind } : {}),
    pendingActions: parsePendingActions(row.pending_actions_json),
    treeTrackedPgids: treeTrackedGroups.map((group) => group.pgid),
    treeTrackedGroups,
    treeUnsettled: row.tree_unsettled === 1,
    treeSurvivorPids: parsePidList(row.tree_survivor_pids),
    createdAtMs: row.created_at,
    startedAtMs: row.started_at ?? undefined,
    finishedAtMs: row.finished_at ?? undefined,
  };
}

export interface ClaimDueInput {
  readonly workerId: string;
  readonly nowMs: number;
  readonly limit: number;
  readonly heldInvocationIds?: ReadonlySet<string>;
}

interface LiveInvocationRow extends InvocationRow {
  readonly schedule_status: string;
}

function isScheduleStatus(value: string): value is ScheduleStatus {
  return Object.values(SCHEDULE_STATUSES).some((status) => status === value);
}

function isScheduleCompletionNotificationMode(
  value: unknown,
): value is ScheduleCompletionNotificationMode {
  return (
    typeof value === "string" &&
    Object.values(SCHEDULE_COMPLETION_NOTIFICATION_MODES).some((mode) => mode === value)
  );
}

function validateNotifyOnComplete(value: unknown): ScheduleCompletionNotificationMode {
  if (value === undefined || value === null) {
    return SCHEDULE_COMPLETION_NOTIFICATION_MODES.inherit;
  }
  if (!isScheduleCompletionNotificationMode(value)) {
    throw new ScheduleStoreError(
      SCHEDULE_STORE_ERROR_CODES.invalid,
      `notifyOnComplete 必须是 ${Object.values(SCHEDULE_COMPLETION_NOTIFICATION_MODES).join("/")}`,
    );
  }
  return value;
}

function toScheduleRecord(row: ScheduleRow, db: DatabaseSync): ScheduleRecord {
  if (!isScheduleStatus(row.status)) {
    throw new ScheduleStoreError(
      SCHEDULE_STORE_ERROR_CODES.invalid,
      `schedule ${row.id} 的 status 非法: ${row.status}`,
    );
  }
  const maxRounds = validateMaxRounds(row.max_rounds ?? undefined);
  const roundsStarted = row.rounds_started ?? 0;
  if (
    typeof roundsStarted !== "number" ||
    !Number.isSafeInteger(roundsStarted) ||
    roundsStarted < 0
  ) {
    throw new ScheduleStoreError(
      SCHEDULE_STORE_ERROR_CODES.invalid,
      `schedule ${row.id} 的 roundsStarted 非法`,
    );
  }
  const latest =
    maxRounds === undefined
      ? undefined
      : (db
          .prepare(
            "SELECT * FROM invocations WHERE schedule_id = ? AND mode = ? ORDER BY scheduled_for DESC, rowid DESC LIMIT 1",
          )
          .get(row.id, INVOCATION_MODES.scheduled) as InvocationRow | undefined);
  const lastScheduledRun =
    latest === undefined
      ? undefined
      : {
          status: toInvocationRecord(latest).status,
          treeUnsettled:
            latest.tree_unsettled === 1 ||
            (latest.tree_tracked_pgids !== null && latest.tree_tracked_pgids.trim() !== "[]"),
        };
  let toolGrants: ScheduleToolGrants | undefined;
  try {
    toolGrants = parseScheduleToolGrantsJson(row.tool_grants_json);
  } catch (error) {
    throw new ScheduleStoreError(
      SCHEDULE_STORE_ERROR_CODES.invalid,
      `schedule ${row.id} 的 toolGrants 非法: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    cwd: row.cwd,
    trigger: parseTriggerJson(row.trigger_json),
    status: row.status,
    authorityDigest: row.authority_digest ?? undefined,
    ...(toolGrants === undefined ? {} : { toolGrants }),
    ...(row.host_context == null ? {} : { hostContext: parseHostContext(row.host_context) }),
    maxRunMs: validateMaxRunMs(row.max_run_ms),
    maxRounds,
    roundsStarted,
    notifyOnComplete: validateNotifyOnComplete(row.notify_on_complete),
    ...(lastScheduledRun === undefined ? {} : { lastScheduledRun }),
    nextRunAtMs: row.next_run_at ?? undefined,
    lastRunAtMs: row.last_run_at ?? undefined,
    lastError: row.last_error ?? undefined,
    createdAtMs: row.created_at,
    updatedAtMs: row.updated_at,
  };
}

function validateMaxRunMs(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < SCHEDULER_LIMITS.minMaxRunMs ||
    value > SCHEDULER_LIMITS.maxRunCeilingMs
  ) {
    throw new ScheduleStoreError(
      SCHEDULE_STORE_ERROR_CODES.invalid,
      `maxRunMs 必须是 ${String(SCHEDULER_LIMITS.minMaxRunMs)}..${String(SCHEDULER_LIMITS.maxRunCeilingMs)} 的整数毫秒`,
    );
  }
  return value;
}

function validateMaxRounds(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new ScheduleStoreError(SCHEDULE_STORE_ERROR_CODES.invalid, "maxRounds 必须是正安全整数");
  }
  return value;
}

function parseHostContext(value: unknown) {
  const parsed = scheduleHostContextSchema.safeParse(value);
  if (!parsed.success) {
    throw new ScheduleStoreError(
      SCHEDULE_STORE_ERROR_CODES.invalid,
      "Invalid schedule host context",
    );
  }
  return parsed.data;
}

function validateToolGrants(value: ScheduleToolGrants | undefined): ScheduleToolGrants | undefined {
  if (value === undefined) return undefined;
  try {
    return normalizeScheduleToolGrants(value);
  } catch (error) {
    throw new ScheduleStoreError(
      SCHEDULE_STORE_ERROR_CODES.invalid,
      `toolGrants 不合法: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function validateCreateInput(input: CreateScheduleInput): {
  readonly name: string;
  readonly prompt: string;
  readonly cwd: string;
  readonly trigger: TriggerSpec;
  readonly maxRunMs: number | undefined;
  readonly maxRounds: number | undefined;
  readonly notifyOnComplete: ScheduleCompletionNotificationMode;
  readonly toolGrants: ScheduleToolGrants | undefined;
} {
  if (input.hostContext !== undefined) parseHostContext(input.hostContext);
  const name = input.name.trim();
  if (name.length === 0 || name.length > SCHEDULER_LIMITS.maxNameChars) {
    throw new ScheduleStoreError(
      SCHEDULE_STORE_ERROR_CODES.invalid,
      `name 必须为 1..${String(SCHEDULER_LIMITS.maxNameChars)} 个字符`,
    );
  }
  const prompt = input.prompt.trim();
  if (prompt.length === 0 || prompt.length > SCHEDULER_LIMITS.maxPromptChars) {
    throw new ScheduleStoreError(
      SCHEDULE_STORE_ERROR_CODES.invalid,
      `prompt 必须为 1..${String(SCHEDULER_LIMITS.maxPromptChars)} 个字符`,
    );
  }
  if (!isAbsolute(input.cwd)) {
    throw new ScheduleStoreError(SCHEDULE_STORE_ERROR_CODES.invalid, "cwd 必须是绝对路径");
  }
  const trigger = triggerSpecSchema.safeParse(input.trigger);
  if (!trigger.success) {
    throw new ScheduleStoreError(SCHEDULE_STORE_ERROR_CODES.invalid, "trigger 不合法");
  }
  return {
    name,
    prompt,
    cwd: input.cwd,
    trigger: trigger.data,
    maxRunMs: validateMaxRunMs(input.maxRunMs),
    maxRounds: validateMaxRounds(input.maxRounds),
    notifyOnComplete: validateNotifyOnComplete(input.notifyOnComplete),
    toolGrants: validateToolGrants(input.toolGrants),
  };
}

export class ScheduleStore {
  private readonly db: DatabaseSync;
  private readonly maxSchedules: number;
  private readonly claimLeaseMs: number;
  private readonly retryBudget: number;
  private readonly retryBackoffMs: number;
  private readonly executorLiveness: ExecutorLivenessProbe;
  private readonly treeLiveness: InvocationTreeLivenessProbe | undefined;
  private readonly maxLivenessProbesPerClaim: number;
  private readonly livenessProbeDeferralMs: number;
  private readonly invocationRetentionPerSchedule: number;
  private readonly invocationRetentionMs: number;

  constructor(dir: string, options: ScheduleStoreOptions = {}) {
    this.maxSchedules = options.maxSchedules ?? 50;
    this.claimLeaseMs = options.claimLeaseMs ?? SCHEDULER_LIMITS.claimLeaseMs;
    this.retryBudget = options.retryBudget ?? SCHEDULER_LIMITS.retryBudget;
    this.retryBackoffMs = options.retryBackoffMs ?? SCHEDULER_LIMITS.retryBackoffMs;
    this.executorLiveness = options.executorLiveness ?? (() => EXECUTOR_LIVENESS.unknown);
    this.treeLiveness = options.treeLiveness;
    this.maxLivenessProbesPerClaim =
      options.maxLivenessProbesPerClaim ?? SCHEDULER_LIMITS.maxLivenessProbesPerClaim;
    this.livenessProbeDeferralMs =
      options.livenessProbeDeferralMs ?? SCHEDULER_LIMITS.livenessProbeDeferralMs;
    this.invocationRetentionPerSchedule =
      options.invocationRetentionPerSchedule ?? SCHEDULER_LIMITS.invocationRetentionPerSchedule;
    this.invocationRetentionMs =
      options.invocationRetentionMs ?? SCHEDULER_LIMITS.invocationRetentionMs;
    const resolved = expandTilde(dir);
    if (options.readOnly === true) {
      const databasePath = resolve(resolved, "schedules.db");
      const existing = existsSync(databasePath);
      if (!existing && options.requireExistingDatabase === true) {
        throw new Error("authoritative scheduler database does not exist");
      }
      this.db = existing
        ? openReadOnlySchedulerDatabase(databasePath)
        : new DatabaseSync(":memory:");
      try {
        if (existing) {
          const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
          if (!READABLE_SCHEMA_VERSIONS.includes(Number(version))) {
            throw new Error(
              `scheduler schema v${String(version)} 不支持只读查询；请停止旧 daemon 后由新版 daemon 初始化迁移`,
            );
          }
        } else {
          // An absent ledger is an empty view; create its query schema only in memory.
          this.init();
          enableSchedulerQueryOnly(this.db);
        }
      } catch (error) {
        this.db.close();
        throw error;
      }
      return;
    }
    if (options.requireExistingDatabase === true && !existsSync(resolved)) {
      throw new Error("authoritative scheduler database does not exist");
    }
    if (!existsSync(resolved)) {
      mkdirSync(resolved, { recursive: true, mode: 0o700 });
    }
    if (process.platform !== "win32") {
      chmodSync(resolved, 0o700);
    }
    const databasePath = resolve(resolved, "schedules.db");
    if (options.requireExistingDatabase === true && !existsSync(databasePath)) {
      throw new Error("authoritative scheduler database does not exist");
    }
    this.db = new DatabaseSync(databasePath);
    if (options.requireExistingDatabase === true) {
      try {
        this.db.exec(`PRAGMA busy_timeout = ${String(BUSY_TIMEOUT_MS)}`);
        validateAuthoritativeSchedulerDatabase(this.db);
      } catch (error) {
        this.db.close();
        throw error;
      }
    }
    if (process.platform !== "win32") {
      try {
        chmodSync(databasePath, 0o600);
      } catch (error) {
        this.db.close();
        throw error;
      }
    }
    try {
      this.init();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private init(): void {
    this.db.exec(
      `PRAGMA busy_timeout = ${String(BUSY_TIMEOUT_MS)};
       PRAGMA foreign_keys = ON;
       PRAGMA secure_delete = ON;`,
    );
    registerSchedulerWriter(this.db);
    const versionRow = this.db.prepare("PRAGMA user_version").get() as {
      readonly user_version: number;
    };
    if (versionRow.user_version > SCHEMA_VERSION) {
      throw unsupportedSchemaVersionError(versionRow.user_version);
    }
    const mayUpgrade = versionRow.user_version < 7;
    if (mayUpgrade) this.db.exec("PRAGMA foreign_keys = OFF;");
    try {
      this.transaction(() => {
        // Another opener may have migrated while BEGIN IMMEDIATE waited for its lock.
        const lockedVersion = (
          this.db.prepare("PRAGMA user_version").get() as { user_version: number }
        ).user_version;
        if (lockedVersion > SCHEMA_VERSION) throw unsupportedSchemaVersionError(lockedVersion);
        const rebuildSchedules =
          lockedVersion < 7 &&
          this.db
            .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schedules'")
            .get() !== undefined;
        this.db.exec(
          `CREATE TABLE IF NOT EXISTS schedules (
           id TEXT PRIMARY KEY,
           name TEXT NOT NULL,
           prompt TEXT NOT NULL,
           cwd TEXT NOT NULL,
           trigger_json TEXT NOT NULL,
           status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed')),
           authority_digest TEXT,
           max_run_ms INTEGER,
           max_rounds INTEGER CHECK (max_rounds IS NULL OR (typeof(max_rounds) = 'integer' AND max_rounds BETWEEN 1 AND 9007199254740991)),
           rounds_started INTEGER NOT NULL DEFAULT 0 CHECK (typeof(rounds_started) = 'integer' AND rounds_started BETWEEN 0 AND 9007199254740991),
           notify_on_complete TEXT NOT NULL DEFAULT 'inherit' CHECK (notify_on_complete IN ('inherit', 'on', 'off')),
           tool_grants_json TEXT,
           next_run_at INTEGER,
           last_run_at INTEGER,
           last_error TEXT,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS invocations (
           id TEXT PRIMARY KEY,
           schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
           mode TEXT NOT NULL CHECK (mode IN ('scheduled', 'manual')),
           status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'running', 'retry', 'completed', 'needs_confirmation', 'failed')),
           scheduled_for INTEGER NOT NULL,
           attempt INTEGER NOT NULL DEFAULT 0,
           max_attempts INTEGER NOT NULL DEFAULT ${String(SCHEDULER_LIMITS.retryBudget)},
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
           failure_kind TEXT,
           pending_actions_json TEXT NOT NULL DEFAULT '[]',
           created_at INTEGER NOT NULL,
           started_at INTEGER,
           finished_at INTEGER,
           tree_tracked_pgids TEXT,
           tree_unsettled INTEGER NOT NULL DEFAULT 0,
           tree_survivor_pids TEXT,
           completion_notified_attempt INTEGER,
           round_number INTEGER,
           UNIQUE (schedule_id, mode, scheduled_for)
         );
         CREATE INDEX IF NOT EXISTS idx_schedules_due
           ON schedules (next_run_at) WHERE status = 'active' AND next_run_at IS NOT NULL;
         CREATE INDEX IF NOT EXISTS idx_invocations_live
           ON invocations (schedule_id) WHERE status IN ('pending', 'claimed', 'running', 'retry');
         CREATE TABLE IF NOT EXISTS schedule_thread_refs (
           invocation_id TEXT NOT NULL,
           attempt INTEGER NOT NULL CHECK (attempt > 0),
           schedule_id TEXT NOT NULL,
           thread_id TEXT NOT NULL,
           threads_dir TEXT NOT NULL,
           name TEXT NOT NULL,
           cwd TEXT NOT NULL,
           scheduled_for INTEGER NOT NULL,
           mode TEXT NOT NULL CHECK (mode IN ('scheduled', 'manual')),
           created_at INTEGER NOT NULL,
           PRIMARY KEY (invocation_id, attempt)
         );
         CREATE INDEX IF NOT EXISTS idx_schedule_thread_refs_history
           ON schedule_thread_refs (schedule_id, scheduled_for DESC, invocation_id, attempt DESC);`,
        );
        if (lockedVersion < 7) {
          this.addMissingColumns();
        }
        if (rebuildSchedules) this.migrateRoundsInTransaction();
        this.db.exec(`CREATE TABLE IF NOT EXISTS schedule_extensions (
          request_id TEXT PRIMARY KEY CHECK (length(request_id) BETWEEN 1 AND 128),
          schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
          expected_max_rounds INTEGER NOT NULL CHECK (typeof(expected_max_rounds) = 'integer' AND expected_max_rounds BETWEEN 1 AND 9007199254740991),
          additional_rounds INTEGER NOT NULL CHECK (typeof(additional_rounds) = 'integer' AND additional_rounds BETWEEN 1 AND 9007199254740991),
          authority_digest TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          UNIQUE (schedule_id, expected_max_rounds)
        );
        CREATE TABLE IF NOT EXISTS schedule_approvals (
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
          preconditions_json TEXT,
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
        CREATE INDEX IF NOT EXISTS idx_schedule_approvals_pending
          ON schedule_approvals (decision, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_schedule_approvals_schedule_hash
          ON schedule_approvals (schedule_id, input_hash, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_schedule_approvals_invocation
          ON schedule_approvals (invocation_id, attempt, action_index ASC);`);
        if (rebuildSchedules && this.db.prepare("PRAGMA foreign_key_check").all().length !== 0) {
          throw new ScheduleStoreError(
            SCHEDULE_STORE_ERROR_CODES.invalid,
            "scheduler 迁移失败：外键关联不完整",
          );
        }
        const scheduleColumns = this.db.prepare("PRAGMA table_info(schedules)").all();
        if (!scheduleColumns.some((column) => column.name === "host_context")) {
          this.db.exec("ALTER TABLE schedules ADD COLUMN host_context TEXT");
        }
        if (!scheduleColumns.some((column) => column.name === "notify_on_complete")) {
          this.db.exec(
            "ALTER TABLE schedules ADD COLUMN notify_on_complete TEXT NOT NULL DEFAULT 'inherit' CHECK (notify_on_complete IN ('inherit', 'on', 'off'))",
          );
        }
        if (!scheduleColumns.some((column) => column.name === "tool_grants_json")) {
          this.db.exec("ALTER TABLE schedules ADD COLUMN tool_grants_json TEXT");
        }
        const invocationColumns = this.db.prepare("PRAGMA table_info(invocations)").all();
        if (!invocationColumns.some((column) => column.name === "completion_notified_attempt")) {
          this.db.exec("ALTER TABLE invocations ADD COLUMN completion_notified_attempt INTEGER");
        }
        if (!invocationColumns.some((column) => column.name === "round_number")) {
          this.db.exec("ALTER TABLE invocations ADD COLUMN round_number INTEGER");
        }
        if (!invocationColumns.some((column) => column.name === "failure_kind")) {
          this.db.exec("ALTER TABLE invocations ADD COLUMN failure_kind TEXT");
        }
        const approvalColumns = this.db.prepare("PRAGMA table_info(schedule_approvals)").all();
        if (!approvalColumns.some((column) => column.name === "preconditions_json")) {
          this.db.exec("ALTER TABLE schedule_approvals ADD COLUMN preconditions_json TEXT");
        }
        installSchedulerWriterGuards(this.db);
        if (lockedVersion !== SCHEMA_VERSION) {
          this.db.exec(`PRAGMA user_version = ${String(SCHEMA_VERSION)};`);
        }
      });
    } finally {
      if (mayUpgrade) this.db.exec("PRAGMA foreign_keys = ON;");
    }
  }

  private migrateRoundsInTransaction(): void {
    // Copy rowid to preserve stable list ordering; never rename the old parent table,
    // which would rewrite invocation foreign keys to the temporary name.
    this.db.exec(`CREATE TABLE schedules_v7 (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      cwd TEXT NOT NULL,
      trigger_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed')),
      authority_digest TEXT,
      max_run_ms INTEGER,
      max_rounds INTEGER CHECK (max_rounds IS NULL OR (typeof(max_rounds) = 'integer' AND max_rounds BETWEEN 1 AND 9007199254740991)),
      rounds_started INTEGER NOT NULL DEFAULT 0 CHECK (typeof(rounds_started) = 'integer' AND rounds_started BETWEEN 0 AND 9007199254740991),
      next_run_at INTEGER,
      last_run_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO schedules_v7 (rowid, id, name, prompt, cwd, trigger_json, status,
      authority_digest, max_run_ms, next_run_at, last_run_at, last_error, created_at, updated_at)
    SELECT rowid, id, name, prompt, cwd, trigger_json, status,
      authority_digest, max_run_ms, next_run_at, last_run_at, last_error, created_at, updated_at FROM schedules;
    DROP TABLE schedules;
    ALTER TABLE schedules_v7 RENAME TO schedules;
    CREATE INDEX idx_schedules_due ON schedules (next_run_at)
      WHERE status = 'active' AND next_run_at IS NOT NULL;`);
  }

  private addMissingColumns(): void {
    const additions = [
      { table: "schedules", column: "authority_digest", definition: "TEXT" },
      { table: "schedules", column: "max_run_ms", definition: "INTEGER" },
      {
        table: "invocations",
        column: "max_attempts",
        definition: `INTEGER NOT NULL DEFAULT ${String(SCHEDULER_LIMITS.retryBudget)}`,
      },
      { table: "invocations", column: "executor_pid", definition: "INTEGER" },
      { table: "invocations", column: "executor_start_token", definition: "TEXT" },
      { table: "invocations", column: "executor_probed_at", definition: "INTEGER" },
      { table: "invocations", column: "tree_tracked_pgids", definition: "TEXT" },
      {
        table: "invocations",
        column: "tree_unsettled",
        definition: "INTEGER NOT NULL DEFAULT 0",
      },
      { table: "invocations", column: "tree_survivor_pids", definition: "TEXT" },
    ] as const;
    for (const addition of additions) {
      const existing = (
        this.db.prepare(`PRAGMA table_info(${addition.table})`).all() as Array<{
          readonly name: string;
        }>
      ).map((column) => column.name);
      if (!existing.includes(addition.column)) {
        this.db.exec(
          `ALTER TABLE ${addition.table} ADD COLUMN ${addition.column} ${addition.definition}`,
        );
      }
    }
    this.clampOversizedIntervals();
  }

  private clampOversizedIntervals(): void {
    const rows = this.db.prepare("SELECT id, trigger_json FROM schedules").all() as Array<{
      readonly id: string;
      readonly trigger_json: string;
    }>;
    for (const row of rows) {
      let raw: unknown;
      try {
        raw = JSON.parse(row.trigger_json) as unknown;
      } catch {
        continue;
      }
      if (
        typeof raw !== "object" ||
        raw === null ||
        !("kind" in raw) ||
        raw.kind !== TRIGGER_KINDS.interval ||
        !("everyMs" in raw) ||
        typeof raw.everyMs !== "number" ||
        raw.everyMs <= SCHEDULER_LIMITS.maxIntervalMs
      ) {
        continue;
      }
      this.db
        .prepare(
          `UPDATE schedules SET trigger_json = ?, status = ?, last_error = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          JSON.stringify({ kind: TRIGGER_KINDS.interval, everyMs: SCHEDULER_LIMITS.maxIntervalMs }),
          SCHEDULE_STATUSES.paused,
          `原间隔 ${String(raw.everyMs)} ms 超过上限 365 天，已按 365 天登记并暂停；确认后 roll schedule resume`,
          Date.now(),
          row.id,
        );
    }
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createSchedule(input: CreateScheduleInput, nowMs?: number): ScheduleRecord {
    const valid = validateCreateInput(input);
    return this.transaction(() =>
      this.insertScheduleInTransaction(valid, input, nowMs ?? Date.now()),
    );
  }

  createScheduleIdempotent(
    input: CreateScheduleInput,
    nowMs?: number,
  ): {
    readonly created: boolean;
    readonly reauthorized: boolean;
    readonly schedule: ScheduleRecord;
  } {
    const valid = validateCreateInput(input);
    const defaultMaxRunMs = String(SCHEDULER_LIMITS.maxRunMs);
    return this.transaction(() => {
      const creationTimeMs = nowMs ?? Date.now();
      const toolGrantsJson = serializeScheduleToolGrants(valid.toolGrants);
      const existing = this.db
        .prepare(
          `SELECT * FROM schedules
            WHERE status = ? AND prompt = ? AND cwd = ? AND trigger_json = ?
              AND COALESCE(max_run_ms, ${defaultMaxRunMs}) = COALESCE(?, ${defaultMaxRunMs})
              AND max_rounds IS ? AND host_context IS ? AND notify_on_complete = ?
              AND tool_grants_json IS ?`,
        )
        .get(
          SCHEDULE_STATUSES.active,
          valid.prompt,
          valid.cwd,
          JSON.stringify(valid.trigger),
          valid.maxRunMs ?? null,
          valid.maxRounds ?? null,
          input.hostContext ?? null,
          valid.notifyOnComplete,
          toolGrantsJson,
        ) as ScheduleRow | undefined;
      if (existing !== undefined) {
        const nextDigest = input.authorityDigest ?? null;
        if ((existing.authority_digest ?? null) !== nextDigest) {
          this.db
            .prepare("UPDATE schedules SET authority_digest = ?, updated_at = ? WHERE id = ?")
            .run(nextDigest, creationTimeMs, existing.id);
          return {
            created: false,
            reauthorized: true,
            schedule: this.requireSchedule(existing.id),
          };
        }
        return {
          created: false,
          reauthorized: false,
          schedule: toScheduleRecord(existing, this.db),
        };
      }
      return {
        created: true,
        reauthorized: false,
        schedule: this.insertScheduleInTransaction(valid, input, creationTimeMs),
      };
    });
  }

  private insertScheduleInTransaction(
    valid: ReturnType<typeof validateCreateInput>,
    input: CreateScheduleInput,
    nowMs: number,
  ): ScheduleRecord {
    const countRow = this.db.prepare("SELECT COUNT(*) AS count FROM schedules").get() as {
      readonly count: number;
    };
    if (countRow.count >= this.maxSchedules) {
      throw new ScheduleStoreError(
        SCHEDULE_STORE_ERROR_CODES.limitReached,
        `已达到定时任务上限 ${String(this.maxSchedules)}，请先删除不再需要的任务`,
      );
    }
    if (
      input.fireImmediately === true &&
      (valid.trigger.kind !== "interval" || valid.trigger.startAtMs !== undefined)
    ) {
      throw new ScheduleStoreError(
        SCHEDULE_STORE_ERROR_CODES.invalid,
        "立即触发不能与日历规则或 startAt 同时使用",
      );
    }
    const id = randomUUID();
    const nextRunAt =
      input.fireImmediately === true ? nowMs : computeFirstRunAtMs(valid.trigger, nowMs);
    if (input.expectedFirstRunAtMs !== undefined && nextRunAt !== input.expectedFirstRunAtMs) {
      throw new ScheduleStoreError(
        SCHEDULE_STORE_ERROR_CODES.invalid,
        "首次运行时间在确认后已变化，请重新发起确认",
      );
    }
    this.db
      .prepare(
        `INSERT INTO schedules
           (id, name, prompt, cwd, trigger_json, status, authority_digest, max_run_ms,
            next_run_at, created_at, updated_at, max_rounds, host_context, notify_on_complete,
            tool_grants_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        valid.name,
        valid.prompt,
        valid.cwd,
        JSON.stringify(valid.trigger),
        SCHEDULE_STATUSES.active,
        input.authorityDigest ?? null,
        valid.maxRunMs ?? null,
        nextRunAt,
        nowMs,
        nowMs,
        valid.maxRounds ?? null,
        input.hostContext ?? null,
        valid.notifyOnComplete,
        serializeScheduleToolGrants(valid.toolGrants),
      );
    return this.requireSchedule(id);
  }

  setScheduleToolGrants(
    id: string,
    grants: ScheduleToolGrants | undefined,
    nowMs: number = Date.now(),
  ): ScheduleRecord | undefined {
    const validated = validateToolGrants(grants);
    const serialized = serializeScheduleToolGrants(validated);
    return this.transaction(() => {
      const result = this.db
        .prepare("UPDATE schedules SET tool_grants_json = ?, updated_at = ? WHERE id = ?")
        .run(serialized, nowMs, id);
      if (result.changes !== 1) return undefined;
      return this.requireSchedule(id);
    });
  }

  appendScheduleToolGrant(
    id: string,
    patch: ScheduleToolGrantPatch,
    nowMs: number = Date.now(),
  ): ScheduleRecord | undefined {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id) as
        | ScheduleRow
        | undefined;
      if (row === undefined) return undefined;
      const existing = parseScheduleToolGrantsJson(row.tool_grants_json);
      let merged: ScheduleToolGrants;
      try {
        merged = mergeScheduleToolGrantPatch(existing, patch);
      } catch (error) {
        throw new ScheduleStoreError(
          SCHEDULE_STORE_ERROR_CODES.invalid,
          `toolGrants 合并失败: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      this.db
        .prepare("UPDATE schedules SET tool_grants_json = ?, updated_at = ? WHERE id = ?")
        .run(serializeScheduleToolGrants(merged), nowMs, id);
      return this.requireSchedule(id);
    });
  }

  setScheduleNotifyOnComplete(
    id: string,
    mode: ScheduleCompletionNotificationMode,
    nowMs: number = Date.now(),
  ): ScheduleRecord | undefined {
    const validated = validateNotifyOnComplete(mode);
    return this.transaction(() => {
      const result = this.db
        .prepare("UPDATE schedules SET notify_on_complete = ?, updated_at = ? WHERE id = ?")
        .run(validated, nowMs, id);
      if (result.changes !== 1) return undefined;
      return this.requireSchedule(id);
    });
  }

  setAuthorityDigest(id: string, digest: string, nowMs: number = Date.now()): boolean {
    const result = this.db
      .prepare("UPDATE schedules SET authority_digest = ?, updated_at = ? WHERE id = ?")
      .run(digest, nowMs, id);
    return result.changes === 1;
  }

  resumeSchedule(id: string, authorityDigest: string, nowMs: number = Date.now()): boolean {
    return this.transaction(() => {
      const schedule = this.db.prepare("SELECT status FROM schedules WHERE id = ?").get(id);
      if (schedule?.status === SCHEDULE_STATUSES.completed) {
        throw new ScheduleStoreError(
          SCHEDULE_STORE_ERROR_CODES.invalid,
          "任务已结束，轮数已用尽；请用 roll schedule extend <id> --rounds N 追加轮数",
        );
      }
      const result = this.db
        .prepare(
          "UPDATE schedules SET status = ?, authority_digest = ?, updated_at = ? WHERE id = ?",
        )
        .run(SCHEDULE_STATUSES.active, authorityDigest, nowMs, id);
      this.reconcileRoundsInTransaction(id, nowMs);
      return result.changes === 1;
    });
  }

  getScheduleExtension(requestId: string): ScheduleExtensionRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM schedule_extensions WHERE request_id = ?")
      .get(requestId) as
      | {
          readonly request_id: string;
          readonly schedule_id: string;
          readonly expected_max_rounds: number;
          readonly additional_rounds: number;
          readonly authority_digest: string;
          readonly created_at: number;
        }
      | undefined;
    return row === undefined
      ? undefined
      : {
          requestId: row.request_id,
          scheduleId: row.schedule_id,
          expectedMaxRounds: row.expected_max_rounds,
          additionalRounds: row.additional_rounds,
          authorityDigest: row.authority_digest,
          createdAtMs: row.created_at,
        };
  }

  extendSchedule(input: ExtendScheduleInput, nowMs: number = Date.now()): ScheduleExtensionResult {
    const additional = validateMaxRounds(input.additionalRounds);
    const expected = validateMaxRounds(input.expectedMaxRounds);
    if (
      additional === undefined ||
      expected === undefined ||
      !Number.isSafeInteger(expected + additional)
    ) {
      throw new ScheduleStoreError(
        SCHEDULE_STORE_ERROR_CODES.invalid,
        "追加轮数及原上限必须为正安全整数，追加后的总轮数不得溢出",
      );
    }
    if (
      typeof input.requestId !== "string" ||
      input.requestId.trim().length === 0 ||
      input.requestId.length > 128
    ) {
      throw new ScheduleStoreError(
        SCHEDULE_STORE_ERROR_CODES.invalid,
        "requestId 必须为 1..128 字符的非空请求标识；重试时复用原标识",
      );
    }
    if (typeof input.authorityDigest !== "string" || input.authorityDigest.trim().length === 0) {
      throw new ScheduleStoreError(
        SCHEDULE_STORE_ERROR_CODES.invalid,
        "追加轮数必须重新核验工作区权限",
      );
    }
    return this.transaction(() => {
      const receipt = this.getScheduleExtension(input.requestId);
      if (receipt !== undefined) {
        if (
          receipt.scheduleId !== input.scheduleId ||
          receipt.expectedMaxRounds !== expected ||
          receipt.additionalRounds !== additional
        ) {
          throw new ScheduleStoreError(
            SCHEDULE_STORE_ERROR_CODES.invalid,
            "requestId 已用于不同的追加请求；请检查原请求参数",
          );
        }
        // A replay never reauthorizes or moves the next run, even after later extensions.
        return { extended: false, schedule: this.requireSchedule(input.scheduleId) };
      }
      const schedule = this.requireSchedule(input.scheduleId);
      if (schedule.maxRounds === undefined) {
        throw new ScheduleStoreError(
          SCHEDULE_STORE_ERROR_CODES.invalid,
          "不限轮数的任务不需要追加额度",
        );
      }
      if (schedule.maxRounds !== expected) {
        throw new ScheduleStoreError(
          SCHEDULE_STORE_ERROR_CODES.invalid,
          "任务轮数上限已变化，追加请求已过期；请刷新任务并核对原请求结果",
        );
      }
      if (
        schedule.status !== SCHEDULE_STATUSES.completed ||
        schedule.roundsStarted !== schedule.maxRounds
      ) {
        throw new ScheduleStoreError(
          SCHEDULE_STORE_ERROR_CODES.invalid,
          "仅能为已结束且轮数用尽的有限任务追加轮数",
        );
      }
      const unsettled = this.db
        .prepare(
          `SELECT id FROM invocations WHERE schedule_id = ? AND
          (status IN ('pending', 'claimed', 'running', 'retry') OR tree_unsettled = 1
           OR (tree_tracked_pgids IS NOT NULL AND trim(tree_tracked_pgids) != '[]')) LIMIT 1`,
        )
        .get(schedule.id);
      if (unsettled !== undefined) {
        throw new ScheduleStoreError(
          SCHEDULE_STORE_ERROR_CODES.invalid,
          "任务仍有待执行、运行中或未清场的记录，暂不能追加轮数；请先完成运行收尾",
        );
      }
      const nextRunAtMs = computeNextRunAtMs(schedule.trigger, nowMs);
      if (
        !Number.isSafeInteger(nowMs) ||
        !Number.isSafeInteger(nextRunAtMs) ||
        !Number.isFinite(new Date(nextRunAtMs).getTime())
      ) {
        throw new ScheduleStoreError(
          SCHEDULE_STORE_ERROR_CODES.invalid,
          "追加时间或下次执行时间超出有效范围",
        );
      }
      this.db
        .prepare(
          `INSERT INTO schedule_extensions (request_id, schedule_id, expected_max_rounds,
          additional_rounds, authority_digest, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(input.requestId, schedule.id, expected, additional, input.authorityDigest, nowMs);
      this.db
        .prepare(
          `UPDATE schedules SET max_rounds = ?, authority_digest = ?, status = ?,
          next_run_at = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          expected + additional,
          input.authorityDigest,
          SCHEDULE_STATUSES.active,
          nextRunAtMs,
          nowMs,
          schedule.id,
        );
      return { extended: true, schedule: this.requireSchedule(schedule.id) };
    });
  }

  getSchedule(id: string): ScheduleRecord | undefined {
    const row = this.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id) as
      | ScheduleRow
      | undefined;
    return row ? toScheduleRecord(row, this.db) : undefined;
  }

  listSchedules(): ScheduleRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM schedules ORDER BY created_at ASC, rowid ASC")
      .all() as unknown as ScheduleRow[];
    return rows.map((row) => toScheduleRecord(row, this.db));
  }

  setScheduleStatus(id: string, status: ScheduleStatus, nowMs: number = Date.now()): boolean {
    return this.transaction(() => {
      const schedule = this.db.prepare("SELECT status FROM schedules WHERE id = ?").get(id);
      if (schedule === undefined) return false;
      if (schedule.status === SCHEDULE_STATUSES.completed) {
        if (status === SCHEDULE_STATUSES.active) {
          throw new ScheduleStoreError(
            SCHEDULE_STORE_ERROR_CODES.invalid,
            "任务已结束，轮数已用尽；请用 roll schedule extend <id> --rounds N 追加轮数",
          );
        }
        return true;
      }
      if (status === SCHEDULE_STATUSES.completed) {
        throw new ScheduleStoreError(
          SCHEDULE_STORE_ERROR_CODES.invalid,
          "结束状态由调度器在轮数用尽且运行结算后设置",
        );
      }
      const result = this.db
        .prepare("UPDATE schedules SET status = ?, updated_at = ? WHERE id = ?")
        .run(status, nowMs, id);
      if (result.changes !== 1) {
        return false;
      }
      if (status === SCHEDULE_STATUSES.paused) {
        const retrying = this.db
          .prepare("SELECT id FROM invocations WHERE schedule_id = ? AND mode = ? AND status = ?")
          .all(id, INVOCATION_MODES.scheduled, INVOCATION_STATUSES.retry) as Array<{
          readonly id: string;
        }>;
        for (const row of retrying) {
          this.finishInvocationAsFailedInTransaction(row.id, "任务已暂停，放弃重试", nowMs);
        }
      }
      this.reconcileRoundsInTransaction(id, nowMs);
      return true;
    });
  }

  probeExecutor(executor: ExecutorIdentity): ExecutorLiveness {
    return this.executorLiveness(executor);
  }

  listRunningInvocations(): InvocationRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM invocations WHERE status = ? ORDER BY started_at ASC")
      .all(INVOCATION_STATUSES.running) as unknown as InvocationRow[];
    return rows.map(toInvocationRecord);
  }

  listActiveWorkerInvocations(): InvocationRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM invocations WHERE status IN (?, ?)
          ORDER BY COALESCE(started_at, created_at) ASC, created_at ASC`,
      )
      .all(INVOCATION_STATUSES.claimed, INVOCATION_STATUSES.running) as unknown as InvocationRow[];
    return rows.map(toInvocationRecord);
  }

  listOccupyingInvocations(): InvocationRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM invocations WHERE ${OCCUPYING_RUN_SQL}
          ORDER BY COALESCE(started_at, created_at) ASC, created_at ASC`,
      )
      .all(...OCCUPYING_RUN_PARAMS) as unknown as InvocationRow[];
    return rows.map(toInvocationRecord);
  }

  prepareWorkerShutdown(
    workerId: string,
    reason: string,
    nowMs: number = Date.now(),
  ): ClaimedInvocation[] {
    return this.transaction(() => {
      const claimed = this.db
        .prepare("SELECT id FROM invocations WHERE claimed_by = ? AND status = ?")
        .all(workerId, INVOCATION_STATUSES.claimed) as Array<{ readonly id: string }>;
      for (const row of claimed) {
        this.finishInvocationAsFailedInTransaction(row.id, reason, nowMs);
      }
      const running = this.db
        .prepare(
          `SELECT * FROM invocations WHERE claimed_by = ? AND status = ?
            ORDER BY started_at ASC, created_at ASC`,
        )
        .all(workerId, INVOCATION_STATUSES.running) as unknown as InvocationRow[];
      return running.map((row) => {
        if (row.ownership_token === null) {
          throw new ScheduleStoreError(
            SCHEDULE_STORE_ERROR_CODES.invalid,
            `running invocation ${row.id} 缺少 ownership token`,
          );
        }
        const claim = this.loadClaim(row.id, row.ownership_token);
        if (claim === undefined) {
          throw new ScheduleStoreError(
            SCHEDULE_STORE_ERROR_CODES.invalid,
            `running invocation ${row.id} 无法加载 worker claim`,
          );
        }
        return claim;
      });
    });
  }

  removeSchedule(id: string, options: RemoveScheduleOptions = {}): boolean {
    return this.transaction(() => {
      if (options.abandon !== true) {
        const occupying = this.db
          .prepare(
            `SELECT id, status FROM invocations WHERE schedule_id = ? AND ${OCCUPYING_RUN_SQL} LIMIT 1`,
          )
          .get(id, ...OCCUPYING_RUN_PARAMS) as
          | { readonly id: string; readonly status: string }
          | undefined;
        if (occupying !== undefined) {
          throw new ScheduleStoreError(
            SCHEDULE_STORE_ERROR_CODES.invalid,
            `定时任务 ${id} 仍有未结束的运行（invocation ${occupying.id}，${occupying.status}）；先 cancel --kill 清场，或显式 --abandon 放弃追踪`,
          );
        }
        if (this.hasApprovalsTable()) {
          const runningApproval = this.db
            .prepare(
              `SELECT id FROM schedule_approvals
                WHERE schedule_id = ? AND execution_status = ?
                LIMIT 1`,
            )
            .get(id, SCHEDULE_APPROVAL_EXECUTION_STATUSES.running) as
            | { readonly id: string }
            | undefined;
          if (runningApproval !== undefined) {
            throw new ScheduleStoreError(
              SCHEDULE_STORE_ERROR_CODES.invalid,
              `定时任务 ${id} 仍有正在执行的审批操作（${runningApproval.id}），请等待其结束或核实后再删除`,
            );
          }
        }
      }
      if (this.hasApprovalsTable()) {
        this.db.prepare("DELETE FROM schedule_approvals WHERE schedule_id = ?").run(id);
      }
      const result = this.db.prepare("DELETE FROM schedules WHERE id = ?").run(id);
      return result.changes === 1;
    });
  }

  enqueueManualInvocation(
    scheduleId: string,
    nowMs: number = Date.now(),
    options: EnqueueManualInvocationOptions = {},
  ): InvocationRecord {
    const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? this.retryBudget));
    return this.transaction(() => {
      this.requireSchedule(scheduleId);
      const id = randomUUID();
      for (let offset = 0; offset < 1_000; offset += 1) {
        const inserted = this.db
          .prepare(
            `INSERT OR IGNORE INTO invocations
               (id, schedule_id, mode, status, scheduled_for, attempt, max_attempts, created_at)
             VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
          )
          .run(
            id,
            scheduleId,
            INVOCATION_MODES.manual,
            INVOCATION_STATUSES.pending,
            nowMs + offset,
            maxAttempts,
            nowMs,
          );
        if (inserted.changes === 1) {
          return this.requireInvocation(id);
        }
      }
      throw new ScheduleStoreError(
        SCHEDULE_STORE_ERROR_CODES.invalid,
        `schedule ${scheduleId} 的手动触发入队失败`,
      );
    });
  }

  claimPendingInvocation(
    id: string,
    workerId: string,
    nowMs: number = Date.now(),
  ): ClaimedInvocation | undefined {
    return this.transaction(() => {
      const token = randomUUID();
      const result = this.db
        .prepare(
          `UPDATE invocations
             SET status = ?, claimed_by = ?, ownership_token = ?, lease_until = ?, attempt = 1,
                 retry_at = NULL
           WHERE id = ? AND status = ?
             AND NOT EXISTS (
               SELECT 1 FROM invocations o
                WHERE o.schedule_id = (SELECT schedule_id FROM invocations WHERE id = ?)
                  AND o.id != ? AND ${OCCUPYING_RUN_SQL})`,
        )
        .run(
          INVOCATION_STATUSES.claimed,
          workerId,
          token,
          nowMs + this.claimLeaseMs,
          id,
          INVOCATION_STATUSES.pending,
          id,
          id,
          ...OCCUPYING_RUN_PARAMS,
        );
      return result.changes === 1 ? this.loadClaim(id, token) : undefined;
    });
  }

  findLiveRun(scheduleId: string): InvocationRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM invocations WHERE schedule_id = ? AND ${OCCUPYING_RUN_SQL}
          ORDER BY started_at ASC, created_at ASC LIMIT 1`,
      )
      .get(scheduleId, ...OCCUPYING_RUN_PARAMS) as InvocationRow | undefined;
    return row ? toInvocationRecord(row) : undefined;
  }

  discardPendingInvocation(id: string): boolean {
    const result = this.db
      .prepare("DELETE FROM invocations WHERE id = ? AND status = ?")
      .run(id, INVOCATION_STATUSES.pending);
    return result.changes === 1;
  }

  cancelInvocation(
    id: string,
    reason: string,
    nowMs: number = Date.now(),
    options: CancelInvocationOptions = {},
  ): CancelInvocationOutcome {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM invocations WHERE id = ?").get(id) as
        | InvocationRow
        | undefined;
      return this.cancelInvocationInTransaction(row, reason, nowMs, options);
    });
  }

  finalizeCancellation(input: FinalizeCancellationInput): CancelInvocationOutcome {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM invocations WHERE id = ?").get(input.id) as
        | InvocationRow
        | undefined;
      const mismatch = this.revisionMismatch(row, {
        ...(input.expectedOwnershipToken !== undefined
          ? { expectedOwnershipToken: input.expectedOwnershipToken }
          : {}),
        expectedAttempt: input.expectedAttempt,
        ...(input.expectedClaimedBy !== undefined
          ? { expectedClaimedBy: input.expectedClaimedBy }
          : {}),
      });
      if (mismatch !== undefined) {
        return mismatch;
      }
      if (
        input.abandon !== true &&
        row !== undefined &&
        parseTrackedGroupsResult(row.tree_tracked_pgids).kind ===
          TRACKED_GROUP_PARSE_RESULTS.invalid
      ) {
        return CANCEL_INVOCATION_OUTCOMES.treeUnsettled;
      }
      const executorBlock =
        row === undefined ? undefined : this.executorBlocksCancel(row, input.abandon === true);
      if (executorBlock !== undefined) {
        return executorBlock;
      }
      if (
        input.tree !== undefined &&
        row !== undefined &&
        TREE_BEARING_STATUSES.includes(row.status)
      ) {
        const written = this.writeInvocationTreeInTransaction({
          id: input.id,
          unsettled: input.tree.unsettled,
          ...(input.tree.trackedGroups !== undefined
            ? { trackedGroups: input.tree.trackedGroups }
            : {}),
          ...(input.tree.survivorPids !== undefined
            ? { survivorPids: input.tree.survivorPids }
            : {}),
          expectedAttempt: input.expectedAttempt,
        });
        if (!written) {
          return CANCEL_INVOCATION_OUTCOMES.ownershipChanged;
        }
      }
      const current = this.db.prepare("SELECT * FROM invocations WHERE id = ?").get(input.id) as
        | InvocationRow
        | undefined;
      return this.cancelInvocationInTransaction(
        current,
        input.reason,
        input.nowMs,
        {
          ...(input.abandon === true ? { abandon: true } : {}),
          expectedAttempt: input.expectedAttempt,
          ...(input.expectedOwnershipToken !== undefined
            ? { expectedOwnershipToken: input.expectedOwnershipToken }
            : {}),
          ...(input.expectedClaimedBy !== undefined
            ? { expectedClaimedBy: input.expectedClaimedBy }
            : {}),
        },
        { executorChecked: true },
      );
    });
  }

  private executorBlocksCancel(
    row: InvocationRow,
    abandon: boolean,
  ): CancelInvocationOutcome | undefined {
    if (row.status !== INVOCATION_STATUSES.running || abandon) {
      return undefined;
    }
    const executor = toExecutorIdentity(row);
    const liveness =
      executor === undefined ? EXECUTOR_LIVENESS.unknown : this.executorLiveness(executor);
    if (liveness === EXECUTOR_LIVENESS.alive || liveness === EXECUTOR_LIVENESS.descendants) {
      return CANCEL_INVOCATION_OUTCOMES.executorAlive;
    }
    if (liveness === EXECUTOR_LIVENESS.unknown) {
      return CANCEL_INVOCATION_OUTCOMES.executorUnknown;
    }
    return undefined;
  }

  private revisionMismatch(
    row: InvocationRow | undefined,
    options: CancelInvocationOptions,
  ): CancelInvocationOutcome | undefined {
    if (row === undefined || !isInvocationStatus(row.status)) {
      return CANCEL_INVOCATION_OUTCOMES.notFound;
    }
    if (
      options.expectedOwnershipToken !== undefined &&
      row.ownership_token !== options.expectedOwnershipToken
    ) {
      return CANCEL_INVOCATION_OUTCOMES.ownershipChanged;
    }
    if (options.expectedAttempt !== undefined && row.attempt !== options.expectedAttempt) {
      return CANCEL_INVOCATION_OUTCOMES.ownershipChanged;
    }
    if (
      options.expectedClaimedBy !== undefined &&
      (row.claimed_by ?? undefined) !== options.expectedClaimedBy
    ) {
      return CANCEL_INVOCATION_OUTCOMES.ownershipChanged;
    }
    return undefined;
  }

  private cancelInvocationInTransaction(
    row: InvocationRow | undefined,
    reason: string,
    nowMs: number,
    options: CancelInvocationOptions,
    checks: { readonly executorChecked?: boolean } = {},
  ): CancelInvocationOutcome {
    const mismatch = this.revisionMismatch(row, options);
    if (mismatch !== undefined) {
      return mismatch;
    }
    if (row === undefined || !isInvocationStatus(row.status)) {
      return CANCEL_INVOCATION_OUTCOMES.notFound;
    }
    if (!(INVOCATION_LIVE_STATUSES as readonly InvocationStatus[]).includes(row.status)) {
      return CANCEL_INVOCATION_OUTCOMES.terminal;
    }
    const executorBlock =
      checks.executorChecked === true
        ? undefined
        : this.executorBlocksCancel(row, options.abandon === true);
    if (executorBlock !== undefined) {
      return executorBlock;
    }
    const force = options.abandon === true;
    if (!force && this.treeBlocksTerminal(row)) {
      return CANCEL_INVOCATION_OUTCOMES.treeUnsettled;
    }
    if (!this.finishInvocationAsFailedInTransaction(row.id, reason, nowMs, { force })) {
      return CANCEL_INVOCATION_OUTCOMES.treeUnsettled;
    }
    return CANCEL_INVOCATION_OUTCOMES.cancelled;
  }

  private deferLiveRowInTransaction(row: InvocationRow, nowMs: number): void {
    const column = row.status === INVOCATION_STATUSES.retry ? "retry_at" : "lease_until";
    this.db
      .prepare(`UPDATE invocations SET ${column} = ? WHERE id = ?`)
      .run(nowMs + this.claimLeaseMs, row.id);
  }

  private pauseInvalidScheduleInTransaction(id: string, error: unknown, nowMs: number): void {
    this.db
      .prepare("UPDATE schedules SET status = ?, last_error = ?, updated_at = ? WHERE id = ?")
      .run(
        SCHEDULE_STATUSES.paused,
        `任务配置无法解析，已暂停：${error instanceof Error ? error.message : String(error)}`,
        nowMs,
        id,
      );
  }

  private decodeScheduleForClaimInTransaction(
    row: ScheduleRow,
    nowMs: number,
  ): ScheduleRecord | undefined {
    try {
      return toScheduleRecord(row, this.db);
    } catch (error) {
      this.pauseInvalidScheduleInTransaction(row.id, error, nowMs);
      return undefined;
    }
  }

  private loadScheduleForClaimInTransaction(id: string, nowMs: number): ScheduleRecord | undefined {
    const row = this.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id) as
      | ScheduleRow
      | undefined;
    return row === undefined ? undefined : this.decodeScheduleForClaimInTransaction(row, nowMs);
  }

  private hasOtherLiveRunInTransaction(scheduleId: string, exceptId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS present FROM invocations
          WHERE schedule_id = ? AND id != ? AND ${OCCUPYING_RUN_SQL} LIMIT 1`,
      )
      .get(scheduleId, exceptId, ...OCCUPYING_RUN_PARAMS);
    return row !== undefined;
  }

  claimDue(input: ClaimDueInput): ClaimedInvocation[] {
    const held = input.heldInvocationIds ?? new Set<string>();
    return this.transaction(() => {
      const claimed: ClaimedInvocation[] = [];
      const liveRows = this.db
        .prepare(
          `SELECT i.*, s.status AS schedule_status FROM invocations i
             JOIN schedules s ON s.id = i.schedule_id
            WHERE i.status = ?
               OR (i.status = ? AND i.retry_at IS NOT NULL AND i.retry_at <= ?)
               OR (i.status IN (?, ?) AND i.lease_until IS NOT NULL AND i.lease_until <= ?)
            ORDER BY i.scheduled_for ASC, i.created_at ASC`,
        )
        .all(
          INVOCATION_STATUSES.pending,
          INVOCATION_STATUSES.retry,
          input.nowMs,
          INVOCATION_STATUSES.claimed,
          INVOCATION_STATUSES.running,
          input.nowMs,
        ) as unknown as LiveInvocationRow[];
      const reclaimable: LiveInvocationRow[] = [];
      const probeCandidates = liveRows.filter(
        (row) =>
          row.status === INVOCATION_STATUSES.running &&
          !held.has(row.id) &&
          toExecutorIdentity(row) !== undefined,
      );
      probeCandidates.sort((a, b) => (a.executor_probed_at ?? -1) - (b.executor_probed_at ?? -1));
      const probeResults = new Map<string, LivenessProbeResult>();
      let probesLeft = input.limit <= 0 ? 0 : this.maxLivenessProbesPerClaim;
      for (const row of probeCandidates) {
        const executor = toExecutorIdentity(row);
        if (executor === undefined) {
          continue;
        }
        if (probesLeft <= 0) {
          probeResults.set(row.id, LIVENESS_PROBE_RESULTS.deferred);
          continue;
        }
        probesLeft -= 1;
        this.db
          .prepare("UPDATE invocations SET executor_probed_at = ? WHERE id = ?")
          .run(input.nowMs, row.id);
        probeResults.set(
          row.id,
          this.executorLiveness(executor) === EXECUTOR_LIVENESS.dead
            ? LIVENESS_PROBE_RESULTS.dead
            : LIVENESS_PROBE_RESULTS.notDead,
        );
      }
      for (const row of liveRows) {
        const inFlight =
          row.status === INVOCATION_STATUSES.claimed || row.status === INVOCATION_STATUSES.running;
        const probe = probeResults.get(row.id);
        if (inFlight && (held.has(row.id) || probe === LIVENESS_PROBE_RESULTS.notDead)) {
          this.db
            .prepare("UPDATE invocations SET lease_until = ? WHERE id = ?")
            .run(input.nowMs + this.claimLeaseMs, row.id);
          continue;
        }
        if (probe === LIVENESS_PROBE_RESULTS.deferred) {
          this.db
            .prepare("UPDATE invocations SET lease_until = ? WHERE id = ?")
            .run(input.nowMs + this.livenessProbeDeferralMs, row.id);
          continue;
        }
        reclaimable.push(row);
      }
      if (input.limit <= 0) {
        return claimed;
      }
      for (const row of reclaimable) {
        if (claimed.length >= input.limit) {
          break;
        }
        if (
          parseTrackedGroupsResult(row.tree_tracked_pgids).kind ===
          TRACKED_GROUP_PARSE_RESULTS.invalid
        ) {
          this.deferLiveRowInTransaction(row, input.nowMs);
          continue;
        }
        const schedule = this.loadScheduleForClaimInTransaction(row.schedule_id, input.nowMs);
        if (schedule === undefined) {
          if (row.status !== INVOCATION_STATUSES.pending) {
            this.deferLiveRowInTransaction(row, input.nowMs);
          }
          continue;
        }
        if (
          row.mode === INVOCATION_MODES.scheduled &&
          schedule.status === SCHEDULE_STATUSES.paused
        ) {
          if (this.treeBlocksTerminal(row)) {
            this.deferLiveRowInTransaction(row, input.nowMs);
            continue;
          }
          this.finishInvocationAsFailedInTransaction(
            row.id,
            "任务已暂停，放弃本次运行",
            input.nowMs,
          );
          continue;
        }
        if (this.hasOtherLiveRunInTransaction(row.schedule_id, row.id)) {
          continue;
        }
        const attempt = row.status === INVOCATION_STATUSES.pending ? 1 : row.attempt + 1;
        if (attempt > row.max_attempts) {
          if (this.treeBlocksTerminal(row)) {
            this.deferLiveRowInTransaction(row, input.nowMs);
            continue;
          }
          this.markTerminalFailureInTransaction(
            row,
            `重试预算耗尽（共 ${String(row.max_attempts)} 次尝试）：${row.error ?? "exec 未成功完成"}`,
            input.nowMs,
          );
          continue;
        }
        const token = randomUUID();
        this.db
          .prepare(
            `UPDATE invocations
               SET status = ?, claimed_by = ?, ownership_token = ?, lease_until = ?,
                   attempt = ?, retry_at = NULL
             WHERE id = ?`,
          )
          .run(
            INVOCATION_STATUSES.claimed,
            input.workerId,
            token,
            input.nowMs + this.claimLeaseMs,
            attempt,
            row.id,
          );
        const claim = this.loadClaim(row.id, token);
        if (claim !== undefined) {
          claimed.push(claim);
        }
      }
      if (claimed.length >= input.limit) {
        return claimed;
      }
      const dueRows = this.db
        .prepare(
          `SELECT s.* FROM schedules s
            WHERE s.status = ? AND s.next_run_at IS NOT NULL AND s.next_run_at <= ?
              AND (s.max_rounds IS NULL OR s.rounds_started < s.max_rounds)
              AND NOT EXISTS (
                SELECT 1 FROM invocations i
                 WHERE i.schedule_id = s.id AND i.status IN (?, ?, ?, ?))
            ORDER BY s.next_run_at ASC, s.created_at ASC
            LIMIT ?`,
        )
        .all(
          SCHEDULE_STATUSES.active,
          input.nowMs,
          INVOCATION_STATUSES.pending,
          INVOCATION_STATUSES.claimed,
          INVOCATION_STATUSES.running,
          INVOCATION_STATUSES.retry,
          this.maxSchedules,
        ) as unknown as ScheduleRow[];
      for (const row of dueRows) {
        if (claimed.length >= input.limit) {
          break;
        }
        const schedule = this.decodeScheduleForClaimInTransaction(row, input.nowMs);
        if (schedule === undefined) {
          continue;
        }
        const id = randomUUID();
        const token = randomUUID();
        const roundNumber = schedule.roundsStarted + 1;
        const inserted = this.db
          .prepare(
            `INSERT OR IGNORE INTO invocations
               (id, schedule_id, mode, status, scheduled_for, attempt, max_attempts, claimed_by,
                ownership_token, lease_until, created_at, round_number)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            row.id,
            INVOCATION_MODES.scheduled,
            INVOCATION_STATUSES.claimed,
            row.next_run_at ?? input.nowMs,
            this.retryBudget,
            input.workerId,
            token,
            input.nowMs + this.claimLeaseMs,
            input.nowMs,
            roundNumber,
          );
        // An extension after clock rollback can revisit a slot already in the ledger.
        // Skip that slot without spending quota, but always move the trigger forward.
        const roundsDelta = Number(inserted.changes);
        this.db
          .prepare(
            `UPDATE schedules SET rounds_started = rounds_started + ?,
             next_run_at = CASE WHEN max_rounds IS NOT NULL AND rounds_started + ? >= max_rounds
               THEN NULL ELSE ? END, updated_at = ? WHERE id = ?`,
          )
          .run(
            roundsDelta,
            roundsDelta,
            computeNextRunAtMs(schedule.trigger, input.nowMs),
            input.nowMs,
            row.id,
          );
        if (inserted.changes === 1) {
          const claim = this.loadClaim(id, token);
          if (claim !== undefined) {
            claimed.push(claim);
          }
        }
      }
      return claimed;
    });
  }

  beginInvocation(
    id: string,
    ownershipToken: string,
    nowMs: number = Date.now(),
    executor?: ExecutorIdentity,
  ): ClaimedInvocation | undefined {
    const result = this.db
      .prepare(
        `UPDATE invocations
           SET status = ?, started_at = ?, lease_until = ?, executor_pid = ?,
               executor_start_token = ?, executor_probed_at = NULL
         WHERE id = ? AND ownership_token = ? AND status = ?`,
      )
      .run(
        INVOCATION_STATUSES.running,
        nowMs,
        nowMs + this.claimLeaseMs,
        executor?.pid ?? null,
        executor?.startToken ?? null,
        id,
        ownershipToken,
        INVOCATION_STATUSES.claimed,
      );
    return result.changes === 1 ? this.loadClaim(id, ownershipToken) : undefined;
  }

  renewLease(id: string, ownershipToken: string, nowMs: number = Date.now()): boolean {
    const result = this.db
      .prepare(
        `UPDATE invocations SET lease_until = ?
         WHERE id = ? AND ownership_token = ? AND status IN (?, ?)`,
      )
      .run(
        nowMs + this.claimLeaseMs,
        id,
        ownershipToken,
        INVOCATION_STATUSES.claimed,
        INVOCATION_STATUSES.running,
      );
    return result.changes === 1;
  }

  completeInvocation(input: CompleteInvocationInput): CompleteInvocationOutcome {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM invocations WHERE id = ?").get(input.id) as
        | InvocationRow
        | undefined;
      if (
        row === undefined ||
        row.ownership_token !== input.ownershipToken ||
        (row.status !== INVOCATION_STATUSES.claimed && row.status !== INVOCATION_STATUSES.running)
      ) {
        return COMPLETE_INVOCATION_OUTCOMES.lostClaim;
      }
      if (this.treeBlocksTerminal(row)) {
        return COMPLETE_INVOCATION_OUTCOMES.treeUnsettled;
      }
      const result = this.db
        .prepare(
          `UPDATE invocations
             SET status = ?, thread_id = ?, output_excerpt = ?, pending_actions_json = ?,
                 error = NULL, finished_at = ?, claimed_by = NULL, ownership_token = NULL,
                 lease_until = NULL, retry_at = NULL, tree_tracked_pgids = NULL,
                 tree_unsettled = 0, tree_survivor_pids = NULL
           WHERE id = ? AND ownership_token = ? AND status IN (?, ?)`,
        )
        .run(
          input.status,
          input.threadId ?? null,
          input.outputExcerpt ?? null,
          JSON.stringify(input.pendingActions ?? []),
          input.nowMs,
          input.id,
          input.ownershipToken,
          INVOCATION_STATUSES.claimed,
          INVOCATION_STATUSES.running,
        );
      if (result.changes !== 1) {
        return COMPLETE_INVOCATION_OUTCOMES.lostClaim;
      }
      this.db
        .prepare(
          `UPDATE schedules SET last_run_at = ?, last_error = NULL, updated_at = ?
           WHERE id = (SELECT schedule_id FROM invocations WHERE id = ?)`,
        )
        .run(input.nowMs, input.nowMs, input.id);
      if (row.mode === INVOCATION_MODES.scheduled) {
        this.reconcileRoundsInTransaction(row.schedule_id, input.nowMs);
      }
      if (
        input.status === INVOCATION_STATUSES.needsConfirmation &&
        input.pendingApprovalActions !== undefined &&
        input.pendingApprovalActions.length > 0 &&
        this.hasApprovalsTable()
      ) {
        const scheduleRow = this.db
          .prepare("SELECT name, cwd FROM schedules WHERE id = ?")
          .get(row.schedule_id) as { readonly name: string; readonly cwd: string } | undefined;
        if (scheduleRow !== undefined) {
          const refRow = this.db
            .prepare(
              "SELECT threads_dir FROM schedule_thread_refs WHERE invocation_id = ? AND attempt = ?",
            )
            .get(row.id, row.attempt) as { readonly threads_dir: string } | undefined;
          this.insertApprovalActionsInTransaction({
            scheduleId: row.schedule_id,
            scheduleName: scheduleRow.name,
            invocationId: row.id,
            attempt: row.attempt,
            ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
            ...(input.threadsDir !== undefined
              ? { threadsDir: input.threadsDir }
              : refRow?.threads_dir !== undefined
                ? { threadsDir: refRow.threads_dir }
                : {}),
            cwd: scheduleRow.cwd,
            actions: input.pendingApprovalActions,
            nowMs: input.nowMs,
            ...(input.approvalTtlMs !== undefined ? { ttlMs: input.approvalTtlMs } : {}),
          });
        }
      }
      return COMPLETE_INVOCATION_OUTCOMES.written;
    });
  }

  reclassifyTimedOutInvocation(input: {
    readonly id: string;
    readonly expectedAttempt: number;
    readonly error: string;
    readonly timedOutAtMs: number;
    readonly nowMs: number;
  }): InvocationFailureOutcome {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM invocations WHERE id = ?").get(input.id) as
        | InvocationRow
        | undefined;
      if (
        row === undefined ||
        row.attempt !== input.expectedAttempt ||
        (row.finished_at !== null && row.finished_at < input.timedOutAtMs) ||
        (row.status !== INVOCATION_STATUSES.completed &&
          row.status !== INVOCATION_STATUSES.needsConfirmation)
      ) {
        return INVOCATION_FAILURE_OUTCOMES.lostClaim;
      }
      if (this.treeBlocksTerminal(row)) {
        return INVOCATION_FAILURE_OUTCOMES.treeUnsettled;
      }
      if (row.attempt >= row.max_attempts) {
        const cleared = this.db
          .prepare(
            `UPDATE invocations
                SET thread_id = NULL, output_excerpt = NULL, pending_actions_json = '[]'
              WHERE id = ? AND attempt = ? AND status IN (?, ?)`,
          )
          .run(
            input.id,
            input.expectedAttempt,
            INVOCATION_STATUSES.completed,
            INVOCATION_STATUSES.needsConfirmation,
          );
        if (cleared.changes !== 1) {
          return INVOCATION_FAILURE_OUTCOMES.lostClaim;
        }
        this.expirePendingApprovalsForAttemptInTransaction(
          input.id,
          input.expectedAttempt,
          "所属定时运行已超时重分类为失败",
          input.nowMs,
        );
        this.markTerminalFailureInTransaction(row, input.error, input.nowMs);
        return row.mode === INVOCATION_MODES.scheduled &&
          this.getSchedule(row.schedule_id)?.status === SCHEDULE_STATUSES.paused
          ? INVOCATION_FAILURE_OUTCOMES.terminalPaused
          : INVOCATION_FAILURE_OUTCOMES.terminal;
      }
      const result = this.db
        .prepare(
          `UPDATE invocations
             SET status = ?, retry_at = ?, error = ?, finished_at = NULL,
                 claimed_by = NULL, ownership_token = NULL, lease_until = NULL,
                 thread_id = NULL, output_excerpt = NULL, pending_actions_json = '[]'
           WHERE id = ? AND attempt = ? AND status IN (?, ?)`,
        )
        .run(
          INVOCATION_STATUSES.retry,
          input.nowMs + this.retryBackoffMs,
          input.error,
          input.id,
          input.expectedAttempt,
          INVOCATION_STATUSES.completed,
          INVOCATION_STATUSES.needsConfirmation,
        );
      if (result.changes !== 1) {
        return INVOCATION_FAILURE_OUTCOMES.lostClaim;
      }
      this.expirePendingApprovalsForAttemptInTransaction(
        input.id,
        input.expectedAttempt,
        "所属定时运行已超时重分类为重试",
        input.nowMs,
      );
      this.db
        .prepare("UPDATE schedules SET last_error = ?, updated_at = ? WHERE id = ?")
        .run(input.error, input.nowMs, row.schedule_id);
      if (row.mode === INVOCATION_MODES.scheduled) {
        this.reconcileRoundsInTransaction(row.schedule_id, input.nowMs);
      }
      return INVOCATION_FAILURE_OUTCOMES.retryScheduled;
    });
  }

  recordInvocationTree(input: RecordInvocationTreeInput): boolean {
    return this.writeInvocationTreeInTransaction(input);
  }

  private writeInvocationTreeInTransaction(input: {
    readonly id: string;
    readonly unsettled: boolean;
    readonly trackedGroups?: readonly PersistedTrackedGroup[];
    readonly survivorPids?: readonly number[];
    readonly ownershipToken?: string;
    readonly expectedAttempt?: number;
    readonly error?: string;
  }): boolean {
    const groups = input.unsettled ? (input.trackedGroups ?? []) : [];
    const tracked = groups.length > 0 ? encodeTrackedGroups(groups) : null;
    const survivors = encodePidList(input.unsettled ? (input.survivorPids ?? []) : []);
    const unsettled = input.unsettled ? 1 : 0;
    const errorText = input.error ?? null;
    if (input.ownershipToken !== undefined) {
      const result = this.db
        .prepare(
          `UPDATE invocations
             SET tree_tracked_pgids = ?, tree_unsettled = ?, tree_survivor_pids = ?,
                 error = COALESCE(?, error)
           WHERE id = ? AND ownership_token = ? AND status IN (?, ?)`,
        )
        .run(
          tracked,
          unsettled,
          survivors,
          errorText,
          input.id,
          input.ownershipToken,
          INVOCATION_STATUSES.claimed,
          INVOCATION_STATUSES.running,
        );
      return result.changes === 1;
    }
    if (input.expectedAttempt !== undefined) {
      const result = this.db
        .prepare(
          `UPDATE invocations
             SET tree_tracked_pgids = ?, tree_unsettled = ?, tree_survivor_pids = ?,
                 error = COALESCE(?, error)
           WHERE id = ? AND attempt = ? AND status IN (?, ?, ?)`,
        )
        .run(
          tracked,
          unsettled,
          survivors,
          errorText,
          input.id,
          input.expectedAttempt,
          INVOCATION_STATUSES.claimed,
          INVOCATION_STATUSES.running,
          INVOCATION_STATUSES.retry,
        );
      return result.changes === 1;
    }
    return false;
  }

  failInvocation(
    id: string,
    ownershipToken: string,
    error: string,
    nowMs: number = Date.now(),
    options: FailInvocationOptions = {},
  ): InvocationFailureOutcome {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM invocations WHERE id = ?").get(id) as
        | InvocationRow
        | undefined;
      if (
        row === undefined ||
        row.ownership_token !== ownershipToken ||
        (row.status !== INVOCATION_STATUSES.claimed && row.status !== INVOCATION_STATUSES.running)
      ) {
        return INVOCATION_FAILURE_OUTCOMES.lostClaim;
      }
      if (options.terminal === true || row.attempt >= row.max_attempts) {
        if (this.treeBlocksTerminal(row)) {
          return INVOCATION_FAILURE_OUTCOMES.treeUnsettled;
        }
        this.markTerminalFailureInTransaction(row, error, nowMs, options.failureKind);
        return row.mode === INVOCATION_MODES.scheduled &&
          this.getSchedule(row.schedule_id)?.status === SCHEDULE_STATUSES.paused
          ? INVOCATION_FAILURE_OUTCOMES.terminalPaused
          : INVOCATION_FAILURE_OUTCOMES.terminal;
      }
      this.db
        .prepare(
          `UPDATE invocations
             SET status = ?, retry_at = ?, error = ?, claimed_by = NULL, ownership_token = NULL,
                 lease_until = NULL
           WHERE id = ?`,
        )
        .run(INVOCATION_STATUSES.retry, nowMs + this.retryBackoffMs, error, id);
      return INVOCATION_FAILURE_OUTCOMES.retryScheduled;
    });
  }

  registerThreadReference(
    input: RegisterThreadReferenceInput,
    nowMs: number = Date.now(),
  ): ScheduleThreadReference | undefined {
    validateThreadReferenceInput(input);
    return this.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT * FROM invocations
           WHERE id = ? AND attempt = ? AND ownership_token = ? AND status = ?`,
        )
        .get(
          input.invocationId,
          input.expectedAttempt,
          input.ownershipToken,
          INVOCATION_STATUSES.running,
        ) as InvocationRow | undefined;
      return row === undefined ? undefined : this.insertThreadReference(row, input, nowMs);
    });
  }

  /** Core must first verify the thread exists at this path; the ledger proves its identity. */
  backfillThreadReference(
    input: BackfillThreadReferenceInput,
    nowMs: number = Date.now(),
  ): ScheduleThreadReference | undefined {
    validateThreadReferenceInput(input);
    return this.transaction(() => {
      const row = this.db
        .prepare("SELECT * FROM invocations WHERE id = ? AND attempt = ? AND thread_id = ?")
        .get(input.invocationId, input.expectedAttempt, input.threadId) as
        | InvocationRow
        | undefined;
      return row === undefined ? undefined : this.insertThreadReference(row, input, nowMs);
    });
  }

  private insertThreadReference(
    invocation: InvocationRow,
    input: BackfillThreadReferenceInput,
    nowMs: number,
  ): ScheduleThreadReference | undefined {
    const previous = this.db
      .prepare("SELECT * FROM schedule_thread_refs WHERE invocation_id = ? AND attempt = ?")
      .get(input.invocationId, input.expectedAttempt) as ScheduleThreadReferenceRow | undefined;
    if (previous !== undefined) {
      if (previous.thread_id !== input.threadId || previous.threads_dir !== input.threadsDir) {
        throw new ScheduleStoreError(
          SCHEDULE_STORE_ERROR_CODES.invalid,
          `invocation ${input.invocationId} attempt ${String(input.expectedAttempt)} 已关联其他会话`,
        );
      }
      return toThreadReference(previous);
    }
    const schedule = this.getSchedule(invocation.schedule_id);
    if (schedule === undefined) return undefined;
    if (!isInvocationMode(invocation.mode)) {
      throw new ScheduleStoreError(SCHEDULE_STORE_ERROR_CODES.invalid, "Invalid invocation mode");
    }
    this.db
      .prepare(
        `INSERT INTO schedule_thread_refs
       (invocation_id, attempt, schedule_id, thread_id, threads_dir, name, cwd,
        scheduled_for, mode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.invocationId,
        input.expectedAttempt,
        schedule.id,
        input.threadId,
        input.threadsDir,
        schedule.name,
        schedule.cwd,
        invocation.scheduled_for,
        invocation.mode,
        nowMs,
      );
    return {
      invocationId: input.invocationId,
      attempt: input.expectedAttempt,
      scheduleId: schedule.id,
      threadId: input.threadId,
      threadsDir: input.threadsDir,
      name: schedule.name,
      cwd: schedule.cwd,
      scheduledForMs: invocation.scheduled_for,
      mode: invocation.mode,
      createdAtMs: nowMs,
    };
  }

  getInvocation(id: string): InvocationRecord | undefined {
    const row = this.db.prepare("SELECT * FROM invocations WHERE id = ?").get(id) as
      | InvocationRow
      | undefined;
    return row ? toInvocationRecord(row) : undefined;
  }

  listInvocations(scheduleId: string, limit = 20): InvocationRecord[] {
    if (limit <= 0) {
      return [];
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM invocations WHERE schedule_id = ?
          ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(scheduleId, limit) as unknown as InvocationRow[];
    return rows.map(toInvocationRecord);
  }

  pruneInvocations(
    nowMs: number = Date.now(),
    options: { readonly maxAgeMs?: number; readonly maxPerSchedule?: number } = {},
  ): number {
    const retentionMs = options.maxAgeMs ?? this.invocationRetentionMs;
    const retentionPerSchedule = options.maxPerSchedule ?? this.invocationRetentionPerSchedule;
    if (!Number.isFinite(retentionMs) || retentionMs < 0) {
      throw new ScheduleStoreError(
        SCHEDULE_STORE_ERROR_CODES.invalid,
        `maxAgeMs 必须是非负有限数字（收到 ${String(retentionMs)}）`,
      );
    }
    if (!Number.isSafeInteger(retentionPerSchedule) || retentionPerSchedule < 1) {
      throw new ScheduleStoreError(
        SCHEDULE_STORE_ERROR_CODES.invalid,
        `maxPerSchedule 必须是正整数（收到 ${String(retentionPerSchedule)}）`,
      );
    }
    return this.transaction(() => {
      const hasApprovals = this.hasApprovalsTable();
      if (hasApprovals) {
        this.db
          .prepare(
            `UPDATE schedule_approvals
                SET decision = ?, decision_note = COALESCE(decision_note, '已过期'),
                    continuation_status = CASE WHEN continuation_status = 'not_started' THEN 'skipped' ELSE continuation_status END,
                    updated_at = ?
              WHERE decision = ? AND expires_at <= ?`,
          )
          .run(
            SCHEDULE_APPROVAL_DECISIONS.expired,
            nowMs,
            SCHEDULE_APPROVAL_DECISIONS.pending,
            nowMs,
          );
      }
      const activeApprovalGuardSql = hasApprovals
        ? ` AND NOT EXISTS (
              SELECT 1 FROM schedule_approvals a
               WHERE a.invocation_id = invocations.id
                 AND (
                   (a.decision = ? AND a.expires_at > ?)
                   OR a.execution_status IN (?, ?)
                   OR a.continuation_status = ?
                 )
            )`
        : "";
      const activeApprovalGuardParams = hasApprovals
        ? [
            SCHEDULE_APPROVAL_DECISIONS.pending,
            nowMs,
            SCHEDULE_APPROVAL_EXECUTION_STATUSES.running,
            SCHEDULE_APPROVAL_EXECUTION_STATUSES.uncertain,
            SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running,
          ]
        : [];
      const aged = this.db
        .prepare(
          `DELETE FROM invocations
            WHERE status IN (${TERMINAL_STATUS_PLACEHOLDERS})
              AND tree_unsettled = 0
              AND finished_at IS NOT NULL AND finished_at < ?${activeApprovalGuardSql}`,
        )
        .run(...INVOCATION_TERMINAL_STATUSES, nowMs - retentionMs, ...activeApprovalGuardParams);
      const excess = this.db
        .prepare(
          `DELETE FROM invocations WHERE id IN (
             SELECT id FROM (
               SELECT id, ROW_NUMBER() OVER (
                 PARTITION BY schedule_id
                 ORDER BY COALESCE(finished_at, created_at) DESC, rowid DESC) AS rn
                 FROM invocations WHERE status IN (${TERMINAL_STATUS_PLACEHOLDERS}))
              WHERE rn > ?)
            AND tree_unsettled = 0${activeApprovalGuardSql}`,
        )
        .run(...INVOCATION_TERMINAL_STATUSES, retentionPerSchedule, ...activeApprovalGuardParams);
      if (hasApprovals) {
        this.db
          .prepare(
            `DELETE FROM schedule_approvals
              WHERE decision IN (?, ?, ?)
                AND execution_status NOT IN (?, ?)
                AND continuation_status != ?
                AND updated_at < ?
                AND NOT EXISTS (
                  SELECT 1 FROM invocations i
                   WHERE i.id = schedule_approvals.invocation_id
                )`,
          )
          .run(
            SCHEDULE_APPROVAL_DECISIONS.approved,
            SCHEDULE_APPROVAL_DECISIONS.rejected,
            SCHEDULE_APPROVAL_DECISIONS.expired,
            SCHEDULE_APPROVAL_EXECUTION_STATUSES.running,
            SCHEDULE_APPROVAL_EXECUTION_STATUSES.uncertain,
            SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running,
            nowMs - retentionMs,
          );
      }
      return Number(aged.changes) + Number(excess.changes);
    });
  }

  private hasThreadReferencesTable(): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schedule_thread_refs'",
        )
        .get() !== undefined
    );
  }

  private listActiveProtectedState(nowMs: number): {
    readonly liveInvocationIds: ReadonlySet<string>;
    readonly liveThreadIds: ReadonlySet<string>;
    readonly protectedAttemptKeys: ReadonlySet<string>;
    readonly protectedApprovalThreadIds: ReadonlySet<string>;
  } {
    const liveInvocationIds = new Set<string>();
    const liveThreadIds = new Set<string>();
    const liveRows = this.db
      .prepare(
        `SELECT id, thread_id FROM invocations
          WHERE status IN (?, ?, ?, ?) OR tree_unsettled = 1`,
      )
      .all(
        INVOCATION_STATUSES.pending,
        INVOCATION_STATUSES.claimed,
        INVOCATION_STATUSES.running,
        INVOCATION_STATUSES.retry,
      ) as unknown as ReadonlyArray<{ readonly id: string; readonly thread_id: string | null }>;
    for (const row of liveRows) {
      liveInvocationIds.add(row.id);
      if (row.thread_id !== null) liveThreadIds.add(row.thread_id);
    }

    const protectedAttemptKeys = new Set<string>();
    const protectedApprovalThreadIds = new Set<string>();
    if (this.hasApprovalsTable()) {
      const approvalRows = this.db
        .prepare(
          `SELECT invocation_id, attempt, thread_id, continuation_thread_id
             FROM schedule_approvals
            WHERE (decision = ? AND expires_at > ?)
               OR execution_status IN (?, ?)
               OR continuation_status = ?`,
        )
        .all(
          SCHEDULE_APPROVAL_DECISIONS.pending,
          nowMs,
          SCHEDULE_APPROVAL_EXECUTION_STATUSES.running,
          SCHEDULE_APPROVAL_EXECUTION_STATUSES.uncertain,
          SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running,
        ) as unknown as ReadonlyArray<{
        readonly invocation_id: string;
        readonly attempt: number;
        readonly thread_id: string | null;
        readonly continuation_thread_id: string | null;
      }>;
      for (const row of approvalRows) {
        protectedAttemptKeys.add(`${row.invocation_id}:${String(row.attempt)}`);
        if (row.thread_id !== null) protectedApprovalThreadIds.add(row.thread_id);
        if (row.continuation_thread_id !== null) {
          protectedApprovalThreadIds.add(row.continuation_thread_id);
        }
      }
    }

    return {
      liveInvocationIds,
      liveThreadIds,
      protectedAttemptKeys,
      protectedApprovalThreadIds,
    };
  }

  /**
   * 筛选超过时间或单任务条数上限、且不受活跃运行/未完结审批保护的定时线程引用，
   * 供宿主先安全删除对应 `threads.db` 会话正文，再成对移除引用行。
   */
  listPrunableThreadReferences(
    options: ListPrunableThreadReferencesOptions = {},
  ): ScheduleThreadReference[] {
    const nowMs = options.nowMs ?? Date.now();
    const maxAgeMs = options.maxAgeMs ?? SCHEDULER_LIMITS.threadRetentionMs;
    const maxPerSchedule = options.maxPerSchedule ?? SCHEDULER_LIMITS.threadRetentionPerSchedule;
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
      throw new ScheduleStoreError(
        SCHEDULE_STORE_ERROR_CODES.invalid,
        `maxAgeMs 必须是非负有限数字（收到 ${String(maxAgeMs)}）`,
      );
    }
    if (!Number.isSafeInteger(maxPerSchedule) || maxPerSchedule < 1) {
      throw new ScheduleStoreError(
        SCHEDULE_STORE_ERROR_CODES.invalid,
        `maxPerSchedule 必须是正整数（收到 ${String(maxPerSchedule)}）`,
      );
    }
    if (!this.hasThreadReferencesTable()) {
      return [];
    }

    const refRows = this.db
      .prepare("SELECT * FROM schedule_thread_refs")
      .all() as unknown as readonly ScheduleThreadReferenceRow[];
    if (refRows.length === 0) {
      return [];
    }

    const protectedState = this.listActiveProtectedState(nowMs);
    const invocationFinishedAt = new Map<string, number>();
    const invocationRows = this.db
      .prepare("SELECT id, finished_at FROM invocations WHERE finished_at IS NOT NULL")
      .all() as unknown as ReadonlyArray<{ readonly id: string; readonly finished_at: number }>;
    for (const row of invocationRows) {
      invocationFinishedAt.set(row.id, row.finished_at);
    }

    const approvalUpdatedByAttempt = new Map<string, number>();
    const approvalUpdatedByThread = new Map<string, number>();
    if (this.hasApprovalsTable()) {
      const approvalTimeRows = this.db
        .prepare(
          `SELECT invocation_id, attempt, thread_id, continuation_thread_id, updated_at
             FROM schedule_approvals`,
        )
        .all() as unknown as ReadonlyArray<{
        readonly invocation_id: string;
        readonly attempt: number;
        readonly thread_id: string | null;
        readonly continuation_thread_id: string | null;
        readonly updated_at: number;
      }>;
      for (const row of approvalTimeRows) {
        const attemptKey = `${row.invocation_id}:${String(row.attempt)}`;
        approvalUpdatedByAttempt.set(
          attemptKey,
          Math.max(approvalUpdatedByAttempt.get(attemptKey) ?? 0, row.updated_at),
        );
        if (row.thread_id !== null) {
          approvalUpdatedByThread.set(
            row.thread_id,
            Math.max(approvalUpdatedByThread.get(row.thread_id) ?? 0, row.updated_at),
          );
        }
        if (row.continuation_thread_id !== null) {
          approvalUpdatedByThread.set(
            row.continuation_thread_id,
            Math.max(approvalUpdatedByThread.get(row.continuation_thread_id) ?? 0, row.updated_at),
          );
        }
      }
    }

    const bySchedule = new Map<
      string,
      Array<{ readonly ref: ScheduleThreadReference; readonly activityMs: number }>
    >();
    for (const row of refRows) {
      const ref = toThreadReference(row);
      const attemptKey = `${ref.invocationId}:${String(ref.attempt)}`;
      const activityMs = Math.max(
        ref.createdAtMs,
        invocationFinishedAt.get(ref.invocationId) ?? 0,
        approvalUpdatedByAttempt.get(attemptKey) ?? 0,
        approvalUpdatedByThread.get(ref.threadId) ?? 0,
      );
      const list = bySchedule.get(ref.scheduleId);
      if (list !== undefined) {
        list.push({ ref, activityMs });
      } else {
        bySchedule.set(ref.scheduleId, [{ ref, activityMs }]);
      }
    }

    const cutoffMs = nowMs - maxAgeMs;
    const prunable: ScheduleThreadReference[] = [];
    for (const entries of bySchedule.values()) {
      entries.sort(
        (a, b) =>
          b.activityMs - a.activityMs ||
          b.ref.scheduledForMs - a.ref.scheduledForMs ||
          b.ref.attempt - a.ref.attempt,
      );
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index];
        if (entry === undefined) continue;
        const { ref, activityMs } = entry;
        const exceedsCount = index >= maxPerSchedule;
        const exceedsAge = activityMs < cutoffMs;
        if (!exceedsCount && !exceedsAge) {
          continue;
        }
        const attemptKey = `${ref.invocationId}:${String(ref.attempt)}`;
        if (
          protectedState.liveInvocationIds.has(ref.invocationId) ||
          protectedState.liveThreadIds.has(ref.threadId) ||
          protectedState.protectedAttemptKeys.has(attemptKey) ||
          protectedState.protectedApprovalThreadIds.has(ref.threadId)
        ) {
          continue;
        }
        prunable.push(ref);
      }
    }
    return prunable;
  }

  /**
   * 仅在宿主确认对应 `threads.db` 会话已删除或不存在后调用，事务内再次复核无活跃保护后移除引用行。
   */
  removeThreadReferences(
    keys: readonly ScheduleThreadReferenceKey[],
    nowMs: number = Date.now(),
  ): number {
    if (keys.length === 0 || !this.hasThreadReferencesTable()) {
      return 0;
    }
    return this.transaction(() => {
      const protectedState = this.listActiveProtectedState(nowMs);
      const selectThread = this.db.prepare(
        "SELECT thread_id FROM schedule_thread_refs WHERE invocation_id = ? AND attempt = ?",
      );
      const remove = this.db.prepare(
        "DELETE FROM schedule_thread_refs WHERE invocation_id = ? AND attempt = ?",
      );
      let removed = 0;
      for (const key of keys) {
        const row = selectThread.get(key.invocationId, key.attempt) as
          | { readonly thread_id: string }
          | undefined;
        if (row === undefined) continue;
        const attemptKey = `${key.invocationId}:${String(key.attempt)}`;
        if (
          protectedState.liveInvocationIds.has(key.invocationId) ||
          protectedState.liveThreadIds.has(row.thread_id) ||
          protectedState.protectedAttemptKeys.has(attemptKey) ||
          protectedState.protectedApprovalThreadIds.has(row.thread_id)
        ) {
          continue;
        }
        removed += Number(remove.run(key.invocationId, key.attempt).changes);
      }
      return removed;
    });
  }

  /**
   * 返回当前账本仍在引用或受活跃运行/未决审批保护的全部 `threadId` 集合，供孤儿扫描排除使用。
   */
  listProtectedScheduledThreadIds(nowMs: number = Date.now()): ReadonlySet<string> {
    const protectedState = this.listActiveProtectedState(nowMs);
    const ids = new Set<string>([
      ...protectedState.liveThreadIds,
      ...protectedState.protectedApprovalThreadIds,
    ]);
    if (this.hasThreadReferencesTable()) {
      const rows = this.db
        .prepare("SELECT thread_id FROM schedule_thread_refs")
        .all() as unknown as ReadonlyArray<{ readonly thread_id: string }>;
      for (const row of rows) {
        ids.add(row.thread_id);
      }
    }
    return ids;
  }

  /**
   * 返回 `schedule_thread_refs` 中登记过的所有去重 `threadsDir` 列表，
   * 供定时会话清理覆盖多项目会话库（含孤儿兜底与忙后空闲补压）。
   */
  listKnownThreadsDirs(): string[] {
    if (!this.hasThreadReferencesTable()) {
      return [];
    }
    const rows = this.db
      .prepare("SELECT DISTINCT threads_dir FROM schedule_thread_refs")
      .all() as unknown as ReadonlyArray<{ readonly threads_dir: string }>;
    return rows.map((row) => row.threads_dir);
  }

  nextWakeAtMs(): number | undefined {
    const row = this.db
      .prepare(
        `SELECT MIN(t) AS wake FROM (
           SELECT MIN(next_run_at) AS t FROM schedules
            WHERE status = ? AND next_run_at IS NOT NULL
              AND (max_rounds IS NULL OR rounds_started < max_rounds)
           UNION ALL SELECT MIN(retry_at) FROM invocations WHERE status = ?
           UNION ALL SELECT MIN(lease_until) FROM invocations WHERE status IN (?, ?)
           UNION ALL SELECT MIN(scheduled_for) FROM invocations WHERE status = ?)`,
      )
      .get(
        SCHEDULE_STATUSES.active,
        INVOCATION_STATUSES.retry,
        INVOCATION_STATUSES.claimed,
        INVOCATION_STATUSES.running,
        INVOCATION_STATUSES.pending,
      ) as { readonly wake: number | null };
    return row.wake ?? undefined;
  }

  private treeBlocksTerminal(row: InvocationRow): boolean {
    const parsed = parseTrackedGroupsResult(row.tree_tracked_pgids);
    if (parsed.kind === TRACKED_GROUP_PARSE_RESULTS.invalid) {
      return true;
    }
    if (row.tree_unsettled !== 1 && parsed.groups.length === 0) {
      return false;
    }
    if (this.treeLiveness === undefined) {
      return true;
    }
    return this.treeLiveness(toInvocationRecord(row)) !== INVOCATION_TREE_LIVENESS.settled;
  }

  /** Reconcile within the owning write transaction; reads and manual runs never settle a schedule. */
  private reconcileRoundsInTransaction(scheduleId: string, nowMs: number): void {
    this.db
      .prepare(
        `UPDATE schedules
      SET status = CASE
        WHEN NOT EXISTS (SELECT 1 FROM invocations i WHERE i.schedule_id = schedules.id AND i.mode = 'scheduled'
          AND (i.status IN ('pending', 'claimed', 'running', 'retry') OR i.tree_unsettled = 1
            OR (i.tree_tracked_pgids IS NOT NULL AND trim(i.tree_tracked_pgids) != '[]')))
          THEN 'completed'
        WHEN status = 'completed' THEN 'active'
        ELSE status END,
        next_run_at = NULL, updated_at = ?
      WHERE id = ? AND max_rounds IS NOT NULL AND rounds_started >= max_rounds`,
      )
      .run(nowMs, scheduleId);
  }

  private finishInvocationAsFailedInTransaction(
    id: string,
    error: string,
    nowMs: number,
    options: { readonly force?: boolean; readonly failureKind?: InvocationFailureKind } = {},
  ): boolean {
    const row = this.db.prepare("SELECT * FROM invocations WHERE id = ?").get(id) as
      | InvocationRow
      | undefined;
    if (row === undefined) {
      return false;
    }
    if (options.force !== true && this.treeBlocksTerminal(row)) {
      return false;
    }
    this.db
      .prepare(
        `UPDATE invocations
           SET status = ?, error = ?, failure_kind = ?, finished_at = ?, claimed_by = NULL,
               ownership_token = NULL, lease_until = NULL, retry_at = NULL,
               tree_tracked_pgids = NULL, tree_unsettled = 0, tree_survivor_pids = NULL
         WHERE id = ?`,
      )
      .run(INVOCATION_STATUSES.failed, error, options.failureKind ?? null, nowMs, id);
    if (row.mode === INVOCATION_MODES.scheduled) {
      this.reconcileRoundsInTransaction(row.schedule_id, nowMs);
    }
    return true;
  }

  private markTerminalFailureInTransaction(
    row: InvocationRow,
    error: string,
    nowMs: number,
    failureKind?: InvocationFailureKind,
  ): void {
    if (
      !this.finishInvocationAsFailedInTransaction(row.id, error, nowMs, {
        ...(failureKind !== undefined ? { failureKind } : {}),
      })
    ) {
      return;
    }
    if (row.mode === INVOCATION_MODES.scheduled) {
      this.db
        .prepare(
          "UPDATE schedules SET status = CASE WHEN status = 'completed' THEN status ELSE ? END, last_error = ?, updated_at = ? WHERE id = ?",
        )
        .run(SCHEDULE_STATUSES.paused, error, nowMs, row.schedule_id);
    } else {
      this.db
        .prepare("UPDATE schedules SET last_error = ?, updated_at = ? WHERE id = ?")
        .run(error, nowMs, row.schedule_id);
    }
  }

  private loadClaim(id: string, ownershipToken: string): ClaimedInvocation | undefined {
    const invocation = this.getInvocation(id);
    if (invocation === undefined) {
      return undefined;
    }
    const schedule = this.getSchedule(invocation.scheduleId);
    if (schedule === undefined) {
      return undefined;
    }
    return { invocation, schedule, ownershipToken };
  }

  private requireInvocation(id: string): InvocationRecord {
    const record = this.getInvocation(id);
    if (record === undefined) {
      throw new ScheduleStoreError(SCHEDULE_STORE_ERROR_CODES.notFound, `invocation ${id} 不存在`);
    }
    return record;
  }

  private hasApprovalsTable(): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schedule_approvals'")
        .get() !== undefined
    );
  }

  private expirePendingApprovalsForAttemptInTransaction(
    invocationId: string,
    attempt: number,
    note: string,
    nowMs: number,
  ): void {
    if (!this.hasApprovalsTable()) return;
    this.db
      .prepare(
        `UPDATE schedule_approvals
            SET decision = ?, decision_note = ?,
                continuation_status = CASE WHEN continuation_status = 'not_started' THEN 'skipped' ELSE continuation_status END,
                updated_at = ?
          WHERE invocation_id = ? AND attempt = ? AND decision = ?`,
      )
      .run(
        SCHEDULE_APPROVAL_DECISIONS.expired,
        note,
        nowMs,
        invocationId,
        attempt,
        SCHEDULE_APPROVAL_DECISIONS.pending,
      );
  }

  private insertApprovalActionsInTransaction(
    input: CreateFollowUpApprovalsInput,
  ): readonly ScheduleApprovalRecord[] {
    const ttlMs = input.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
    const expiresAtMs = input.nowMs + Math.max(1_000, ttlMs);
    const maxRow = this.db
      .prepare(
        `SELECT MAX(action_index) AS max_index
           FROM schedule_approvals
          WHERE invocation_id = ? AND attempt = ?`,
      )
      .get(input.invocationId, input.attempt) as { readonly max_index: number | null };
    let nextIndex = maxRow.max_index === null ? 0 : maxRow.max_index + 1;
    const insertedIds: string[] = [];
    const stmt = this.db.prepare(
      `INSERT INTO schedule_approvals (
         id, schedule_id, schedule_name, invocation_id, attempt, action_index,
         thread_id, threads_dir, cwd, agent_name, tool_name, summary,
         input_json, input_hash, reason, preconditions_json, replayable, non_replayable_reason,
         decision, execution_status, continuation_status,
         created_at, expires_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const action of input.actions) {
      const id = generateApprovalId();
      stmt.run(
        id,
        input.scheduleId,
        input.scheduleName,
        input.invocationId,
        input.attempt,
        nextIndex,
        input.threadId ?? null,
        input.threadsDir ?? null,
        input.cwd,
        action.agentName,
        action.toolName,
        action.summary,
        action.inputJson ?? null,
        action.inputHash,
        action.reason ?? null,
        action.preconditionsJson ?? null,
        action.replayable ? 1 : 0,
        action.nonReplayableReason ?? null,
        SCHEDULE_APPROVAL_DECISIONS.pending,
        SCHEDULE_APPROVAL_EXECUTION_STATUSES.notStarted,
        SCHEDULE_APPROVAL_CONTINUATION_STATUSES.notStarted,
        input.nowMs,
        expiresAtMs,
        input.nowMs,
      );
      insertedIds.push(id);
      nextIndex += 1;
    }
    const records: ScheduleApprovalRecord[] = [];
    for (const id of insertedIds) {
      const row = this.db.prepare("SELECT * FROM schedule_approvals WHERE id = ?").get(id) as
        | ScheduleApprovalRow
        | undefined;
      if (row !== undefined) {
        records.push(toApprovalRecord(row, input.nowMs));
      }
    }
    return records;
  }

  createFollowUpApprovals(input: CreateFollowUpApprovalsInput): readonly ScheduleApprovalRecord[] {
    if (input.actions.length === 0) return [];
    return this.transaction(() => this.insertApprovalActionsInTransaction(input));
  }

  getApproval(id: string, nowMs: number = Date.now()): ScheduleApprovalRecord | undefined {
    if (!this.hasApprovalsTable()) return undefined;
    const row = this.db.prepare("SELECT * FROM schedule_approvals WHERE id = ?").get(id) as
      | ScheduleApprovalRow
      | undefined;
    return row === undefined ? undefined : toApprovalRecord(row, nowMs);
  }

  listApprovals(options: ListScheduleApprovalsOptions = {}): readonly ScheduleApprovalRecord[] {
    if (!this.hasApprovalsTable()) return [];
    const nowMs = options.nowMs ?? Date.now();
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (options.scheduleId !== undefined) {
      where.push("schedule_id = ?");
      params.push(options.scheduleId);
    }
    if (options.invocationId !== undefined) {
      where.push("invocation_id = ?");
      params.push(options.invocationId);
    }
    if (options.decision !== undefined) {
      if (options.decision === SCHEDULE_APPROVAL_DECISIONS.pending) {
        where.push("decision = ? AND expires_at > ?");
        params.push(SCHEDULE_APPROVAL_DECISIONS.pending, nowMs);
      } else if (options.decision === SCHEDULE_APPROVAL_DECISIONS.expired) {
        where.push("(decision = ? OR (decision = ? AND expires_at <= ?))");
        params.push(
          SCHEDULE_APPROVAL_DECISIONS.expired,
          SCHEDULE_APPROVAL_DECISIONS.pending,
          nowMs,
        );
      } else {
        where.push("decision = ?");
        params.push(options.decision);
      }
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM schedule_approvals
         ${whereSql}
         ORDER BY
           CASE WHEN decision = 'pending' AND expires_at > ? THEN 0
                WHEN execution_status = 'uncertain' THEN 1
                WHEN execution_status = 'running' OR continuation_status = 'running' THEN 2
                ELSE 3 END ASC,
           created_at DESC, action_index ASC
         LIMIT ?`,
      )
      .all(...params, nowMs, limit) as unknown as ScheduleApprovalRow[];
    return rows.map((row) => toApprovalRecord(row, nowMs));
  }

  countPendingApprovals(nowMs: number = Date.now()): number {
    if (!this.hasApprovalsTable()) return 0;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM schedule_approvals
          WHERE decision = ? AND expires_at > ?`,
      )
      .get(SCHEDULE_APPROVAL_DECISIONS.pending, nowMs) as { readonly count: number };
    return Number(row.count);
  }

  listApprovalsByInvocation(
    invocationId: string,
    attempt?: number,
    nowMs: number = Date.now(),
  ): readonly ScheduleApprovalRecord[] {
    if (!this.hasApprovalsTable()) return [];
    const rows =
      attempt === undefined
        ? (this.db
            .prepare(
              `SELECT * FROM schedule_approvals
                WHERE invocation_id = ?
                ORDER BY attempt DESC, action_index ASC`,
            )
            .all(invocationId) as unknown as ScheduleApprovalRow[])
        : (this.db
            .prepare(
              `SELECT * FROM schedule_approvals
                WHERE invocation_id = ? AND attempt = ?
                ORDER BY action_index ASC`,
            )
            .all(invocationId, attempt) as unknown as ScheduleApprovalRow[]);
    return rows.map((row) => toApprovalRecord(row, nowMs));
  }

  /**
   * Fail-closed crash recovery for approvals whose executor exited mid-action or mid-continuation.
   * - Mid-action crash: marks `execution_status = 'uncertain'` and never retries side effects.
   * - Mid-continuation crash (action B already succeeded): preserves B's succeeded result and marks
   *   `continuation_status = 'failed'` with a clear interruption diagnostic.
   */
  reconcileStaleRunningApprovals(nowMs: number = Date.now()): readonly ScheduleApprovalRecord[] {
    if (!this.hasApprovalsTable()) return [];
    const runningRows = this.db
      .prepare(
        `SELECT * FROM schedule_approvals
          WHERE execution_status = ? OR continuation_status = ?`,
      )
      .all(
        SCHEDULE_APPROVAL_EXECUTION_STATUSES.running,
        SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running,
      ) as unknown as ScheduleApprovalRow[];
    if (runningRows.length === 0) return [];
    const staleExecutionIds: string[] = [];
    const staleContinuationIds: string[] = [];
    for (const row of runningRows) {
      const dead =
        row.executor_pid === null ||
        row.executor_start_token === null ||
        this.executorLiveness({
          pid: row.executor_pid,
          startToken: row.executor_start_token,
        }) === EXECUTOR_LIVENESS.dead;
      if (!dead) {
        continue;
      }
      if (row.execution_status === SCHEDULE_APPROVAL_EXECUTION_STATUSES.running) {
        staleExecutionIds.push(row.id);
      } else if (row.continuation_status === SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running) {
        staleContinuationIds.push(row.id);
      }
    }
    if (staleExecutionIds.length === 0 && staleContinuationIds.length === 0) return [];
    return this.transaction(() => {
      const updated: ScheduleApprovalRecord[] = [];
      const updateExec = this.db.prepare(
        `UPDATE schedule_approvals
            SET execution_status = ?,
                execution_finished_at = COALESCE(execution_finished_at, ?),
                execution_error = COALESCE(execution_error, '执行进程在中途异常退出，结果无法确认，请人工核实该操作是否已生效'),
                continuation_status = CASE WHEN continuation_status IN ('not_started', 'running') THEN 'skipped' ELSE continuation_status END,
                updated_at = ?
          WHERE id = ? AND execution_status = ?`,
      );
      for (const id of staleExecutionIds) {
        const res = updateExec.run(
          SCHEDULE_APPROVAL_EXECUTION_STATUSES.uncertain,
          nowMs,
          nowMs,
          id,
          SCHEDULE_APPROVAL_EXECUTION_STATUSES.running,
        );
        if (res.changes === 1) {
          const row = this.db.prepare("SELECT * FROM schedule_approvals WHERE id = ?").get(id) as
            | ScheduleApprovalRow
            | undefined;
          if (row !== undefined) updated.push(toApprovalRecord(row, nowMs));
        }
      }
      const updateContinuation = this.db.prepare(
        `UPDATE schedule_approvals
            SET continuation_status = ?,
                continuation_error = COALESCE(continuation_error, '续跑进程在中途异常退出，原已批准操作已执行完成，请查看输出或手动核实后续步骤'),
                updated_at = ?
          WHERE id = ? AND continuation_status = ? AND execution_status != ?`,
      );
      for (const id of staleContinuationIds) {
        const res = updateContinuation.run(
          SCHEDULE_APPROVAL_CONTINUATION_STATUSES.failed,
          nowMs,
          id,
          SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running,
          SCHEDULE_APPROVAL_EXECUTION_STATUSES.running,
        );
        if (res.changes === 1) {
          const row = this.db.prepare("SELECT * FROM schedule_approvals WHERE id = ?").get(id) as
            | ScheduleApprovalRow
            | undefined;
          if (row !== undefined) updated.push(toApprovalRecord(row, nowMs));
        }
      }
      return updated;
    });
  }

  beginApprovalExecution(input: {
    readonly id: string;
    readonly executor: ExecutorIdentity;
    readonly nowMs?: number;
  }): BeginApprovalExecutionResult {
    const nowMs = input.nowMs ?? Date.now();
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM schedule_approvals WHERE id = ?").get(input.id) as
        | ScheduleApprovalRow
        | undefined;
      if (row === undefined) {
        return { outcome: BEGIN_APPROVAL_EXECUTION_OUTCOMES.notFound };
      }
      if (row.decision !== SCHEDULE_APPROVAL_DECISIONS.pending) {
        return {
          outcome: BEGIN_APPROVAL_EXECUTION_OUTCOMES.alreadyDecided,
          record: toApprovalRecord(row, nowMs),
        };
      }
      if (nowMs >= row.expires_at) {
        this.db
          .prepare(
            `UPDATE schedule_approvals
                SET decision = ?, decision_note = COALESCE(decision_note, '已过期'),
                    continuation_status = 'skipped', updated_at = ?
              WHERE id = ? AND decision = ?`,
          )
          .run(
            SCHEDULE_APPROVAL_DECISIONS.expired,
            nowMs,
            input.id,
            SCHEDULE_APPROVAL_DECISIONS.pending,
          );
        const expired = this.db
          .prepare("SELECT * FROM schedule_approvals WHERE id = ?")
          .get(input.id) as unknown as ScheduleApprovalRow;
        return {
          outcome: BEGIN_APPROVAL_EXECUTION_OUTCOMES.expired,
          record: toApprovalRecord(expired, nowMs),
        };
      }
      if (row.replayable !== 1 || row.input_json === null) {
        return {
          outcome: BEGIN_APPROVAL_EXECUTION_OUTCOMES.notReplayable,
          record: toApprovalRecord(row, nowMs),
        };
      }
      const updated = this.db
        .prepare(
          `UPDATE schedule_approvals
              SET decision = ?, decided_at = ?,
                  execution_status = ?, executor_pid = ?, executor_start_token = ?,
                  execution_started_at = ?, updated_at = ?
            WHERE id = ? AND decision = ? AND execution_status = ?`,
        )
        .run(
          SCHEDULE_APPROVAL_DECISIONS.approved,
          nowMs,
          SCHEDULE_APPROVAL_EXECUTION_STATUSES.running,
          input.executor.pid,
          input.executor.startToken,
          nowMs,
          nowMs,
          input.id,
          SCHEDULE_APPROVAL_DECISIONS.pending,
          SCHEDULE_APPROVAL_EXECUTION_STATUSES.notStarted,
        );
      const current = this.db
        .prepare("SELECT * FROM schedule_approvals WHERE id = ?")
        .get(input.id) as unknown as ScheduleApprovalRow;
      if (updated.changes !== 1) {
        return {
          outcome: BEGIN_APPROVAL_EXECUTION_OUTCOMES.alreadyDecided,
          record: toApprovalRecord(current, nowMs),
        };
      }
      return {
        outcome: BEGIN_APPROVAL_EXECUTION_OUTCOMES.started,
        record: toApprovalRecord(current, nowMs),
      };
    });
  }

  finishApprovalExecution(input: FinishApprovalExecutionInput): ScheduleApprovalRecord | undefined {
    return this.transaction(() => {
      const nextContinuation =
        input.continuationStatus ??
        (input.status === SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded
          ? SCHEDULE_APPROVAL_CONTINUATION_STATUSES.notStarted
          : SCHEDULE_APPROVAL_CONTINUATION_STATUSES.skipped);
      const result = this.db
        .prepare(
          `UPDATE schedule_approvals
              SET execution_status = ?,
                  execution_finished_at = ?,
                  execution_exit_code = ?,
                  execution_output_excerpt = ?,
                  execution_error = ?,
                  continuation_status = ?,
                  updated_at = ?
            WHERE id = ? AND execution_status = ?`,
        )
        .run(
          input.status,
          input.nowMs,
          input.exitCode ?? null,
          input.outputExcerpt ?? null,
          input.error ?? null,
          nextContinuation,
          input.nowMs,
          input.id,
          SCHEDULE_APPROVAL_EXECUTION_STATUSES.running,
        );
      if (result.changes !== 1) return undefined;
      const row = this.db.prepare("SELECT * FROM schedule_approvals WHERE id = ?").get(input.id) as
        | ScheduleApprovalRow
        | undefined;
      return row === undefined ? undefined : toApprovalRecord(row, input.nowMs);
    });
  }

  finishApprovalContinuation(
    input: FinishApprovalContinuationInput,
  ): ScheduleApprovalRecord | undefined {
    return this.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE schedule_approvals
              SET continuation_status = ?,
                  continuation_thread_id = COALESCE(?, continuation_thread_id),
                  continuation_output_excerpt = ?,
                  continuation_error = ?,
                  updated_at = ?
            WHERE id = ?`,
        )
        .run(
          input.status,
          input.threadId ?? null,
          input.outputExcerpt ?? null,
          input.error ?? null,
          input.nowMs,
          input.id,
        );
      if (result.changes !== 1) return undefined;
      const row = this.db.prepare("SELECT * FROM schedule_approvals WHERE id = ?").get(input.id) as
        | ScheduleApprovalRow
        | undefined;
      return row === undefined ? undefined : toApprovalRecord(row, input.nowMs);
    });
  }

  rejectApproval(input: {
    readonly id: string;
    readonly note?: string;
    readonly nowMs?: number;
  }): RejectApprovalResult {
    const nowMs = input.nowMs ?? Date.now();
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM schedule_approvals WHERE id = ?").get(input.id) as
        | ScheduleApprovalRow
        | undefined;
      if (row === undefined) {
        return { outcome: REJECT_APPROVAL_OUTCOMES.notFound };
      }
      if (row.decision !== SCHEDULE_APPROVAL_DECISIONS.pending) {
        return {
          outcome: REJECT_APPROVAL_OUTCOMES.alreadyDecided,
          record: toApprovalRecord(row, nowMs),
        };
      }
      if (nowMs >= row.expires_at) {
        this.db
          .prepare(
            `UPDATE schedule_approvals
                SET decision = ?, decision_note = COALESCE(decision_note, '已过期'),
                    continuation_status = 'skipped', updated_at = ?
              WHERE id = ? AND decision = ?`,
          )
          .run(
            SCHEDULE_APPROVAL_DECISIONS.expired,
            nowMs,
            input.id,
            SCHEDULE_APPROVAL_DECISIONS.pending,
          );
        const expired = this.db
          .prepare("SELECT * FROM schedule_approvals WHERE id = ?")
          .get(input.id) as unknown as ScheduleApprovalRow;
        return {
          outcome: REJECT_APPROVAL_OUTCOMES.expired,
          record: toApprovalRecord(expired, nowMs),
        };
      }
      const updated = this.db
        .prepare(
          `UPDATE schedule_approvals
              SET decision = ?, decided_at = ?, decision_note = ?,
                  continuation_status = ?, updated_at = ?
            WHERE id = ? AND decision = ?`,
        )
        .run(
          SCHEDULE_APPROVAL_DECISIONS.rejected,
          nowMs,
          input.note ?? null,
          SCHEDULE_APPROVAL_CONTINUATION_STATUSES.skipped,
          nowMs,
          input.id,
          SCHEDULE_APPROVAL_DECISIONS.pending,
        );
      const current = this.db
        .prepare("SELECT * FROM schedule_approvals WHERE id = ?")
        .get(input.id) as unknown as ScheduleApprovalRow;
      if (updated.changes !== 1) {
        return {
          outcome: REJECT_APPROVAL_OUTCOMES.alreadyDecided,
          record: toApprovalRecord(current, nowMs),
        };
      }
      return {
        outcome: REJECT_APPROVAL_OUTCOMES.rejected,
        record: toApprovalRecord(current, nowMs),
      };
    });
  }

  hasRecentApprovalNotification(scheduleId: string, inputHash: string, sinceMs: number): boolean {
    if (!this.hasApprovalsTable()) return false;
    const row = this.db
      .prepare(
        `SELECT 1 FROM schedule_approvals
          WHERE schedule_id = ?
            AND input_hash = ?
            AND decision = ?
            AND notified_at IS NOT NULL
            AND notified_at >= ?
          LIMIT 1`,
      )
      .get(scheduleId, inputHash, SCHEDULE_APPROVAL_DECISIONS.pending, sinceMs);
    return row !== undefined;
  }

  /**
   * Atomically claims the right to emit a completion notification for one automatic scheduled
   * invocation attempt (`(invocationId, attempt)`). Runs inside `BEGIN IMMEDIATE` so concurrent
   * approval continuations settling in parallel windows guarantee at-most-once delivery.
   *
   * For runs that required approvals (`schedule_approvals` rows on the same `(invocationId, attempt)`),
   * every approval in the round must have settled cleanly (`approved` + `succeeded` + continuation
   * `completed` or chained `needs_confirmation`) and at least one continuation must have reached
   * `completed`, so rejected/expired/failed/skipped items never emit a misleading whole-round success
   * regardless of user decision order.
   */
  claimInvocationCompletionNotification(
    invocationId: string,
    attempt: number,
    _nowMs: number = Date.now(),
  ): boolean {
    if (!Number.isSafeInteger(attempt) || attempt < 1) {
      return false;
    }
    return this.transaction(() => {
      const row = this.db
        .prepare(
          "SELECT mode, status, attempt, completion_notified_attempt FROM invocations WHERE id = ?",
        )
        .get(invocationId) as
        | {
            readonly mode: string;
            readonly status: string;
            readonly attempt: number;
            readonly completion_notified_attempt: number | null;
          }
        | undefined;
      if (
        row === undefined ||
        row.mode !== INVOCATION_MODES.scheduled ||
        row.attempt !== attempt ||
        (row.status !== INVOCATION_STATUSES.completed &&
          row.status !== INVOCATION_STATUSES.needsConfirmation)
      ) {
        return false;
      }
      if (row.completion_notified_attempt !== null && row.completion_notified_attempt >= attempt) {
        return false;
      }
      if (!this.hasApprovalsTable()) {
        if (row.status === INVOCATION_STATUSES.needsConfirmation) {
          return false;
        }
      } else {
        const incompleteApproval = this.db
          .prepare(
            `SELECT 1 FROM schedule_approvals
              WHERE invocation_id = ?
                AND attempt = ?
                AND NOT (
                  decision = ?
                  AND execution_status = ?
                  AND continuation_status IN (?, ?)
                )
              LIMIT 1`,
          )
          .get(
            invocationId,
            attempt,
            SCHEDULE_APPROVAL_DECISIONS.approved,
            SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded,
            SCHEDULE_APPROVAL_CONTINUATION_STATUSES.completed,
            SCHEDULE_APPROVAL_CONTINUATION_STATUSES.needsConfirmation,
          );
        if (incompleteApproval !== undefined) {
          return false;
        }
        if (row.status === INVOCATION_STATUSES.needsConfirmation) {
          const completedContinuation = this.db
            .prepare(
              `SELECT 1 FROM schedule_approvals
                WHERE invocation_id = ?
                  AND attempt = ?
                  AND decision = ?
                  AND execution_status = ?
                  AND continuation_status = ?
                LIMIT 1`,
            )
            .get(
              invocationId,
              attempt,
              SCHEDULE_APPROVAL_DECISIONS.approved,
              SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded,
              SCHEDULE_APPROVAL_CONTINUATION_STATUSES.completed,
            );
          if (completedContinuation === undefined) {
            return false;
          }
        }
      }
      const result = this.db
        .prepare(
          `UPDATE invocations
              SET completion_notified_attempt = ?
            WHERE id = ?
              AND attempt = ?
              AND (completion_notified_attempt IS NULL OR completion_notified_attempt < ?)`,
        )
        .run(attempt, invocationId, attempt, attempt);
      return result.changes === 1;
    });
  }

  markApprovalsNotified(ids: readonly string[], nowMs: number = Date.now()): number {
    if (ids.length === 0 || !this.hasApprovalsTable()) return 0;
    return this.transaction(() => {
      let updated = 0;
      const stmt = this.db.prepare(
        "UPDATE schedule_approvals SET notified_at = ?, updated_at = ? WHERE id = ?",
      );
      for (const id of ids) {
        const res = stmt.run(nowMs, nowMs, id);
        updated += Number(res.changes);
      }
      return updated;
    });
  }

  close(): void {
    this.db.close();
  }

  private requireSchedule(id: string): ScheduleRecord {
    const record = this.getSchedule(id);
    if (record === undefined) {
      throw new ScheduleStoreError(SCHEDULE_STORE_ERROR_CODES.notFound, `schedule ${id} 不存在`);
    }
    return record;
  }
}

export const SCHEDULE_LEDGER_READ_STATUSES = {
  ok: "ok",
  empty: "empty",
  migrationRequired: "migration-required",
} as const;
export type ScheduleLedgerReadStatus =
  (typeof SCHEDULE_LEDGER_READ_STATUSES)[keyof typeof SCHEDULE_LEDGER_READ_STATUSES];

export type ScheduleLedgerReadResult =
  | { readonly status: "ok"; readonly schedules: readonly ScheduleRecord[] }
  | { readonly status: "empty"; readonly schedules: readonly ScheduleRecord[] }
  | {
      readonly status: "migration-required";
      readonly schemaVersion: number;
      readonly schedules: readonly ScheduleRecord[];
    };

export function readScheduleLedger(dir: string): ScheduleLedgerReadResult {
  const databasePath = resolve(expandTilde(dir), "schedules.db");
  if (!existsSync(databasePath)) {
    return { status: SCHEDULE_LEDGER_READ_STATUSES.empty, schedules: [] };
  }
  const db = openReadOnlySchedulerDatabase(databasePath);
  let snapshotOpen = false;
  try {
    db.exec(`PRAGMA busy_timeout = ${String(BUSY_TIMEOUT_MS)}; BEGIN;`);
    snapshotOpen = true;
    const versionRow = db.prepare("PRAGMA user_version").get() as {
      readonly user_version: number;
    };
    if (!READABLE_SCHEMA_VERSIONS.includes(versionRow.user_version)) {
      return {
        status: SCHEDULE_LEDGER_READ_STATUSES.migrationRequired,
        schemaVersion: versionRow.user_version,
        schedules: [],
      };
    }
    const rows = db
      .prepare("SELECT * FROM schedules ORDER BY created_at ASC, rowid ASC")
      .all() as unknown as ScheduleRow[];
    return {
      status: SCHEDULE_LEDGER_READ_STATUSES.ok,
      schedules: rows.map((row) => toScheduleRecord(row, db)),
    };
  } finally {
    try {
      if (snapshotOpen) db.exec("ROLLBACK");
    } finally {
      db.close();
    }
  }
}

export interface ReadScheduleHistoryOptions {
  readonly scheduleId?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ScheduleHistoryReadResult {
  readonly status: ScheduleLedgerReadStatus;
  readonly schemaVersion?: number;
  readonly tasks: readonly ScheduleHistoryTask[];
  readonly runs: readonly ScheduleRunHistoryEntry[];
  readonly hasMore: boolean;
}

export interface ScheduleRunReadResult {
  readonly status: ScheduleLedgerReadStatus;
  readonly schemaVersion?: number;
  readonly run: ScheduleRunHistoryEntry | undefined;
}

interface ReadSchedulerSnapshotResult<T> {
  readonly status: ScheduleLedgerReadStatus;
  readonly schemaVersion?: number;
  readonly value?: T;
}

/** A read transaction never creates, migrates, changes modes, or prunes the ledger. */
function readSchedulerSnapshot<T>(
  dir: string,
  read: (db: DatabaseSync, hasReferences: boolean) => T,
): ReadSchedulerSnapshotResult<T> {
  const databasePath = resolve(expandTilde(dir), "schedules.db");
  if (!existsSync(databasePath)) return { status: SCHEDULE_LEDGER_READ_STATUSES.empty };
  const db = openReadOnlySchedulerDatabase(databasePath);
  let snapshotOpen = false;
  try {
    db.exec(`PRAGMA busy_timeout = ${String(BUSY_TIMEOUT_MS)}; BEGIN;`);
    snapshotOpen = true;
    const version = db.prepare("PRAGMA user_version").get() as { readonly user_version: number };
    // v5 has all invocation columns used by the reader; its reference table is simply absent.
    if (!READABLE_SCHEMA_VERSIONS.includes(version.user_version)) {
      return {
        status: SCHEDULE_LEDGER_READ_STATUSES.migrationRequired,
        schemaVersion: version.user_version,
      };
    }
    return {
      status: SCHEDULE_LEDGER_READ_STATUSES.ok,
      value: read(db, version.user_version >= 6),
    };
  } finally {
    try {
      // Old Node defers sqlite3_close_v2 until statement GC; end the read transaction now.
      if (snapshotOpen) db.exec("ROLLBACK");
    } finally {
      db.close();
    }
  }
}

/** Service maintenance must inspect occupancy without migrating under a live older daemon. */
export function readScheduleOccupancy(dir: string): readonly InvocationRecord[] {
  const snapshot = readSchedulerSnapshot(dir, (db) => {
    const rows = db
      .prepare(
        `SELECT * FROM invocations WHERE ${OCCUPYING_RUN_SQL}
      ORDER BY COALESCE(started_at, created_at) ASC, created_at ASC`,
      )
      .all(...OCCUPYING_RUN_PARAMS) as unknown as InvocationRow[];
    return rows.map(toInvocationRecord);
  });
  if (snapshot.status === SCHEDULE_LEDGER_READ_STATUSES.migrationRequired) {
    throw new Error(
      `scheduler occupancy 无法读取 schema v${String(snapshot.schemaVersion)}，拒绝把未知占用当成空闲`,
    );
  }
  return snapshot.value ?? [];
}

function readRunInSnapshot(
  db: DatabaseSync,
  invocationId: string,
  hasReferences: boolean,
): ScheduleRunHistoryEntry | undefined {
  const row = db.prepare("SELECT * FROM invocations WHERE id = ?").get(invocationId) as
    | InvocationRow
    | undefined;
  const references = hasReferences
    ? (
        db
          .prepare(
            "SELECT * FROM schedule_thread_refs WHERE invocation_id = ? ORDER BY attempt ASC",
          )
          .all(invocationId) as unknown as ScheduleThreadReferenceRow[]
      ).map(toThreadReference)
    : [];
  const invocation = row === undefined ? undefined : toInvocationRecord(row);
  const identity = invocation ?? references[0];
  return identity === undefined
    ? undefined
    : {
        invocationId,
        scheduleId: identity.scheduleId,
        scheduledForMs: identity.scheduledForMs,
        mode: identity.mode,
        invocation,
        references,
      };
}

function historyRunSql(hasReferences: boolean): string {
  return `SELECT id, schedule_id, scheduled_for FROM invocations${
    hasReferences
      ? " UNION SELECT invocation_id AS id, schedule_id, scheduled_for FROM schedule_thread_refs"
      : ""
  }`;
}

function readTasksInSnapshot(db: DatabaseSync, hasReferences: boolean): ScheduleHistoryTask[] {
  const schedules = (db.prepare("SELECT * FROM schedules").all() as unknown as ScheduleRow[]).map(
    (row) => toScheduleRecord(row, db),
  );
  const byId = new Map(schedules.map((schedule) => [schedule.id, schedule]));
  const ids = db
    .prepare(
      `SELECT id FROM schedules${
        hasReferences ? " UNION SELECT schedule_id AS id FROM schedule_thread_refs" : ""
      }`,
    )
    .all() as Array<{ id: string }>;
  const tasks: ScheduleHistoryTask[] = [];
  for (const { id } of ids) {
    const latest = db
      .prepare(
        `SELECT id FROM (${historyRunSql(hasReferences)})
      WHERE schedule_id = ? ORDER BY scheduled_for DESC, id DESC LIMIT 1`,
      )
      .get(id) as { readonly id: string } | undefined;
    const latestRun =
      latest === undefined ? undefined : readRunInSnapshot(db, latest.id, hasReferences);
    const schedule = byId.get(id);
    const reference = latestRun?.references.at(-1);
    const identity = schedule ?? reference;
    if (identity === undefined) continue;
    tasks.push({ scheduleId: id, name: identity.name, cwd: identity.cwd, schedule, latestRun });
  }
  return tasks.sort(
    (a, b) =>
      Number(a.schedule === undefined) - Number(b.schedule === undefined) ||
      (b.latestRun?.scheduledForMs ?? b.schedule?.createdAtMs ?? 0) -
        (a.latestRun?.scheduledForMs ?? a.schedule?.createdAtMs ?? 0) ||
      a.scheduleId.localeCompare(b.scheduleId),
  );
}

export function readScheduleHistory(
  dir: string,
  options: ReadScheduleHistoryOptions = {},
): ScheduleHistoryReadResult {
  const limit = options.limit ?? 20;
  const offset = options.offset ?? 0;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  ) {
    throw new RangeError("History limit must be 1..100 and offset must be nonnegative integers");
  }
  const snapshot = readSchedulerSnapshot(dir, (db, hasReferences) => {
    const predicate = options.scheduleId === undefined ? "" : "WHERE schedule_id = ?";
    const statement = db.prepare(`SELECT id FROM (${historyRunSql(hasReferences)}) ${predicate}
      ORDER BY scheduled_for DESC, id DESC LIMIT ? OFFSET ?`);
    const args =
      options.scheduleId === undefined
        ? [limit + 1, offset]
        : [options.scheduleId, limit + 1, offset];
    const ids = statement.all(...args) as Array<{ readonly id: string }>;
    const runs: ScheduleRunHistoryEntry[] = [];
    for (const { id } of ids.slice(0, limit)) {
      const run = readRunInSnapshot(db, id, hasReferences);
      if (run !== undefined) runs.push(run);
    }
    return { tasks: readTasksInSnapshot(db, hasReferences), runs, hasMore: ids.length > limit };
  });
  return {
    status: snapshot.status,
    ...(snapshot.schemaVersion === undefined ? {} : { schemaVersion: snapshot.schemaVersion }),
    tasks: snapshot.value?.tasks ?? [],
    runs: snapshot.value?.runs ?? [],
    hasMore: snapshot.value?.hasMore ?? false,
  };
}

export function readScheduleRun(dir: string, invocationId: string): ScheduleRunReadResult {
  const snapshot = readSchedulerSnapshot(dir, (db, hasReferences) =>
    readRunInSnapshot(db, invocationId, hasReferences),
  );
  return {
    status: snapshot.status,
    ...(snapshot.schemaVersion === undefined ? {} : { schemaVersion: snapshot.schemaVersion }),
    run: snapshot.value,
  };
}

import type { ScheduleHostContext } from "../host-contracts/schedule-context.ts";
import type { ScheduleToolGrants } from "./tool-grants.ts";
import type { TriggerSpec } from "./trigger.ts";

export const SCHEDULE_STATUSES = {
  active: "active",
  paused: "paused",
  completed: "completed",
} as const;
export type ScheduleStatus = (typeof SCHEDULE_STATUSES)[keyof typeof SCHEDULE_STATUSES];

export const SCHEDULE_COMPLETION_NOTIFICATION_MODES = {
  inherit: "inherit",
  on: "on",
  off: "off",
} as const;
export type ScheduleCompletionNotificationMode =
  (typeof SCHEDULE_COMPLETION_NOTIFICATION_MODES)[keyof typeof SCHEDULE_COMPLETION_NOTIFICATION_MODES];

export const INVOCATION_MODES = { scheduled: "scheduled", manual: "manual" } as const;
export type InvocationMode = (typeof INVOCATION_MODES)[keyof typeof INVOCATION_MODES];

export const INVOCATION_STATUSES = {
  pending: "pending",
  claimed: "claimed",
  running: "running",
  retry: "retry",
  completed: "completed",
  needsConfirmation: "needs_confirmation",
  failed: "failed",
} as const;
export type InvocationStatus = (typeof INVOCATION_STATUSES)[keyof typeof INVOCATION_STATUSES];

export const INVOCATION_LIVE_STATUSES = [
  INVOCATION_STATUSES.pending,
  INVOCATION_STATUSES.claimed,
  INVOCATION_STATUSES.running,
  INVOCATION_STATUSES.retry,
] as const;

export type CompleteInvocationStatus =
  | typeof INVOCATION_STATUSES.completed
  | typeof INVOCATION_STATUSES.needsConfirmation;

export const INVOCATION_FAILURE_OUTCOMES = {
  retryScheduled: "retry-scheduled",
  terminal: "terminal",
  terminalPaused: "terminal-paused",
  lostClaim: "lost-claim",
  treeUnsettled: "tree-unsettled",
} as const;
export type InvocationFailureOutcome =
  (typeof INVOCATION_FAILURE_OUTCOMES)[keyof typeof INVOCATION_FAILURE_OUTCOMES];

export const INVOCATION_FAILURE_KINDS = {
  permissionDenied: "permission_denied",
} as const;
export type InvocationFailureKind =
  (typeof INVOCATION_FAILURE_KINDS)[keyof typeof INVOCATION_FAILURE_KINDS];

export const INVOCATION_TERMINAL_STATUSES = [
  INVOCATION_STATUSES.completed,
  INVOCATION_STATUSES.needsConfirmation,
  INVOCATION_STATUSES.failed,
] as const;

export const CANCEL_INVOCATION_OUTCOMES = {
  cancelled: "cancelled",
  notFound: "not-found",
  terminal: "terminal",
  ownershipChanged: "ownership-changed",
  executorAlive: "executor-alive",
  executorUnknown: "executor-unknown",
  treeUnsettled: "tree-unsettled",
} as const;
export type CancelInvocationOutcome =
  (typeof CANCEL_INVOCATION_OUTCOMES)[keyof typeof CANCEL_INVOCATION_OUTCOMES];

export interface CancelInvocationOptions {
  readonly abandon?: boolean;
  readonly expectedOwnershipToken?: string;
  readonly expectedAttempt?: number;
  readonly expectedClaimedBy?: string;
}

export const TRACKED_LEADER_STATES = {
  alive: "alive",
  exited: "exited",
  unknown: "unknown",
} as const;
export type TrackedLeaderState = (typeof TRACKED_LEADER_STATES)[keyof typeof TRACKED_LEADER_STATES];

export interface PersistedTrackedGroup {
  readonly pgid: number;
  readonly leaderState: TrackedLeaderState;
  readonly startToken?: string;
}

export interface FinalizeCancellationTree {
  readonly trackedGroups?: readonly PersistedTrackedGroup[];
  readonly unsettled: boolean;
  readonly survivorPids?: readonly number[];
}

export interface FinalizeCancellationInput {
  readonly id: string;
  readonly reason: string;
  readonly nowMs: number;
  readonly expectedAttempt: number;
  readonly expectedClaimedBy?: string;
  readonly expectedOwnershipToken?: string;
  readonly tree?: FinalizeCancellationTree;
  readonly abandon?: boolean;
}

export interface RemoveScheduleOptions {
  readonly abandon?: boolean;
}

export const EXECUTOR_LIVENESS = {
  alive: "alive",
  descendants: "descendants-alive",
  dead: "dead",
  unknown: "unknown",
} as const;
export type ExecutorLiveness = (typeof EXECUTOR_LIVENESS)[keyof typeof EXECUTOR_LIVENESS];

export interface ExecutorIdentity {
  readonly pid: number;
  readonly startToken: string;
}

export type ExecutorLivenessProbe = (executor: ExecutorIdentity) => ExecutorLiveness;

export const COMPLETE_INVOCATION_OUTCOMES = {
  written: "written",
  lostClaim: "lost-claim",
  treeUnsettled: "tree-unsettled",
} as const;
export type CompleteInvocationOutcome =
  (typeof COMPLETE_INVOCATION_OUTCOMES)[keyof typeof COMPLETE_INVOCATION_OUTCOMES];

export const INVOCATION_TREE_LIVENESS = {
  settled: "settled",
  unsettled: "unsettled",
  unavailable: "unavailable",
} as const;
export type InvocationTreeLiveness =
  (typeof INVOCATION_TREE_LIVENESS)[keyof typeof INVOCATION_TREE_LIVENESS];

export interface ScheduleRecord {
  readonly hostContext?: ScheduleHostContext;
  readonly id: string;
  readonly name: string;
  readonly prompt: string;
  readonly cwd: string;
  readonly trigger: TriggerSpec;
  readonly status: ScheduleStatus;
  readonly authorityDigest: string | undefined;
  readonly toolGrants?: ScheduleToolGrants | undefined;
  readonly maxRunMs: number | undefined;
  readonly maxRounds: number | undefined;
  readonly roundsStarted: number;
  readonly notifyOnComplete: ScheduleCompletionNotificationMode;
  /** Latest automatic invocation, never a manual run; absent after history retention. */
  readonly lastScheduledRun?: Pick<InvocationRecord, "status" | "treeUnsettled">;
  readonly nextRunAtMs: number | undefined;
  readonly lastRunAtMs: number | undefined;
  readonly lastError: string | undefined;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface InvocationRecord {
  readonly id: string;
  readonly scheduleId: string;
  readonly mode: InvocationMode;
  readonly status: InvocationStatus;
  readonly scheduledForMs: number;
  readonly attempt: number;
  readonly maxAttempts: number;
  /** 1-based automatic round index captured at claim time; absent for manual runs or pre-v12 rows. */
  readonly roundNumber?: number;
  readonly executor: ExecutorIdentity | undefined;
  readonly claimedBy: string | undefined;
  readonly leaseUntilMs: number | undefined;
  readonly retryAtMs: number | undefined;
  readonly threadId: string | undefined;
  readonly outputExcerpt: string | undefined;
  readonly error: string | undefined;
  readonly failureKind?: InvocationFailureKind | undefined;
  readonly pendingActions: readonly string[];
  readonly treeTrackedPgids: readonly number[];
  readonly treeTrackedGroups: readonly PersistedTrackedGroup[];
  readonly treeUnsettled: boolean;
  readonly treeSurvivorPids: readonly number[];
  readonly createdAtMs: number;
  readonly startedAtMs: number | undefined;
  readonly finishedAtMs: number | undefined;
}

/** Durable provenance; intentionally survives invocation retention and schedule removal. */
export interface ScheduleThreadReference {
  readonly invocationId: string;
  readonly attempt: number;
  readonly scheduleId: string;
  readonly threadId: string;
  readonly threadsDir: string;
  readonly name: string;
  readonly cwd: string;
  readonly scheduledForMs: number;
  readonly mode: InvocationMode;
  readonly createdAtMs: number;
}

export interface BackfillThreadReferenceInput {
  readonly invocationId: string;
  readonly expectedAttempt: number;
  readonly threadId: string;
  readonly threadsDir: string;
}

export interface RegisterThreadReferenceInput extends BackfillThreadReferenceInput {
  readonly ownershipToken: string;
}

export interface ScheduleRunHistoryEntry {
  readonly invocationId: string;
  readonly scheduleId: string;
  readonly scheduledForMs: number;
  readonly mode: InvocationMode;
  /** Absent after ledger retention/removal; never infer a terminal status from a thread. */
  readonly invocation: InvocationRecord | undefined;
  readonly references: readonly ScheduleThreadReference[];
}

export interface ScheduleHistoryTask {
  readonly scheduleId: string;
  readonly name: string;
  readonly cwd: string;
  readonly schedule: ScheduleRecord | undefined;
  readonly latestRun: ScheduleRunHistoryEntry | undefined;
}

export type InvocationTreeLivenessProbe = (record: InvocationRecord) => InvocationTreeLiveness;

export interface ClaimedInvocation {
  readonly invocation: InvocationRecord;
  readonly schedule: ScheduleRecord;
  readonly ownershipToken: string;
}

export interface CreateScheduleInput {
  readonly hostContext?: ScheduleHostContext;
  readonly name: string;
  readonly prompt: string;
  readonly cwd: string;
  readonly trigger: TriggerSpec;
  readonly fireImmediately?: boolean;
  /** Approval snapshot, checked atomically when inserting a new schedule. */
  readonly expectedFirstRunAtMs?: number;
  readonly authorityDigest?: string;
  readonly toolGrants?: ScheduleToolGrants | undefined;
  readonly maxRunMs?: number;
  readonly maxRounds?: number;
  readonly notifyOnComplete?: ScheduleCompletionNotificationMode;
}

export interface EnqueueManualInvocationOptions {
  readonly maxAttempts?: number;
}

/** A caller must reuse requestId and the original expectedMaxRounds when retrying. */
export interface ExtendScheduleInput {
  readonly scheduleId: string;
  readonly additionalRounds: number;
  readonly expectedMaxRounds: number;
  readonly requestId: string;
  readonly authorityDigest: string;
}

export interface ScheduleExtensionRecord {
  readonly requestId: string;
  readonly scheduleId: string;
  readonly expectedMaxRounds: number;
  readonly additionalRounds: number;
  readonly authorityDigest: string;
  readonly createdAtMs: number;
}

export interface ScheduleExtensionResult {
  readonly extended: boolean;
  readonly schedule: ScheduleRecord;
}

export interface FailInvocationOptions {
  readonly terminal?: boolean;
  readonly failureKind?: InvocationFailureKind | undefined;
}

export interface CompleteInvocationInput {
  readonly id: string;
  readonly ownershipToken: string;
  readonly status: CompleteInvocationStatus;
  readonly nowMs: number;
  readonly threadId?: string;
  readonly threadsDir?: string;
  readonly outputExcerpt?: string;
  readonly pendingActions?: readonly string[];
  readonly pendingApprovalActions?: readonly CreateScheduleApprovalActionInput[];
  readonly approvalTtlMs?: number;
}

export const SCHEDULE_APPROVAL_DECISIONS = {
  pending: "pending",
  approved: "approved",
  rejected: "rejected",
  expired: "expired",
} as const;
export type ScheduleApprovalDecision =
  (typeof SCHEDULE_APPROVAL_DECISIONS)[keyof typeof SCHEDULE_APPROVAL_DECISIONS];

export const SCHEDULE_APPROVAL_EXECUTION_STATUSES = {
  notStarted: "not_started",
  running: "running",
  succeeded: "succeeded",
  failed: "failed",
  uncertain: "uncertain",
} as const;
export type ScheduleApprovalExecutionStatus =
  (typeof SCHEDULE_APPROVAL_EXECUTION_STATUSES)[keyof typeof SCHEDULE_APPROVAL_EXECUTION_STATUSES];

export const SCHEDULE_APPROVAL_CONTINUATION_STATUSES = {
  notStarted: "not_started",
  running: "running",
  completed: "completed",
  needsConfirmation: "needs_confirmation",
  failed: "failed",
  skipped: "skipped",
} as const;
export type ScheduleApprovalContinuationStatus =
  (typeof SCHEDULE_APPROVAL_CONTINUATION_STATUSES)[keyof typeof SCHEDULE_APPROVAL_CONTINUATION_STATUSES];

export interface CreateScheduleApprovalActionInput {
  readonly agentName: string;
  readonly toolName: string;
  readonly summary: string;
  readonly inputJson?: string;
  readonly inputHash: string;
  readonly reason?: string;
  readonly preconditionsJson?: string;
  readonly replayable: boolean;
  readonly nonReplayableReason?: string;
}

export interface ScheduleApprovalRecord {
  readonly id: string;
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly invocationId: string;
  readonly attempt: number;
  readonly actionIndex: number;
  readonly threadId: string | undefined;
  readonly threadsDir: string | undefined;
  readonly cwd: string;
  readonly agentName: string;
  readonly toolName: string;
  readonly summary: string;
  readonly inputJson: string | undefined;
  readonly inputHash: string;
  readonly reason: string | undefined;
  readonly preconditionsJson?: string | undefined;
  readonly replayable: boolean;
  readonly nonReplayableReason: string | undefined;
  readonly decision: ScheduleApprovalDecision;
  readonly decidedAtMs: number | undefined;
  readonly decisionNote: string | undefined;
  readonly executionStatus: ScheduleApprovalExecutionStatus;
  readonly executor: ExecutorIdentity | undefined;
  readonly executionStartedAtMs: number | undefined;
  readonly executionFinishedAtMs: number | undefined;
  readonly executionExitCode: number | undefined;
  readonly executionOutputExcerpt: string | undefined;
  readonly executionError: string | undefined;
  readonly continuationStatus: ScheduleApprovalContinuationStatus;
  readonly continuationThreadId: string | undefined;
  readonly continuationOutputExcerpt: string | undefined;
  readonly continuationError: string | undefined;
  readonly notifiedAtMs: number | undefined;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly updatedAtMs: number;
}

export interface ListScheduleApprovalsOptions {
  readonly scheduleId?: string;
  readonly invocationId?: string;
  readonly decision?: ScheduleApprovalDecision;
  readonly limit?: number;
  readonly nowMs?: number;
}

export interface CreateFollowUpApprovalsInput {
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly invocationId: string;
  readonly attempt: number;
  readonly threadId?: string;
  readonly threadsDir?: string;
  readonly cwd: string;
  readonly actions: readonly CreateScheduleApprovalActionInput[];
  readonly nowMs: number;
  readonly ttlMs?: number;
}

export const BEGIN_APPROVAL_EXECUTION_OUTCOMES = {
  started: "started",
  notFound: "not-found",
  alreadyDecided: "already-decided",
  expired: "expired",
  notReplayable: "not-replayable",
} as const;
export type BeginApprovalExecutionOutcome =
  (typeof BEGIN_APPROVAL_EXECUTION_OUTCOMES)[keyof typeof BEGIN_APPROVAL_EXECUTION_OUTCOMES];

export type BeginApprovalExecutionResult =
  | {
      readonly outcome: typeof BEGIN_APPROVAL_EXECUTION_OUTCOMES.notFound;
    }
  | {
      readonly outcome: Exclude<
        BeginApprovalExecutionOutcome,
        typeof BEGIN_APPROVAL_EXECUTION_OUTCOMES.notFound
      >;
      readonly record: ScheduleApprovalRecord;
    };

export interface FinishApprovalExecutionInput {
  readonly id: string;
  readonly status:
    | typeof SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded
    | typeof SCHEDULE_APPROVAL_EXECUTION_STATUSES.failed
    | typeof SCHEDULE_APPROVAL_EXECUTION_STATUSES.uncertain;
  readonly exitCode?: number;
  readonly outputExcerpt?: string;
  readonly error?: string;
  readonly continuationStatus?:
    | typeof SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running
    | typeof SCHEDULE_APPROVAL_CONTINUATION_STATUSES.skipped;
  readonly nowMs: number;
}

export interface FinishApprovalContinuationInput {
  readonly id: string;
  readonly status:
    | typeof SCHEDULE_APPROVAL_CONTINUATION_STATUSES.completed
    | typeof SCHEDULE_APPROVAL_CONTINUATION_STATUSES.needsConfirmation
    | typeof SCHEDULE_APPROVAL_CONTINUATION_STATUSES.failed
    | typeof SCHEDULE_APPROVAL_CONTINUATION_STATUSES.skipped;
  readonly threadId?: string;
  readonly outputExcerpt?: string;
  readonly error?: string;
  readonly nowMs: number;
}

export const REJECT_APPROVAL_OUTCOMES = {
  rejected: "rejected",
  notFound: "not-found",
  alreadyDecided: "already-decided",
  expired: "expired",
} as const;
export type RejectApprovalOutcome =
  (typeof REJECT_APPROVAL_OUTCOMES)[keyof typeof REJECT_APPROVAL_OUTCOMES];

export type RejectApprovalResult =
  | { readonly outcome: typeof REJECT_APPROVAL_OUTCOMES.notFound }
  | {
      readonly outcome: Exclude<RejectApprovalOutcome, typeof REJECT_APPROVAL_OUTCOMES.notFound>;
      readonly record: ScheduleApprovalRecord;
    };

export interface RecordInvocationTreeInput {
  readonly id: string;
  readonly ownershipToken: string;
  readonly trackedGroups?: readonly PersistedTrackedGroup[];
  readonly unsettled: boolean;
  readonly survivorPids?: readonly number[];
  readonly error?: string;
}

export interface ScheduleThreadReferenceKey {
  readonly invocationId: string;
  readonly attempt: number;
}

export interface ListPrunableThreadReferencesOptions {
  readonly nowMs?: number;
  readonly maxAgeMs?: number;
  readonly maxPerSchedule?: number;
}

export const SCHEDULE_STORE_ERROR_CODES = {
  limitReached: "schedule_limit_reached",
  notFound: "schedule_not_found",
  invalid: "schedule_invalid",
} as const;
export type ScheduleStoreErrorCode =
  (typeof SCHEDULE_STORE_ERROR_CODES)[keyof typeof SCHEDULE_STORE_ERROR_CODES];

export class ScheduleStoreError extends Error {
  readonly code: ScheduleStoreErrorCode;

  constructor(code: ScheduleStoreErrorCode, message: string) {
    super(message);
    this.name = "ScheduleStoreError";
    this.code = code;
  }
}

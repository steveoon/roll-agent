import {
  COMPLETE_INVOCATION_OUTCOMES,
  INVOCATION_FAILURE_OUTCOMES,
  SCHEDULER_LIMITS,
} from "@roll-agent/runtime";
import type {
  CreateScheduleApprovalActionInput,
  ExecutorIdentity,
  InvocationFailureOutcome,
  InvocationRecord,
  PersistedTrackedGroup,
  ScheduleApprovalRecord,
  ScheduleRecord,
  ScheduleStore,
} from "@roll-agent/runtime";
import {
  INVOCATION_TREE_TEARDOWN_OUTCOMES,
  type InvocationTreeTeardown,
} from "./invocation-tree.ts";

export const INVOCATION_TREE_TEARDOWN_PHASES = {
  preflight: "preflight",
  settle: "settle",
} as const;

export type InvocationTreeTeardownPhase =
  (typeof INVOCATION_TREE_TEARDOWN_PHASES)[keyof typeof INVOCATION_TREE_TEARDOWN_PHASES];

export const SCHEDULED_TURN_STATUSES = {
  completed: "completed",
  needsConfirmation: "needs_confirmation",
  failed: "failed",
} as const;

export type ScheduledTurnOutcome =
  | {
      readonly status: typeof SCHEDULED_TURN_STATUSES.completed;
      readonly threadId: string;
      readonly output: string;
    }
  | {
      readonly status: typeof SCHEDULED_TURN_STATUSES.needsConfirmation;
      readonly threadId: string;
      readonly threadsDir?: string;
      readonly output: string;
      readonly pendingActions: readonly string[];
      readonly pendingApprovalActions?: readonly CreateScheduleApprovalActionInput[];
    }
  | {
      readonly status: typeof SCHEDULED_TURN_STATUSES.failed;
      readonly threadId?: string;
      readonly error: string;
      readonly terminal?: boolean;
      readonly failureKind?: "permission_denied";
    };

export type ScheduledTurnRunner = (
  schedule: ScheduleRecord,
  invocation: InvocationRecord,
) => Promise<ScheduledTurnOutcome>;

export const EXECUTE_INVOCATION_KINDS = {
  completed: "completed",
  needsConfirmation: "needs_confirmation",
  failed: "failed",
  lostClaim: "lost-claim",
  interrupted: "interrupted",
  unsettled: "unsettled",
} as const;

export type ExecuteInvocationResult =
  | {
      readonly kind:
        | typeof EXECUTE_INVOCATION_KINDS.completed
        | typeof EXECUTE_INVOCATION_KINDS.needsConfirmation;
      readonly invocationId: string;
      readonly threadId: string;
    }
  | {
      readonly kind: typeof EXECUTE_INVOCATION_KINDS.failed;
      readonly invocationId: string;
      readonly error: string;
      readonly outcome: InvocationFailureOutcome;
    }
  | { readonly kind: typeof EXECUTE_INVOCATION_KINDS.lostClaim; readonly invocationId: string }
  | {
      readonly kind: typeof EXECUTE_INVOCATION_KINDS.interrupted;
      readonly invocationId: string;
      readonly error: string;
    }
  | {
      readonly kind: typeof EXECUTE_INVOCATION_KINDS.unsettled;
      readonly invocationId: string;
      readonly survivorPids: readonly number[];
      readonly error: string;
    };

export interface ExecuteInvocationOptions {
  readonly store: ScheduleStore;
  readonly invocationId: string;
  readonly ownershipToken: string;
  readonly runTurn: ScheduledTurnRunner;
  readonly teardownTree: (phase: InvocationTreeTeardownPhase) => Promise<InvocationTreeTeardown>;
  readonly trackedGroups?: (report: InvocationTreeTeardown) => readonly PersistedTrackedGroup[];
  readonly onTeardown?: (
    phase: InvocationTreeTeardownPhase,
    report: InvocationTreeTeardown,
  ) => void;
  readonly onApprovalsCreated?: (
    schedule: ScheduleRecord,
    approvals: readonly ScheduleApprovalRecord[],
  ) => Promise<void> | void;
  readonly onInvocationCompleted?: (input: {
    readonly schedule: ScheduleRecord;
    readonly invocation: InvocationRecord;
    readonly completedAtMs: number;
  }) => Promise<void> | void;
  readonly onPermissionBlocked?: (input: {
    readonly schedule: ScheduleRecord;
    readonly invocation: InvocationRecord;
    readonly error: string;
  }) => Promise<void> | void;
  readonly executor?: ExecutorIdentity;
  readonly now?: () => number;
  readonly maxOutputExcerptChars?: number;
  readonly stopSignal?: AbortSignal;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isTreeSettled(report: InvocationTreeTeardown): boolean {
  return (
    report.outcome === INVOCATION_TREE_TEARDOWN_OUTCOMES.clean ||
    report.outcome === INVOCATION_TREE_TEARDOWN_OUTCOMES.unsupported
  );
}

function describeSurvivors(report: InvocationTreeTeardown): string {
  return report.survivorPids.map(String).join(", ");
}

function describeUnavailable(report: InvocationTreeTeardown): string {
  return report.error === undefined ? "" : `（${report.error}）`;
}

function describeUnsettled(report: InvocationTreeTeardown): string {
  if (report.outcome === INVOCATION_TREE_TEARDOWN_OUTCOMES.unavailable) {
    return `无法枚举本次运行拉起的进程${describeUnavailable(report)}，拒绝在无法验证进程树已退出时写入结果`;
  }
  return `本次运行拉起的进程在强制终止后仍存活（pid ${describeSurvivors(report)}），拒绝在其仍存活时写入结果`;
}

function describePreflightFailure(report: InvocationTreeTeardown): string {
  if (report.outcome === INVOCATION_TREE_TEARDOWN_OUTCOMES.unavailable) {
    return `无法枚举上一次尝试的残留进程${describeUnavailable(report)}，拒绝在无法验证时运行`;
  }
  return `上一次尝试的残留进程无法终止（pid ${describeSurvivors(report)}），拒绝在其仍存活时再次运行`;
}

export async function executeInvocation(
  options: ExecuteInvocationOptions,
): Promise<ExecuteInvocationResult> {
  const now = options.now ?? Date.now;
  const maxChars = options.maxOutputExcerptChars ?? SCHEDULER_LIMITS.maxOutputExcerptChars;
  const begun = options.store.beginInvocation(
    options.invocationId,
    options.ownershipToken,
    now(),
    options.executor,
  );
  if (begun === undefined) {
    return { kind: EXECUTE_INVOCATION_KINDS.lostClaim, invocationId: options.invocationId };
  }
  const teardown = async (phase: InvocationTreeTeardownPhase): Promise<InvocationTreeTeardown> => {
    let report: InvocationTreeTeardown;
    try {
      report = await options.teardownTree(phase);
    } catch (error) {
      report = {
        outcome: INVOCATION_TREE_TEARDOWN_OUTCOMES.unavailable,
        terminatedPids: [],
        survivorPids: [],
        skippedReusedGroups: [],
        error: errorMessage(error),
      };
    }
    options.onTeardown?.(phase, report);
    const settled = isTreeSettled(report);
    const groups = settled ? [] : (options.trackedGroups?.(report) ?? []);
    options.store.recordInvocationTree({
      id: options.invocationId,
      ownershipToken: options.ownershipToken,
      ...(groups.length > 0 ? { trackedGroups: groups } : {}),
      unsettled: !settled,
      survivorPids: report.survivorPids,
      ...(settled
        ? {}
        : {
            error:
              phase === INVOCATION_TREE_TEARDOWN_PHASES.preflight
                ? describePreflightFailure(report)
                : describeUnsettled(report),
          }),
    });
    return report;
  };
  const preflight = await teardown(INVOCATION_TREE_TEARDOWN_PHASES.preflight);
  if (!isTreeSettled(preflight)) {
    const message = describePreflightFailure(preflight);
    const failure = options.store.failInvocation(
      options.invocationId,
      options.ownershipToken,
      message,
      now(),
    );
    if (failure === INVOCATION_FAILURE_OUTCOMES.treeUnsettled) {
      return {
        kind: EXECUTE_INVOCATION_KINDS.unsettled,
        invocationId: options.invocationId,
        survivorPids: preflight.survivorPids,
        error: message,
      };
    }
    return {
      kind: EXECUTE_INVOCATION_KINDS.failed,
      invocationId: options.invocationId,
      error: message,
      outcome: failure,
    };
  }
  const interruptedBy = (error: string): ExecuteInvocationResult | undefined =>
    options.stopSignal?.aborted === true
      ? { kind: EXECUTE_INVOCATION_KINDS.interrupted, invocationId: options.invocationId, error }
      : undefined;
  const unsettledBy = (report: InvocationTreeTeardown): ExecuteInvocationResult => ({
    kind: EXECUTE_INVOCATION_KINDS.unsettled,
    invocationId: options.invocationId,
    survivorPids: report.survivorPids,
    error: describeUnsettled(report),
  });
  let outcome: ScheduledTurnOutcome;
  try {
    outcome = await options.runTurn(begun.schedule, begun.invocation);
  } catch (error) {
    const message = errorMessage(error);
    const settled = await teardown(INVOCATION_TREE_TEARDOWN_PHASES.settle);
    const interrupted = interruptedBy(message);
    if (interrupted !== undefined) {
      return interrupted;
    }
    if (!isTreeSettled(settled)) {
      return unsettledBy(settled);
    }
    const failure = options.store.failInvocation(
      options.invocationId,
      options.ownershipToken,
      message,
      now(),
    );
    if (failure === INVOCATION_FAILURE_OUTCOMES.treeUnsettled) {
      return unsettledBy(settled);
    }
    return {
      kind: EXECUTE_INVOCATION_KINDS.failed,
      invocationId: options.invocationId,
      error: message,
      outcome: failure,
    };
  }
  const settled = await teardown(INVOCATION_TREE_TEARDOWN_PHASES.settle);
  if (outcome.status === SCHEDULED_TURN_STATUSES.failed) {
    const interrupted = interruptedBy(outcome.error);
    if (interrupted !== undefined) {
      return interrupted;
    }
    if (!isTreeSettled(settled)) {
      return unsettledBy(settled);
    }
    const failure = options.store.failInvocation(
      options.invocationId,
      options.ownershipToken,
      outcome.error,
      now(),
      {
        terminal: outcome.terminal === true,
        ...(outcome.failureKind !== undefined ? { failureKind: outcome.failureKind } : {}),
      },
    );
    if (failure === INVOCATION_FAILURE_OUTCOMES.treeUnsettled) {
      return unsettledBy(settled);
    }
    if (
      outcome.failureKind === "permission_denied" &&
      failure === INVOCATION_FAILURE_OUTCOMES.terminalPaused &&
      options.onPermissionBlocked !== undefined
    ) {
      try {
        await options.onPermissionBlocked({
          schedule: begun.schedule,
          invocation: begun.invocation,
          error: outcome.error,
        });
      } catch {
        /* Best-effort notification must never fail invocation settlement. */
      }
    }
    return {
      kind: EXECUTE_INVOCATION_KINDS.failed,
      invocationId: options.invocationId,
      error: outcome.error,
      outcome: failure,
    };
  }
  if (!isTreeSettled(settled)) {
    return unsettledBy(settled);
  }
  const completedAtMs = now();
  const written = options.store.completeInvocation({
    id: options.invocationId,
    ownershipToken: options.ownershipToken,
    status: outcome.status,
    nowMs: completedAtMs,
    threadId: outcome.threadId,
    ...(outcome.status === SCHEDULED_TURN_STATUSES.needsConfirmation &&
    outcome.threadsDir !== undefined
      ? { threadsDir: outcome.threadsDir }
      : {}),
    outputExcerpt: outcome.output.slice(0, maxChars),
    ...(outcome.status === SCHEDULED_TURN_STATUSES.needsConfirmation
      ? {
          pendingActions: outcome.pendingActions,
          ...(outcome.pendingApprovalActions !== undefined
            ? { pendingApprovalActions: outcome.pendingApprovalActions }
            : {}),
        }
      : {}),
  });
  if (written === COMPLETE_INVOCATION_OUTCOMES.treeUnsettled) {
    return unsettledBy(settled);
  }
  if (written !== COMPLETE_INVOCATION_OUTCOMES.written) {
    return { kind: EXECUTE_INVOCATION_KINDS.lostClaim, invocationId: options.invocationId };
  }
  if (
    outcome.status === SCHEDULED_TURN_STATUSES.needsConfirmation &&
    options.onApprovalsCreated !== undefined
  ) {
    const created = options.store.listApprovalsByInvocation(
      options.invocationId,
      begun.invocation.attempt,
      completedAtMs,
    );
    if (created.length > 0) {
      try {
        await options.onApprovalsCreated(begun.schedule, created);
      } catch {
        /* Best-effort notification must never fail invocation settlement. */
      }
    }
  }
  if (
    outcome.status === SCHEDULED_TURN_STATUSES.completed &&
    options.stopSignal?.aborted !== true &&
    options.onInvocationCompleted !== undefined
  ) {
    const latestSchedule = options.store.getSchedule(begun.schedule.id) ?? begun.schedule;
    const latestInvocation = options.store.getInvocation(options.invocationId) ?? begun.invocation;
    try {
      await options.onInvocationCompleted({
        schedule: latestSchedule,
        invocation: latestInvocation,
        completedAtMs,
      });
    } catch {
      /* Best-effort notification must never fail invocation settlement. */
    }
  }
  return { kind: outcome.status, invocationId: options.invocationId, threadId: outcome.threadId };
}

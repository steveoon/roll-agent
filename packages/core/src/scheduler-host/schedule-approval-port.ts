import type { RollConfig } from "../config/schema.ts";
import type { RuntimeModule } from "../runtime-host/engine-factory.ts";
import { executeScheduledApproval } from "./execute-approval.ts";
import { openScheduleReader, openScheduleStore } from "../cli/commands/schedule-command-utils.ts";
import {
  isApprovalActionable,
  type ScheduleApprovalPort,
  type ScheduleApprovalSummaryCount,
} from "../cli/chat/approval-browser.ts";

export interface CreateScheduleApprovalPortInput {
  readonly config: RollConfig;
  readonly runtime: RuntimeModule;
  readonly now?: () => number;
}

const EMPTY_SUMMARY: ScheduleApprovalSummaryCount = {
  pendingCount: 0,
  uncertainCount: 0,
  previewItems: [],
};

const DEFAULT_APPROVAL_LIST_LIMIT = 50;

export function createScheduleApprovalPort(
  input: CreateScheduleApprovalPortInput,
): ScheduleApprovalPort {
  const now = input.now ?? (() => Date.now());
  return {
    async countActionable(): Promise<ScheduleApprovalSummaryCount> {
      try {
        const reader = openScheduleReader(input.config, input.runtime);
        try {
          const nowMs = now();
          const pendingCount = reader.countPendingApprovals(nowMs);
          const recent = reader.listApprovals({ limit: DEFAULT_APPROVAL_LIST_LIMIT, nowMs });
          const uncertainCount = recent.filter(
            (item) => item.executionStatus === "uncertain",
          ).length;
          if (pendingCount === 0 && uncertainCount === 0) {
            return EMPTY_SUMMARY;
          }
          const previewItems = recent
            .filter((item) => item.decision === "pending" || item.executionStatus === "uncertain")
            .slice(0, 3);
          return { pendingCount, uncertainCount, previewItems };
        } finally {
          reader.close();
        }
      } catch {
        // Best-effort read-only check: never block `roll chat` startup on legacy/unreadable ledgers.
        return EMPTY_SUMMARY;
      }
    },

    async list(options) {
      const reader = openScheduleReader(input.config, input.runtime);
      try {
        const records = reader.listApprovals({
          limit: DEFAULT_APPROVAL_LIST_LIMIT,
          nowMs: now(),
        });
        return options?.includeHistory === true ? records : records.filter(isApprovalActionable);
      } finally {
        reader.close();
      }
    },

    async approve(id, options) {
      const store = openScheduleStore(input.config, input.runtime);
      try {
        store.reconcileStaleRunningApprovals(now());
        return await executeScheduledApproval({
          store,
          runtime: input.runtime,
          approvalId: id,
          ...(options?.skipContinuation !== undefined
            ? { skipContinuation: options.skipContinuation }
            : {}),
          ...(options?.rememberForSchedule !== undefined
            ? { rememberForSchedule: options.rememberForSchedule }
            : {}),
          ...(options?.signal !== undefined ? { stopSignal: options.signal } : {}),
          now,
        });
      } finally {
        store.close();
      }
    },

    async reject(id, note) {
      const store = openScheduleStore(input.config, input.runtime);
      try {
        store.reconcileStaleRunningApprovals(now());
        return store.rejectApproval({
          id,
          ...(note !== undefined ? { note } : {}),
          nowMs: now(),
        });
      } finally {
        store.close();
      }
    },
  };
}

import {
  REJECT_APPROVAL_OUTCOMES,
  SCHEDULE_COMPLETION_NOTIFICATION_MODES,
  SCHEDULE_STATUSES,
  type ScheduleCompletionNotificationMode,
  type ScheduleRecord,
  type ScheduleStore,
} from "@roll-agent/runtime";
import {
  serializeApproval,
  serializeInvocation,
  serializeSchedule,
  type SerializedApproval,
  type SerializedInvocation,
  type ScheduleReaderInstance,
} from "../cli/commands/schedule-command-utils.ts";
import type { SchedulerServiceProbe } from "../cli/commands/schedule-service-utils.ts";
import { cancelScheduledInvocation } from "../scheduler-host/cancel-invocation.ts";
import type { DaemonLiveness } from "../scheduler-host/daemon-record.ts";
import {
  EXECUTE_APPROVAL_OUTCOMES,
  type ExecuteScheduledApprovalResult,
} from "../scheduler-host/execute-approval.ts";
import type {
  MacOsHostPermissions,
  MacOsRequestablePermission,
} from "../scheduler-host/macos-server-host.ts";
import { MACOS_REQUESTABLE_PERMISSIONS } from "../scheduler-host/macos-server-host.ts";
import type { SendTestApprovalNotificationResult } from "../scheduler-host/notifications.ts";
import type { RollUiScheduleController } from "./contracts.ts";

export class RollUiScheduleBusyError extends Error {
  readonly code = "schedule_busy";

  constructor() {
    super("已有一个定时任务操作正在执行，请稍后重试。");
    this.name = "RollUiScheduleBusyError";
  }
}

export class RollUiScheduleRequestError extends Error {
  readonly code = "invalid_request";

  constructor(message: string) {
    super(message);
    this.name = "RollUiScheduleRequestError";
  }
}

export type ScheduleLedger = Pick<
  ScheduleStore,
  | "listSchedules"
  | "listInvocations"
  | "getInvocation"
  | "getSchedule"
  | "listApprovals"
  | "getApproval"
  | "countPendingApprovals"
  | "reconcileStaleRunningApprovals"
  | "rejectApproval"
  | "setScheduleStatus"
  | "setScheduleNotifyOnComplete"
  | "resumeSchedule"
  | "extendSchedule"
  | "finalizeCancellation"
  | "findLiveRun"
  | "nextWakeAtMs"
  | "close"
>;

export interface ScheduleLedgerPort {
  openReader(): Promise<ScheduleReaderInstance>;
  open(): Promise<ScheduleLedger>;
}

export interface ScheduleHostStatus {
  readonly dataDir: string;
  readonly logPath: string;
  readonly daemon: {
    readonly liveness: DaemonLiveness;
    readonly pid?: number;
    readonly startedAt?: string;
    readonly schemaVersion?: number;
    readonly requiresRestart?: boolean;
  };
  readonly service: SchedulerServiceProbe;
  readonly unresolvedPlaceholders: readonly string[];
}

export interface ScheduleHostPort {
  inspect(): Promise<ScheduleHostStatus>;
  installService(): Promise<unknown>;
  restartService(): Promise<unknown>;
  uninstallService(): Promise<unknown>;
  requestPermission?(input: {
    readonly permission: MacOsRequestablePermission;
    readonly openSettings: boolean;
  }): Promise<MacOsHostPermissions | undefined>;
  revealHostApp?(): Promise<{ readonly revealed: boolean; readonly appPath: string }>;
}

export interface RollUiScheduleControllerOptions {
  readonly ledger: ScheduleLedgerPort;
  readonly host: ScheduleHostPort;
  readonly authorityDigestFor: (cwd: string, schedule: ScheduleRecord) => string;
  readonly cancel?: typeof cancelScheduledInvocation;
  readonly approve?: (input: {
    readonly id: string;
    readonly skipContinuation?: boolean;
    readonly rememberForSchedule?: boolean;
  }) => Promise<ExecuteScheduledApprovalResult>;
  readonly testNotification?: () => Promise<SendTestApprovalNotificationResult>;
}

const MAX_ID_LENGTH = 128;
const DEFAULT_RUNS_LIMIT = 20;
const MAX_RUNS_LIMIT = 200;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseId(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ID_LENGTH) {
    throw new RollUiScheduleRequestError(`请求需要合法的 ${label}。`);
  }
  return value;
}

function parseIdRequest(request: unknown, label: string): string {
  if (!isRecord(request)) {
    throw new RollUiScheduleRequestError(`请求需要包含 ${label} 的 JSON 对象。`);
  }
  return parseId(request.id, label);
}

interface ListRunsRequest {
  readonly scheduleId?: string;
  readonly limit: number;
}

function parseRunsRequest(request: unknown): ListRunsRequest {
  if (request === undefined || request === null) {
    return { limit: DEFAULT_RUNS_LIMIT };
  }
  if (!isRecord(request)) {
    throw new RollUiScheduleRequestError("请求参数必须是 JSON 对象。");
  }
  const limit = request.limit ?? DEFAULT_RUNS_LIMIT;
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_RUNS_LIMIT
  ) {
    throw new RollUiScheduleRequestError(`limit 必须是 1..${String(MAX_RUNS_LIMIT)} 的整数。`);
  }
  if (request.scheduleId === undefined) {
    return { limit };
  }
  return { scheduleId: parseId(request.scheduleId, "scheduleId"), limit };
}

interface CancelRequest {
  readonly id: string;
  readonly kill: boolean;
}

function parseCancelRequest(request: unknown): CancelRequest {
  if (!isRecord(request)) {
    throw new RollUiScheduleRequestError("请求需要包含 invocation id 的 JSON 对象。");
  }
  const id = parseId(request.id, "invocation id");
  const kill = request.kill ?? false;
  if (typeof kill !== "boolean") {
    throw new RollUiScheduleRequestError("kill 必须是布尔值。");
  }
  return { id, kill };
}

function parseNotifyOnCompleteRequest(request: unknown): {
  readonly id: string;
  readonly notifyOnComplete: ScheduleCompletionNotificationMode;
} {
  if (!isRecord(request)) {
    throw new RollUiScheduleRequestError("请求需要包含定时任务完成通知参数的 JSON 对象。");
  }
  const id = parseId(request.id, "定时任务 id");
  const mode = request.notifyOnComplete;
  const allowed = Object.values(SCHEDULE_COMPLETION_NOTIFICATION_MODES);
  const matched = typeof mode === "string" ? allowed.find((item) => item === mode) : undefined;
  if (matched === undefined) {
    throw new RollUiScheduleRequestError(`notifyOnComplete 必须是 ${allowed.join("/")}。`);
  }
  return { id, notifyOnComplete: matched };
}

function parseExtendRequest(request: unknown) {
  if (!isRecord(request)) {
    throw new RollUiScheduleRequestError("请求需要包含追加轮数参数的 JSON 对象。");
  }
  const id = parseId(request.id, "定时任务 id");
  const requestId = parseId(request.requestId, "requestId");
  const rounds = request.rounds;
  const expectedMaxRounds = request.expectedMaxRounds;
  if (typeof rounds !== "number" || !Number.isSafeInteger(rounds) || rounds <= 0) {
    throw new RollUiScheduleRequestError("rounds 必须是正安全整数。");
  }
  if (
    typeof expectedMaxRounds !== "number" ||
    !Number.isSafeInteger(expectedMaxRounds) ||
    expectedMaxRounds <= 0
  ) {
    throw new RollUiScheduleRequestError("expectedMaxRounds 必须是正安全整数。");
  }
  if (!Number.isSafeInteger(expectedMaxRounds + rounds)) {
    throw new RollUiScheduleRequestError("追加后的总轮数超出安全整数范围。");
  }
  return { id, requestId, rounds, expectedMaxRounds };
}

interface ListApprovalsRequest {
  readonly scheduleId?: string;
  readonly includeResolved: boolean;
  readonly limit: number;
}

function parseApprovalsRequest(request: unknown): ListApprovalsRequest {
  if (request === undefined || request === null) {
    return { includeResolved: false, limit: 50 };
  }
  if (!isRecord(request)) {
    throw new RollUiScheduleRequestError("请求参数必须是 JSON 对象。");
  }
  const limit = request.limit ?? 50;
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_RUNS_LIMIT
  ) {
    throw new RollUiScheduleRequestError(`limit 必须是 1..${String(MAX_RUNS_LIMIT)} 的整数。`);
  }
  const includeResolved = request.includeResolved ?? false;
  if (typeof includeResolved !== "boolean") {
    throw new RollUiScheduleRequestError("includeResolved 必须是布尔值。");
  }
  if (request.scheduleId === undefined) {
    return { includeResolved, limit };
  }
  return { scheduleId: parseId(request.scheduleId, "scheduleId"), includeResolved, limit };
}

function parseApproveRequest(request: unknown): {
  readonly id: string;
  readonly skipContinuation: boolean;
  readonly rememberForSchedule?: boolean;
} {
  if (!isRecord(request)) {
    throw new RollUiScheduleRequestError("请求需要包含审批 id 的 JSON 对象。");
  }
  const id = parseId(request.id, "审批 id");
  const skipContinuation = request.skipContinuation ?? false;
  if (typeof skipContinuation !== "boolean") {
    throw new RollUiScheduleRequestError("skipContinuation 必须是布尔值。");
  }
  if (request.rememberForSchedule === undefined) {
    return { id, skipContinuation };
  }
  if (typeof request.rememberForSchedule !== "boolean") {
    throw new RollUiScheduleRequestError("rememberForSchedule 必须是布尔值。");
  }
  return { id, skipContinuation, rememberForSchedule: request.rememberForSchedule };
}

function parseRejectRequest(request: unknown): { readonly id: string; readonly reason?: string } {
  if (!isRecord(request)) {
    throw new RollUiScheduleRequestError("请求需要包含审批 id 的 JSON 对象。");
  }
  const id = parseId(request.id, "审批 id");
  if (request.reason === undefined) {
    return { id };
  }
  if (typeof request.reason !== "string" || request.reason.length > 500) {
    throw new RollUiScheduleRequestError("reason 必须是长度不超过 500 的字符串。");
  }
  return { id, reason: request.reason.trim() };
}

function parseRequestPermissionRequest(request: unknown): {
  readonly permission: MacOsRequestablePermission;
  readonly openSettings: boolean;
} {
  if (!isRecord(request)) {
    throw new RollUiScheduleRequestError("请求需要包含权限类型的 JSON 对象。");
  }
  const allowed = Object.values(MACOS_REQUESTABLE_PERMISSIONS);
  const matched =
    typeof request.permission === "string"
      ? allowed.find((item) => item === request.permission)
      : undefined;
  if (matched === undefined) {
    throw new RollUiScheduleRequestError(`permission 必须是 ${allowed.join("/")}。`);
  }
  const openSettings = request.openSettings ?? true;
  if (typeof openSettings !== "boolean") {
    throw new RollUiScheduleRequestError("openSettings 必须是布尔值。");
  }
  return { permission: matched, openSettings };
}

export type SerializedScheduleRun = SerializedInvocation & { readonly scheduleName: string };
export type SerializedScheduleApproval = SerializedApproval;

export function createRollUiScheduleController(
  options: RollUiScheduleControllerOptions,
): RollUiScheduleController {
  const cancel = options.cancel ?? cancelScheduledInvocation;
  let mutating = false;

  const mutate = async <T>(work: () => Promise<T>): Promise<T> => {
    if (mutating) {
      throw new RollUiScheduleBusyError();
    }
    mutating = true;
    try {
      return await work();
    } finally {
      mutating = false;
    }
  };

  const withLedger = async <T>(work: (ledger: ScheduleLedger) => Promise<T> | T): Promise<T> => {
    const ledger = await options.ledger.open();
    try {
      return await work(ledger);
    } finally {
      ledger.close();
    }
  };

  const withReader = async <T>(
    work: (reader: ScheduleReaderInstance) => Promise<T> | T,
  ): Promise<T> => {
    const reader = await options.ledger.openReader();
    try {
      return await work(reader);
    } finally {
      reader.close();
    }
  };

  return {
    getStatus: async () => {
      const host = await options.host.inspect();
      return withReader((ledger) => {
        const schedules = ledger.listSchedules();
        const nextWakeAtMs = ledger.nextWakeAtMs();
        return {
          ...host,
          schedules: {
            total: schedules.length,
            active: schedules.filter((s) => s.status === SCHEDULE_STATUSES.active).length,
            paused: schedules.filter((s) => s.status === SCHEDULE_STATUSES.paused).length,
            completed: schedules.filter((s) => s.status === SCHEDULE_STATUSES.completed).length,
          },
          pendingApprovals: ledger.countPendingApprovals(),
          nextWakeAt: nextWakeAtMs === undefined ? undefined : new Date(nextWakeAtMs).toISOString(),
        };
      });
    },
    listSchedules: () =>
      withReader((ledger) =>
        ledger.listSchedules().map((schedule) => {
          const live = ledger.findLiveRun(schedule.id);
          return {
            ...serializeSchedule(schedule),
            liveRun:
              live === undefined
                ? undefined
                : { id: live.id, status: live.status, mode: live.mode },
          };
        }),
      ),
    listRuns: async (request) => {
      const parsed = parseRunsRequest(request);
      return withReader((ledger) => {
        const schedules = ledger.listSchedules();
        const names = new Map(schedules.map((s) => [s.id, s.name]));
        const withName = (rows: readonly SerializedInvocation[]): SerializedScheduleRun[] =>
          rows.map((row) => ({
            ...row,
            scheduleName: names.get(row.scheduleId) ?? row.scheduleId,
          }));
        if (parsed.scheduleId !== undefined) {
          if (!names.has(parsed.scheduleId)) {
            throw new Error(`定时任务 ${parsed.scheduleId} 不存在；用列表刷新后重试`);
          }
          return withName(
            ledger.listInvocations(parsed.scheduleId, parsed.limit).map(serializeInvocation),
          );
        }
        const merged = schedules.flatMap((schedule) =>
          ledger.listInvocations(schedule.id, parsed.limit).map(serializeInvocation),
        );
        merged.sort((a, b) => b.scheduledFor.localeCompare(a.scheduledFor));
        return withName(merged.slice(0, parsed.limit));
      });
    },
    listApprovals: async (request) => {
      const parsed = parseApprovalsRequest(request);
      return withReader((ledger) => {
        const rows = ledger.listApprovals({
          ...(parsed.scheduleId !== undefined ? { scheduleId: parsed.scheduleId } : {}),
          limit: parsed.limit,
        });
        const filtered = parsed.includeResolved
          ? rows
          : rows.filter(
              (item) =>
                item.decision === "pending" ||
                item.executionStatus === "running" ||
                item.executionStatus === "uncertain" ||
                item.continuationStatus === "running",
            );
        return filtered.map(serializeApproval);
      });
    },
    installService: () => mutate(() => options.host.installService()),
    restartService: () => mutate(() => options.host.restartService()),
    uninstallService: () => mutate(() => options.host.uninstallService()),
    pauseSchedule: async (request) => {
      const id = parseIdRequest(request, "定时任务 id");
      return mutate(() =>
        withLedger((ledger) => {
          if (!ledger.setScheduleStatus(id, SCHEDULE_STATUSES.paused)) {
            throw new Error(`定时任务 ${id} 不存在；刷新列表后重试`);
          }
          return { ok: true as const };
        }),
      );
    },
    resumeSchedule: async (request) => {
      const id = parseIdRequest(request, "定时任务 id");
      return mutate(() =>
        withLedger((ledger) => {
          const schedule = ledger.getSchedule(id);
          if (schedule === undefined) {
            throw new Error(`定时任务 ${id} 不存在；刷新列表后重试`);
          }
          const digest = options.authorityDigestFor(schedule.cwd, schedule);
          if (!ledger.resumeSchedule(schedule.id, digest, Date.now())) {
            throw new Error(`定时任务 ${id} 已被删除；刷新列表后重试`);
          }
          return { ok: true as const, authorityChanged: schedule.authorityDigest !== digest };
        }),
      );
    },
    extendSchedule: async (request) => {
      const parsed = parseExtendRequest(request);
      return mutate(() =>
        withLedger((ledger) => {
          const schedule = ledger.getSchedule(parsed.id);
          if (schedule === undefined) {
            throw new Error(`定时任务 ${parsed.id} 不存在；刷新列表后重试`);
          }
          const digest = options.authorityDigestFor(schedule.cwd, schedule);
          const result = ledger.extendSchedule(
            {
              scheduleId: schedule.id,
              additionalRounds: parsed.rounds,
              expectedMaxRounds: parsed.expectedMaxRounds,
              requestId: parsed.requestId,
              authorityDigest: digest,
            },
            Date.now(),
          );
          return {
            ok: true as const,
            extended: result.extended,
            requestId: parsed.requestId,
            authorityChanged: result.extended && schedule.authorityDigest !== digest,
            schedule: serializeSchedule(result.schedule),
          };
        }),
      );
    },
    setNotifyOnComplete: async (request) => {
      const parsed = parseNotifyOnCompleteRequest(request);
      return mutate(() =>
        withLedger((ledger) => {
          const updated = ledger.setScheduleNotifyOnComplete(
            parsed.id,
            parsed.notifyOnComplete,
            Date.now(),
          );
          if (updated === undefined) {
            throw new Error(`定时任务 ${parsed.id} 不存在；刷新列表后重试`);
          }
          return {
            ok: true as const,
            schedule: serializeSchedule(updated),
          };
        }),
      );
    },
    cancelInvocation: async (request) => {
      const parsed = parseCancelRequest(request);
      return mutate(() =>
        withLedger(async (ledger) => {
          const result = await cancel({
            store: ledger,
            invocationId: parsed.id,
            kill: parsed.kill,
          });
          return {
            ok: true as const,
            killed: result.killed,
            unverifiedDescendants: result.unverifiedDescendants,
            previousStatus: result.previousStatus,
            invocation: serializeInvocation(result.invocation),
          };
        }),
      );
    },
    approveApproval: async (request) => {
      const parsed = parseApproveRequest(request);
      const approve = options.approve;
      if (approve === undefined) {
        throw new Error("当前配置台未配置审批执行处理器");
      }
      return mutate(async () => {
        const result = await approve(parsed);
        if (result.outcome === EXECUTE_APPROVAL_OUTCOMES.notFound) {
          throw new Error(`审批记录 ${parsed.id} 不存在；刷新列表后重试`);
        }
        return {
          ok:
            result.outcome === EXECUTE_APPROVAL_OUTCOMES.completed ||
            result.outcome === EXECUTE_APPROVAL_OUTCOMES.needsConfirmation,
          outcome: result.outcome,
          approval: serializeApproval(result.approval),
          ...(result.followUpApprovals !== undefined
            ? { followUpApprovals: result.followUpApprovals.map(serializeApproval) }
            : {}),
          ...(result.rememberedGrant !== undefined
            ? { rememberedGrant: result.rememberedGrant }
            : {}),
          ...(result.error !== undefined ? { error: result.error } : {}),
        };
      });
    },
    rejectApproval: async (request) => {
      const parsed = parseRejectRequest(request);
      return mutate(() =>
        withLedger((ledger) => {
          const result = ledger.rejectApproval({
            id: parsed.id,
            ...(parsed.reason !== undefined && parsed.reason.length > 0
              ? { note: parsed.reason }
              : {}),
          });
          if (result.outcome === REJECT_APPROVAL_OUTCOMES.notFound) {
            throw new Error(`审批记录 ${parsed.id} 不存在；刷新列表后重试`);
          }
          return {
            ok: result.outcome === REJECT_APPROVAL_OUTCOMES.rejected,
            outcome: result.outcome,
            approval: serializeApproval(result.record),
          };
        }),
      );
    },
    testNotification: async () => {
      const runTest = options.testNotification;
      if (runTest === undefined) {
        throw new Error("当前配置台未配置通知测试处理器");
      }
      return mutate(() => runTest());
    },
    requestPermission: async (request) => {
      const parsed = parseRequestPermissionRequest(request);
      const requestPerm = options.host.requestPermission;
      if (requestPerm === undefined) {
        throw new Error("当前平台或配置台不支持系统权限引导");
      }
      return mutate(async () => {
        const hostPermissions = await requestPerm(parsed);
        return {
          ok: true as const,
          permission: parsed.permission,
          ...(hostPermissions !== undefined ? { hostPermissions } : {}),
        };
      });
    },
    revealHostApp: async () => {
      const reveal = options.host.revealHostApp;
      if (reveal === undefined) {
        throw new Error("当前平台或配置台不支持在访达中定位 Roll Server");
      }
      return mutate(async () => {
        const result = await reveal();
        return {
          ok: result.revealed,
          revealed: result.revealed,
          appPath: result.appPath,
        };
      });
    },
  };
}

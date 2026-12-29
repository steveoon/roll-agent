import { randomBytes } from "node:crypto";
import type { RuntimeConfigContext } from "../config/runtime-context.ts";
import {
  type ScheduleHostContext,
  SCHEDULE_TOOL_ERROR_CODES,
  type ScheduleToolError,
  type ScheduleReadinessWarning,
  type ScheduleExecutionReadiness,
  type ScheduleToolScheduleView,
  type ScheduleToolListItem,
  type ScheduleToolPort,
} from "@roll-agent/runtime/host-contracts";
import {
  decodeScheduleHostContext,
  encodeScheduleHostContext,
  loadScheduleConfig,
  scheduleConfigRevision,
} from "./config-context.ts";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  SCHEDULER_LIMITS,
  SCHEDULER_SCHEMA_VERSION,
  ScheduleStore,
  ScheduleStoreError,
  ScheduleTriggerError,
  createScheduleTrigger,
  computeFirstRunAtMs,
  describeTrigger,
  formatDuration,
  normalizeScheduleToolGrants,
  parseMaxRunText,
  readScheduleLedger,
  type ScheduleRecord,
} from "@roll-agent/runtime";
import { auditScheduledServicePlaceholders } from "../config/placeholder-audit.ts";
import { computeAuthorityDigest } from "./authority.ts";
import {
  DAEMON_LIVENESS,
  inspectDaemon,
  assertCompatibleSchedulerDaemon,
} from "./daemon-record.ts";
import { probeExecutorLiveness } from "./executor-liveness.ts";
import { probeInvocationTreeSettled, trackedGroupsFromPersisted } from "./invocation-tree.ts";
import { describeScheduleRounds } from "./schedule-rounds.ts";
import {
  MACOS_ACCESSIBILITY_STATES,
  MACOS_SCREEN_RECORDING_STATES,
  probeMacOsHostPermissions,
} from "./macos-server-host.ts";
import { createSchedulerPaths } from "./paths.ts";
import {
  SCHEDULER_SERVICE_STATE_PHASES,
  inspectSchedulerServiceState,
  schedulerServiceStatePath,
} from "./service-state.ts";

export { SCHEDULE_TOOL_ERROR_CODES } from "@roll-agent/runtime/host-contracts";
export type {
  ScheduleToolError,
  ScheduleReadinessWarning,
  ScheduleExecutionReadiness,
  ScheduleToolCreateRequest,
  ScheduleCreateAdmission,
  ScheduleToolScheduleView,
  ScheduleToolCreateOutcome,
  ScheduleToolListQuery,
  ScheduleToolListItem,
  ScheduleToolListOutcome,
  ScheduleToolExtendRequest,
  ScheduleExtendAdmission,
  ScheduleToolExtendOutcome,
  ScheduleToolPort,
} from "@roll-agent/runtime/host-contracts";

export const SCHEDULE_LIST_DEFAULT_LIMIT = 50;
export const SCHEDULE_LIST_MAX_LIMIT = 100;
export const SCHEDULE_PROMPT_EXCERPT_CHARS = 200;

function toolError(code: string, message: string): ScheduleToolError {
  return { ok: false, code, message };
}

function fromKnownError(error: unknown): ScheduleToolError {
  if (error instanceof ScheduleStoreError || error instanceof ScheduleTriggerError) {
    return toolError(error.code, error.message);
  }
  return toolError(
    SCHEDULE_TOOL_ERROR_CODES.configError,
    error instanceof Error ? error.message : String(error),
  );
}

function canonicalizeCwd(
  requested: string | undefined,
  sessionCwd: string,
): string | ScheduleToolError {
  const base = isAbsolute(sessionCwd) ? sessionCwd : resolve(sessionCwd);
  const target =
    requested === undefined || requested.length === 0 ? base : resolve(base, requested);
  try {
    const real = realpathSync(target);
    if (!statSync(real).isDirectory()) {
      return toolError(SCHEDULE_TOOL_ERROR_CODES.invalidInput, `cwd 不是目录：${target}`);
    }
    return real;
  } catch {
    return toolError(SCHEDULE_TOOL_ERROR_CODES.invalidInput, `cwd 不存在或不可访问：${target}`);
  }
}

function probeUnresolvedPlaceholders(
  configCwd: string,
  secretsPath: string | undefined,
  hostContext?: ScheduleHostContext,
): ScheduleReadinessWarning | undefined {
  const audit = auditScheduledServicePlaceholders({
    loadOptions:
      hostContext === undefined ? { cwd: configCwd } : decodeScheduleHostContext(hostContext),
    ...(secretsPath === undefined ? {} : { secretsPath }),
  });
  if (audit === undefined || audit.unresolved.length === 0) {
    return undefined;
  }
  const names = audit.unresolved.map((item) => `\${${item.name}}`).join("、");
  return {
    code: "unresolved-placeholders",
    message: `配置占位符 ${names} 在调度服务环境下无法解析（调度服务不会加载交互 shell 的环境变量），任务运行时会因此失败；把值写入 ~/.roll-agent/secrets.env（chmod 600）或运行 roll doctor 查看详情`,
  };
}

function probeReadiness(
  dataDir: string,
  serviceStatePath: string,
  configCwd: string,
  secretsPath: string | undefined,
  hostContext?: ScheduleHostContext,
): ScheduleExecutionReadiness {
  const paths = createSchedulerPaths(dataDir);
  const daemon = inspectDaemon(paths.daemonRecordPath);
  const daemonRunning = daemon.liveness === DAEMON_LIVENESS.running;
  const daemonCompatible = daemon.record?.schedulerSchemaVersion === SCHEDULER_SCHEMA_VERSION;
  const inspection = inspectSchedulerServiceState(serviceStatePath);
  const serviceInstalled =
    inspection.status === "valid" &&
    inspection.state.phase === SCHEDULER_SERVICE_STATE_PHASES.installed;
  const installedDataDir = inspection.status === "valid" ? inspection.state.dataDir : undefined;
  const dataDirMatches = installedDataDir === undefined || installedDataDir === paths.dataDir;
  const warnings: ScheduleReadinessWarning[] = [];
  if (daemonRunning && !daemonCompatible) {
    warnings.push({
      code: "daemon-version-mismatch",
      message: "正在运行的 scheduler daemon 不支持当前账本版本，请先重启调度服务",
    });
  }
  if (!serviceInstalled) {
    warnings.push({
      code: "service-not-installed",
      message: daemonRunning
        ? daemonCompatible
          ? "daemon 正在前台运行，任务当前可以触发；但调度服务未安装，注销或重启电脑后不会自动恢复"
          : "旧版 daemon 正在运行，需重启为当前版本；调度服务尚未安装，重启电脑后不会自动恢复"
        : "尚未安装调度服务且 daemon 未运行：任务已登记但不会自动执行；请在 roll ui 的定时任务面板或用 roll schedule service install 安装",
    });
  } else if (!daemonRunning) {
    warnings.push({
      code: "daemon-not-running",
      message: "已安装调度服务但 daemon 未运行；用 roll schedule service status 查看原因",
    });
  }
  if (serviceInstalled && !dataDirMatches) {
    warnings.push({
      code: "data-dir-mismatch",
      message: `已安装的调度服务固定在数据目录 ${installedDataDir ?? ""}，与当前配置 ${paths.dataDir} 不一致；该任务不会被现有服务执行`,
    });
  }
  if (
    process.platform === "darwin" &&
    serviceInstalled &&
    inspection.status === "valid" &&
    inspection.state.binary?.hostAppPath === undefined
  ) {
    warnings.push({
      code: "legacy-node-host",
      message:
        "当前调度服务仍直接运行在裸 node 下（macOS 系统权限归属不稳定）；运行 roll schedule service restart 升级为 Roll Server.app 托管，再运行 roll schedule setup 完成一次权限配置",
    });
  }
  const placeholderWarning = probeUnresolvedPlaceholders(configCwd, secretsPath, hostContext);
  if (placeholderWarning !== undefined) {
    warnings.push(placeholderWarning);
  }
  return {
    daemonRunning,
    serviceInstalled,
    automaticRunsReady: serviceInstalled && daemonRunning && daemonCompatible && dataDirMatches,
    warnings,
  };
}

async function probeMacOsReadinessWarnings(
  dataDir: string,
  serviceStatePath: string,
): Promise<readonly ScheduleReadinessWarning[]> {
  if (process.platform !== "darwin") {
    return [];
  }
  const inspection = inspectSchedulerServiceState(serviceStatePath);
  const serviceInstalled =
    inspection.status === "valid" &&
    inspection.state.phase === SCHEDULER_SERVICE_STATE_PHASES.installed;
  if (!serviceInstalled || inspection.state.binary?.hostAppPath === undefined) {
    return [];
  }
  const paths = createSchedulerPaths(dataDir);
  const perms = await probeMacOsHostPermissions({
    controlSocketPath: paths.controlSocketPath,
    installedAppExecutablePath: inspection.state.binary.hostAppPath,
    allowStandaloneFallback: false,
    timeoutMs: 1_500,
  });
  if (perms === undefined || perms.source === "unavailable" || perms.readyForDesktopAutomation) {
    return [];
  }
  const issues: string[] = [];
  if (perms.accessibility === MACOS_ACCESSIBILITY_STATES.partial) {
    issues.push("辅助功能目前仅授权了部分 App（需改为允许 Roll Server 控制整台 Mac 和所有 App）");
  } else if (perms.accessibility !== MACOS_ACCESSIBILITY_STATES.full) {
    issues.push("缺少 Roll Server 完整辅助功能权限");
  }
  if (perms.screenRecording !== MACOS_SCREEN_RECORDING_STATES.granted) {
    issues.push("缺少 Roll Server 录屏与系统录音权限");
  }
  if (issues.length === 0) {
    return [];
  }
  return [
    {
      code: "macos-permissions-incomplete",
      message: `后台 Roll Server 权限未完备（${issues.join("；")}）；若本任务涉及桌面/如意操作，请运行 roll schedule setup 或在 roll ui「定时任务管理」完成一次授权`,
    },
  ];
}

function mergeReadinessWarnings(
  readiness: ScheduleExecutionReadiness,
  extra: readonly ScheduleReadinessWarning[],
): ScheduleExecutionReadiness {
  if (extra.length === 0) {
    return readiness;
  }
  const existingCodes = new Set(readiness.warnings.map((w) => w.code));
  const merged = [...readiness.warnings, ...extra.filter((w) => !existingCodes.has(w.code))];
  return { ...readiness, warnings: merged };
}

function toScheduleView(record: ScheduleRecord): ScheduleToolScheduleView {
  return {
    id: record.id,
    name: record.name,
    prompt: record.prompt,
    cwd: record.cwd,
    status: record.status,
    rounds: { max: record.maxRounds ?? null, started: record.roundsStarted },
    roundsDisplay: describeScheduleRounds(record),
    notifyOnComplete: record.notifyOnComplete,
    ...(record.toolGrants === undefined ? {} : { toolGrants: record.toolGrants }),
    trigger: {
      ...(record.trigger.kind === "interval" ? { everyMs: record.trigger.everyMs } : {}),
      display: describeTrigger(record.trigger),
      spec: record.trigger,
    },
    maxRun: {
      explicit: record.maxRunMs !== undefined,
      effectiveMs: record.maxRunMs ?? SCHEDULER_LIMITS.maxRunMs,
      display: formatDuration(record.maxRunMs ?? SCHEDULER_LIMITS.maxRunMs),
    },
    nextRunAt:
      record.nextRunAtMs === undefined ? undefined : new Date(record.nextRunAtMs).toISOString(),
    createdAt: new Date(record.createdAtMs).toISOString(),
  };
}

function toListItem(record: ScheduleRecord): ScheduleToolListItem {
  const excerpt =
    record.prompt.length > SCHEDULE_PROMPT_EXCERPT_CHARS
      ? `${record.prompt.slice(0, SCHEDULE_PROMPT_EXCERPT_CHARS)}…`
      : record.prompt;
  return {
    id: record.id,
    name: record.name,
    status: record.status,
    rounds: { max: record.maxRounds ?? null, started: record.roundsStarted },
    roundsDisplay: describeScheduleRounds(record),
    notifyOnComplete: record.notifyOnComplete,
    ...(record.toolGrants === undefined ? {} : { toolGrants: record.toolGrants }),
    trigger: describeTrigger(record.trigger),
    timeZone:
      record.trigger.kind === "calendar"
        ? record.trigger.calendar.timeZone
        : record.trigger.timeZone,
    cwd: record.cwd,
    promptExcerpt: excerpt,
    maxRun: formatDuration(record.maxRunMs ?? SCHEDULER_LIMITS.maxRunMs),
    nextRunAt:
      record.nextRunAtMs === undefined ? undefined : new Date(record.nextRunAtMs).toISOString(),
    lastRunAt:
      record.lastRunAtMs === undefined ? undefined : new Date(record.lastRunAtMs).toISOString(),
    lastError: record.lastError,
  };
}

interface ScheduleLedgerContext {
  readonly dataDir: string;
  readonly maxSchedules: number;
}

function resolveLedgerContext(
  sessionCwd: string,
  hostContext?: ScheduleHostContext,
): ScheduleLedgerContext {
  const { config } = loadScheduleConfig({
    cwd: sessionCwd,
    ...(hostContext === undefined ? {} : { hostContext }),
  });
  return {
    dataDir: createSchedulerPaths(config.scheduler.dataDir).dataDir,
    maxSchedules: config.scheduler.maxSchedules,
  };
}

function resolveAuthorityDigest(taskCwd: string, hostContext?: ScheduleHostContext): string {
  return computeAuthorityDigest(
    loadScheduleConfig({ cwd: taskCwd, ...(hostContext === undefined ? {} : { hostContext }) })
      .config,
  );
}

export interface ScheduleToolBindingOptions {
  readonly configContext?: RuntimeConfigContext;
  readonly serviceStatePath?: string;
  readonly secretsPath?: string;
}

export function createScheduleToolBinding(
  options: ScheduleToolBindingOptions = {},
): ScheduleToolPort {
  const serviceStatePath = options.serviceStatePath ?? schedulerServiceStatePath();
  const hostContext =
    options.configContext === undefined
      ? undefined
      : encodeScheduleHostContext(options.configContext);
  const revisionKey = randomBytes(32);
  const revision = (cwd: string, context: ScheduleHostContext) =>
    scheduleConfigRevision(cwd, context, revisionKey);
  return {
    captureExtend: (request, sessionCwd) => {
      if (
        !Number.isSafeInteger(request.rounds) ||
        request.rounds < 1 ||
        !Number.isSafeInteger(request.expectedMaxRounds) ||
        request.expectedMaxRounds < 1 ||
        !Number.isSafeInteger(request.rounds + request.expectedMaxRounds) ||
        request.requestId.length < 1 ||
        request.requestId.length > 128
      ) {
        return toolError(
          SCHEDULE_TOOL_ERROR_CODES.invalidInput,
          "追加轮数和原额度必须为正安全整数且总额度不能溢出；requestId 长度为 1..128",
        );
      }
      try {
        const ledger = resolveLedgerContext(sessionCwd, hostContext);
        const snapshot = readScheduleLedger(ledger.dataDir);
        if (snapshot.status === "migration-required") {
          return toolError(
            SCHEDULE_TOOL_ERROR_CODES.migrationRequired,
            "定时任务账本需要迁移，请先在终端运行 roll schedule list",
          );
        }
        const schedule = snapshot.schedules.find((record) => record.id === request.scheduleId);
        if (schedule === undefined) {
          return toolError(SCHEDULE_TOOL_ERROR_CODES.invalidInput, "定时任务不存在");
        }
        if (schedule.maxRounds === undefined) {
          return toolError(SCHEDULE_TOOL_ERROR_CODES.invalidInput, "不限轮数的任务不能追加轮数");
        }
        const cwd = canonicalizeCwd(schedule.cwd, sessionCwd);
        if (typeof cwd !== "string" || cwd !== schedule.cwd) {
          return toolError(SCHEDULE_TOOL_ERROR_CODES.admissionStale, "任务工作目录已变化或不可用");
        }
        return {
          ok: true,
          request: { ...request },
          sessionCwd,
          dataDir: ledger.dataDir,
          authorityDigest: resolveAuthorityDigest(schedule.cwd, schedule.hostContext),
          ...(schedule.hostContext === undefined
            ? {}
            : { hostContextRevision: revision(schedule.cwd, schedule.hostContext) }),
          schedule,
        };
      } catch (error) {
        return fromKnownError(error);
      }
    },
    extend: async (admission) => {
      try {
        const ledger = resolveLedgerContext(admission.sessionCwd, hostContext);
        const cwd = canonicalizeCwd(admission.schedule.cwd, admission.sessionCwd);
        if (
          ledger.dataDir !== admission.dataDir ||
          typeof cwd !== "string" ||
          cwd !== admission.schedule.cwd ||
          resolveAuthorityDigest(cwd, admission.schedule.hostContext) !==
            admission.authorityDigest ||
          (admission.schedule.hostContext !== undefined &&
            revision(cwd, admission.schedule.hostContext) !== admission.hostContextRevision)
        ) {
          return toolError(
            SCHEDULE_TOOL_ERROR_CODES.admissionStale,
            "调度账本、工作目录或权限边界在确认期间发生变化，请重新发起确认",
          );
        }
        assertCompatibleSchedulerDaemon(
          createSchedulerPaths(ledger.dataDir).daemonRecordPath,
          SCHEDULER_SCHEMA_VERSION,
        );
        const store = new ScheduleStore(ledger.dataDir, {
          maxSchedules: ledger.maxSchedules,
          executorLiveness: probeExecutorLiveness,
          treeLiveness: (record) =>
            probeInvocationTreeSettled({
              invocationId: record.id,
              selfPid: 0,
              trackedGroups: trackedGroupsFromPersisted(record.treeTrackedGroups),
              ...(record.executor === undefined
                ? {}
                : { previousExecutorPid: record.executor.pid }),
            }),
        });
        try {
          const current = store.getSchedule(admission.request.scheduleId);
          const captured = admission.schedule;
          if (
            current === undefined ||
            current.id !== captured.id ||
            current.name !== captured.name ||
            current.prompt !== captured.prompt ||
            current.cwd !== captured.cwd ||
            current.hostContext !== captured.hostContext ||
            JSON.stringify(current.trigger) !== JSON.stringify(captured.trigger) ||
            current.maxRunMs !== captured.maxRunMs ||
            current.createdAtMs !== captured.createdAtMs
          ) {
            return toolError(
              SCHEDULE_TOOL_ERROR_CODES.admissionStale,
              "任务定义在确认期间发生变化，请重新发起确认",
            );
          }
          const result = store.extendSchedule({
            scheduleId: admission.request.scheduleId,
            additionalRounds: admission.request.rounds,
            expectedMaxRounds: admission.request.expectedMaxRounds,
            requestId: admission.request.requestId,
            authorityDigest: admission.authorityDigest,
          });
          return {
            ok: true,
            extended: result.extended,
            requestId: admission.request.requestId,
            schedule: toScheduleView(result.schedule),
            readiness: probeReadiness(
              ledger.dataDir,
              serviceStatePath,
              cwd,
              options.secretsPath,
              admission.schedule.hostContext,
            ),
          };
        } finally {
          store.close();
        }
      } catch (error) {
        return fromKnownError(error);
      }
    },
    captureCreate: (request, sessionCwd) => {
      const cwd = canonicalizeCwd(request.cwd, sessionCwd);
      if (typeof cwd !== "string") {
        return cwd;
      }
      try {
        if (
          request.rounds !== undefined &&
          (!Number.isSafeInteger(request.rounds) || request.rounds < 1)
        ) {
          return toolError(SCHEDULE_TOOL_ERROR_CODES.invalidInput, "rounds 必须是正安全整数");
        }
        const nowMs = Date.now();
        const trigger = createScheduleTrigger(
          {
            ...(request.every === undefined ? {} : { every: request.every }),
            ...(request.calendar === undefined ? {} : { calendar: request.calendar }),
            ...(request.startAt === undefined ? {} : { startAt: request.startAt }),
          },
          nowMs,
        );
        const maxRunMs =
          request.maxRun === undefined || request.maxRun.length === 0
            ? undefined
            : parseMaxRunText(request.maxRun);
        let normalizedToolGrants;
        if (request.toolGrants !== undefined) {
          try {
            normalizedToolGrants = normalizeScheduleToolGrants(request.toolGrants);
          } catch (error) {
            return toolError(
              SCHEDULE_TOOL_ERROR_CODES.invalidInput,
              `toolGrants 不合法：${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        const ledger = resolveLedgerContext(sessionCwd, hostContext);
        assertCompatibleSchedulerDaemon(
          createSchedulerPaths(ledger.dataDir).daemonRecordPath,
          SCHEDULER_SCHEMA_VERSION,
        );
        return {
          ok: true,
          name: request.name,
          prompt: request.prompt,
          cwd,
          sessionCwd,
          everyMs: trigger.kind === "interval" ? trigger.everyMs : undefined,
          trigger,
          everyDisplay: describeTrigger(trigger),
          maxRunMs,
          maxRounds: request.rounds,
          ...(request.notifyOnComplete === undefined
            ? {}
            : { notifyOnComplete: request.notifyOnComplete }),
          ...(normalizedToolGrants === undefined ? {} : { toolGrants: normalizedToolGrants }),
          maxRunDisplay: formatDuration(maxRunMs ?? SCHEDULER_LIMITS.maxRunMs),
          dataDir: ledger.dataDir,
          authorityDigest: resolveAuthorityDigest(cwd, hostContext),
          ...(hostContext === undefined
            ? {}
            : { hostContext, hostContextRevision: revision(cwd, hostContext) }),
          firstRunAt: new Date(computeFirstRunAtMs(trigger, nowMs)).toISOString(),
          readiness: probeReadiness(
            ledger.dataDir,
            serviceStatePath,
            cwd,
            options.secretsPath,
            hostContext,
          ),
        };
      } catch (error) {
        return fromKnownError(error);
      }
    },
    create: async (admission) => {
      let ledger: ScheduleLedgerContext;
      try {
        if (
          (admission.trigger.kind === "calendar" || admission.trigger.startAtMs !== undefined) &&
          Date.parse(admission.firstRunAt) <= Date.now()
        ) {
          return toolError(
            SCHEDULE_TOOL_ERROR_CODES.admissionStale,
            "首次运行时间在确认期间已过，请按新的时间重新确认",
          );
        }
        const cwd = canonicalizeCwd(admission.cwd, admission.cwd);
        if (typeof cwd !== "string" || cwd !== admission.cwd) {
          return toolError(
            SCHEDULE_TOOL_ERROR_CODES.admissionStale,
            "任务工作目录在确认期间发生变化，已放弃创建；请重新发起",
          );
        }
        ledger = resolveLedgerContext(admission.sessionCwd, hostContext);
        if (
          ledger.dataDir !== admission.dataDir ||
          resolveAuthorityDigest(admission.cwd, hostContext) !== admission.authorityDigest ||
          admission.hostContext !== hostContext ||
          (hostContext !== undefined &&
            revision(admission.cwd, hostContext) !== admission.hostContextRevision)
        ) {
          return toolError(
            SCHEDULE_TOOL_ERROR_CODES.admissionStale,
            "调度配置或权限边界在确认期间发生变化，已放弃创建；请重新发起以按当前配置确认",
          );
        }
      } catch (error) {
        return fromKnownError(error);
      }
      try {
        assertCompatibleSchedulerDaemon(
          createSchedulerPaths(ledger.dataDir).daemonRecordPath,
          SCHEDULER_SCHEMA_VERSION,
        );
      } catch (error) {
        return fromKnownError(error);
      }
      const store = new ScheduleStore(ledger.dataDir, {
        maxSchedules: ledger.maxSchedules,
        executorLiveness: probeExecutorLiveness,
        treeLiveness: (record) =>
          probeInvocationTreeSettled({
            invocationId: record.id,
            selfPid: 0,
            trackedGroups: [],
            ...(record.executor !== undefined ? { previousExecutorPid: record.executor.pid } : {}),
          }),
      });
      try {
        const result = store.createScheduleIdempotent({
          name: admission.name,
          prompt: admission.prompt,
          cwd: admission.cwd,
          ...(hostContext === undefined ? {} : { hostContext }),
          trigger: admission.trigger,
          ...(admission.trigger.kind === "calendar" || admission.trigger.startAtMs !== undefined
            ? { expectedFirstRunAtMs: Date.parse(admission.firstRunAt) }
            : {}),
          authorityDigest: admission.authorityDigest,
          ...(admission.maxRounds === undefined ? {} : { maxRounds: admission.maxRounds }),
          ...(admission.maxRunMs !== undefined ? { maxRunMs: admission.maxRunMs } : {}),
          ...(admission.notifyOnComplete === undefined
            ? {}
            : { notifyOnComplete: admission.notifyOnComplete }),
          ...(admission.toolGrants === undefined ? {} : { toolGrants: admission.toolGrants }),
        });
        const readiness = mergeReadinessWarnings(
          probeReadiness(
            ledger.dataDir,
            serviceStatePath,
            admission.cwd,
            options.secretsPath,
            hostContext,
          ),
          await probeMacOsReadinessWarnings(ledger.dataDir, serviceStatePath),
        );
        return {
          ok: true,
          created: result.created,
          reauthorized: result.reauthorized,
          schedule: toScheduleView(result.schedule),
          readiness,
        };
      } catch (error) {
        return fromKnownError(error);
      } finally {
        store.close();
      }
    },
    list: async (query, sessionCwd) => {
      let dataDir: string;
      try {
        const { config } = loadScheduleConfig({
          cwd: sessionCwd,
          ...(hostContext === undefined ? {} : { hostContext }),
        });
        dataDir = createSchedulerPaths(config.scheduler.dataDir).dataDir;
      } catch (error) {
        return fromKnownError(error);
      }
      let ledger: ReturnType<typeof readScheduleLedger>;
      try {
        ledger = readScheduleLedger(dataDir);
      } catch (error) {
        return fromKnownError(error);
      }
      if (ledger.status === "migration-required") {
        return toolError(
          SCHEDULE_TOOL_ERROR_CODES.migrationRequired,
          `定时任务账本 schema 版本 ${String(ledger.schemaVersion)} 与当前 roll 不一致；请先在终端运行任一 roll schedule 命令完成迁移`,
        );
      }
      const status = query.status ?? "all";
      const filtered =
        status === "all"
          ? ledger.schedules
          : ledger.schedules.filter((schedule) => schedule.status === status);
      const offset = Math.max(0, Math.trunc(query.offset ?? 0));
      const limit = Math.min(
        SCHEDULE_LIST_MAX_LIMIT,
        Math.max(1, Math.trunc(query.limit ?? SCHEDULE_LIST_DEFAULT_LIMIT)),
      );
      const page = filtered.slice(offset, offset + limit);
      return {
        ok: true,
        total: filtered.length,
        offset,
        hasMore: offset + page.length < filtered.length,
        schedules: page.map(toListItem),
        readiness: mergeReadinessWarnings(
          probeReadiness(dataDir, serviceStatePath, sessionCwd, options.secretsPath, hostContext),
          await probeMacOsReadinessWarnings(dataDir, serviceStatePath),
        ),
      };
    },
    probeReadinessWarnings: (dataDir) => probeMacOsReadinessWarnings(dataDir, serviceStatePath),
  };
}

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { defineCommand } from "citty";
import { loadConfig } from "../../config/loader.ts";
import {
  schedulerConfigSchema,
  schedulerRetentionConfigSchema,
  type RollConfig,
} from "../../config/schema.ts";
import { createBundledRollInvocation } from "../../companion-host/invocation.ts";
import { FileCompanionLogger } from "../../companion-host/logger.ts";
import {
  AgentLifecycleBusyError,
  acquireAgentLifecycleLock,
} from "../../registry/process-manager.ts";
import { SchedulerDaemon, stopReasonFor } from "../../scheduler-host/daemon.ts";
import {
  createDaemonRecord,
  createDaemonWorkerId,
  removeDaemonRecord,
  writeDaemonRecord,
} from "../../scheduler-host/daemon-record.ts";
import { terminateExecutor } from "../../scheduler-host/executor-liveness.ts";
import { SCHEDULER_DAEMON_LOCK_NAME, createSchedulerPaths } from "../../scheduler-host/paths.ts";
import {
  THREAD_COMPACTION_MODES,
  pruneScheduledThreads,
} from "../../scheduler-host/prune-scheduled-threads.ts";
import {
  admitSchedulerDaemonStart,
  createSchedulerClaimDue,
} from "../../scheduler-host/scheduler-admission.ts";
import { createInvocationSpawner } from "../../scheduler-host/spawn-invocation.ts";
import { installStopSignals } from "../../scheduler-host/stop-signals.ts";
import { log } from "../utils/output.ts";
import { loadRuntime, openScheduleStore, runScheduleCommand } from "./schedule-command-utils.ts";

const DAY_MS = 86_400_000;

function parsePositiveIntegerFlag(
  flagName: string,
  rangeLabel: string,
  value: string | undefined,
  validate: (
    candidate: number,
  ) => { readonly success: true; readonly data: number } | { readonly success: false },
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  const checked = validate(parsed);
  if (!checked.success || String(parsed) !== value.trim()) {
    throw new Error(`${flagName} 必须是 ${rangeLabel} 的整数（收到 ${value}）`);
  }
  return checked.data;
}

export function parseMaxConcurrentRuns(value: string | undefined): number | undefined {
  return parsePositiveIntegerFlag("--max-concurrent-runs", "1..8", value, (candidate) =>
    schedulerConfigSchema.shape.maxConcurrentRuns.safeParse(candidate),
  );
}

export function parseRetentionMaxAgeDays(value: string | undefined): number | undefined {
  return parsePositiveIntegerFlag("--retention-max-age-days", "1..3650", value, (candidate) =>
    schedulerRetentionConfigSchema.shape.maxAgeDays.safeParse(candidate),
  );
}

export function parseRetentionMaxThreadsPerSchedule(value: string | undefined): number | undefined {
  return parsePositiveIntegerFlag(
    "--retention-max-threads-per-schedule",
    "1..10000",
    value,
    (candidate) => schedulerRetentionConfigSchema.shape.maxThreadsPerSchedule.safeParse(candidate),
  );
}

export interface ResolvedDaemonRetention {
  readonly maxAgeMs: number;
  readonly maxPerSchedule: number;
  readonly extraThreadsDirs: readonly string[];
}

export function createDaemonRetentionResolver(options: {
  readonly explicitMaxAgeDays?: number | undefined;
  readonly explicitMaxThreadsPerSchedule?: number | undefined;
  readonly serviceManaged: boolean;
  readonly initialConfig?: RollConfig | undefined;
  readonly defaultThreadsDir: string;
  readonly readConfig?: (() => RollConfig) | undefined;
  readonly onError: (message: string) => void;
}): () => ResolvedDaemonRetention | undefined {
  const toResolved = (activeConfig?: RollConfig): ResolvedDaemonRetention | undefined => {
    const maxAgeDays = options.explicitMaxAgeDays ?? activeConfig?.scheduler.retention.maxAgeDays;
    const maxPerSchedule =
      options.explicitMaxThreadsPerSchedule ??
      activeConfig?.scheduler.retention.maxThreadsPerSchedule;
    if (maxAgeDays === undefined || maxPerSchedule === undefined) {
      return undefined;
    }
    return {
      maxAgeMs: maxAgeDays * DAY_MS,
      maxPerSchedule,
      extraThreadsDirs:
        activeConfig === undefined
          ? [options.defaultThreadsDir]
          : [activeConfig.runtime.threadsDir, options.defaultThreadsDir],
    };
  };

  // CLI 显式固化了完整的 retention 参数，或前台启动已取得 initialConfig 快照：直接锁定，运行期不重读配置
  const startupPinned = toResolved(options.initialConfig);
  if (startupPinned !== undefined) {
    return () => startupPinned;
  }

  if (options.serviceManaged) {
    let loggedUnpinnedService = false;
    return () => {
      if (!loggedUnpinnedService) {
        loggedUnpinnedService = true;
        options.onError(
          "当前用户服务由旧版定义启动，未固化 scheduler.retention 配置，已跳过自动保留清理；请在配置目录运行 roll schedule service restart（或 service install）刷新服务定义",
        );
      }
      return undefined;
    };
  }

  // 前台显式传了 --data-dir 与 --max-concurrent-runs 但未传 --retention-*：首次读取成功后即锁定快照
  const readConfig = options.readConfig ?? (() => loadConfig().config);
  let lockedSnapshot: ResolvedDaemonRetention | undefined;
  let retentionConfigErrorLogged = false;
  return () => {
    if (lockedSnapshot !== undefined) {
      return lockedSnapshot;
    }
    try {
      lockedSnapshot = toResolved(readConfig());
      retentionConfigErrorLogged = false;
      return lockedSnapshot;
    } catch (error) {
      if (!retentionConfigErrorLogged) {
        retentionConfigErrorLogged = true;
        const reason = error instanceof Error ? error.message : String(error);
        options.onError(
          `读取定时任务保留配置失败，已跳过本轮清理（不会降级使用更短期限）：${reason}`,
        );
      }
      return undefined;
    }
  };
}

export default defineCommand({
  meta: { description: "在前台运行定时任务 daemon（服务管理器使用的正式入口）" },
  args: {
    foreground: { type: "boolean", description: "明确以前台模式运行", default: false },
    "data-dir": {
      type: "string",
      description: "调度数据目录（服务安装时固化；缺省按当前目录配置解析）",
    },
    "max-concurrent-runs": {
      type: "string",
      description: "同时运行的任务数上限 1..8（服务安装时固化；缺省按配置解析）",
    },
    "retention-max-age-days": {
      type: "string",
      description: "运行记录与定时会话最长保留天数 1..3650（服务安装时固化；缺省按配置解析）",
    },
    "retention-max-threads-per-schedule": {
      type: "string",
      description:
        "单任务最多保留运行记录与定时会话条数 1..10000（服务安装时固化；缺省按配置解析）",
    },
    "service-generation": {
      type: "string",
      description: "用户服务启动握手 generation（由 service manager 固化）",
    },
  },
  async run({ args }) {
    await runScheduleCommand(async () => {
      if (args.foreground !== true) {
        throw new Error("Use `roll schedule daemon --foreground`");
      }
      const explicitMaxConcurrentRuns = parseMaxConcurrentRuns(args["max-concurrent-runs"]);
      const explicitMaxAgeDays = parseRetentionMaxAgeDays(args["retention-max-age-days"]);
      const explicitMaxThreadsPerSchedule = parseRetentionMaxThreadsPerSchedule(
        args["retention-max-threads-per-schedule"],
      );
      const explicitDataDir =
        args["data-dir"] === undefined ? undefined : resolve(args["data-dir"]);
      const serviceGeneration = args["service-generation"]?.trim();
      if (args["service-generation"] !== undefined && serviceGeneration?.length === 0) {
        throw new Error("--service-generation 不能为空");
      }
      const config =
        explicitDataDir !== undefined && explicitMaxConcurrentRuns !== undefined
          ? undefined
          : loadConfig().config;
      const dataDir = explicitDataDir ?? config?.scheduler.dataDir;
      const maxConcurrentRuns = explicitMaxConcurrentRuns ?? config?.scheduler.maxConcurrentRuns;
      if (dataDir === undefined || maxConcurrentRuns === undefined) {
        throw new Error("无法确定 scheduler data-dir / max-concurrent-runs");
      }
      const paths = createSchedulerPaths(dataDir);
      mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
      let lock;
      try {
        lock = admitSchedulerDaemonStart(paths.dataDir, serviceGeneration, () =>
          acquireAgentLifecycleLock(paths.dataDir, SCHEDULER_DAEMON_LOCK_NAME),
        );
      } catch (error) {
        if (error instanceof AgentLifecycleBusyError) {
          throw new Error("已有 roll schedule daemon 在运行；用 roll schedule status 查看");
        }
        throw error;
      }
      const runtime = await loadRuntime();
      const record = createDaemonRecord(
        createDaemonWorkerId(),
        serviceGeneration,
        runtime.SCHEDULER_SCHEMA_VERSION,
      );
      const fileLogger = new FileCompanionLogger(paths.logPath);
      const mirrorToStderr = process.stderr.isTTY === true;
      const logger = {
        info: (message: string) => {
          fileLogger.info(message);
          if (mirrorToStderr) {
            log.info(message);
          }
        },
        error: (message: string) => {
          fileLogger.error(message);
          if (mirrorToStderr) {
            log.error(message);
          }
        },
      };
      const store = openScheduleStore(config, runtime, {
        dataDir: paths.dataDir,
        daemonLockHeld: true,
      });
      const pendingCompactDirs = new Set<string>();
      let latestExtraThreadsDirs: readonly string[] = [runtime.defaultThreadsDir()];
      const loadActiveRetentionConfig = createDaemonRetentionResolver({
        explicitMaxAgeDays,
        explicitMaxThreadsPerSchedule,
        serviceManaged: serviceGeneration !== undefined,
        initialConfig: config,
        defaultThreadsDir: runtime.defaultThreadsDir(),
        onError: (message) => logger.error(message),
      });
      const daemon = new SchedulerDaemon({
        store,
        workerId: record.workerId,
        maxConcurrentRuns,
        claimDue: createSchedulerClaimDue(paths.dataDir, (input) => store.claimDue(input)),
        spawnInvocation: createInvocationSpawner({
          invocation: createBundledRollInvocation(),
          dataDir: paths.dataDir,
          logPath: paths.logPath,
        }),
        terminateExecutor,
        resolveRetention: () => {
          const resolved = loadActiveRetentionConfig();
          if (resolved === undefined) {
            return undefined;
          }
          latestExtraThreadsDirs = resolved.extraThreadsDirs;
          return { maxAgeMs: resolved.maxAgeMs, maxPerSchedule: resolved.maxPerSchedule };
        },
        pruneScheduledThreads: (nowMs, retention) => {
          const effective = retention ?? loadActiveRetentionConfig();
          if (effective === undefined) {
            return undefined;
          }
          const result = pruneScheduledThreads({
            store,
            runtime,
            dataDir: paths.dataDir,
            extraThreadsDirs: [...latestExtraThreadsDirs, ...pendingCompactDirs],
            nowMs,
            maxAgeMs: effective.maxAgeMs,
            maxPerSchedule: effective.maxPerSchedule,
            pruneLedgerInvocations: false,
            compactMode: THREAD_COMPACTION_MODES.auto,
            warn: (message) => logger.error(message),
          });
          for (const dir of result.directories) {
            if (dir.compactSkippedBusy) {
              pendingCompactDirs.add(dir.threadsDir);
            } else if (dir.error === undefined) {
              pendingCompactDirs.delete(dir.threadsDir);
            }
          }
          return result;
        },
        logger,
      });
      writeDaemonRecord(paths.daemonRecordPath, record);
      const retentionSummary =
        explicitMaxAgeDays !== undefined && explicitMaxThreadsPerSchedule !== undefined
          ? ` retention=${String(explicitMaxAgeDays)}d/${String(explicitMaxThreadsPerSchedule)}`
          : "";
      logger.info(
        `data-dir=${paths.dataDir} max-concurrent-runs=${String(maxConcurrentRuns)}${retentionSummary}（${config === undefined ? "由启动参数固化" : "由配置解析"}）`,
      );
      const stop = installStopSignals(
        (signal) => {
          const reason = stopReasonFor(signal);
          if (reason !== undefined) {
            logger.info("控制台窗口关闭，Windows 只给数秒；立即强制终止 exec 子进程树");
            return reason;
          }
          logger.info(`收到 ${signal}，等待 exec 子进程退出…`);
          return undefined;
        },
        () => logger.info("仍在等待 exec 子进程退出；grace 结束后会 SIGKILL"),
      );
      try {
        await daemon.run(stop.controller.signal);
      } finally {
        stop.release();
        store.close();
        removeDaemonRecord(paths.daemonRecordPath, record);
        lock.release();
      }
    });
  },
});

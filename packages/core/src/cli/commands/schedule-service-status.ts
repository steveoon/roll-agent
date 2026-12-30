import { defineCommand } from "citty";
import { loadConfig } from "../../config/loader.ts";
import { isDaemonWorkerId } from "../../scheduler-host/daemon-record.ts";
import {
  MACOS_ACCESSIBILITY_STATES,
  MACOS_SCREEN_RECORDING_STATES,
  probeMacOsHostPermissions,
} from "../../scheduler-host/macos-server-host.ts";
import { createSchedulerPaths } from "../../scheduler-host/paths.ts";
import {
  createSchedulerServiceController,
  defaultSchedulerServiceSettings,
} from "../../scheduler-host/service.ts";
import {
  inspectSchedulerServiceState,
  schedulerServiceStatePath,
} from "../../scheduler-host/service-state.ts";
import {
  SCHEDULER_SERVICE_BINARY_STATUSES,
  type SchedulerServiceBinaryStatus,
} from "../../scheduler-host/service-binary.ts";
import { log } from "../utils/output.ts";
import { describeInstalledSchedulerServiceBinary } from "./schedule-service-utils.ts";
import { describeWindowsSchedulerHost, logWindowsSchedulerHost } from "./schedule-windows-host.ts";

import {
  loadRuntime,
  openScheduleStore,
  printJson,
  runScheduleCommand,
} from "./schedule-command-utils.ts";

const BINARY_STATUS_LOGGERS = {
  [SCHEDULER_SERVICE_BINARY_STATUSES.current]: (message: string) => log.info(message),
  [SCHEDULER_SERVICE_BINARY_STATUSES.unknown]: (message: string) => log.warn(message),
  [SCHEDULER_SERVICE_BINARY_STATUSES.outdated]: (message: string) => log.warn(message),
  [SCHEDULER_SERVICE_BINARY_STATUSES.broken]: (message: string) => log.error(message),
} as const satisfies Record<SchedulerServiceBinaryStatus, (message: string) => void>;

export default defineCommand({
  meta: { description: "查看定时任务 daemon 用户服务的安装与运行状态" },
  args: {
    json: { type: "boolean", description: "JSON 格式输出", default: false },
  },
  async run({ args }) {
    await runScheduleCommand(async () => {
      const state = inspectSchedulerServiceState(schedulerServiceStatePath());
      let config: ReturnType<typeof loadConfig>["config"] | undefined;
      let configError: string | undefined;
      try {
        config = loadConfig().config;
      } catch (error) {
        if (process.platform !== "win32" && state.status !== "valid") {
          throw error;
        }
        configError = error instanceof Error ? error.message : String(error);
      }
      const configuredPaths =
        config === undefined ? undefined : createSchedulerPaths(config.scheduler.dataDir);
      const installedSettings =
        state.status === "valid"
          ? state.state
          : config === undefined || configuredPaths === undefined
            ? process.platform === "win32"
              ? defaultSchedulerServiceSettings()
              : undefined
            : {
                dataDir: configuredPaths.dataDir,
                maxConcurrentRuns: config.scheduler.maxConcurrentRuns,
              };
      if (installedSettings === undefined) {
        throw new Error("无法从配置或 service metadata 确定 scheduler service 设置");
      }
      const status = await createSchedulerServiceController({
        dataDir: installedSettings.dataDir,
        maxConcurrentRuns: installedSettings.maxConcurrentRuns,
      }).status();
      const hostPermissions =
        process.platform === "darwin"
          ? await probeMacOsHostPermissions({
              controlSocketPath: createSchedulerPaths(installedSettings.dataDir).controlSocketPath,
              ...(state.status === "valid" && state.state.binary?.hostAppPath !== undefined
                ? { installedAppExecutablePath: state.state.binary.hostAppPath }
                : {}),
              allowStandaloneFallback: !status.running,
            })
          : undefined;
      let liveDaemonInvocations: number | undefined;
      let ledgerError: string | undefined;
      if (process.platform === "win32" && state.status === "valid") {
        try {
          const runtime = await loadRuntime();
          const store = openScheduleStore(config, runtime, {
            dataDir: state.state.dataDir,
            requireExistingDatabase: true,
          });
          try {
            liveDaemonInvocations = store
              .listActiveWorkerInvocations()
              .filter((row) => isDaemonWorkerId(row.claimedBy)).length;
          } finally {
            store.close();
          }
        } catch (error) {
          ledgerError = error instanceof Error ? error.message : String(error);
        }
      }
      const binary =
        state.status === "valid" ? describeInstalledSchedulerServiceBinary(state.state) : undefined;
      const metadataError = state.status === "invalid" ? state.error : undefined;
      const details = {
        ...status,
        metadataStatus: state.status,
        metadataPhase: state.status === "valid" ? state.state.phase : undefined,
        installedDataDir: state.status === "valid" ? state.state.dataDir : undefined,
        configuredDataDir: configuredPaths?.dataDir,
        configDrift:
          state.status === "valid" &&
          configuredPaths !== undefined &&
          state.state.dataDir !== configuredPaths.dataDir,
        liveDaemonInvocations,
        cleanupRequired: status.enabled === false && (liveDaemonInvocations ?? 0) > 0,
        metadataError,
        binary,
        windowsHost:
          process.platform === "win32"
            ? describeWindowsSchedulerHost(status.installed, binary, metadataError)
            : undefined,
        hostPermissions,
        ledgerError,
        configError,
      };
      if (args.json) {
        printJson(details);
        return;
      }
      log.info(`installed: ${status.installed ? "是" : "否"}`);
      log.info(`running: ${status.running ? "是" : "否"}`);
      if (status.enabled !== undefined) {
        log.info(`enabled: ${status.enabled ? "是" : "否"}`);
      }
      if (status.queued === true) {
        log.warn("Task Scheduler 正在排队启动 daemon；uninstall 会先 Disable 再 End");
      }
      if (status.indeterminate === true) {
        log.warn("Task Scheduler 状态未知；管理操作仍会先 Disable/End 并验证最终状态");
      }
      log.info(`metadata: ${details.metadataStatus}`);
      if (details.metadataPhase !== undefined) {
        log.info(`metadata phase: ${details.metadataPhase}`);
      }
      if (details.installedDataDir !== undefined) {
        log.info(`installed data-dir: ${details.installedDataDir}`);
      }
      if (details.configDrift) {
        log.warn(`当前配置 data-dir 已变化: ${details.configuredDataDir}`);
      }
      if (details.liveDaemonInvocations !== undefined) {
        log.info(`live daemon invocations: ${String(details.liveDaemonInvocations)}`);
      }
      if (details.cleanupRequired) {
        log.warn("服务已 disabled，但仍有 daemon invocation 需要完成收尾；请重试 uninstall");
      }
      if (details.metadataError !== undefined) {
        log.warn(details.metadataError);
      }
      if (details.binary !== undefined) {
        const binaryLogger = BINARY_STATUS_LOGGERS[details.binary.status];
        binaryLogger(
          details.binary.reason ??
            `binary: roll v${details.binary.current.rollVersion}（${details.binary.current.command} ${details.binary.current.cliEntrypoint}）`,
        );
      }
      if (details.windowsHost !== undefined) {
        logWindowsSchedulerHost(details.windowsHost);
      }
      if (details.hostPermissions !== undefined) {
        const hp = details.hostPermissions;
        if (
          details.binary?.recorded !== undefined &&
          details.binary.recorded.hostAppPath === undefined &&
          hp.source === "unavailable"
        ) {
          log.warn(
            "host: 旧版裸 node 进程（尚未升级为 Roll Server.app 托管；运行 roll schedule service restart 升级）",
          );
        } else if (hp.source === "unavailable") {
          log.warn(hp.error ?? "无法探测 Roll Server 系统权限");
        } else {
          log.info(`host: ${hp.displayName}（${hp.bundleId}，探测来源：${hp.source}）`);
          if (hp.accessibility === MACOS_ACCESSIBILITY_STATES.full) {
            log.info("permissions.accessibility: 完整已授权");
          } else if (hp.accessibility === MACOS_ACCESSIBILITY_STATES.partial) {
            log.warn(
              "permissions.accessibility: 仅部分 App 授权（建议改为完整权限；运行 roll schedule setup）",
            );
          } else {
            log.warn("permissions.accessibility: 未授权（运行 roll schedule setup 完成引导）");
          }
          if (hp.screenRecording === MACOS_SCREEN_RECORDING_STATES.granted) {
            log.info("permissions.screen_recording: 已授权");
          } else {
            log.warn("permissions.screen_recording: 未授权（运行 roll schedule setup 完成引导）");
          }
        }
      }
      if (details.ledgerError !== undefined) {
        log.warn(`ledger: ${details.ledgerError}`);
      }
      if (details.configError !== undefined) {
        log.warn(`config: ${details.configError}`);
      }
    });
  },
});

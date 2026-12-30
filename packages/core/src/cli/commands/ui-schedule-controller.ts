import { existsSync } from "node:fs";
import { loadScheduleConfig } from "../../scheduler-host/config-context.ts";
import { loadConfig, validateConfigText } from "../../config/loader.ts";
import type { RollConfig } from "../../config/schema.ts";
import { auditScheduledServicePlaceholders } from "../../config/placeholder-audit.ts";
import { computeAuthorityDigest } from "../../scheduler-host/authority.ts";
import { inspectDaemon } from "../../scheduler-host/daemon-record.ts";
import { executeScheduledApproval } from "../../scheduler-host/execute-approval.ts";
import {
  requestMacOsHostPermission,
  resolveInstalledRollServerApp,
  resolveRollServerAppDir,
  revealRollServerInFinder,
  syncInstalledRollServerApp,
} from "../../scheduler-host/macos-server-host.ts";
import { sendTestApprovalNotification } from "../../scheduler-host/notifications.ts";
import { createSchedulerPaths, installedRollServerAppPath } from "../../scheduler-host/paths.ts";
import {
  SCHEDULER_SERVICE_RESTART_ACTIONS,
  planSchedulerServiceRestart,
} from "../../scheduler-host/service-plan.ts";
import {
  inspectSchedulerServiceState,
  schedulerServiceStatePath,
} from "../../scheduler-host/service-state.ts";
import { withSchedulerServiceManagementLock } from "../../scheduler-host/service.ts";
import {
  createRollUiScheduleController,
  type RollUiScheduleController,
  type ScheduleHostStatus,
} from "../../ui/index.ts";
import { loadRuntime, openScheduleReader, openScheduleStore } from "./schedule-command-utils.ts";
import {
  assertNodeSqliteAvailable,
  describeSchedulerServiceRestartRefusal,
  installSchedulerServiceUnlocked,
  probeSchedulerService,
  restartSchedulerServiceUnlocked,
  uninstallSchedulerServiceUnlocked,
  type RestartSchedulerServiceResult,
} from "./schedule-service-utils.ts";

export interface DefaultScheduleControllerOptions {
  readonly configPath?: string;
}

function loadBoundScheduleConfig(configPath: string | undefined): RollConfig {
  if (configPath === undefined) {
    return loadConfig().config;
  }
  if (!existsSync(configPath)) {
    return validateConfigText("{}", configPath);
  }
  return loadConfig({ configPath }).config;
}

export async function createDefaultScheduleController(
  options: DefaultScheduleControllerOptions = {},
): Promise<RollUiScheduleController> {
  await assertNodeSqliteAvailable();
  const boundConfigPath = options.configPath;
  const loadBoundConfig = (): RollConfig => loadBoundScheduleConfig(boundConfigPath);
  return createRollUiScheduleController({
    ledger: {
      openReader: async () => {
        const config = loadBoundConfig();
        return openScheduleReader(config, await loadRuntime());
      },
      open: async () => {
        const config = loadBoundConfig();
        const runtime = await loadRuntime();
        return openScheduleStore(config, runtime);
      },
    },
    host: {
      inspect: async (): Promise<ScheduleHostStatus> => {
        const config = loadBoundConfig();
        const paths = createSchedulerPaths(config.scheduler.dataDir);
        const daemon = inspectDaemon(paths.daemonRecordPath);
        const runtime = await loadRuntime();
        const service = await probeSchedulerService();
        const audit = auditScheduledServicePlaceholders(
          boundConfigPath !== undefined ? { loadOptions: { configPath: boundConfigPath } } : {},
        );
        return {
          dataDir: paths.dataDir,
          logPath: paths.logPath,
          daemon: {
            liveness: daemon.liveness,
            requiresRestart:
              daemon.liveness === "running" &&
              daemon.record?.schedulerSchemaVersion !== runtime.SCHEDULER_SCHEMA_VERSION,
            ...(daemon.record?.schedulerSchemaVersion === undefined
              ? {}
              : {
                  schemaVersion: daemon.record.schedulerSchemaVersion,
                }),
            ...(daemon.record !== undefined
              ? { pid: daemon.record.pid, startedAt: daemon.record.startedAt }
              : {}),
          },
          service,
          unresolvedPlaceholders: audit?.unresolved.map((item) => item.name) ?? [],
        };
      },
      installService: async () => {
        const config = loadBoundConfig();
        const refreshed = await withSchedulerServiceManagementLock(() =>
          installSchedulerServiceUnlocked(config),
        );
        return { ok: true, refreshed };
      },
      restartService: async () => {
        const notInstalled = planSchedulerServiceRestart({
          inspection: inspectSchedulerServiceState(schedulerServiceStatePath()),
          liveInvocations: 0,
          force: false,
        });
        const result = await withSchedulerServiceManagementLock(
          async (): Promise<RestartSchedulerServiceResult> => {
            if (notInstalled === SCHEDULER_SERVICE_RESTART_ACTIONS.notInstalled) {
              return { action: notInstalled, liveInvocations: 0 };
            }
            const config = loadBoundConfig();
            return restartSchedulerServiceUnlocked({ config, force: false });
          },
        );
        if (result.action !== SCHEDULER_SERVICE_RESTART_ACTIONS.restart) {
          throw new Error(describeSchedulerServiceRestartRefusal(result));
        }
        return { ok: true, liveInvocations: result.liveInvocations };
      },
      uninstallService: async () => {
        const uninstalled = await withSchedulerServiceManagementLock(() =>
          uninstallSchedulerServiceUnlocked(),
        );
        return { ok: true, uninstalled };
      },
      requestPermission: async ({ permission, openSettings }) => {
        const config = loadBoundConfig();
        const paths = createSchedulerPaths(config.scheduler.dataDir);
        const state = inspectSchedulerServiceState(schedulerServiceStatePath());
        const installedAppExecutablePath =
          state.status === "valid" ? state.state.binary?.hostAppPath : undefined;
        return requestMacOsHostPermission({
          permission,
          openSettings,
          controlSocketPath: paths.controlSocketPath,
          ...(installedAppExecutablePath !== undefined ? { installedAppExecutablePath } : {}),
        });
      },
      revealHostApp: async () => {
        const state = inspectSchedulerServiceState(schedulerServiceStatePath());
        const recordedExecutable =
          state.status === "valid" ? state.state.binary?.hostAppPath : undefined;
        const appPath =
          resolveRollServerAppDir(recordedExecutable) ??
          resolveInstalledRollServerApp()?.appDir ??
          syncInstalledRollServerApp()?.appDir ??
          installedRollServerAppPath();
        const revealed = await revealRollServerInFinder(appPath);
        return { revealed, appPath };
      },
    },
    authorityDigestFor: (_cwd, schedule) =>
      computeAuthorityDigest(loadScheduleConfig(schedule).config),
    approve: async ({ id, skipContinuation, rememberForSchedule }) => {
      const config = loadBoundConfig();
      const runtime = await loadRuntime();
      const store = openScheduleStore(config, runtime);
      try {
        return await executeScheduledApproval({
          store,
          runtime,
          approvalId: id,
          ...(skipContinuation !== undefined ? { skipContinuation } : {}),
          ...(rememberForSchedule !== undefined ? { rememberForSchedule } : {}),
        });
      } finally {
        store.close();
      }
    },
    testNotification: async () => {
      const config = loadBoundConfig();
      return sendTestApprovalNotification({ config: config.scheduler.notifications });
    },
  });
}

import { loadScheduleConfig } from "../../scheduler-host/config-context.ts";
import { loadConfig } from "../../config/loader.ts";
import { auditScheduledServicePlaceholders } from "../../config/placeholder-audit.ts";
import { computeAuthorityDigest } from "../../scheduler-host/authority.ts";
import { inspectDaemon } from "../../scheduler-host/daemon-record.ts";
import { executeScheduledApproval } from "../../scheduler-host/execute-approval.ts";
import { sendTestApprovalNotification } from "../../scheduler-host/notifications.ts";
import { createSchedulerPaths } from "../../scheduler-host/paths.ts";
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

export async function createDefaultScheduleController(): Promise<RollUiScheduleController> {
  await assertNodeSqliteAvailable();
  return createRollUiScheduleController({
    ledger: {
      openReader: async () => {
        const { config } = loadConfig();
        return openScheduleReader(config, await loadRuntime());
      },
      open: async () => {
        const { config } = loadConfig();
        const runtime = await loadRuntime();
        return openScheduleStore(config, runtime);
      },
    },
    host: {
      inspect: async (): Promise<ScheduleHostStatus> => {
        const { config } = loadConfig();
        const paths = createSchedulerPaths(config.scheduler.dataDir);
        const daemon = inspectDaemon(paths.daemonRecordPath);
        const runtime = await loadRuntime();
        const service = await probeSchedulerService();
        const audit = auditScheduledServicePlaceholders();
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
        const { config } = loadConfig();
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
            const { config } = loadConfig();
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
    },
    authorityDigestFor: (_cwd, schedule) =>
      computeAuthorityDigest(loadScheduleConfig(schedule).config),
    approve: async ({ id, skipContinuation }) => {
      const { config } = loadConfig();
      const runtime = await loadRuntime();
      const store = openScheduleStore(config, runtime);
      try {
        return await executeScheduledApproval({
          store,
          runtime,
          approvalId: id,
          ...(skipContinuation !== undefined ? { skipContinuation } : {}),
        });
      } finally {
        store.close();
      }
    },
    testNotification: async () => {
      const { config } = loadConfig();
      return sendTestApprovalNotification({ config: config.scheduler.notifications });
    },
  });
}

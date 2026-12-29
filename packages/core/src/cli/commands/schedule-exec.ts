import { defineCommand } from "citty";
import { loadScheduleConfig } from "../../scheduler-host/config-context.ts";
import type { RollConfig } from "../../config/schema.ts";
import {
  applySchedulerConfigEnv,
  prependExecDirToPath,
  takeScheduleExecEnv,
} from "../../scheduler-host/exec-env.ts";
import {
  EXECUTE_INVOCATION_KINDS,
  INVOCATION_TREE_TEARDOWN_PHASES,
  executeInvocation,
  type InvocationTreeTeardownPhase,
} from "../../scheduler-host/execute-invocation.ts";
import { readExecutorIdentityWithRetry } from "../../scheduler-host/executor-liveness.ts";
import {
  INVOCATION_TREE_TEARDOWN_OUTCOMES,
  ProcessGroupLedger,
  mergeTrackedGroups,
  terminateInvocationTree,
  trackedGroupsFromPersisted,
  type InvocationTreeTeardown,
} from "../../scheduler-host/invocation-tree.ts";
import { INVOCATION_MODES } from "@roll-agent/runtime";
import { createScheduledTurnRunner } from "../../scheduler-host/run-scheduled-turn.ts";
import {
  COMPLETION_NOTIFICATION_SOURCES,
  dispatchApprovalNotifications,
  dispatchCompletionNotifications,
  dispatchPermissionBlockedNotification,
  summarizeScheduleRoundsForNotification,
} from "../../scheduler-host/notifications.ts";
import { installStopSignals } from "../../scheduler-host/stop-signals.ts";
import { log } from "../utils/output.ts";
import {
  loadRuntime,
  openScheduleStore,
  printJson,
  runScheduleCommand,
} from "./schedule-command-utils.ts";

const PHASE_LABELS = {
  [INVOCATION_TREE_TEARDOWN_PHASES.preflight]: "运行前",
  [INVOCATION_TREE_TEARDOWN_PHASES.settle]: "运行结束时",
} as const satisfies Record<InvocationTreeTeardownPhase, string>;

function reportTeardown(
  invocationId: string,
  phase: InvocationTreeTeardownPhase,
  report: InvocationTreeTeardown,
): void {
  if (report.terminatedPids.length > 0) {
    log.warn(
      `invocation ${invocationId} ${PHASE_LABELS[phase]}终止了 ${String(report.terminatedPids.length)} 个残留进程：pid ${report.terminatedPids.map(String).join(", ")}`,
    );
  }
  if (report.skippedReusedGroups.length > 0) {
    log.warn(
      `invocation ${invocationId} 登记的进程组 ${report.skippedReusedGroups.map(String).join(", ")} 首领 PID 已被复用，跳过`,
    );
  }
  if (report.outcome === INVOCATION_TREE_TEARDOWN_OUTCOMES.unavailable) {
    log.error(
      `invocation ${invocationId} ${PHASE_LABELS[phase]}无法枚举进程树${report.error === undefined ? "" : `：${report.error}`}`,
    );
  }
}

export default defineCommand({
  meta: { description: "（daemon 内部入口）执行一条已 claim 的定时任务 invocation" },
  args: {
    invocation: { type: "string", description: "invocation ID", required: true },
  },
  async run({ args }) {
    await runScheduleCommand(async () => {
      const execEnv = takeScheduleExecEnv(process.env);
      prependExecDirToPath(process.env, process.execPath, process.platform);
      const runtime = await loadRuntime();
      const store = openScheduleStore(undefined, runtime, { dataDir: execEnv.dataDir });
      const stop = installStopSignals(
        (signal) => {
          log.warn(`收到 ${signal}，正在取消 scheduled turn 并清理工具进程…`);
          return new Error(`schedule exec received ${signal}`);
        },
        (signal) => log.warn(`再次收到 ${signal}，等待父进程在 grace 后强制终止`),
      );
      try {
        const executor = readExecutorIdentityWithRetry();
        if (executor === undefined) {
          store.failInvocation(
            args.invocation,
            execEnv.ownershipToken,
            `无法验证 exec 进程 (PID: ${String(process.pid)}) 的 OS 启动身份，拒绝无人值守执行`,
            Date.now(),
            { terminal: true },
          );
          throw new Error("无法验证 exec 进程的 OS 启动身份");
        }
        const previous = store.getInvocation(args.invocation);
        const previousExecutorPid = previous?.executor?.pid;
        const persistedGroups = previous?.treeTrackedGroups ?? [];
        const ledger = new ProcessGroupLedger();
        let resolvedTurnConfig: RollConfig | undefined;
        const result = await executeInvocation({
          store,
          invocationId: args.invocation,
          ownershipToken: execEnv.ownershipToken,
          executor,
          runTurn: async (schedule, invocation) => {
            let config: RollConfig;
            try {
              config = loadScheduleConfig(schedule).config;
              resolvedTurnConfig = config;
            } catch (error) {
              return {
                status: "failed",
                terminal: true,
                error: error instanceof Error ? error.message : String(error),
              };
            }
            applySchedulerConfigEnv(process.env, config.scheduler.env);
            return createScheduledTurnRunner({
              config,
              runtime,
              ledgerDir: execEnv.dataDir,
              registerThreadReference: (reference) =>
                store.registerThreadReference({
                  ...reference,
                  ownershipToken: execEnv.ownershipToken,
                }) !== undefined,
              stopSignal: stop.controller.signal,
              onShellCommandSpawn: (child) => ledger.track(child),
            })(schedule, invocation);
          },
          onApprovalsCreated: async (schedule, approvals) => {
            const config = resolvedTurnConfig ?? loadScheduleConfig(schedule).config;
            await dispatchApprovalNotifications({
              store,
              approvals,
              config: config.scheduler.notifications,
              deps: { warn: (message) => log.warn(message) },
            });
          },
          onInvocationCompleted: async ({ schedule, invocation, completedAtMs }) => {
            if (invocation.mode !== INVOCATION_MODES.scheduled) {
              return;
            }
            const config = resolvedTurnConfig ?? loadScheduleConfig(schedule).config;
            const rounds = summarizeScheduleRoundsForNotification(schedule, invocation);
            await dispatchCompletionNotifications({
              store,
              completion: {
                source: COMPLETION_NOTIFICATION_SOURCES.scheduled,
                scheduleId: schedule.id,
                scheduleName: schedule.name,
                invocationId: invocation.id,
                attempt: invocation.attempt,
                completedAtMs,
                ...(invocation.startedAtMs !== undefined
                  ? { durationMs: Math.max(0, completedAtMs - invocation.startedAtMs) }
                  : {}),
                ...(rounds !== undefined ? { rounds } : {}),
              },
              notifyOnComplete: schedule.notifyOnComplete,
              config: config.scheduler.notifications,
              deps: {
                warn: (message) => log.warn(message),
                now: () => completedAtMs,
              },
            });
          },
          onPermissionBlocked: async ({ schedule, invocation }) => {
            const config = resolvedTurnConfig ?? loadScheduleConfig(schedule).config;
            await dispatchPermissionBlockedNotification({
              scheduleId: schedule.id,
              scheduleName: schedule.name,
              invocationId: invocation.id,
              config: config.scheduler.notifications,
              deps: { warn: (message) => log.warn(message) },
            });
          },
          stopSignal: stop.controller.signal,
          trackedGroups: (report) =>
            mergeTrackedGroups(persistedGroups, ledger.persisted(), report.skippedReusedGroups),
          teardownTree: () => {
            const byPgid = new Map(
              trackedGroupsFromPersisted(persistedGroups).map(
                (group) => [group.pgid, group] as const,
              ),
            );
            for (const group of ledger.groups()) {
              byPgid.set(group.pgid, group);
            }
            return terminateInvocationTree({
              invocationId: args.invocation,
              selfPid: process.pid,
              trackedGroups: [...byPgid.values()],
              ...(previousExecutorPid !== undefined ? { previousExecutorPid } : {}),
            });
          },
          onTeardown: (phase, report) => reportTeardown(args.invocation, phase, report),
        });
        printJson(result);
        if (result.kind === EXECUTE_INVOCATION_KINDS.failed) {
          log.warn(`invocation ${args.invocation} 执行失败：${result.error}`);
          process.exitCode = 1;
        }
        if (result.kind === EXECUTE_INVOCATION_KINDS.interrupted) {
          log.warn(
            `invocation ${args.invocation} 被停止信号中断，未写入结果，交由发起方收尾：${result.error}`,
          );
          process.exitCode = 1;
        }
        if (result.kind === EXECUTE_INVOCATION_KINDS.unsettled) {
          log.error(
            `invocation ${args.invocation} 的进程树未能清理干净，未写入结果，行保持 running：${result.error}`,
          );
          process.exitCode = 1;
        }
      } finally {
        stop.release();
        store.close();
      }
    });
  },
});

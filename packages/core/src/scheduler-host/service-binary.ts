import type { SchedulerServiceBinary } from "./service-state.ts";

export const SCHEDULER_SERVICE_RESTART_COMMAND =
  "roll schedule service restart --installed-settings";

export const SCHEDULER_SERVICE_BINARY_STATUSES = {
  unknown: "unknown",
  current: "current",
  outdated: "outdated",
  broken: "broken",
} as const;
export type SchedulerServiceBinaryStatus =
  (typeof SCHEDULER_SERVICE_BINARY_STATUSES)[keyof typeof SCHEDULER_SERVICE_BINARY_STATUSES];

export interface SchedulerServiceBinaryReport {
  readonly status: SchedulerServiceBinaryStatus;
  readonly recorded: SchedulerServiceBinary | undefined;
  readonly current: SchedulerServiceBinary;
  readonly commandExists: boolean | undefined;
  readonly entrypointExists: boolean | undefined;
  readonly hostAppExists?: boolean;
  readonly versionMismatch: boolean | undefined;
  readonly reason: string | undefined;
}

export function describeSchedulerServiceBinary(
  recorded: SchedulerServiceBinary | undefined,
  current: SchedulerServiceBinary,
  exists: (path: string) => boolean,
): SchedulerServiceBinaryReport {
  if (recorded === undefined) {
    return {
      status: SCHEDULER_SERVICE_BINARY_STATUSES.unknown,
      recorded,
      current,
      commandExists: undefined,
      entrypointExists: undefined,
      versionMismatch: undefined,
      reason: `service metadata 未记录安装时的 node / roll 入口（旧版本安装）；执行 ${SCHEDULER_SERVICE_RESTART_COMMAND} 重装后即可检测二进制是否过期`,
    };
  }
  const commandExists = exists(recorded.command);
  const entrypointExists = exists(recorded.cliEntrypoint);
  const hostAppExists =
    recorded.hostAppPath === undefined ? undefined : exists(recorded.hostAppPath);
  const versionMismatch = recorded.rollVersion !== current.rollVersion;
  const base = {
    recorded,
    current,
    commandExists,
    entrypointExists,
    ...(hostAppExists === undefined ? {} : { hostAppExists }),
    versionMismatch,
  };
  const windowsHost = current.hostAppPath?.toLowerCase().endsWith(".exe");
  if (hostAppExists === false) {
    return {
      ...base,
      status: SCHEDULER_SERVICE_BINARY_STATUSES.broken,
      reason: windowsHost
        ? `未找到已安装的 Roll Server 宿主 ${recorded.hostAppPath ?? ""}，可能已被 Windows Defender 或其他安全软件隔离。请检查保护历史记录，执行 ${SCHEDULER_SERVICE_RESTART_COMMAND} 重新安装宿主。`
        : `服务定义指向的 Roll Server 宿主已不存在：${recorded.hostAppPath ?? ""}；执行 ${SCHEDULER_SERVICE_RESTART_COMMAND} 重新安装托管`,
    };
  }
  if (!commandExists) {
    return {
      ...base,
      status: SCHEDULER_SERVICE_BINARY_STATUSES.broken,
      reason: `服务定义指向的 node 已不存在：${recorded.command}（daemon 无法被服务管理器启动）；执行 ${SCHEDULER_SERVICE_RESTART_COMMAND} 用当前 node ${current.command} 重装`,
    };
  }
  if (!entrypointExists) {
    return {
      ...base,
      status: SCHEDULER_SERVICE_BINARY_STATUSES.broken,
      reason: `服务定义指向的 roll 入口已不存在：${recorded.cliEntrypoint}（daemon 无法被服务管理器启动）；执行 ${SCHEDULER_SERVICE_RESTART_COMMAND} 用当前入口 ${current.cliEntrypoint} 重装`,
    };
  }
  if (windowsHost && recorded.hostAppPath !== current.hostAppPath) {
    const reason =
      recorded.hostAppPath === undefined
        ? "当前调度服务直接启动 node"
        : !recorded.hostAppDigest
          ? "旧计划任务直接使用包目录中的 Roll Server.exe"
          : "Roll Server.exe 宿主已更新";
    return {
      ...base,
      status: SCHEDULER_SERVICE_BINARY_STATUSES.outdated,
      reason: `${reason}，执行 ${SCHEDULER_SERVICE_RESTART_COMMAND} 切换到用户目录中的 Roll Server.exe`,
    };
  }
  if (versionMismatch) {
    return {
      ...base,
      status: SCHEDULER_SERVICE_BINARY_STATUSES.outdated,
      reason: `服务定义固化的是 roll v${recorded.rollVersion}，当前为 v${current.rollVersion}；执行 ${SCHEDULER_SERVICE_RESTART_COMMAND} 切换服务定义和 daemon`,
    };
  }
  if (recorded.command !== current.command) {
    return {
      ...base,
      status: SCHEDULER_SERVICE_BINARY_STATUSES.outdated,
      reason: `服务定义指向的 node 与当前不同：${recorded.command} → ${current.command}；执行 ${SCHEDULER_SERVICE_RESTART_COMMAND} 切换`,
    };
  }
  if (recorded.cliEntrypoint !== current.cliEntrypoint) {
    return {
      ...base,
      status: SCHEDULER_SERVICE_BINARY_STATUSES.outdated,
      reason: `服务定义指向的 roll 入口与当前不同：${recorded.cliEntrypoint} → ${current.cliEntrypoint}；执行 ${SCHEDULER_SERVICE_RESTART_COMMAND} 切换`,
    };
  }
  if (current.hostAppPath !== undefined && recorded.hostAppPath === undefined) {
    return {
      ...base,
      status: SCHEDULER_SERVICE_BINARY_STATUSES.outdated,
      reason: `当前调度服务仍直接运行在裸 node 下；执行 ${SCHEDULER_SERVICE_RESTART_COMMAND} 升级为 Roll Server.app 托管以统一 macOS 系统权限`,
    };
  }
  if (
    current.hostAppPath !== undefined &&
    (recorded.hostAppPath !== current.hostAppPath ||
      (current.hostAppDigest !== undefined && recorded.hostAppDigest !== current.hostAppDigest))
  ) {
    return {
      ...base,
      status: SCHEDULER_SERVICE_BINARY_STATUSES.outdated,
      reason: `Roll Server 宿主版本已更新，执行 ${SCHEDULER_SERVICE_RESTART_COMMAND} 切换服务宿主`,
    };
  }
  return { ...base, status: SCHEDULER_SERVICE_BINARY_STATUSES.current, reason: undefined };
}

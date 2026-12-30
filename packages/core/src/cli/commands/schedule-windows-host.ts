import {
  SCHEDULER_SERVICE_RESTART_COMMAND,
  type SchedulerServiceBinaryReport,
} from "../../scheduler-host/service-binary.ts";
import { log } from "../utils/output.ts";

const guidance = [
  "Windows 计划任务使用 InteractiveToken，请保持当前用户登录。桌面操作还需要解锁屏幕。",
  "受 UAC/UIPI 限制，普通权限的 Roll Server 无法操控以管理员身份运行的窗口。请以普通权限打开目标应用。",
];

export function describeWindowsSchedulerHost(
  installed: boolean,
  binary: SchedulerServiceBinaryReport | undefined,
  error?: string,
) {
  if (error !== undefined) {
    return { status: "unknown", guidance } as const;
  }
  if (!installed) {
    const command =
      binary === undefined ? "roll schedule service install" : SCHEDULER_SERVICE_RESTART_COMMAND;
    return {
      status: "not-installed",
      guidance,
      hint: `尚未安装 Windows 计划任务，请运行 ${command}。`,
    } as const;
  }
  if (!binary?.recorded) {
    return {
      status: "unknown",
      guidance,
      hint: "服务记录缺少宿主信息，无法确认 Windows 调度宿主。",
    } as const;
  }
  const path = binary.recorded.hostAppPath;
  if (path === undefined) {
    return {
      status: "legacy-node",
      guidance,
      hint: "host: node（旧版计划任务）",
    } as const;
  }
  return { status: binary.hostAppExists ? "present" : "missing", path, guidance } as const;
}

export function logWindowsSchedulerHost(
  host: ReturnType<typeof describeWindowsSchedulerHost>,
): void {
  if (host.status === "present") {
    log.info(`host: ${host.path}`);
  } else if ("hint" in host) {
    log.warn(host.hint);
  }
  for (const line of host.guidance) {
    log.info(line);
  }
}

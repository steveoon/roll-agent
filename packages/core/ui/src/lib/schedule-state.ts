import type { ScheduleHostPermissions, ScheduleStatusSummary } from "../types.ts";

export const SCHEDULE_ACTION_PATHS = {
  "service-install": "/api/schedule/service/install",
  "service-restart": "/api/schedule/service/restart",
  "service-uninstall": "/api/schedule/service/uninstall",
  pause: "/api/schedule/pause",
  resume: "/api/schedule/resume",
  extend: "/api/schedule/extend",
  "notify-on-complete": "/api/schedule/notify-on-complete",
  cancel: "/api/schedule/cancel",
  approve: "/api/schedule/approvals/approve",
  reject: "/api/schedule/approvals/reject",
  "test-notification": "/api/schedule/notifications/test",
  "request-permission": "/api/schedule/permissions/request",
  "reveal-host": "/api/schedule/permissions/reveal",
} as const;

export type ScheduleAction = keyof typeof SCHEDULE_ACTION_PATHS;

export interface ScheduleActionPresentation {
  readonly label: string;
  readonly progress: string;
  readonly confirm?: string;
}

const SCHEDULE_ACTION_PRESENTATIONS: Readonly<Record<ScheduleAction, ScheduleActionPresentation>> =
  {
    "service-install": {
      label: "安装服务",
      progress: "正在安装并启动定时任务服务（最长约 1 分钟）…",
    },
    "service-restart": {
      label: "重启服务",
      progress: "正在重启定时任务服务（有任务在执行时会拒绝）…",
    },
    "service-uninstall": {
      label: "卸载服务",
      progress: "正在停止并卸载定时任务服务…",
      confirm: "停止并卸载定时任务服务？所有任务将不再自动运行；账本保留，重新安装后按原计划继续。",
    },
    pause: { label: "暂停", progress: "正在暂停任务…" },
    resume: { label: "恢复", progress: "正在恢复任务并按当前配置重新授权…" },
    extend: { label: "追加轮数", progress: "正在追加轮数并按当前配置重新授权…" },
    "notify-on-complete": { label: "完成通知设置", progress: "正在更新该任务的完成通知策略…" },
    cancel: { label: "取消", progress: "正在取消这次运行…" },
    approve: { label: "放行并续跑", progress: "正在原任务目录精确执行已批准操作并续跑收尾…" },
    reject: { label: "拒绝", progress: "正在拒绝该待确认操作…" },
    "test-notification": {
      label: "发送测试通知",
      progress: "正在向已保存配置中的桌面与 Webhook 通道发送测试通知…",
    },
    "request-permission": {
      label: "授权系统权限",
      progress: "正在以 Roll Server 身份注册系统权限并打开 macOS 系统设置…",
    },
    "reveal-host": {
      label: "在访达中定位 Roll Server",
      progress: "正在访达中定位 Roll Server.app…",
    },
  };

export function describeScheduleAction(action: ScheduleAction): ScheduleActionPresentation {
  return SCHEDULE_ACTION_PRESENTATIONS[action];
}

export const SCHEDULE_ADD_EXAMPLE =
  'roll schedule add "每次触发时要做的事" --name 任务名 --every 30m';

export interface ScheduleActionResultPresentation {
  readonly tone: "success" | "warning";
  readonly message: string;
}

export function describeScheduleActionResult(
  action: ScheduleAction,
  result: Readonly<Record<string, unknown>> | undefined,
): ScheduleActionResultPresentation {
  const label = describeScheduleAction(action).label;
  if (action === "approve") {
    const outcome = typeof result?.outcome === "string" ? result.outcome : undefined;
    const error = typeof result?.error === "string" ? result.error : undefined;
    const remembered =
      typeof result?.rememberedGrant === "object" && result.rememberedGrant !== null
        ? (result.rememberedGrant as Readonly<Record<string, unknown>>)
        : undefined;
    const rememberNote =
      remembered?.applied === true
        ? `（已加入本任务永久允许${typeof remembered.description === "string" ? `：${remembered.description}` : ""}）`
        : typeof remembered?.skippedReason === "string"
          ? `（未加入永久允许：${remembered.skippedReason}）`
          : "";
    if (outcome === "completed") {
      return { tone: "success", message: `已批准操作已成功执行并完成续跑收尾${rememberNote}。` };
    }
    if (outcome === "needs_confirmation") {
      return {
        tone: "warning",
        message: `已批准操作已成功执行${rememberNote}，续跑过程中又遇到新的待确认操作，请继续处理。`,
      };
    }
    if (outcome === "continuation-failed") {
      return {
        tone: "warning",
        message: `已批准操作已成功执行，但模型续跑失败：${error ?? "请查看详情"}。`,
      };
    }
    if (outcome === "policy-denied") {
      return {
        tone: "warning",
        message: error ?? "当前配置策略显式拒绝执行该操作（deny）。",
      };
    }
    if (outcome === "uncertain") {
      return {
        tone: "warning",
        message: "执行中断，结果待核实：请人工核查该操作是否已生效。",
      };
    }
    if (outcome === "already-decided") {
      return { tone: "warning", message: "该待确认项已被处理，未重复执行。" };
    }
    if (outcome === "expired") {
      return { tone: "warning", message: "该待确认项已过期，未执行。" };
    }
    if (outcome === "not-replayable") {
      return { tone: "warning", message: error ?? "该操作不支持离线一键重放。" };
    }
    if (outcome === "execution-failed") {
      return {
        tone: "warning",
        message: `操作执行失败：${error ?? "请查看输出详情"}。`,
      };
    }
  }
  if (action === "reject") {
    const outcome = typeof result?.outcome === "string" ? result.outcome : undefined;
    if (outcome === "rejected") {
      return { tone: "success", message: "已拒绝该待确认操作。" };
    }
    return { tone: "warning", message: "该待确认项已非待处理状态，未重复修改。" };
  }
  if (action === "notify-on-complete") {
    const schedule =
      typeof result?.schedule === "object" && result.schedule !== null
        ? (result.schedule as Readonly<Record<string, unknown>>)
        : undefined;
    const display =
      typeof schedule?.notifyOnCompleteDisplay === "string"
        ? schedule.notifyOnCompleteDisplay
        : undefined;
    return {
      tone: "success",
      message: display ? `已更新完成通知策略为「${display}」。` : "已完成任务完成通知策略更新。",
    };
  }
  if (action === "test-notification") {
    return formatTestNotificationToast(result);
  }
  if (action === "request-permission") {
    const permission = typeof result?.permission === "string" ? result.permission : "";
    const labelName = permission === "screen-recording" ? "录屏与系统录音" : "辅助功能";
    return {
      tone: "success",
      message:
        permission === "screen-recording"
          ? `已打开「${labelName}」设置：请勾选 Roll Server（若列表未出现，点「在访达中定位 Roll Server」直接拖入），完成后点「重启服务」即可生效。`
          : `已打开「${labelName}」设置：请为 Roll Server 开启完整权限（控制整台 Mac 和所有 App），页面将自动刷新状态。`,
    };
  }
  if (action === "reveal-host") {
    if (result?.revealed === true) {
      return {
        tone: "success",
        message:
          "已在访达中高亮 Roll Server.app：直接将其拖入系统设置列表，或在「+」选择框按 ⌘⇧G 粘贴路径即可。",
      };
    }
    return {
      tone: "warning",
      message: "未找到已安装的 Roll Server.app，请先点击上方「安装服务」或「重启服务」。",
    };
  }
  if (action === "extend" && result?.extended === false) {
    return { tone: "success", message: "这次追加轮数已处理，未重复增加额度。" };
  }
  if (result?.unverifiedDescendants === true) {
    return {
      tone: "warning",
      message: `${label}已完成，但当前平台无法验证 exec 后代进程是否全部退出；若有残留子进程请手动检查。`,
    };
  }
  if (result?.authorityChanged === true) {
    return { tone: "success", message: `${label}已完成；权限边界已按当前配置重新授权。` };
  }
  return { tone: "success", message: `${label}已完成。` };
}

export const SCHEDULE_KILL_CONFIRM =
  "终止并取消这次正在执行的运行？会向整个 exec 进程树发送终止信号，并在 5 秒内确认全部退出后才写入取消；确认失败则不会取消。取消不会返还已占用的自动轮数；任务只有在仍启用且有剩余额度时才会继续触发。";

export type ScheduleRunTone = "ok" | "error" | "warn" | "active" | "neutral";

export interface ScheduleRunPresentation {
  readonly label: string;
  readonly tone: ScheduleRunTone;
}

const RUN_STATUS_PRESENTATIONS: Readonly<Record<string, ScheduleRunPresentation>> = {
  pending: { label: "排队中", tone: "neutral" },
  claimed: { label: "已领取", tone: "active" },
  running: { label: "运行中", tone: "active" },
  retry: { label: "等待重试", tone: "warn" },
  completed: { label: "成功", tone: "ok" },
  needs_confirmation: { label: "需人工确认", tone: "warn" },
  failed: { label: "失败", tone: "error" },
};

export function describeRunStatus(status: string): ScheduleRunPresentation {
  return RUN_STATUS_PRESENTATIONS[status] ?? { label: status, tone: "neutral" };
}

export function describeApprovalStatus(row: {
  readonly decision: string;
  readonly executionStatus: string;
  readonly continuationStatus: string;
}): ScheduleRunPresentation {
  if (row.decision === "pending") return { label: "待确认", tone: "warn" };
  if (row.decision === "rejected") return { label: "已拒绝", tone: "neutral" };
  if (row.decision === "expired") return { label: "已过期", tone: "neutral" };
  if (row.executionStatus === "running") return { label: "执行中", tone: "active" };
  if (row.executionStatus === "uncertain") return { label: "结果待核实", tone: "error" };
  if (row.executionStatus === "failed") return { label: "执行失败", tone: "error" };
  if (row.executionStatus === "succeeded") {
    if (row.continuationStatus === "needs_confirmation") {
      return { label: "已执行 · 续跑待确认", tone: "warn" };
    }
    if (row.continuationStatus === "failed") {
      return { label: "已执行 · 续跑失败", tone: "warn" };
    }
    if (row.continuationStatus === "running") {
      return { label: "已执行 · 续跑中", tone: "active" };
    }
    return { label: "已放行并完成", tone: "ok" };
  }
  return { label: "已批准", tone: "ok" };
}

export type InvocationCancelMode = "cancel" | "kill";

export function getInvocationCancelMode(status: string): InvocationCancelMode | undefined {
  if (status === "pending" || status === "claimed" || status === "retry") {
    return "cancel";
  }
  if (status === "running") {
    return "kill";
  }
  return undefined;
}

export function deriveScheduleWarnings(status: ScheduleStatusSummary): readonly string[] {
  const warnings: string[] = [];
  if (status.daemon.requiresRestart === true) {
    warnings.push(
      "正在运行的调度进程版本不兼容：任务与历史仍可查询，写入操作暂不可用。请先重启调度服务；前台 daemon 请停止后重新启动。",
    );
  }
  if (
    status.service.installedDataDir !== undefined &&
    status.service.installedDataDir !== status.dataDir
  ) {
    warnings.push(
      `已安装的调度服务仍固定在旧数据目录 ${status.service.installedDataDir}，当前配置与下方列表读取的是 ${status.dataDir}。旧目录中的任务仍会被执行，但不在下方显示，下方操作也不影响它们；重启服务可切换到当前目录（账本不会自动搬迁）。`,
    );
  }
  if (status.unresolvedPlaceholders !== undefined && status.unresolvedPlaceholders.length > 0) {
    const keys = status.unresolvedPlaceholders;
    const preview = keys.length > 3 ? `${keys.slice(0, 3).join("、")} 等` : keys.join("、");
    warnings.push(
      `有 ${keys.length} 个密钥（${preview}）目前只在你的终端里配置过，后台自动运行的定时任务读取不到它们，运行会因此失败。修复方法：把这些密钥写入文件 ~/.roll-agent/secrets.env（每行一条，格式「名称=值」，并把文件权限设为仅本人可读），保存后下次运行自动生效。`,
    );
  }
  const hostPerms = status.service.hostPermissions;
  if (
    hostPerms !== undefined &&
    !hostPerms.readyForDesktopAutomation &&
    hostPerms.source !== "unavailable"
  ) {
    if (hostPerms.accessibility === "partial") {
      warnings.push(
        "后台 Roll Server 辅助功能目前仅授权了部分 App（macOS 保护覆盖模式），定时任务切换窗口或操作小程序等关联组件会报 -25211。请在下方「后台系统权限」中打开辅助功能，为 Roll Server 改为完整权限（控制整台 Mac 和所有 App）。",
      );
    } else if (hostPerms.accessibility !== "full" || hostPerms.screenRecording !== "granted") {
      warnings.push(
        "后台 Roll Server 尚未配齐 macOS 辅助功能与录屏权限，涉及桌面/如意操控的定时任务将会被系统拦截。请在下方「后台系统权限」一键完成首次配置。",
      );
    }
  }
  if (status.service.metadataStatus === "invalid") {
    warnings.push(
      "定时任务服务 metadata 无效（fail-closed）：修复前所有任务领取都会被阻塞；先卸载再重新安装服务。",
    );
  }
  if (status.service.metadataPhase === "installing") {
    warnings.push("上次服务安装 / 重启 / 更新未完成，恢复前不会领取任何任务；重启服务可恢复。");
  }
  if (!status.service.installed && status.schedules.active > 0) {
    warnings.push("尚未安装定时任务服务：任务不会自动运行，重启电脑后也不会恢复；请安装服务。");
  }
  if (status.service.binary?.status === "outdated" || status.service.binary?.status === "broken") {
    warnings.push(
      status.service.binary.status === "broken"
        ? "定时服务安装时引用的程序已失效，任务无法运行。点击下方「重启服务」即可修复。"
        : "定时服务还在使用安装时的旧版本运行（详见下方「二进制」一栏）。点击下方「重启服务」即可更新到当前版本。",
    );
  }
  if (status.service.installed && status.daemon.liveness !== "running") {
    warnings.push("定时服务已安装，但它的后台进程未在运行。点击下方「重启服务」，或查看日志排查。");
  }
  return warnings;
}

export function deriveRollServerAppPath(
  permissions: Pick<ScheduleHostPermissions, "appPath" | "executablePath">,
): string | undefined {
  if (permissions.appPath !== undefined && permissions.appPath.trim().length > 0) {
    return permissions.appPath.trim();
  }
  const executable = permissions.executablePath?.trim();
  if (executable === undefined || executable.length === 0) {
    return undefined;
  }
  if (executable.endsWith(".app")) {
    return executable;
  }
  const marker = "/Contents/MacOS/";
  const idx = executable.lastIndexOf(marker);
  if (idx > 0) {
    const candidate = executable.slice(0, idx);
    if (candidate.endsWith(".app")) {
      return candidate;
    }
  }
  return undefined;
}

export function isScheduleUnavailableError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error as { status: unknown }).status === 404 &&
    "code" in error &&
    (error as { code: unknown }).code === "schedule_unavailable"
  );
}

/**
 * Strips a redundant leading `<tool>:` or `<tool> ` prefix from an approval summary
 * when the tool badge is already rendered alongside it.
 */
export function formatApprovalSummaryTarget(summary: string, tool: string): string | undefined {
  const trimmed = summary.trim();
  if (trimmed.length === 0 || trimmed === tool) {
    return undefined;
  }
  const colonPrefix = `${tool}:`;
  if (trimmed.startsWith(colonPrefix)) {
    const rest = trimmed.slice(colonPrefix.length).trim();
    return rest.length > 0 ? rest : undefined;
  }
  const spacePrefix = `${tool} `;
  if (trimmed.startsWith(spacePrefix)) {
    const rest = trimmed.slice(spacePrefix.length).trim();
    return rest.length > 0 ? rest : undefined;
  }
  return trimmed;
}

export function formatApprovalInputPreview(inputJson: string): string {
  try {
    return JSON.stringify(JSON.parse(inputJson), null, 2);
  } catch {
    return inputJson;
  }
}

interface TestChannelPayload {
  readonly attempted: boolean;
  readonly ok: boolean;
  readonly skippedReason?: string;
  readonly error?: string;
}

function readTestChannel(value: unknown): TestChannelPayload | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.attempted !== "boolean" || typeof record.ok !== "boolean") {
    return undefined;
  }
  return {
    attempted: record.attempted,
    ok: record.ok,
    ...(typeof record.skippedReason === "string" ? { skippedReason: record.skippedReason } : {}),
    ...(typeof record.error === "string" ? { error: record.error } : {}),
  };
}

function formatTestChannelPart(label: string, channel: TestChannelPayload | undefined): string {
  if (channel === undefined) return `${label}：未知`;
  if (!channel.attempted) return `${label}：未启用`;
  if (channel.ok) return `${label}：已发送`;
  return `${label}：失败（${channel.error ?? "未知错误"}）`;
}

function formatTestNotificationToast(
  result: Readonly<Record<string, unknown>> | undefined,
): ScheduleActionResultPresentation {
  const desktop = readTestChannel(result?.desktop);
  const webhook = readTestChannel(result?.webhook);
  const format = typeof result?.webhookFormat === "string" ? result.webhookFormat : "webhook";
  const parts = [
    formatTestChannelPart("桌面通知", desktop),
    formatTestChannelPart(`Webhook (${format})`, webhook),
  ];
  if (desktop !== undefined && webhook !== undefined && !desktop.attempted && !webhook.attempted) {
    return {
      tone: "warning",
      message: "未启用任何通知通道：请在「定时任务」配置中开启桌面通知或设置 Webhook 地址后保存。",
    };
  }
  if (result?.ok === true) {
    return { tone: "success", message: `测试通知已发送（${parts.join("；")}）。` };
  }
  return { tone: "warning", message: `测试通知未全部成功（${parts.join("；")}）。` };
}

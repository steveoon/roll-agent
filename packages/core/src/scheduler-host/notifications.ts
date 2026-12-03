import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import type { ScheduleApprovalRecord, ScheduleStore } from "@roll-agent/runtime";
import { hasUnresolvedEnvPlaceholder } from "../config/helpers.ts";
import type { RollConfig } from "../config/schema.ts";

export type SchedulerNotificationsConfig = RollConfig["scheduler"]["notifications"];

const NOTIFICATION_TIMEOUT_MS = 5_000;

export interface ApprovalNotificationSummary {
  readonly id: string;
  readonly tool: string;
  readonly reason: string;
  readonly replayable: boolean;
  readonly expiresAt: string;
}

export interface ApprovalNotificationPayload {
  readonly event: "schedule.approval_required";
  readonly timestamp: string;
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly invocationId: string;
  readonly approvals: readonly ApprovalNotificationSummary[];
  readonly actionHint: string;
}

export interface DesktopNotificationMessage {
  readonly title: string;
  readonly body: string;
}

export interface ApprovalNotificationDeps {
  readonly platform?: NodeJS.Platform;
  readonly sendDesktop?: (message: DesktopNotificationMessage) => Promise<void>;
  readonly fetchFn?: typeof fetch;
  readonly warn?: (message: string) => void;
  readonly now?: () => number;
}

export interface DispatchApprovalNotificationsResult {
  readonly eligibleIds: readonly string[];
  readonly desktopSent: boolean;
  readonly webhookSent: boolean;
}

export interface NotificationChannelTestResult {
  readonly attempted: boolean;
  readonly ok: boolean;
  readonly skippedReason?: string;
  readonly error?: string;
}

export interface SendTestApprovalNotificationResult {
  readonly ok: boolean;
  readonly webhookFormat: SchedulerNotificationsConfig["webhookFormat"];
  readonly desktop: NotificationChannelTestResult;
  readonly webhook: NotificationChannelTestResult;
}

/**
 * Computes the Feishu custom bot HMAC-SHA256 signature.
 * Per Feishu docs, `timestamp + "\n" + secret` is used as the HMAC key with an empty message body.
 */
export function computeFeishuWebhookSign(timestampSec: string, secret: string): string {
  return createHmac("sha256", `${timestampSec}\n${secret}`).update("").digest("base64");
}

function defaultReasonLabel(reason: string | undefined): string {
  const trimmed = reason?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "需人工确认";
}

function buildActionHint(approvals: readonly ScheduleApprovalRecord[]): string {
  const first = approvals[0];
  if (approvals.length === 1 && first !== undefined) {
    return first.replayable
      ? `执行 roll schedule approve ${first.id} 或打开 roll ui 处理`
      : `执行 roll schedule approvals 或打开 roll ui 查看`;
  }
  return "执行 roll schedule approve 或打开 roll ui 查看待确认操作";
}

/**
 * Intentionally omits command text and raw tool inputs so lock screens and shared group webhooks
 * never leak tokens, headers, or customer payloads.
 */
export function buildRedactedApprovalNotification(
  approvals: readonly ScheduleApprovalRecord[],
  nowMs: number = Date.now(),
): { readonly desktop: DesktopNotificationMessage; readonly payload: ApprovalNotificationPayload } {
  const first = approvals[0];
  if (first === undefined) {
    throw new Error("buildRedactedApprovalNotification requires at least one approval");
  }
  const actionHint = buildActionHint(approvals);
  const items: ApprovalNotificationSummary[] = approvals.map((approval) => ({
    id: approval.id,
    tool: `${approval.agentName}.${approval.toolName}`,
    reason: defaultReasonLabel(approval.reason),
    replayable: approval.replayable,
    expiresAt: new Date(approval.expiresAtMs).toISOString(),
  }));
  const title = `Roll 定时任务待放行 · ${first.scheduleName}`;
  const summaryLine =
    items.length === 1 && items[0] !== undefined
      ? `${items[0].tool}（${items[0].reason}） · ${items[0].id}`
      : `${String(items.length)} 项操作待确认（${items
          .slice(0, 2)
          .map((item) => item.tool)
          .join("、")}${items.length > 2 ? " 等" : ""}）`;
  const body = `${summaryLine}\n${actionHint}`;
  return {
    desktop: { title, body },
    payload: {
      event: "schedule.approval_required",
      timestamp: new Date(nowMs).toISOString(),
      scheduleId: first.scheduleId,
      scheduleName: first.scheduleName,
      invocationId: first.invocationId,
      approvals: items,
      actionHint,
    },
  };
}

export function formatFeishuNotificationText(payload: ApprovalNotificationPayload): string {
  const lines = [
    `[Roll 定时任务待放行] ${payload.scheduleName}`,
    ...payload.approvals.map((item) => `- ${item.tool}（${item.reason}） · ID: ${item.id}`),
    `处理入口：${payload.actionHint}`,
  ];
  return lines.join("\n");
}

function runExecFile(
  file: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: NOTIFICATION_TIMEOUT_MS,
        windowsHide: true,
        ...(env !== undefined ? { env } : {}),
      },
      (error) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve();
      },
    );
  });
}

async function sendNativeDesktopNotification(
  message: DesktopNotificationMessage,
  platform: NodeJS.Platform,
): Promise<void> {
  if (platform === "darwin") {
    // Pass title/body via argv so untrusted task names can never inject AppleScript syntax.
    await runExecFile("osascript", [
      "-e",
      "on run argv",
      "-e",
      "display notification (item 2 of argv) with title (item 1 of argv)",
      "-e",
      "end run",
      "--",
      message.title,
      message.body,
    ]);
    return;
  }
  if (platform === "win32") {
    const script = [
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
      "$template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
      "$nodes = $template.GetElementsByTagName('text')",
      "$nodes.Item(0).AppendChild($template.CreateTextNode($env:ROLL_NOTIFY_TITLE)) | Out-Null",
      "$nodes.Item(1).AppendChild($template.CreateTextNode($env:ROLL_NOTIFY_BODY)) | Out-Null",
      "$toast = [Windows.UI.Notifications.ToastNotification]::new($template)",
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Roll Agent').Show($toast)",
    ].join("; ");
    await runExecFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      ...process.env,
      ROLL_NOTIFY_TITLE: message.title,
      ROLL_NOTIFY_BODY: message.body,
    });
    return;
  }
  await runExecFile("notify-send", [message.title, message.body]);
}

function assertUsableWebhookUrl(webhookUrl: string): string {
  const trimmed = webhookUrl.trim();
  if (hasUnresolvedEnvPlaceholder(trimmed)) {
    throw new Error(
      "scheduler.notifications.webhook-url 含未解析的环境变量占位符，请先设置环境变量或写入 ~/.roll-agent/secrets.env",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("scheduler.notifications.webhook-url 不是合法的 URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `scheduler.notifications.webhook-url 仅支持 http/https 协议（当前为 ${parsed.protocol}）`,
    );
  }
  return trimmed;
}

function buildFeishuSignedBody(
  text: string,
  secret: string | undefined,
  nowMs: number,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    msg_type: "text",
    content: { text },
  };
  if (secret === undefined) {
    return base;
  }
  const trimmedSecret = secret.trim();
  if (trimmedSecret.length === 0) {
    return base;
  }
  if (hasUnresolvedEnvPlaceholder(trimmedSecret)) {
    throw new Error(
      "scheduler.notifications.webhook-secret 含未解析的环境变量占位符，请先设置环境变量或写入 ~/.roll-agent/secrets.env",
    );
  }
  const timestamp = String(Math.floor(nowMs / 1_000));
  return {
    timestamp,
    sign: computeFeishuWebhookSign(timestamp, trimmedSecret),
    ...base,
  };
}

async function assertFeishuBusinessSuccess(response: Response): Promise<void> {
  let rawText: string;
  try {
    rawText = await response.text();
  } catch {
    return;
  }
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return;
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.code === "number" && record.code !== 0) {
    const detail =
      typeof record.msg === "string" && record.msg.trim().length > 0
        ? record.msg.trim()
        : "请检查飞书机器人关键词、签名密钥或 Webhook 地址";
    throw new Error(`飞书 Webhook 返回错误（code=${String(record.code)}）：${detail}`);
  }
  if (typeof record.StatusCode === "number" && record.StatusCode !== 0) {
    const detail =
      typeof record.StatusMessage === "string" && record.StatusMessage.trim().length > 0
        ? record.StatusMessage.trim()
        : "请检查飞书机器人关键词、签名密钥或 Webhook 地址";
    throw new Error(`飞书 Webhook 返回错误（StatusCode=${String(record.StatusCode)}）：${detail}`);
  }
}

async function postWebhookPayload(input: {
  readonly config: SchedulerNotificationsConfig;
  readonly body: Record<string, unknown>;
  readonly fetchFn: typeof fetch;
}): Promise<boolean> {
  if (input.config.webhookUrl === undefined) return false;
  const targetUrl = assertUsableWebhookUrl(input.config.webhookUrl);
  const response = await input.fetchFn(targetUrl, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(input.body),
    signal: AbortSignal.timeout(NOTIFICATION_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Webhook 返回 HTTP ${String(response.status)}`);
  }
  if (input.config.webhookFormat === "feishu") {
    await assertFeishuBusinessSuccess(response);
  }
  return true;
}

async function sendWebhookNotification(
  config: SchedulerNotificationsConfig,
  payload: ApprovalNotificationPayload,
  fetchFn: typeof fetch,
  nowMs: number,
): Promise<boolean> {
  if (config.webhookUrl === undefined) return false;
  const body: Record<string, unknown> =
    config.webhookFormat === "feishu"
      ? buildFeishuSignedBody(formatFeishuNotificationText(payload), config.webhookSecret, nowMs)
      : { ...payload };
  return postWebhookPayload({ config, body, fetchFn });
}

export async function dispatchApprovalNotifications(input: {
  readonly store: Pick<ScheduleStore, "hasRecentApprovalNotification" | "markApprovalsNotified">;
  readonly approvals: readonly ScheduleApprovalRecord[];
  readonly config: SchedulerNotificationsConfig;
  readonly deps?: ApprovalNotificationDeps;
}): Promise<DispatchApprovalNotificationsResult> {
  const nowMs = input.deps?.now?.() ?? Date.now();
  const warn = input.deps?.warn ?? (() => {});
  const eligible = input.approvals.filter((approval) => {
    if (input.config.cooldownMs <= 0) return true;
    const sinceMs = Math.max(0, nowMs - input.config.cooldownMs);
    return !input.store.hasRecentApprovalNotification(
      approval.scheduleId,
      approval.inputHash,
      sinceMs,
    );
  });
  if (eligible.length === 0) {
    return { eligibleIds: [], desktopSent: false, webhookSent: false };
  }

  const { desktop, payload } = buildRedactedApprovalNotification(eligible, nowMs);
  const platform = input.deps?.platform ?? process.platform;
  const sendDesktop =
    input.deps?.sendDesktop ?? ((msg) => sendNativeDesktopNotification(msg, platform));
  const fetchFn = input.deps?.fetchFn ?? fetch;

  let desktopSent = false;
  let webhookSent = false;

  if (input.config.desktop) {
    try {
      await sendDesktop(desktop);
      desktopSent = true;
    } catch (error) {
      warn(
        `定时任务待确认桌面通知发送失败（已忽略）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (input.config.webhookUrl !== undefined) {
    try {
      webhookSent = await sendWebhookNotification(input.config, payload, fetchFn, nowMs);
    } catch (error) {
      warn(
        `定时任务待确认 Webhook 通知发送失败（已忽略）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (desktopSent || webhookSent) {
    try {
      input.store.markApprovalsNotified(
        eligible.map((item) => item.id),
        nowMs,
      );
    } catch (error) {
      warn(
        `记录审批通知时间戳失败（已忽略）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    eligibleIds: eligible.map((item) => item.id),
    desktopSent,
    webhookSent,
  };
}

/**
 * Sends one live connectivity test message across configured notification channels (desktop and/or
 * external webhook) without mutating the approval ledger or triggering cooldown suppression.
 */
export async function sendTestApprovalNotification(input: {
  readonly config: SchedulerNotificationsConfig;
  readonly deps?: ApprovalNotificationDeps;
}): Promise<SendTestApprovalNotificationResult> {
  const nowMs = input.deps?.now?.() ?? Date.now();
  const timestamp = new Date(nowMs).toISOString();
  const platform = input.deps?.platform ?? process.platform;
  const sendDesktop =
    input.deps?.sendDesktop ?? ((msg) => sendNativeDesktopNotification(msg, platform));
  const fetchFn = input.deps?.fetchFn ?? fetch;

  let desktop: NotificationChannelTestResult;
  if (!input.config.desktop) {
    desktop = {
      attempted: false,
      ok: false,
      skippedReason: "已关闭本机桌面通知（scheduler.notifications.desktop=false）",
    };
  } else {
    try {
      await sendDesktop({
        title: "Roll 定时任务待放行 · 测试通知",
        body: `通知连通性测试成功（${timestamp}）`,
      });
      desktop = { attempted: true, ok: true };
    } catch (error) {
      desktop = {
        attempted: true,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  let webhook: NotificationChannelTestResult;
  if (input.config.webhookUrl === undefined) {
    webhook = {
      attempted: false,
      ok: false,
      skippedReason: "未配置外部 Webhook（scheduler.notifications.webhook-url）",
    };
  } else {
    try {
      const text = [
        "[Roll 定时任务待放行] 通知连通性测试",
        "- 这是一条来自 Roll 的测试通知，用于验证定时任务待确认 Webhook 配置（含关键词/签名）是否正常。",
        `- 发送时间：${timestamp}`,
      ].join("\n");
      const body: Record<string, unknown> =
        input.config.webhookFormat === "feishu"
          ? buildFeishuSignedBody(text, input.config.webhookSecret, nowMs)
          : {
              event: "schedule.approval_test",
              timestamp,
              message: "Roll 定时任务待确认通知连通性测试",
            };
      await postWebhookPayload({ config: input.config, body, fetchFn });
      webhook = { attempted: true, ok: true };
    } catch (error) {
      webhook = {
        attempted: true,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const attemptedCount = (desktop.attempted ? 1 : 0) + (webhook.attempted ? 1 : 0);
  const allAttemptedOk = (!desktop.attempted || desktop.ok) && (!webhook.attempted || webhook.ok);
  return {
    ok: attemptedCount > 0 && allAttemptedOk,
    webhookFormat: input.config.webhookFormat,
    desktop,
    webhook,
  };
}

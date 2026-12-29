import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import {
  SCHEDULE_COMPLETION_NOTIFICATION_MODES,
  type InvocationRecord,
  type ScheduleApprovalRecord,
  type ScheduleCompletionNotificationMode,
  type ScheduleRecord,
  type ScheduleStore,
} from "@roll-agent/runtime";
import { hasUnresolvedEnvPlaceholder } from "../config/helpers.ts";
import type { RollConfig } from "../config/schema.ts";

export type SchedulerNotificationsConfig = RollConfig["scheduler"]["notifications"];

const NOTIFICATION_TIMEOUT_MS = 5_000;
const MAX_FEISHU_CARD_APPROVAL_ITEMS = 5;

const FEISHU_CARD_HEADER_TEMPLATES = {
  orange: "orange",
  green: "green",
} as const;
type FeishuCardHeaderTemplate =
  (typeof FEISHU_CARD_HEADER_TEMPLATES)[keyof typeof FEISHU_CARD_HEADER_TEMPLATES];

const FEISHU_CARD_TAG_COLORS = {
  orange: "orange",
  green: "green",
  neutral: "neutral",
} as const;
type FeishuCardTagColor = (typeof FEISHU_CARD_TAG_COLORS)[keyof typeof FEISHU_CARD_TAG_COLORS];

export interface FeishuPlainText {
  readonly tag: "plain_text";
  readonly content: string;
}

export interface FeishuStandardIcon {
  readonly tag: "standard_icon";
  readonly token: string;
  readonly color?: string;
}

export interface FeishuHeaderTextTag {
  readonly tag: "text_tag";
  readonly text: FeishuPlainText;
  readonly color: FeishuCardTagColor;
}

export interface FeishuMarkdownElement {
  readonly tag: "markdown";
  readonly content: string;
  readonly text_size?: "normal" | "notation";
}

export interface FeishuColumn {
  readonly tag: "column";
  readonly width: "weighted";
  readonly weight: number;
  readonly background_style?: string;
  readonly padding?: string;
  readonly vertical_spacing?: string;
  readonly elements: readonly FeishuCardElement[];
}

export interface FeishuColumnSetElement {
  readonly tag: "column_set";
  readonly flex_mode: "none";
  readonly horizontal_spacing?: string;
  readonly background_style?: string;
  readonly columns: readonly FeishuColumn[];
}

export type FeishuCardElement = FeishuMarkdownElement | FeishuColumnSetElement;

export interface FeishuInteractiveCard {
  readonly schema: "2.0";
  readonly config: {
    readonly update_multi: true;
    readonly width_mode: "default";
    readonly summary: { readonly content: string };
  };
  readonly header: {
    readonly title: FeishuPlainText;
    readonly subtitle?: FeishuPlainText;
    readonly template: FeishuCardHeaderTemplate;
    readonly icon: FeishuStandardIcon;
    readonly text_tag_list?: readonly FeishuHeaderTextTag[];
  };
  readonly body: {
    readonly direction: "vertical";
    readonly padding: string;
    readonly vertical_spacing: string;
    readonly elements: readonly FeishuCardElement[];
  };
}

export interface FeishuWebhookCardBody {
  readonly timestamp?: string;
  readonly sign?: string;
  readonly msg_type: "interactive";
  readonly card: FeishuInteractiveCard;
}

export const COMPLETION_NOTIFICATION_SOURCES = {
  scheduled: "scheduled",
  approvalContinuation: "approval_continuation",
} as const;
export type CompletionNotificationSource =
  (typeof COMPLETION_NOTIFICATION_SOURCES)[keyof typeof COMPLETION_NOTIFICATION_SOURCES];

export interface CompletionNotificationRoundsSummary {
  /** 1-based scheduled round number of this specific invocation. */
  readonly round: number;
  /** Current max-rounds cap of the schedule, or null for unlimited schedules. */
  readonly max: number | null;
  /** Whether this invocation itself reached the current max-rounds cap (`max !== null && round >= max`). */
  readonly isFinal: boolean;
}

export interface CompletionNotificationInput {
  readonly source: CompletionNotificationSource;
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly invocationId: string;
  readonly attempt: number;
  readonly completedAtMs: number;
  readonly durationMs?: number;
  readonly rounds?: CompletionNotificationRoundsSummary;
  readonly approvalId?: string;
  readonly continuationThreadId?: string;
}

export interface CompletionNotificationPayload {
  readonly event: "schedule.run_completed";
  readonly timestamp: string;
  readonly source: CompletionNotificationSource;
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly invocationId: string;
  readonly attempt: number;
  readonly durationMs?: number;
  readonly rounds?: CompletionNotificationRoundsSummary;
  readonly approvalId?: string;
  readonly continuationThreadId?: string;
  readonly viewHint: string;
}

export interface DispatchCompletionNotificationsResult {
  readonly enabled: boolean;
  readonly claimed: boolean;
  readonly desktopSent: boolean;
  readonly webhookSent: boolean;
}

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

function normalizeSingleLine(text: string, maxLength = 80): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxLength - 1))}…`;
}

const FEISHU_MARKDOWN_ESCAPE_MAP: Readonly<Record<string, string>> = {
  "<": "&#60;",
  ">": "&#62;",
  "*": "&#42;",
  _: "&#95;",
  "~": "&#126;",
  "`": "&#96;",
  "[": "&#91;",
  "]": "&#93;",
};

function escapeFeishuMarkdown(text: string): string {
  return text.replace(/[\r\n]+/gu, " ").replace(/[<>*_~`[\]]/gu, (ch) => {
    return FEISHU_MARKDOWN_ESCAPE_MAP[ch] ?? ch;
  });
}

function formatInlineCode(text: string): string {
  const safe = text
    .replace(/[\r\n]+/gu, " ")
    .trim()
    .replace(/`/gu, "'");
  return `\`${safe}\``;
}

function formatNotificationTimestamp(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const pad2 = (value: number): string => String(value).padStart(2, "0");
  const year = String(date.getFullYear());
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hours = pad2(date.getHours());
  const minutes = pad2(date.getMinutes());
  const offsetMin = -date.getTimezoneOffset();
  let tzLabel = "UTC";
  if (offsetMin !== 0) {
    const sign = offsetMin > 0 ? "+" : "-";
    const absMin = Math.abs(offsetMin);
    const offsetHours = Math.floor(absMin / 60);
    const remMin = absMin % 60;
    tzLabel =
      remMin === 0
        ? `UTC${sign}${String(offsetHours)}`
        : `UTC${sign}${String(offsetHours)}:${pad2(remMin)}`;
  }
  return `${year}-${month}-${day} ${hours}:${minutes} (${tzLabel})`;
}

function formatIsoTimestampForDisplay(iso: string): string {
  const parsedMs = Date.parse(iso);
  if (Number.isNaN(parsedMs)) {
    return iso;
  }
  return formatNotificationTimestamp(parsedMs);
}

function formatDurationCompact(durationMs: number): string {
  const safeMs = Math.max(0, Math.round(durationMs));
  if (safeMs < 1_000) {
    return "< 1s";
  }
  const totalSeconds = Math.round(safeMs / 1_000);
  if (totalSeconds < 60) {
    return `${String(totalSeconds)}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const remSeconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return remSeconds === 0
      ? `${String(totalMinutes)}m`
      : `${String(totalMinutes)}m ${String(remSeconds)}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  return remMinutes === 0 ? `${String(hours)}h` : `${String(hours)}h ${String(remMinutes)}m`;
}

/**
 * Resolves whether completion notifications are enabled for a task by combining its per-schedule
 * override (`on` / `off` / `inherit`) with the global `scheduler.notifications.onComplete` flag.
 */
export function resolveCompletionNotificationEnabled(
  config: Pick<SchedulerNotificationsConfig, "onComplete">,
  notifyOnComplete: ScheduleCompletionNotificationMode | undefined,
): boolean {
  if (notifyOnComplete === SCHEDULE_COMPLETION_NOTIFICATION_MODES.on) {
    return true;
  }
  if (notifyOnComplete === SCHEDULE_COMPLETION_NOTIFICATION_MODES.off) {
    return false;
  }
  return config.onComplete === true;
}

/**
 * Summarizes the specific invocation's own 1-based round number against the schedule's current
 * round cap. Intentionally avoids falling back to `schedule.roundsStarted`, which reflects the
 * schedule's cumulative counter and would mislabel an earlier delayed approval continuation.
 */
export function summarizeScheduleRoundsForNotification(
  schedule: Pick<ScheduleRecord, "maxRounds"> | undefined,
  invocation: Pick<InvocationRecord, "roundNumber"> | undefined,
): CompletionNotificationRoundsSummary | undefined {
  if (schedule === undefined || invocation?.roundNumber === undefined) {
    return undefined;
  }
  const round = invocation.roundNumber;
  const max = schedule.maxRounds ?? null;
  return {
    round,
    max,
    isFinal: max !== null && round >= max,
  };
}

function buildCompletionViewHint(input: CompletionNotificationInput): string {
  if (input.source === COMPLETION_NOTIFICATION_SOURCES.approvalContinuation) {
    return input.continuationThreadId !== undefined
      ? `执行 roll chat --view ${input.continuationThreadId}，或在 roll ui「定时任务管理 → 待确认操作」查看`
      : "执行 roll schedule approvals --all，或在 roll ui「定时任务管理 → 待确认操作」查看";
  }
  return `执行 roll schedule inspect ${input.invocationId}，或在 roll ui「定时任务管理 → 最近运行」查看`;
}

/**
 * Intentionally omits model output text (`outputExcerpt`), prompts, cwd, and tool inputs so lock
 * screens and shared group webhooks never leak business payloads or internal diagnostics.
 */
export function buildRedactedCompletionNotification(input: CompletionNotificationInput): {
  readonly desktop: DesktopNotificationMessage;
  readonly payload: CompletionNotificationPayload;
} {
  const viewHint = buildCompletionViewHint(input);
  const timestamp = new Date(input.completedAtMs).toISOString();
  const formattedTime = formatNotificationTimestamp(input.completedAtMs);
  const metaParts: string[] = [];
  if (input.durationMs !== undefined && Number.isFinite(input.durationMs)) {
    metaParts.push(`耗时 ${formatDurationCompact(input.durationMs)}`);
  }
  if (input.rounds !== undefined && input.rounds.max !== null) {
    metaParts.push(
      input.rounds.isFinal
        ? `第 ${String(input.rounds.round)}/${String(input.rounds.max)} 轮（最后一轮）`
        : `第 ${String(input.rounds.round)}/${String(input.rounds.max)} 轮`,
    );
  }
  if (metaParts.length === 0 && formattedTime.length > 0) {
    metaParts.push(`完成于 ${formattedTime}`);
  }
  const title =
    input.source === COMPLETION_NOTIFICATION_SOURCES.approvalContinuation
      ? `Roll 定时任务续跑完成 · ${input.scheduleName}`
      : `Roll 定时任务已完成 · ${input.scheduleName}`;
  const body = `${metaParts.join(" · ")}\n${viewHint}`;
  const payload: CompletionNotificationPayload = {
    event: "schedule.run_completed",
    timestamp,
    source: input.source,
    scheduleId: input.scheduleId,
    scheduleName: input.scheduleName,
    invocationId: input.invocationId,
    attempt: input.attempt,
    ...(input.durationMs !== undefined && Number.isFinite(input.durationMs)
      ? { durationMs: Math.max(0, Math.round(input.durationMs)) }
      : {}),
    ...(input.rounds !== undefined ? { rounds: input.rounds } : {}),
    ...(input.approvalId !== undefined ? { approvalId: input.approvalId } : {}),
    ...(input.continuationThreadId !== undefined
      ? { continuationThreadId: input.continuationThreadId }
      : {}),
    viewHint,
  };
  return { desktop: { title, body }, payload };
}

function buildActionHint(approvals: readonly ScheduleApprovalRecord[]): string {
  const first = approvals[0];
  if (approvals.length === 1 && first !== undefined) {
    return first.replayable
      ? `执行 roll schedule approve ${first.id}，或在 roll ui / roll chat (/approvals) 处理`
      : `该操作需手动处理，请运行 roll schedule approvals 或打开 roll ui 查看`;
  }
  const hasReplayable = approvals.some((approval) => approval.replayable);
  return hasReplayable
    ? "执行 roll schedule approve，或在 roll ui / roll chat (/approvals) 处理"
    : "以上操作需手动处理，请运行 roll schedule approvals 或打开 roll ui 查看";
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

function buildSingleColumnBlock(input: {
  readonly backgroundStyle: string;
  readonly verticalSpacing: string;
  readonly elements: readonly FeishuCardElement[];
}): FeishuColumnSetElement {
  return {
    tag: "column_set",
    flex_mode: "none",
    background_style: input.backgroundStyle,
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        background_style: input.backgroundStyle,
        padding: "12px",
        vertical_spacing: input.verticalSpacing,
        elements: input.elements,
      },
    ],
  };
}

function buildFeishuApprovalExpiryCaption(
  approvals: readonly ApprovalNotificationSummary[],
): string {
  const parsedMsList = approvals
    .map((item) => Date.parse(item.expiresAt))
    .filter((value) => !Number.isNaN(value));
  if (parsedMsList.length === 0) {
    const first = approvals[0];
    return first !== undefined ? `有效期至 ${escapeFeishuMarkdown(first.expiresAt)}` : "";
  }
  const minMs = Math.min(...parsedMsList);
  const maxMs = Math.max(...parsedMsList);
  const prefix = approvals.length > 1 && minMs !== maxMs ? "最早有效期至" : "有效期至";
  return `${prefix} ${formatNotificationTimestamp(minMs)}`;
}

/**
 * Builds a Feishu Card JSON 2.0 interactive card for redacted schedule approval reminders.
 * Naturally includes `Roll` and `待放行` so Feishu custom bot keyword rules continue to match.
 */
export function buildFeishuApprovalCard(
  payload: ApprovalNotificationPayload,
): FeishuInteractiveCard {
  const approvals = payload.approvals;
  const first = approvals[0];
  if (first === undefined) {
    throw new Error("buildFeishuApprovalCard requires at least one approval");
  }

  const scheduleLabel = normalizeSingleLine(payload.scheduleName, 72);
  const isSingle = approvals.length === 1;
  const hasReplayable = approvals.some((item) => item.replayable);
  const hasNonReplayable = approvals.some((item) => !item.replayable);
  const allNonReplayable = !hasReplayable;

  const summaryContent = isSingle
    ? `[Roll 待放行] ${scheduleLabel} · ${normalizeSingleLine(first.tool, 48)}${first.replayable ? "" : "（需手动处理）"}`
    : `[Roll 待放行] ${scheduleLabel} · ${String(approvals.length)} 项操作`;

  const headerTags: FeishuHeaderTextTag[] = [];
  if (isSingle && !first.replayable) {
    headerTags.push({
      tag: "text_tag",
      text: { tag: "plain_text", content: "需手动处理" },
      color: FEISHU_CARD_TAG_COLORS.orange,
    });
  } else if (!isSingle) {
    headerTags.push({
      tag: "text_tag",
      text: {
        tag: "plain_text",
        content: allNonReplayable
          ? `${String(approvals.length)} 项 · 需手动处理`
          : `${String(approvals.length)} 项`,
      },
      color: FEISHU_CARD_TAG_COLORS.orange,
    });
  }

  const detailElements: FeishuCardElement[] = [];
  if (isSingle) {
    const expiryText = formatIsoTimestampForDisplay(first.expiresAt);
    const metaLine = first.replayable
      ? `有效期至 ${escapeFeishuMarkdown(expiryText)}`
      : `编号 ${formatInlineCode(first.id)} · 有效期至 ${escapeFeishuMarkdown(expiryText)}`;
    detailElements.push(
      {
        tag: "markdown",
        content: formatInlineCode(first.tool),
      },
      {
        tag: "markdown",
        content: `原因：${escapeFeishuMarkdown(first.reason)}`,
      },
      {
        tag: "markdown",
        text_size: "notation",
        content: `<font color='grey'>${metaLine}</font>`,
      },
    );
  } else {
    const visibleItems = approvals.slice(0, MAX_FEISHU_CARD_APPROVAL_ITEMS);
    visibleItems.forEach((item, index) => {
      // 全部不可重放时已在顶栏统一标注，避免逐条重复贴标签；混合场景只标例外项
      const itemTag =
        hasReplayable && !item.replayable
          ? "  <text_tag color='neutral'>需手动处理</text_tag>"
          : "";
      detailElements.push({
        tag: "markdown",
        content: `${String(index + 1)}. ${formatInlineCode(item.tool)}${itemTag}\n<font color='grey'>${escapeFeishuMarkdown(item.reason)} · ${formatInlineCode(item.id)}</font>`,
      });
    });
    const footerParts: string[] = [];
    const hiddenCount = approvals.length - visibleItems.length;
    if (hiddenCount > 0) {
      footerParts.push(`其余 ${String(hiddenCount)} 项请在本机查看`);
    }
    const expiryCaption = buildFeishuApprovalExpiryCaption(approvals);
    if (expiryCaption.length > 0) {
      footerParts.push(expiryCaption);
    }
    if (footerParts.length > 0) {
      detailElements.push({
        tag: "markdown",
        text_size: "notation",
        content: `<font color='grey'>${footerParts.join(" · ")}</font>`,
      });
    }
  }

  const localEntryLines = [
    `Roll UI：${formatInlineCode("roll ui")} → 定时任务管理 → 待确认操作`,
    `对话：${formatInlineCode("roll chat")} 输入 ${formatInlineCode("/approvals")}`,
  ];
  const nextStepElements: FeishuCardElement[] = [{ tag: "markdown", content: "**处理方式**" }];
  if (isSingle && first.replayable) {
    nextStepElements.push({
      tag: "markdown",
      content: [
        `终端：${formatInlineCode(`roll schedule approve ${first.id}`)}`,
        ...localEntryLines,
      ].join("\n"),
    });
  } else if (isSingle && !first.replayable) {
    nextStepElements.push({
      tag: "markdown",
      content: [
        "该操作无法自动重放，请在本机查看详情后手动处理。",
        `终端：${formatInlineCode("roll schedule approvals")}`,
        ...localEntryLines,
      ].join("\n"),
    });
  } else if (hasReplayable) {
    nextStepElements.push({
      tag: "markdown",
      content: [
        `终端：${formatInlineCode("roll schedule approve")}（可接编号逐项放行）`,
        ...localEntryLines,
      ].join("\n"),
    });
    if (hasNonReplayable) {
      nextStepElements.push({
        tag: "markdown",
        text_size: "notation",
        content:
          "<font color='grey'>标注「需手动处理」的操作无法自动重放，需查看后手动执行。</font>",
      });
    }
  } else {
    nextStepElements.push({
      tag: "markdown",
      content: [
        "以上操作均无法自动重放，请在本机查看详情后手动处理。",
        `终端：${formatInlineCode("roll schedule approvals")}`,
        ...localEntryLines,
      ].join("\n"),
    });
  }

  return {
    schema: "2.0",
    config: {
      update_multi: true,
      width_mode: "default",
      summary: { content: summaryContent },
    },
    header: {
      title: { tag: "plain_text", content: "Roll 定时任务待放行" },
      subtitle: { tag: "plain_text", content: scheduleLabel },
      template: FEISHU_CARD_HEADER_TEMPLATES.orange,
      icon: { tag: "standard_icon", token: "approval_colorful" },
      ...(headerTags.length > 0 ? { text_tag_list: headerTags } : {}),
    },
    body: {
      direction: "vertical",
      padding: "12px 12px 16px 12px",
      vertical_spacing: "12px",
      elements: [
        buildSingleColumnBlock({
          backgroundStyle: "orange-50",
          verticalSpacing: isSingle ? "6px" : "8px",
          elements: detailElements,
        }),
        buildSingleColumnBlock({
          backgroundStyle: "grey-50",
          verticalSpacing: "6px",
          elements: nextStepElements,
        }),
        {
          tag: "markdown",
          text_size: "notation",
          content: "<font color='grey'>已隐藏具体命令与参数，完整内容请在本机查看。</font>",
        },
      ],
    },
  };
}

/**
 * Builds a Feishu Card JSON 2.0 interactive card for redacted schedule completion reminders.
 * Naturally includes `Roll` for custom bot keyword rules and omits raw model output text.
 */
export function buildFeishuCompletionCard(
  payload: CompletionNotificationPayload,
): FeishuInteractiveCard {
  const scheduleLabel = normalizeSingleLine(payload.scheduleName, 72);
  const isContinuation = payload.source === COMPLETION_NOTIFICATION_SOURCES.approvalContinuation;
  const summaryContent = isContinuation
    ? `[Roll 完成] ${scheduleLabel} · 续跑完成`
    : `[Roll 完成] ${scheduleLabel}`;

  const headerTags: FeishuHeaderTextTag[] = [];
  if (isContinuation) {
    headerTags.push({
      tag: "text_tag",
      text: { tag: "plain_text", content: "续跑完成" },
      color: FEISHU_CARD_TAG_COLORS.green,
    });
  }
  if (payload.rounds !== undefined && payload.rounds.max !== null) {
    headerTags.push({
      tag: "text_tag",
      text: {
        tag: "plain_text",
        content: payload.rounds.isFinal
          ? `第 ${String(payload.rounds.round)}/${String(payload.rounds.max)} 轮 · 最后一轮`
          : `第 ${String(payload.rounds.round)}/${String(payload.rounds.max)} 轮`,
      },
      color: payload.rounds.isFinal ? FEISHU_CARD_TAG_COLORS.neutral : FEISHU_CARD_TAG_COLORS.green,
    });
  }

  const finishedDisplay = formatIsoTimestampForDisplay(payload.timestamp);
  const factParts = [`完成时间：${escapeFeishuMarkdown(finishedDisplay)}`];
  if (payload.durationMs !== undefined) {
    factParts.push(`耗时 ${formatDurationCompact(payload.durationMs)}`);
  }

  const viewLines = isContinuation
    ? [
        payload.continuationThreadId !== undefined
          ? `终端：${formatInlineCode(`roll chat --view ${payload.continuationThreadId}`)}`
          : `终端：${formatInlineCode("roll schedule approvals --all")}`,
        `Roll UI：${formatInlineCode("roll ui")} → 定时任务管理 → 待确认操作（显示历史记录）`,
        `对话：${formatInlineCode("roll chat")} 输入 ${formatInlineCode("/approvals all")}`,
      ]
    : [
        `终端：${formatInlineCode(`roll schedule inspect ${payload.invocationId}`)}`,
        `Roll UI：${formatInlineCode("roll ui")} → 定时任务管理 → 最近运行`,
        `对话：${formatInlineCode("roll chat")} 输入 ${formatInlineCode("/schedule")}`,
      ];

  return {
    schema: "2.0",
    config: {
      update_multi: true,
      width_mode: "default",
      summary: { content: summaryContent },
    },
    header: {
      title: { tag: "plain_text", content: "Roll 定时任务已完成" },
      subtitle: { tag: "plain_text", content: scheduleLabel },
      template: FEISHU_CARD_HEADER_TEMPLATES.green,
      icon: { tag: "standard_icon", token: "done_outlined", color: "green" },
      ...(headerTags.length > 0 ? { text_tag_list: headerTags } : {}),
    },
    body: {
      direction: "vertical",
      padding: "12px 12px 16px 12px",
      vertical_spacing: "12px",
      elements: [
        buildSingleColumnBlock({
          backgroundStyle: "green-50",
          verticalSpacing: "4px",
          elements: [
            {
              tag: "markdown",
              content: factParts.join(" · "),
            },
          ],
        }),
        buildSingleColumnBlock({
          backgroundStyle: "grey-50",
          verticalSpacing: "6px",
          elements: [
            { tag: "markdown", content: "**查看结果**" },
            { tag: "markdown", content: viewLines.join("\n") },
          ],
        }),
        {
          tag: "markdown",
          text_size: "notation",
          content: "<font color='grey'>结果正文未外发，完整输出请在本机查看。</font>",
        },
      ],
    },
  };
}

/**
 * Builds a Feishu Card JSON 2.0 interactive card for live webhook connectivity testing.
 * Naturally includes `Roll` and `待放行` so custom bot keyword rules match without leaking secrets.
 */
export function buildFeishuTestCard(input: {
  readonly timestampMs: number;
  readonly signEnabled: boolean;
  readonly onComplete?: boolean;
}): FeishuInteractiveCard {
  const formattedTime = formatNotificationTimestamp(input.timestampMs);
  const signStatusLabel = input.signEnabled ? "已启用" : "未启用";
  const scopeSentence =
    input.onComplete === true
      ? "定时任务待放行或自动调度完成时，会向此群发送脱敏提醒。"
      : "定时任务触发待放行操作时，会向此群发送脱敏提醒。";

  return {
    schema: "2.0",
    config: {
      update_multi: true,
      width_mode: "default",
      summary: { content: "[Roll 待放行] 通知测试成功" },
    },
    header: {
      title: { tag: "plain_text", content: "Roll 通知测试成功" },
      template: FEISHU_CARD_HEADER_TEMPLATES.green,
      icon: { tag: "standard_icon", token: "done_outlined", color: "green" },
      text_tag_list: [
        {
          tag: "text_tag",
          text: { tag: "plain_text", content: "测试" },
          color: FEISHU_CARD_TAG_COLORS.green,
        },
      ],
    },
    body: {
      direction: "vertical",
      padding: "12px 12px 16px 12px",
      vertical_spacing: "12px",
      elements: [
        buildSingleColumnBlock({
          backgroundStyle: "green-50",
          verticalSpacing: "4px",
          elements: [
            {
              tag: "markdown",
              content: scopeSentence,
            },
          ],
        }),
        {
          tag: "column_set",
          flex_mode: "none",
          horizontal_spacing: "12px",
          columns: [
            {
              tag: "column",
              width: "weighted",
              weight: 1,
              background_style: "grey-50",
              padding: "12px",
              vertical_spacing: "4px",
              elements: [
                {
                  tag: "markdown",
                  text_size: "notation",
                  content: "<font color='grey'>签名校验</font>",
                },
                {
                  tag: "markdown",
                  content: `**${signStatusLabel}**`,
                },
              ],
            },
            {
              tag: "column",
              width: "weighted",
              weight: 2,
              background_style: "grey-50",
              padding: "12px",
              vertical_spacing: "4px",
              elements: [
                {
                  tag: "markdown",
                  text_size: "notation",
                  content: "<font color='grey'>发送时间</font>",
                },
                {
                  tag: "markdown",
                  content: `**${formattedTime}**`,
                },
              ],
            },
          ],
        },
        {
          tag: "markdown",
          text_size: "notation",
          content: "<font color='grey'>此消息不影响任务运行，也不会触发冷却。</font>",
        },
      ],
    },
  };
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

function resolveUsableFeishuSecret(secret: string | undefined): string | undefined {
  if (secret === undefined) {
    return undefined;
  }
  const trimmedSecret = secret.trim();
  if (trimmedSecret.length === 0) {
    return undefined;
  }
  if (hasUnresolvedEnvPlaceholder(trimmedSecret)) {
    throw new Error(
      "scheduler.notifications.webhook-secret 含未解析的环境变量占位符，请先设置环境变量或写入 ~/.roll-agent/secrets.env",
    );
  }
  return trimmedSecret;
}

function buildFeishuSignedCardBody(
  card: FeishuInteractiveCard,
  secret: string | undefined,
  nowMs: number,
): FeishuWebhookCardBody {
  const usableSecret = resolveUsableFeishuSecret(secret);
  const base: FeishuWebhookCardBody = {
    msg_type: "interactive",
    card,
  };
  if (usableSecret === undefined) {
    return base;
  }
  const timestamp = String(Math.floor(nowMs / 1_000));
  return {
    timestamp,
    sign: computeFeishuWebhookSign(timestamp, usableSecret),
    ...base,
  };
}

async function assertFeishuBusinessSuccess(response: Response): Promise<void> {
  let rawText: string;
  try {
    rawText = await response.text();
  } catch (error) {
    throw new Error(
      `读取飞书 Webhook 响应体失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    throw new Error("飞书 Webhook 返回空响应体（未收到有效的飞书 JSON 回执）");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(
      "飞书 Webhook 响应不是有效的 JSON 回执（可能被网关/代理返回了 HTML 或地址错误）",
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("飞书 Webhook 响应不是有效的 JSON 对象回执");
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
  if (record.code !== 0 && record.StatusCode !== 0) {
    throw new Error("飞书 Webhook 未返回成功回执（缺少 code=0 或 StatusCode=0）");
  }
}

async function postWebhookPayload(input: {
  readonly config: SchedulerNotificationsConfig;
  readonly body: object;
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
  const body: object =
    config.webhookFormat === "feishu"
      ? buildFeishuSignedCardBody(buildFeishuApprovalCard(payload), config.webhookSecret, nowMs)
      : { ...payload };
  return postWebhookPayload({ config, body, fetchFn });
}

async function sendCompletionWebhookNotification(
  config: SchedulerNotificationsConfig,
  payload: CompletionNotificationPayload,
  fetchFn: typeof fetch,
  nowMs: number,
): Promise<boolean> {
  if (config.webhookUrl === undefined) return false;
  const body: object =
    config.webhookFormat === "feishu"
      ? buildFeishuSignedCardBody(buildFeishuCompletionCard(payload), config.webhookSecret, nowMs)
      : { ...payload };
  return postWebhookPayload({ config, body, fetchFn });
}

/**
 * Dispatches redacted completion notifications across configured channels (`desktop` and/or
 * `webhook`) for one automatic scheduled attempt, using the ledger's atomic claim so concurrent
 * approval continuations settling in parallel windows notify at most once per attempt.
 */
export async function dispatchCompletionNotifications(input: {
  readonly store: Pick<ScheduleStore, "claimInvocationCompletionNotification">;
  readonly completion: CompletionNotificationInput;
  readonly notifyOnComplete: ScheduleCompletionNotificationMode | undefined;
  readonly config: SchedulerNotificationsConfig;
  readonly deps?: ApprovalNotificationDeps;
}): Promise<DispatchCompletionNotificationsResult> {
  const enabled = resolveCompletionNotificationEnabled(input.config, input.notifyOnComplete);
  if (!enabled) {
    return { enabled: false, claimed: false, desktopSent: false, webhookSent: false };
  }
  if (!input.config.desktop && input.config.webhookUrl === undefined) {
    return { enabled: true, claimed: false, desktopSent: false, webhookSent: false };
  }
  const nowMs = input.deps?.now?.() ?? input.completion.completedAtMs;
  const warn = input.deps?.warn ?? (() => {});
  const claimed = input.store.claimInvocationCompletionNotification(
    input.completion.invocationId,
    input.completion.attempt,
    nowMs,
  );
  if (!claimed) {
    return { enabled: true, claimed: false, desktopSent: false, webhookSent: false };
  }

  const { desktop, payload } = buildRedactedCompletionNotification(input.completion);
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
        `定时任务完成桌面通知发送失败（已忽略）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (input.config.webhookUrl !== undefined) {
    try {
      webhookSent = await sendCompletionWebhookNotification(input.config, payload, fetchFn, nowMs);
    } catch (error) {
      warn(
        `定时任务完成 Webhook 通知发送失败（已忽略）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return { enabled: true, claimed: true, desktopSent, webhookSent };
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
        title: "Roll 通知测试成功",
        body: `定时任务待放行时将在此提醒（${formatNotificationTimestamp(nowMs)}）`,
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
      const body: object =
        input.config.webhookFormat === "feishu"
          ? buildFeishuSignedCardBody(
              buildFeishuTestCard({
                timestampMs: nowMs,
                signEnabled: resolveUsableFeishuSecret(input.config.webhookSecret) !== undefined,
                onComplete: input.config.onComplete,
              }),
              input.config.webhookSecret,
              nowMs,
            )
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

/**
 * Dispatches a sanitized alert when a scheduled invocation is paused due to missing OS permissions.
 * Never includes model prose, raw tool arguments, or sensitive paths.
 */
export async function dispatchPermissionBlockedNotification(input: {
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly invocationId: string;
  readonly config: SchedulerNotificationsConfig;
  readonly deps?: ApprovalNotificationDeps;
}): Promise<{ readonly desktopSent: boolean; readonly webhookSent: boolean }> {
  const nowMs = input.deps?.now?.() ?? Date.now();
  const platform = input.deps?.platform ?? process.platform;
  const warn = input.deps?.warn ?? (() => undefined);
  const sendDesktop =
    input.deps?.sendDesktop ?? ((msg) => sendNativeDesktopNotification(msg, platform));
  const fetchFn = input.deps?.fetchFn ?? fetch;

  let desktopSent = false;
  if (input.config.desktop) {
    try {
      await sendDesktop({
        title: `Roll 定时任务已暂停 · 缺少系统权限`,
        body: `「${input.scheduleName}」被系统权限拦截，请运行 roll schedule setup 或在 roll ui 完成 Roll Server 授权后恢复`,
      });
      desktopSent = true;
    } catch (error) {
      warn(
        `定时任务权限阻断桌面通知发送失败（已忽略）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  let webhookSent = false;
  if (input.config.webhookUrl !== undefined) {
    try {
      const body: object =
        input.config.webhookFormat === "feishu"
          ? buildFeishuSignedCardBody(
              {
                schema: "2.0",
                config: {
                  update_multi: true,
                  width_mode: "default",
                  summary: {
                    content: `Roll 定时任务「${input.scheduleName}」因系统权限不足已暂停`,
                  },
                },
                header: {
                  title: { tag: "plain_text", content: "Roll 定时任务已暂停" },
                  subtitle: { tag: "plain_text", content: input.scheduleName },
                  template: FEISHU_CARD_HEADER_TEMPLATES.orange,
                  text_tag_list: [
                    {
                      tag: "text_tag",
                      text: { tag: "plain_text", content: "缺少系统权限" },
                      color: FEISHU_CARD_TAG_COLORS.orange,
                    },
                  ],
                  icon: { tag: "standard_icon", token: "warning_outlined", color: "orange" },
                },
                body: {
                  direction: "vertical",
                  padding: "12px 16px 14px 16px",
                  vertical_spacing: "8px",
                  elements: [
                    {
                      tag: "markdown",
                      content:
                        "该定时任务因缺少后台 **Roll Server** 系统权限（辅助功能完整权限或录屏）被拦截，已自动暂停避免空转。\n\n请在电脑终端运行 `roll schedule setup` 或打开 `roll ui`「定时任务管理」完成一次授权，再恢复任务。",
                    },
                  ],
                },
              },
              input.config.webhookSecret,
              nowMs,
            )
          : {
              event: "schedule.permission_blocked",
              timestamp: new Date(nowMs).toISOString(),
              scheduleId: input.scheduleId,
              scheduleName: input.scheduleName,
              invocationId: input.invocationId,
              action: "roll schedule setup",
            };
      await postWebhookPayload({ config: input.config, body, fetchFn });
      webhookSent = true;
    } catch (error) {
      warn(
        `定时任务权限阻断 Webhook 通知发送失败（已忽略）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return { desktopSent, webhookSent };
}

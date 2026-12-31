import isUnicodeSupported from "is-unicode-supported";
import type { ThinkingLevel } from "../../../llm/providers.ts";
import type {
  ChatConnectionSnapshot,
  ChatConnectionState,
} from "../../../runtime-host/chatgpt-connection.ts";
import { GLYPHS } from "../../utils/glyphs.ts";
import {
  computeUsageParts,
  contextPressure,
  formatContextUsage,
  formatThroughput,
  formatTokens,
  formatTurnUsage,
} from "../../utils/token-format.ts";
import type { StatusState } from "../state.ts";
import { thinkingLabel } from "../thinking.ts";
import { TURN_ACTIVITY_KINDS, type TurnActivity, type TurnActivityKind } from "../turn-activity.ts";
import { drawBox, text, truncate, widthOf, type Frame, type Rect, type StyleInput } from "./lib.ts";

export const SPINNER_FRAMES: readonly string[] = isUnicodeSupported()
  ? ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
  : ["-", "\\", "|", "/"];

export const SPINNER_INTERVAL_MS = 80;
const MIN_PHASE_TIMER_MS = 1_000;
const SEPARATOR = " · ";

const COMPACT_THINKING: Record<ThinkingLevel, string> = {
  off: "off",
  low: "low",
  medium: "med",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const DROP_ORDER = ["tps", "session", "turn", "think"] as const;

const CONNECTION_MARKERS: Record<ChatConnectionState, string> = isUnicodeSupported()
  ? { idle: "○", connecting: "…", connected: "✓", failed: "!", disabled: "" }
  : { idle: "-", connecting: "~", connected: "+", failed: "!", disabled: "" };

const ACTIVITY_STYLES: Record<TurnActivityKind, StyleInput> = {
  [TURN_ACTIVITY_KINDS.waitingModel]: { dim: true },
  [TURN_ACTIVITY_KINDS.recovering]: { dim: true },
  [TURN_ACTIVITY_KINDS.reasoning]: { fg: 5 },
  [TURN_ACTIVITY_KINDS.replying]: { fg: 2 },
  [TURN_ACTIVITY_KINDS.tool]: { fg: 6 },
  [TURN_ACTIVITY_KINDS.toolInput]: { fg: 6 },
  [TURN_ACTIVITY_KINDS.compacting]: { fg: 3 },
  [TURN_ACTIVITY_KINDS.waitingUser]: { fg: 3 },
  [TURN_ACTIVITY_KINDS.cancelling]: { fg: 3 },
};

function formatElapsed(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${String(minutes)}m${String(seconds)}s` : `${String(seconds)}s`;
}

function connectionBadge(
  snapshot: ChatConnectionSnapshot | undefined,
  spinnerFrame: number,
): { readonly text: string; readonly style: StyleInput } | undefined {
  if (snapshot === undefined || snapshot.state === "disabled") {
    return undefined;
  }
  const marker =
    snapshot.state === "connecting"
      ? (SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length] ?? "…")
      : CONNECTION_MARKERS[snapshot.state];
  return {
    text: `ChatGPT ${marker}`,
    style: snapshot.state === "failed" ? { fg: 3 } : { dim: true },
  };
}

interface StatusSegmentSpec {
  readonly key: string;
  readonly full: string;
  readonly compact: string;
  readonly style: StyleInput;
}

export interface PendingApprovalBadge {
  readonly pendingCount: number;
  readonly uncertainCount: number;
}

export interface IdleStatusBarOptions {
  readonly status: StatusState;
  readonly connection?: ChatConnectionSnapshot | undefined;
  readonly approvals?: PendingApprovalBadge | undefined;
  readonly fastMode?: boolean;
  readonly localThinking?: boolean;
  readonly spinnerFrame: number;
}

/**
 * Renders the idle status line right above the prompt box:
 * model · connection · think · auto · fast · ctx · turn · tps · session.
 */
export function drawIdleStatusBar(frame: Frame, rect: Rect, options: IdleStatusBarOptions): void {
  if (rect.rows <= 0 || rect.columns <= 2) {
    return;
  }
  const { status } = options;
  const parts = computeUsageParts(
    status.turnUsage,
    status.sessionUsage,
    status.contextWindow,
    status.contextInputTokens,
  );

  const specs: StatusSegmentSpec[] = [
    { key: "model", full: status.model, compact: status.model, style: { fg: 5 } },
  ];

  const conn = connectionBadge(options.connection, options.spinnerFrame);
  if (conn !== undefined) {
    specs.push({ key: "connection", full: conn.text, compact: conn.text, style: conn.style });
  }

  specs.push({
    key: "think",
    full: options.localThinking
      ? `${GLYPHS.think} 跟随 LM Studio`
      : thinkingLabel(status.thinkingLevel),
    compact: options.localThinking
      ? `${GLYPHS.think} 本地预设`
      : `${GLYPHS.think} ${COMPACT_THINKING[status.thinkingLevel]}`,
    style: !options.localThinking && status.thinkingLevel === "off" ? { fg: 3 } : { dim: true },
  });

  if (status.autoApprove) {
    specs.push({
      key: "auto",
      full: `${GLYPHS.auto} auto-approve`,
      compact: `${GLYPHS.auto} auto`,
      style: { fg: 3 },
    });
  }

  if (options.fastMode === true) {
    specs.push({ key: "fast", full: "fast", compact: "fast", style: { fg: 6 } });
  }

  if (
    options.approvals !== undefined &&
    (options.approvals.pendingCount > 0 || options.approvals.uncertainCount > 0)
  ) {
    const label =
      options.approvals.pendingCount > 0
        ? `${String(options.approvals.pendingCount)} 待确认`
        : `${String(options.approvals.uncertainCount)} 待核实`;
    specs.push({
      key: "approvals",
      full: `${GLYPHS.warning} ${label} (/approvals)`,
      compact: `${GLYPHS.warning} ${label}`,
      style: { fg: 3 },
    });
  }

  const context = formatContextUsage(parts);
  if (
    context !== undefined &&
    parts.usedTokens !== undefined &&
    parts.contextWindow !== undefined
  ) {
    const pressure = contextPressure(parts.percentLeft);
    const pressureStyle: StyleInput =
      pressure === "critical" ? { fg: 1 } : pressure === "warn" ? { fg: 3 } : { dim: true };
    specs.push({
      key: "ctx",
      full: context,
      compact: `ctx ${formatTokens(parts.usedTokens)}/${formatTokens(parts.contextWindow)}`,
      style: pressureStyle,
    });
  }

  const turn = formatTurnUsage(parts);
  if (turn !== undefined) {
    const bits: string[] = [];
    if (parts.inputTokens !== undefined) bits.push(`↑${formatTokens(parts.inputTokens)}`);
    if (parts.outputTokens !== undefined) bits.push(`↓${formatTokens(parts.outputTokens)}`);
    specs.push({ key: "turn", full: turn, compact: bits.join(" "), style: { dim: true } });
  }

  const throughput = formatThroughput(status.outputTokensPerSecond);
  if (throughput !== undefined) {
    specs.push({
      key: "tps",
      full: throughput,
      compact: throughput.replace(" tok/s", "t/s"),
      style: { dim: true },
    });
  }

  if (parts.sessionTokens !== undefined) {
    specs.push({
      key: "session",
      full: `session ${formatTokens(parts.sessionTokens)}`,
      compact: `Σ${formatTokens(parts.sessionTokens)}`,
      style: { dim: true },
    });
  }

  const maxWidth = Math.max(1, rect.columns - 2);
  const pick = (list: readonly StatusSegmentSpec[], compact: boolean) =>
    list.map((spec) => ({ text: compact ? spec.compact : spec.full, style: spec.style }));
  const fits = (views: ReadonlyArray<{ readonly text: string }>): boolean =>
    widthOf(views.map((view) => view.text).join(SEPARATOR)) <= maxWidth;

  let chosen = pick(specs, false);
  if (!fits(chosen)) {
    let remaining: readonly StatusSegmentSpec[] = specs;
    chosen = pick(remaining, true);
    for (const dropKey of DROP_ORDER) {
      if (fits(chosen)) {
        break;
      }
      remaining = remaining.filter((spec) => spec.key !== dropKey);
      chosen = pick(remaining, true);
    }
  }

  let x = rect.x + 1;
  const maxX = rect.x + rect.columns - 1;
  for (let i = 0; i < chosen.length && x < maxX; i += 1) {
    const segment = chosen[i]!;
    if (i > 0) {
      if (x + widthOf(SEPARATOR) >= maxX) break;
      x = text(frame, x, rect.y, SEPARATOR, frame.theme.muted, rect);
    }
    const remainingCols = maxX - x;
    if (remainingCols <= 0) break;
    const shown =
      widthOf(segment.text) > remainingCols ? truncate(segment.text, remainingCols) : segment.text;
    x = text(frame, x, rect.y, shown, segment.style, rect);
  }
}

export interface TurnActivityBarOptions {
  readonly activity: TurnActivity;
  readonly phaseElapsedMs: number;
  readonly turnElapsedMs: number;
  readonly spinnerFrame: number;
  readonly connection?: ChatConnectionSnapshot | undefined;
}

/**
 * Renders the live `TurnStatusLine` right above the prompt box:
 * animated spinner + colored activity label + phase timer on the left,
 * turn elapsed timer (+ optional connection badge) on the right.
 */
export function drawTurnActivityBar(
  frame: Frame,
  rect: Rect,
  options: TurnActivityBarOptions,
): void {
  if (rect.rows <= 0 || rect.columns <= 2) {
    return;
  }
  const { activity } = options;
  const accent = ACTIVITY_STYLES[activity.kind];
  const marker = activity.animated
    ? (SPINNER_FRAMES[options.spinnerFrame % SPINNER_FRAMES.length] ?? "-")
    : "◆";
  const conn = connectionBadge(options.connection, options.spinnerFrame);
  const turnText = `本轮 ${formatElapsed(options.turnElapsedMs)}`;
  const rightTotalWidth =
    widthOf(turnText) + (conn === undefined ? 0 : widthOf(SEPARATOR) + widthOf(conn.text));

  const innerLeft = rect.x + 1;
  const innerWidth = Math.max(1, rect.columns - 2);
  let x = text(frame, innerLeft, rect.y, `${marker} `, accent, rect);

  const leftBudget = Math.max(0, innerWidth - (x - innerLeft) - rightTotalWidth - 2);
  const showPhase = activity.showPhaseElapsed && options.phaseElapsedMs >= MIN_PHASE_TIMER_MS;
  const phaseSuffix = showPhase ? `  ${formatElapsed(options.phaseElapsedMs)}` : "";
  const phaseWidth = showPhase ? widthOf(phaseSuffix) : 0;

  let labelBudget = leftBudget - phaseWidth;
  let drawPhase = showPhase;
  if (drawPhase && labelBudget < 4) {
    drawPhase = false;
    labelBudget = leftBudget;
  }

  if (labelBudget > 0) {
    const labelText =
      widthOf(activity.label) > labelBudget
        ? truncate(activity.label, labelBudget)
        : activity.label;
    x = text(frame, x, rect.y, labelText, accent, rect);
  }
  if (drawPhase) {
    x = text(frame, x, rect.y, phaseSuffix, frame.theme.muted, rect);
  }

  const rightStart = Math.max(x + 1, rect.x + rect.columns - 1 - rightTotalWidth);
  if (rightStart < rect.x + rect.columns - 1) {
    let rx = text(frame, rightStart, rect.y, turnText, frame.theme.muted, rect);
    if (conn !== undefined && rx + widthOf(SEPARATOR) < rect.x + rect.columns - 1) {
      rx = text(frame, rx, rect.y, SEPARATOR, frame.theme.muted, rect);
      text(frame, rx, rect.y, conn.text, conn.style, rect);
    }
  }
}

/** Single-line yellow warning for active subscription connection failures. */
export function drawConnectionNotice(
  frame: Frame,
  rect: Rect,
  snapshot: ChatConnectionSnapshot | undefined,
): void {
  if (
    rect.rows <= 0 ||
    rect.columns <= 2 ||
    snapshot?.state !== "failed" ||
    snapshot.reportedInTurn === true
  ) {
    return;
  }
  text(
    frame,
    rect.x + 1,
    rect.y,
    truncate(snapshot.message, Math.max(1, rect.columns - 2)),
    frame.theme.warning,
    rect,
  );
}

const TUI_SHORTCUT_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["鼠标拖选 / 滚轮", "直接拖选复制文本 · 滚轮翻阅历史（无需切换模式）"],
  ["Ctrl+Y / Ctrl+V", "复制本轮对话 / 粘贴剪贴板图片"],
  ["Shift+Tab", "开关自动批准 · Alt+./Alt+, 调推理强度"],
  ["PgUp/PgDn", "翻阅历史 · Ctrl+End 一键返回底部"],
  ["空输入 ↑ / ?", "输入历史 / 开关快捷键说明 · Esc 中断本轮"],
];

export function shortcutsPanelHeight(fastModeAvailable: boolean, maxRows: number): number {
  const rows = TUI_SHORTCUT_ROWS.length + (fastModeAvailable ? 1 : 0);
  return Math.min(maxRows, rows + 2);
}

/** Rounded shortcut cheat-sheet overlay rendered above the prompt on `?`. */
export function drawShortcutsPanel(frame: Frame, rect: Rect, fastModeAvailable: boolean): void {
  if (rect.rows < 3 || rect.columns < 12) {
    return;
  }
  const inner = drawBox(frame.cells, rect, {
    border: "rounded",
    style: frame.styles.style(frame.theme.border),
  });
  const rows: ReadonlyArray<readonly [string, string]> = [
    ...(fastModeAvailable ? [["Ctrl+G", "开关 Fast（也可 /fast）"] as const] : []),
    ...TUI_SHORTCUT_ROWS,
  ];
  for (let i = 0; i < Math.min(inner.rows, rows.length); i += 1) {
    const [keys, description] = rows[i]!;
    const y = inner.y + i;
    const nextX = text(frame, inner.x + 1, y, keys, frame.theme.primary, inner);
    const remaining = inner.x + inner.columns - 1 - nextX;
    if (remaining > 3) {
      text(frame, nextX, y, truncate(`  ${description}`, remaining), frame.theme.muted, inner);
    }
  }
}

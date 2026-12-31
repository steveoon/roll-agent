import isUnicodeSupported from "is-unicode-supported";
import type { ThinkingLevel } from "../../../llm/providers.ts";
import type {
  ChatConnectionSnapshot,
  ChatConnectionState,
} from "../../../runtime-host/chatgpt-connection.ts";
import { GLYPHS } from "../../utils/glyphs.ts";
import { computeUsageParts, contextPressure } from "../../utils/token-format.ts";
import type { StatusState } from "../state.ts";
import { thinkingLabel } from "../thinking.ts";
import { TURN_ACTIVITY_KINDS, type TurnActivity, type TurnActivityKind } from "../turn-activity.ts";
import type { HitRegionRegistry } from "./interactive-regions.ts";
import {
  drawBox,
  fill,
  text,
  truncate,
  widthOf,
  type Frame,
  type Rect,
  type StyleInput,
} from "./lib.ts";
import { drawIndeterminateBar, drawSemanticMeter, drawShimmerText } from "./motion.ts";
import { resolveRollChatTheme, type HexColor, type RollChatTheme } from "./theme.ts";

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

const DROP_ORDER = ["think", "fast"] as const;

const CONNECTION_MARKERS: Record<ChatConnectionState, string> = isUnicodeSupported()
  ? { idle: "○", connecting: "…", connected: "✓", failed: "!", disabled: "" }
  : { idle: "-", connecting: "~", connected: "+", failed: "!", disabled: "" };

function activityAccentHex(kind: TurnActivityKind, theme: RollChatTheme): HexColor {
  const { palette } = theme;
  switch (kind) {
    case TURN_ACTIVITY_KINDS.reasoning:
      return palette.violetFg;
    case TURN_ACTIVITY_KINDS.replying:
      return palette.successFg;
    case TURN_ACTIVITY_KINDS.tool:
    case TURN_ACTIVITY_KINDS.toolInput:
      return palette.accentFg;
    case TURN_ACTIVITY_KINDS.compacting:
    case TURN_ACTIVITY_KINDS.waitingUser:
    case TURN_ACTIVITY_KINDS.cancelling:
      return palette.warningFg;
    default:
      return palette.accentFg;
  }
}

function formatElapsed(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${String(minutes)}m${String(seconds)}s` : `${String(seconds)}s`;
}

function connectionBadge(
  snapshot: ChatConnectionSnapshot | undefined,
  spinnerFrame: number,
  theme: RollChatTheme,
  onlyNonHealthy = false,
): { readonly text: string; readonly style: StyleInput } | undefined {
  if (snapshot === undefined || snapshot.state === "disabled") {
    return undefined;
  }
  if (onlyNonHealthy && snapshot.state !== "failed" && snapshot.state !== "connecting") {
    return undefined;
  }
  const marker =
    snapshot.state === "connecting"
      ? (SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length] ?? "…")
      : CONNECTION_MARKERS[snapshot.state];
  return {
    text: `ChatGPT ${marker}`,
    style: snapshot.state === "failed" ? theme.styles.warning : theme.styles.muted,
  };
}

export interface PendingApprovalBadge {
  readonly pendingCount: number;
  readonly uncertainCount: number;
}

export interface TopAppBarOptions {
  readonly theme: RollChatTheme;
  readonly workspaceLabel?: string | undefined;
  readonly model: string;
  readonly thinkingLevel: ThinkingLevel;
  readonly localThinking?: boolean;
  readonly autoApprove: boolean;
  readonly fastMode?: boolean;
  readonly fastModeAvailable?: boolean;
  readonly approvals?: PendingApprovalBadge | undefined;
  readonly inspectorOpen: boolean;
  readonly inspectorAvailable: boolean;
  readonly regions?: HitRegionRegistry | undefined;
  readonly onOpenSessions?: (() => void) | undefined;
  readonly onOpenModels?: (() => void) | undefined;
  readonly onCycleThinking?: (() => void) | undefined;
  readonly onToggleAutoApprove?: (() => void) | undefined;
  readonly onToggleFastMode?: (() => void) | undefined;
  readonly onOpenApprovals?: (() => void) | undefined;
  readonly onToggleInspector?: (() => void) | undefined;
}

interface TopBarPill {
  readonly id: string;
  readonly label: string;
  readonly style: StyleInput;
  readonly onClick?: (() => void) | undefined;
  readonly priority: number;
}

/**
 * Modern GUI persistent Top App Bar with breathing padding and clickable, hoverable status pills.
 * - `rows >= 3`: vertically centered content on the middle row (1-row padding top & bottom).
 * - `rows === 2`: content on row 0 + subtle hairline bottom separator on row 1.
 * - `rows === 1`: compact single-row header.
 */
export function drawTopAppBar(frame: Frame, rect: Rect, options: TopAppBarOptions): void {
  if (rect.rows <= 0 || rect.columns < 12) {
    return;
  }
  const { theme, regions } = options;
  const { palette } = theme;
  const sBg = palette.surfaceBg;
  const hBg = palette.hoverBg;
  fill(frame.cells, rect, frame.styles.style(theme.styles.surface));

  // Center content vertically on 3-row spacious headers; avoid drawing a hanging hairline
  // inside surfaceBg (which leaves a half-cell tinted strip below the line over canvasBg).
  // In transparent `terminal` mode, draw a clean hairline on the bottom row so the bar stays legible.
  const contentY = rect.rows >= 3 ? rect.y + 1 : rect.y;
  const padX = rect.columns >= 60 ? 2 : 1;
  const contentRowRect: Rect = { x: rect.x, y: contentY, columns: rect.columns, rows: 1 };

  if (!palette.opaque && rect.rows >= 2) {
    const ruleY = rect.y + rect.rows - 1;
    text(frame, rect.x, ruleY, "─".repeat(rect.columns), theme.styles.borderOnSurface, rect);
  }

  // Left: brand mark + clickable workspace/session trigger
  let leftX = text(
    frame,
    rect.x + padX,
    contentY,
    "◆ ",
    { fg: palette.magentaFg, ...(sBg === undefined ? {} : { bg: sBg }), bold: true },
    contentRowRect,
  );
  leftX = text(
    frame,
    leftX,
    contentY,
    "Roll",
    {
      fg: palette.strongFg ?? palette.accentFg,
      ...(sBg === undefined ? {} : { bg: sBg }),
      bold: true,
    },
    contentRowRect,
  );

  // Build right-side interactive pills in display order
  const pills: TopBarPill[] = [];
  const pillStyle = (fg: HexColor | undefined, bold = false): StyleInput => ({
    ...(fg === undefined ? {} : { fg }),
    ...(sBg === undefined ? {} : { bg: sBg }),
    ...(bold ? { bold: true } : {}),
  });

  if (
    options.approvals !== undefined &&
    (options.approvals.pendingCount > 0 || options.approvals.uncertainCount > 0)
  ) {
    const count =
      options.approvals.pendingCount > 0
        ? options.approvals.pendingCount
        : options.approvals.uncertainCount;
    pills.push({
      id: "topbar:approvals",
      label: ` ⚠ ${String(count)} 待确认 `,
      style: {
        fg: palette.warningFg,
        ...(hBg === undefined ? {} : { bg: hBg }),
        bold: true,
      },
      onClick: options.onOpenApprovals,
      priority: 1,
    });
  }

  const modelMaxCols = Math.max(16, Math.min(44, rect.columns - 36));
  pills.push({
    id: "topbar:model",
    label: ` ${truncate(options.model, modelMaxCols)} ▾ `,
    style: pillStyle(palette.violetFg, true),
    onClick: options.onOpenModels,
    priority: 1,
  });

  const thinkIcon = isUnicodeSupported() ? "◇" : "*";
  const thinkText = options.localThinking
    ? `${thinkIcon} 本地`
    : `${thinkIcon} ${COMPACT_THINKING[options.thinkingLevel]}`;
  pills.push({
    id: "topbar:think",
    label: ` ${thinkText} `,
    style: pillStyle(
      !options.localThinking && options.thinkingLevel === "off"
        ? palette.warningFg
        : palette.secondaryFg,
    ),
    onClick: options.onCycleThinking,
    priority: 2,
  });

  if (options.autoApprove) {
    pills.push({
      id: "topbar:auto",
      label: ` ${GLYPHS.auto} auto `,
      style: pillStyle(palette.warningFg, true),
      onClick: options.onToggleAutoApprove,
      priority: 2,
    });
  }

  if (options.fastMode === true) {
    pills.push({
      id: "topbar:fast",
      label: " fast ",
      style: pillStyle(palette.accentFg, true),
      onClick: options.onToggleFastMode,
      priority: 3,
    });
  }

  if (options.inspectorAvailable) {
    pills.push({
      id: "topbar:inspector",
      label: options.inspectorOpen ? " ▦ 面板 " : " ▤ 面板 ",
      style: options.inspectorOpen
        ? { fg: palette.accentFg, ...(hBg === undefined ? {} : { bg: hBg }), bold: true }
        : pillStyle(palette.secondaryFg),
      onClick: options.onToggleInspector,
      priority: 2,
    });
  }

  // Fit pills right-to-left while preserving room for the brand and optional workspace label
  const minLeftRoom = leftX - rect.x + 2;
  let visiblePills = [...pills];
  const totalPillsWidth = (list: readonly TopBarPill[]): number =>
    list.reduce((sum, p) => sum + widthOf(p.label) + 1, 0);

  for (const dropPrio of [3, 2, 1]) {
    while (
      visiblePills.length > 0 &&
      totalPillsWidth(visiblePills) + minLeftRoom > rect.columns - 1
    ) {
      const idx = visiblePills.findIndex((p) => p.priority === dropPrio);
      if (idx < 0) break;
      visiblePills = [...visiblePills.slice(0, idx), ...visiblePills.slice(idx + 1)];
    }
  }

  const pillsWidth = totalPillsWidth(visiblePills);
  const rightStart = Math.max(leftX + 1, rect.x + rect.columns - padX - pillsWidth);

  // Optional workspace / session switcher label between brand and pills
  const wsRoom = rightStart - leftX - 3;
  if (options.workspaceLabel && wsRoom >= 6) {
    const wsText = ` · ${truncate(options.workspaceLabel, wsRoom - 4)} ▾`;
    const wsWidth = widthOf(wsText);
    const wsRect: Rect = { x: leftX, y: contentY, columns: wsWidth, rows: 1 };
    const hovered =
      regions !== undefined && options.onOpenSessions !== undefined
        ? regions.register("topbar:sessions", wsRect, options.onOpenSessions)
        : false;
    text(
      frame,
      leftX,
      contentY,
      wsText,
      hovered ? theme.styles.hoverStrong : theme.styles.surfaceMuted,
      wsRect,
    );
  }

  // Draw right-aligned interactive pills
  let curX = rightStart;
  for (const pill of visiblePills) {
    const w = widthOf(pill.label);
    const pillRect: Rect = { x: curX, y: contentY, columns: w, rows: 1 };
    const hovered =
      regions !== undefined && pill.onClick !== undefined
        ? regions.register(pill.id, pillRect, pill.onClick)
        : false;
    const style = hovered ? theme.styles.pillHover : pill.style;
    text(frame, curX, contentY, pill.label, style, pillRect);
    curX += w + 1;
  }
}

interface StatusSegmentSpec {
  readonly key: string;
  readonly full: string;
  readonly compact: string;
  readonly style: StyleInput;
}

export interface IdleStatusBarOptions {
  readonly status: StatusState;
  readonly theme?: RollChatTheme;
  readonly connection?: ChatConnectionSnapshot | undefined;
  readonly approvals?: PendingApprovalBadge | undefined;
  readonly fastMode?: boolean;
  readonly localThinking?: boolean;
  readonly spinnerFrame: number;
  /** Optional spring-smoothed context usage ratio in [0, 1]. */
  readonly smoothedContextRatio?: number | undefined;
  /**
   * When false (default when Top App Bar is visible), omits model/thinking/auto/fast/approvals
   * pills already rendered in the Top App Bar so the bar stays uncluttered and telemetry-focused.
   */
  readonly includeTopBarFields?: boolean;
}

/**
 * Returns true when `drawIdleStatusBar` has meaningful telemetry or warnings to render.
 * Avoids reserving empty rows above the composer before any context metrics arrive.
 */
export function hasIdleStatusContent(options: {
  readonly status: StatusState;
  readonly connection?: ChatConnectionSnapshot | undefined;
  readonly includeTopBarFields?: boolean;
}): boolean {
  if (options.includeTopBarFields !== false) {
    return true;
  }
  const parts = computeUsageParts(
    options.status.turnUsage,
    options.status.sessionUsage,
    options.status.contextWindow,
    options.status.contextInputTokens,
  );
  if (
    parts.usedTokens !== undefined &&
    parts.contextWindow !== undefined &&
    parts.contextWindow > 0
  ) {
    return true;
  }
  return options.connection?.state === "failed" || options.connection?.state === "connecting";
}

/**
 * Renders the compact idle status bar right above the composer dock:
 * a sleek hairline context meter + used percentage (detailed metrics live in the Inspector).
 */
export function drawIdleStatusBar(frame: Frame, rect: Rect, options: IdleStatusBarOptions): void {
  if (rect.rows <= 0 || rect.columns <= 2) {
    return;
  }
  const theme = options.theme ?? resolveRollChatTheme("dark");
  const { status } = options;
  const parts = computeUsageParts(
    status.turnUsage,
    status.sessionUsage,
    status.contextWindow,
    status.contextInputTokens,
  );

  let x = rect.x + 1;
  const maxX = rect.x + rect.columns - 1;

  const hasContext =
    parts.usedTokens !== undefined && parts.contextWindow !== undefined && parts.contextWindow > 0;
  const contextRatio = hasContext
    ? (options.smoothedContextRatio ?? Math.min(1, parts.usedTokens! / parts.contextWindow!))
    : undefined;
  const usedPct =
    contextRatio !== undefined
      ? Math.round(Math.max(0, Math.min(1, contextRatio)) * 100)
      : undefined;

  if (contextRatio !== undefined && rect.columns >= 24) {
    const ctxPrefix = rect.columns >= 44 ? "上下文 " : "ctx ";
    x = text(frame, x, rect.y, ctxPrefix, theme.styles.muted, rect);
    const meterCols = rect.columns >= 60 ? 10 : 6;
    drawSemanticMeter(frame, { x, y: rect.y, columns: meterCols, rows: 1 }, contextRatio, {
      theme,
      bg: theme.palette.canvasBg,
    });
    x += meterCols + 1;
  }

  const includeTopBar = options.includeTopBarFields !== false;
  const specs: StatusSegmentSpec[] = [];

  if (usedPct !== undefined) {
    const pressure = contextPressure(parts.percentLeft);
    const pressureStyle: StyleInput =
      pressure === "critical"
        ? theme.styles.danger
        : pressure === "warn"
          ? theme.styles.warning
          : theme.styles.muted;
    specs.push({
      key: "ctx",
      full: `${String(usedPct)}%`,
      compact: `${String(usedPct)}%`,
      style: pressureStyle,
    });
  }

  if (includeTopBar) {
    specs.push({
      key: "model",
      full: status.model,
      compact: status.model,
      style: theme.styles.violet,
    });
  }

  const conn = connectionBadge(options.connection, options.spinnerFrame, theme, true);
  if (conn !== undefined) {
    specs.push({ key: "connection", full: conn.text, compact: conn.text, style: conn.style });
  }

  if (includeTopBar) {
    specs.push({
      key: "think",
      full: options.localThinking
        ? `${GLYPHS.think} 跟随 LM Studio`
        : thinkingLabel(status.thinkingLevel),
      compact: options.localThinking
        ? `${GLYPHS.think} 本地预设`
        : `${GLYPHS.think} ${COMPACT_THINKING[status.thinkingLevel]}`,
      style:
        !options.localThinking && status.thinkingLevel === "off"
          ? theme.styles.warning
          : theme.styles.muted,
    });

    if (status.autoApprove) {
      specs.push({
        key: "auto",
        full: `${GLYPHS.auto} auto-approve`,
        compact: `${GLYPHS.auto} auto`,
        style: theme.styles.warning,
      });
    }

    if (options.fastMode === true) {
      specs.push({ key: "fast", full: "fast", compact: "fast", style: theme.styles.accent });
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
        style: theme.styles.warning,
      });
    }
  }

  const maxWidth = Math.max(1, maxX - x);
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

  for (let i = 0; i < chosen.length && x < maxX; i += 1) {
    const segment = chosen[i]!;
    if (i > 0) {
      if (x + widthOf(SEPARATOR) >= maxX) break;
      x = text(frame, x, rect.y, SEPARATOR, theme.styles.muted, rect);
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
  readonly theme?: RollChatTheme;
  readonly phaseElapsedMs: number;
  readonly turnElapsedMs: number;
  readonly spinnerFrame: number;
  readonly connection?: ChatConnectionSnapshot | undefined;
  readonly reducedMotion?: boolean;
}

/**
 * Renders the live `TurnStatusLine` right above the composer dock:
 * clean shimmer-swept activity label + gliding aurora bar + phase timer on the left
 * (no redundant spinning braille dots), turn elapsed timer on the right.
 */
export function drawTurnActivityBar(
  frame: Frame,
  rect: Rect,
  options: TurnActivityBarOptions,
): void {
  if (rect.rows <= 0 || rect.columns <= 2) {
    return;
  }
  const theme = options.theme ?? resolveRollChatTheme("dark");
  const { palette } = theme;
  const { activity } = options;
  const accentHex = activityAccentHex(activity.kind, theme);
  const accentStyle: StyleInput = {
    fg: accentHex,
    ...(palette.canvasBg === undefined ? {} : { bg: palette.canvasBg }),
    bold: true,
  };
  const conn = connectionBadge(options.connection, options.spinnerFrame, theme, true);
  const turnText = `本轮 ${formatElapsed(options.turnElapsedMs)}`;
  const rightTotalWidth =
    widthOf(turnText) + (conn === undefined ? 0 : widthOf(SEPARATOR) + widthOf(conn.text));

  const innerLeft = rect.x + 1;
  const innerWidth = Math.max(1, rect.columns - 2);
  let x = activity.animated ? innerLeft : text(frame, innerLeft, rect.y, "◆ ", accentStyle, rect);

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
    if (activity.animated) {
      x = drawShimmerText(frame, x, rect.y, labelText, {
        baseFg: accentHex,
        highlightFg: palette.strongFg ?? palette.shimmerTo,
        bg: palette.canvasBg,
        bold: true,
        reducedMotion: options.reducedMotion === true,
        clip: rect,
      });
    } else {
      x = text(frame, x, rect.y, labelText, accentStyle, rect);
    }
  }
  if (drawPhase) {
    x = text(frame, x, rect.y, phaseSuffix, theme.styles.muted, rect);
  }

  const rightStart = Math.max(x + 2, rect.x + rect.columns - 1 - rightTotalWidth);

  // Fill space between label and right timer with a sleek gliding indeterminate aurora bar
  const barSpace = rightStart - x - 3;
  if (activity.animated && barSpace >= 8) {
    const barCols = Math.min(18, barSpace);
    drawIndeterminateBar(
      frame,
      { x: x + 2, y: rect.y, columns: barCols, rows: 1 },
      {
        accentFg: accentHex,
        secondaryFg: palette.violetFg,
        trackFg: palette.borderFg ?? palette.faintFg ?? palette.shimmerFrom,
        bg: palette.canvasBg,
        reducedMotion: options.reducedMotion === true,
      },
    );
  }

  if (rightStart < rect.x + rect.columns - 1) {
    let rx = text(frame, rightStart, rect.y, turnText, theme.styles.muted, rect);
    if (conn !== undefined && rx + widthOf(SEPARATOR) < rect.x + rect.columns - 1) {
      rx = text(frame, rx, rect.y, SEPARATOR, theme.styles.muted, rect);
      text(frame, rx, rect.y, conn.text, conn.style, rect);
    }
  }
}

/** Single-line yellow warning for active subscription connection failures. */
export function drawConnectionNotice(
  frame: Frame,
  rect: Rect,
  snapshot: ChatConnectionSnapshot | undefined,
  theme?: RollChatTheme,
): void {
  if (
    rect.rows <= 0 ||
    rect.columns <= 2 ||
    snapshot?.state !== "failed" ||
    snapshot.reportedInTurn === true
  ) {
    return;
  }
  const activeTheme = theme ?? resolveRollChatTheme("dark");
  text(
    frame,
    rect.x + 1,
    rect.y,
    truncate(snapshot.message, Math.max(1, rect.columns - 2)),
    activeTheme.styles.warning,
    rect,
  );
}

const TUI_SHORTCUT_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["Ctrl+K / /", "打开全局命令中心 / 斜杠命令与 Skill 过滤"],
  ["Ctrl+\\ / 顶栏 ▦", "展开或收起右侧「会话概览」面板（宽屏默认展开）"],
  ["点击卡片 / 拖选", "单击展开工具组与推理 · 直接拖选复制文本 · 滚轮翻历史"],
  ["Ctrl+Y / Ctrl+V", "复制本轮对话 / 粘贴剪贴板图片"],
  ["Shift+Tab / Alt+.", "开关自动批准 · 调节推理强度 · /theme 切换主题"],
  ["/tools / /diff", "切换连续工具调用自动折叠 · 展开/折叠代码 diff"],
  ["PgUp/PgDn / ?", "翻阅历史 · Ctrl+End 回底 · Esc 中断本轮"],
];

export function shortcutsPanelHeight(fastModeAvailable: boolean, maxRows: number): number {
  const rows = TUI_SHORTCUT_ROWS.length + (fastModeAvailable ? 1 : 0);
  return Math.min(maxRows, rows + 6);
}

/** Rounded shortcut cheat-sheet overlay rendered above the prompt on `?`. */
export function drawShortcutsPanel(
  frame: Frame,
  rect: Rect,
  fastModeAvailable: boolean,
  theme?: RollChatTheme,
): void {
  if (rect.rows < 4 || rect.columns < 16) {
    return;
  }
  const activeTheme = theme ?? resolveRollChatTheme("dark");
  const inner = drawBox(frame.cells, rect, {
    border: "rounded",
    style: frame.styles.style(activeTheme.styles.border),
  });
  fill(frame.cells, inner, frame.styles.style(activeTheme.styles.overlay));

  const padX = inner.columns >= 40 ? 2 : 1;
  const innerWidth = Math.max(8, inner.columns - padX * 2);
  let y = inner.y;

  // Header row matching Command Palette / Picker styling
  text(frame, inner.x + padX, y, "快捷键与交互", activeTheme.styles.overlayAccentBold, inner);
  const closeHint = "按 ? 或 Esc 关闭";
  const closeX = inner.x + inner.columns - padX - widthOf(closeHint);
  if (closeX > inner.x + padX + 14) {
    text(frame, closeX, y, closeHint, activeTheme.styles.overlayMuted, inner);
  }
  y += 1;

  if (y < inner.y + inner.rows) {
    text(
      frame,
      inner.x + padX,
      y,
      "─".repeat(innerWidth),
      activeTheme.styles.borderOnOverlay,
      inner,
    );
    y += 1;
  }

  const rows: ReadonlyArray<readonly [string, string]> = [
    ...(fastModeAvailable ? [["Ctrl+G", "开关 Fast（也可 /fast）"] as const] : []),
    ...TUI_SHORTCUT_ROWS,
  ];
  const keyColW = Math.min(20, Math.max(12, Math.floor(innerWidth * 0.28)));
  const availRows = Math.max(0, inner.y + inner.rows - y);
  for (let i = 0; i < Math.min(availRows, rows.length); i += 1) {
    const [keys, description] = rows[i]!;
    const rowY = y + i;
    text(
      frame,
      inner.x + padX,
      rowY,
      truncate(keys, keyColW),
      activeTheme.styles.overlayAccentBold,
      inner,
    );
    const descX = inner.x + padX + keyColW + 2;
    const remaining = inner.x + inner.columns - padX - descX;
    if (remaining > 3) {
      text(
        frame,
        descX,
        rowY,
        truncate(description, remaining),
        activeTheme.styles.overlayMuted,
        inner,
      );
    }
  }
}

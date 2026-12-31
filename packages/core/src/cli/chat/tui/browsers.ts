import {
  derivePermanentGrantPatchFromApproval,
  SCHEDULE_APPROVAL_DECISIONS,
  type AgentSession,
  type InvocationStatus,
  type ScheduleApprovalRecord,
  type ScheduleStatus,
} from "@roll-agent/runtime";
import {
  ApprovalBrowserController,
  formatApprovalDetailText,
  formatApprovalItemMeta,
  formatApprovalItemTitle,
  type ScheduleApprovalPort,
} from "../approval-browser.ts";
import {
  formatInvocationMode,
  formatInvocationStatus,
  ScheduleBrowserController,
  scheduleTaskMetadata,
  type ScheduleBrowserPort,
  type ScheduleRunDetail,
  type ScheduleTaskItem,
} from "../schedule-browser.ts";
import { HitRegionRegistry, pointInRect } from "./interactive-regions.ts";
import {
  center,
  createMarkdown,
  drawBox,
  drawLines,
  fill,
  ScrollArea,
  text,
  truncate,
  widthOf,
  wrap,
  type Frame,
  type Key,
  type Line,
  type Rect,
  type StyleInput,
  type Styles,
  type Theme,
} from "./lib.ts";
import { modalRevealBorderStyle } from "./motion.ts";
import { TextSelectionOverlay } from "./text-selection.ts";
import {
  dimBackdrop,
  normalizeRegionStyles,
  resolveRollChatTheme,
  type RollChatTheme,
} from "./theme.ts";

function buildWrappedLines(content: string, width: number, style: number): Line[] {
  const safeWidth = Math.max(8, width);
  const out: Line[] = [];
  for (const rawLine of content.split("\n")) {
    if (rawLine.length === 0) {
      out.push([]);
      continue;
    }
    for (const part of wrap(rawLine, safeWidth)) {
      out.push([{ text: ` ${part}`, style }]);
    }
  }
  return out;
}

function buildOverlayMarkdownTheme(theme: RollChatTheme): Theme {
  const p = theme.palette;
  if (!p.opaque) {
    return theme.tui;
  }
  const oBg = p.overlayBg ?? p.surfaceBg ?? p.canvasBg!;
  const sBg = p.surfaceBg ?? oBg;
  const hBg = p.hoverBg ?? sBg;
  const strong = p.strongFg!;
  const muted = p.mutedFg!;
  const border = p.borderFg!;
  return {
    ...theme.tui,
    primary: { fg: p.accentFg, bg: oBg, bold: true },
    success: { fg: p.successFg, bg: oBg, bold: true },
    destructive: { fg: p.dangerFg, bg: oBg, bold: true },
    muted: { fg: muted, bg: oBg },
    highlight: { fg: strong, bg: hBg, bold: true },
    selected: { fg: strong, bg: oBg, bold: true },
    code: { fg: p.codeInlineFg, bg: sBg },
    link: { fg: p.accentFg, bg: oBg, underline: true },
    heading: { fg: strong, bg: oBg, bold: true },
    border: { fg: border, bg: oBg },
    disabled: { fg: muted, bg: oBg },
    hover: { fg: strong, bg: hBg },
    active: { fg: p.accentFg, bg: oBg, bold: true },
    warning: { fg: p.warningFg, bg: oBg, bold: true },
    info: { fg: p.accentFg, bg: oBg },
    focusBorder: { fg: p.accentFg, bg: oBg, bold: true },
    surface: { bg: sBg },
  };
}

function buildScheduleDetailLines(
  styles: Styles,
  theme: RollChatTheme,
  md: ReturnType<typeof createMarkdown>,
  detail: ScheduleRunDetail,
  transcriptText: string,
  width: number,
  currentCwd: string,
): Line[] {
  const safeWidth = Math.max(12, width);
  const normal = styles.style(theme.styles.overlay);
  const strong = styles.style(theme.styles.overlayStrong);
  const muted = styles.style(theme.styles.overlayMuted);
  const accent = styles.style(theme.styles.overlayAccentBold);
  const danger = styles.style(theme.styles.overlayDanger);
  const warn = styles.style({
    fg: theme.palette.warningFg,
    ...(theme.palette.overlayBg === undefined ? {} : { bg: theme.palette.overlayBg }),
    bold: true,
  });
  const border = styles.style(theme.styles.borderOnOverlay);

  const out: Line[] = [];
  const pushBlank = (): void => {
    if (out.length > 0 && (out[out.length - 1]?.length ?? 0) > 0) {
      out.push([]);
    }
  };
  const pushMeta = (label: string, value: string, valueStyle = normal): void => {
    const prefix = ` ${label}  `;
    const budget = Math.max(8, safeWidth - widthOf(prefix));
    const wrapped = wrap(value, budget);
    const parts = wrapped.length > 0 ? wrapped : [value];
    for (let i = 0; i < parts.length; i += 1) {
      out.push([
        { text: i === 0 ? prefix : " ".repeat(widthOf(prefix)), style: muted },
        { text: parts[i]!, style: valueStyle },
      ]);
    }
  };
  const pushMarkdown = (source: string): void => {
    const rendered = md.lines(source, Math.max(8, safeWidth - 2));
    for (const row of rendered) {
      out.push(row.length === 0 ? [] : [{ text: " ", style: normal }, ...row]);
    }
  };

  // 1. Structured metadata header
  out.push([
    {
      text: ` ${detail.taskName} · 第 ${String(detail.attempt)} 次尝试 · ${formatInvocationStatus(detail.status)}`,
      style: strong,
    },
  ]);
  out.push([]);
  pushMeta("运行 ID", detail.invocationId);
  pushMeta("触发方式", formatInvocationMode(detail.mode));
  if (detail.statusUnavailableReason !== undefined) {
    pushMeta(
      "状态说明",
      detail.statusUnavailableReason === "ledger_missing"
        ? "运行账本记录已不可用"
        : "账本仅保留当前尝试的状态",
      muted,
    );
  }
  pushMeta("任务目录", detail.cwd);
  pushMeta("当前目录", currentCwd, muted);
  if (detail.sessionId !== undefined) {
    pushMeta("执行会话", detail.sessionId, muted);
  }

  if (detail.pendingActions !== undefined && detail.pendingActions.length > 0) {
    pushBlank();
    out.push([{ text: " 待确认操作", style: warn }]);
    for (const item of detail.pendingActions) {
      for (const seg of wrap(item, Math.max(8, safeWidth - 4))) {
        out.push([{ text: `   · ${seg}`, style: normal }]);
      }
    }
  }

  if (detail.error !== undefined) {
    pushBlank();
    pushMeta("错误", detail.error, danger);
  }

  if (detail.unavailableReason !== undefined) {
    pushBlank();
    pushMeta("说明", detail.unavailableReason, muted);
  }

  // 2. Markdown-rendered execution summary report
  if (detail.summary !== undefined && detail.summary.trim().length > 0) {
    pushBlank();
    out.push([{ text: " 运行结果", style: accent }]);
    out.push([]);
    pushMarkdown(detail.summary);
  }

  // 3. Soft divider + Markdown-rendered transcript replay
  pushBlank();
  out.push([{ text: ` ${"─".repeat(Math.min(56, Math.max(8, safeWidth - 2)))}`, style: border }]);
  out.push([]);
  const transcriptSource = transcriptText.trim();
  if (transcriptSource.length === 0) {
    out.push([{ text: " 暂无已提交的对话内容", style: muted }]);
  } else {
    pushMarkdown(transcriptSource);
  }

  return out;
}

function modalBoxRect(total: Rect, preferredMaxHeight?: number): Rect {
  if (total.columns <= 52 || total.rows <= 14) {
    return total;
  }
  const width = Math.min(110, Math.max(56, total.columns - 6));
  const maxHeight = Math.min(total.rows - 2, Math.max(16, total.rows - 4));
  const height =
    preferredMaxHeight === undefined
      ? maxHeight
      : Math.max(12, Math.min(maxHeight, preferredMaxHeight));
  return center(total, width, height);
}

interface PillButtonSpec {
  readonly id: string;
  readonly label: string;
  readonly style: StyleInput;
  readonly hoverStyle?: StyleInput;
  readonly onClick: () => void;
}

function drawRightPills(
  frame: Frame,
  rowY: number,
  minLeftX: number,
  rightEdgeX: number,
  pills: readonly PillButtonSpec[],
  regions: HitRegionRegistry,
  theme: RollChatTheme,
): number {
  let cursorRight = rightEdgeX;
  for (let i = pills.length - 1; i >= 0; i -= 1) {
    const pill = pills[i]!;
    const w = widthOf(pill.label);
    const x = cursorRight - w;
    if (x < minLeftX) break;
    const rect: Rect = { x, y: rowY, columns: w, rows: 1 };
    const hovered = regions.register(pill.id, rect, pill.onClick);
    text(
      frame,
      x,
      rowY,
      pill.label,
      hovered ? (pill.hoverStyle ?? theme.styles.pillHover) : pill.style,
      rect,
    );
    cursorRight = x - 1;
  }
  return cursorRight;
}

function approvalStatusBadge(
  item: ScheduleApprovalRecord,
  theme: RollChatTheme,
  rowBg: `#${string}` | undefined,
): { readonly text: string; readonly style: StyleInput } {
  const { palette } = theme;
  const make = (fg: `#${string}` | undefined, bold = false): StyleInput => ({
    ...(fg === undefined ? {} : { fg }),
    ...(rowBg === undefined ? {} : { bg: rowBg }),
    ...(bold ? { bold: true } : {}),
  });
  switch (item.decision) {
    case SCHEDULE_APPROVAL_DECISIONS.pending:
      return { text: "● 待处理", style: make(palette.warningFg, true) };
    case SCHEDULE_APPROVAL_DECISIONS.approved:
      return { text: "✓ 已放行", style: make(palette.successFg) };
    case SCHEDULE_APPROVAL_DECISIONS.rejected:
      return { text: "✕ 已拒绝", style: make(palette.dangerFg) };
    default:
      return { text: `○ ${item.decision}`, style: make(palette.mutedFg) };
  }
}

function taskStatusBadge(
  task: ScheduleTaskItem,
  theme: RollChatTheme,
  rowBg: `#${string}` | undefined,
): { readonly text: string; readonly style: StyleInput } {
  const { palette } = theme;
  const make = (fg: `#${string}` | undefined, bold = false): StyleInput => ({
    ...(fg === undefined ? {} : { fg }),
    ...(rowBg === undefined ? {} : { bg: rowBg }),
    ...(bold ? { bold: true } : {}),
  });
  if (task.removed || task.status === null) {
    return { text: "○ 已移除", style: make(palette.mutedFg) };
  }
  const map: Record<
    ScheduleStatus,
    { readonly text: string; readonly fg: `#${string}`; readonly bold?: boolean }
  > = {
    active: { text: "● 运行中", fg: palette.successFg, bold: true },
    paused: { text: "◌ 已暂停", fg: palette.warningFg },
    completed: { text: "✓ 已结束", fg: palette.secondaryFg ?? palette.mutedFg ?? palette.accentFg },
  };
  const info = map[task.status];
  return { text: info.text, style: make(info.fg, info.bold === true) };
}

function invocationStatusBadge(
  status: InvocationStatus | null,
  theme: RollChatTheme,
  rowBg: `#${string}` | undefined,
): { readonly text: string; readonly style: StyleInput } {
  const { palette } = theme;
  const label = formatInvocationStatus(status);
  const fg =
    status === "completed"
      ? palette.successFg
      : status === "failed"
        ? palette.dangerFg
        : status === "needs_confirmation" || status === "retry"
          ? palette.warningFg
          : status === "running" || status === "claimed"
            ? palette.accentFg
            : palette.mutedFg;
  const dot =
    status === "completed"
      ? "✓"
      : status === "failed"
        ? "✕"
        : status === "running" || status === "needs_confirmation"
          ? "●"
          : "○";
  return {
    text: `${dot} ${label}`,
    style: {
      ...(fg === undefined ? {} : { fg }),
      ...(rowBg === undefined ? {} : { bg: rowBg }),
      ...(status === "running" || status === "needs_confirmation" ? { bold: true } : {}),
    },
  };
}

const APPROVAL_ACTIONS = {
  y: "放行并续跑",
  p: "放行并永久允许",
  x: "仅执行不续跑",
  n: "拒绝",
} as const;
type ApprovalAction = keyof typeof APPROVAL_ACTIONS;

function approvalActions(item: ScheduleApprovalRecord): readonly ApprovalAction[] {
  if (item.decision !== SCHEDULE_APPROVAL_DECISIONS.pending) return [];
  if (!item.replayable) return ["n"];
  return derivePermanentGrantPatchFromApproval(item).eligible
    ? ["y", "p", "x", "n"]
    : ["y", "x", "n"];
}

/**
 * Modern GUI modal browser for `/approvals` with Backdrop Dimming, rounded card layout,
 * wheel scrolling, pointer hover, semantic status badges, and clickable action buttons
 * (preserving explicit 2-step confirmation for every approval decision).
 */
export class ApprovalBrowserView {
  readonly controller: ApprovalBrowserController;
  private readonly unsub: () => void;
  private readonly onClose: () => void;
  private readonly onRedraw: () => void;
  private readonly onCopy: (copied: string) => void;
  private readonly regions = new HitRegionRegistry();
  private cursor = 0;
  private actions: readonly ApprovalAction[] = [];
  private pendingAction: ApprovalAction | undefined;
  private lastScrollApi: { scroll: (key: Key) => boolean; scrollToStart: () => boolean } | null =
    null;
  private lastBoxRect: Rect | null = null;
  private lastListRect: Rect | null = null;
  private lastVisibleStart = 0;
  private lastCardStride = 3;

  constructor(
    port: ScheduleApprovalPort,
    options: {
      readonly initialIncludeHistory?: boolean;
      readonly onMutated?: () => void;
      readonly onClose: () => void;
      readonly onRedraw: () => void;
      readonly onCopy: (copied: string) => void;
    },
  ) {
    this.onClose = options.onClose;
    this.onRedraw = options.onRedraw;
    this.onCopy = options.onCopy;
    this.controller = new ApprovalBrowserController(port, {
      ...(options.initialIncludeHistory === undefined
        ? {}
        : { initialIncludeHistory: options.initialIncludeHistory }),
      ...(options.onMutated === undefined ? {} : { onMutated: options.onMutated }),
    });
    this.unsub = this.controller.subscribe(() => {
      const snap = this.controller.getSnapshot();
      this.pendingAction = undefined;
      this.actions =
        snap.view.kind === "detail" && !snap.busy ? approvalActions(snap.view.item) : [];
      if (snap.view.kind === "list") {
        this.cursor = Math.max(0, Math.min(this.cursor, Math.max(0, snap.view.items.length - 1)));
      }
      this.onRedraw();
    });
    this.controller.refresh().catch(() => undefined);
  }

  dispose(): void {
    this.unsub();
  }

  private commitPendingAction(action: ApprovalAction): void {
    this.pendingAction = undefined;
    if (action === "n") this.controller.reject();
    else if (action === "x") this.controller.approve({ skipContinuation: true });
    else if (action === "p") this.controller.approve({ rememberForSchedule: true });
    else this.controller.approve();
  }

  private moveCursor(delta: number, count: number): void {
    if (count <= 0) return;
    this.cursor = Math.max(0, Math.min(count - 1, this.cursor + delta));
    this.onRedraw();
  }

  handleKey(key: Key): boolean {
    const snap = this.controller.getSnapshot();

    // Pointer hover, wheel scrolling, backdrop click & interactive buttons
    if (key.mouse !== undefined) {
      const { x, y, action, button } = key.mouse;
      if (action === "move") {
        if (this.regions.updateHover(x, y)) {
          this.onRedraw();
        }
        return true;
      }

      if (
        action === "press" &&
        button === "left" &&
        this.lastBoxRect !== null &&
        !pointInRect(x, y, this.lastBoxRect)
      ) {
        if (!this.controller.isMutating()) {
          if (this.pendingAction !== undefined) {
            this.pendingAction = undefined;
            this.onRedraw();
          } else {
            this.onClose();
          }
        }
        return true;
      }

      if (action === "press" && button === "left") {
        if (this.regions.dispatchClick(x, y)) {
          return true;
        }
      }

      if (
        snap.view.kind === "list" &&
        !snap.busy &&
        this.lastBoxRect !== null &&
        pointInRect(x, y, this.lastBoxRect)
      ) {
        if (action === "scroll-up") {
          this.moveCursor(-1, snap.view.items.length);
          return true;
        }
        if (action === "scroll-down") {
          this.moveCursor(1, snap.view.items.length);
          return true;
        }
        if (
          action === "press" &&
          button === "left" &&
          this.lastListRect !== null &&
          pointInRect(x, y, this.lastListRect)
        ) {
          const relY = y - this.lastListRect.y;
          const slot = Math.floor(relY / this.lastCardStride);
          const inCardBody = relY % this.lastCardStride < 2;
          const index = this.lastVisibleStart + slot;
          const item = inCardBody ? snap.view.items[index] : undefined;
          if (item !== undefined) {
            this.cursor = index;
            this.controller.choose(item.id);
            return true;
          }
        }
      }
      return true;
    }

    if (this.pendingAction !== undefined) {
      if (key.name === "escape") {
        this.pendingAction = undefined;
        this.onRedraw();
      } else if (key.name === "enter" && key.alone) {
        this.commitPendingAction(this.pendingAction);
      }
      return true;
    }

    if (key.name === "escape" && !key.alt) {
      if (this.controller.isMutating()) {
        return true;
      }
      if (!this.controller.back()) {
        this.onClose();
      }
      return true;
    }

    if (snap.busy) {
      return true;
    }

    if (snap.view.kind === "list") {
      const count = snap.view.items.length;
      if (key.name === "up" && count > 0) {
        this.cursor = this.cursor <= 0 ? count - 1 : this.cursor - 1;
        this.onRedraw();
        return true;
      }
      if (key.name === "down" && count > 0) {
        this.cursor = this.cursor >= count - 1 ? 0 : this.cursor + 1;
        this.onRedraw();
        return true;
      }
      if (key.name === "pageup" && count > 0) {
        this.moveCursor(-5, count);
        return true;
      }
      if (key.name === "pagedown" && count > 0) {
        this.moveCursor(5, count);
        return true;
      }
      if (key.name === "enter" && count > 0) {
        const target = snap.view.items[this.cursor];
        if (target !== undefined) {
          this.controller.choose(target.id);
        }
        return true;
      }
      if (!key.ctrl && !key.alt && key.name === "char") {
        const ch = key.text.toLowerCase();
        if (ch === "h") {
          this.controller.toggleHistory().catch(() => undefined);
          return true;
        }
        if (ch === "r") {
          this.controller.refresh().catch(() => undefined);
          return true;
        }
        if (ch === "q") {
          this.onClose();
          return true;
        }
      }
      return false;
    }

    // Detail view
    if (
      key.name === "up" ||
      key.name === "down" ||
      key.name === "pageup" ||
      key.name === "pagedown" ||
      key.name === "home" ||
      key.name === "end"
    ) {
      return this.lastScrollApi?.scroll(key) ?? false;
    }

    if (!key.ctrl && !key.alt && key.name === "char") {
      const ch = key.text.toLowerCase();
      if (ch === "r") {
        this.controller.refresh().catch(() => undefined);
        return true;
      }
      const action = this.actions.find((candidate) => candidate === ch);
      if (action !== undefined && key.alone) {
        this.pendingAction = action;
        this.onRedraw();
        return true;
      }
    }
    return false;
  }

  render(
    frame: Frame,
    rect: Rect,
    theme?: RollChatTheme,
    options?: { readonly openedAtFrameMs?: number | undefined; readonly reducedMotion?: boolean },
  ): void {
    const activeTheme = theme ?? resolveRollChatTheme("dark");
    const { palette } = activeTheme;
    const oBg = palette.overlayBg ?? palette.surfaceBg;
    const hBg = palette.hoverBg;
    this.regions.beginFrame(frame.pointer);

    const snap = this.controller.getSnapshot();
    const compactEmpty = snap.view.kind === "list" && !snap.busy && snap.view.items.length === 0;
    dimBackdrop(frame, activeTheme);
    const box = modalBoxRect(rect, compactEmpty ? 14 : undefined);
    this.lastBoxRect = box;
    const borderStyle = modalRevealBorderStyle(
      frame,
      options?.openedAtFrameMs,
      activeTheme,
      options?.reducedMotion === true,
    );
    const inner = drawBox(frame.cells, box, {
      border: "rounded",
      style: frame.styles.style(borderStyle),
    });
    fill(frame.cells, inner, frame.styles.style(activeTheme.styles.overlay));
    if (inner.rows < 5 || inner.columns < 18) return;

    const padX = inner.columns >= 44 ? 2 : 1;
    const innerWidth = Math.max(6, inner.columns - padX * 2);
    const roomy = inner.rows >= 14;
    let y = roomy ? inner.y + 1 : inner.y;

    const title =
      snap.view.kind === "list"
        ? `定时任务审批 · ${snap.view.includeHistory ? "全部记录" : "仅待处理"} (${String(snap.view.items.length)})`
        : `审批详情 · ${snap.view.item.scheduleName}`;

    // Header interactive pill toolbar
    const headerPills: PillButtonSpec[] = [];
    if (snap.view.kind === "list") {
      headerPills.push({
        id: "approvals:toggle-history",
        label: snap.view.includeHistory ? " 仅待处理 " : " 查看历史 ",
        style: activeTheme.styles.pill,
        onClick: () => {
          if (!snap.busy) this.controller.toggleHistory().catch(() => undefined);
        },
      });
    } else {
      headerPills.push({
        id: "approvals:back",
        label: " ← 列表 ",
        style: activeTheme.styles.pill,
        onClick: () => {
          if (!this.controller.isMutating()) {
            this.pendingAction = undefined;
            this.controller.back();
          }
        },
      });
    }
    headerPills.push({
      id: "approvals:refresh",
      label: snap.busy ? " 同步中… " : " ↻ 刷新 ",
      style: snap.busy ? activeTheme.styles.pillWarning : activeTheme.styles.pill,
      onClick: () => {
        if (!snap.busy) this.controller.refresh().catch(() => undefined);
      },
    });
    headerPills.push({
      id: "approvals:close",
      label: " × ",
      style: activeTheme.styles.overlayMuted,
      hoverStyle: activeTheme.styles.pillDanger,
      onClick: () => {
        if (!this.controller.isMutating()) this.onClose();
      },
    });

    const rightUsed = drawRightPills(
      frame,
      y,
      inner.x + padX + 18,
      inner.x + inner.columns - padX,
      headerPills,
      this.regions,
      activeTheme,
    );
    const titleBudget = Math.max(8, rightUsed - (inner.x + padX) - 1);
    text(
      frame,
      inner.x + padX,
      y,
      truncate(title, titleBudget),
      activeTheme.styles.overlayAccentBold,
      inner,
    );
    y += 1;

    text(
      frame,
      inner.x + padX,
      y,
      "─".repeat(innerWidth),
      activeTheme.styles.borderOnOverlay,
      inner,
    );
    y += roomy ? 2 : 1;

    const hintY = inner.y + inner.rows - 1;
    const footerDividerY = roomy && hintY - y >= 6 ? hintY - 1 : -1;
    let bottomLimit = footerDividerY > y ? footerDividerY : hintY;

    // Action button bar on detail view
    const showActionRow =
      snap.view.kind === "detail" &&
      !snap.busy &&
      (this.pendingAction !== undefined || this.actions.length > 0) &&
      bottomLimit - y >= 4;
    const actionRowY = showActionRow ? bottomLimit - 1 : -1;
    if (showActionRow) {
      bottomLimit -= 2;
    }

    if (snap.error !== undefined && bottomLimit > y) {
      bottomLimit -= 1;
      text(
        frame,
        inner.x + padX,
        bottomLimit,
        truncate(`错误：${snap.error}`, innerWidth),
        activeTheme.styles.overlayDanger,
        inner,
      );
    } else if (snap.feedback !== undefined && bottomLimit > y) {
      bottomLimit -= 1;
      const fbStyle: StyleInput =
        snap.feedback.tone === "warning"
          ? { fg: palette.warningFg, ...(oBg === undefined ? {} : { bg: oBg }) }
          : { fg: palette.successFg, ...(oBg === undefined ? {} : { bg: oBg }) };
      text(
        frame,
        inner.x + padX,
        bottomLimit,
        truncate(snap.feedback.text, innerWidth),
        fbStyle,
        inner,
      );
    }

    const bodyRect: Rect = {
      x: inner.x,
      y,
      columns: inner.columns,
      rows: Math.max(1, bottomLimit - y),
    };

    if (footerDividerY > 0) {
      text(
        frame,
        inner.x + padX,
        footerDividerY,
        "─".repeat(innerWidth),
        activeTheme.styles.borderOnOverlay,
        inner,
      );
    }

    if (snap.view.kind === "list") {
      this.lastListRect = bodyRect;
      const items = snap.view.items;
      if (items.length === 0) {
        if (snap.busy) {
          text(
            frame,
            bodyRect.x + padX,
            bodyRect.y,
            truncate("正在加载审批记录…", innerWidth),
            activeTheme.styles.overlayMuted,
            bodyRect,
          );
        } else {
          const titleLine = snap.view.includeHistory
            ? "○ 暂无任何定时任务审批记录"
            : "✓ 当前没有待处理的定时任务审批";
          const subLine = snap.view.includeHistory
            ? "当定时任务触发敏感操作时，审批记录会显示在这里"
            : "定时任务触发高风险操作时会自动暂挂并等待你的确认";
          const midY = bodyRect.y + Math.max(0, Math.floor((bodyRect.rows - 4) / 2));
          const titleShown = truncate(titleLine, innerWidth);
          const titleX =
            bodyRect.x + Math.max(padX, Math.floor((bodyRect.columns - widthOf(titleShown)) / 2));
          text(
            frame,
            titleX,
            midY,
            titleShown,
            snap.view.includeHistory
              ? activeTheme.styles.overlayStrong
              : { fg: palette.successFg, ...(oBg === undefined ? {} : { bg: oBg }), bold: true },
            bodyRect,
          );
          if (midY + 1 < bodyRect.y + bodyRect.rows) {
            const subShown = truncate(subLine, innerWidth);
            const subX =
              bodyRect.x + Math.max(padX, Math.floor((bodyRect.columns - widthOf(subShown)) / 2));
            text(frame, subX, midY + 1, subShown, activeTheme.styles.overlayMuted, bodyRect);
          }
          if (!snap.view.includeHistory && midY + 3 < bodyRect.y + bodyRect.rows) {
            const ctaLabel = " 查看历史审批 (h) ";
            const ctaW = widthOf(ctaLabel);
            const ctaX = bodyRect.x + Math.max(padX, Math.floor((bodyRect.columns - ctaW) / 2));
            const ctaRect: Rect = { x: ctaX, y: midY + 3, columns: ctaW, rows: 1 };
            const hovered = this.regions.register("approvals:empty-history", ctaRect, () => {
              this.controller.toggleHistory().catch(() => undefined);
            });
            text(
              frame,
              ctaX,
              midY + 3,
              ctaLabel,
              hovered ? activeTheme.styles.badgePrimary : activeTheme.styles.pillAccent,
              ctaRect,
            );
          }
        }
      } else {
        const cardStride = bodyRect.rows >= 9 ? 3 : 2;
        this.lastCardStride = cardStride;
        const slotsPerScreen = Math.max(
          1,
          Math.floor((bodyRect.rows + (cardStride - 2)) / cardStride),
        );
        const safeCursor = Math.max(0, Math.min(this.cursor, items.length - 1));
        const first = Math.min(
          Math.max(0, safeCursor - slotsPerScreen + 1),
          Math.max(0, items.length - slotsPerScreen),
        );
        this.lastVisibleStart = first;

        for (let i = 0; i < slotsPerScreen && first + i < items.length; i += 1) {
          const item = items[first + i]!;
          const rowY = bodyRect.y + i * cardStride;
          if (rowY >= bodyRect.y + bodyRect.rows) break;
          const cardH = rowY + 1 < bodyRect.y + bodyRect.rows ? 2 : 1;
          const cardRect: Rect = {
            x: bodyRect.x + padX - 1,
            y: rowY,
            columns: Math.max(6, bodyRect.columns - (padX - 1) * 2),
            rows: cardH,
          };
          const hovered = pointInRect(frame.pointer.x, frame.pointer.y, cardRect);
          const active = first + i === safeCursor;
          const lit = active || hovered;
          if (lit) {
            fill(frame.cells, cardRect, frame.styles.style(activeTheme.styles.hover));
          }
          const rowBg = lit ? hBg : oBg;
          const badge = approvalStatusBadge(item, activeTheme, rowBg);
          const badgeW = widthOf(badge.text);
          const stripeStyle = active
            ? activeTheme.styles.pillAccent
            : lit
              ? activeTheme.styles.hover
              : activeTheme.styles.overlayMuted;
          const titleStyle = lit
            ? activeTheme.styles.hoverStrong
            : item.decision === SCHEDULE_APPROVAL_DECISIONS.pending
              ? { fg: palette.warningFg, ...(oBg === undefined ? {} : { bg: oBg }), bold: true }
              : activeTheme.styles.overlayStrong;
          const metaStyle = lit ? activeTheme.styles.hover : activeTheme.styles.overlayMuted;

          text(frame, bodyRect.x + padX, rowY, active ? "▌ " : "  ", stripeStyle, cardRect);
          const titleBudgetCols = Math.max(8, innerWidth - 2 - badgeW - 2);
          text(
            frame,
            bodyRect.x + padX + 2,
            rowY,
            truncate(formatApprovalItemTitle(item), titleBudgetCols),
            titleStyle,
            cardRect,
          );
          text(
            frame,
            bodyRect.x + bodyRect.columns - padX - badgeW,
            rowY,
            badge.text,
            badge.style,
            cardRect,
          );

          if (cardH >= 2) {
            if (active) {
              text(frame, bodyRect.x + padX, rowY + 1, "▌ ", stripeStyle, cardRect);
            }
            text(
              frame,
              bodyRect.x + padX + 2,
              rowY + 1,
              truncate(formatApprovalItemMeta(item), Math.max(6, innerWidth - 2)),
              metaStyle,
              cardRect,
            );
          }
        }

        // Scroll range indicator in footer right
        const endShown = Math.min(items.length, first + slotsPerScreen);
        const posLabel = `${String(first + 1)}–${String(endShown)} / ${String(items.length)}`;
        text(
          frame,
          inner.x + inner.columns - padX - widthOf(posLabel),
          hintY,
          posLabel,
          activeTheme.styles.overlayMuted,
          inner,
        );
      }

      const listHint =
        items.length === 0
          ? "h 切换历史 · r 刷新 · Esc 返回"
          : "滚轮 / ↑↓ 选择 · 单击 / Enter 详情 · h 切换历史 · Esc 返回";
      const listHintBudget = items.length === 0 ? innerWidth : Math.max(10, innerWidth - 12);
      text(
        frame,
        inner.x + padX,
        hintY,
        truncate(listHint, listHintBudget),
        activeTheme.styles.overlayMuted,
        inner,
      );
      return;
    }

    // Detail view
    this.lastListRect = null;
    const detailText = formatApprovalDetailText(snap.view.item, snap.view.followUpApprovals);
    const detailLines = buildWrappedLines(
      detailText,
      Math.max(8, bodyRect.columns - padX * 2 - 2),
      frame.styles.style(activeTheme.styles.overlay),
    );
    const scrollRect: Rect = {
      x: bodyRect.x + padX - 1,
      y: bodyRect.y,
      columns: Math.max(8, bodyRect.columns - (padX - 1) * 2),
      rows: bodyRect.rows,
    };

    ScrollArea.Root(
      frame,
      {
        id: `approval-detail-${snap.view.item.id}`,
        label: "审批详情内容",
        focusable: false,
        total: detailLines.length,
      },
      (areaRoot) => {
        this.lastScrollApi = areaRoot.api;
        ScrollArea.Viewport(areaRoot, scrollRect, (viewport) => {
          drawLines(frame, viewport.rect, detailLines, viewport.api.offset());
          TextSelectionOverlay.Root(
            frame,
            {
              id: "approval-detail-selection",
              onCopy: this.onCopy,
            },
            (selRoot) => {
              TextSelectionOverlay.Surface(selRoot, viewport.rect);
            },
          );
        });
      },
    );
    normalizeRegionStyles(frame, scrollRect, activeTheme, "overlay");

    // Interactive action button row (with 2-step confirmation)
    if (showActionRow && actionRowY >= y) {
      let ax = inner.x + padX;
      if (this.pendingAction !== undefined) {
        const chosen = this.pendingAction;
        const label =
          chosen === "p"
            ? "确认放行并永久允许（仅本任务）并续跑？"
            : `确认${APPROVAL_ACTIONS[chosen]}？`;
        ax = text(
          frame,
          ax,
          actionRowY,
          truncate(label, Math.max(10, innerWidth - 24)),
          { fg: palette.warningFg, ...(oBg === undefined ? {} : { bg: oBg }), bold: true },
          inner,
        );
        ax += 2;
        const confirmLabel = " ✓ Enter 确认 ";
        const confirmW = widthOf(confirmLabel);
        if (ax + confirmW < inner.x + inner.columns - padX) {
          const confirmRect: Rect = { x: ax, y: actionRowY, columns: confirmW, rows: 1 };
          const hovered = this.regions.register("approvals:confirm-exec", confirmRect, () => {
            this.commitPendingAction(chosen);
          });
          text(
            frame,
            ax,
            actionRowY,
            confirmLabel,
            hovered ? activeTheme.styles.badgePrimary : activeTheme.styles.pillAccent,
            confirmRect,
          );
          ax += confirmW + 1;
        }
        const cancelLabel = " Esc 取消 ";
        const cancelW = widthOf(cancelLabel);
        if (ax + cancelW <= inner.x + inner.columns - padX) {
          const cancelRect: Rect = { x: ax, y: actionRowY, columns: cancelW, rows: 1 };
          const hovered = this.regions.register("approvals:confirm-cancel", cancelRect, () => {
            this.pendingAction = undefined;
            this.onRedraw();
          });
          text(
            frame,
            ax,
            actionRowY,
            cancelLabel,
            hovered ? activeTheme.styles.pillHover : activeTheme.styles.pill,
            cancelRect,
          );
        }
      } else {
        if (!snap.view.item.replayable) {
          ax = text(
            frame,
            ax,
            actionRowY,
            "不可重放  ",
            { fg: palette.warningFg, ...(oBg === undefined ? {} : { bg: oBg }) },
            inner,
          );
        }
        for (const action of this.actions) {
          const btnLabel = ` ${action.toUpperCase()} ${APPROVAL_ACTIONS[action]} `;
          const btnW = widthOf(btnLabel);
          if (ax + btnW > inner.x + inner.columns - padX) break;
          const btnRect: Rect = { x: ax, y: actionRowY, columns: btnW, rows: 1 };
          const hovered = this.regions.register(`approvals:act:${action}`, btnRect, () => {
            this.pendingAction = action;
            this.onRedraw();
          });
          const baseStyle =
            action === "n"
              ? activeTheme.styles.pillDanger
              : action === "p"
                ? activeTheme.styles.pillWarning
                : action === "y"
                  ? {
                      fg: palette.successFg,
                      ...(hBg === undefined ? {} : { bg: hBg }),
                      bold: true,
                    }
                  : activeTheme.styles.pillAccent;
          const hoverStyle =
            action === "n" ? activeTheme.styles.badgeDanger : activeTheme.styles.badgePrimary;
          text(frame, ax, actionRowY, btnLabel, hovered ? hoverStyle : baseStyle, btnRect);
          ax += btnW + 1;
        }
      }
    }

    let detailHint = "滚轮 / PgUp / PgDn 翻页 · 拖选即复制 · Esc 返回列表";
    if (snap.busy) {
      detailHint = snap.busyLabel ?? "正在处理审批…";
    } else if (this.pendingAction !== undefined && !showActionRow) {
      const action =
        this.pendingAction === "p"
          ? "放行并永久允许（仅本任务）并续跑"
          : APPROVAL_ACTIONS[this.pendingAction];
      detailHint = `确认${action}？ Enter 确认 · Esc 取消`;
    } else if (this.actions.length > 0 && !showActionRow) {
      const shortcuts = this.actions.map(
        (action) => `${action.toUpperCase()} ${APPROVAL_ACTIONS[action]}`,
      );
      detailHint = [...shortcuts, "Esc 返回列表"].join(" · ");
    }
    text(
      frame,
      inner.x + padX,
      hintY,
      truncate(detailHint, innerWidth),
      this.pendingAction === undefined
        ? activeTheme.styles.overlayMuted
        : { fg: palette.warningFg, ...(oBg === undefined ? {} : { bg: oBg }), bold: true },
      inner,
    );
  }
}

/**
 * Modern GUI modal browser for `/schedule` with Backdrop Dimming, rounded card layout,
 * wheel scrolling, pointer hover, semantic status badges, and clickable toolbar buttons.
 */
export class ScheduleBrowserView {
  readonly controller: ScheduleBrowserController;
  private readonly unsub: () => void;
  private readonly onClose: () => void;
  private readonly onContinue: (session: AgentSession) => void;
  private readonly onRedraw: () => void;
  private readonly onCopy: (copied: string) => void;
  private readonly regions = new HitRegionRegistry();
  private cursor = 0;
  private lastScrollApi: { scroll: (key: Key) => boolean } | null = null;
  private lastBoxRect: Rect | null = null;
  private lastListRect: Rect | null = null;
  private lastVisibleStart = 0;
  private lastCardStride = 3;
  private detailMarkdown: ReturnType<typeof createMarkdown> | null = null;
  private detailStylesRef: Styles | null = null;
  private detailStylesGen = -1;
  private detailThemeName = "";

  private ensureDetailMarkdown(
    frame: Frame,
    theme: RollChatTheme,
  ): ReturnType<typeof createMarkdown> {
    const gen = frame.styles.generation();
    if (
      this.detailMarkdown === null ||
      this.detailStylesRef !== frame.styles ||
      this.detailStylesGen !== gen ||
      this.detailThemeName !== theme.name
    ) {
      this.detailMarkdown = createMarkdown(frame.styles, buildOverlayMarkdownTheme(theme));
      this.detailStylesRef = frame.styles;
      this.detailStylesGen = gen;
      this.detailThemeName = theme.name;
    }
    return this.detailMarkdown;
  }

  constructor(
    port: ScheduleBrowserPort,
    options: {
      readonly onClose: () => void;
      readonly onContinue: (session: AgentSession) => void;
      readonly onRedraw: () => void;
      readonly onCopy: (copied: string) => void;
    },
  ) {
    this.onClose = options.onClose;
    this.onContinue = options.onContinue;
    this.onRedraw = options.onRedraw;
    this.onCopy = options.onCopy;
    this.controller = new ScheduleBrowserController(port);
    this.unsub = this.controller.subscribe(() => {
      const snap = this.controller.getSnapshot();
      const count =
        snap.view.kind === "tasks"
          ? snap.view.tasks.length
          : snap.view.kind === "runs"
            ? snap.view.page.items.length
            : 0;
      this.cursor = Math.max(0, Math.min(this.cursor, Math.max(0, count - 1)));
      this.onRedraw();
    });
    this.controller.refresh().catch(() => undefined);
  }

  dispose(): void {
    this.unsub();
  }

  private moveCursor(delta: number, count: number): void {
    if (count <= 0) return;
    this.cursor = Math.max(0, Math.min(count - 1, this.cursor + delta));
    this.onRedraw();
  }

  private triggerContinueRun(): void {
    this.controller
      .continueRun()
      .then((session) => {
        if (session !== undefined) {
          this.onContinue(session);
        }
      })
      .catch(() => undefined);
  }

  handleKey(key: Key): boolean {
    const snap = this.controller.getSnapshot();

    if (key.mouse !== undefined) {
      const { x, y, action, button } = key.mouse;
      if (action === "move") {
        if (this.regions.updateHover(x, y)) {
          this.onRedraw();
        }
        return true;
      }

      if (
        action === "press" &&
        button === "left" &&
        this.lastBoxRect !== null &&
        !pointInRect(x, y, this.lastBoxRect)
      ) {
        this.onClose();
        return true;
      }

      if (action === "press" && button === "left") {
        if (this.regions.dispatchClick(x, y)) {
          return true;
        }
      }

      if (
        (snap.view.kind === "tasks" || snap.view.kind === "runs") &&
        !snap.busy &&
        this.lastBoxRect !== null &&
        pointInRect(x, y, this.lastBoxRect)
      ) {
        const list = snap.view.kind === "tasks" ? snap.view.tasks : snap.view.page.items;
        if (action === "scroll-up") {
          this.moveCursor(-1, list.length);
          return true;
        }
        if (action === "scroll-down") {
          this.moveCursor(1, list.length);
          return true;
        }
        if (
          action === "press" &&
          button === "left" &&
          this.lastListRect !== null &&
          pointInRect(x, y, this.lastListRect)
        ) {
          const relY = y - this.lastListRect.y;
          const slot = Math.floor(relY / this.lastCardStride);
          const inCardBody = relY % this.lastCardStride < 2;
          const idx = this.lastVisibleStart + slot;
          const picked = inCardBody ? list[idx] : undefined;
          if (picked !== undefined) {
            this.cursor = idx;
            this.controller.choose(picked.id).catch(() => undefined);
            return true;
          }
        }
      }
      return true;
    }

    if (key.name === "escape" && !key.alt) {
      if (!this.controller.back()) {
        this.onClose();
      } else {
        this.cursor = 0;
      }
      return true;
    }

    if (snap.busy) {
      return true;
    }

    if (snap.view.kind === "tasks" || snap.view.kind === "runs") {
      const list = snap.view.kind === "tasks" ? snap.view.tasks : snap.view.page.items;
      const count = list.length;
      if (key.name === "up" && count > 0) {
        this.cursor = this.cursor <= 0 ? count - 1 : this.cursor - 1;
        this.onRedraw();
        return true;
      }
      if (key.name === "down" && count > 0) {
        this.cursor = this.cursor >= count - 1 ? 0 : this.cursor + 1;
        this.onRedraw();
        return true;
      }
      if (key.name === "pageup" && count > 0) {
        this.moveCursor(-5, count);
        return true;
      }
      if (key.name === "pagedown" && count > 0) {
        this.moveCursor(5, count);
        return true;
      }
      if (key.name === "enter" && count > 0) {
        const picked = list[this.cursor];
        if (picked !== undefined) {
          this.controller.choose(picked.id).catch(() => undefined);
        }
        return true;
      }
      if (!key.ctrl && !key.alt && key.name === "char") {
        const ch = key.text.toLowerCase();
        if (ch === "r") {
          this.controller.refresh().catch(() => undefined);
          return true;
        }
        if (ch === "q") {
          this.onClose();
          return true;
        }
        if (snap.view.kind === "runs" && ch === "n") {
          this.controller.page(1).catch(() => undefined);
          return true;
        }
        if (snap.view.kind === "runs" && ch === "p") {
          this.controller.page(-1).catch(() => undefined);
          return true;
        }
      }
      return false;
    }

    // Detail view
    if (
      key.name === "up" ||
      key.name === "down" ||
      key.name === "pageup" ||
      key.name === "pagedown" ||
      key.name === "home" ||
      key.name === "end"
    ) {
      return this.lastScrollApi?.scroll(key) ?? false;
    }

    if (!key.ctrl && !key.alt && key.name === "char") {
      const ch = key.text.toLowerCase();
      if (ch === "r") {
        this.controller.refresh().catch(() => undefined);
        return true;
      }
      if (ch === "n") {
        this.controller.page(1).catch(() => undefined);
        return true;
      }
      if (ch === "p") {
        this.controller.page(-1).catch(() => undefined);
        return true;
      }
      if (ch === "[") {
        this.controller.changeAttempt(-1).catch(() => undefined);
        return true;
      }
      if (ch === "]") {
        this.controller.changeAttempt(1).catch(() => undefined);
        return true;
      }
      if (ch === "c" && snap.view.detail.canContinue) {
        this.triggerContinueRun();
        return true;
      }
    }
    return false;
  }

  render(
    frame: Frame,
    rect: Rect,
    theme?: RollChatTheme,
    options?: { readonly openedAtFrameMs?: number | undefined; readonly reducedMotion?: boolean },
  ): void {
    const activeTheme = theme ?? resolveRollChatTheme("dark");
    const { palette } = activeTheme;
    const oBg = palette.overlayBg ?? palette.surfaceBg;
    const hBg = palette.hoverBg;
    this.regions.beginFrame(frame.pointer);

    const snap = this.controller.getSnapshot();
    const compactEmpty = snap.view.kind === "tasks" && !snap.busy && snap.view.tasks.length === 0;
    dimBackdrop(frame, activeTheme);
    const box = modalBoxRect(rect, compactEmpty ? 14 : undefined);
    this.lastBoxRect = box;
    const borderStyle = modalRevealBorderStyle(
      frame,
      options?.openedAtFrameMs,
      activeTheme,
      options?.reducedMotion === true,
    );
    const inner = drawBox(frame.cells, box, {
      border: "rounded",
      style: frame.styles.style(borderStyle),
    });
    fill(frame.cells, inner, frame.styles.style(activeTheme.styles.overlay));
    if (inner.rows < 5 || inner.columns < 18) return;

    const padX = inner.columns >= 44 ? 2 : 1;
    const innerWidth = Math.max(6, inner.columns - padX * 2);
    const roomy = inner.rows >= 14;
    let y = roomy ? inner.y + 1 : inner.y;

    const title =
      snap.view.kind === "tasks"
        ? `定时任务列表 (${String(snap.view.tasks.length)})`
        : snap.view.kind === "runs"
          ? `运行记录 · ${snap.view.task.name}`
          : `运行详情 · ${snap.view.detail.taskName} (#${String(snap.view.detail.attempt)})`;

    const headerPills: PillButtonSpec[] = [];
    if (snap.view.kind !== "tasks") {
      headerPills.push({
        id: "schedule:back",
        label: snap.view.kind === "runs" ? " ← 任务 " : " ← 记录 ",
        style: activeTheme.styles.pill,
        onClick: () => {
          if (!snap.busy) {
            this.controller.back();
            this.cursor = 0;
          }
        },
      });
    }
    if (snap.view.kind === "runs") {
      headerPills.push(
        {
          id: "schedule:prev-page",
          label: " ‹ 上页 ",
          style: activeTheme.styles.pill,
          onClick: () => {
            if (!snap.busy) this.controller.page(-1).catch(() => undefined);
          },
        },
        {
          id: "schedule:next-page",
          label: " 下页 › ",
          style: activeTheme.styles.pill,
          onClick: () => {
            if (!snap.busy) this.controller.page(1).catch(() => undefined);
          },
        },
      );
    } else if (snap.view.kind === "detail") {
      if (snap.view.detail.attempts.length > 1) {
        headerPills.push(
          {
            id: "schedule:prev-attempt",
            label: " ‹ 上次 ",
            style: activeTheme.styles.pill,
            onClick: () => {
              if (!snap.busy) this.controller.changeAttempt(-1).catch(() => undefined);
            },
          },
          {
            id: "schedule:next-attempt",
            label: " 下次 › ",
            style: activeTheme.styles.pill,
            onClick: () => {
              if (!snap.busy) this.controller.changeAttempt(1).catch(() => undefined);
            },
          },
        );
      }
      if (snap.view.detail.canContinue) {
        headerPills.push({
          id: "schedule:continue",
          label: " ▸ 继续对话 ",
          style: activeTheme.styles.pillAccent,
          hoverStyle: activeTheme.styles.badgePrimary,
          onClick: () => {
            if (!snap.busy) this.triggerContinueRun();
          },
        });
      }
    }
    headerPills.push({
      id: "schedule:refresh",
      label: snap.busy ? " 加载中… " : " ↻ 刷新 ",
      style: snap.busy ? activeTheme.styles.pillWarning : activeTheme.styles.pill,
      onClick: () => {
        if (!snap.busy) this.controller.refresh().catch(() => undefined);
      },
    });
    headerPills.push({
      id: "schedule:close",
      label: " × ",
      style: activeTheme.styles.overlayMuted,
      hoverStyle: activeTheme.styles.pillDanger,
      onClick: () => {
        this.onClose();
      },
    });

    const rightUsed = drawRightPills(
      frame,
      y,
      inner.x + padX + 16,
      inner.x + inner.columns - padX,
      headerPills,
      this.regions,
      activeTheme,
    );
    const titleBudget = Math.max(8, rightUsed - (inner.x + padX) - 1);
    text(
      frame,
      inner.x + padX,
      y,
      truncate(title, titleBudget),
      activeTheme.styles.overlayAccentBold,
      inner,
    );
    y += 1;

    text(
      frame,
      inner.x + padX,
      y,
      "─".repeat(innerWidth),
      activeTheme.styles.borderOnOverlay,
      inner,
    );
    y += roomy ? 2 : 1;

    const hintY = inner.y + inner.rows - 1;
    const footerDividerY = roomy && hintY - y >= 6 ? hintY - 1 : -1;
    let bottomLimit = footerDividerY > y ? footerDividerY : hintY;

    if (snap.error !== undefined && bottomLimit > y) {
      bottomLimit -= 1;
      text(
        frame,
        inner.x + padX,
        bottomLimit,
        truncate(`错误：${snap.error}`, innerWidth),
        activeTheme.styles.overlayDanger,
        inner,
      );
    }

    const bodyRect: Rect = {
      x: inner.x,
      y,
      columns: inner.columns,
      rows: Math.max(1, bottomLimit - y),
    };

    if (footerDividerY > 0) {
      text(
        frame,
        inner.x + padX,
        footerDividerY,
        "─".repeat(innerWidth),
        activeTheme.styles.borderOnOverlay,
        inner,
      );
    }

    if (snap.view.kind === "tasks") {
      this.lastListRect = bodyRect;
      const tasks = snap.view.tasks;
      if (tasks.length === 0) {
        text(
          frame,
          bodyRect.x + padX,
          bodyRect.y,
          snap.busy ? "正在加载定时任务…" : "当前没有任何定时任务",
          activeTheme.styles.overlayMuted,
          bodyRect,
        );
      } else {
        const cardStride = bodyRect.rows >= 9 ? 3 : 2;
        this.lastCardStride = cardStride;
        const slots = Math.max(1, Math.floor((bodyRect.rows + (cardStride - 2)) / cardStride));
        const safeCursor = Math.max(0, Math.min(this.cursor, tasks.length - 1));
        const first = Math.min(
          Math.max(0, safeCursor - slots + 1),
          Math.max(0, tasks.length - slots),
        );
        this.lastVisibleStart = first;

        for (let i = 0; i < slots && first + i < tasks.length; i += 1) {
          const task = tasks[first + i]!;
          const rowY = bodyRect.y + i * cardStride;
          if (rowY >= bodyRect.y + bodyRect.rows) break;
          const cardH = rowY + 1 < bodyRect.y + bodyRect.rows ? 2 : 1;
          const cardRect: Rect = {
            x: bodyRect.x + padX - 1,
            y: rowY,
            columns: Math.max(6, bodyRect.columns - (padX - 1) * 2),
            rows: cardH,
          };
          const hovered = pointInRect(frame.pointer.x, frame.pointer.y, cardRect);
          const active = first + i === safeCursor;
          const lit = active || hovered;
          if (lit) {
            fill(frame.cells, cardRect, frame.styles.style(activeTheme.styles.hover));
          }
          const rowBg = lit ? hBg : oBg;
          const badge = taskStatusBadge(task, activeTheme, rowBg);
          const badgeW = widthOf(badge.text);
          const stripeStyle = active
            ? activeTheme.styles.pillAccent
            : lit
              ? activeTheme.styles.hover
              : activeTheme.styles.overlayMuted;
          const titleStyle = lit
            ? activeTheme.styles.hoverStrong
            : task.removed
              ? activeTheme.styles.overlayMuted
              : activeTheme.styles.overlayStrong;
          const metaStyle = lit ? activeTheme.styles.hover : activeTheme.styles.overlayMuted;

          text(frame, bodyRect.x + padX, rowY, active ? "▌ " : "  ", stripeStyle, cardRect);
          const titleBudgetCols = Math.max(8, innerWidth - 2 - badgeW - 2);
          text(
            frame,
            bodyRect.x + padX + 2,
            rowY,
            truncate(task.name, titleBudgetCols),
            titleStyle,
            cardRect,
          );
          text(
            frame,
            bodyRect.x + bodyRect.columns - padX - badgeW,
            rowY,
            badge.text,
            badge.style,
            cardRect,
          );

          if (cardH >= 2) {
            if (active) {
              text(frame, bodyRect.x + padX, rowY + 1, "▌ ", stripeStyle, cardRect);
            }
            text(
              frame,
              bodyRect.x + padX + 2,
              rowY + 1,
              truncate(scheduleTaskMetadata(task), Math.max(6, innerWidth - 2)),
              metaStyle,
              cardRect,
            );
          }
        }

        const endShown = Math.min(tasks.length, first + slots);
        const posLabel = `${String(first + 1)}–${String(endShown)} / ${String(tasks.length)}`;
        text(
          frame,
          inner.x + inner.columns - padX - widthOf(posLabel),
          hintY,
          posLabel,
          activeTheme.styles.overlayMuted,
          inner,
        );
      }

      text(
        frame,
        inner.x + padX,
        hintY,
        truncate(
          "滚轮 / ↑↓ 选择 · 单击 / Enter 查看运行记录 · r 刷新 · Esc 返回",
          Math.max(10, innerWidth - 12),
        ),
        activeTheme.styles.overlayMuted,
        inner,
      );
      return;
    }

    if (snap.view.kind === "runs") {
      this.lastListRect = bodyRect;
      const runs = snap.view.page.items;
      if (runs.length === 0) {
        text(
          frame,
          bodyRect.x + padX,
          bodyRect.y,
          snap.busy ? "正在加载运行记录…" : "该任务暂无运行记录",
          activeTheme.styles.overlayMuted,
          bodyRect,
        );
      } else {
        const cardStride = bodyRect.rows >= 9 ? 3 : 2;
        this.lastCardStride = cardStride;
        const slots = Math.max(1, Math.floor((bodyRect.rows + (cardStride - 2)) / cardStride));
        const safeCursor = Math.max(0, Math.min(this.cursor, runs.length - 1));
        const first = Math.min(
          Math.max(0, safeCursor - slots + 1),
          Math.max(0, runs.length - slots),
        );
        this.lastVisibleStart = first;

        for (let i = 0; i < slots && first + i < runs.length; i += 1) {
          const run = runs[first + i]!;
          const rowY = bodyRect.y + i * cardStride;
          if (rowY >= bodyRect.y + bodyRect.rows) break;
          const cardH = rowY + 1 < bodyRect.y + bodyRect.rows ? 2 : 1;
          const cardRect: Rect = {
            x: bodyRect.x + padX - 1,
            y: rowY,
            columns: Math.max(6, bodyRect.columns - (padX - 1) * 2),
            rows: cardH,
          };
          const hovered = pointInRect(frame.pointer.x, frame.pointer.y, cardRect);
          const active = first + i === safeCursor;
          const lit = active || hovered;
          if (lit) {
            fill(frame.cells, cardRect, frame.styles.style(activeTheme.styles.hover));
          }
          const rowBg = lit ? hBg : oBg;
          const badge = invocationStatusBadge(run.status, activeTheme, rowBg);
          const badgeW = widthOf(badge.text);
          const stripeStyle = active
            ? activeTheme.styles.pillAccent
            : lit
              ? activeTheme.styles.hover
              : activeTheme.styles.overlayMuted;
          const titleStyle = lit
            ? activeTheme.styles.hoverStrong
            : activeTheme.styles.overlayStrong;
          const metaStyle = lit ? activeTheme.styles.hover : activeTheme.styles.overlayMuted;

          text(frame, bodyRect.x + padX, rowY, active ? "▌ " : "  ", stripeStyle, cardRect);
          const header = `${run.scheduledAt} · ${formatInvocationMode(run.mode)}`;
          text(
            frame,
            bodyRect.x + padX + 2,
            rowY,
            truncate(header, Math.max(8, innerWidth - 2 - badgeW - 2)),
            titleStyle,
            cardRect,
          );
          text(
            frame,
            bodyRect.x + bodyRect.columns - padX - badgeW,
            rowY,
            badge.text,
            badge.style,
            cardRect,
          );

          if (cardH >= 2) {
            if (active) {
              text(frame, bodyRect.x + padX, rowY + 1, "▌ ", stripeStyle, cardRect);
            }
            const sub = run.excerpt ? run.excerpt : `运行 ID: ${run.id}`;
            text(
              frame,
              bodyRect.x + padX + 2,
              rowY + 1,
              truncate(sub, Math.max(6, innerWidth - 2)),
              metaStyle,
              cardRect,
            );
          }
        }

        const endShown = Math.min(runs.length, first + slots);
        const posLabel = `${String(first + 1)}–${String(endShown)} / ${String(runs.length)}`;
        text(
          frame,
          inner.x + inner.columns - padX - widthOf(posLabel),
          hintY,
          posLabel,
          activeTheme.styles.overlayMuted,
          inner,
        );
      }

      text(
        frame,
        inner.x + padX,
        hintY,
        truncate(
          "滚轮 / ↑↓ 选择 · 单击 / Enter 详情 · n/p 翻页 · Esc 返回",
          Math.max(10, innerWidth - 12),
        ),
        activeTheme.styles.overlayMuted,
        inner,
      );
      return;
    }

    // Detail view (structured metadata + native Markdown rendering for report & transcript)
    this.lastListRect = null;
    const md = this.ensureDetailMarkdown(frame, activeTheme);
    const lines = buildScheduleDetailLines(
      frame.styles,
      activeTheme,
      md,
      snap.view.detail,
      snap.view.page.text,
      Math.max(12, bodyRect.columns - padX * 2 - 1),
      process.cwd(),
    );
    const scrollRect: Rect = {
      x: bodyRect.x + padX - 1,
      y: bodyRect.y,
      columns: Math.max(8, bodyRect.columns - (padX - 1) * 2),
      rows: bodyRect.rows,
    };

    ScrollArea.Root(
      frame,
      {
        id: `schedule-detail-${snap.view.detail.invocationId}-${String(snap.view.detail.attempt)}`,
        label: "定时任务运行详情",
        focusable: false,
        total: lines.length,
      },
      (areaRoot) => {
        this.lastScrollApi = areaRoot.api;
        ScrollArea.Viewport(areaRoot, scrollRect, (viewport) => {
          drawLines(frame, viewport.rect, lines, viewport.api.offset());
          TextSelectionOverlay.Root(
            frame,
            {
              id: "schedule-detail-selection",
              onCopy: this.onCopy,
            },
            (selRoot) => {
              TextSelectionOverlay.Surface(selRoot, viewport.rect);
            },
          );
        });
      },
    );
    normalizeRegionStyles(frame, scrollRect, activeTheme, "overlay");

    const hints = [
      "滚轮 / PgUp / PgDn 翻页",
      "拖选即复制",
      ...(snap.view.detail.canContinue ? ["c 继续对话"] : []),
      ...(snap.view.detail.attempts.length > 1 ? ["[/] 切换尝试"] : []),
      "Esc 返回",
    ];
    text(
      frame,
      inner.x + padX,
      hintY,
      truncate(hints.join(" · "), innerWidth),
      activeTheme.styles.overlayMuted,
      inner,
    );
  }
}

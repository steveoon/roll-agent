import {
  derivePermanentGrantPatchFromApproval,
  SCHEDULE_APPROVAL_DECISIONS,
  type AgentSession,
  type ScheduleApprovalRecord,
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
  scheduleDetailText,
  scheduleTaskMetadata,
  type ScheduleBrowserPort,
} from "../schedule-browser.ts";
import {
  drawBox,
  drawLines,
  paint,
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
} from "./lib.ts";
import { TextSelectionOverlay } from "./text-selection.ts";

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
 * Fullscreen TUI viewer for `/approvals` backed by the framework-agnostic
 * `ApprovalBrowserController`.
 */
export class ApprovalBrowserView {
  readonly controller: ApprovalBrowserController;
  private readonly unsub: () => void;
  private readonly onClose: () => void;
  private readonly onRedraw: () => void;
  private readonly onCopy: (copied: string) => void;
  private cursor = 0;
  private actions: readonly ApprovalAction[] = [];
  private pendingAction: ApprovalAction | undefined;
  private lastScrollApi: { scroll: (key: Key) => boolean; scrollToStart: () => boolean } | null =
    null;
  private lastListRect: Rect | null = null;
  private lastVisibleStart = 0;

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

  handleKey(key: Key): boolean {
    const snap = this.controller.getSnapshot();

    if (this.pendingAction !== undefined) {
      if (key.name === "escape") {
        this.pendingAction = undefined;
        this.onRedraw();
      } else if (key.name === "enter" && key.alone) {
        const action = this.pendingAction;
        this.pendingAction = undefined;
        if (action === "n") this.controller.reject();
        else if (action === "x") this.controller.approve({ skipContinuation: true });
        else if (action === "p") this.controller.approve({ rememberForSchedule: true });
        else this.controller.approve();
      }
      return true;
    }

    // Mouse left-click on list rows
    if (
      snap.view.kind === "list" &&
      !snap.busy &&
      key.mouse?.action === "press" &&
      key.mouse.button === "left" &&
      this.lastListRect !== null
    ) {
      const { x, y, columns, rows } = this.lastListRect;
      if (
        key.mouse.x >= x &&
        key.mouse.x < x + columns &&
        key.mouse.y >= y &&
        key.mouse.y < y + rows
      ) {
        const index = this.lastVisibleStart + Math.floor((key.mouse.y - y) / 2);
        const item = snap.view.items[index];
        if (item !== undefined) {
          this.cursor = index;
          this.controller.choose(item.id);
          return true;
        }
      }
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

  render(frame: Frame, rect: Rect): void {
    const snap = this.controller.getSnapshot();
    const inner = drawBox(frame.cells, rect, {
      border: "rounded",
      style: frame.styles.style(frame.theme.focusBorder),
    });
    if (inner.rows < 4 || inner.columns < 16) return;

    const innerWidth = Math.max(4, inner.columns - 2);
    let y = inner.y;

    const title =
      snap.view.kind === "list"
        ? `定时任务审批 · ${snap.view.includeHistory ? "全部记录" : "仅待处理"} (${String(snap.view.items.length)})`
        : `审批详情 · ${snap.view.item.scheduleName}`;
    text(frame, inner.x + 1, y, truncate(title, innerWidth), frame.theme.primary, inner);
    if (snap.busy) {
      const label = snap.busyLabel ?? "处理中…";
      const lw = widthOf(label);
      const lx = inner.x + inner.columns - 1 - lw;
      if (lx > inner.x + 2) {
        text(frame, lx, y, label, frame.theme.warning, inner);
      }
    }
    y += 1;

    text(frame, inner.x, y, "─".repeat(inner.columns), frame.theme.muted, inner);
    y += 1;

    const hintY = inner.y + inner.rows - 1;
    let bottomLimit = hintY;

    if (snap.error !== undefined && bottomLimit > y) {
      bottomLimit -= 1;
      text(
        frame,
        inner.x + 1,
        bottomLimit,
        truncate(`错误：${snap.error}`, innerWidth),
        frame.theme.destructive,
        inner,
      );
    } else if (snap.feedback !== undefined && bottomLimit > y) {
      bottomLimit -= 1;
      const fbStyle: StyleInput =
        snap.feedback.tone === "warning" ? frame.theme.warning : frame.theme.success;
      text(
        frame,
        inner.x + 1,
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

    if (snap.view.kind === "list") {
      this.lastListRect = bodyRect;
      const items = snap.view.items;
      if (items.length === 0) {
        const emptyText = snap.busy
          ? "正在加载审批记录…"
          : snap.view.includeHistory
            ? "暂无任何定时任务审批记录"
            : "当前没有待处理的定时任务审批（按 h 切换查看历史记录）";
        text(
          frame,
          bodyRect.x + 1,
          bodyRect.y,
          truncate(emptyText, innerWidth),
          frame.theme.muted,
          bodyRect,
        );
      } else {
        const slotsPerScreen = Math.max(1, Math.floor(bodyRect.rows / 2));
        const safeCursor = Math.max(0, Math.min(this.cursor, items.length - 1));
        const first = Math.min(
          Math.max(0, safeCursor - slotsPerScreen + 1),
          Math.max(0, items.length - slotsPerScreen),
        );
        this.lastVisibleStart = first;
        for (let i = 0; i < slotsPerScreen && first + i < items.length; i += 1) {
          const item = items[first + i]!;
          const active = first + i === safeCursor;
          const rowY = bodyRect.y + i * 2;
          const titleRowRect: Rect = { x: bodyRect.x, y: rowY, columns: bodyRect.columns, rows: 1 };
          if (active) {
            paint(frame, titleRowRect, frame.theme.highlight);
          }
          const titleText = `${active ? "❯" : " "} ${formatApprovalItemTitle(item)}`;
          text(
            frame,
            bodyRect.x + 1,
            rowY,
            truncate(titleText, innerWidth),
            active
              ? frame.theme.highlight
              : item.decision === SCHEDULE_APPROVAL_DECISIONS.pending
                ? frame.theme.warning
                : {},
            titleRowRect,
          );
          if (rowY + 1 < bodyRect.y + bodyRect.rows) {
            text(
              frame,
              bodyRect.x + 3,
              rowY + 1,
              truncate(formatApprovalItemMeta(item), Math.max(4, innerWidth - 2)),
              frame.theme.muted,
              bodyRect,
            );
          }
        }
      }
      text(
        frame,
        inner.x + 1,
        hintY,
        truncate("↑↓ 选择 · Enter 详情 · h 切换历史 · r 刷新 · Esc 返回对话", innerWidth),
        frame.theme.muted,
        inner,
      );
      return;
    }

    // Detail view
    this.lastListRect = null;
    const detailText = formatApprovalDetailText(snap.view.item, snap.view.followUpApprovals);
    const detailLines = buildWrappedLines(
      detailText,
      Math.max(8, bodyRect.columns - 3),
      frame.styles.style({}),
    );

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
        ScrollArea.Viewport(areaRoot, bodyRect, (viewport) => {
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

    let detailHint = "滚轮/PgUp/PgDn 翻页 · 拖选即复制 · r 刷新 · Esc 返回列表";
    if (snap.busy) {
      detailHint = snap.busyLabel ?? "正在处理审批…";
    } else if (this.pendingAction !== undefined) {
      const action =
        this.pendingAction === "p"
          ? "放行并永久允许（仅本任务）并续跑"
          : APPROVAL_ACTIONS[this.pendingAction];
      detailHint = `确认${action}？ Enter 确认 · Esc 取消`;
    } else if (this.actions.length > 0) {
      const shortcuts = this.actions.map(
        (action) => `${action.toUpperCase()} ${APPROVAL_ACTIONS[action]}`,
      );
      if (!snap.view.item.replayable) shortcuts.unshift("不可重放");
      detailHint = [...shortcuts, "r 刷新", "Esc 返回列表"].join(" · ");
    }
    text(
      frame,
      inner.x + 1,
      hintY,
      truncate(detailHint, innerWidth),
      this.pendingAction === undefined ? frame.theme.muted : frame.theme.warning,
      inner,
    );
  }
}

/**
 * Fullscreen TUI viewer for `/schedule` backed by `ScheduleBrowserController`.
 */
export class ScheduleBrowserView {
  readonly controller: ScheduleBrowserController;
  private readonly unsub: () => void;
  private readonly onClose: () => void;
  private readonly onContinue: (session: AgentSession) => void;
  private readonly onRedraw: () => void;
  private readonly onCopy: (copied: string) => void;
  private cursor = 0;
  private lastScrollApi: { scroll: (key: Key) => boolean } | null = null;
  private lastListRect: Rect | null = null;
  private lastVisibleStart = 0;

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

  handleKey(key: Key): boolean {
    const snap = this.controller.getSnapshot();

    // Mouse left-click on tasks/runs rows
    if (
      (snap.view.kind === "tasks" || snap.view.kind === "runs") &&
      !snap.busy &&
      key.mouse?.action === "press" &&
      key.mouse.button === "left" &&
      this.lastListRect !== null
    ) {
      const { x, y, columns, rows } = this.lastListRect;
      if (
        key.mouse.x >= x &&
        key.mouse.x < x + columns &&
        key.mouse.y >= y &&
        key.mouse.y < y + rows
      ) {
        const idx = this.lastVisibleStart + Math.floor((key.mouse.y - y) / 2);
        const list = snap.view.kind === "tasks" ? snap.view.tasks : snap.view.page.items;
        const picked = list[idx];
        if (picked !== undefined) {
          this.cursor = idx;
          this.controller.choose(picked.id).catch(() => undefined);
          return true;
        }
      }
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
        this.controller
          .continueRun()
          .then((session) => {
            if (session !== undefined) {
              this.onContinue(session);
            }
          })
          .catch(() => undefined);
        return true;
      }
    }
    return false;
  }

  render(frame: Frame, rect: Rect): void {
    const snap = this.controller.getSnapshot();
    const inner = drawBox(frame.cells, rect, {
      border: "rounded",
      style: frame.styles.style(frame.theme.focusBorder),
    });
    if (inner.rows < 4 || inner.columns < 16) return;

    const innerWidth = Math.max(4, inner.columns - 2);
    let y = inner.y;

    const title =
      snap.view.kind === "tasks"
        ? `定时任务列表 (${String(snap.view.tasks.length)})`
        : snap.view.kind === "runs"
          ? `运行记录 · ${snap.view.task.name}`
          : `运行详情 · ${snap.view.detail.taskName} (#${String(snap.view.detail.attempt)})`;
    text(frame, inner.x + 1, y, truncate(title, innerWidth), frame.theme.primary, inner);
    if (snap.busy) {
      const label = "加载中…";
      text(
        frame,
        inner.x + inner.columns - 1 - widthOf(label),
        y,
        label,
        frame.theme.warning,
        inner,
      );
    }
    y += 1;

    text(frame, inner.x, y, "─".repeat(inner.columns), frame.theme.muted, inner);
    y += 1;

    const hintY = inner.y + inner.rows - 1;
    let bottomLimit = hintY;
    if (snap.error !== undefined && bottomLimit > y) {
      bottomLimit -= 1;
      text(
        frame,
        inner.x + 1,
        bottomLimit,
        truncate(`错误：${snap.error}`, innerWidth),
        frame.theme.destructive,
        inner,
      );
    }

    const bodyRect: Rect = {
      x: inner.x,
      y,
      columns: inner.columns,
      rows: Math.max(1, bottomLimit - y),
    };

    if (snap.view.kind === "tasks") {
      this.lastListRect = bodyRect;
      const tasks = snap.view.tasks;
      if (tasks.length === 0) {
        text(
          frame,
          bodyRect.x + 1,
          bodyRect.y,
          snap.busy ? "正在加载定时任务…" : "当前没有任何定时任务",
          frame.theme.muted,
          bodyRect,
        );
      } else {
        const slots = Math.max(1, Math.floor(bodyRect.rows / 2));
        const safeCursor = Math.max(0, Math.min(this.cursor, tasks.length - 1));
        const first = Math.min(
          Math.max(0, safeCursor - slots + 1),
          Math.max(0, tasks.length - slots),
        );
        this.lastVisibleStart = first;
        for (let i = 0; i < slots && first + i < tasks.length; i += 1) {
          const task = tasks[first + i]!;
          const active = first + i === safeCursor;
          const rowY = bodyRect.y + i * 2;
          const rowRect: Rect = { x: bodyRect.x, y: rowY, columns: bodyRect.columns, rows: 1 };
          if (active) paint(frame, rowRect, frame.theme.highlight);
          text(
            frame,
            bodyRect.x + 1,
            rowY,
            truncate(`${active ? "❯" : " "} ${task.name}`, innerWidth),
            active ? frame.theme.highlight : {},
            rowRect,
          );
          if (rowY + 1 < bodyRect.y + bodyRect.rows) {
            text(
              frame,
              bodyRect.x + 3,
              rowY + 1,
              truncate(scheduleTaskMetadata(task), Math.max(4, innerWidth - 2)),
              frame.theme.muted,
              bodyRect,
            );
          }
        }
      }
      text(
        frame,
        inner.x + 1,
        hintY,
        truncate("↑↓ 选择 · Enter 查看运行记录 · r 刷新 · Esc 返回对话", innerWidth),
        frame.theme.muted,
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
          bodyRect.x + 1,
          bodyRect.y,
          snap.busy ? "正在加载运行记录…" : "该任务暂无运行记录",
          frame.theme.muted,
          bodyRect,
        );
      } else {
        const slots = Math.max(1, Math.floor(bodyRect.rows / 2));
        const safeCursor = Math.max(0, Math.min(this.cursor, runs.length - 1));
        const first = Math.min(
          Math.max(0, safeCursor - slots + 1),
          Math.max(0, runs.length - slots),
        );
        this.lastVisibleStart = first;
        for (let i = 0; i < slots && first + i < runs.length; i += 1) {
          const run = runs[first + i]!;
          const active = first + i === safeCursor;
          const rowY = bodyRect.y + i * 2;
          const rowRect: Rect = { x: bodyRect.x, y: rowY, columns: bodyRect.columns, rows: 1 };
          if (active) paint(frame, rowRect, frame.theme.highlight);
          const header = `${active ? "❯" : " "} [${formatInvocationStatus(run.status)}] ${run.scheduledAt} · ${formatInvocationMode(run.mode)}`;
          text(
            frame,
            bodyRect.x + 1,
            rowY,
            truncate(header, innerWidth),
            active ? frame.theme.highlight : {},
            rowRect,
          );
          if (rowY + 1 < bodyRect.y + bodyRect.rows) {
            const sub = run.excerpt ? run.excerpt : `运行 ID: ${run.id}`;
            text(
              frame,
              bodyRect.x + 3,
              rowY + 1,
              truncate(sub, Math.max(4, innerWidth - 2)),
              frame.theme.muted,
              bodyRect,
            );
          }
        }
      }
      text(
        frame,
        inner.x + 1,
        hintY,
        truncate("↑↓ 选择 · Enter 详情 · n/p 翻页 · r 刷新 · Esc 返回任务列表", innerWidth),
        frame.theme.muted,
        inner,
      );
      return;
    }

    // Detail view
    this.lastListRect = null;
    const summaryBlock = scheduleDetailText(snap.view.detail, process.cwd());
    const transcriptBlock = snap.view.page.text || "暂无已提交的对话内容";
    const fullText = `${summaryBlock}\n\n${"─".repeat(Math.min(48, Math.max(8, innerWidth - 4)))}\n\n${transcriptBlock}`;
    const lines = buildWrappedLines(
      fullText,
      Math.max(8, bodyRect.columns - 3),
      frame.styles.style({}),
    );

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
        ScrollArea.Viewport(areaRoot, bodyRect, (viewport) => {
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

    const detailHint = snap.view.detail.canContinue
      ? "c 基于快照继续讨论 · [/] 切换尝试 · n/p 对话翻页 · 拖选即复制 · Esc 返回"
      : "[/] 切换尝试 · n/p 对话翻页 · 拖选即复制 · r 刷新 · Esc 返回";
    text(frame, inner.x + 1, hintY, truncate(detailHint, innerWidth), frame.theme.muted, inner);
  }
}

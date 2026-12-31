import type { ContextWindowSource } from "@roll-agent/runtime";
import { formatTokens } from "../../utils/token-format.ts";
import { sessionPickerGroups, type SessionPickerItem } from "../session-picker-format.ts";
import {
  center,
  drawBox,
  drawMatches,
  fill,
  Input,
  text,
  truncate,
  widthOf,
  type Frame,
  type Key,
  type Rect,
  type Spring,
} from "./lib.ts";
import { drawIndeterminateBar, drawShimmerText, modalRevealBorderStyle } from "./motion.ts";
import {
  dimBackdrop,
  normalizeRegionStyles,
  resolveRollChatTheme,
  type RollChatTheme,
} from "./theme.ts";

const CONTEXT_WINDOW_SOURCE_LABELS: Record<ContextWindowSource, string> = {
  override: "配置覆盖",
  catalog: "模型目录",
  rule: "内置规则",
};

export function formatContextWindowNotice(
  window: number | undefined,
  source: ContextWindowSource | undefined,
): string {
  if (window === undefined || source === undefined) {
    return "ctx 未知";
  }
  return `ctx ${formatTokens(window)} · ${CONTEXT_WINDOW_SOURCE_LABELS[source]}`;
}

export const MODEL_PICKER_STAGES = {
  choose: "choose",
  chooseEffort: "choose-effort",
  confirmDefault: "confirm-default",
} as const;

export type ModelPickerStage = (typeof MODEL_PICKER_STAGES)[keyof typeof MODEL_PICKER_STAGES];

export interface PickerListRow {
  readonly kind: "group" | "item" | "spacer";
  readonly label: string;
  readonly item?: SessionPickerItem;
}

export function filterPickerItems(
  items: readonly SessionPickerItem[],
  query: string,
): readonly SessionPickerItem[] {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) {
    return items;
  }
  return items.filter(
    (item) =>
      item.title.toLowerCase().includes(normalized) ||
      item.meta.toLowerCase().includes(normalized) ||
      item.id.toLowerCase().includes(normalized),
  );
}

export function buildGroupedPickerRows(
  items: readonly SessionPickerItem[],
): readonly PickerListRow[] {
  const groups = sessionPickerGroups(items);
  if (groups.length === 0) {
    return items.map((item) => ({ kind: "item", label: item.title, item }));
  }
  const rows: PickerListRow[] = [];
  for (const group of groups) {
    const matching = items.filter((item) => item.group === group);
    if (matching.length === 0) continue;
    if (rows.length > 0) {
      // Visual breathing blank row separating distinct groups (e.g. current project vs legacy sessions)
      rows.push({ kind: "spacer", label: "" });
    }
    rows.push({ kind: "group", label: group });
    for (const item of matching) {
      rows.push({ kind: "item", label: item.title, item });
    }
  }
  const ungrouped = items.filter((item) => item.group === undefined);
  if (ungrouped.length > 0) {
    if (rows.length > 0) {
      rows.push({ kind: "spacer", label: "" });
    }
    for (const item of ungrouped) {
      rows.push({ kind: "item", label: item.title, item });
    }
  }
  return rows;
}

export interface SessionPickerState {
  readonly items: readonly SessionPickerItem[];
  readonly allProjects: boolean;
  readonly query: string;
  readonly selectedIndex: number;
  readonly busy: boolean;
  readonly error?: string | undefined;
  readonly confirmingAssign?: SessionPickerItem | undefined;
  readonly confirmCursor: number;
}

export interface ModelPickerState {
  readonly stage: ModelPickerStage;
  readonly items: readonly SessionPickerItem[];
  readonly query: string;
  readonly selectedIndex: number;
  readonly chosenId?: string | undefined;
  readonly busy: boolean;
  readonly loading?: boolean | undefined;
  /** True while cached models are already displayed and remote/local sources are syncing in background. */
  readonly refreshing?: boolean | undefined;
  readonly error?: string | undefined;
}

/**
 * Detects whether a model picker item represents the currently active model and assigns
 * clean visual groups (`ChatGPT 订阅` vs `已配置模型`) when both sources are present.
 */
export function normalizeModelPickerItems(
  items: readonly SessionPickerItem[],
): readonly SessionPickerItem[] {
  const hasChatGpt = items.some((item) => item.id.startsWith("chatgpt/"));
  const hasOther = items.some((item) => !item.id.startsWith("chatgpt/"));
  const shouldGroup = hasChatGpt && hasOther && items.every((item) => item.group === undefined);
  return items.map((item) => {
    const isCurrent = item.isCurrent === true || item.meta.includes("· 当前");
    const group = shouldGroup
      ? item.id.startsWith("chatgpt/")
        ? "ChatGPT 订阅"
        : "已配置模型"
      : item.group;
    return {
      ...item,
      ...(isCurrent ? { isCurrent: true } : {}),
      ...(group === undefined ? {} : { group }),
    };
  });
}

export function findCurrentModelIndex(items: readonly SessionPickerItem[]): number {
  const normalized = normalizeModelPickerItems(items);
  const rows = buildGroupedPickerRows(normalized);
  const selectable = rows
    .filter(
      (entry): entry is PickerListRow & { readonly item: SessionPickerItem } =>
        entry.kind === "item" && entry.item !== undefined,
    )
    .map((entry) => entry.item);
  return Math.max(
    0,
    selectable.findIndex((item) => item.isCurrent === true),
  );
}

interface RenderPickerOptions {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly hint: string;
  readonly items: readonly SessionPickerItem[];
  readonly query: string;
  readonly searchable: boolean;
  readonly selectedIndex: number;
  readonly busy: boolean;
  readonly busyLabel?: string;
  readonly refreshing?: boolean | undefined;
  readonly refreshingLabel?: string | undefined;
  readonly theme?: RollChatTheme | undefined;
  readonly reducedMotion?: boolean | undefined;
  readonly openedAtFrameMs?: number | undefined;
  readonly highlightSpring?: Spring | undefined;
  readonly emptyLabel: string;
  readonly error?: string;
  readonly onQueryChange: (value: string) => void;
  readonly onMove: (delta: number) => void;
  readonly onSelectIndex: (index: number) => void;
  readonly onExtraKey?: (key: Key) => boolean;
}

function renderListModal(frame: Frame, options: RenderPickerOptions): SessionPickerRenderResult {
  const total = frame.rect;
  const filtered = options.searchable
    ? filterPickerItems(options.items, options.query)
    : options.items;
  const rows = buildGroupedPickerRows(filtered);
  const selectable = rows
    .filter(
      (entry): entry is PickerListRow & { readonly item: SessionPickerItem } =>
        entry.kind === "item" && entry.item !== undefined,
    )
    .map((entry) => entry.item);

  const activeTheme = options.theme ?? resolveRollChatTheme("dark");
  dimBackdrop(frame, activeTheme);

  const width = Math.min(92, Math.max(44, total.columns - 6));
  const roomy = total.rows >= 22;
  const chromeRows = (options.searchable ? 8 : 6) + (roomy ? 4 : 0);
  const desiredHeight = Math.min(
    Math.max(10, total.rows - 4),
    Math.max(11, Math.min(rows.length, 16) + chromeRows),
  );
  const box = center(total, width, desiredHeight);
  const borderStyle = modalRevealBorderStyle(
    frame,
    options.openedAtFrameMs,
    activeTheme,
    options.reducedMotion === true,
  );
  const inner = drawBox(frame.cells, box, {
    border: "rounded",
    style: frame.styles.style(borderStyle),
  });
  fill(frame.cells, inner, frame.styles.style(activeTheme.styles.overlay));

  const padX = inner.columns >= 44 ? 2 : 1;
  const innerWidth = Math.max(4, inner.columns - padX * 2);
  let y = roomy && inner.rows >= 12 ? inner.y + 1 : inner.y;

  text(
    frame,
    inner.x + padX,
    y,
    truncate(options.title, innerWidth),
    activeTheme.styles.overlayAccentBold,
    inner,
  );
  if (options.refreshing === true) {
    const syncText = options.refreshingLabel ?? "同步中…";
    const syncW = widthOf(syncText);
    const sx = inner.x + inner.columns - padX - syncW;
    if (sx > inner.x + padX + widthOf(options.title) + 2) {
      drawShimmerText(frame, sx, y, syncText, {
        baseFg: activeTheme.palette.shimmerFrom,
        highlightFg: activeTheme.palette.accentFg,
        bg: activeTheme.palette.overlayBg ?? activeTheme.palette.surfaceBg,
        reducedMotion: options.reducedMotion === true,
        clip: inner,
      });
    }
  } else if (options.subtitle !== undefined) {
    const subWidth = widthOf(options.subtitle);
    const sx = inner.x + inner.columns - padX - subWidth;
    if (sx > inner.x + padX + widthOf(options.title) + 1) {
      text(frame, sx, y, options.subtitle, activeTheme.styles.overlayMuted, inner);
    }
  }
  y += roomy ? 2 : 1;

  if (options.searchable && !options.busy) {
    const searchRect: Rect = {
      x: inner.x + padX,
      y,
      columns: innerWidth,
      rows: 1,
    };
    Input.Root(
      frame,
      {
        id: `${options.id}-search`,
        label: "搜索筛选",
        autoFocus: true,
        style: activeTheme.styles.overlay,
        ...(activeTheme.palette.opaque ? {} : { theme: { surface: {} } }),
        value: options.query,
        placeholder: "输入关键词筛选…",
        onValueChange: (value) => {
          options.onQueryChange(value);
        },
        onSubmit: () => {
          if (selectable.length > 0) {
            options.onSelectIndex(Math.min(options.selectedIndex, selectable.length - 1));
          }
        },
        onKey: (key) => {
          if (key.name === "up") {
            options.onMove(-1);
            return true;
          }
          if (key.name === "down") {
            options.onMove(1);
            return true;
          }
          if (key.name === "pageup") {
            options.onMove(-6);
            return true;
          }
          if (key.name === "pagedown") {
            options.onMove(6);
            return true;
          }
          return options.onExtraKey?.(key) ?? false;
        },
      },
      (inputRoot) => {
        text(
          frame,
          searchRect.x,
          searchRect.y,
          "⌕ ",
          activeTheme.styles.overlayAccentBold,
          searchRect,
        );
        const fieldRect: Rect = {
          x: searchRect.x + 2,
          y: searchRect.y,
          columns: Math.max(1, searchRect.columns - 2),
          rows: 1,
        };
        Input.Field(inputRoot, fieldRect);
        normalizeRegionStyles(frame, fieldRect, activeTheme, "overlay");
      },
    );
    y += 1;
  }

  // Soft divider separating header/search from scrollable list + top breathing row
  text(
    frame,
    inner.x + padX,
    y,
    "─".repeat(Math.max(1, innerWidth)),
    activeTheme.styles.borderOnOverlay,
    inner,
  );
  y += roomy ? 2 : 1;

  const hintY = inner.y + inner.rows - 1;
  const footerDividerY = roomy && hintY - y >= 5 ? hintY - 1 : -1;
  const contentBottomY = footerDividerY > y ? footerDividerY : hintY;
  const errorY =
    options.error !== undefined && contentBottomY > y ? contentBottomY - 1 : contentBottomY;
  const listHeight = Math.max(1, errorY - y);
  const listArea: Rect = {
    x: inner.x,
    y,
    columns: inner.columns,
    rows: listHeight,
  };

  const visibleRows: Array<{ readonly row: PickerListRow; readonly selectableIdx: number }> = [];

  if (options.busy) {
    drawShimmerText(
      frame,
      inner.x + padX,
      y,
      truncate(options.busyLabel ?? "处理中…", innerWidth),
      {
        baseFg: activeTheme.palette.shimmerFrom,
        highlightFg: activeTheme.palette.accentFg,
        bg: activeTheme.palette.overlayBg ?? activeTheme.palette.surfaceBg,
        bold: true,
        reducedMotion: options.reducedMotion === true,
        clip: listArea,
      },
    );
    if (listHeight >= 3) {
      drawIndeterminateBar(
        frame,
        { x: inner.x + padX, y: y + 1, columns: Math.min(28, innerWidth), rows: 1 },
        {
          accentFg: activeTheme.palette.accentFg,
          secondaryFg: activeTheme.palette.violetFg,
          trackFg: activeTheme.palette.borderFg ?? activeTheme.palette.shimmerFrom,
          bg: activeTheme.palette.overlayBg ?? activeTheme.palette.surfaceBg,
          reducedMotion: options.reducedMotion === true,
        },
      );
    }
  } else if (selectable.length === 0) {
    text(
      frame,
      inner.x + padX,
      y,
      truncate(options.emptyLabel, innerWidth),
      activeTheme.styles.overlayMuted,
      listArea,
    );
  } else {
    const safeSel = Math.max(0, Math.min(options.selectedIndex, selectable.length - 1));
    // Map each visual row to its selectable index (or -1 for group header / spacer).
    let selCounter = 0;
    let activeRowIdx = 0;
    const indexed = rows.map((row, rowIdx) => {
      if (row.kind === "item") {
        const idx = selCounter;
        if (idx === safeSel) {
          activeRowIdx = rowIdx;
        }
        selCounter += 1;
        return { row, selectableIdx: idx };
      }
      return { row, selectableIdx: -1 };
    });

    let firstRow = Math.min(
      Math.max(0, activeRowIdx - listHeight + 1),
      Math.max(0, indexed.length - listHeight),
    );
    if (firstRow === activeRowIdx && firstRow > 0 && indexed[firstRow - 1]?.row.kind === "group") {
      firstRow -= 1;
    }
    const targetVisualRow = Math.max(0, Math.min(listHeight - 1, activeRowIdx - firstRow));
    let glidedRow = targetVisualRow;
    if (options.highlightSpring !== undefined) {
      if (options.reducedMotion === true) {
        options.highlightSpring.set(targetVisualRow);
      } else {
        options.highlightSpring.to(targetVisualRow);
        glidedRow = Math.max(
          0,
          Math.min(listHeight - 1, Math.round(options.highlightSpring.update(frame))),
        );
      }
    }
    const trimmedQuery = options.query.trim();
    for (let offset = 0; offset < listHeight && firstRow + offset < indexed.length; offset += 1) {
      const entry = indexed[firstRow + offset]!;
      visibleRows.push(entry);
      const rowY = y + offset;
      const rowRect: Rect = { x: inner.x, y: rowY, columns: inner.columns, rows: 1 };

      if (entry.row.kind === "spacer") {
        continue;
      }

      if (entry.row.kind === "group") {
        text(
          frame,
          inner.x + padX,
          rowY,
          truncate(entry.row.label, innerWidth),
          activeTheme.styles.overlayMuted,
          rowRect,
        );
        continue;
      }

      const item = entry.row.item!;
      const hovered =
        frame.pointer.x >= rowRect.x &&
        frame.pointer.x < rowRect.x + rowRect.columns &&
        frame.pointer.y === rowY;
      const active = entry.selectableIdx === safeSel;
      const litBg = (offset === glidedRow && entry.selectableIdx >= 0) || hovered;
      if (litBg) {
        fill(frame.cells, rowRect, frame.styles.style(activeTheme.styles.hover));
      }
      const prefix = `${active ? "❯" : " "} ${item.isCurrent ? "● " : "  "}`;
      const metaText = item.meta.length > 0 ? item.meta : "";
      const metaWidth =
        metaText.length > 0 ? Math.min(Math.floor(innerWidth * 0.42), widthOf(metaText)) : 0;
      const rightMetaCols = metaWidth > 0 ? metaWidth + 2 : 0;
      const titleBudget = Math.max(8, innerWidth - widthOf(prefix) - rightMetaCols);
      const shownTitle = truncate(item.title, titleBudget);
      const prefixStyle = litBg
        ? activeTheme.styles.pillAccent
        : item.isCurrent
          ? activeTheme.styles.overlayAccentBold
          : activeTheme.styles.overlayMuted;
      const titleStyle = litBg
        ? activeTheme.styles.hoverStrong
        : item.isCurrent
          ? activeTheme.styles.overlayAccentBold
          : activeTheme.styles.overlay;
      const matchStyle = litBg
        ? activeTheme.styles.matchOnHover
        : activeTheme.styles.matchOnOverlay;
      const afterPrefix = text(frame, inner.x + padX, rowY, prefix, prefixStyle, rowRect);
      const nextX =
        trimmedQuery.length > 0
          ? drawMatches(
              frame,
              afterPrefix,
              rowY,
              shownTitle,
              trimmedQuery,
              titleStyle,
              rowRect,
              matchStyle,
            )
          : text(frame, afterPrefix, rowY, shownTitle, titleStyle, rowRect);

      if (metaWidth > 0) {
        const shownMeta = truncate(metaText, metaWidth);
        const metaX = inner.x + inner.columns - padX - widthOf(shownMeta);
        if (metaX >= nextX + 2) {
          text(
            frame,
            metaX,
            rowY,
            shownMeta,
            litBg ? activeTheme.styles.hover : activeTheme.styles.overlayMuted,
            rowRect,
          );
        }
      }
    }
  }

  if (options.error !== undefined && errorY < contentBottomY) {
    text(
      frame,
      inner.x + padX,
      errorY,
      truncate(options.error, innerWidth),
      activeTheme.styles.overlayDanger,
      inner,
    );
  }

  if (footerDividerY > 0) {
    text(
      frame,
      inner.x + padX,
      footerDividerY,
      "─".repeat(Math.max(1, innerWidth)),
      activeTheme.styles.borderOnOverlay,
      inner,
    );
  }

  if (!options.busy) {
    let firstSel = -1;
    let lastSel = -1;
    for (const entry of visibleRows) {
      if (entry.selectableIdx >= 0) {
        if (firstSel < 0) firstSel = entry.selectableIdx;
        lastSel = entry.selectableIdx;
      }
    }
    const posLabel =
      selectable.length > 0 && firstSel >= 0
        ? `${String(firstSel + 1)}–${String(lastSel + 1)} / ${String(selectable.length)}`
        : "";
    const posReserve = posLabel.length > 0 ? widthOf(posLabel) + 2 : 0;
    text(
      frame,
      inner.x + padX,
      hintY,
      truncate(options.hint, Math.max(10, innerWidth - posReserve)),
      activeTheme.styles.overlayMuted,
      inner,
    );
    if (posLabel.length > 0) {
      text(
        frame,
        inner.x + inner.columns - padX - widthOf(posLabel),
        hintY,
        posLabel,
        activeTheme.styles.overlayMuted,
        inner,
      );
    }
  }

  return { selectable, boxRect: box, listArea, visibleRows };
}

export interface SessionPickerRenderResult {
  readonly selectable: readonly SessionPickerItem[];
  readonly boxRect: Rect;
  readonly listArea: Rect;
  readonly visibleRows: ReadonlyArray<{
    readonly row: PickerListRow;
    readonly selectableIdx: number;
  }>;
}

export function renderSessionPicker(
  frame: Frame,
  state: SessionPickerState,
  handlers: {
    readonly onQueryChange: (value: string) => void;
    readonly onMove: (delta: number) => void;
    readonly onSelectItem: (item: SessionPickerItem) => void;
    readonly onToggleAllProjects: () => void;
    readonly onAssignChoice: (assign: boolean) => void;
    readonly theme?: RollChatTheme;
    readonly reducedMotion?: boolean;
    readonly openedAtFrameMs?: number | undefined;
    readonly highlightSpring?: Spring;
  },
): SessionPickerRenderResult {
  if (state.confirmingAssign !== undefined) {
    const item = state.confirmingAssign;
    const choices: readonly SessionPickerItem[] = [
      {
        id: "open-only",
        title: item.isCurrent ? "返回当前会话" : "直接恢复该旧会话",
        meta: "保持未归类",
      },
      {
        id: "assign",
        title: item.isCurrent ? "归入当前项目" : "恢复并归入当前项目",
        meta: "以后在本项目 /resume 默认可见",
      },
    ];
    return renderListModal(frame, {
      id: "session-assign-confirm",
      title: `旧会话：${item.title}`,
      hint: "↑↓ 选择 · Enter 确认 · Esc 返回",
      items: choices,
      query: "",
      searchable: false,
      selectedIndex: state.confirmCursor,
      busy: state.busy,
      busyLabel: item.isCurrent ? "正在归入当前项目…" : "正在恢复会话…",
      theme: handlers.theme,
      reducedMotion: handlers.reducedMotion,
      openedAtFrameMs: handlers.openedAtFrameMs,
      emptyLabel: "",
      ...(state.error === undefined ? {} : { error: state.error }),
      onQueryChange: () => {},
      onMove: handlers.onMove,
      onSelectIndex: (idx) => {
        handlers.onAssignChoice(idx === 1);
      },
    });
  }

  let capturedSelectable: readonly SessionPickerItem[] = [];
  const result = renderListModal(frame, {
    id: "session-picker",
    title: "切换 / 恢复历史会话",
    subtitle: state.allProjects ? "范围：全部项目" : "范围：当前项目",
    hint: "↑↓ 选择 · Enter 恢复 · Ctrl+P 切换全部/本项目 · Esc 取消",
    items: state.items,
    query: state.query,
    searchable: true,
    selectedIndex: state.selectedIndex,
    busy: state.busy,
    busyLabel: "正在切换会话…",
    theme: handlers.theme,
    reducedMotion: handlers.reducedMotion,
    openedAtFrameMs: handlers.openedAtFrameMs,
    highlightSpring: handlers.highlightSpring,
    emptyLabel: state.query.trim().length > 0 ? "没有匹配的会话" : "暂无可切换的历史会话",
    ...(state.error === undefined ? {} : { error: state.error }),
    onQueryChange: handlers.onQueryChange,
    onMove: handlers.onMove,
    onSelectIndex: (idx) => {
      const picked = capturedSelectable[idx];
      if (picked !== undefined) {
        handlers.onSelectItem(picked);
      }
    },
    onExtraKey: (key) => {
      if (key.ctrl && !key.alt && key.name === "char" && key.text === "p") {
        handlers.onToggleAllProjects();
        return true;
      }
      return false;
    },
  });
  capturedSelectable = result.selectable;
  return result;
}

export function renderModelPicker(
  frame: Frame,
  state: ModelPickerState,
  handlers: {
    readonly onQueryChange: (value: string) => void;
    readonly onMove: (delta: number) => void;
    readonly onSelectId: (id: string) => void;
    readonly theme?: RollChatTheme;
    readonly reducedMotion?: boolean;
    readonly openedAtFrameMs?: number | undefined;
    readonly highlightSpring?: Spring;
  },
): SessionPickerRenderResult {
  const title =
    state.stage === MODEL_PICKER_STAGES.chooseEffort
      ? "目标模型不支持当前强度，请选择推理档位"
      : state.stage === MODEL_PICKER_STAGES.confirmDefault
        ? `已切换到 ${state.chosenId ?? ""}，是否设为默认？`
        : "选择聊天模型";
  const hint =
    state.stage === MODEL_PICKER_STAGES.choose
      ? "输入关键词过滤 · ↑↓ 选择 · Enter 切换 · Esc 取消"
      : "↑↓ 选择 · Enter 确认 · Esc 关闭";
  const busyLabel = state.loading
    ? "正在加载可用模型…（Esc 取消）"
    : state.stage === MODEL_PICKER_STAGES.confirmDefault
      ? "正在保存默认模型…"
      : "正在切换模型…";

  const displayItems =
    state.stage === MODEL_PICKER_STAGES.choose
      ? normalizeModelPickerItems(state.items)
      : state.items;

  let capturedSelectable: readonly SessionPickerItem[] = [];
  const result = renderListModal(frame, {
    id: `model-picker-${state.stage}`,
    title,
    hint,
    items: displayItems,
    query: state.query,
    searchable: state.stage === MODEL_PICKER_STAGES.choose,
    selectedIndex: state.selectedIndex,
    busy: state.busy,
    busyLabel,
    refreshing: state.refreshing,
    refreshingLabel: "✦ 同步模型目录…",
    theme: handlers.theme,
    reducedMotion: handlers.reducedMotion,
    openedAtFrameMs: handlers.openedAtFrameMs,
    highlightSpring: handlers.highlightSpring,
    emptyLabel: state.query.trim().length > 0 ? "没有匹配的模型" : "暂无可用模型",
    ...(state.error === undefined ? {} : { error: state.error }),
    onQueryChange: handlers.onQueryChange,
    onMove: handlers.onMove,
    onSelectIndex: (idx) => {
      const picked = capturedSelectable[idx];
      if (picked !== undefined) {
        handlers.onSelectId(picked.id);
      }
    },
  });
  capturedSelectable = result.selectable;
  return result;
}

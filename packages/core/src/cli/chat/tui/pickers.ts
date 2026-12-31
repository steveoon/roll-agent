import type { ContextWindowSource } from "@roll-agent/runtime";
import { formatTokens } from "../../utils/token-format.ts";
import { sessionPickerGroups, type SessionPickerItem } from "../session-picker-format.ts";
import {
  center,
  drawBox,
  Input,
  paint,
  text,
  truncate,
  widthOf,
  type Frame,
  type Key,
  type Rect,
} from "./lib.ts";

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
  readonly kind: "group" | "item";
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
    rows.push({ kind: "group", label: group });
    for (const item of matching) {
      rows.push({ kind: "item", label: item.title, item });
    }
  }
  const ungrouped = items.filter((item) => item.group === undefined);
  for (const item of ungrouped) {
    rows.push({ kind: "item", label: item.title, item });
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
  readonly error?: string | undefined;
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
  readonly emptyLabel: string;
  readonly error?: string;
  readonly onQueryChange: (value: string) => void;
  readonly onMove: (delta: number) => void;
  readonly onSelectIndex: (index: number) => void;
  readonly onExtraKey?: (key: Key) => boolean;
}

function renderListModal(
  frame: Frame,
  options: RenderPickerOptions,
): {
  readonly selectable: readonly SessionPickerItem[];
  readonly listArea: Rect;
  readonly visibleRows: ReadonlyArray<{
    readonly row: PickerListRow;
    readonly selectableIdx: number;
  }>;
} {
  const total = frame.rect;
  const width = Math.min(86, Math.max(40, total.columns - 6));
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

  const desiredHeight = Math.min(
    Math.max(10, total.rows - 4),
    Math.max(10, Math.min(rows.length, 14) + (options.searchable ? 8 : 6)),
  );
  const box = center(total, width, desiredHeight);
  paint(frame, box, {});
  const inner = drawBox(frame.cells, box, {
    border: "rounded",
    style: frame.styles.style(frame.theme.focusBorder),
  });

  let y = inner.y;
  const innerWidth = Math.max(4, inner.columns - 2);
  text(frame, inner.x + 1, y, truncate(options.title, innerWidth), frame.theme.primary, inner);
  if (options.subtitle !== undefined) {
    const subWidth = widthOf(options.subtitle);
    const sx = inner.x + inner.columns - 1 - subWidth;
    if (sx > inner.x + 1 + widthOf(options.title) + 1) {
      text(frame, sx, y, options.subtitle, frame.theme.muted, inner);
    }
  }
  y += 1;

  if (options.searchable && !options.busy) {
    const searchRect: Rect = {
      x: inner.x + 1,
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
        text(frame, searchRect.x, searchRect.y, "⌕ ", frame.theme.primary, searchRect);
        Input.Field(inputRoot, {
          x: searchRect.x + 2,
          y: searchRect.y,
          columns: Math.max(1, searchRect.columns - 2),
          rows: 1,
        });
      },
    );
    y += 1;
  }

  // Divider line
  text(frame, inner.x, y, "─".repeat(Math.max(1, inner.columns)), frame.theme.muted, inner);
  y += 1;

  const hintY = inner.y + inner.rows - 1;
  const errorY = options.error !== undefined && hintY > y ? hintY - 1 : hintY;
  const listHeight = Math.max(1, errorY - y);
  const listArea: Rect = {
    x: inner.x,
    y,
    columns: inner.columns,
    rows: listHeight,
  };

  const visibleRows: Array<{ readonly row: PickerListRow; readonly selectableIdx: number }> = [];

  if (options.busy) {
    text(
      frame,
      inner.x + 1,
      y,
      truncate(options.busyLabel ?? "处理中…", innerWidth),
      frame.theme.primary,
      listArea,
    );
  } else if (selectable.length === 0) {
    text(
      frame,
      inner.x + 1,
      y,
      truncate(options.emptyLabel, innerWidth),
      frame.theme.muted,
      listArea,
    );
  } else {
    const safeSel = Math.max(0, Math.min(options.selectedIndex, selectable.length - 1));
    // Map each visual row to its selectable index (or -1 for group header).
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

    const firstRow = Math.min(
      Math.max(0, activeRowIdx - listHeight + 1),
      Math.max(0, indexed.length - listHeight),
    );
    for (let offset = 0; offset < listHeight && firstRow + offset < indexed.length; offset += 1) {
      const entry = indexed[firstRow + offset]!;
      visibleRows.push(entry);
      const rowY = y + offset;
      const rowRect: Rect = { x: inner.x, y: rowY, columns: inner.columns, rows: 1 };

      if (entry.row.kind === "group") {
        text(
          frame,
          inner.x + 1,
          rowY,
          truncate(`── ${entry.row.label} ──`, innerWidth),
          frame.theme.muted,
          rowRect,
        );
        continue;
      }

      const item = entry.row.item!;
      const active = entry.selectableIdx === safeSel;
      if (active) {
        paint(frame, rowRect, frame.theme.highlight);
      }
      const prefix = `${active ? "❯" : " "} ${item.isCurrent ? "● " : "  "}`;
      const titleMax = Math.max(8, Math.floor(innerWidth * 0.6));
      const shownTitle = truncate(item.title, titleMax);
      const nextX = text(
        frame,
        inner.x + 1,
        rowY,
        `${prefix}${shownTitle}`,
        active ? frame.theme.highlight : item.isCurrent ? frame.theme.primary : {},
        rowRect,
      );
      if (item.meta.length > 0 && nextX + 2 < inner.x + inner.columns - 1) {
        const metaBudget = inner.x + inner.columns - 1 - nextX;
        text(
          frame,
          nextX,
          rowY,
          truncate(`  ${item.meta}`, metaBudget),
          active ? frame.theme.highlight : frame.theme.muted,
          rowRect,
        );
      }
    }
  }

  if (options.error !== undefined && errorY < hintY) {
    text(
      frame,
      inner.x + 1,
      errorY,
      truncate(options.error, innerWidth),
      frame.theme.destructive,
      inner,
    );
  }

  if (!options.busy) {
    text(frame, inner.x + 1, hintY, truncate(options.hint, innerWidth), frame.theme.muted, inner);
  }

  return { selectable, listArea, visibleRows };
}

export interface SessionPickerRenderResult {
  readonly selectable: readonly SessionPickerItem[];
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

  let capturedSelectable: readonly SessionPickerItem[] = [];
  const result = renderListModal(frame, {
    id: `model-picker-${state.stage}`,
    title,
    hint,
    items: state.items,
    query: state.query,
    searchable: state.stage === MODEL_PICKER_STAGES.choose,
    selectedIndex: state.selectedIndex,
    busy: state.busy,
    busyLabel,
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

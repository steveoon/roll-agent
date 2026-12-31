import {
  center,
  createSpring,
  drawBox,
  drawMatches,
  fill,
  findMatch,
  Input,
  text,
  truncate,
  widthOf,
  type Frame,
  type Key,
  type Rect,
  type Spring,
} from "./lib.ts";
import { modalRevealBorderStyle } from "./motion.ts";
import { dimBackdrop, normalizeRegionStyles, type RollChatTheme } from "./theme.ts";

export interface CommandPaletteItem {
  readonly id: string;
  readonly group: string;
  readonly title: string;
  readonly description: string;
  readonly shortcut?: string | undefined;
  readonly run: () => void;
}

type PaletteVisualRow =
  | { readonly kind: "spacer" }
  | { readonly kind: "group"; readonly label: string }
  | { readonly kind: "item"; readonly item: CommandPaletteItem; readonly selectableIdx: number };

export interface CommandPaletteRenderResult {
  readonly filtered: readonly CommandPaletteItem[];
  readonly boxRect: Rect;
  readonly listArea: Rect;
  readonly visibleItems: ReadonlyArray<CommandPaletteItem | undefined>;
}

export interface CommandPaletteState {
  readonly query: string;
  readonly selectedIndex: number;
}

export function filterPaletteItems(
  items: readonly CommandPaletteItem[],
  query: string,
): readonly CommandPaletteItem[] {
  const q = query.trim();
  if (q.length === 0) {
    return items;
  }
  const exactPrefix: CommandPaletteItem[] = [];
  const titleMatch: CommandPaletteItem[] = [];
  const descMatch: CommandPaletteItem[] = [];
  const qLower = q.toLowerCase();

  for (const item of items) {
    const titleIdx = findMatch(item.title, q);
    if (titleIdx === 0 || item.title.toLowerCase().startsWith(`/${qLower}`)) {
      exactPrefix.push(item);
    } else if (titleIdx >= 0) {
      titleMatch.push(item);
    } else if (
      findMatch(item.description, q) >= 0 ||
      findMatch(item.group, q) >= 0 ||
      (item.shortcut !== undefined && findMatch(item.shortcut, q) >= 0)
    ) {
      descMatch.push(item);
    }
  }
  return [...exactPrefix, ...titleMatch, ...descMatch];
}

/**
 * Spotlight / Raycast-style global Command Palette (`Ctrl+K`) with Backdrop Dimming,
 * real-time `drawMatches` query highlighting, spring-gliding active row, and mouse support.
 */
export class CommandPaletteSession {
  private query = "";
  private selectedIndex = 0;
  private readonly highlightSpring: Spring = createSpring(0, { stiffness: 360, damping: 32 });
  private lastRender: CommandPaletteRenderResult | null = null;
  private readonly onClose: () => void;
  private readonly onRedraw: () => void;

  constructor(options: { readonly onClose: () => void; readonly onRedraw: () => void }) {
    this.onClose = options.onClose;
    this.onRedraw = options.onRedraw;
  }

  getState(): CommandPaletteState {
    return { query: this.query, selectedIndex: this.selectedIndex };
  }

  reset(): void {
    this.query = "";
    this.selectedIndex = 0;
    this.highlightSpring.set(0);
    this.lastRender = null;
  }

  render(
    frame: Frame,
    items: readonly CommandPaletteItem[],
    theme: RollChatTheme,
    reducedMotion: boolean,
    openedAtFrameMs?: number,
  ): CommandPaletteRenderResult {
    dimBackdrop(frame, theme);

    const filtered = filterPaletteItems(items, this.query);
    if (filtered.length > 0 && this.selectedIndex >= filtered.length) {
      this.selectedIndex = filtered.length - 1;
    } else if (filtered.length === 0) {
      this.selectedIndex = 0;
    }

    // Group visually when browsing with an empty query; switch to flat relevance ranking while searching
    const trimmedQuery = this.query.trim();
    const visualRows: PaletteVisualRow[] = [];
    let activeVisualIdx = 0;
    if (trimmedQuery.length === 0) {
      const seenGroups: string[] = [];
      for (const item of filtered) {
        if (!seenGroups.includes(item.group)) {
          seenGroups.push(item.group);
        }
      }
      const showGroups = seenGroups.length > 1;
      let selIdx = 0;
      for (const group of seenGroups) {
        const members = filtered.filter((item) => item.group === group);
        if (members.length === 0) continue;
        if (showGroups) {
          if (visualRows.length > 0) visualRows.push({ kind: "spacer" });
          visualRows.push({ kind: "group", label: group });
        }
        for (const item of members) {
          if (selIdx === this.selectedIndex) {
            activeVisualIdx = visualRows.length;
          }
          visualRows.push({ kind: "item", item, selectableIdx: selIdx });
          selIdx += 1;
        }
      }
    } else {
      for (let i = 0; i < filtered.length; i += 1) {
        if (i === this.selectedIndex) activeVisualIdx = i;
        visualRows.push({ kind: "item", item: filtered[i]!, selectableIdx: i });
      }
    }

    const total = frame.rect;
    const width = Math.min(86, Math.max(44, total.columns - 6));
    const roomy = total.rows >= 22;
    const maxListRows = Math.min(16, Math.max(4, total.rows - (roomy ? 12 : 9)));
    const listHeight = Math.max(3, Math.min(maxListRows, Math.max(1, visualRows.length)));
    const boxHeight = Math.min(Math.max(10, total.rows - 4), listHeight + (roomy ? 10 : 6));
    const box = center(total, width, boxHeight);

    const borderStyle = modalRevealBorderStyle(frame, openedAtFrameMs, theme, reducedMotion);
    const inner = drawBox(frame.cells, box, {
      border: "rounded",
      style: frame.styles.style(borderStyle),
    });
    fill(frame.cells, inner, frame.styles.style(theme.styles.overlay));

    const padX = inner.columns >= 44 ? 2 : 1;
    const innerWidth = Math.max(6, inner.columns - padX * 2);
    let y = roomy && inner.rows >= 12 ? inner.y + 1 : inner.y;

    // Header row
    text(frame, inner.x + padX, y, "⌘ 命令中心", theme.styles.overlayAccentBold, inner);
    const countLabel = `${String(filtered.length)} 项`;
    const countX = inner.x + inner.columns - padX - widthOf(countLabel);
    if (countX > inner.x + padX + 12) {
      text(frame, countX, y, countLabel, theme.styles.overlayMuted, inner);
    }
    y += roomy ? 2 : 1;

    // Search Input row
    const searchRect: Rect = { x: inner.x + padX, y, columns: innerWidth, rows: 1 };
    Input.Root(
      frame,
      {
        id: "command-palette-search",
        label: "搜索命令、技能或快捷操作",
        autoFocus: true,
        style: theme.styles.overlay,
        ...(theme.palette.opaque ? {} : { theme: { surface: {} } }),
        value: this.query,
        placeholder: "输入关键词搜索命令、模型、主题、技能…",
        onValueChange: (val) => {
          this.query = val;
          this.selectedIndex = 0;
        },
        onSubmit: () => {
          const picked = filtered[this.selectedIndex];
          if (picked !== undefined) {
            this.onClose();
            picked.run();
          }
        },
        onKey: (key) => {
          if (key.name === "up") {
            this.move(-1, filtered.length);
            return true;
          }
          if (key.name === "down") {
            this.move(1, filtered.length);
            return true;
          }
          if (key.name === "pageup") {
            this.move(-6, filtered.length);
            return true;
          }
          if (key.name === "pagedown") {
            this.move(6, filtered.length);
            return true;
          }
          if (key.name === "escape" && !key.alt) {
            this.onClose();
            return true;
          }
          return false;
        },
      },
      (root) => {
        text(frame, searchRect.x, searchRect.y, "⌕ ", theme.styles.overlayAccentBold, searchRect);
        const fieldRect: Rect = {
          x: searchRect.x + 2,
          y: searchRect.y,
          columns: Math.max(1, searchRect.columns - 2),
          rows: 1,
        };
        Input.Field(root, fieldRect);
        normalizeRegionStyles(frame, fieldRect, theme, "overlay");
      },
    );
    y += 1;

    // Soft divider + top breathing gap before list
    text(
      frame,
      inner.x + padX,
      y,
      "─".repeat(Math.max(1, innerWidth)),
      theme.styles.borderOnOverlay,
      inner,
    );
    y += roomy ? 2 : 1;

    const hintY = inner.y + inner.rows - 1;
    const footerDividerY = roomy && hintY - y >= 5 ? hintY - 1 : -1;
    const listBottomY = footerDividerY > y ? footerDividerY : hintY;
    const availRows = Math.max(1, listBottomY - y);
    const listArea: Rect = { x: inner.x, y, columns: inner.columns, rows: availRows };
    const visibleItems: Array<CommandPaletteItem | undefined> = [];
    let firstVisibleSel = -1;
    let lastVisibleSel = -1;

    if (filtered.length === 0) {
      text(frame, inner.x + padX, y, "未找到匹配的命令或操作", theme.styles.overlayMuted, listArea);
    } else {
      let startVisual = Math.min(
        Math.max(0, activeVisualIdx - availRows + 1),
        Math.max(0, visualRows.length - availRows),
      );
      if (
        startVisual === activeVisualIdx &&
        startVisual > 0 &&
        visualRows[startVisual - 1]?.kind === "group"
      ) {
        startVisual -= 1;
      }
      const targetRow = Math.max(0, Math.min(availRows - 1, activeVisualIdx - startVisual));
      this.highlightSpring.to(targetRow);
      const visualRow = reducedMotion
        ? targetRow
        : Math.max(0, Math.min(availRows - 1, Math.round(this.highlightSpring.update(frame))));

      for (let row = 0; row < availRows && startVisual + row < visualRows.length; row += 1) {
        const entry = visualRows[startVisual + row]!;
        const rowY = y + row;
        const rowRect: Rect = { x: inner.x, y: rowY, columns: inner.columns, rows: 1 };

        if (entry.kind === "spacer") {
          visibleItems.push(undefined);
          continue;
        }
        if (entry.kind === "group") {
          visibleItems.push(undefined);
          text(
            frame,
            inner.x + padX,
            rowY,
            truncate(entry.label, innerWidth),
            theme.styles.overlayMuted,
            rowRect,
          );
          continue;
        }

        const item = entry.item;
        visibleItems.push(item);
        if (firstVisibleSel < 0) firstVisibleSel = entry.selectableIdx;
        lastVisibleSel = entry.selectableIdx;

        const hovered =
          frame.pointer.x >= rowRect.x &&
          frame.pointer.x < rowRect.x + rowRect.columns &&
          frame.pointer.y === rowY;
        const active = row === visualRow || hovered;
        if (active) {
          fill(frame.cells, rowRect, frame.styles.style(theme.styles.hover));
        }

        const markerStyle = active ? theme.styles.pillAccent : theme.styles.overlayMuted;
        const titleStyle = active ? theme.styles.hoverStrong : theme.styles.overlayStrong;
        const descStyle = active ? theme.styles.hover : theme.styles.overlayMuted;

        let curX = text(
          frame,
          inner.x + padX,
          rowY,
          entry.selectableIdx === this.selectedIndex ? "▌ " : "  ",
          markerStyle,
          rowRect,
        );

        const shortcutText = item.shortcut ? ` ${item.shortcut} ` : "";
        const rightReserve = shortcutText.length > 0 ? widthOf(shortcutText) + padX + 2 : padX + 1;
        // Use a uniform title column width across all rows so descriptions stay crisply aligned
        const titleColWidth = Math.max(14, Math.min(24, Math.floor(innerWidth * 0.32)));
        const shownTitle = truncate(item.title, titleColWidth);

        const matchStyle = active ? theme.styles.matchOnHover : theme.styles.matchOnOverlay;
        curX =
          trimmedQuery.length > 0
            ? drawMatches(
                frame,
                curX,
                rowY,
                shownTitle,
                trimmedQuery,
                titleStyle,
                rowRect,
                matchStyle,
              )
            : text(frame, curX, rowY, shownTitle, titleStyle, rowRect);

        const descStartX = Math.max(curX + 2, inner.x + padX + 2 + titleColWidth + 2);
        const descBudget = inner.x + inner.columns - rightReserve - descStartX;
        if (descBudget >= 4) {
          const shownDesc = truncate(item.description, descBudget);
          if (trimmedQuery.length > 0) {
            drawMatches(
              frame,
              descStartX,
              rowY,
              shownDesc,
              trimmedQuery,
              descStyle,
              rowRect,
              matchStyle,
            );
          } else {
            text(frame, descStartX, rowY, shownDesc, descStyle, rowRect);
          }
        }

        if (shortcutText.length > 0) {
          const sx = inner.x + inner.columns - padX - widthOf(shortcutText);
          text(frame, sx, rowY, shortcutText, theme.styles.pill, rowRect);
        }
      }
    }

    if (footerDividerY > 0) {
      text(
        frame,
        inner.x + padX,
        footerDividerY,
        "─".repeat(Math.max(1, innerWidth)),
        theme.styles.borderOnOverlay,
        inner,
      );
    }

    const posLabel =
      filtered.length > 0 && firstVisibleSel >= 0
        ? `${String(firstVisibleSel + 1)}–${String(lastVisibleSel + 1)} / ${String(filtered.length)}`
        : "";
    const posReserve = posLabel.length > 0 ? widthOf(posLabel) + 2 : 0;
    text(
      frame,
      inner.x + padX,
      hintY,
      truncate("↑↓ 选择 · Enter 执行 · 鼠标点选 · Esc 关闭", Math.max(10, innerWidth - posReserve)),
      theme.styles.overlayMuted,
      inner,
    );
    if (posLabel.length > 0) {
      text(
        frame,
        inner.x + inner.columns - padX - widthOf(posLabel),
        hintY,
        posLabel,
        theme.styles.overlayMuted,
        inner,
      );
    }

    const rendered: CommandPaletteRenderResult = {
      filtered,
      boxRect: box,
      listArea,
      visibleItems,
    };
    this.lastRender = rendered;
    return rendered;
  }

  handleKey(key: Key): boolean {
    const rendered = this.lastRender;
    if (key.mouse !== undefined && rendered !== null) {
      const { x, y, columns, rows } = rendered.listArea;
      const inBox =
        key.mouse.x >= rendered.boxRect.x &&
        key.mouse.x < rendered.boxRect.x + rendered.boxRect.columns &&
        key.mouse.y >= rendered.boxRect.y &&
        key.mouse.y < rendered.boxRect.y + rendered.boxRect.rows;
      const inList =
        key.mouse.x >= x && key.mouse.x < x + columns && key.mouse.y >= y && key.mouse.y < y + rows;
      if (key.mouse.action === "press" && key.mouse.button === "left" && !inBox) {
        this.onClose();
        return true;
      }
      if (key.mouse.action === "move") {
        if (inList) {
          this.onRedraw();
        }
        return true;
      }
      if (inBox && key.mouse.action === "scroll-up") {
        this.move(-1, rendered.filtered.length);
        return true;
      }
      if (inBox && key.mouse.action === "scroll-down") {
        this.move(1, rendered.filtered.length);
        return true;
      }
      if (inList && key.mouse.action === "press" && key.mouse.button === "left") {
        const picked = rendered.visibleItems[key.mouse.y - y];
        if (picked !== undefined) {
          this.onClose();
          picked.run();
        }
        return true;
      }
      return true;
    }

    if (key.name === "escape" && !key.alt) {
      this.onClose();
      return true;
    }
    if (key.ctrl && !key.alt && key.name === "char" && key.text.toLowerCase() === "k") {
      this.onClose();
      return true;
    }
    if (key.name === "up") {
      this.move(-1, rendered?.filtered.length ?? 0);
      return true;
    }
    if (key.name === "down") {
      this.move(1, rendered?.filtered.length ?? 0);
      return true;
    }
    if (key.name === "enter") {
      const picked = rendered?.filtered[this.selectedIndex];
      if (picked !== undefined) {
        this.onClose();
        picked.run();
      }
      return true;
    }
    return false;
  }

  private move(delta: number, count: number): void {
    if (count <= 0) {
      this.selectedIndex = 0;
      return;
    }
    this.selectedIndex = Math.max(0, Math.min(count - 1, this.selectedIndex + delta));
    this.onRedraw();
  }
}

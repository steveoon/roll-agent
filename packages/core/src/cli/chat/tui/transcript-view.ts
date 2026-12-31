import { TOOL_CANCELLATION_EXECUTION_STATES } from "@roll-agent/runtime";
import type { ChatThinkingDisplay } from "../../../config/schema.ts";
import { GLYPHS } from "../../utils/glyphs.ts";
import { sanitizeForDisplay } from "../../utils/tool-format.ts";
import { diffBodyLines, formatDiffHeader } from "../../utils/unified-diff.ts";
import { shouldExpandDiff, type DiffDisplayMode } from "../diff-display.ts";
import { countReasoningChars, formatReasoningSummary, reasoningTail } from "../reasoning-format.ts";
import type { HistoryItem, LiveState } from "../state.ts";
import { parseThinking } from "../thinking-parser.ts";
import type { HitRegionRegistry } from "./interactive-regions.ts";
import {
  createMarkdown,
  easeOut,
  fill,
  text,
  truncate,
  widthOf,
  wrap,
  type Frame,
  type Line,
  type Rect,
  type Span,
  type Styles,
} from "./lib.ts";
import { parseMarkdownLink, type MarkdownLink } from "./markdown-link.ts";
import { drawShimmerText } from "./motion.ts";
import { mixHex, resolveRollChatTheme, type HexColor, type RollChatTheme } from "./theme.ts";
import {
  buildTranscriptBlocks,
  formatSemanticToolSummary,
  summarizeToolGroup,
  TOOL_DISPLAY_MODES,
  type ToolDisplayMode,
  type ToolHistoryItem,
  type TranscriptBlock,
} from "./tool-summary.ts";

const DENIAL_TEXT_PREFIXES = ["已取消执行", "策略拒绝执行"] as const;
const MAX_LIVE_TOOL_TAIL_LINES = 3;

const CODE_KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "def",
  "elif",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "fn",
  "for",
  "from",
  "func",
  "function",
  "if",
  "impl",
  "import",
  "in",
  "interface",
  "let",
  "match",
  "mut",
  "new",
  "null",
  "pub",
  "readonly",
  "return",
  "static",
  "struct",
  "switch",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
]);

interface CodeHeaderMeta {
  readonly id: string;
  readonly lang: string;
  readonly code: string;
}

interface ToggleRowMeta {
  readonly itemId: string;
  readonly expanded: boolean;
  readonly hint: string;
}

interface ShimmerRowMeta {
  readonly prefix: string;
  readonly prefixStyle: number;
  readonly label: string;
  /** Optional muted right-aligned or trailing suffix (e.g. live elapsed seconds). */
  readonly suffix?: string | undefined;
}

interface ToolFlashMeta {
  readonly itemId: string;
  readonly ok: boolean;
  readonly iconSpanIndex: number;
}

interface TranscriptSpan extends Span {
  target?: MarkdownLink;
}

interface RenderedRow {
  readonly spans: readonly TranscriptSpan[];
  /** Owning history item id (used for subtle fade-in & jump-to-item). */
  readonly itemId?: string | undefined;
  /** Whether this row belongs to the initial banner logo (eligible for brief intro shimmer). */
  readonly bannerLogo?: boolean;
  /** Optional full-row background tint (used for hover rows). */
  readonly bg?: HexColor | undefined;
  /** Optional clickable code-block header with `[复制]` button. */
  readonly codeHeader?: CodeHeaderMeta | undefined;
  /** Optional clickable fold/unfold header for reasoning/diff/tool-group cards. */
  readonly toggle?: ToggleRowMeta | undefined;
  /** Optional animated shimmer row (active reasoning/tool/compaction). */
  readonly shimmer?: ShimmerRowMeta | undefined;
  /** Optional 280ms settle-flash metadata for freshly completed tool icons. */
  readonly toolFlash?: ToolFlashMeta | undefined;
  /** Whether this row is an inset rounded card aligned at rect.x + 1. */
  readonly card?: boolean;
  /** Span index eligible for fresh user-message fade-in animation. */
  readonly fadeSpanIndex?: number | undefined;
}

interface CachedHistoryBlock {
  readonly blockKey: string;
  readonly width: number;
  readonly thinkingDisplay: ChatThinkingDisplay;
  readonly diffDisplay: DiffDisplayMode;
  readonly toggleSignature: string;
  readonly themeName: string;
  readonly spacedTop: boolean;
  readonly rows: RenderedRow[];
}

export interface TranscriptMeasureResult {
  readonly noticeRows: RenderedRow[];
  readonly historyRows: number;
  readonly liveRows: RenderedRow[];
  readonly totalRows: number;
}

export interface TranscriptRenderOptions {
  readonly thinkingDisplay: ChatThinkingDisplay;
  readonly diffDisplay: DiffDisplayMode;
  readonly toolDisplay?: ToolDisplayMode | undefined;
  readonly theme?: RollChatTheme;
  readonly toggledItemIds?: ReadonlySet<string>;
  readonly historyNotice?: string | undefined;
  readonly activeToolStartedAt?: ReadonlyMap<string, number> | undefined;
  readonly nowMs?: number | undefined;
  readonly reducedMotion?: boolean;
}

export interface TranscriptDrawOptions {
  readonly thinkingDisplay: ChatThinkingDisplay;
  readonly diffDisplay: DiffDisplayMode;
  readonly toolDisplay?: ToolDisplayMode | undefined;
  readonly theme?: RollChatTheme;
  readonly toggledItemIds?: ReadonlySet<string>;
  readonly regions?: HitRegionRegistry | undefined;
  readonly onToggleItem?: (itemId: string) => void;
  readonly onOpenLink?: (target: MarkdownLink) => void;
  readonly onHoverLink?: (target: MarkdownLink) => void;
  readonly onCopyCode?: (code: string, lineCount: number) => void;
  readonly recentUserMessage?: { readonly id: string; readonly atFrameMs: number } | undefined;
  readonly recentToolCompleted?: ReadonlyMap<string, number> | undefined;
  readonly reducedMotion?: boolean;
}

function shouldSpaceAbove(item: HistoryItem, previous: HistoryItem | undefined): boolean {
  if (previous === undefined) {
    return false;
  }
  return (
    item.kind === "user" ||
    item.kind === "assistant" ||
    item.kind === "reasoning" ||
    previous.kind === "reasoning" ||
    previous.kind === "user" ||
    previous.kind === "banner"
  );
}

/**
 * Windowed renderer for Roll Chat `HistoryItem[]` and `LiveState`.
 * Supports L1 raised user cards, syntax-tinted Markdown code panels with clickable `[复制]` buttons,
 * per-item clickable reasoning/diff foldout, shimmer live states, and prefix-sum binary-search
 * viewport clipping.
 */
export class TranscriptView {
  private readonly cache = new Map<string, CachedHistoryBlock>();
  private markdown: ReturnType<typeof createMarkdown> | null = null;
  private stylesRef: Styles | null = null;
  private stylesGeneration = -1;
  private markdownThemeName = "";
  private blocks: readonly TranscriptBlock[] = [];
  private prefixHeights: number[] = [0];
  private itemPrefixHeights: number[] = [0];
  private cachedItemsRef: readonly HistoryItem[] | null = null;
  private cachedWidth = -1;
  private cachedThinking: ChatThinkingDisplay = "collapsed";
  private cachedDiff: DiffDisplayMode = "collapsed";
  private cachedToolDisplay: ToolDisplayMode = TOOL_DISPLAY_MODES.compact;
  private cachedHasActiveTools = false;
  private cachedThemeName = "";
  private cachedToggledKey = "";

  private ensureMarkdown(frame: Frame, theme: RollChatTheme): ReturnType<typeof createMarkdown> {
    const gen = frame.styles.generation();
    if (
      this.markdown === null ||
      this.stylesRef !== frame.styles ||
      this.stylesGeneration !== gen ||
      this.markdownThemeName !== theme.name
    ) {
      this.markdown = createMarkdown(frame.styles, theme.tui);
      this.stylesRef = frame.styles;
      this.stylesGeneration = gen;
      this.markdownThemeName = theme.name;
      this.cache.clear();
      this.cachedItemsRef = null;
    }
    return this.markdown;
  }

  private layoutBlock(
    frame: Frame,
    md: ReturnType<typeof createMarkdown>,
    block: TranscriptBlock,
    previousItem: HistoryItem | undefined,
    width: number,
    thinkingDisplay: ChatThinkingDisplay,
    diffDisplay: DiffDisplayMode,
    toggledIds: ReadonlySet<string>,
    theme: RollChatTheme,
  ): RenderedRow[] {
    const firstItem = block.kind === "item" ? block.item : block.items[0]!;
    const spacedTop = shouldSpaceAbove(firstItem, previousItem);
    const blockKey =
      block.kind === "item"
        ? `item:${block.id}:${block.item.kind === "tool" ? block.item.args.length : 0}`
        : `group:${block.id}:${String(block.items.length)}:${block.items[block.items.length - 1]?.id ?? ""}`;
    const toggleSignature =
      block.kind === "item"
        ? toggledIds.has(block.id)
          ? "1"
          : "0"
        : `${toggledIds.has(block.id) ? "G1" : "G0"}:${block.items
            .filter((entry) => toggledIds.has(entry.id))
            .map((entry) => entry.id)
            .join(",")}`;
    const existing = this.cache.get(block.id);
    if (
      existing !== undefined &&
      existing.blockKey === blockKey &&
      existing.width === width &&
      existing.thinkingDisplay === thinkingDisplay &&
      existing.diffDisplay === diffDisplay &&
      existing.toggleSignature === toggleSignature &&
      existing.themeName === theme.name &&
      existing.spacedTop === spacedTop
    ) {
      return existing.rows;
    }
    const body =
      block.kind === "item"
        ? renderHistoryItemRows(
            frame.styles,
            theme,
            md,
            block.item,
            width,
            thinkingDisplay,
            diffDisplay,
            toggledIds.has(block.id),
          )
        : renderToolGroupRows(
            frame.styles,
            theme,
            block.id,
            block.items,
            width,
            toggledIds.has(block.id),
            toggledIds,
          );
    const rows: RenderedRow[] = spacedTop ? [{ spans: [] }, ...body] : body;
    this.cache.set(block.id, {
      blockKey,
      width,
      thinkingDisplay,
      diffDisplay,
      toggleSignature,
      themeName: theme.name,
      spacedTop,
      rows,
    });
    return rows;
  }

  private ensurePrefix(
    frame: Frame,
    items: readonly HistoryItem[],
    width: number,
    thinkingDisplay: ChatThinkingDisplay,
    diffDisplay: DiffDisplayMode,
    toolDisplay: ToolDisplayMode,
    hasActiveTools: boolean,
    toggledIds: ReadonlySet<string>,
    theme: RollChatTheme,
  ): number {
    const md = this.ensureMarkdown(frame, theme);
    const toggledKey = toggledIds.size === 0 ? "" : [...toggledIds].sort().join(",");
    if (
      this.cachedItemsRef === items &&
      this.cachedWidth === width &&
      this.cachedThinking === thinkingDisplay &&
      this.cachedDiff === diffDisplay &&
      this.cachedToolDisplay === toolDisplay &&
      this.cachedHasActiveTools === hasActiveTools &&
      this.cachedThemeName === theme.name &&
      this.cachedToggledKey === toggledKey
    ) {
      return this.prefixHeights[this.prefixHeights.length - 1] ?? 0;
    }

    const blocks = buildTranscriptBlocks(items, { toolDisplay, hasActiveTools });
    const prefix = new Array<number>(blocks.length + 1);
    const itemPrefix = new Array<number>(items.length + 1);
    prefix[0] = 0;
    itemPrefix[0] = 0;
    let total = 0;
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i]!;
      const previousItem = block.startItemIndex > 0 ? items[block.startItemIndex - 1] : undefined;
      const rows = this.layoutBlock(
        frame,
        md,
        block,
        previousItem,
        width,
        thinkingDisplay,
        diffDisplay,
        toggledIds,
        theme,
      );
      const blockStartRow = total;
      total += rows.length;
      prefix[i + 1] = total;
      for (let itemIdx = block.startItemIndex; itemIdx < block.endItemIndex; itemIdx += 1) {
        itemPrefix[itemIdx] = blockStartRow;
      }
      itemPrefix[block.endItemIndex] = total;
    }
    this.blocks = blocks;
    this.prefixHeights = prefix;
    this.itemPrefixHeights = itemPrefix;
    this.cachedItemsRef = items;
    this.cachedWidth = width;
    this.cachedThinking = thinkingDisplay;
    this.cachedDiff = diffDisplay;
    this.cachedToolDisplay = toolDisplay;
    this.cachedHasActiveTools = hasActiveTools;
    this.cachedThemeName = theme.name;
    this.cachedToggledKey = toggledKey;

    if (this.cache.size > blocks.length + 256) {
      const activeIds = new Set(blocks.map((block) => block.id));
      for (const key of this.cache.keys()) {
        if (!activeIds.has(key)) {
          this.cache.delete(key);
        }
      }
    }
    return total;
  }

  /** Number of rendered rows in the first `count` history items of the last layout. */
  rowsThrough(count: number): number {
    return this.itemPrefixHeights[count] ?? 0;
  }

  /** Returns the starting transcript row of `itemId` in the last measured layout (for Inspector jump-to). */
  itemStartRow(
    itemId: string,
    items: readonly HistoryItem[],
    noticeRowCount: number,
  ): number | undefined {
    const idx = items.findIndex((item) => item.id === itemId);
    if (idx < 0) return undefined;
    const base = this.itemPrefixHeights[idx];
    return base === undefined ? undefined : noticeRowCount + base;
  }

  measure(
    frame: Frame,
    items: readonly HistoryItem[],
    live: LiveState,
    width: number,
    options: TranscriptRenderOptions,
  ): TranscriptMeasureResult {
    const safeWidth = Math.max(8, width);
    const theme = options.theme ?? resolveRollChatTheme("dark");
    const toolDisplay = options.toolDisplay ?? TOOL_DISPLAY_MODES.compact;
    const hasActiveTools = live.activeTools.length > 0;
    const toggledIds = options.toggledItemIds ?? EMPTY_SET;
    const md = this.ensureMarkdown(frame, theme);
    const noticeRows: RenderedRow[] = options.historyNotice
      ? [
          {
            spans: [
              { text: ` ${options.historyNotice}`, style: frame.styles.style(theme.styles.muted) },
            ],
          },
          { spans: [] },
        ]
      : [];
    const historyRows = this.ensurePrefix(
      frame,
      items,
      safeWidth,
      options.thinkingDisplay,
      options.diffDisplay,
      toolDisplay,
      hasActiveTools,
      toggledIds,
      theme,
    );
    const liveRows = renderLiveRows(
      frame.styles,
      theme,
      md,
      live,
      safeWidth,
      items.length > 0,
      frame.time,
      options.reducedMotion === true,
      options.activeToolStartedAt,
      options.nowMs,
    );
    return {
      noticeRows,
      historyRows,
      liveRows,
      totalRows: noticeRows.length + historyRows + liveRows.length,
    };
  }

  drawVisible(
    frame: Frame,
    rect: Rect,
    offset: number,
    items: readonly HistoryItem[],
    measured: TranscriptMeasureResult,
    options: TranscriptDrawOptions,
  ): void {
    if (rect.rows <= 0 || rect.columns <= 0) {
      return;
    }
    const safeWidth = Math.max(8, rect.columns);
    const theme = options.theme ?? resolveRollChatTheme("dark");
    const toggledIds = options.toggledItemIds ?? EMPTY_SET;
    const md = this.ensureMarkdown(frame, theme);
    const noticeCount = measured.noticeRows.length;
    const historyEnd = noticeCount + measured.historyRows;

    const startRow = Math.max(0, offset);
    const endRow = startRow + rect.rows;
    const visible: RenderedRow[] = [];

    if (startRow < noticeCount) {
      for (let r = startRow; r < Math.min(noticeCount, endRow); r += 1) {
        visible.push(measured.noticeRows[r] ?? { spans: [] });
      }
    }

    if (
      endRow > noticeCount &&
      startRow < historyEnd &&
      this.blocks.length > 0 &&
      visible.length < rect.rows
    ) {
      const historyStartRow = Math.max(0, startRow - noticeCount);
      const historyEndRow = Math.min(measured.historyRows, endRow - noticeCount);
      let index = findBlockIndex(this.prefixHeights, historyStartRow);
      while (index < this.blocks.length && visible.length < rect.rows) {
        const blockStart = this.prefixHeights[index]!;
        const blockEnd = this.prefixHeights[index + 1]!;
        if (blockStart >= historyEndRow) {
          break;
        }
        const block = this.blocks[index]!;
        const previousItem = block.startItemIndex > 0 ? items[block.startItemIndex - 1] : undefined;
        const rows = this.layoutBlock(
          frame,
          md,
          block,
          previousItem,
          safeWidth,
          options.thinkingDisplay,
          options.diffDisplay,
          toggledIds,
          theme,
        );
        const sliceFrom = Math.max(0, historyStartRow - blockStart);
        const sliceTo = Math.min(rows.length, historyEndRow - blockStart);
        for (let r = sliceFrom; r < sliceTo && visible.length < rect.rows; r += 1) {
          visible.push(rows[r] ?? { spans: [] });
        }
        if (blockEnd >= historyEndRow) {
          break;
        }
        index += 1;
      }
    }

    if (endRow > historyEnd && measured.liveRows.length > 0 && visible.length < rect.rows) {
      const liveStart = Math.max(0, startRow - historyEnd);
      const liveEnd = Math.min(measured.liveRows.length, endRow - historyEnd);
      for (let r = liveStart; r < liveEnd && visible.length < rect.rows; r += 1) {
        visible.push(measured.liveRows[r] ?? { spans: [] });
      }
    }

    // Align short transcripts to the bottom, right above the status bar and composer.
    const topPad =
      offset === 0 && measured.totalRows < rect.rows ? rect.rows - measured.totalRows : 0;

    const palette = theme.palette;
    const regions = options.regions;

    for (let i = 0; i < visible.length; i += 1) {
      const y = rect.y + topPad + i;
      if (y >= rect.y + rect.rows) {
        break;
      }
      const row = visible[i]!;
      const rowRect: Rect = { x: rect.x, y, columns: rect.columns, rows: 1 };

      // 1. Optional toggle hit-region highlight on hover
      let rowHovered = false;
      if (row.toggle !== undefined && regions !== undefined && options.onToggleItem !== undefined) {
        const toggleMeta = row.toggle;
        const onToggle = options.onToggleItem;
        rowHovered = regions.register(`toggle:${toggleMeta.itemId}`, rowRect, () => {
          onToggle(toggleMeta.itemId);
        });
      }

      // 2. Optional full-row background surface (L1 user card / code panel / hover row)
      const bgHex = rowHovered ? (palette.hoverBg ?? row.bg) : row.bg;
      const isCard = row.card === true || row.codeHeader !== undefined;
      const contentClip: Rect = isCard
        ? {
            x: rect.x + 1,
            y,
            columns: Math.max(1, rect.columns - 2),
            rows: 1,
          }
        : rowRect;
      if (bgHex !== undefined) {
        fill(frame.cells, contentClip, frame.styles.style({ bg: bgHex }));
      } else if (rowHovered && !palette.opaque) {
        fill(frame.cells, rowRect, frame.styles.style({ inverse: true }));
      }

      // 3. Draw shimmer animated row if active (with optional gentle right/trailing timer suffix)
      if (row.shimmer !== undefined) {
        const afterPrefix = text(
          frame,
          rect.x,
          y,
          row.shimmer.prefix,
          row.shimmer.prefixStyle,
          rowRect,
        );
        const suffix = row.shimmer.suffix;
        const suffixW = suffix ? widthOf(suffix) : 0;
        const shimmerClip: Rect =
          suffixW > 0
            ? {
                x: rowRect.x,
                y: rowRect.y,
                columns: Math.max(4, rowRect.columns - suffixW - 1),
                rows: 1,
              }
            : rowRect;
        const afterLabel = drawShimmerText(frame, afterPrefix, y, row.shimmer.label, {
          baseFg: palette.shimmerFrom,
          highlightFg: palette.shimmerTo,
          bg: bgHex ?? palette.canvasBg,
          reducedMotion: options.reducedMotion === true,
          clip: shimmerClip,
        });
        if (suffix && afterLabel + 1 < rowRect.x + rowRect.columns) {
          text(
            frame,
            Math.min(afterLabel, rowRect.x + rowRect.columns - suffixW),
            y,
            suffix,
            theme.styles.muted,
            rowRect,
          );
        }
        continue;
      }

      // 3.5 Subtle 420ms left-to-right intro sweep on blank new-session Banner logo
      const bannerSweepActive =
        row.bannerLogo === true &&
        items.length === 1 &&
        options.reducedMotion !== true &&
        frame.time >= 0 &&
        frame.time < 420;
      if (bannerSweepActive) {
        frame.animate();
        const plain = row.spans.map((s) => s.text).join("");
        const chars = Array.from(plain);
        const progress = easeOut(Math.min(1, frame.time / 420));
        const frontier = progress * (chars.length + 4);
        let curX = rect.x;
        let charIdx = 0;
        for (const span of row.spans) {
          for (const ch of Array.from(span.text)) {
            const dist = Math.abs(charIdx - frontier);
            const bright = dist < 2.5 && ch.trim().length > 0;
            const style =
              charIdx > frontier + 1
                ? frame.styles.style(theme.styles.canvas)
                : bright
                  ? frame.styles.style({
                      fg: palette.strongFg ?? palette.shimmerTo,
                      ...(palette.canvasBg === undefined ? {} : { bg: palette.canvasBg }),
                      bold: true,
                    })
                  : span.style;
            curX = text(frame, curX, y, charIdx > frontier + 1 ? " " : ch, style, rowRect);
            charIdx += 1;
            if (curX >= rect.x + rect.columns) break;
          }
        }
        continue;
      }

      // 3.6 Subtle 150ms easeOut fade-in for a freshly submitted user message card
      const recentUser = options.recentUserMessage;
      const userFading =
        recentUser !== undefined &&
        row.itemId === recentUser.id &&
        row.fadeSpanIndex !== undefined &&
        options.reducedMotion !== true &&
        frame.time >= recentUser.atFrameMs &&
        frame.time - recentUser.atFrameMs < 150;
      let fadeBodyStyle: number | undefined;
      if (userFading) {
        frame.animate();
        const t = easeOut(Math.max(0, Math.min(1, (frame.time - recentUser.atFrameMs) / 150)));
        const fadeFg = mixHex(
          palette.mutedFg ?? palette.shimmerFrom,
          palette.strongFg ?? palette.shimmerTo,
          t,
        );
        const userBg = palette.userBubbleBg ?? palette.surfaceBg;
        fadeBodyStyle = frame.styles.style({
          fg: fadeFg,
          ...(userBg === undefined ? {} : { bg: userBg }),
          bold: true,
        });
      }

      // 3.7 Brief 280ms settle-flash on freshly completed tool status icon (`✓` / `✕`)
      let toolFlashIconStyle: number | undefined;
      if (
        row.toolFlash !== undefined &&
        options.recentToolCompleted !== undefined &&
        options.reducedMotion !== true
      ) {
        const completedAtMs = options.recentToolCompleted.get(row.toolFlash.itemId);
        if (
          completedAtMs !== undefined &&
          frame.time >= completedAtMs &&
          frame.time - completedAtMs < 280
        ) {
          frame.animate();
          const t = easeOut(Math.max(0, Math.min(1, (frame.time - completedAtMs) / 280)));
          const settleFg = row.toolFlash.ok ? palette.successFg : palette.dangerFg;
          const flashFg = mixHex(palette.strongFg ?? palette.shimmerTo, settleFg, t);
          toolFlashIconStyle = frame.styles.style({
            fg: flashFg,
            ...(bgHex !== undefined
              ? { bg: bgHex }
              : palette.canvasBg === undefined
                ? {}
                : { bg: palette.canvasBg }),
            bold: t < 0.75,
          });
        }
      }

      // 4. Reserve space only on hover, without shortening the cached preview or changing hit regions.
      const hintLabel = rowHovered && row.toggle ? ` ${row.toggle.hint} ` : "";
      const hintX = rect.x + rect.columns - widthOf(hintLabel) - 1;
      const showHint = hintLabel !== "" && hintX - contentClip.x >= 9; // 8 content cells + gap
      const bodyEnd = showHint ? hintX - 1 : contentClip.x + contentClip.columns;
      let curX = contentClip.x;
      for (let sIdx = 0; sIdx < row.spans.length; sIdx += 1) {
        const span = row.spans[sIdx]!;
        const spanStyle =
          fadeBodyStyle !== undefined && sIdx === row.fadeSpanIndex
            ? fadeBodyStyle
            : toolFlashIconStyle !== undefined && sIdx === row.toolFlash?.iconSpanIndex
              ? toolFlashIconStyle
              : span.style;
        if (showHint) {
          const remaining = bodyEnd - curX;
          const width = widthOf(span.text);
          if (width > remaining || (width === remaining && sIdx + 1 < row.spans.length)) {
            const preview = truncate(span.text, remaining - 1, "") + "…";
            text(frame, curX, y, preview, spanStyle, contentClip);
            break;
          }
        }
        const startX = curX;
        curX = text(frame, startX, y, span.text, spanStyle, contentClip);
        const target = span.target;
        const openLink = options.onOpenLink;
        if (target && regions && openLink) {
          const linkRect = { x: startX, y, columns: Math.min(curX, bodyEnd) - startX, rows: 1 };
          const id = target.kind === "web" ? `web:${target.url}` : `local:${target.path}`;
          if (regions.register(id, linkRect, () => openLink(target))) {
            options.onHoverLink?.(target);
            text(frame, startX, y, span.text, { ...theme.tui.link, inverse: true }, linkRect);
          }
        }
        if (curX >= bodyEnd) {
          break;
        }
      }

      // 5. Right-aligned hint on hovered toggle header
      if (showHint) {
        text(
          frame,
          hintX,
          y,
          hintLabel,
          {
            fg: palette.accentFg,
            ...(bgHex === undefined ? {} : { bg: bgHex }),
          },
          rowRect,
        );
      }

      // 6. Clickable `[复制]` button embedded cleanly inside the top-right of the rounded code frame
      if (row.codeHeader !== undefined) {
        const meta = row.codeHeader;
        const copyLabel = " 复制 ";
        const copyWidth = widthOf(copyLabel);
        const btnX = rect.x + rect.columns - copyWidth - 3;
        if (btnX > rect.x + 5) {
          const btnRect: Rect = { x: btnX, y, columns: copyWidth, rows: 1 };
          const hovered =
            regions !== undefined && options.onCopyCode !== undefined
              ? regions.register(`code-copy:${meta.id}`, btnRect, () => {
                  const lineCount = meta.code.length === 0 ? 0 : meta.code.split("\n").length;
                  options.onCopyCode?.(meta.code, lineCount);
                })
              : false;
          const btnStyle = hovered
            ? theme.styles.badgePrimary
            : palette.canvasBg !== undefined
              ? { fg: palette.secondaryFg ?? palette.mutedFg!, bg: palette.canvasBg }
              : { fg: palette.accentFg };
          text(frame, btnX, y, copyLabel, btnStyle, btnRect);
        }
      }
    }
  }
}

const EMPTY_SET: ReadonlySet<string> = new Set();

function findBlockIndex(prefix: readonly number[], row: number): number {
  let low = 0;
  let high = Math.max(0, prefix.length - 2);
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((prefix[mid] ?? 0) <= row) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low;
}

function wrapWithPrefix(
  value: string,
  width: number,
  prefix: string,
  prefixStyle: number,
  bodyStyle: number,
  continuationPrefix = " ".repeat(widthOf(prefix)),
  extra?: Pick<RenderedRow, "bg" | "card" | "itemId">,
): RenderedRow[] {
  const prefixWidth = widthOf(prefix);
  const bodyWidth = Math.max(4, width - prefixWidth);
  const segments = wrap(sanitizeForDisplay(value), bodyWidth);
  if (segments.length === 0) {
    return [{ spans: [{ text: prefix, style: prefixStyle }], ...extra }];
  }
  return segments.map(
    (segment, index): RenderedRow => ({
      spans: [
        { text: index === 0 ? prefix : continuationPrefix, style: prefixStyle },
        { text: segment, style: bodyStyle },
      ],
      ...extra,
    }),
  );
}

function toolLabelSpans(name: string, muted: number, accent: number): Span[] {
  const dot = name.indexOf(".");
  if (dot < 0) {
    return [{ text: name, style: accent }];
  }
  return [
    { text: name.slice(0, dot + 1), style: muted },
    { text: name.slice(dot + 1), style: accent },
  ];
}

function singleLineToolRow(
  indent: string,
  icon: string,
  iconStyle: number,
  name: string,
  args: string,
  suffix: string,
  width: number,
  muted: number,
  accent: number,
  toggle?: ToggleRowMeta,
  toolFlash?: ToolFlashMeta,
): RenderedRow {
  const spans: Span[] = [
    { text: indent, style: muted },
    { text: icon, style: iconStyle },
    ...toolLabelSpans(name, muted, accent),
  ];
  const used = widthOf(indent) + widthOf(icon) + widthOf(name);
  const suffixWidth = suffix.length > 0 ? widthOf(suffix) : 0;
  const cleanArgs = args.length > 0 && args !== "{}" ? formatSemanticToolSummary(name, args) : "";
  if (cleanArgs.length > 0) {
    const budget = width - used - suffixWidth - 1;
    if (budget >= 3) {
      spans.push({ text: ` ${truncate(cleanArgs, budget)}`, style: muted });
    }
  }
  if (suffix.length > 0) {
    spans.push({ text: suffix, style: muted });
  }
  return {
    spans,
    ...(toggle === undefined ? {} : { toggle }),
    ...(toolFlash === undefined ? {} : { toolFlash }),
  };
}

function renderToolGroupRows(
  styles: Styles,
  theme: RollChatTheme,
  groupId: string,
  items: readonly ToolHistoryItem[],
  width: number,
  expanded: boolean,
  toggledIds: ReadonlySet<string>,
): RenderedRow[] {
  const accent = styles.style(theme.styles.accent);
  const secondary = styles.style(theme.styles.secondary);
  const muted = styles.style(theme.styles.muted);
  const success = styles.style(theme.styles.success);
  const warning = styles.style(theme.styles.warning);
  const destructive = styles.style(theme.styles.danger);

  const summary = summarizeToolGroup(items);
  const prefix = expanded ? "   ▾ " : "   ▸ ";
  const badge = "⚙ ";
  const summaryBudget = Math.max(8, width - widthOf(prefix) - widthOf(badge) - 1);
  const shownSummary = truncate(summary, summaryBudget);
  const dotSplit = shownSummary.indexOf(" · ");
  const headerSpans: Span[] = [
    { text: prefix, style: accent },
    { text: badge, style: success },
    ...(dotSplit > 0
      ? [
          { text: shownSummary.slice(0, dotSplit), style: secondary },
          { text: shownSummary.slice(dotSplit), style: muted },
        ]
      : [{ text: shownSummary, style: secondary }]),
  ];

  const out: RenderedRow[] = [
    {
      spans: headerSpans,
      toggle: {
        itemId: groupId,
        expanded,
        hint: expanded ? "点击收起" : "点击展开",
      },
    },
  ];
  if (!expanded) {
    return out;
  }

  for (const item of items) {
    const icon = item.ok === undefined ? "? " : item.ok ? "✓ " : "✕ ";
    const iconStyle = item.ok === undefined ? warning : item.ok ? success : destructive;
    const hasLongArgs = item.args.length > 0 && item.args !== "{}";
    const expandArgs = hasLongArgs && toggledIds.has(item.id);
    const toggleMeta: ToggleRowMeta | undefined = hasLongArgs
      ? {
          itemId: item.id,
          expanded: expandArgs,
          hint: expandArgs ? "点击收起参数" : "点击展开参数",
        }
      : undefined;
    out.push(
      singleLineToolRow(
        "   │ ",
        icon,
        iconStyle,
        item.name,
        expandArgs ? "" : item.args,
        "",
        width,
        muted,
        accent,
        toggleMeta,
        { itemId: item.id, ok: item.ok !== false, iconSpanIndex: 1 },
      ),
    );
    if (expandArgs) {
      for (const seg of wrap(sanitizeForDisplay(item.args), Math.max(8, width - 8))) {
        out.push({
          spans: [
            { text: "   │   │ ", style: muted },
            { text: seg, style: muted },
          ],
        });
      }
    }
  }
  return out;
}

function highlightCodeLine(styles: Styles, theme: RollChatTheme, source: string): Span[] {
  const plain = styles.style(theme.styles.codeBg);
  const keyword = styles.style(theme.styles.codeKeyword);
  const strStyle = styles.style(theme.styles.codeString);
  const comment = styles.style(theme.styles.codeComment);
  const muted = styles.style(theme.styles.surfaceMuted);

  const spans: Span[] = [];
  let at = 0;
  while (at < source.length) {
    const ch = source[at] ?? "";
    // Line comments (`//` or `# `)
    if (
      (ch === "/" && source[at + 1] === "/") ||
      (ch === "#" && (at === 0 || source[at - 1] === " "))
    ) {
      spans.push({ text: source.slice(at), style: comment });
      break;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      let end = at + 1;
      while (end < source.length) {
        if (source[end] === "\\" && end + 1 < source.length) {
          end += 2;
          continue;
        }
        if (source[end] === ch) {
          end += 1;
          break;
        }
        end += 1;
      }
      spans.push({ text: source.slice(at, end), style: strStyle });
      at = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = at + 1;
      while (end < source.length && /[\w$]/.test(source[end] ?? "")) {
        end += 1;
      }
      const token = source.slice(at, end);
      spans.push({ text: token, style: CODE_KEYWORDS.has(token) ? keyword : plain });
      at = end;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let end = at + 1;
      while (end < source.length && /[0-9a-fA-FxX._]/.test(source[end] ?? "")) {
        end += 1;
      }
      spans.push({ text: source.slice(at, end), style: keyword });
      at = end;
      continue;
    }
    let end = at + 1;
    while (end < source.length && !/[A-Za-z0-9_"'`/#]/.test(source[end] ?? "")) {
      end += 1;
    }
    const punct = source.slice(at, end);
    spans.push({ text: punct, style: /^\s+$/.test(punct) ? plain : muted });
    at = end;
  }
  return spans;
}

interface MarkdownChunk {
  readonly kind: "prose" | "code";
  readonly content: string;
  readonly lang?: string;
}

/** Splits Markdown into prose segments (delegated to `tui`'s `createMarkdown`) and fenced code panels. */
function splitMarkdownFences(source: string): MarkdownChunk[] {
  const lines = source.split("\n");
  const chunks: MarkdownChunk[] = [];
  let proseBuf: string[] = [];
  let codeBuf: string[] = [];
  let inFence = false;
  let fenceChar = "`";
  let fenceLen = 3;
  let fenceLang = "";

  const flushProse = (): void => {
    if (proseBuf.length === 0) return;
    const textVal = proseBuf.join("\n");
    if (textVal.trim().length > 0) {
      chunks.push({ kind: "prose", content: textVal });
    }
    proseBuf = [];
  };

  for (const line of lines) {
    if (!inFence) {
      const open = /^\s*(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (open !== null) {
        flushProse();
        inFence = true;
        fenceChar = open[1]![0]!;
        fenceLen = open[1]!.length;
        fenceLang = (open[2] ?? "").trim().split(/\s+/)[0] ?? "";
        codeBuf = [];
        continue;
      }
      proseBuf.push(line);
    } else {
      const closeRe = new RegExp(
        `^\\s*${fenceChar === "~" ? "~" : "`"}{${String(fenceLen)},}\\s*$`,
      );
      if (closeRe.test(line)) {
        chunks.push({ kind: "code", content: codeBuf.join("\n"), lang: fenceLang });
        inFence = false;
        codeBuf = [];
        fenceLang = "";
        continue;
      }
      codeBuf.push(line);
    }
  }

  if (inFence) {
    chunks.push({ kind: "code", content: codeBuf.join("\n"), lang: fenceLang });
  } else {
    flushProse();
  }
  return chunks;
}

/** Use the renderer’s parsed destinations, including for wrapped or styled link labels.
 * tui emits the following ` (address)` as separate muted spans without a link. Only
 * associate those spans when they match the entire destination, never surrounding prose.
 */
function markdownProseRows(
  lines: Line[],
  styles: Styles,
  normal: number,
  linkStyle: number,
): RenderedRow[] {
  let suffix = "";
  let offset = 0;
  let target: MarkdownLink | undefined;
  const pending: TranscriptSpan[] = [];
  return lines.map((line) => {
    const spans: TranscriptSpan[] = [{ text: " ", style: normal }];
    for (const span of line) {
      const href = styles.links[span.style];
      if (href) {
        target = parseMarkdownLink(href);
        pending.length = 0;
        offset = 0;
        suffix = target ? `(${href})` : "";
        // Do not expose local files or custom protocols to terminal-native URI handlers.
        const style = target?.kind === "web" ? span.style : linkStyle;
        spans.push(
          target ? { text: span.text, style, target } : { text: span.text, style: normal },
        );
        continue;
      }
      if (target && offset < suffix.length) {
        const part = offset === 0 ? span.text.trimStart() : span.text;
        if (part && suffix.startsWith(part, offset)) {
          if (part.length < span.text.length) {
            spans.push({ text: span.text.slice(0, -part.length), style: span.style });
          }
          const candidate = { text: part, style: span.style };
          spans.push(candidate);
          pending.push(candidate);
          offset += part.length;
          if (offset === suffix.length) {
            for (const piece of pending) piece.target = target;
          }
          continue;
        }
        target = undefined;
      }
      spans.push(span);
    }
    return { spans };
  });
}

function renderMarkdownRows(
  styles: Styles,
  theme: RollChatTheme,
  md: ReturnType<typeof createMarkdown>,
  source: string,
  width: number,
  itemId: string,
): RenderedRow[] {
  const normal = styles.style(theme.styles.canvas);
  const frameBorderStyle = styles.style(theme.styles.border);
  const langLabelStyle = styles.style(theme.styles.muted);
  const codeFillStyle = styles.style(theme.styles.codeBg);
  const chunks = splitMarkdownFences(source);
  const out: RenderedRow[] = [];
  let codeBlockIdx = 0;

  for (let c = 0; c < chunks.length; c += 1) {
    const chunk = chunks[c]!;
    if (c > 0) {
      out.push({ spans: [] });
    }
    if (chunk.kind === "prose") {
      const mdLines = md.lines(chunk.content, Math.max(8, width - 2));
      const linkStyle = styles.style(theme.tui.link);
      for (const row of markdownProseRows(mdLines, styles, normal, linkStyle)) out.push(row);
      continue;
    }

    const blockId = `${itemId}:code:${String(codeBlockIdx)}`;
    codeBlockIdx += 1;
    const langLabel = chunk.lang && chunk.lang.length > 0 ? chunk.lang : "code";
    const cardCols = Math.max(12, width - 2);
    const innerCols = Math.max(8, cardCols - 2);
    const codeTextCols = Math.max(4, innerCols - 3);
    const langPart = ` ${langLabel} `;
    const topDashCount = Math.max(1, innerCols - 1 - widthOf(langPart));

    // Top rounded border on canvasBg so corners are crisp with zero rectangular color bleed
    out.push({
      spans: [
        { text: "╭─", style: frameBorderStyle },
        { text: langPart, style: langLabelStyle },
        { text: `${"─".repeat(topDashCount)}╮`, style: frameBorderStyle },
      ],
      codeHeader: { id: blockId, lang: langLabel, code: chunk.content },
      card: true,
    });

    const codeLines = chunk.content.split("\n");
    for (const rawLine of codeLines) {
      const clean = sanitizeForDisplay(rawLine);
      const wrapped = clean.length === 0 ? [""] : wrap(clean, codeTextCols);
      for (const seg of wrapped) {
        const segW = widthOf(seg);
        const padRight = Math.max(1, innerCols - 2 - segW);
        out.push({
          spans: [
            { text: "│", style: frameBorderStyle },
            { text: "  ", style: codeFillStyle },
            ...highlightCodeLine(styles, theme, seg),
            { text: " ".repeat(padRight), style: codeFillStyle },
            { text: "│", style: frameBorderStyle },
          ],
          card: true,
        });
      }
    }

    // Bottom rounded border
    out.push({
      spans: [{ text: `╰${"─".repeat(innerCols)}╯`, style: frameBorderStyle }],
      card: true,
    });
  }
  return out;
}

function renderReasoningBlockRows(
  textValue: string,
  durationMs: number | undefined,
  width: number,
  violet: number,
  muted: number,
  itemId?: string,
): RenderedRow[] {
  const toggle: ToggleRowMeta | undefined =
    itemId === undefined ? undefined : { itemId, expanded: true, hint: "点击折叠" };
  const summary =
    durationMs !== undefined
      ? formatReasoningSummary(textValue, durationMs).replace(" · 已折叠", "")
      : "推理过程";
  const out: RenderedRow[] = [
    {
      spans: [
        { text: itemId === undefined ? " ◇ " : " ▾ ◇ ", style: violet },
        { text: summary, style: muted },
      ],
      ...(toggle === undefined ? {} : { toggle }),
    },
  ];
  const bodyWidth = Math.max(6, width - 4);
  const rawLines = sanitizeForDisplay(textValue).split("\n");
  for (const rawLine of rawLines) {
    const wrapped = rawLine.length === 0 ? [""] : wrap(rawLine, bodyWidth);
    for (const segment of wrapped) {
      out.push({
        spans: [
          { text: "   │ ", style: muted },
          { text: segment, style: muted },
        ],
      });
    }
  }
  return out;
}

function renderReasoningSummaryRow(
  textValue: string,
  durationMs: number | undefined,
  violet: number,
  muted: number,
  itemId?: string,
): RenderedRow {
  const toggle: ToggleRowMeta | undefined =
    itemId === undefined ? undefined : { itemId, expanded: false, hint: "点击展开" };
  return {
    spans: [
      { text: itemId === undefined ? " ◇ " : " ▸ ◇ ", style: violet },
      { text: formatReasoningSummary(textValue, durationMs), style: muted },
    ],
    ...(toggle === undefined ? {} : { toggle }),
  };
}

function isDenialText(textValue: string): boolean {
  const trimmed = textValue.trimStart();
  return DENIAL_TEXT_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function renderHistoryItemRows(
  styles: Styles,
  theme: RollChatTheme,
  md: ReturnType<typeof createMarkdown>,
  item: HistoryItem,
  width: number,
  thinkingDisplay: ChatThinkingDisplay,
  diffDisplay: DiffDisplayMode,
  toggled: boolean,
): RenderedRow[] {
  const accent = styles.style(theme.styles.accent);
  const violet = styles.style(theme.styles.violet);
  const muted = styles.style(theme.styles.muted);
  const success = styles.style(theme.styles.success);
  const warning = styles.style(theme.styles.warning);
  const destructive = styles.style(theme.styles.danger);
  const info = styles.style(theme.styles.accent);
  const normal = styles.style(theme.styles.canvas);
  const bg = theme.palette.canvasBg;

  const baseCollapseThinking = thinkingDisplay === "collapsed";
  const effectiveCollapseThinking = toggled ? !baseCollapseThinking : baseCollapseThinking;

  switch (item.kind) {
    case "banner": {
      return item.lines.map((bannerLine): RenderedRow => {
        const isLogoRow =
          bannerLine.spans.length === 1 &&
          bannerLine.spans[0]?.color !== undefined &&
          bannerLine.spans[0]?.dim !== true;
        const spans: Span[] = [{ text: " ", style: normal }];
        for (const span of bannerLine.spans) {
          const styleId = styles.style({
            ...(span.color && span.color.startsWith("#") ? { fg: span.color as HexColor } : {}),
            ...(span.dim
              ? theme.palette.mutedFg !== undefined
                ? { fg: theme.palette.mutedFg }
                : { dim: true }
              : {}),
            ...(bg === undefined ? {} : { bg }),
          });
          spans.push({ text: span.text, style: styleId });
        }
        return { spans, bannerLogo: isLogoRow };
      });
    }

    case "user": {
      const attachmentText =
        item.attachmentLabels !== undefined && item.attachmentLabels.length > 0
          ? `${GLYPHS.attach} ${item.attachmentLabels.join(" · ")}`
          : "";
      const combined =
        item.text.length > 0 && attachmentText.length > 0
          ? `${item.text}  ${attachmentText}`
          : item.text || attachmentText;
      const stripeStyle = styles.style(theme.styles.userStripe);
      const bodyStyle = styles.style(theme.styles.userBubble);
      const maxCardCols = Math.max(12, width - 2);
      const maxBodyCols = Math.max(6, maxCardCols - 6);
      const segments = wrap(sanitizeForDisplay(combined), maxBodyCols);
      const safeSegments = segments.length > 0 ? segments : [""];

      // In opaque themes, render a lush solid tinted block with seamless half-cell top/bottom
      // padding via `▄`/`▀` (zero inner hairline gap, zero outer bleed).
      if (theme.palette.opaque && theme.palette.canvasBg !== undefined) {
        const bubbleBg = theme.palette.userBubbleBg ?? theme.palette.surfaceBg!;
        const capStyle = styles.style({ fg: bubbleBg, bg: theme.palette.canvasBg });
        const widestSeg = safeSegments.reduce((acc, s) => Math.max(acc, widthOf(s)), 0);
        const bubbleCols = Math.min(maxCardCols, Math.max(widestSeg + 5, 18));
        const rows: RenderedRow[] = [
          {
            spans: [{ text: "▄".repeat(bubbleCols), style: capStyle }],
            card: true,
            itemId: item.id,
          },
        ];
        for (let i = 0; i < safeSegments.length; i += 1) {
          const seg = safeSegments[i]!;
          const prefixText = i === 0 ? " ▎ " : "   ";
          const padRight = Math.max(2, bubbleCols - 3 - widthOf(seg));
          rows.push({
            spans: [
              { text: prefixText, style: i === 0 ? stripeStyle : bodyStyle },
              { text: seg, style: bodyStyle },
              { text: " ".repeat(padRight), style: bodyStyle },
            ],
            card: true,
            itemId: item.id,
            fadeSpanIndex: 1,
          });
        }
        rows.push({
          spans: [{ text: "▀".repeat(bubbleCols), style: capStyle }],
          card: true,
          itemId: item.id,
        });
        return rows;
      }

      // Transparent `terminal` mode: crisp left accent bar without opaque block caps
      return safeSegments.map(
        (seg, i): RenderedRow => ({
          spans: [
            { text: i === 0 ? "▎ " : "  ", style: stripeStyle },
            { text: seg, style: bodyStyle },
          ],
          card: true,
          itemId: item.id,
          fadeSpanIndex: 1,
        }),
      );
    }

    case "assistant": {
      if (isDenialText(item.text)) {
        return wrapWithPrefix(item.text.trim(), width, " ⊘ ", muted, muted, "   ");
      }
      const segments = parseThinking(item.text);
      const out: RenderedRow[] = [];
      for (let i = 0; i < segments.length; i += 1) {
        const segment = segments[i]!;
        if (segment.thinking) {
          if (countReasoningChars(segment.text) === 0) {
            continue;
          }
          if (effectiveCollapseThinking) {
            out.push(renderReasoningSummaryRow(segment.text, undefined, violet, muted, item.id));
          } else {
            out.push(
              ...renderReasoningBlockRows(segment.text, undefined, width, violet, muted, item.id),
            );
          }
          continue;
        }
        out.push(...renderMarkdownRows(styles, theme, md, segment.text, width, `${item.id}:${i}`));
      }
      return out;
    }

    case "reasoning": {
      if (effectiveCollapseThinking) {
        return [renderReasoningSummaryRow(item.text, item.durationMs, violet, muted, item.id)];
      }
      return renderReasoningBlockRows(item.text, item.durationMs, width, violet, muted, item.id);
    }

    case "tool": {
      const icon = item.ok === undefined ? "? " : item.ok ? "✓ " : "✕ ";
      const iconStyle = item.ok === undefined ? warning : item.ok ? success : destructive;
      const hasDiff = item.diff !== undefined;
      const hasLongArgs = !hasDiff && item.args.length > 0 && item.args !== "{}";
      const expandArgs = hasLongArgs && toggled;
      const args = hasDiff ? "" : item.args;
      const toggleMeta: ToggleRowMeta | undefined =
        hasDiff || hasLongArgs
          ? {
              itemId: item.id,
              expanded: hasDiff
                ? toggled
                  ? !shouldExpandDiff(diffBodyLines(item.diff!).length, diffDisplay)
                  : shouldExpandDiff(diffBodyLines(item.diff!).length, diffDisplay)
                : expandArgs,
              hint: hasDiff ? "点击切换 diff" : expandArgs ? "点击收起参数" : "点击展开参数",
            }
          : undefined;
      const out: RenderedRow[] = [
        singleLineToolRow(
          "   ",
          icon,
          iconStyle,
          item.name,
          expandArgs ? "" : args,
          "",
          width,
          muted,
          accent,
          toggleMeta,
          { itemId: item.id, ok: item.ok !== false, iconSpanIndex: 1 },
        ),
      ];
      if (expandArgs) {
        for (const seg of wrap(sanitizeForDisplay(item.args), Math.max(8, width - 6))) {
          out.push({
            spans: [
              { text: "     │ ", style: muted },
              { text: seg, style: muted },
            ],
          });
        }
      }
      if (item.diff !== undefined) {
        const header = formatDiffHeader(item.diff);
        const allDiffLines = diffBodyLines(item.diff);
        const baseExpand = shouldExpandDiff(allDiffLines.length, diffDisplay);
        const expanded = toggled ? !baseExpand : baseExpand;
        const diffToggle: ToggleRowMeta = {
          itemId: item.id,
          expanded,
          hint: expanded ? "点击折叠 diff" : "点击展开 diff",
        };
        if (expanded) {
          out.push({
            spans: [{ text: `     ▾ ${header}`, style: info }],
            toggle: diffToggle,
          });
          for (const dLine of allDiffLines) {
            const lineStyle =
              dLine.kind === "add"
                ? success
                : dLine.kind === "del"
                  ? destructive
                  : dLine.kind === "hunk"
                    ? info
                    : muted;
            const sign = dLine.kind === "add" ? "+" : dLine.kind === "del" ? "-" : " ";
            out.push(...wrapWithPrefix(dLine.text, width, `     ${sign}`, lineStyle, lineStyle));
          }
        } else {
          out.push({
            spans: [
              { text: `     ▸ ${header}`, style: info },
              { text: " · 点击或 /diff 展开", style: muted },
            ],
            toggle: diffToggle,
          });
        }
      }
      return out;
    }

    case "denied":
      return [
        {
          spans: [
            { text: "   ⊘ ", style: muted },
            { text: `${item.name} ${item.label}`, style: muted },
          ],
        },
      ];

    case "cancelled": {
      const unexecuted = item.executionState === TOOL_CANCELLATION_EXECUTION_STATES.notExecuted;
      const label = unexecuted
        ? " 未执行"
        : item.executionState === TOOL_CANCELLATION_EXECUTION_STATES.outcomeUnknown
          ? " 结果待确认"
          : " 已中断";
      return [
        singleLineToolRow(
          "   ",
          "■ ",
          unexecuted ? muted : warning,
          item.name,
          item.args,
          label,
          width,
          muted,
          accent,
        ),
      ];
    }

    case "compaction":
      return wrapWithPrefix(item.notice, width, " ", muted, muted, " ");

    case "turn-cancelled": {
      const prefix = item.reason === "user" ? " ■ " : item.reason === "timeout" ? " ⚠ " : " ✕ ";
      const style =
        item.reason === "user" ? muted : item.reason === "timeout" ? warning : destructive;
      return wrapWithPrefix(item.text || item.reason, width, prefix, style, style, "   ");
    }

    case "notice": {
      const prefix = item.tone === "warning" ? ` ${GLYPHS.warning} ` : ` ${GLYPHS.info} `;
      const style = item.tone === "warning" ? warning : muted;
      return wrapWithPrefix(item.text, width, prefix, style, style, "   ");
    }

    case "error":
      return wrapWithPrefix(item.message, width, " ✕ ", destructive, destructive, "   ");
  }
}

function renderLiveRows(
  styles: Styles,
  theme: RollChatTheme,
  md: ReturnType<typeof createMarkdown>,
  live: LiveState,
  width: number,
  hasPrecedingHistory: boolean,
  frameTimeMs: number,
  reducedMotion: boolean,
  activeToolStartedAt?: ReadonlyMap<string, number>,
  nowMs?: number,
): RenderedRow[] {
  const out: RenderedRow[] = [];
  const muted = styles.style(theme.styles.muted);
  const accent = styles.style(theme.styles.accent);
  const violet = styles.style(theme.styles.violet);
  const palette = theme.palette;

  const pushSectionBreak = (): void => {
    if (out.length > 0 || hasPrecedingHistory) {
      out.push({ spans: [] });
    }
  };

  const reasoningPreview = reasoningTail(live.reasoningText);
  if (reasoningPreview.length > 0) {
    pushSectionBreak();
    out.push(...renderReasoningBlockRows(reasoningPreview, undefined, width, violet, muted));
  } else if (live.reasoningActive) {
    pushSectionBreak();
    out.push({
      spans: [],
      shimmer: { prefix: " ◇ ", prefixStyle: violet, label: "推理中…" },
    });
  }

  if (live.streamingText.length > 0) {
    pushSectionBreak();
    const source = live.thinkTagOpen ? `<think>${live.streamingText}` : live.streamingText;
    const segments = parseThinking(source);
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i]!;
      if (segment.thinking) {
        const preview = reasoningTail(segment.text);
        if (preview.length > 0) {
          out.push(...renderReasoningBlockRows(preview, undefined, width, violet, muted));
        }
      } else {
        out.push(
          ...renderMarkdownRows(styles, theme, md, segment.text, width, `live:${String(i)}`),
        );
      }
    }
    // Soft breathing cursor at end of streaming assistant reply
    const lastRow = out[out.length - 1];
    if (
      lastRow !== undefined &&
      lastRow.shimmer === undefined &&
      lastRow.codeHeader === undefined
    ) {
      const pulse = reducedMotion ? 1 : 0.45 + 0.55 * Math.cos((frameTimeMs / 700) * Math.PI * 2);
      const caretFg = mixHex(palette.shimmerFrom, palette.accentFg, pulse);
      const caretBg = lastRow.bg ?? palette.canvasBg;
      const caretSpan: Span = {
        text: "▍",
        style: styles.style({ fg: caretFg, ...(caretBg === undefined ? {} : { bg: caretBg }) }),
      };
      out[out.length - 1] = { ...lastRow, spans: [...lastRow.spans, caretSpan] };
    }
  }

  for (const tool of live.activeTools) {
    pushSectionBreak();
    const startedAt = activeToolStartedAt?.get(tool.toolCallId);
    const elapsedSec =
      startedAt !== undefined && nowMs !== undefined
        ? Math.floor(Math.max(0, nowMs - startedAt) / 1_000)
        : 0;
    const elapsedSuffix = elapsedSec >= 1 ? `  ${String(elapsedSec)}s` : undefined;
    const summaryArgs =
      tool.args.length > 0 && tool.args !== "{}"
        ? formatSemanticToolSummary(tool.name, tool.args)
        : "";
    const cleanArgs =
      summaryArgs.length > 0
        ? ` ${truncate(summaryArgs, Math.max(8, width - widthOf(tool.name) - 10 - (elapsedSuffix ? widthOf(elapsedSuffix) : 0)))}`
        : "";
    const pulse = reducedMotion ? 1 : 0.4 + 0.6 * Math.sin((frameTimeMs / 900) * Math.PI * 2);
    const pulseFg = mixHex(palette.accentFg, palette.strongFg ?? palette.shimmerTo, pulse);
    const pulsePrefixStyle = styles.style({
      fg: pulseFg,
      ...(palette.canvasBg === undefined ? {} : { bg: palette.canvasBg }),
      bold: pulse > 0.7,
    });
    out.push({
      spans: [],
      shimmer: {
        prefix: "   · ",
        prefixStyle: pulsePrefixStyle,
        label: `${tool.name}${cleanArgs}`,
        ...(elapsedSuffix === undefined ? {} : { suffix: elapsedSuffix }),
      },
    });
    if (tool.outputTail) {
      const tail = tool.outputTail
        .split("\n")
        .map((line) => line.trimEnd())
        .filter((line) => line.length > 0)
        .slice(-MAX_LIVE_TOOL_TAIL_LINES);
      const tailWidth = Math.max(8, width - 7);
      for (const row of tail) {
        for (const wrapped of wrap(sanitizeForDisplay(row), tailWidth)) {
          out.push({
            spans: [{ text: `       ${wrapped}`, style: muted }],
          });
        }
      }
    }
  }

  if (live.compacting) {
    pushSectionBreak();
    out.push({
      spans: [],
      shimmer: { prefix: " ✦ ", prefixStyle: accent, label: "正在压缩上下文…" },
    });
  }
  if (live.recovering) {
    pushSectionBreak();
    out.push({
      spans: [],
      shimmer: { prefix: " ✦ ", prefixStyle: accent, label: "正在恢复连接…" },
    });
  }

  return out;
}

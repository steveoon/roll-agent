import { TOOL_CANCELLATION_EXECUTION_STATES } from "@roll-agent/runtime";
import type { ChatThinkingDisplay } from "../../../config/schema.ts";
import { GLYPHS } from "../../utils/glyphs.ts";
import { sanitizeForDisplay } from "../../utils/tool-format.ts";
import { diffBodyLines, formatDiffHeader } from "../../utils/unified-diff.ts";
import { shouldExpandDiff, type DiffDisplayMode } from "../diff-display.ts";
import type { HistoryItem, LiveState } from "../state.ts";
import { countReasoningChars, formatReasoningSummary, reasoningTail } from "../reasoning-format.ts";
import { parseThinking } from "../thinking-parser.ts";
import {
  createMarkdown,
  drawLines,
  truncate,
  widthOf,
  type Frame,
  type Line,
  type Rect,
  type Span,
  type Styles,
  type Theme,
  wrap,
} from "./lib.ts";

const DENIAL_TEXT_PREFIXES = ["已取消执行", "策略拒绝执行"] as const;
const MAX_LIVE_TOOL_TAIL_LINES = 3;

interface CachedHistoryBlock {
  readonly item: HistoryItem;
  readonly width: number;
  readonly thinkingDisplay: ChatThinkingDisplay;
  readonly diffDisplay: DiffDisplayMode;
  readonly spacedTop: boolean;
  readonly lines: Line[];
}

export interface TranscriptMeasureResult {
  readonly noticeLines: Line[];
  readonly historyRows: number;
  readonly liveLines: Line[];
  readonly totalRows: number;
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
    previous.kind === "banner"
  );
}

/**
 * Windowed renderer for Roll Chat `HistoryItem[]` and `LiveState`.
 * Keeps short transcripts bottom-aligned right above the status bar and composer,
 * caches per-item layout independently of `createMarkdown`'s internal map,
 * and uses prefix-sum binary search to draw only rows intersecting the visible viewport.
 */
export class TranscriptView {
  private readonly cache = new Map<string, CachedHistoryBlock>();
  private markdown: ReturnType<typeof createMarkdown> | null = null;
  private stylesRef: Styles | null = null;
  private stylesGeneration = -1;
  private prefixHeights: number[] = [0];
  private cachedItemsRef: readonly HistoryItem[] | null = null;
  private cachedWidth = -1;
  private cachedThinking: ChatThinkingDisplay = "collapsed";
  private cachedDiff: DiffDisplayMode = "collapsed";

  private ensureMarkdown(frame: Frame): ReturnType<typeof createMarkdown> {
    const gen = frame.styles.generation();
    if (
      this.markdown === null ||
      this.stylesRef !== frame.styles ||
      this.stylesGeneration !== gen
    ) {
      this.markdown = createMarkdown(frame.styles, frame.theme);
      this.stylesRef = frame.styles;
      this.stylesGeneration = gen;
      this.cache.clear();
      this.cachedItemsRef = null;
    }
    return this.markdown;
  }

  private layoutItem(
    frame: Frame,
    md: ReturnType<typeof createMarkdown>,
    item: HistoryItem,
    previous: HistoryItem | undefined,
    width: number,
    thinkingDisplay: ChatThinkingDisplay,
    diffDisplay: DiffDisplayMode,
  ): Line[] {
    const spacedTop = shouldSpaceAbove(item, previous);
    const existing = this.cache.get(item.id);
    if (
      existing !== undefined &&
      existing.item === item &&
      existing.width === width &&
      existing.thinkingDisplay === thinkingDisplay &&
      existing.diffDisplay === diffDisplay &&
      existing.spacedTop === spacedTop
    ) {
      return existing.lines;
    }
    const body = renderHistoryItemLines(
      frame.styles,
      frame.theme,
      md,
      item,
      width,
      thinkingDisplay,
      diffDisplay,
    );
    const lines = spacedTop ? [[], ...body] : body;
    this.cache.set(item.id, { item, width, thinkingDisplay, diffDisplay, spacedTop, lines });
    return lines;
  }

  private ensurePrefix(
    frame: Frame,
    items: readonly HistoryItem[],
    width: number,
    thinkingDisplay: ChatThinkingDisplay,
    diffDisplay: DiffDisplayMode,
  ): number {
    const md = this.ensureMarkdown(frame);
    if (
      this.cachedItemsRef === items &&
      this.cachedWidth === width &&
      this.cachedThinking === thinkingDisplay &&
      this.cachedDiff === diffDisplay
    ) {
      return this.prefixHeights[this.prefixHeights.length - 1] ?? 0;
    }

    const prefix = new Array<number>(items.length + 1);
    prefix[0] = 0;
    let total = 0;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const previous = i > 0 ? items[i - 1] : undefined;
      const lines = this.layoutItem(frame, md, item, previous, width, thinkingDisplay, diffDisplay);
      total += lines.length;
      prefix[i + 1] = total;
    }
    this.prefixHeights = prefix;
    this.cachedItemsRef = items;
    this.cachedWidth = width;
    this.cachedThinking = thinkingDisplay;
    this.cachedDiff = diffDisplay;

    // Trim stale entries when switching sessions or clearing history.
    if (this.cache.size > items.length + 256) {
      const activeIds = new Set(items.map((item) => item.id));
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
    return this.prefixHeights[count] ?? 0;
  }

  measure(
    frame: Frame,
    items: readonly HistoryItem[],
    live: LiveState,
    width: number,
    options: {
      readonly thinkingDisplay: ChatThinkingDisplay;
      readonly diffDisplay: DiffDisplayMode;
      readonly historyNotice?: string | undefined;
    },
  ): TranscriptMeasureResult {
    const safeWidth = Math.max(8, width);
    const md = this.ensureMarkdown(frame);
    const noticeLines: Line[] = options.historyNotice
      ? [[{ text: ` ${options.historyNotice}`, style: frame.styles.style(frame.theme.muted) }], []]
      : [];
    const historyRows = this.ensurePrefix(
      frame,
      items,
      safeWidth,
      options.thinkingDisplay,
      options.diffDisplay,
    );
    const liveLines = renderLiveLines(
      frame.styles,
      frame.theme,
      md,
      live,
      safeWidth,
      items.length > 0,
    );
    return {
      noticeLines,
      historyRows,
      liveLines,
      totalRows: noticeLines.length + historyRows + liveLines.length,
    };
  }

  drawVisible(
    frame: Frame,
    rect: Rect,
    offset: number,
    items: readonly HistoryItem[],
    measured: TranscriptMeasureResult,
    options: {
      readonly thinkingDisplay: ChatThinkingDisplay;
      readonly diffDisplay: DiffDisplayMode;
    },
  ): void {
    if (rect.rows <= 0 || rect.columns <= 0) {
      return;
    }
    const safeWidth = Math.max(8, rect.columns);
    const md = this.ensureMarkdown(frame);
    const noticeCount = measured.noticeLines.length;
    const historyEnd = noticeCount + measured.historyRows;

    const startRow = Math.max(0, offset);
    const endRow = startRow + rect.rows;
    const visible: Line[] = [];

    if (startRow < noticeCount) {
      for (let r = startRow; r < Math.min(noticeCount, endRow); r += 1) {
        visible.push(measured.noticeLines[r] ?? []);
      }
    }

    if (
      endRow > noticeCount &&
      startRow < historyEnd &&
      items.length > 0 &&
      visible.length < rect.rows
    ) {
      const historyStartRow = Math.max(0, startRow - noticeCount);
      const historyEndRow = Math.min(measured.historyRows, endRow - noticeCount);
      let index = findBlockIndex(this.prefixHeights, historyStartRow);
      while (index < items.length && visible.length < rect.rows) {
        const blockStart = this.prefixHeights[index]!;
        const blockEnd = this.prefixHeights[index + 1]!;
        if (blockStart >= historyEndRow) {
          break;
        }
        const item = items[index]!;
        const previous = index > 0 ? items[index - 1] : undefined;
        const lines = this.layoutItem(
          frame,
          md,
          item,
          previous,
          safeWidth,
          options.thinkingDisplay,
          options.diffDisplay,
        );
        const sliceFrom = Math.max(0, historyStartRow - blockStart);
        const sliceTo = Math.min(lines.length, historyEndRow - blockStart);
        for (let r = sliceFrom; r < sliceTo && visible.length < rect.rows; r += 1) {
          visible.push(lines[r] ?? []);
        }
        if (blockEnd >= historyEndRow) {
          break;
        }
        index += 1;
      }
    }

    if (endRow > historyEnd && measured.liveLines.length > 0 && visible.length < rect.rows) {
      const liveStart = Math.max(0, startRow - historyEnd);
      const liveEnd = Math.min(measured.liveLines.length, endRow - historyEnd);
      for (let r = liveStart; r < liveEnd && visible.length < rect.rows; r += 1) {
        visible.push(measured.liveLines[r] ?? []);
      }
    }

    // Align short transcripts to the bottom, right above the status bar and input box.
    const topPad =
      offset === 0 && measured.totalRows < rect.rows ? rect.rows - measured.totalRows : 0;
    const targetRect: Rect =
      topPad > 0
        ? {
            x: rect.x,
            y: rect.y + topPad,
            columns: rect.columns,
            rows: rect.rows - topPad,
          }
        : rect;
    drawLines(frame, targetRect, visible, 0);
  }
}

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
): Line[] {
  const prefixWidth = widthOf(prefix);
  const bodyWidth = Math.max(4, width - prefixWidth);
  const segments = wrap(sanitizeForDisplay(value), bodyWidth);
  if (segments.length === 0) {
    return [[{ text: prefix, style: prefixStyle }]];
  }
  return segments.map(
    (segment, index): Line => [
      { text: index === 0 ? prefix : continuationPrefix, style: prefixStyle },
      { text: segment, style: bodyStyle },
    ],
  );
}

function toolLabelSpans(name: string, muted: number, cyan: number): Span[] {
  const dot = name.indexOf(".");
  if (dot < 0) {
    return [{ text: name, style: cyan }];
  }
  return [
    { text: name.slice(0, dot + 1), style: muted },
    { text: name.slice(dot + 1), style: cyan },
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
  cyan: number,
): Line {
  const spans: Span[] = [
    { text: indent, style: muted },
    { text: icon, style: iconStyle },
    ...toolLabelSpans(name, muted, cyan),
  ];
  const used = widthOf(indent) + widthOf(icon) + widthOf(name);
  const suffixWidth = suffix.length > 0 ? widthOf(suffix) : 0;
  const cleanArgs = args.length > 0 && args !== "{}" ? sanitizeForDisplay(args) : "";
  if (cleanArgs.length > 0) {
    const budget = width - used - suffixWidth - 1;
    if (budget >= 3) {
      spans.push({ text: ` ${truncate(cleanArgs, budget)}`, style: muted });
    }
  }
  if (suffix.length > 0) {
    spans.push({ text: suffix, style: muted });
  }
  return spans;
}

function renderReasoningBlockLines(
  textValue: string,
  width: number,
  magenta: number,
  muted: number,
): Line[] {
  const out: Line[] = [
    [
      { text: " ◇ ", style: magenta },
      { text: "推理过程", style: muted },
    ],
  ];
  const bodyWidth = Math.max(6, width - 3);
  const rawLines = sanitizeForDisplay(textValue).split("\n");
  for (const rawLine of rawLines) {
    const wrapped = rawLine.length === 0 ? [""] : wrap(rawLine, bodyWidth);
    for (const segment of wrapped) {
      out.push([
        { text: " │ ", style: muted },
        { text: segment, style: muted },
      ]);
    }
  }
  return out;
}

function renderReasoningSummaryLine(
  textValue: string,
  durationMs: number | undefined,
  magenta: number,
  muted: number,
): Line {
  return [
    { text: " ◇ ", style: magenta },
    { text: formatReasoningSummary(textValue, durationMs), style: muted },
  ];
}

function isDenialText(textValue: string): boolean {
  const trimmed = textValue.trimStart();
  return DENIAL_TEXT_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function renderHistoryItemLines(
  styles: Styles,
  theme: Theme,
  md: ReturnType<typeof createMarkdown>,
  item: HistoryItem,
  width: number,
  thinkingDisplay: ChatThinkingDisplay,
  diffDisplay: DiffDisplayMode,
): Line[] {
  const primary = styles.style(theme.primary);
  const cyan = styles.style({ fg: 6 });
  const magenta = styles.style({ fg: 5 });
  const muted = styles.style(theme.muted);
  const success = styles.style(theme.success);
  const warning = styles.style(theme.warning);
  const destructive = styles.style(theme.destructive);
  const info = styles.style(theme.info);
  const normal = styles.style({});
  const collapseThinking = thinkingDisplay === "collapsed";

  switch (item.kind) {
    case "banner": {
      return item.lines.map((bannerLine): Line => {
        const spans: Span[] = [{ text: " ", style: normal }];
        for (const span of bannerLine.spans) {
          const styleId = styles.style({
            ...(span.color && span.color.startsWith("#") ? { fg: span.color as `#${string}` } : {}),
            ...(span.dim ? { dim: true } : {}),
          });
          spans.push({ text: span.text, style: styleId });
        }
        return spans;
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
      return wrapWithPrefix(combined, width, " ▌ ", primary, cyan, "   ");
    }

    case "assistant": {
      if (isDenialText(item.text)) {
        return wrapWithPrefix(item.text.trim(), width, " ⊘ ", muted, muted, "   ");
      }
      const segments = parseThinking(item.text);
      const out: Line[] = [];
      for (const segment of segments) {
        if (segment.thinking) {
          if (countReasoningChars(segment.text) === 0) {
            continue;
          }
          if (collapseThinking) {
            out.push(renderReasoningSummaryLine(segment.text, undefined, magenta, muted));
          } else {
            out.push(...renderReasoningBlockLines(segment.text, width, magenta, muted));
          }
          continue;
        }
        const mdLines = md.lines(segment.text, Math.max(8, width - 2));
        for (const row of mdLines) {
          out.push([{ text: " ", style: normal }, ...row]);
        }
      }
      return out;
    }

    case "reasoning": {
      if (collapseThinking) {
        return [renderReasoningSummaryLine(item.text, item.durationMs, magenta, muted)];
      }
      return renderReasoningBlockLines(item.text, width, magenta, muted);
    }

    case "tool": {
      const icon = item.ok === undefined ? "? " : item.ok ? "✓ " : "✗ ";
      const iconStyle = item.ok === undefined ? warning : item.ok ? success : destructive;
      const args = item.diff === undefined ? item.args : "";
      const out: Line[] = [
        singleLineToolRow("   ", icon, iconStyle, item.name, args, "", width, muted, cyan),
      ];
      if (item.diff !== undefined) {
        const header = formatDiffHeader(item.diff);
        const allDiffLines = diffBodyLines(item.diff);
        if (shouldExpandDiff(allDiffLines.length, diffDisplay)) {
          out.push([{ text: `     ${header}`, style: info }]);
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
          out.push([
            { text: `     ${header}`, style: info },
            { text: " · /diff 展开", style: muted },
          ]);
        }
      }
      return out;
    }

    case "denied":
      return [
        [
          { text: "   ⊘ ", style: muted },
          { text: `${item.name} ${item.label}`, style: muted },
        ],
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
          cyan,
        ),
      ];
    }

    case "compaction":
      return wrapWithPrefix(item.notice, width, " ", muted, muted, " ");

    case "turn-cancelled": {
      const prefix = item.reason === "user" ? " ■ " : item.reason === "timeout" ? " ⚠ " : " ✗ ";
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
      return wrapWithPrefix(item.message, width, " ✗ ", destructive, destructive, "   ");
  }
}

function renderLiveLines(
  styles: Styles,
  theme: Theme,
  md: ReturnType<typeof createMarkdown>,
  live: LiveState,
  width: number,
  hasPrecedingHistory: boolean,
): Line[] {
  const out: Line[] = [];
  const muted = styles.style(theme.muted);
  const cyan = styles.style({ fg: 6 });
  const magenta = styles.style({ fg: 5 });
  const info = styles.style(theme.info);
  const normal = styles.style({});

  const pushSectionBreak = (): void => {
    if (out.length > 0 || hasPrecedingHistory) {
      out.push([]);
    }
  };

  const reasoningPreview = reasoningTail(live.reasoningText);
  if (reasoningPreview.length > 0) {
    pushSectionBreak();
    out.push(...renderReasoningBlockLines(reasoningPreview, width, magenta, muted));
  } else if (live.reasoningActive) {
    // OpenAI Responses models (e.g. GPT-6.1) can stay in reasoning before emitting summary text.
    pushSectionBreak();
    out.push([
      { text: " ◇ ", style: magenta },
      { text: "推理中…", style: muted },
    ]);
  }

  if (live.streamingText.length > 0) {
    pushSectionBreak();
    const source = live.thinkTagOpen ? `<think>${live.streamingText}` : live.streamingText;
    const segments = parseThinking(source);
    for (const segment of segments) {
      if (segment.thinking) {
        const preview = reasoningTail(segment.text);
        if (preview.length > 0) {
          out.push(...renderReasoningBlockLines(preview, width, magenta, muted));
        }
      } else {
        const mdLines = md.lines(segment.text, Math.max(8, width - 2));
        for (const row of mdLines) {
          out.push([{ text: " ", style: normal }, ...row]);
        }
      }
    }
  }

  for (const tool of live.activeTools) {
    pushSectionBreak();
    out.push(singleLineToolRow("   ", "· ", cyan, tool.name, tool.args, "", width, muted, cyan));
    if (tool.outputTail) {
      const tail = tool.outputTail
        .split("\n")
        .map((line) => line.trimEnd())
        .filter((line) => line.length > 0)
        .slice(-MAX_LIVE_TOOL_TAIL_LINES);
      const tailWidth = Math.max(8, width - 7);
      for (const row of tail) {
        for (const wrapped of wrap(sanitizeForDisplay(row), tailWidth)) {
          out.push([{ text: `       ${wrapped}`, style: muted }]);
        }
      }
    }
  }

  if (live.compacting) {
    pushSectionBreak();
    out.push([{ text: " · 正在压缩上下文…", style: info }]);
  }
  if (live.recovering) {
    pushSectionBreak();
    out.push([{ text: " · 正在恢复连接…", style: info }]);
  }

  return out;
}

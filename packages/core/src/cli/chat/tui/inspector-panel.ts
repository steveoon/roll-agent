import { computeUsageParts, formatTokens } from "../../utils/token-format.ts";
import { sanitizeForDisplay } from "../../utils/tool-format.ts";
import type { BannerInfo } from "../banner.ts";
import type { HistoryItem, StatusState } from "../state.ts";
import type { HitRegionRegistry } from "./interactive-regions.ts";
import { fill, text, truncate, widthOf, wrap, type Frame, type Rect } from "./lib.ts";
import { drawSemanticMeter } from "./motion.ts";
import type { PendingApprovalBadge } from "./status-bar.ts";
import { mixHex, type RollChatTheme } from "./theme.ts";

export const INSPECTOR_WIDE_BREAKPOINT = 120;
export const INSPECTOR_MIN_WIDTH = 28;
export const INSPECTOR_DEFAULT_WIDTH = 34;
export const INSPECTOR_MAX_WIDTH = 50;

export interface PromptOutlineEntry {
  readonly index: number;
  readonly id: string;
  readonly preview: string;
}

export interface InspectorRenderResult {
  readonly outlineRect: Rect | null;
  readonly outlineTotal: number;
  readonly outlineVisible: number;
  readonly outlineMaxOffset: number;
}

export interface InspectorRenderOptions {
  readonly theme: RollChatTheme;
  readonly status: StatusState;
  readonly history: readonly HistoryItem[];
  readonly banner?: BannerInfo | undefined;
  readonly approvals: PendingApprovalBadge;
  readonly smoothedContextRatio: number;
  readonly smoothedUsedTokens?: number | undefined;
  /** Currently active user prompt id matching the transcript viewport position. */
  readonly activePromptId?: string | undefined;
  /** Controlled top item offset when user scrolls the prompt outline independently. */
  readonly outlineOffset?: number | undefined;
  /** Whether older SQLite history pages can be loaded above the current prompt list. */
  readonly hasMoreHistory?: boolean | undefined;
  readonly loadingOlderHistory?: boolean | undefined;
  readonly borderHovered: boolean;
  readonly draggingBorder: boolean;
  /** Symmetrical bottom breathing rows matching the main workspace hint bar offset. */
  readonly bottomPadRows?: number | undefined;
  readonly regions?: HitRegionRegistry | undefined;
  readonly onClose: () => void;
  readonly onCycleTheme: () => void;
  readonly onJumpToItem?: ((itemId: string) => void) | undefined;
  readonly onLoadOlderHistory?: (() => void) | undefined;
  readonly onOpenApprovals?: (() => void) | undefined;
  readonly onOpenSchedule?: (() => void) | undefined;
  readonly onOpenModels?: (() => void) | undefined;
}

export function collectPromptOutline(
  history: readonly HistoryItem[],
): readonly PromptOutlineEntry[] {
  const entries: PromptOutlineEntry[] = [];
  let index = 0;
  for (const item of history) {
    if (item.kind !== "user") continue;
    index += 1;
    const cleaned = sanitizeForDisplay(item.text).replace(/\s+/g, " ").trim();
    entries.push({
      index,
      id: item.id,
      preview: cleaned.length > 0 ? cleaned : "[图片]",
    });
  }
  return entries;
}

interface BottomActionRow {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly onClick?: (() => void) | undefined;
  readonly accentFg?: `#${string}` | undefined;
}

/**
 * Right-hand modern GUI Inspector drawer with balanced three-zone layout:
 * 1. Top compact Context meter & token summary
 * 2. Flexible middle Prompt Outline ("对话脉络") with active-turn highlight, click-to-jump,
 *    and independent wheel scrolling
 * 3. Bottom-anchored quick controls & resize/collapse footer flush with the main hint bar
 */
export function drawInspectorPanel(
  frame: Frame,
  rect: Rect,
  options: InspectorRenderOptions,
): InspectorRenderResult {
  const emptyResult: InspectorRenderResult = {
    outlineRect: null,
    outlineTotal: 0,
    outlineVisible: 0,
    outlineMaxOffset: 0,
  };
  if (rect.columns < 12 || rect.rows < 8) {
    return emptyResult;
  }

  const { theme, status, history, regions } = options;
  const { palette } = theme;
  const sBg = palette.surfaceBg;
  const hBg = palette.hoverBg;

  fill(frame.cells, rect, frame.styles.style(theme.styles.surface));

  // Draggable left separator border
  const borderGlyph = options.draggingBorder || options.borderHovered ? "┃" : "│";
  const quietBorderFg =
    palette.borderFg !== undefined && sBg !== undefined
      ? mixHex(sBg, palette.borderFg, 0.72)
      : palette.borderFg;
  const quietRuleStyle =
    quietBorderFg === undefined
      ? theme.styles.borderOnSurface
      : { fg: quietBorderFg, ...(sBg === undefined ? {} : { bg: sBg }) };
  const borderStyle =
    options.draggingBorder || options.borderHovered
      ? theme.styles.focusBorderOnSurface
      : quietRuleStyle;
  for (let row = 0; row < rect.rows; row += 1) {
    text(frame, rect.x, rect.y + row, borderGlyph, borderStyle, rect);
  }

  // Generous horizontal padding and symmetrical bottom safe margin (keeping background & rule full-bleed)
  const padLeft = rect.columns >= 28 ? 3 : 2;
  const padRight = rect.columns >= 28 ? 2 : 1;
  const padBottom = Math.max(0, Math.min(2, options.bottomPadRows ?? 0));
  const inner: Rect = {
    x: rect.x + padLeft,
    y: rect.y,
    columns: Math.max(6, rect.columns - padLeft - padRight),
    rows: Math.max(1, rect.rows - padBottom),
  };
  const maxY = inner.y + inner.rows;

  const drawSoftRule = (rowY: number): void => {
    if (rowY < inner.y || rowY >= maxY) return;
    text(frame, inner.x, rowY, "─".repeat(inner.columns), quietRuleStyle, inner);
  };

  // --- Bottom-anchored Quick Controls (measured upfront so middle Prompt Outline fills the rest) ---
  const bottomActions: BottomActionRow[] = [
    {
      id: "inspector:model",
      label: "模型",
      value: `${truncate(status.model, Math.max(10, inner.columns - 8))} ▸`,
      onClick: options.onOpenModels,
      accentFg: palette.violetFg,
    },
    {
      id: "inspector:theme",
      label: "主题",
      value: `${theme.label} ↻`,
      onClick: options.onCycleTheme,
      accentFg: palette.accentFg,
    },
  ];
  if (options.banner !== undefined) {
    // Deliberately capitalized & spaced differently from `"N agents"` to keep benchmark sentinel unique.
    bottomActions.push({
      id: "inspector:env",
      label: "能力",
      value: `${String(options.banner.agentCount)} Agents · ${String(options.banner.skillCount)} Skills`,
    });
  }
  if (options.onOpenApprovals !== undefined) {
    const pending = options.approvals.pendingCount + options.approvals.uncertainCount;
    bottomActions.push({
      id: "inspector:approvals",
      label: "待审批",
      value: pending > 0 ? `${String(pending)} 项 ▸` : "查看 ▸",
      onClick: options.onOpenApprovals,
      accentFg: pending > 0 ? palette.warningFg : undefined,
    });
  }
  if (options.onOpenSchedule !== undefined) {
    bottomActions.push({
      id: "inspector:schedule",
      label: "定时任务",
      value: "打开 ▸",
      onClick: options.onOpenSchedule,
    });
  }

  const showFooterHint = inner.rows >= 14;
  // Rule (1) + gap (1) + title (1) + rows + gap (1) + footerHint (1)
  const bottomSectionHeight =
    inner.rows >= 22
      ? 1 + 1 + 1 + bottomActions.length + (showFooterHint ? 2 : 0)
      : showFooterHint
        ? 1 + bottomActions.length + 2
        : bottomActions.length + 1;
  const bottomStartY = Math.max(inner.y + 8, maxY - bottomSectionHeight);

  // --- Zone 1: Drawer Header + Context Window ---
  let y = inner.rows >= 16 ? inner.y + 1 : inner.y;

  if (y < bottomStartY) {
    text(
      frame,
      inner.x,
      y,
      truncate("▦ 会话概览", Math.max(4, inner.columns - 4)),
      theme.styles.surfaceStrong,
      inner,
    );
    const closeLabel = " × ";
    const closeW = widthOf(closeLabel);
    const closeRect: Rect = {
      x: inner.x + inner.columns - closeW,
      y,
      columns: closeW,
      rows: 1,
    };
    const closeHovered =
      regions !== undefined
        ? regions.register("inspector:close", closeRect, options.onClose)
        : false;
    text(
      frame,
      closeRect.x,
      closeRect.y,
      closeLabel,
      closeHovered ? theme.styles.pillDanger : theme.styles.surfaceMuted,
      closeRect,
    );
    y += 2;
  }

  const parts = computeUsageParts(
    status.turnUsage,
    status.sessionUsage,
    status.contextWindow,
    status.contextInputTokens,
  );
  const prompts = collectPromptOutline(history);
  const hasConversation = prompts.length > 0 || history.some((item) => item.kind === "assistant");

  if (y + 2 < bottomStartY) {
    const hasUsed =
      parts.usedTokens !== undefined &&
      parts.contextWindow !== undefined &&
      parts.contextWindow > 0;
    const pct = hasUsed
      ? Math.round(Math.max(0, Math.min(1, options.smoothedContextRatio)) * 100)
      : undefined;
    const rightMeta =
      pct !== undefined
        ? `${String(pct)}%`
        : status.contextWindow !== undefined && status.contextWindow > 0
          ? formatTokens(status.contextWindow)
          : "";

    text(frame, inner.x, y, "上下文", theme.styles.surfaceMuted, inner);
    if (rightMeta.length > 0) {
      text(
        frame,
        inner.x + inner.columns - widthOf(rightMeta),
        y,
        rightMeta,
        pct !== undefined ? theme.styles.surfaceStrong : theme.styles.surfaceMuted,
        inner,
      );
    }
    y += 1;

    if (hasUsed && y < bottomStartY) {
      drawSemanticMeter(
        frame,
        { x: inner.x, y, columns: inner.columns, rows: 1 },
        options.smoothedContextRatio,
        { theme, bg: sBg },
      );
      y += 1;
      if (y < bottomStartY) {
        const used = Math.round(options.smoothedUsedTokens ?? parts.usedTokens ?? 0);
        const leftStat = `${formatTokens(used)} / ${formatTokens(parts.contextWindow!)}`;
        const tps =
          status.outputTokensPerSecond !== undefined && status.outputTokensPerSecond > 0
            ? `${status.outputTokensPerSecond >= 10 ? String(Math.round(status.outputTokensPerSecond)) : status.outputTokensPerSecond.toFixed(1)} t/s`
            : "";
        text(
          frame,
          inner.x,
          y,
          truncate(leftStat, Math.max(4, inner.columns - (tps ? widthOf(tps) + 1 : 0))),
          theme.styles.surfaceMuted,
          inner,
        );
        if (tps.length > 0) {
          text(
            frame,
            inner.x + inner.columns - widthOf(tps),
            y,
            tps,
            theme.styles.surfaceMuted,
            inner,
          );
        }
        y += 1;
      }
    } else if (y < bottomStartY) {
      const idleCtxText =
        status.contextWindow !== undefined && status.contextWindow > 0
          ? hasConversation
            ? "本轮发送后统计"
            : "已就绪"
          : parts.sessionTokens !== undefined
            ? `累计 ${formatTokens(parts.sessionTokens)}`
            : "已就绪";
      text(
        frame,
        inner.x,
        y,
        truncate(idleCtxText, inner.columns),
        theme.styles.surfaceMuted,
        inner,
      );
      y += 1;
    }

    // Generous divider between Context zone and Prompt Outline zone
    y += 1;
    if (y + 3 < bottomStartY) {
      drawSoftRule(y);
      y += 2;
    }
  }

  // --- Zone 2: Flexible Prompt Outline ("对话脉络") ---
  let outlineRect: Rect | null = null;
  let outlineVisible = 0;
  let outlineMaxOffset = 0;

  if (y + 2 < bottomStartY) {
    const activeIdx =
      options.activePromptId !== undefined
        ? prompts.findIndex((entry) => entry.id === options.activePromptId)
        : prompts.length - 1;
    const countBadge =
      prompts.length === 0
        ? ""
        : activeIdx >= 0
          ? `${String(activeIdx + 1)}/${String(prompts.length)}`
          : `${String(prompts.length)} 次提问`;
    text(frame, inner.x, y, "对话脉络", theme.styles.surfaceStrong, inner);
    if (countBadge.length > 0) {
      text(
        frame,
        inner.x + inner.columns - widthOf(countBadge),
        y,
        countBadge,
        theme.styles.surfaceMuted,
        inner,
      );
    }
    y += 1;

    // Subtle spacing below title when height allows
    if (y + 4 < bottomStartY) {
      y += 1;
    }

    // Optional "load older history" trigger at the top of the outline (matching desktop UX)
    if (options.hasMoreHistory === true && y + 2 < bottomStartY) {
      const loadLabel =
        options.loadingOlderHistory === true ? "正在加载更早对话…" : "↑ 加载更早的对话";
      const loadRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
      const loadHovered =
        regions !== undefined &&
        options.onLoadOlderHistory !== undefined &&
        !options.loadingOlderHistory
          ? regions.register("inspector:load-older", loadRect, options.onLoadOlderHistory)
          : false;
      if (loadHovered && hBg !== undefined) {
        fill(frame.cells, loadRect, frame.styles.style({ bg: hBg }));
      }
      text(
        frame,
        inner.x,
        y,
        truncate(loadLabel, inner.columns),
        loadHovered ? theme.styles.pillAccent : theme.styles.surfaceAccent,
        loadRect,
      );
      y += 2;
    }

    const listAvailRows = Math.max(0, bottomStartY - y - 1);
    if (listAvailRows >= 1) {
      outlineRect = { x: inner.x, y, columns: inner.columns, rows: listAvailRows };

      if (prompts.length === 0) {
        text(
          frame,
          inner.x,
          y,
          truncate("发送消息后生成对话脉络", inner.columns),
          theme.styles.surfaceMuted,
          outlineRect,
        );
      } else {
        // Dynamic per-prompt card height (1 row for single-line prompts, 2 rows when wrapped)
        // with a uniform, tight 1-row gap between every prompt entry.
        const allowTwoLines = listAvailRows >= 6;
        const numWidth = Math.max(2, String(prompts.length).length);
        const textIndent = 2 + numWidth + 1; // "▌ " + num + " "
        const textCols = Math.max(4, inner.columns - textIndent - 1);

        const laidOut = prompts.map((entry) => {
          const wrapped = wrap(entry.preview, textCols);
          const line1 = wrapped[0] ?? entry.preview;
          const line2 =
            allowTwoLines && wrapped.length > 1
              ? wrapped.length > 2
                ? truncate(`${wrapped[1]!} ${wrapped[2]!}`, textCols)
                : wrapped[1]!
              : "";
          return {
            entry,
            line1,
            line2,
            cardRows: line2.length > 0 ? 2 : 1,
          };
        });

        const fitCountFrom = (start: number): number => {
          let used = 0;
          let count = 0;
          for (let i = start; i < laidOut.length; i += 1) {
            const needed = laidOut[i]!.cardRows + (count > 0 ? 1 : 0);
            if (used + needed > listAvailRows) break;
            used += needed;
            count += 1;
          }
          return Math.max(1, count);
        };

        // Compute the largest start index that still fills the bottom of the list cleanly
        let maxStart = laidOut.length - 1;
        let tailRows = 0;
        for (let i = laidOut.length - 1; i >= 0; i -= 1) {
          const needed = laidOut[i]!.cardRows + (i < laidOut.length - 1 ? 1 : 0);
          if (tailRows + needed > listAvailRows) {
            break;
          }
          tailRows += needed;
          maxStart = i;
        }
        outlineMaxOffset = Math.max(0, maxStart);

        // Keep the active prompt comfortably in view by default
        let defaultStart = outlineMaxOffset;
        if (activeIdx >= 0 && activeIdx < defaultStart) {
          defaultStart = activeIdx;
        } else if (activeIdx >= 0) {
          while (
            defaultStart < activeIdx &&
            defaultStart + fitCountFrom(defaultStart) <= activeIdx
          ) {
            defaultStart += 1;
          }
        }
        const startIdx = Math.max(
          0,
          Math.min(outlineMaxOffset, options.outlineOffset ?? defaultStart),
        );
        outlineVisible = fitCountFrom(startIdx);

        let curY = y;
        for (let i = startIdx; i < laidOut.length; i += 1) {
          const item = laidOut[i]!;
          if (curY + item.cardRows > y + listAvailRows) break;
          const entry = item.entry;
          const cardRect: Rect = {
            x: inner.x,
            y: curY,
            columns: inner.columns,
            rows: item.cardRows,
          };
          const isActive = i === activeIdx;
          const hovered =
            regions !== undefined && options.onJumpToItem !== undefined
              ? regions.register(`inspector:prompt:${entry.id}`, cardRect, () => {
                  options.onJumpToItem?.(entry.id);
                })
              : false;
          const highlighted = isActive || hovered;
          if (highlighted && hBg !== undefined) {
            fill(frame.cells, cardRect, frame.styles.style({ bg: hBg }));
          }
          const cardBg = highlighted ? hBg : sBg;
          const numText = String(entry.index).padStart(numWidth, " ");

          const stripeStyle = isActive
            ? { fg: palette.accentFg, ...(cardBg === undefined ? {} : { bg: cardBg }), bold: true }
            : hovered
              ? {
                  fg: palette.secondaryFg ?? palette.mutedFg!,
                  ...(cardBg === undefined ? {} : { bg: cardBg }),
                }
              : theme.styles.surfaceMuted;
          const numStyle = highlighted
            ? {
                fg: palette.accentFg,
                ...(cardBg === undefined ? {} : { bg: cardBg }),
                bold: isActive,
              }
            : theme.styles.surfaceMuted;
          const bodyStyle = highlighted ? theme.styles.hoverStrong : theme.styles.surface;
          const bodySubStyle = highlighted ? theme.styles.hover : theme.styles.surfaceMuted;

          text(frame, inner.x, curY, isActive ? "▌ " : "  ", stripeStyle, cardRect);
          text(frame, inner.x + 2, curY, numText, numStyle, cardRect);
          text(
            frame,
            inner.x + textIndent,
            curY,
            truncate(item.line1, textCols),
            bodyStyle,
            cardRect,
          );

          if (item.cardRows >= 2) {
            if (isActive) {
              text(frame, inner.x, curY + 1, "▌ ", stripeStyle, cardRect);
            }
            text(
              frame,
              inner.x + textIndent,
              curY + 1,
              truncate(item.line2, textCols),
              bodySubStyle,
              cardRect,
            );
          }

          curY += item.cardRows + 1;
        }
      }
    }
  }

  // --- Zone 3: Bottom-anchored Quick Controls + Footer Hint ---
  let by = bottomStartY;
  if (by < maxY - 2) {
    drawSoftRule(by);
    by += inner.rows >= 22 ? 2 : 1;
  }
  if (inner.rows >= 22 && by < maxY - 2) {
    text(frame, inner.x, by, "快捷操作", theme.styles.surfaceMuted, inner);
    by += 1;
  }

  const footerLimitY = showFooterHint ? maxY - 2 : maxY;
  for (const action of bottomActions) {
    if (by >= footerLimitY) break;
    const rowRect: Rect = { x: inner.x, y: by, columns: inner.columns, rows: 1 };
    const hovered =
      regions !== undefined && action.onClick !== undefined
        ? regions.register(action.id, rowRect, action.onClick)
        : false;
    if (hovered && hBg !== undefined) {
      fill(frame.cells, rowRect, frame.styles.style({ bg: hBg }));
    }
    const rowBg = hovered ? hBg : sBg;
    const labelStyle = hovered ? theme.styles.hoverStrong : theme.styles.surfaceMuted;
    const nextX = text(frame, inner.x, by, action.label, labelStyle, rowRect);
    const valText = truncate(action.value, Math.max(2, inner.x + inner.columns - nextX - 1));
    const valX = Math.max(nextX + 1, inner.x + inner.columns - widthOf(valText));
    text(
      frame,
      valX,
      by,
      valText,
      {
        ...(action.accentFg !== undefined
          ? { fg: action.accentFg }
          : palette.textFg !== undefined
            ? { fg: palette.textFg }
            : {}),
        ...(rowBg === undefined ? {} : { bg: rowBg }),
        ...(hovered ? { bold: true } : {}),
      },
      rowRect,
    );
    by += 1;
  }

  if (showFooterHint && maxY - 1 >= inner.y + 4) {
    text(
      frame,
      inner.x,
      maxY - 1,
      truncate("拖拽左缘调宽 · Ctrl+\\ 收起", inner.columns),
      theme.styles.surfaceMuted,
      inner,
    );
  }

  return {
    outlineRect,
    outlineTotal: prompts.length,
    outlineVisible,
    outlineMaxOffset,
  };
}

import { sanitizeForDisplay } from "../../utils/tool-format.ts";
import { formatDiffHeader, formatDiffStats } from "../../utils/unified-diff.ts";
import type { PendingConfirm } from "../state.ts";
import {
  center,
  Dialog,
  fill,
  Listbox,
  ScrollArea,
  text,
  widthOf,
  wrap,
  type Frame,
  type Key,
  type Rect,
} from "./lib.ts";
import { drawSemanticMeter } from "./motion.ts";
import {
  dimBackdrop,
  normalizeRegionStyles,
  resolveRollChatTheme,
  type RollChatTheme,
} from "./theme.ts";

function reviewText(request: PendingConfirm): string {
  const { explanation, args, diff, fullDiff } = request;
  const parts = explanation ? [explanation] : [];
  if (diff) {
    // Only the inline preview may be truncated. Prefer Runtime's immutable review snapshot.
    parts.push(
      fullDiff === undefined ? formatDiffHeader(diff) : `${diff.path}  ${formatDiffStats(diff)}`,
    );
  }
  const review = fullDiff ?? diff?.unified;
  if (review !== undefined) {
    parts.push(review);
  } else if (args && args !== "{}") {
    parts.push(`参数：${args}`);
  }
  return sanitizeForDisplay(parts.join("\n"));
}

/** Keep the selection and scroll position local to one request, even for back-to-back tools. */
export class ConfirmDialog {
  readonly request: PendingConfirm;
  private highlighted = "no";
  private offset = 0;
  private columns = 0;
  private lines: string[] = [];
  private initialRemainingMs: number | undefined;

  constructor(request: PendingConfirm) {
    this.request = request;
  }

  render(
    frame: Frame,
    deadlineMs: number | undefined,
    choose: (value: string) => void,
    toggleAutoMode: () => void,
    theme?: RollChatTheme,
  ): void {
    const activeTheme = theme ?? resolveRollChatTheme("dark");
    dimBackdrop(frame, activeTheme);

    const { prompt, sessionGrantLabel } = this.request;
    const nowMs = Date.now();
    const remainingMs = deadlineMs === undefined ? undefined : Math.max(0, deadlineMs - nowMs);
    if (remainingMs !== undefined && this.initialRemainingMs === undefined) {
      this.initialRemainingMs = Math.max(1_000, remainingMs);
    }
    const remaining =
      remainingMs === undefined ? "" : ` (${String(Math.ceil(remainingMs / 1000))}s)`;
    const columns = Math.min(96, frame.rect.columns, Math.max(36, frame.rect.columns - 6));
    if (this.columns !== columns) {
      this.columns = columns;
      // Border, padding and one column for the scrollbar.
      this.lines = wrap(reviewText(this.request), columns - 5);
    }
    const sessionLabel = sessionGrantLabel ? `${sessionGrantLabel} (a)` : "";
    const showGrant =
      sessionLabel.length > 0 && widthOf(sessionLabel) <= columns - 6 && frame.rect.rows >= 6;
    if (!showGrant && this.highlighted === "session") this.highlighted = "no";
    const items = [
      { value: "yes", label: "✓ 允许本次执行 (y)" },
      ...(showGrant ? [{ value: "session", label: `⚡ ${sessionLabel}` }] : []),
      { value: "no", label: "✕ 拒绝执行 (n / Esc)" },
    ];
    const meterRows = remainingMs !== undefined ? 2 : 0;
    const rows = Math.min(
      Math.max(10, frame.rect.rows - 4),
      this.lines.length + items.length + meterRows + 5,
    );
    const box = center(frame.rect, columns, rows);
    let scrollDetails: ((key: Key) => boolean) | undefined;
    let navigate: ((key: Key) => boolean) | undefined;

    Dialog.Root(
      frame,
      {
        id: "chat-confirm-dialog",
        label: prompt,
        open: true,
        title: prompt + remaining,
        style: activeTheme.styles.focusBorderOnBackdrop,
        keys: (key) => {
          if (
            key.name === "pageup" ||
            key.name === "pagedown" ||
            key.name === "home" ||
            key.name === "end"
          ) {
            // Even at a boundary, never pass a paging key through to the choice list.
            scrollDetails?.(key);
            return true;
          }
          if (key.name === "left" || key.name === "right") {
            return navigate?.({ ...key, name: key.name === "left" ? "up" : "down" }) ?? false;
          }
          if (key.name === "tab" && key.shift && key.alone) {
            toggleAutoMode();
            return true;
          }
          // Like Enter in Listbox, a shortcut must be a keystroke of its own.
          if (key.name !== "char" || key.alt || !key.alone) return false;
          const ch = key.text.toLowerCase();
          if (key.ctrl && ch === "c") choose("no");
          else if (key.ctrl) return false;
          else if (ch === "y") choose("yes");
          else if (ch === "n") choose("no");
          else if (ch === "a" && showGrant) choose("session");
          else return false;
          return true;
        },
        onOpenChange: (open) => {
          if (!open) choose("no");
        },
      },
      (dialog) => {
        Dialog.Content(dialog, box, ({ rect }) => {
          fill(frame.cells, rect, frame.styles.style(activeTheme.styles.overlay));
          const padX = rect.columns >= 44 ? 2 : 1;
          const x = rect.x + padX;
          const width = Math.max(1, rect.columns - padX * 2);
          let topY = rect.rows >= items.length + 5 ? rect.y + 1 : rect.y;
          if (
            remainingMs !== undefined &&
            this.initialRemainingMs !== undefined &&
            rect.rows > items.length + 3
          ) {
            const leftRatio = Math.max(0, Math.min(1, remainingMs / this.initialRemainingMs));
            const meterRect: Rect = { x, y: topY, columns: width, rows: 1 };
            drawSemanticMeter(frame, meterRect, leftRatio, {
              theme: activeTheme,
              bg: activeTheme.palette.overlayBg ?? activeTheme.palette.surfaceBg,
              fillFg:
                leftRatio <= 0.25
                  ? activeTheme.palette.dangerFg
                  : leftRatio <= 0.5
                    ? activeTheme.palette.warningFg
                    : activeTheme.palette.accentFg,
            });
            topY += rect.rows > items.length + 5 ? 2 : 1;
          }
          const availRows = Math.max(0, rect.y + rect.rows - topY);
          const freeRows = Math.max(0, availRows - items.length);
          const detailRows = freeRows > 2 ? freeRows - 2 : freeRows > 1 ? freeRows - 1 : freeRows;
          if (detailRows > 0) {
            const detailRect: Rect = { x, y: topY, columns: width, rows: detailRows };
            ScrollArea.Root(
              frame,
              {
                id: "chat-confirm-details",
                focusable: false,
                lines: this.lines,
                offset: this.offset,
                onOffsetChange: (offset) => {
                  this.offset = offset;
                },
              },
              (area) => {
                scrollDetails = area.api.scroll;
                ScrollArea.Viewport(area, detailRect);
              },
            );
            normalizeRegionStyles(frame, detailRect, activeTheme, "overlay");
          }
          if (freeRows > detailRows && this.lines.length > detailRows) {
            text(
              frame,
              x,
              topY + detailRows,
              "PgUp/PgDn 或滚轮查看详情 · 鼠标可直接点击选项",
              activeTheme.styles.overlayMuted,
              rect,
            );
          }
          const listRect: Rect = {
            x,
            y: topY + freeRows,
            columns: width,
            rows: Math.max(1, rect.y + rect.rows - (topY + freeRows)),
          };
          Listbox.Root(
            frame,
            {
              id: "chat-confirm-options",
              label: "审批选项",
              autoFocus: true,
              items,
              value: "",
              highlighted: this.highlighted,
              onHighlight: (value) => {
                this.highlighted = value;
              },
              onValueChange: choose,
              typeahead: false,
              spaceSelects: false,
            },
            (list) => {
              navigate = list.api.navigate;
              Listbox.Content(list, listRect, (content) => {
                const current = content.api.current();
                for (let idx = 0; idx < items.length && idx < content.rect.rows; idx += 1) {
                  const item = items[idx]!;
                  const rowRect: Rect = {
                    x: content.rect.x,
                    y: content.rect.y + idx,
                    columns: content.rect.columns,
                    rows: 1,
                  };
                  const focused = item.value === current;
                  const hovered =
                    frame.pointer.x >= rowRect.x &&
                    frame.pointer.x < rowRect.x + rowRect.columns &&
                    frame.pointer.y === rowRect.y;
                  const toneFg =
                    item.value === "yes"
                      ? activeTheme.palette.successFg
                      : item.value === "session"
                        ? activeTheme.palette.warningFg
                        : activeTheme.palette.dangerFg;
                  const rowBg =
                    focused || hovered
                      ? (activeTheme.palette.hoverBg ?? activeTheme.palette.overlayBg)
                      : (activeTheme.palette.overlayBg ?? activeTheme.palette.surfaceBg);
                  Listbox.Item(
                    list,
                    rowRect,
                    () => {
                      if (focused || hovered) {
                        fill(frame.cells, rowRect, frame.styles.style(activeTheme.styles.hover));
                      }
                      text(
                        frame,
                        rowRect.x + 1,
                        rowRect.y,
                        `${focused ? "❯ " : "  "}${item.label}`,
                        {
                          fg: toneFg,
                          ...(rowBg === undefined
                            ? focused
                              ? { inverse: true }
                              : {}
                            : { bg: rowBg }),
                          bold: focused || hovered,
                        },
                        rowRect,
                      );
                    },
                    { value: item.value, label: item.label },
                  );
                }
              });
            },
          );
          normalizeRegionStyles(frame, listRect, activeTheme, "overlay");
        });
      },
    );
  }
}

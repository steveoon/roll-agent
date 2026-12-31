import { sanitizeForDisplay } from "../../utils/tool-format.ts";
import { formatDiffHeader, formatDiffStats } from "../../utils/unified-diff.ts";
import type { PendingConfirm } from "../state.ts";
import {
  center,
  Dialog,
  Listbox,
  ScrollArea,
  text,
  widthOf,
  wrap,
  type Frame,
  type Key,
} from "./lib.ts";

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

  constructor(request: PendingConfirm) {
    this.request = request;
  }

  render(
    frame: Frame,
    deadlineMs: number | undefined,
    choose: (value: string) => void,
    toggleAutoMode: () => void,
  ): void {
    const { prompt, sessionGrantLabel } = this.request;
    const remaining =
      deadlineMs === undefined
        ? ""
        : ` (${String(Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000)))}s)`;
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
      { value: "yes", label: "允许本次执行 (y)" },
      ...(showGrant ? [{ value: "session", label: sessionLabel }] : []),
      { value: "no", label: "拒绝执行 (n / Esc)" },
    ];
    const rows = Math.min(Math.max(8, frame.rect.rows - 4), this.lines.length + items.length + 3);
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
          const x = rect.x + 1;
          const width = Math.max(1, rect.columns - 2);
          const freeRows = Math.max(0, rect.rows - items.length);
          const detailRows = freeRows > 1 ? freeRows - 1 : freeRows;
          if (detailRows > 0) {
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
                ScrollArea.Viewport(area, { x, y: rect.y, columns: width, rows: detailRows });
              },
            );
          }
          if (freeRows > detailRows && this.lines.length > detailRows) {
            text(
              frame,
              x,
              rect.y + detailRows,
              "PgUp/PgDn 或滚轮查看详情",
              frame.theme.muted,
              rect,
            );
          }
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
              Listbox.Content(list, {
                x,
                y: rect.y + freeRows,
                columns: width,
                rows: rect.rows - freeRows,
              });
            },
          );
        });
      },
    );
  }
}

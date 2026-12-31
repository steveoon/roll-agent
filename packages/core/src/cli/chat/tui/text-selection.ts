import {
  capturePointer,
  definePrimitive,
  type Cells,
  type Frame,
  type Key,
  type Rect,
  type RootProps,
} from "./lib.ts";

const CLUSTER_FLAG = 0x8000_0000;
const CLUSTER_MASK = 0x7fff_ffff;

export interface CellPoint {
  readonly x: number;
  readonly y: number;
}

export interface SelectionRange {
  readonly start: CellPoint;
  readonly end: CellPoint;
}

export function normalizeSelectionRange(a: CellPoint, b: CellPoint): SelectionRange {
  if (a.y < b.y || (a.y === b.y && a.x <= b.x)) {
    return { start: a, end: b };
  }
  return { start: b, end: a };
}

function clampPoint(point: CellPoint, rect: Rect): CellPoint {
  const maxX = Math.max(rect.x, rect.x + rect.columns - 1);
  const maxY = Math.max(rect.y, rect.y + rect.rows - 1);
  return {
    x: Math.max(rect.x, Math.min(maxX, point.x)),
    y: Math.max(rect.y, Math.min(maxY, point.y)),
  };
}

function cellTextAt(cells: Cells, index: number): string {
  const width = cells.widths[index] ?? 0;
  if (width === 0) {
    return "";
  }
  const code = cells.chars[index] ?? 0;
  if (code === 0) {
    return " ";
  }
  if ((code & CLUSTER_FLAG) !== 0) {
    return cells.clusters[code & CLUSTER_MASK] ?? "";
  }
  return String.fromCodePoint(code);
}

/**
 * Extracts readable text from a cell range inside `bounds`.
 * Expands endpoints cleanly if they land on the continuation cell (width 0) of a wide CJK glyph.
 */
export function extractSelectedText(cells: Cells, bounds: Rect, range: SelectionRange): string {
  const lines: string[] = [];
  const startY = Math.max(bounds.y, range.start.y);
  const endY = Math.min(bounds.y + bounds.rows - 1, range.end.y);
  const leftBound = Math.max(0, bounds.x);
  const rightBound = Math.min(cells.columns - 1, bounds.x + bounds.columns - 1);

  for (let y = startY; y <= endY; y += 1) {
    if (y < 0 || y >= cells.rows) {
      continue;
    }
    let fromX = y === range.start.y ? Math.max(leftBound, range.start.x) : leftBound;
    let toX = y === range.end.y ? Math.min(rightBound, range.end.x) : rightBound;

    const rowOffset = y * cells.columns;
    // If selection starts on the trailing cell of a wide character, include its leading cell.
    if (fromX > leftBound && (cells.widths[rowOffset + fromX] ?? 1) === 0) {
      fromX -= 1;
    }
    // If selection ends on the leading cell of a wide character, include its trailing cell.
    if (toX < rightBound && (cells.widths[rowOffset + toX] ?? 1) === 2) {
      toX += 1;
    }

    let row = "";
    for (let x = fromX; x <= toX; x += 1) {
      row += cellTextAt(cells, rowOffset + x);
    }
    const trimmedRight = row.trimEnd();
    // Skip decorative half-block padding rows (`▄`/`▀`) so multi-line copies stay clean prose.
    if (startY !== endY && trimmedRight.length > 0 && /^[▄▀\s]+$/u.test(trimmedRight)) {
      continue;
    }
    lines.push(trimmedRight);
  }

  return lines.join("\n").trimEnd();
}

export function applySelectionHighlight(frame: Frame, bounds: Rect, range: SelectionRange): void {
  const cells = frame.cells;
  const selectionStyleInput =
    frame.theme.selection.bg !== undefined || frame.theme.selection.inverse !== undefined
      ? frame.theme.selection
      : { inverse: true };
  const styleId = frame.styles.style(selectionStyleInput);

  const startY = Math.max(bounds.y, range.start.y);
  const endY = Math.min(bounds.y + bounds.rows - 1, range.end.y);
  const leftBound = Math.max(0, bounds.x);
  const rightBound = Math.min(cells.columns - 1, bounds.x + bounds.columns - 1);

  for (let y = startY; y <= endY; y += 1) {
    if (y < 0 || y >= cells.rows) {
      continue;
    }
    let fromX = y === range.start.y ? Math.max(leftBound, range.start.x) : leftBound;
    let toX = y === range.end.y ? Math.min(rightBound, range.end.x) : rightBound;
    const rowOffset = y * cells.columns;

    if (fromX > leftBound && (cells.widths[rowOffset + fromX] ?? 1) === 0) {
      fromX -= 1;
    }
    if (toX < rightBound && (cells.widths[rowOffset + toX] ?? 1) === 2) {
      toX += 1;
    }

    for (let x = fromX; x <= toX; x += 1) {
      cells.styles[rowOffset + x] = styleId;
    }
  }
}

export interface TextSelectionSurfaceProps extends RootProps {
  readonly onCopy?: (selectedText: string) => void;
  /** Recheck identity on release if a streaming redraw moved the pressed target. */
  readonly clickTarget?: (point: CellPoint) => string | undefined;
  /** Fired on an in-place left click (zero drag displacement) so cards and buttons stay clickable. */
  readonly onClick?: (point: CellPoint) => void;
}

interface TextSelectionState {
  anchor: CellPoint | null;
  head: CellPoint | null;
  dragging: boolean;
  bounds: Rect;
}

/**
 * Non-focusable mouse drag-to-select primitive layered over a scrollable transcript viewport.
 * - Wheel events pass straight through to the surrounding `ScrollArea`.
 * - Left-click + drag highlights cells directly on `frame.cells` without stealing focus from
 *   the prompt input, and copies selected text on mouse release via OSC 52 (`frame.copy`) plus
 *   the optional `onCopy` callback (for local clipboard fallback and toast feedback).
 */
export const TextSelectionOverlay = definePrimitive<
  TextSelectionState,
  { clear: () => void; hasSelection: () => boolean },
  TextSelectionSurfaceProps,
  {
    Root: (
      frame: Frame,
      props: TextSelectionSurfaceProps,
      body: (root: {
        frame: Frame;
        state: TextSelectionState;
        api: { clear: () => void; hasSelection: () => boolean };
      }) => void,
    ) => void;
    Surface: (
      root: {
        frame: Frame;
        state: TextSelectionState;
        api: { clear: () => void; hasSelection: () => boolean };
      },
      rect: Rect,
    ) => void;
  }
>({
  name: "text-selection",
  state: () => ({
    anchor: null,
    head: null,
    dragging: false,
    bounds: { x: 0, y: 0, columns: 0, rows: 0 },
  }),
  api: (context, state) => ({
    clear: () => {
      if (state.anchor !== null || state.head !== null || state.dragging) {
        state.anchor = null;
        state.head = null;
        state.dragging = false;
        context.redraw();
      }
    },
    hasSelection: () =>
      state.anchor !== null &&
      state.head !== null &&
      (state.anchor.x !== state.head.x || state.anchor.y !== state.head.y),
  }),
  slots: (slot, Root) => {
    const Surface = slot("surface", {
      focusable: false,
      mouse: (key: Key, part) => {
        const mouse = key.mouse;
        if (!mouse || mouse.action !== "press" || mouse.button !== "left") {
          return false;
        }
        const bounds = part.rect;
        part.state.bounds = bounds;
        const point = clampPoint({ x: mouse.x, y: mouse.y }, bounds);
        part.state.anchor = point;
        part.state.head = point;
        part.state.dragging = true;
        const pressed = part.props.clickTarget?.(point);
        let moved = false;

        capturePointer(
          part.frame,
          (captured: Key) => {
            const event = captured.mouse;
            if (!event) {
              return false;
            }
            if (event.action === "drag" || event.action === "move") {
              moved ||= event.x !== point.x || event.y !== point.y;
              part.state.head = clampPoint({ x: event.x, y: event.y }, part.state.bounds);
              part.frame.redraw();
              return true;
            }
            if (event.action === "release") {
              part.state.head = clampPoint({ x: event.x, y: event.y }, part.state.bounds);
              part.state.dragging = false;
              const anchor = part.state.anchor;
              const head = part.state.head;
              if (anchor && head && (anchor.x !== head.x || anchor.y !== head.y)) {
                const range = normalizeSelectionRange(anchor, head);
                const selected = extractSelectedText(part.frame.cells, part.state.bounds, range);
                if (selected.length > 0) {
                  part.frame.copy(selected);
                  part.props.onCopy?.(selected);
                }
              } else {
                part.state.anchor = null;
                part.state.head = null;
                if (
                  head &&
                  !moved &&
                  event.x === point.x &&
                  event.y === point.y &&
                  pressed === part.props.clickTarget?.(head)
                ) {
                  part.props.onClick?.(head);
                }
              }
              part.frame.redraw();
              return true;
            }
            return false;
          },
          {
            button: "left",
            cancelOnEscape: true,
            onCancel: () => {
              part.state.anchor = null;
              part.state.head = null;
              part.state.dragging = false;
              part.frame.redraw();
            },
          },
        );
        return true;
      },
      draw: (part) => {
        part.state.bounds = part.rect;
        const { anchor, head } = part.state;
        if (!anchor || !head) {
          return;
        }
        if (anchor.x === head.x && anchor.y === head.y) {
          return;
        }
        applySelectionHighlight(part.frame, part.rect, normalizeSelectionRange(anchor, head));
      },
    });
    return { Root, Surface } as unknown as {
      Root: (
        frame: Frame,
        props: TextSelectionSurfaceProps,
        body: (root: {
          frame: Frame;
          state: TextSelectionState;
          api: { clear: () => void; hasSelection: () => boolean };
        }) => void,
      ) => void;
      Surface: (
        root: {
          frame: Frame;
          state: TextSelectionState;
          api: { clear: () => void; hasSelection: () => boolean };
        },
        rect: Rect,
      ) => void;
    };
  },
});

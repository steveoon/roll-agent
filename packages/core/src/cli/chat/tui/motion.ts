import isUnicodeSupported from "is-unicode-supported";
import {
  createTransition,
  easeOut,
  text,
  widthOf,
  type Frame,
  type Rect,
  type StyleInput,
  type Transition,
} from "./lib.ts";
import { mixHex, type HexColor, type RollChatTheme } from "./theme.ts";

const UNICODE_METERS = isUnicodeSupported();

export interface ReducedMotionOptions {
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Respects `NO_COLOR`, `TERM=dumb`, or explicit `ROLL_REDUCED_MOTION=1` so headless/accessible
 * environments skip frame-by-frame motion cleanly.
 */
export function isReducedMotion(options: ReducedMotionOptions = {}): boolean {
  const env = options.env ?? process.env;
  if (env["NO_COLOR"] !== undefined && env["NO_COLOR"] !== "") {
    return true;
  }
  if (env["TERM"] === "dumb") {
    return true;
  }
  const flag = env["ROLL_REDUCED_MOTION"]?.trim().toLowerCase();
  return flag === "1" || flag === "true" || flag === "yes";
}

export interface ShimmerTextOptions {
  readonly baseFg: HexColor;
  readonly highlightFg: HexColor;
  readonly bg?: HexColor | undefined;
  readonly bold?: boolean;
  /** Sweep cycle duration in milliseconds (default 1400ms). */
  readonly cycleMs?: number;
  /** Half-width of the highlight wave in character units (default 4). */
  readonly spread?: number;
  readonly reducedMotion?: boolean;
  readonly clip?: Rect;
}

/**
 * Draws a single-line label with a smooth sweeping light wave (`tui-sdk.dev` assistant/deploy style).
 * Calls `frame.animate()` while active so zero background `fps` timer is required.
 * Returns the ending x column.
 */
export function drawShimmerText(
  frame: Frame,
  x: number,
  y: number,
  label: string,
  options: ShimmerTextOptions,
): number {
  const clip = options.clip ?? frame.rect;
  if (label.length === 0 || y < clip.y || y >= clip.y + clip.rows) {
    return x;
  }
  if (options.reducedMotion === true) {
    const style: StyleInput = {
      fg: options.highlightFg,
      ...(options.bg === undefined ? {} : { bg: options.bg }),
      ...(options.bold === true ? { bold: true } : {}),
    };
    return text(frame, x, y, label, style, clip);
  }

  frame.animate();
  const cycleMs = Math.max(400, options.cycleMs ?? 1_400);
  const spread = Math.max(1.5, options.spread ?? 4);
  const chars = Array.from(label);
  const span = chars.length + spread * 2;
  const wavePos = ((frame.time % cycleMs) / cycleMs) * span - spread;

  let curX = x;
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    const dist = Math.abs(i - wavePos);
    const linear = Math.max(0, 1 - dist / spread);
    // Smoothstep curve for soft glow falloff
    const glow = linear * linear * (3 - 2 * linear);
    const fg = mixHex(options.baseFg, options.highlightFg, glow);
    const style: StyleInput = {
      fg,
      ...(options.bg === undefined ? {} : { bg: options.bg }),
      ...(options.bold === true || glow > 0.65 ? { bold: true } : {}),
    };
    curX = text(frame, curX, y, ch, style, clip);
    if (curX >= clip.x + clip.columns) {
      break;
    }
  }
  return curX;
}

export interface IndeterminateBarOptions {
  readonly accentFg: HexColor;
  readonly secondaryFg?: HexColor;
  readonly trackFg: HexColor;
  readonly bg?: HexColor | undefined;
  readonly cycleMs?: number;
  readonly reducedMotion?: boolean;
}

/**
 * Draws a sleek horizontal indeterminate progress track (`━━━`) with a gliding aurora pulse.
 * Automatically calls `frame.animate()` while active.
 */
export function drawIndeterminateBar(
  frame: Frame,
  rect: Rect,
  options: IndeterminateBarOptions,
): void {
  if (rect.columns <= 0 || rect.rows <= 0) {
    return;
  }
  const y = rect.y;
  const cols = rect.columns;
  const bg = options.bg;

  if (options.reducedMotion === true) {
    text(
      frame,
      rect.x,
      y,
      "━".repeat(cols),
      { fg: options.accentFg, ...(bg === undefined ? {} : { bg }) },
      rect,
    );
    return;
  }

  frame.animate();
  const cycleMs = Math.max(600, options.cycleMs ?? 1_200);
  const phase = (frame.time % cycleMs) / cycleMs;
  // Smooth ping-pong position across [0, cols - 1]
  const pingPong = 0.5 - 0.5 * Math.cos(phase * Math.PI * 2);
  const center = pingPong * Math.max(1, cols - 1);
  const radius = Math.max(2, cols * 0.28);
  const peakColor = options.secondaryFg
    ? mixHex(options.accentFg, options.secondaryFg, pingPong)
    : options.accentFg;

  for (let i = 0; i < cols; i += 1) {
    const dist = Math.abs(i - center);
    const linear = Math.max(0, 1 - dist / radius);
    const glow = linear * linear * (3 - 2 * linear);
    const glyph = glow > 0.12 ? "━" : "─";
    const fg = mixHex(options.trackFg, peakColor, glow);
    text(frame, rect.x + i, y, glyph, { fg, ...(bg === undefined ? {} : { bg }) }, rect);
  }
}

export interface SemanticMeterOptions {
  readonly theme: RollChatTheme;
  readonly bg?: HexColor | undefined;
  readonly warningAt?: number;
  readonly dangerAt?: number;
  /** Optional explicit fill color override. */
  readonly fillFg?: HexColor;
}

/**
 * Draws a sleek hairline progress meter (`━` filled, `╸` half-cell tip, `─` quiet track)
 * with semantic color escalation (accent -> warning -> danger) calibrated to the active theme.
 */
export function drawSemanticMeter(
  frame: Frame,
  rect: Rect,
  ratio: number,
  options: SemanticMeterOptions,
): void {
  if (rect.columns <= 0 || rect.rows <= 0) {
    return;
  }
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  const { palette } = options.theme;
  const bg = options.bg ?? palette.canvasBg;
  const warningAt = options.warningAt ?? 0.72;
  const dangerAt = options.dangerAt ?? 0.88;

  const fillFg =
    options.fillFg ??
    (clamped >= dangerAt
      ? palette.dangerFg
      : clamped >= warningAt
        ? palette.warningFg
        : palette.accentFg);
  const trackFg = palette.borderFg ?? palette.faintFg ?? palette.mutedFg;

  const fillStyle: StyleInput = { fg: fillFg, ...(bg === undefined ? {} : { bg }) };
  const trackStyle: StyleInput = {
    ...(trackFg === undefined ? { dim: true } : { fg: trackFg }),
    ...(bg === undefined ? {} : { bg }),
  };

  const cols = rect.columns;
  const exact = clamped * cols;
  let full = Math.floor(exact);
  const rem = exact - full;
  let hasHalf = false;
  if (rem >= 0.75) {
    full = Math.min(cols, full + 1);
  } else if (rem >= 0.25 && full < cols) {
    hasHalf = true;
  } else if (clamped > 0 && full === 0 && cols > 0) {
    // Give any non-zero usage at least a subtle half-tick indicator
    hasHalf = true;
  }

  const fullGlyph = UNICODE_METERS ? "━" : "=";
  const halfGlyph = UNICODE_METERS ? "╸" : "-";
  const emptyGlyph = UNICODE_METERS ? "─" : "-";
  const emptyCount = Math.max(0, cols - full - (hasHalf ? 1 : 0));

  let curX = rect.x;
  if (full > 0) {
    curX = text(frame, curX, rect.y, fullGlyph.repeat(full), fillStyle, rect);
  }
  if (hasHalf) {
    curX = text(frame, curX, rect.y, halfGlyph, fillStyle, rect);
  }
  if (emptyCount > 0) {
    text(frame, curX, rect.y, emptyGlyph.repeat(emptyCount), trackStyle, rect);
  }
}

export type ToastTone = "info" | "success" | "warning";

export interface ToastSnapshot {
  readonly message: string;
  readonly tone: ToastTone;
  readonly alpha: number;
}

/**
 * Lightweight animated toast state machine.
 * Uses `createTransition` for fade-in/out; consumes zero frames once dismissed.
 */
export class ToastState {
  private message = "";
  private tone: ToastTone = "info";
  private visibleUntil = 0;
  private readonly opacity: Transition = createTransition(0, { duration: 160, easing: easeOut });
  private active = false;

  show(message: string, tone: ToastTone = "success", durationMs = 2_400, nowMs = Date.now()): void {
    this.message = message;
    this.tone = tone;
    this.visibleUntil = nowMs + durationMs;
    this.active = true;
    this.opacity.to(1);
  }

  clear(): void {
    this.active = false;
    this.visibleUntil = 0;
    this.opacity.to(0);
  }

  getMessage(): string {
    return this.active ? this.message : "";
  }

  /** Evaluates toast visibility & alpha for the current frame. */
  sample(frame: Frame, nowMs = Date.now(), reducedMotion = false): ToastSnapshot | undefined {
    if (this.active && nowMs >= this.visibleUntil) {
      this.active = false;
      this.opacity.to(0);
    }
    if (reducedMotion) {
      if (!this.active || this.message.length === 0) {
        return undefined;
      }
      this.opacity.set(1);
      return { message: this.message, tone: this.tone, alpha: 1 };
    }
    const alpha = this.opacity.update(frame);
    if (alpha <= 0.02 || this.message.length === 0) {
      return undefined;
    }
    // Keep polling only until fade-out begins when timer is not driven externally
    return { message: this.message, tone: this.tone, alpha };
  }
}

/**
 * Renders a floating toast pill aligned to the top-right of `anchorRect`.
 */
export function drawToastPill(
  frame: Frame,
  anchorRect: Rect,
  toast: ToastSnapshot,
  theme: RollChatTheme,
): Rect | undefined {
  if (anchorRect.columns < 12 || anchorRect.rows < 1) {
    return;
  }
  const { palette } = theme;
  const icon = toast.tone === "warning" ? "⚠" : toast.tone === "success" ? "✓" : "◆";
  const label = ` ${icon} ${toast.message} `;
  const maxCols = Math.min(
    anchorRect.columns - 2,
    Math.max(12, Math.floor(anchorRect.columns * 0.6)),
  );
  const shown = widthOf(label) > maxCols ? `${label.slice(0, Math.max(4, maxCols - 2))}… ` : label;
  const width = widthOf(shown);
  const x = Math.max(anchorRect.x, anchorRect.x + anchorRect.columns - width - 1);
  const y = anchorRect.y;

  const targetFg: HexColor =
    toast.tone === "warning"
      ? palette.warningFg
      : toast.tone === "success"
        ? palette.successFg
        : palette.accentFg;
  const bg = palette.overlayBg ?? palette.surfaceBg ?? palette.canvasBg;
  const baseFade = palette.faintFg ?? palette.mutedFg ?? "#6e7b91";
  const fg = mixHex(baseFade, targetFg, toast.alpha);

  text(
    frame,
    x,
    y,
    shown,
    { fg, ...(bg === undefined ? { inverse: true } : { bg }), bold: true },
    anchorRect,
  );
  return { x, y, columns: Math.min(width, anchorRect.columns), rows: 1 };
}

const MODAL_REVEAL_MS = 140;

/**
 * Returns a gently fading border style during the first 140ms after a modal opens,
 * settling cleanly to `theme.styles.focusBorderOnBackdrop` with zero idle frames.
 */
export function modalRevealBorderStyle(
  frame: Frame,
  openedAtFrameMs: number | undefined,
  theme: RollChatTheme,
  reducedMotion: boolean,
): StyleInput {
  if (
    reducedMotion ||
    openedAtFrameMs === undefined ||
    !theme.palette.opaque ||
    frame.time < openedAtFrameMs ||
    frame.time - openedAtFrameMs >= MODAL_REVEAL_MS
  ) {
    return theme.styles.focusBorderOnBackdrop;
  }
  frame.animate();
  const t = easeOut(Math.max(0, Math.min(1, (frame.time - openedAtFrameMs) / MODAL_REVEAL_MS)));
  const bBg = theme.palette.backdropBg ?? theme.palette.canvasBg;
  const fromFg = bBg ?? theme.palette.borderFg ?? theme.palette.shimmerFrom;
  const targetFg =
    theme.palette.borderFg !== undefined
      ? mixHex(theme.palette.borderFg, theme.palette.accentFg, 0.42)
      : theme.palette.accentFg;
  return {
    fg: mixHex(fromFg, targetFg, t),
    ...(bBg === undefined ? {} : { bg: bBg }),
  };
}

const COMPOSER_SWEEP_MS = 220;

/**
 * Sweeps a brief cyan-violet confirmation glint across the top border of the composer box
 * immediately after submitting a message, stopping automatically after 220ms.
 */
export function drawComposerSweepOverlay(
  frame: Frame,
  boxRect: Rect,
  submittedAtFrameMs: number | undefined,
  theme: RollChatTheme,
  reducedMotion: boolean,
): void {
  if (
    reducedMotion ||
    submittedAtFrameMs === undefined ||
    boxRect.columns < 10 ||
    frame.time < submittedAtFrameMs ||
    frame.time - submittedAtFrameMs >= COMPOSER_SWEEP_MS
  ) {
    return;
  }
  frame.animate();
  const progress = easeOut(
    Math.max(0, Math.min(1, (frame.time - submittedAtFrameMs) / COMPOSER_SWEEP_MS)),
  );
  const innerSpan = boxRect.columns - 2;
  const center = 1 + progress * innerSpan;
  const radius = Math.max(4, Math.min(10, innerSpan * 0.16));
  const { palette } = theme;
  const baseFg = palette.borderFg ?? palette.mutedFg ?? palette.shimmerFrom;
  const peakFg = mixHex(palette.accentFg, palette.violetFg, progress);
  const bg = palette.canvasBg;
  const topClip: Rect = { x: boxRect.x, y: boxRect.y, columns: boxRect.columns, rows: 1 };

  for (let i = 1; i < boxRect.columns - 1; i += 1) {
    const dist = Math.abs(i - center);
    if (dist > radius) continue;
    const linear = 1 - dist / radius;
    const glow = linear * linear * (3 - 2 * linear);
    const fg = mixHex(baseFg, peakFg, glow);
    text(
      frame,
      boxRect.x + i,
      boxRect.y,
      "─",
      { fg, ...(bg === undefined ? {} : { bg }), bold: glow > 0.6 },
      topClip,
    );
  }
}

import { CHAT_THEMES, type ChatTheme } from "../../../config/schema.ts";
import { defaultTheme, fill, type Frame, type Rect, type StyleInput, type Theme } from "./lib.ts";

export type HexColor = `#${string}`;

export interface RollChatPalette {
  /** Whether L0 canvas fills an opaque background instead of leaving host background transparent. */
  readonly opaque: boolean;
  /** L0: full-screen canvas background (undefined in `terminal` mode). */
  readonly canvasBg?: HexColor;
  /** L1: raised surfaces (top bar, user cards, code blocks, composer, inspector). */
  readonly surfaceBg?: HexColor;
  /** L2: interactive hover / active pills and highlighted rows. */
  readonly hoverBg?: HexColor;
  /** L3: modal overlay cards (command palette, pickers, approvals). */
  readonly overlayBg?: HexColor;
  /** Backdrop color applied when a modal overlay is open. */
  readonly backdropBg?: HexColor;
  /** Subtle tinted background for user prompt bubbles so user turns stand out cleanly. */
  readonly userBubbleBg?: HexColor;
  /** Hairline border color for user prompt bubbles. */
  readonly userBubbleBorderFg?: HexColor;
  /** Primary body text color. */
  readonly textFg?: HexColor;
  /** Bright emphasized text (headings, active labels). */
  readonly strongFg?: HexColor;
  /** Secondary descriptive text. */
  readonly secondaryFg?: HexColor;
  /** Subtle metadata / hints / dividers. */
  readonly mutedFg?: HexColor;
  /** Faintest chrome (scroll track, inactive glyph, shimmer base). */
  readonly faintFg?: HexColor;
  /** Hairline border & dividers. */
  readonly borderFg?: HexColor;
  /** Primary brand accent (electric cyan). */
  readonly accentFg: HexColor;
  /** Secondary brand accent (aurora violet, reasoning & model badge). */
  readonly violetFg: HexColor;
  /** Brand highlight pink (Roll mark). */
  readonly magentaFg: HexColor;
  /** Semantic success (emerald). */
  readonly successFg: HexColor;
  /** Semantic warning (amber). */
  readonly warningFg: HexColor;
  /** Semantic destructive / error (coral red). */
  readonly dangerFg: HexColor;
  /** Selection highlight background. */
  readonly selectionBg?: HexColor;
  /** Code block keyword / string / comment / inline code accents. */
  readonly codeKeywordFg: HexColor;
  readonly codeStringFg: HexColor;
  readonly codeCommentFg: HexColor;
  readonly codeInlineFg: HexColor;
  /** Shimmer wave endpoints for active labels and indeterminate bars. */
  readonly shimmerFrom: HexColor;
  readonly shimmerTo: HexColor;
}

export interface RollChatTheme {
  readonly name: ChatTheme;
  readonly label: string;
  readonly palette: RollChatPalette;
  readonly tui: Theme;
  /** Pre-composed common StyleInput tokens to avoid per-frame allocations. */
  readonly styles: {
    readonly canvas: StyleInput;
    readonly surface: StyleInput;
    readonly surfaceMuted: StyleInput;
    readonly surfaceStrong: StyleInput;
    readonly surfaceAccent: StyleInput;
    readonly surfaceAccentBold: StyleInput;
    readonly surfaceSuccess: StyleInput;
    readonly surfaceDanger: StyleInput;
    readonly hover: StyleInput;
    readonly hoverStrong: StyleInput;
    readonly overlay: StyleInput;
    readonly overlayMuted: StyleInput;
    readonly overlayStrong: StyleInput;
    readonly overlayAccent: StyleInput;
    readonly overlayAccentBold: StyleInput;
    readonly overlayDanger: StyleInput;
    readonly border: StyleInput;
    readonly borderOnSurface: StyleInput;
    readonly borderOnOverlay: StyleInput;
    readonly borderOnBackdrop: StyleInput;
    readonly focusBorder: StyleInput;
    readonly focusBorderOnSurface: StyleInput;
    readonly focusBorderOnOverlay: StyleInput;
    readonly focusBorderOnBackdrop: StyleInput;
    readonly composerBorder: StyleInput;
    readonly composerFocusBorder: StyleInput;
    readonly userBubble: StyleInput;
    readonly userBubbleBorder: StyleInput;
    readonly pill: StyleInput;
    readonly pillHover: StyleInput;
    readonly pillAccent: StyleInput;
    readonly pillWarning: StyleInput;
    readonly pillDanger: StyleInput;
    readonly text: StyleInput;
    readonly strong: StyleInput;
    readonly secondary: StyleInput;
    readonly muted: StyleInput;
    readonly accent: StyleInput;
    readonly accentBold: StyleInput;
    readonly violet: StyleInput;
    readonly magenta: StyleInput;
    readonly success: StyleInput;
    readonly warning: StyleInput;
    readonly danger: StyleInput;
    readonly badgePrimary: StyleInput;
    readonly badgeDanger: StyleInput;
    readonly userStripe: StyleInput;
    readonly codeBg: StyleInput;
    readonly codeHeader: StyleInput;
    readonly codeKeyword: StyleInput;
    readonly codeString: StyleInput;
    readonly codeComment: StyleInput;
    readonly match: StyleInput;
    readonly matchOnOverlay: StyleInput;
    readonly matchOnHover: StyleInput;
  };
}

function buildStyles(p: RollChatPalette): RollChatTheme["styles"] {
  const bg = p.canvasBg;
  const sBg = p.surfaceBg;
  const hBg = p.hoverBg;
  const oBg = p.overlayBg ?? sBg;
  const bBg = p.backdropBg ?? bg;
  const uBg = p.userBubbleBg ?? sBg;
  const on = (baseBg: HexColor | undefined, extra: StyleInput): StyleInput =>
    baseBg === undefined ? extra : { bg: baseBg, ...extra };
  const softFocusFg = p.borderFg !== undefined ? mixHex(p.borderFg, p.accentFg, 0.42) : p.accentFg;
  const userBorderFg = p.userBubbleBorderFg ?? p.borderFg;

  return {
    canvas: on(bg, p.textFg === undefined ? {} : { fg: p.textFg }),
    surface: on(sBg, p.textFg === undefined ? {} : { fg: p.textFg }),
    surfaceMuted: on(sBg, p.mutedFg === undefined ? { dim: true } : { fg: p.mutedFg }),
    surfaceStrong: on(
      sBg,
      p.strongFg === undefined ? { bold: true } : { fg: p.strongFg, bold: true },
    ),
    surfaceAccent: on(sBg, { fg: p.accentFg }),
    surfaceAccentBold: on(sBg, { fg: p.accentFg, bold: true }),
    surfaceSuccess: on(sBg, { fg: p.successFg }),
    surfaceDanger: on(sBg, { fg: p.dangerFg }),
    hover: on(hBg, p.textFg === undefined ? { inverse: true } : { fg: p.textFg }),
    hoverStrong: on(
      hBg,
      p.strongFg === undefined ? { inverse: true, bold: true } : { fg: p.strongFg, bold: true },
    ),
    overlay: on(oBg, p.textFg === undefined ? {} : { fg: p.textFg }),
    overlayMuted: on(oBg, p.mutedFg === undefined ? { dim: true } : { fg: p.mutedFg }),
    overlayStrong: on(
      oBg,
      p.strongFg === undefined ? { bold: true } : { fg: p.strongFg, bold: true },
    ),
    overlayAccent: on(oBg, { fg: p.accentFg }),
    overlayAccentBold: on(oBg, { fg: p.accentFg, bold: true }),
    overlayDanger: on(oBg, { fg: p.dangerFg }),
    border: on(bg, p.borderFg === undefined ? { dim: true } : { fg: p.borderFg }),
    borderOnSurface: on(sBg, p.borderFg === undefined ? { dim: true } : { fg: p.borderFg }),
    borderOnOverlay: on(oBg, p.borderFg === undefined ? { dim: true } : { fg: p.borderFg }),
    borderOnBackdrop: on(bBg, p.borderFg === undefined ? { dim: true } : { fg: p.borderFg }),
    focusBorder: on(bg, { fg: p.accentFg, bold: true }),
    focusBorderOnSurface: on(sBg, { fg: p.accentFg, bold: true }),
    focusBorderOnOverlay: on(oBg, { fg: softFocusFg }),
    focusBorderOnBackdrop: on(bBg, { fg: softFocusFg }),
    composerBorder: on(bg, p.borderFg === undefined ? { dim: true } : { fg: p.borderFg }),
    composerFocusBorder: on(bg, { fg: softFocusFg }),
    userBubble: on(uBg, p.strongFg === undefined ? { bold: true } : { fg: p.strongFg, bold: true }),
    userBubbleBorder: on(bg, userBorderFg === undefined ? { dim: true } : { fg: userBorderFg }),
    pill: on(hBg ?? sBg, p.secondaryFg === undefined ? {} : { fg: p.secondaryFg }),
    pillHover: on(
      hBg,
      p.strongFg === undefined ? { inverse: true, bold: true } : { fg: p.strongFg, bold: true },
    ),
    pillAccent: on(hBg ?? sBg, { fg: p.accentFg, bold: true }),
    pillWarning: on(hBg ?? sBg, { fg: p.warningFg, bold: true }),
    pillDanger: on(hBg ?? sBg, { fg: p.dangerFg, bold: true }),
    text: on(bg, p.textFg === undefined ? {} : { fg: p.textFg }),
    strong: on(bg, p.strongFg === undefined ? { bold: true } : { fg: p.strongFg, bold: true }),
    secondary: on(bg, p.secondaryFg === undefined ? {} : { fg: p.secondaryFg }),
    muted: on(bg, p.mutedFg === undefined ? { dim: true } : { fg: p.mutedFg }),
    accent: on(bg, { fg: p.accentFg }),
    accentBold: on(bg, { fg: p.accentFg, bold: true }),
    violet: on(bg, { fg: p.violetFg }),
    magenta: on(bg, { fg: p.magentaFg, bold: true }),
    success: on(bg, { fg: p.successFg }),
    warning: on(bg, { fg: p.warningFg }),
    danger: on(bg, { fg: p.dangerFg }),
    badgePrimary:
      bg === undefined
        ? { fg: p.accentFg, inverse: true, bold: true }
        : { fg: bg, bg: p.accentFg, bold: true },
    badgeDanger:
      bg === undefined
        ? { fg: p.dangerFg, inverse: true, bold: true }
        : { fg: bg, bg: p.dangerFg, bold: true },
    userStripe: on(uBg, { fg: p.accentFg, bold: true }),
    codeBg: on(bg, p.textFg === undefined ? {} : { fg: p.textFg }),
    codeHeader: on(bg, p.mutedFg === undefined ? { dim: true } : { fg: p.mutedFg }),
    codeKeyword: on(bg, { fg: p.codeKeywordFg }),
    codeString: on(bg, { fg: p.codeStringFg }),
    codeComment: on(bg, { fg: p.codeCommentFg, italic: true }),
    match:
      (hBg ?? oBg) === undefined
        ? { fg: p.accentFg, bold: true, underline: true }
        : { fg: p.accentFg, bg: (hBg ?? oBg)!, bold: true, underline: true },
    matchOnOverlay:
      oBg === undefined
        ? { fg: p.accentFg, bold: true, underline: true }
        : { fg: p.accentFg, bg: oBg, bold: true, underline: true },
    matchOnHover:
      hBg === undefined
        ? { fg: p.accentFg, bold: true, underline: true }
        : { fg: p.accentFg, bg: hBg, bold: true, underline: true },
  };
}

function buildTuiTheme(p: RollChatPalette): Theme {
  if (!p.opaque) {
    return {
      ...defaultTheme,
      primary: { fg: p.accentFg, bold: true },
      success: { fg: p.successFg, bold: true },
      destructive: { fg: p.dangerFg, bold: true },
      warning: { fg: p.warningFg, bold: true },
      info: { fg: p.accentFg },
      focusBorder: { fg: p.accentFg, bold: true },
      surface: "auto",
    };
  }
  const bg = p.canvasBg!;
  const strong = p.strongFg!;
  const muted = p.mutedFg!;
  const border = p.borderFg!;
  const surface = p.surfaceBg!;
  const hover = p.hoverBg!;
  const selectionBg = p.selectionBg ?? hover;
  return {
    primary: { fg: p.accentFg, bg, bold: true },
    success: { fg: p.successFg, bg, bold: true },
    destructive: { fg: p.dangerFg, bg, bold: true },
    muted: { fg: muted, bg },
    highlight: { fg: strong, bg: hover, bold: true },
    selected: { fg: strong, bg, bold: true },
    code: { fg: p.codeInlineFg, bg: surface },
    link: { fg: p.accentFg, bg, underline: true },
    heading: { fg: strong, bg, bold: true },
    border: { fg: border, bg },
    match: { fg: bg, bg: p.accentFg, bold: true },
    disabled: { fg: muted, bg },
    hover: { fg: strong, bg: hover },
    active: { fg: p.accentFg, bg, bold: true },
    warning: { fg: p.warningFg, bg, bold: true },
    info: { fg: p.accentFg, bg },
    selection: { fg: strong, bg: selectionBg },
    focusBorder: { fg: p.accentFg, bg, bold: true },
    surface: { bg: surface },
  };
}

/**
 * Neutral charcoal-obsidian dark palette: narrow low-saturation luminance steps keep the
 * conversation canvas, composer dock, inspector, and overlays cohesive in 24-bit TrueColor while
 * landing on distinct 256-color grayscale anchors (233 -> 234 -> 235 -> 236) for macOS Terminal.app.
 */
const DARK_PALETTE: RollChatPalette = {
  opaque: true,
  canvasBg: "#0f1013", // 256-color gray 233
  surfaceBg: "#16181c", // 256-color gray 234
  hoverBg: "#22252b", // 256-color gray 235
  overlayBg: "#181a1f", // elevated modal card over dimmed L0
  backdropBg: "#08090c",
  userBubbleBg: "#182230",
  userBubbleBorderFg: "#28394f",
  textFg: "#e4e7ec",
  strongFg: "#f8fafc",
  secondaryFg: "#a1a8b3",
  mutedFg: "#6e7582",
  faintFg: "#454b57",
  borderFg: "#2e323b", // 256-color gray 236
  accentFg: "#22d3ee",
  violetFg: "#a78bfa",
  magentaFg: "#e879f9",
  successFg: "#34d399",
  warningFg: "#f59e0b",
  dangerFg: "#f87171",
  selectionBg: "#28394f",
  codeKeywordFg: "#a78bfa",
  codeStringFg: "#6ee7b7",
  codeCommentFg: "#6e7582",
  codeInlineFg: "#b7d4e8",
  shimmerFrom: "#6e7582",
  shimmerTo: "#f0fdff",
};

/**
 * Warm-neutral paper light palette: removes cold blue-gray cast and tightens L0->L1 step so
 * both 24-bit TrueColor terminals and 256-color macOS Terminal.app (`231 -> 255 -> 254 -> 252`)
 * feel airy and unified rather than patchy.
 */
const LIGHT_PALETTE: RollChatPalette = {
  opaque: true,
  canvasBg: "#fafaf9", // 256-color 231 (#ffffff)
  surfaceBg: "#f3f3f2", // 256-color 255 (#eeeeee) — gentle neutral step, zero blue cast
  hoverBg: "#e7e7e5", // 256-color 254 (#e4e4e4)
  overlayBg: "#ffffff", // crisp elevated card
  backdropBg: "#e6e6e4",
  userBubbleBg: "#eaf2fc",
  userBubbleBorderFg: "#bfd6ee",
  textFg: "#1c1e21",
  strongFg: "#0f1114",
  secondaryFg: "#525760",
  mutedFg: "#747982",
  faintFg: "#a1a6b0",
  borderFg: "#d8d8d6", // 256-color 188 (#d7d7d7)
  accentFg: "#0284c7",
  violetFg: "#7c3aed",
  magentaFg: "#c026d3",
  successFg: "#15803d",
  warningFg: "#b45309",
  dangerFg: "#dc2626",
  selectionBg: "#dbeafe",
  codeKeywordFg: "#7c3aed",
  codeStringFg: "#15803d",
  codeCommentFg: "#747982",
  codeInlineFg: "#0f4c81",
  shimmerFrom: "#747982",
  shimmerTo: "#0f1114",
};

/** Transparent host-following palette for users who prefer their own terminal background. */
const TERMINAL_PALETTE: RollChatPalette = {
  opaque: false,
  accentFg: "#22d3ee",
  violetFg: "#a78bfa",
  magentaFg: "#e879f9",
  successFg: "#34d399",
  warningFg: "#f59e0b",
  dangerFg: "#f87171",
  codeKeywordFg: "#a78bfa",
  codeStringFg: "#34d399",
  codeCommentFg: "#808b9e",
  codeInlineFg: "#7dd3fc",
  shimmerFrom: "#6e7b91",
  shimmerTo: "#ffffff",
};

const THEME_REGISTRY: Readonly<Record<ChatTheme, RollChatTheme>> = {
  dark: {
    name: "dark",
    label: "曜石深色",
    palette: DARK_PALETTE,
    tui: buildTuiTheme(DARK_PALETTE),
    styles: buildStyles(DARK_PALETTE),
  },
  light: {
    name: "light",
    label: "纸感浅色",
    palette: LIGHT_PALETTE,
    tui: buildTuiTheme(LIGHT_PALETTE),
    styles: buildStyles(LIGHT_PALETTE),
  },
  terminal: {
    name: "terminal",
    label: "跟随终端",
    palette: TERMINAL_PALETTE,
    tui: buildTuiTheme(TERMINAL_PALETTE),
    styles: buildStyles(TERMINAL_PALETTE),
  },
};

export function isChatTheme(value: string): value is ChatTheme {
  return (CHAT_THEMES as readonly string[]).includes(value);
}

export function resolveRollChatTheme(name: ChatTheme = "dark"): RollChatTheme {
  return THEME_REGISTRY[name];
}

export function cycleChatTheme(current: ChatTheme): ChatTheme {
  const index = CHAT_THEMES.indexOf(current);
  const next = CHAT_THEMES[(index + 1) % CHAT_THEMES.length];
  return next ?? "dark";
}

function parseChannel(hex: HexColor, offset: number): number {
  return Number.parseInt(hex.slice(offset, offset + 2), 16);
}

function toHexByte(value: number): string {
  const clamped = Math.max(0, Math.min(255, Math.round(value)));
  return clamped.toString(16).padStart(2, "0");
}

/**
 * Quantized linear RGB interpolation between two hex colors.
 * Quantizing to 16 steps caps the number of unique style ids allocated during animations.
 */
export function mixHex(from: HexColor, to: HexColor, amount: number, steps = 16): HexColor {
  const clamped = Math.max(0, Math.min(1, amount));
  const t = steps > 0 ? Math.round(clamped * steps) / steps : clamped;
  const r = parseChannel(from, 1) + (parseChannel(to, 1) - parseChannel(from, 1)) * t;
  const g = parseChannel(from, 3) + (parseChannel(to, 3) - parseChannel(from, 3)) * t;
  const b = parseChannel(from, 5) + (parseChannel(to, 5) - parseChannel(from, 5)) * t;
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
}

/**
 * Mutates `frame.theme` in place so built-in `tui` primitives (Textarea, Input, ScrollArea,
 * Dialog, Listbox) immediately pick up the active Roll Chat theme without restarting `runApp`.
 */
export function syncFrameTheme(frame: Frame, theme: RollChatTheme): void {
  Object.assign(frame.theme, theme.tui);
}

/** Paints L0 opaque background across the full frame (no-op in transparent `terminal` mode). */
export function paintCanvas(frame: Frame, theme: RollChatTheme): void {
  if (!theme.palette.opaque) {
    return;
  }
  const style = frame.styles.style(theme.styles.canvas);
  fill(frame.cells, frame.rect, style);
}

/** Paints a surface rectangle with an explicit style when opaque or surface bg is defined. */
export function paintRect(frame: Frame, rect: Rect, style: StyleInput): void {
  if (rect.columns <= 0 || rect.rows <= 0) {
    return;
  }
  fill(frame.cells, rect, frame.styles.style(style));
}

export interface NormalizeRegionOptions {
  /** When true, hides ScrollArea's right-edge thumb (`┃`) so scrollbars only appear while scrolling. */
  readonly hideScrollbar?: boolean;
}

/**
 * Post-passes unstyled cells (`style === 0` or bare bold/italic emitted by generic widgets)
 * inside `rect` so opaque themes never leak the host terminal's default background/foreground,
 * and optionally hides/softens the right-edge scrollbar thumb.
 */
export function normalizeRegionStyles(
  frame: Frame,
  rect: Rect,
  theme: RollChatTheme,
  surface: "canvas" | "surface" | "overlay" = "canvas",
  options: NormalizeRegionOptions = {},
): void {
  const cells = frame.cells;
  const x0 = Math.max(0, rect.x);
  const y0 = Math.max(0, rect.y);
  const x1 = Math.min(cells.columns, rect.x + rect.columns);
  const y1 = Math.min(cells.rows, rect.y + rect.rows);
  const rightCol = x1 - 1;
  const hideScrollbar = options.hideScrollbar === true;

  if (!theme.palette.opaque) {
    if (!hideScrollbar || rightCol < x0) {
      return;
    }
    for (let y = y0; y < y1; y += 1) {
      const idx = y * cells.columns + rightCol;
      if (cells.chars[idx] === 0x2503) {
        cells.chars[idx] = 0x20;
        cells.styles[idx] = 0;
      }
    }
    return;
  }

  const bg =
    surface === "overlay"
      ? (theme.palette.overlayBg ?? theme.palette.surfaceBg ?? theme.palette.canvasBg!)
      : surface === "surface"
        ? (theme.palette.surfaceBg ?? theme.palette.canvasBg!)
        : theme.palette.canvasBg!;
  const fg = theme.palette.textFg!;
  const strongFg = theme.palette.strongFg!;

  const baseId = frame.styles.style({ fg, bg });
  const boldBare = frame.styles.style({ bold: true });
  const italicBare = frame.styles.style({ italic: true });
  const boldStyled = frame.styles.style({ fg: strongFg, bg, bold: true });
  const italicStyled = frame.styles.style({ fg, bg, italic: true });
  const scrollThumbId = frame.styles.style({
    fg: theme.palette.borderFg ?? theme.palette.mutedFg!,
    bg,
  });

  for (let y = y0; y < y1; y += 1) {
    const rowOffset = y * cells.columns;
    for (let x = x0; x < x1; x += 1) {
      const idx = rowOffset + x;
      const cur = cells.styles[idx];
      const ch = cells.chars[idx];
      if (x === rightCol && ch === 0x2503) {
        if (hideScrollbar) {
          cells.chars[idx] = 0x20;
          cells.styles[idx] = baseId;
        } else {
          cells.styles[idx] = scrollThumbId;
        }
        continue;
      }
      if (cur === 0) {
        cells.styles[idx] = baseId;
      } else if (cur === boldBare) {
        cells.styles[idx] = boldStyled;
      } else if (cur === italicBare) {
        cells.styles[idx] = italicStyled;
      }
    }
  }
}

/**
 * Dims the full screen into a soft backdrop before rendering a modal overlay so dialogs,
 * pickers, and the command palette visually float above the conversation.
 */
export function dimBackdrop(frame: Frame, theme: RollChatTheme): void {
  const cells = frame.cells;
  const dimStyle = theme.palette.opaque
    ? frame.styles.style({
        fg: theme.palette.faintFg ?? theme.palette.mutedFg!,
        bg: theme.palette.backdropBg ?? theme.palette.canvasBg!,
      })
    : frame.styles.style({ dim: true });
  cells.styles.fill(dimStyle);
}

/**
 * Exact RGB -> 256-color index helper (matching `tui`'s renderer quantization) exposed for tests
 * that verify 256-color grayscale separation across macOS Terminal.app and legacy terminals.
 */
export function rgbTo256Index(hex: HexColor): number {
  const red = parseChannel(hex, 1);
  const green = parseChannel(hex, 3);
  const blue = parseChannel(hex, 5);
  const cube = [0, 95, 135, 175, 215, 255] as const;
  const nearest = (v: number): number => {
    let best = 0;
    for (let i = 1; i < 6; i += 1) {
      if (Math.abs(cube[i]! - v) < Math.abs(cube[best]! - v)) {
        best = i;
      }
    }
    return best;
  };
  const r = nearest(red);
  const g = nearest(green);
  const b = nearest(blue);
  const cubeIndex = 16 + 36 * r + 6 * g + b;
  const cubeDist = (cube[r]! - red) ** 2 + (cube[g]! - green) ** 2 + (cube[b]! - blue) ** 2;
  const gray = Math.max(0, Math.min(23, Math.round(((red + green + blue) / 3 - 8) / 10)));
  const level = 8 + gray * 10;
  const grayDist = (level - red) ** 2 + (level - green) ** 2 + (level - blue) ** 2;
  return grayDist < cubeDist ? 232 + gray : cubeIndex;
}

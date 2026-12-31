import chalk from "chalk";
import isUnicodeSupported from "is-unicode-supported";
import stringWidth from "string-width";

export const PIPELINE_STEP_STATUSES = {
  pending: "pending",
  running: "running",
  done: "done",
  failed: "failed",
  skipped: "skipped",
} as const;

export type PipelineStepStatus =
  (typeof PIPELINE_STEP_STATUSES)[keyof typeof PIPELINE_STEP_STATUSES];

export interface PipelineStepSpec {
  readonly id: string;
  readonly label: string;
  readonly detail?: string | undefined;
}

export interface PipelineStepUpdate {
  readonly label?: string | undefined;
  readonly detail?: string | undefined;
  /** Optional determinate progress ratio in [0, 1] for a hairline progress bar. */
  readonly ratio?: number | undefined;
  /** Optional explicit non-TTY log line emitted when throttled or transitioning. */
  readonly logLine?: string | undefined;
}

export interface CliPipelineProgressOptions {
  readonly title: string;
  readonly stream?: Pick<NodeJS.WriteStream, "write"> & {
    readonly isTTY?: boolean;
    readonly columns?: number;
  };
  readonly isTTY?: boolean;
  readonly reducedMotion?: boolean;
  readonly now?: () => number;
  readonly frameIntervalMs?: number;
  readonly nonTtyProgressIntervalMs?: number;
}

interface InternalStep {
  readonly id: string;
  label: string;
  status: PipelineStepStatus;
  detail: string;
  ratio: number | undefined;
  startedAt: number | undefined;
  finishedAt: number | undefined;
  lastNonTtyProgressAt: number | undefined;
  lastNonTtyMessage: string;
}

const UNICODE = isUnicodeSupported();
const FULL_BAR = UNICODE ? "━" : "=";
const HALF_BAR = UNICODE ? "╸" : "-";
const TRACK_BAR = UNICODE ? "─" : "-";
const PULSE_DOTS = UNICODE ? ["●", "◉", "○", "◉"] : ["-", "\\", "|", "/"];

function detectReducedMotion(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env["NO_COLOR"] !== undefined && env["NO_COLOR"] !== "") return true;
  if (env["TERM"] === "dumb") return true;
  const flag = env["ROLL_REDUCED_MOTION"]?.trim().toLowerCase();
  return flag === "1" || flag === "true" || flag === "yes";
}

function formatDuration(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 1_000) return `${String(Math.round(safe))}ms`;
  const secs = safe / 1_000;
  if (secs < 60) return `${secs >= 10 ? String(Math.round(secs)) : secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${String(mins)}m${String(rem)}s`;
}

function truncateToWidth(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (stringWidth(text) <= maxCols) return text;
  const ellipsis = UNICODE ? "…" : "...";
  const budget = Math.max(1, maxCols - stringWidth(ellipsis));
  let out = "";
  let width = 0;
  for (const ch of Array.from(text)) {
    const w = stringWidth(ch);
    if (width + w > budget) break;
    out += ch;
    width += w;
  }
  return `${out}${ellipsis}`;
}

/** Renders a crisp half-cell resolution progress bar (`━`/`╸`/`─`). */
export function renderHairlineBar(ratio: number, width: number, colored: boolean): string {
  const cols = Math.max(4, width);
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  const exact = clamped * cols;
  let full = Math.floor(exact);
  const rem = exact - full;
  let hasHalf = false;
  if (rem >= 0.75) {
    full = Math.min(cols, full + 1);
  } else if (rem >= 0.25 && full < cols) {
    hasHalf = true;
  } else if (clamped > 0 && full === 0) {
    hasHalf = true;
  }
  const empty = Math.max(0, cols - full - (hasHalf ? 1 : 0));
  const filledStr = FULL_BAR.repeat(full) + (hasHalf ? HALF_BAR : "");
  const trackStr = TRACK_BAR.repeat(empty);
  if (!colored) return `${filledStr}${trackStr}`;
  const fillColor = clamped >= 1 ? chalk.green : chalk.cyan;
  return `${fillColor(filledStr)}${chalk.gray(trackStr)}`;
}

/** Renders a gliding aurora-style indeterminate bar for steps without known byte totals. */
export function renderGlidingBar(frameTick: number, width: number, colored: boolean): string {
  const cols = Math.max(6, width);
  const cycle = Math.max(8, cols * 2);
  const phase = (frameTick % cycle) / cycle;
  const pingPong = 0.5 - 0.5 * Math.cos(phase * Math.PI * 2);
  const center = pingPong * (cols - 1);
  const radius = Math.max(1.5, cols * 0.28);
  let out = "";
  for (let i = 0; i < cols; i += 1) {
    const dist = Math.abs(i - center);
    if (dist <= radius * 0.55) {
      out += colored ? chalk.cyanBright(FULL_BAR) : FULL_BAR;
    } else if (dist <= radius) {
      out += colored ? chalk.cyan(FULL_BAR) : FULL_BAR;
    } else {
      out += colored ? chalk.gray(TRACK_BAR) : TRACK_BAR;
    }
  }
  return out;
}

/** Renders subtle sweeping shimmer text for the active pipeline step label. */
function renderShimmerLabel(label: string, frameTick: number, colored: boolean): string {
  if (!colored || label.length === 0) return label;
  const chars = Array.from(label);
  const spread = 3;
  const span = chars.length + spread * 2;
  const pos = (frameTick % Math.max(12, span)) - spread;
  let out = "";
  for (let i = 0; i < chars.length; i += 1) {
    const dist = Math.abs(i - pos);
    const ch = chars[i]!;
    if (dist <= 1.2) {
      out += chalk.whiteBright.bold(ch);
    } else if (dist <= spread) {
      out += chalk.cyanBright(ch);
    } else {
      out += chalk.cyan(ch);
    }
  }
  return out;
}

/**
 * Inline multi-step CLI Pipeline Progress renderer (writes strictly to stderr, never touches stdout
 * or enters alternate screen). Provides:
 * - Animated TTY pipeline with header progress bar, sweeping shimmer active step, hairline byte
 *   progress / gliding indeterminate track, per-step duration, and clean notice injection.
 * - Clean, zero-ANSI single-line stage logging in non-TTY / CI / `NO_COLOR` / `TERM=dumb` mode.
 */
export class CliPipelineProgress {
  private readonly title: string;
  private readonly stream: Pick<NodeJS.WriteStream, "write"> & {
    readonly isTTY?: boolean;
    readonly columns?: number;
  };
  private readonly interactive: boolean;
  private readonly colored: boolean;
  private readonly now: () => number;
  private readonly frameIntervalMs: number;
  private readonly nonTtyProgressIntervalMs: number;
  private readonly startedAt: number;
  private readonly steps: InternalStep[] = [];
  private readonly stepById = new Map<string, InternalStep>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private renderedLines = 0;
  private frameTick = 0;
  private cursorHidden = false;
  private active = false;
  private finished = false;
  private readonly exitCleanup: () => void;

  constructor(options: CliPipelineProgressOptions, initialSteps: readonly PipelineStepSpec[] = []) {
    this.title = options.title;
    this.stream = options.stream ?? process.stderr;
    const reduced = options.reducedMotion ?? detectReducedMotion();
    const tty = options.isTTY ?? this.stream.isTTY === true;
    this.interactive = tty && !reduced;
    this.colored = tty && process.env["NO_COLOR"] === undefined;
    this.now = options.now ?? (() => Date.now());
    this.frameIntervalMs = Math.max(60, options.frameIntervalMs ?? 100);
    this.nonTtyProgressIntervalMs = Math.max(500, options.nonTtyProgressIntervalMs ?? 5_000);
    this.startedAt = this.now();
    this.exitCleanup = () => {
      this.restoreCursor();
    };
    for (const spec of initialSteps) {
      this.addStep(spec);
    }
  }

  addStep(spec: PipelineStepSpec): void {
    if (this.stepById.has(spec.id)) return;
    const step: InternalStep = {
      id: spec.id,
      label: spec.label,
      status: PIPELINE_STEP_STATUSES.pending,
      detail: spec.detail ?? "",
      ratio: undefined,
      startedAt: undefined,
      finishedAt: undefined,
      lastNonTtyProgressAt: undefined,
      lastNonTtyMessage: "",
    };
    this.steps.push(step);
    this.stepById.set(spec.id, step);
    if (this.interactive && this.active && !this.finished) {
      this.renderInteractiveFrame();
    }
  }

  start(): void {
    if (this.active || this.finished) return;
    this.active = true;
    if (this.interactive) {
      this.hideCursor();
      process.once("exit", this.exitCleanup);
      this.renderInteractiveFrame();
      this.timer = setInterval(() => {
        if (!this.active || this.finished) return;
        this.frameTick += 1;
        this.renderInteractiveFrame();
      }, this.frameIntervalMs);
      this.timer.unref();
    }
  }

  startStep(id: string, update?: PipelineStepUpdate): void {
    const step = this.stepById.get(id);
    if (!step || this.finished) return;
    const currentNow = this.now();
    if (step.status !== PIPELINE_STEP_STATUSES.running) {
      step.startedAt = currentNow;
    }
    step.status = PIPELINE_STEP_STATUSES.running;
    if (update?.label !== undefined) step.label = update.label;
    if (update?.detail !== undefined) step.detail = update.detail;
    if (update?.ratio !== undefined) step.ratio = update.ratio;

    if (this.interactive) {
      if (!this.active) this.start();
      else this.renderInteractiveFrame();
      return;
    }
    const line =
      update?.logLine ?? (step.detail.length > 0 ? `${step.label}：${step.detail}` : step.label);
    if (line !== step.lastNonTtyMessage) {
      step.lastNonTtyMessage = line;
      step.lastNonTtyProgressAt = undefined;
      this.writeNonTtyLine("info", line);
    }
  }

  updateStep(id: string, update: PipelineStepUpdate): void {
    const step = this.stepById.get(id);
    if (!step || this.finished) return;
    if (update.label !== undefined) step.label = update.label;
    if (update.detail !== undefined) step.detail = update.detail;
    if ("ratio" in update) step.ratio = update.ratio;

    if (this.interactive) {
      if (this.active) this.renderInteractiveFrame();
      return;
    }

    const currentNow = this.now();
    const line =
      update.logLine ?? (step.detail.length > 0 ? `${step.label}：${step.detail}` : step.label);
    const isPhaseTransition = update.ratio === undefined;
    const isCompleteRatio = update.ratio !== undefined && update.ratio >= 1;
    const withinThrottle =
      step.lastNonTtyProgressAt !== undefined &&
      currentNow - step.lastNonTtyProgressAt < this.nonTtyProgressIntervalMs;
    if (
      line.length > 0 &&
      line !== step.lastNonTtyMessage &&
      (isPhaseTransition || isCompleteRatio || !withinThrottle)
    ) {
      step.lastNonTtyMessage = line;
      step.lastNonTtyProgressAt = isPhaseTransition ? undefined : currentNow;
      this.writeNonTtyLine("info", line);
    }
  }

  succeedStep(id: string, detail?: string, logLine?: string): void {
    this.completeStep(id, PIPELINE_STEP_STATUSES.done, detail, logLine);
  }

  failStep(id: string, detail?: string, logLine?: string): void {
    this.completeStep(id, PIPELINE_STEP_STATUSES.failed, detail, logLine);
  }

  skipStep(id: string, detail?: string, logLine?: string): void {
    this.completeStep(id, PIPELINE_STEP_STATUSES.skipped, detail, logLine);
  }

  /** Prints an external notice cleanly above the active live pipeline block without garbling output. */
  printNotice(tone: "info" | "success" | "warn" | "error", message: string): void {
    if (!this.interactive || !this.active || this.finished) {
      this.writeNonTtyLine(tone, message);
      return;
    }
    this.clearInteractiveBlock();
    this.writeNonTtyLine(tone, message);
    this.renderInteractiveFrame();
  }

  /** Temporarily clears the interactive block while a callback prints custom lines, then redraws. */
  suspend<T>(fn: () => T): T {
    if (!this.interactive || !this.active || this.finished) {
      return fn();
    }
    this.clearInteractiveBlock();
    try {
      return fn();
    } finally {
      if (!this.finished) {
        this.renderInteractiveFrame();
      }
    }
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.stopTimer();
    if (this.interactive && this.active) {
      this.renderInteractiveFrame();
      this.restoreCursor();
      process.removeListener("exit", this.exitCleanup);
    }
    this.active = false;
  }

  stop(): void {
    this.stopTimer();
    if (this.interactive) {
      this.restoreCursor();
      process.removeListener("exit", this.exitCleanup);
    }
    this.active = false;
    this.finished = true;
  }

  private completeStep(
    id: string,
    status: "done" | "failed" | "skipped",
    detail?: string,
    logLine?: string,
  ): void {
    const step = this.stepById.get(id);
    if (!step || this.finished) return;
    const currentNow = this.now();
    step.status = status;
    step.finishedAt = currentNow;
    step.ratio = status === PIPELINE_STEP_STATUSES.done ? 1 : undefined;
    if (detail !== undefined) step.detail = detail;

    if (this.interactive) {
      if (this.active) this.renderInteractiveFrame();
      return;
    }

    const line = logLine ?? (step.detail.length > 0 ? `${step.label}：${step.detail}` : step.label);
    const tone =
      status === PIPELINE_STEP_STATUSES.failed
        ? "error"
        : status === PIPELINE_STEP_STATUSES.done
          ? "success"
          : "info";
    if (line.length > 0) {
      this.writeNonTtyLine(tone, line);
    }
  }

  private writeNonTtyLine(tone: "info" | "success" | "warn" | "error", message: string): void {
    const prefix =
      tone === "success"
        ? this.colored
          ? chalk.green("✓")
          : "✓"
        : tone === "warn"
          ? this.colored
            ? chalk.yellow("⚠")
            : "⚠"
          : tone === "error"
            ? this.colored
              ? chalk.red("✗")
              : "✗"
            : this.colored
              ? chalk.blue("→")
              : "→";
    this.stream.write(`${prefix} ${message}\n`);
  }

  private stopTimer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private hideCursor(): void {
    if (!this.cursorHidden) {
      this.cursorHidden = true;
      this.stream.write("\x1b[?25l");
    }
  }

  private restoreCursor(): void {
    if (this.cursorHidden) {
      this.cursorHidden = false;
      this.stream.write("\x1b[?25h");
    }
  }

  private clearInteractiveBlock(): void {
    if (this.renderedLines <= 0) return;
    this.stream.write(`\x1b[${String(this.renderedLines)}A\r\x1b[0J`);
    this.renderedLines = 0;
  }

  private renderInteractiveFrame(): void {
    const cols = Math.max(40, Math.min(120, (this.stream.columns ?? 88) - 2));
    const currentNow = this.now();
    const lines: string[] = [];

    // Header summary line with overall step progress bar & total elapsed time
    const total = Math.max(1, this.steps.length);
    let completedWeight = 0;
    let settledCount = 0;
    for (const step of this.steps) {
      if (
        step.status === PIPELINE_STEP_STATUSES.done ||
        step.status === PIPELINE_STEP_STATUSES.skipped ||
        step.status === PIPELINE_STEP_STATUSES.failed
      ) {
        completedWeight += 1;
        settledCount += 1;
      } else if (step.status === PIPELINE_STEP_STATUSES.running) {
        completedWeight +=
          step.ratio !== undefined ? Math.max(0.05, Math.min(0.95, step.ratio)) : 0.25;
      }
    }
    const overallRatio = Math.max(0, Math.min(1, completedWeight / total));
    const overallPct = Math.round(overallRatio * 100);
    const totalElapsed = formatDuration(currentNow - this.startedAt);
    const barCols = cols >= 72 ? 14 : 8;
    const headerBar = renderHairlineBar(overallRatio, barCols, this.colored);
    const mark = this.colored ? chalk.magentaBright("◆") : "◆";
    const titleStr = this.colored ? chalk.whiteBright.bold(this.title) : this.title;
    const metaStr = `${String(overallPct)}%  (${String(settledCount)}/${String(this.steps.length)}) · ${totalElapsed}`;
    lines.push(
      `${mark} ${titleStr}  ${headerBar}  ${this.colored ? chalk.gray(metaStr) : metaStr}`,
    );

    // Individual step rows
    for (const step of this.steps) {
      const elapsedMs =
        step.startedAt === undefined ? undefined : (step.finishedAt ?? currentNow) - step.startedAt;
      const timeStr = elapsedMs !== undefined ? formatDuration(elapsedMs) : "";

      if (step.status === PIPELINE_STEP_STATUSES.pending) {
        const icon = this.colored ? chalk.gray(UNICODE ? "○" : "-") : "-";
        const text = truncateToWidth(step.label, Math.max(10, cols - 6));
        lines.push(`  ${icon} ${this.colored ? chalk.gray(text) : text}`);
        continue;
      }

      if (step.status === PIPELINE_STEP_STATUSES.running) {
        const dotGlyph = PULSE_DOTS[Math.floor(this.frameTick / 2) % PULSE_DOTS.length] ?? "●";
        const icon = this.colored ? chalk.cyanBright(dotGlyph) : dotGlyph;
        const rightMeta = timeStr.length > 0 ? ` ${timeStr}` : "";
        const barWidth = step.ratio !== undefined ? 12 : 8;
        const barPlainWidth = step.ratio !== undefined ? barWidth + 5 : barWidth;
        const bar =
          step.ratio !== undefined
            ? `${renderHairlineBar(step.ratio, barWidth, this.colored)} ${String(Math.round(step.ratio * 100))}%`
            : renderGlidingBar(this.frameTick, barWidth, this.colored);

        const shownLabel = truncateToWidth(step.label, Math.max(10, Math.floor(cols * 0.4)));
        const detailBudget =
          cols - 6 - stringWidth(shownLabel) - barPlainWidth - 2 - stringWidth(rightMeta);
        const detailPart =
          step.detail.length > 0 && detailBudget >= 4
            ? `  ${this.colored ? chalk.gray(truncateToWidth(step.detail, detailBudget)) : truncateToWidth(step.detail, detailBudget)}`
            : "";
        const labelPart = renderShimmerLabel(shownLabel, this.frameTick, this.colored);
        lines.push(
          `  ${icon} ${labelPart}  ${bar}${detailPart}${this.colored ? chalk.gray(rightMeta) : rightMeta}`,
        );
        continue;
      }

      const icon =
        step.status === PIPELINE_STEP_STATUSES.done
          ? this.colored
            ? chalk.green(UNICODE ? "✓" : "+")
            : "+"
          : step.status === PIPELINE_STEP_STATUSES.failed
            ? this.colored
              ? chalk.red(UNICODE ? "✕" : "x")
              : "x"
            : this.colored
              ? chalk.gray(UNICODE ? "⊘" : "-")
              : "-";
      const shownLabel = truncateToWidth(step.label, Math.max(10, cols - 6 - stringWidth(timeStr)));
      const labelStyled =
        step.status === PIPELINE_STEP_STATUSES.failed
          ? this.colored
            ? chalk.red(shownLabel)
            : shownLabel
          : step.status === PIPELINE_STEP_STATUSES.skipped
            ? this.colored
              ? chalk.gray(shownLabel)
              : shownLabel
            : this.colored
              ? chalk.white(shownLabel)
              : shownLabel;
      const timeSuffix = timeStr.length > 0 ? `  ${timeStr}` : "";
      const detailBudget = cols - 6 - stringWidth(shownLabel) - stringWidth(timeSuffix);
      const detailPart =
        step.detail.length > 0 && detailBudget >= 6
          ? `  ${this.colored ? chalk.gray(truncateToWidth(step.detail, detailBudget)) : truncateToWidth(step.detail, detailBudget)}`
          : "";
      lines.push(
        `  ${icon} ${labelStyled}${detailPart}${this.colored ? chalk.gray(timeSuffix) : timeSuffix}`,
      );
    }

    if (this.renderedLines > 0) {
      this.stream.write(`\x1b[${String(this.renderedLines)}A\r\x1b[0J`);
    }
    this.stream.write(`${lines.join("\n")}\n`);
    this.renderedLines = lines.length;
  }
}

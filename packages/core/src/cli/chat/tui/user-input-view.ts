import type { AgentSession, SessionEvent } from "@roll-agent/runtime";
import {
  drawBox,
  fill,
  paint,
  text,
  Textarea,
  truncate,
  widthOf,
  type Frame,
  type Key,
  type Rect,
} from "./lib.ts";
import { drawSemanticMeter } from "./motion.ts";
import { normalizeRegionStyles, resolveRollChatTheme, type RollChatTheme } from "./theme.ts";

export type PendingUserInput = Extract<SessionEvent, { readonly type: "user-input-required" }>;
export type UserInputResult = Parameters<NonNullable<AgentSession["resolveUserInput"]>>[1];
type SubmittedUserInputResult = Extract<UserInputResult, { readonly status: "submitted" }>;
type SubmittedValue = SubmittedUserInputResult["values"][number];
type UserInputValue = SubmittedValue["value"];
type UserInputControl = PendingUserInput["form"]["controls"][number];
type ChoiceControl = Extract<UserInputControl, { readonly type: "choice" }>;

const SUMMARY_LABEL_MAX_WIDTH = 24;

function textValidationError(
  control: Extract<UserInputControl, { readonly type: "text" | "multiline" }>,
  value: string,
): string | undefined {
  if (control.type === "text" && value.includes("\n")) {
    return "此项只接受单行文本";
  }
  const minimum = Math.max(control.minLength ?? 0, control.required ? 1 : 0);
  const maximum = control.maxLength ?? 10_000;
  if (value.length < minimum) {
    return `至少输入 ${String(minimum)} 个字符`;
  }
  if (value.length > maximum) {
    return `最多输入 ${String(maximum)} 个字符`;
  }
  return undefined;
}

function numberValidationError(
  control: Extract<UserInputControl, { readonly type: "number" }>,
  value: number,
): string | undefined {
  if (!Number.isFinite(value)) {
    return "请输入有效数字";
  }
  if (control.integer === true && !Number.isInteger(value)) {
    return "请输入整数";
  }
  if (control.min !== undefined && value < control.min) {
    return `不能小于 ${String(control.min)}`;
  }
  if (control.max !== undefined && value > control.max) {
    return `不能大于 ${String(control.max)}`;
  }
  return undefined;
}

function choiceValidationError(
  control: ChoiceControl,
  selected: readonly string[],
): string | undefined {
  const minimum = Math.max(control.minSelections ?? 0, control.required ? 1 : 0);
  const maximum = control.maxSelections ?? (control.multiple ? control.options.length : 1);
  if (selected.length < minimum) {
    return `至少选择 ${String(minimum)} 项`;
  }
  if (selected.length > maximum) {
    return `最多选择 ${String(maximum)} 项`;
  }
  return undefined;
}

function controlHint(control: UserInputControl, escLabel: string): string {
  if (control.type === "text") {
    return control.required ? `Enter 确认 · ${escLabel}` : `Enter 确认（留空跳过）· ${escLabel}`;
  }
  if (control.type === "multiline") {
    return control.required
      ? `Enter 确认 · Shift+Enter/Ctrl+J 换行 · ${escLabel}`
      : `Enter 确认（留空跳过）· Shift+Enter/Ctrl+J 换行 · ${escLabel}`;
  }
  if (control.type === "number") {
    return control.required ? `Enter 确认 · ${escLabel}` : `Enter 确认（留空跳过）· ${escLabel}`;
  }
  if (control.type === "boolean") {
    return control.required
      ? `↑↓/←→ 选择 · Enter 确认 · ${escLabel}`
      : `↑↓/←→ 选择 · Enter 确认 · S 跳过 · ${escLabel}`;
  }
  if (control.multiple) {
    return control.required || (control.minSelections ?? 0) > 0
      ? `↑↓ 移动 · Space 勾选 · Enter 确认 · ${escLabel}`
      : `↑↓ 移动 · Space 勾选 · Enter 确认 · S 跳过 · ${escLabel}`;
  }
  return control.required || (control.minSelections ?? 0) > 0
    ? `↑↓ 选择 · Enter 确认 · ${escLabel}`
    : `↑↓ 选择 · Enter 确认 · S 跳过 · ${escLabel}`;
}

function summaryValueText(
  control: UserInputControl,
  stored: UserInputValue | undefined,
): { readonly text: string; readonly dim: boolean } {
  if (stored === undefined) {
    return { text: "（未填）", dim: true };
  }
  if (control.type === "boolean") {
    return { text: stored === true ? "是" : "否", dim: false };
  }
  if (control.type === "choice") {
    const ids = Array.isArray(stored) ? stored : [String(stored)];
    const labels = ids.map((id) => control.options.find((option) => option.id === id)?.label ?? id);
    if (labels.length === 0) {
      return { text: "（未选）", dim: true };
    }
    return { text: labels.join("、"), dim: false };
  }
  const raw = String(stored);
  const firstLine = raw.split("\n", 1)[0] ?? "";
  return { text: raw.includes("\n") ? `${firstLine} …` : firstLine, dim: false };
}

function padToWidth(value: string, targetWidth: number): string {
  const truncated = widthOf(value) > targetWidth ? truncate(value, targetWidth) : value;
  return `${truncated}${" ".repeat(Math.max(0, targetWidth - widthOf(truncated)))}`;
}

/**
 * Stateful TUI controller for `user-input-required` multi-step forms.
 * Supports text, multiline, number, boolean, single/multi choice, validation,
 * review summary with back-editing, and mouse clicks.
 */
export class UserInputFormSession {
  readonly request: PendingUserInput;
  private readonly onResolve: (result: UserInputResult) => void;
  private readonly onRedraw: () => void;

  private view: "control" | "summary" = "control";
  private returnToSummary = false;
  private summaryCursor = 0;
  private controlIndex = 0;
  private draft = "";
  private error: string | undefined;
  private optionCursor = 0;
  private selectedOptions = new Set<string>();
  private booleanValue = false;
  private readonly values = new Map<string, UserInputValue>();
  private settled = false;
  private lastTextareaApi: { setValue: (value: string) => void } | null = null;
  private initialRemainingMs: number | undefined;

  constructor(
    request: PendingUserInput,
    onResolve: (result: UserInputResult) => void,
    onRedraw: () => void,
  ) {
    this.request = request;
    this.onResolve = onResolve;
    this.onRedraw = onRedraw;
    const first = request.form.controls[0];
    if (first !== undefined) {
      this.enterControl(0, false);
    }
  }

  private get controls(): readonly UserInputControl[] {
    return this.request.form.controls;
  }

  private get currentControl(): UserInputControl | undefined {
    return this.controls[this.controlIndex] ?? this.controls[0];
  }

  isTextControlActive(): boolean {
    if (this.view !== "control") return false;
    const control = this.currentControl;
    return (
      control !== undefined &&
      (control.type === "text" || control.type === "multiline" || control.type === "number")
    );
  }

  private finish(result: UserInputResult): void {
    if (this.settled) return;
    this.settled = true;
    this.onResolve(result);
  }

  private enterControl(index: number, editFromSummary: boolean): void {
    const target = this.controls[index];
    if (target === undefined) return;
    const stored = this.values.get(target.id);
    this.view = "control";
    this.returnToSummary = editFromSummary;
    this.controlIndex = index;
    this.error = undefined;
    if (target.type === "text" || target.type === "multiline") {
      this.draft = typeof stored === "string" ? stored : "";
      this.lastTextareaApi?.setValue(this.draft);
      return;
    }
    if (target.type === "number") {
      this.draft = typeof stored === "number" ? String(stored) : "";
      this.lastTextareaApi?.setValue(this.draft);
      return;
    }
    if (target.type === "boolean") {
      this.booleanValue = stored === true;
      return;
    }
    const selectedIds = Array.isArray(stored) ? stored : typeof stored === "string" ? [stored] : [];
    this.selectedOptions = new Set(selectedIds);
    const cursor = target.multiple ? 0 : target.options.findIndex((option) => option.id === stored);
    this.optionCursor = cursor >= 0 ? cursor : 0;
  }

  private enterSummary(cursor: number): void {
    this.view = "summary";
    this.returnToSummary = false;
    this.summaryCursor = cursor;
    this.error = undefined;
  }

  private buildSubmission(): UserInputResult {
    return {
      status: "submitted",
      values: this.controls.flatMap((candidate) => {
        const candidateValue = this.values.get(candidate.id);
        return candidateValue === undefined ? [] : [{ id: candidate.id, value: candidateValue }];
      }),
    };
  }

  private advance(value: UserInputValue | undefined): void {
    const control = this.currentControl;
    if (control === undefined) {
      this.finish({ status: "cancelled", reason: "用户输入表单无可用字段" });
      return;
    }
    if (value === undefined) {
      this.values.delete(control.id);
    } else {
      this.values.set(control.id, value);
    }
    if (this.returnToSummary || this.controlIndex >= this.controls.length - 1) {
      this.enterSummary(this.controls.length);
    } else {
      this.enterControl(this.controlIndex + 1, false);
    }
    this.onRedraw();
  }

  goBack(): void {
    if (this.view === "summary") {
      this.enterControl(Math.max(0, this.controls.length - 1), false);
      this.onRedraw();
      return;
    }
    if (this.returnToSummary) {
      this.view = "summary";
      this.returnToSummary = false;
      this.error = undefined;
      this.onRedraw();
      return;
    }
    if (this.controlIndex <= 0) {
      this.finish({ status: "cancelled", reason: "用户取消" });
      return;
    }
    this.enterControl(this.controlIndex - 1, false);
    this.onRedraw();
  }

  private submitDraft(raw: string): void {
    const control = this.currentControl;
    if (control === undefined) return;
    if (control.type === "text" || control.type === "multiline") {
      if (raw.length === 0 && !control.required) {
        this.advance(undefined);
        return;
      }
      const validationError = textValidationError(control, raw);
      if (validationError !== undefined) {
        this.error = validationError;
        this.onRedraw();
        return;
      }
      this.advance(raw);
      return;
    }
    if (control.type === "number") {
      const trimmed = raw.trim();
      if (trimmed.length === 0) {
        if (control.required) {
          this.error = "请输入数字";
          this.onRedraw();
        } else {
          this.advance(undefined);
        }
        return;
      }
      const value = Number(trimmed);
      const validationError = numberValidationError(control, value);
      if (validationError !== undefined) {
        this.error = validationError;
        this.onRedraw();
        return;
      }
      this.advance(value);
    }
  }

  handleKey(key: Key): boolean {
    if (key.ctrl && !key.alt && key.name === "char" && key.text === "c") {
      this.finish({ status: "cancelled", reason: "用户取消" });
      return true;
    }
    if (key.name === "escape" && !key.alt) {
      this.goBack();
      return true;
    }

    if (this.view === "summary") {
      const rowCount = this.controls.length + 1;
      if (key.name === "up") {
        this.summaryCursor = this.summaryCursor <= 0 ? rowCount - 1 : this.summaryCursor - 1;
        this.onRedraw();
        return true;
      }
      if (key.name === "down") {
        this.summaryCursor = this.summaryCursor >= rowCount - 1 ? 0 : this.summaryCursor + 1;
        this.onRedraw();
        return true;
      }
      if (key.name === "enter") {
        if (this.summaryCursor >= this.controls.length) {
          this.finish(this.buildSubmission());
        } else {
          this.enterControl(this.summaryCursor, true);
          this.onRedraw();
        }
        return true;
      }
      return false;
    }

    const control = this.currentControl;
    if (
      control === undefined ||
      control.type === "text" ||
      control.type === "multiline" ||
      control.type === "number"
    ) {
      return false;
    }

    if (!control.required && !key.ctrl && !key.alt && key.name === "char") {
      const lower = key.text.toLowerCase();
      if (lower === "s" && (control.type !== "choice" || (control.minSelections ?? 0) === 0)) {
        this.advance(undefined);
        return true;
      }
    }

    if (control.type === "boolean") {
      if (key.name === "up" || key.name === "down" || key.name === "left" || key.name === "right") {
        this.booleanValue = !this.booleanValue;
        this.onRedraw();
        return true;
      }
      if (!key.ctrl && !key.alt && key.name === "char") {
        const lower = key.text.toLowerCase();
        if (lower === "y" || key.text === "1") {
          this.booleanValue = true;
          this.onRedraw();
          return true;
        }
        if (lower === "n" || key.text === "0") {
          this.booleanValue = false;
          this.onRedraw();
          return true;
        }
      }
      if (key.name === "enter") {
        this.advance(this.booleanValue);
        return true;
      }
      return false;
    }

    // Choice control
    if (key.name === "up") {
      this.optionCursor =
        this.optionCursor <= 0 ? control.options.length - 1 : this.optionCursor - 1;
      this.onRedraw();
      return true;
    }
    if (key.name === "down") {
      this.optionCursor =
        this.optionCursor >= control.options.length - 1 ? 0 : this.optionCursor + 1;
      this.onRedraw();
      return true;
    }
    const option = control.options[this.optionCursor];
    if (option === undefined) {
      return false;
    }
    if (control.multiple && key.name === "char" && key.text === " ") {
      if (this.selectedOptions.has(option.id)) {
        this.selectedOptions.delete(option.id);
      } else {
        this.selectedOptions.add(option.id);
      }
      this.error = undefined;
      this.onRedraw();
      return true;
    }
    if (key.name === "enter") {
      const selected = control.multiple ? [...this.selectedOptions] : [option.id];
      const validationError = choiceValidationError(control, selected);
      if (validationError !== undefined) {
        this.error = validationError;
        this.onRedraw();
        return true;
      }
      this.advance(control.multiple ? selected : option.id);
      return true;
    }
    return false;
  }

  desiredRows(maxRows: number): number {
    const control = this.currentControl;
    if (control === undefined) return 3;
    const hasMeter = Number.isFinite(Date.parse(this.request.expiresAt)) ? 1 : 0;
    if (this.view === "summary") {
      return Math.min(maxRows, Math.max(6, this.controls.length + 5 + hasMeter));
    }
    const headerRows = 1 + hasMeter + (this.request.form.description === undefined ? 0 : 1);
    const labelRows = 1 + (control.description === undefined ? 0 : 1);
    const errorRows = this.error === undefined ? 0 : 1;
    const bodyRows =
      control.type === "choice"
        ? Math.min(6, Math.max(1, control.options.length))
        : control.type === "boolean"
          ? 1
          : control.type === "multiline"
            ? 4
            : 3;
    return Math.min(maxRows, Math.max(6, headerRows + labelRows + bodyRows + errorRows + 3));
  }

  render(frame: Frame, rect: Rect, theme?: RollChatTheme): void {
    const activeTheme = theme ?? resolveRollChatTheme("dark");
    const control = this.currentControl;
    if (control === undefined) {
      text(frame, rect.x + 1, rect.y, "用户输入表单无可用字段", activeTheme.styles.danger, rect);
      return;
    }

    const inner = drawBox(frame.cells, rect, {
      border: "rounded",
      style: frame.styles.style(activeTheme.styles.composerFocusBorder),
    });
    fill(frame.cells, inner, frame.styles.style(activeTheme.styles.surface));
    if (inner.rows <= 0 || inner.columns <= 2) {
      return;
    }

    const title = this.request.form.title ?? "需要你的输入";
    const expiresAtMs = Date.parse(this.request.expiresAt);
    const remainingMs = Number.isFinite(expiresAtMs)
      ? Math.max(0, expiresAtMs - Date.now())
      : undefined;
    if (remainingMs !== undefined && this.initialRemainingMs === undefined) {
      this.initialRemainingMs = Math.max(1_000, remainingMs);
    }
    const remainingSec = remainingMs === undefined ? undefined : Math.ceil(remainingMs / 1000);
    const countdown = remainingSec === undefined ? "" : ` · ${String(remainingSec)}s`;

    let y = inner.y;
    const rightHeader =
      this.view === "summary"
        ? `确认提交${countdown}`
        : `${String(this.controlIndex + 1)}/${String(this.controls.length)}${countdown}`;
    const rightWidth = widthOf(rightHeader);
    const titleBudget = Math.max(4, inner.columns - rightWidth - 3);
    text(
      frame,
      inner.x + 1,
      y,
      truncate(title, titleBudget),
      activeTheme.styles.surfaceAccentBold,
      inner,
    );
    text(
      frame,
      Math.max(inner.x + 1, inner.x + inner.columns - 1 - rightWidth),
      y,
      rightHeader,
      activeTheme.styles.surfaceMuted,
      inner,
    );
    y += 1;

    if (remainingMs !== undefined && this.initialRemainingMs !== undefined && inner.rows >= 7) {
      const ratio = Math.max(0, Math.min(1, remainingMs / this.initialRemainingMs));
      drawSemanticMeter(
        frame,
        { x: inner.x + 1, y, columns: Math.max(4, inner.columns - 2), rows: 1 },
        ratio,
        {
          theme: activeTheme,
          bg: activeTheme.palette.surfaceBg,
          fillFg:
            ratio <= 0.25
              ? activeTheme.palette.dangerFg
              : ratio <= 0.5
                ? activeTheme.palette.warningFg
                : activeTheme.palette.accentFg,
        },
      );
      y += 1;
    }

    const hintY = inner.y + inner.rows - 1;

    if (this.view === "summary") {
      const rowCount = this.controls.length + 1;
      const bodyBudget = Math.max(1, hintY - y);
      const first = Math.min(
        Math.max(0, this.summaryCursor - bodyBudget + 1),
        Math.max(0, rowCount - bodyBudget),
      );
      const labelWidth = Math.min(
        SUMMARY_LABEL_MAX_WIDTH,
        this.controls.reduce((w, item) => Math.max(w, widthOf(item.label)), 0),
      );
      for (let i = first; i < Math.min(first + bodyBudget, rowCount) && y < hintY; i += 1) {
        const active = i === this.summaryCursor;
        const rowRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
        if (active) {
          paint(frame, rowRect, activeTheme.styles.hover);
        }
        if (i >= this.controls.length) {
          text(
            frame,
            inner.x + 1,
            y,
            `${active ? "›" : " "} 提交`,
            active ? activeTheme.styles.hoverStrong : activeTheme.styles.surfaceSuccess,
            rowRect,
          );
        } else {
          const candidate = this.controls[i]!;
          const value = summaryValueText(candidate, this.values.get(candidate.id));
          const prefix = `${active ? "›" : " "} ${padToWidth(candidate.label, labelWidth)}  `;
          const nextX = text(
            frame,
            inner.x + 1,
            y,
            prefix,
            active ? activeTheme.styles.hoverStrong : activeTheme.styles.surfaceAccentBold,
            rowRect,
          );
          const valBudget = Math.max(1, inner.x + inner.columns - 1 - nextX);
          text(
            frame,
            nextX,
            y,
            truncate(value.text, valBudget),
            active
              ? activeTheme.styles.hover
              : value.dim
                ? activeTheme.styles.surfaceMuted
                : activeTheme.styles.surface,
            rowRect,
          );
        }
        y += 1;
      }
      text(
        frame,
        inner.x + 1,
        hintY,
        truncate("↑↓ 选择 · Enter 确认/修改 · Esc 返回", Math.max(4, inner.columns - 2)),
        activeTheme.styles.surfaceMuted,
        inner,
      );
      normalizeRegionStyles(frame, rect, activeTheme, "surface");
      return;
    }

    if (this.request.form.description !== undefined && y < hintY) {
      text(
        frame,
        inner.x + 1,
        y,
        truncate(this.request.form.description, Math.max(4, inner.columns - 2)),
        activeTheme.styles.surfaceMuted,
        inner,
      );
      y += 1;
    }

    if (y < hintY) {
      const labelText = control.required ? `${control.label} *` : control.label;
      text(
        frame,
        inner.x + 1,
        y,
        truncate(labelText, Math.max(4, inner.columns - 2)),
        activeTheme.styles.surfaceStrong,
        inner,
      );
      y += 1;
    }

    if (control.description !== undefined && y < hintY) {
      text(
        frame,
        inner.x + 1,
        y,
        truncate(control.description, Math.max(4, inner.columns - 2)),
        activeTheme.styles.surfaceMuted,
        inner,
      );
      y += 1;
    }

    const errorY = this.error !== undefined && hintY > y ? hintY - 1 : hintY;
    const bodyHeight = Math.max(1, errorY - y);

    if (control.type === "text" || control.type === "multiline" || control.type === "number") {
      const editorBoxRect: Rect = {
        x: inner.x + 1,
        y,
        columns: Math.max(6, inner.columns - 2),
        rows: Math.min(bodyHeight, control.type === "multiline" ? 4 : 3),
      };
      Textarea.Root(
        frame,
        {
          id: `user-input-field-${control.id}`,
          label: control.label,
          autoFocus: true,
          style: activeTheme.styles.surface,
          value: this.draft,
          onValueChange: (value) => {
            this.draft = value;
            this.error = undefined;
          },
          onSubmit: (value) => {
            this.submitDraft(value);
          },
          onKey: (key) => {
            if (key.name === "escape" && !key.alt) {
              this.goBack();
              return true;
            }
            if (key.ctrl && !key.alt && key.name === "char" && key.text === "c") {
              this.finish({ status: "cancelled", reason: "用户取消" });
              return true;
            }
            return false;
          },
        },
        (inputRoot) => {
          this.lastTextareaApi = inputRoot.api;
          if (editorBoxRect.rows >= 3) {
            const boxInner = drawBox(frame.cells, editorBoxRect, {
              border: "rounded",
              style: frame.styles.style(activeTheme.styles.borderOnSurface),
            });
            text(
              frame,
              boxInner.x + 1,
              boxInner.y,
              "› ",
              activeTheme.styles.surfaceAccentBold,
              boxInner,
            );
            Textarea.Field(inputRoot, {
              x: boxInner.x + 3,
              y: boxInner.y,
              columns: Math.max(1, boxInner.columns - 4),
              rows: Math.max(1, boxInner.rows),
            });
            normalizeRegionStyles(frame, boxInner, activeTheme, "surface");
          } else {
            text(
              frame,
              editorBoxRect.x,
              editorBoxRect.y,
              "› ",
              activeTheme.styles.surfaceAccentBold,
              editorBoxRect,
            );
            Textarea.Field(inputRoot, {
              x: editorBoxRect.x + 2,
              y: editorBoxRect.y,
              columns: Math.max(1, editorBoxRect.columns - 2),
              rows: 1,
            });
            normalizeRegionStyles(frame, editorBoxRect, activeTheme, "surface");
          }
        },
      );
    } else if (control.type === "boolean") {
      const yesStyle = this.booleanValue
        ? activeTheme.styles.surfaceAccentBold
        : activeTheme.styles.surface;
      const noStyle = !this.booleanValue
        ? activeTheme.styles.surfaceAccentBold
        : activeTheme.styles.surface;
      const x1 = text(
        frame,
        inner.x + 1,
        y,
        `${this.booleanValue ? "›" : " "} 是`,
        yesStyle,
        inner,
      );
      text(frame, x1 + 3, y, `${!this.booleanValue ? "›" : " "} 否`, noStyle, inner);
    } else {
      const visibleCount = Math.max(1, bodyHeight);
      const first = Math.min(
        Math.max(0, this.optionCursor - visibleCount + 1),
        Math.max(0, control.options.length - visibleCount),
      );
      for (
        let offset = 0;
        offset < visibleCount && first + offset < control.options.length;
        offset += 1
      ) {
        const idx = first + offset;
        const option = control.options[idx]!;
        const active = idx === this.optionCursor;
        const rowRect: Rect = { x: inner.x, y: y + offset, columns: inner.columns, rows: 1 };
        if (active) {
          paint(frame, rowRect, activeTheme.styles.hover);
        }
        const mark = control.multiple
          ? this.selectedOptions.has(option.id)
            ? "[x]"
            : "[ ]"
          : active
            ? "●"
            : "○";
        const mainText = `${active ? "›" : " "} ${mark} ${option.label}`;
        const nextX = text(
          frame,
          inner.x + 1,
          y + offset,
          mainText,
          active ? activeTheme.styles.hoverStrong : activeTheme.styles.surface,
          rowRect,
        );
        if (option.description !== undefined && nextX + 2 < inner.x + inner.columns - 1) {
          const descBudget = inner.x + inner.columns - 1 - nextX;
          text(
            frame,
            nextX,
            y + offset,
            truncate(` — ${option.description}`, descBudget),
            active ? activeTheme.styles.hover : activeTheme.styles.surfaceMuted,
            rowRect,
          );
        }
      }
    }

    if (this.error !== undefined && errorY < hintY) {
      text(
        frame,
        inner.x + 1,
        errorY,
        truncate(this.error, Math.max(4, inner.columns - 2)),
        activeTheme.styles.surfaceDanger,
        inner,
      );
    }

    const escLabel = this.controlIndex === 0 && !this.returnToSummary ? "Esc 取消" : "Esc 返回";
    text(
      frame,
      inner.x + 1,
      hintY,
      truncate(controlHint(control, escLabel), Math.max(4, inner.columns - 2)),
      activeTheme.styles.surfaceMuted,
      inner,
    );
    normalizeRegionStyles(frame, rect, activeTheme, "surface");
  }
}

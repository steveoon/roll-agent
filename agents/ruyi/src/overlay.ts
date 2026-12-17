import { StructuredToolError } from "@roll-agent/sdk";
import type { Rect } from "./client.ts";
import { sendMacOverlayCommand, subscribeMacOverlayUserStop } from "./vision.ts";

export type OverlayMode = "full" | "minimal" | "off";

export type OverlayHudState = "acting" | "thinking" | "done" | "stopped" | "error";

export interface OverlayStatusOptions {
  readonly title: string;
  readonly subtitle?: string;
  readonly progress?: string;
  readonly state?: OverlayHudState;
  readonly showStop?: boolean;
  readonly autoHideMs?: number;
  readonly targetBounds?: Rect;
}

export interface OverlayActionSession {
  readonly signal: AbortSignal;
  readonly isUserStopped: () => boolean;
  readonly dispose: () => void;
}

export interface DesktopOverlay {
  readonly mode: OverlayMode;
  readonly cursorGlideMs: number;
  beginActionSession(externalSignal?: AbortSignal): OverlayActionSession;
  showStatus(options: OverlayStatusOptions): void;
  showThinking(subtitle?: string, autoHideMs?: number): void;
  showWindowHalo(bounds?: Rect): void;
  moveCursor(
    x: number,
    y: number,
    options?: { readonly label?: string; readonly durationMs?: number },
  ): void;
  showClickRipple(
    x: number,
    y: number,
    options?: { readonly button?: string; readonly clickCount?: number },
  ): void;
  showHighlight(bounds: Rect, durationMs?: number): void;
  showKeyBadge(combo: string, platform?: NodeJS.Platform): void;
  showTypeBadge(text: string, options?: { readonly sensitive?: boolean }): void;
  showScrollBadge(
    x: number,
    y: number,
    direction: "up" | "down" | "left" | "right",
    amount: number,
  ): void;
  hide(): void;
}

const DEFAULT_CURSOR_GLIDE_MS = 85;
const DEFAULT_THINKING_AUTOHIDE_MS = 8_500;
const DEFAULT_ACTING_FALLBACK_AUTOHIDE_MS = 25_000;

const SENSITIVE_TEXT_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/u,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/u,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/iu,
];

export function looksSensitiveText(text: string): boolean {
  return SENSITIVE_TEXT_PATTERNS.some((pattern) => pattern.test(text));
}

export function resolveOverlayMode(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): OverlayMode {
  const raw = env["RUYI_OVERLAY"]?.trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false" || raw === "none") {
    return "off";
  }
  if (raw === "minimal" || raw === "hud") {
    return "minimal";
  }
  if (raw === "full" || raw === "1" || raw === "true") {
    return platform === "darwin" ? "full" : "off";
  }
  // 单元测试运行时默认关闭真实系统悬浮窗，避免弹出干扰窗口
  if (env["NODE_TEST_CONTEXT"]) {
    return "off";
  }
  return platform === "darwin" ? "full" : "off";
}

/** 将规范化组合键拆分为分体式立体键帽数组（如 ["⌘", "⇧", "F"]） */
export function formatKeyComboCaps(
  combo: string,
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const isMac = platform === "darwin";
  const parts = combo
    .trim()
    .split("+")
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length > 0);

  return parts.map((part) => {
    switch (part) {
      case "cmd":
      case "command":
      case "meta":
        return isMac ? "⌘" : "Win";
      case "ctrl":
      case "control":
        return isMac ? "⌃" : "Ctrl";
      case "alt":
      case "option":
        return isMac ? "⌥" : "Alt";
      case "shift":
        return isMac ? "⇧" : "Shift";
      case "return":
      case "enter":
        return "↩ Return";
      case "escape":
      case "esc":
        return "⎋ Esc";
      case "tab":
        return "⇥ Tab";
      case "backspace":
        return "⌫";
      case "delete":
        return "⌦ Del";
      case "space":
        return "␣ Space";
      case "up":
        return "↑";
      case "down":
        return "↓";
      case "left":
        return "←";
      case "right":
        return "→";
      default:
        return part.length === 1 ? part.toUpperCase() : part;
    }
  });
}

/** 将规范化组合键格式化为可读字符串 */
export function formatKeyComboBadge(
  combo: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return formatKeyComboCaps(combo, platform).join(" ");
}

/** 生成简洁的单行文本输入预览（换行转 ↵、长文本截断、疑似密钥或密码框自动脱敏） */
export function formatTypePreview(
  text: string,
  options: { readonly sensitive?: boolean } = {},
): string {
  if (options.sensitive || looksSensitiveText(text)) {
    return `⌨️ 输入敏感内容（${String(text.length)} 字）`;
  }
  const flattened = text.replace(/\r?\n/gu, " ↵ ").replace(/\s+/gu, " ").trim();
  const clipped = flattened.length > 18 ? `${flattened.slice(0, 18)}…` : flattened;
  return `⌨️ 输入 ${String(text.length)} 字：「${clipped}」`;
}

export function createUserStopError(): StructuredToolError {
  return new StructuredToolError({
    code: "user_stopped",
    message: "用户点击了如意顶部悬浮栏的「停止」按钮，已立即中止后续桌面操作。",
  });
}

/**
 * 统一包装单个原子桌面工具的执行生命周期：
 * - 注入可响应悬浮栏「停止」按钮的组合 AbortSignal；
 * - 正常完成切入思考态（超时自动淡出）；
 * - 用户主动点击「停止」时确保抛出标准 `user_stopped` 而不覆盖红色停止提示；
 * - 普通异常时切换为 4s 自动消失的错误胶囊，杜绝死胶囊滞留屏幕。
 */
export async function runWithOverlaySession<T>(
  overlay: DesktopOverlay,
  externalSignal: AbortSignal | undefined,
  startStatus: OverlayStatusOptions,
  execute: (signal: AbortSignal) => Promise<T>,
  formatThinkingSubtitle: (result: T) => string | undefined,
): Promise<T> {
  const session = overlay.beginActionSession(externalSignal);
  overlay.showStatus({
    showStop: true,
    state: "acting",
    ...startStatus,
  });
  try {
    const result = await execute(session.signal);
    if (session.isUserStopped()) {
      throw createUserStopError();
    }
    overlay.showThinking(formatThinkingSubtitle(result));
    return result;
  } catch (error) {
    if (session.isUserStopped()) {
      throw createUserStopError();
    }
    const brief =
      error instanceof StructuredToolError
        ? error.payload.message.slice(0, 42)
        : error instanceof Error
          ? error.message.slice(0, 42)
          : "执行失败";
    overlay.showStatus({
      title: "如意 · 操作未完成",
      subtitle: brief,
      state: "error",
      showStop: false,
      autoHideMs: 4_000,
    });
    throw error;
  } finally {
    session.dispose();
  }
}

function createActionSessionInternal(
  externalSignal: AbortSignal | undefined,
  subscribeStop?: (listener: () => void) => () => void,
): OverlayActionSession {
  const controller = new AbortController();
  let stoppedByUser = false;

  const onExternalAbort = (): void => {
    if (!controller.signal.aborted) {
      controller.abort(externalSignal?.reason ?? new Error("Aborted"));
    }
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const unsubscribeStop = subscribeStop?.(() => {
    stoppedByUser = true;
    if (!controller.signal.aborted) {
      controller.abort(createUserStopError());
    }
  });

  return {
    signal: controller.signal,
    isUserStopped: () => stoppedByUser,
    dispose: () => {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      unsubscribeStop?.();
    },
  };
}

export function createNoopOverlay(): DesktopOverlay {
  return {
    mode: "off",
    cursorGlideMs: 0,
    beginActionSession: (externalSignal) => createActionSessionInternal(externalSignal),
    showStatus: () => {},
    showThinking: () => {},
    showWindowHalo: () => {},
    moveCursor: () => {},
    showClickRipple: () => {},
    showHighlight: () => {},
    showKeyBadge: () => {},
    showTypeBadge: () => {},
    showScrollBadge: () => {},
    hide: () => {},
  };
}

export interface MacOverlayTransport {
  readonly send: (payload: Record<string, unknown>) => void;
  readonly subscribeUserStop: (listener: () => void) => () => void;
}

export function createMacDesktopOverlay(
  mode: OverlayMode = resolveOverlayMode(),
  transport: MacOverlayTransport = {
    send: sendMacOverlayCommand,
    subscribeUserStop: subscribeMacOverlayUserStop,
  },
): DesktopOverlay {
  if (mode === "off") {
    return createNoopOverlay();
  }

  const fullMode = mode === "full";
  const cursorGlideMs = fullMode ? DEFAULT_CURSOR_GLIDE_MS : 0;

  return {
    mode,
    cursorGlideMs,
    beginActionSession: (externalSignal) =>
      createActionSessionInternal(externalSignal, transport.subscribeUserStop),

    showStatus: (options) => {
      const state = options.state ?? "acting";
      const autoHideMs =
        options.autoHideMs ??
        (state === "acting" ? DEFAULT_ACTING_FALLBACK_AUTOHIDE_MS : undefined);
      transport.send({
        cmd: "overlay_status",
        title: options.title,
        ...(options.subtitle !== undefined ? { subtitle: options.subtitle } : {}),
        ...(options.progress !== undefined ? { progress: options.progress } : {}),
        state,
        showStop: options.showStop ?? true,
        ...(autoHideMs !== undefined ? { autoHideMs } : {}),
        ...(options.targetBounds !== undefined ? { bounds: options.targetBounds } : {}),
      });
    },

    showThinking: (subtitle, autoHideMs = DEFAULT_THINKING_AUTOHIDE_MS) => {
      transport.send({
        cmd: "overlay_status",
        title: "如意正在分析画面，规划下一步…",
        ...(subtitle !== undefined ? { subtitle } : {}),
        state: "thinking",
        showStop: true,
        autoHideMs,
      });
    },

    showWindowHalo: (bounds) => {
      transport.send({
        cmd: "overlay_halo",
        ...(bounds !== undefined ? { bounds } : {}),
      });
    },

    moveCursor: (x, y, options) => {
      if (!fullMode) return;
      transport.send({
        cmd: "overlay_cursor",
        x: Math.round(x),
        y: Math.round(y),
        durationMs: options?.durationMs ?? cursorGlideMs,
        ...(options?.label !== undefined ? { label: options.label } : {}),
      });
    },

    showClickRipple: (x, y, options) => {
      if (!fullMode) return;
      transport.send({
        cmd: "overlay_click",
        x: Math.round(x),
        y: Math.round(y),
        button: options?.button ?? "left",
        clickCount: options?.clickCount ?? 1,
      });
    },

    showHighlight: (bounds, durationMs = 360) => {
      if (!fullMode) return;
      transport.send({
        cmd: "overlay_highlight",
        bounds,
        durationMs,
      });
    },

    showKeyBadge: (combo, platform = process.platform) => {
      if (!fullMode) return;
      const keys = formatKeyComboCaps(combo, platform);
      transport.send({
        cmd: "overlay_badge",
        kind: "key",
        keys: [...keys],
        text: keys.join(" "),
        durationMs: 700,
      });
    },

    showTypeBadge: (text, options) => {
      if (!fullMode) return;
      transport.send({
        cmd: "overlay_badge",
        kind: "type",
        text: formatTypePreview(text, options),
        durationMs: 900,
      });
    },

    showScrollBadge: (x, y, direction, amount) => {
      if (!fullMode) return;
      const arrow =
        direction === "up" ? "↑" : direction === "down" ? "↓" : direction === "left" ? "←" : "→";
      transport.send({
        cmd: "overlay_badge",
        kind: "scroll",
        text: `${arrow} 滚动 ${String(amount)} 行`,
        x: Math.round(x),
        y: Math.round(y),
        durationMs: 650,
      });
    },

    hide: () => {
      transport.send({ cmd: "overlay_hide" });
    },
  };
}

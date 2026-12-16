import { defineTool } from "@roll-agent/sdk";
import { z } from "zod";
import { formatKeyComboBadge, runWithOverlaySession } from "../overlay.ts";
import type { DesktopRuntime } from "../runtime.ts";
import { normalizeKeyCombo } from "./schemas.ts";
import {
  dispatchGuardedKey,
  ensureWindowAppActive,
  type TargetWindowContext,
} from "./targeting.ts";

export const PressKeyInputSchema = z.object({
  combo: z
    .string()
    .trim()
    .min(1)
    .describe("按键或组合键，如 'return'、'escape'、'tab'、'cmd+f'、'cmd+a'、'up'、'down'"),
  app: z.string().trim().min(1).optional().describe("可选目标应用名（省略则发往当前焦点窗口）"),
  windowId: z.string().trim().min(1).optional().describe("可选目标窗口 ID"),
  repeat: z.number().int().min(1).max(20).optional().describe("重复按键次数，默认 1"),
});

export type PressKeyInput = z.infer<typeof PressKeyInputSchema>;

const OutputSchema = z.object({
  pressed: z.boolean(),
  combo: z.string(),
  repeat: z.number(),
  elapsedMs: z.number().optional(),
});

export async function runDesktopPressKey(
  runtime: DesktopRuntime,
  input: PressKeyInput,
  signal?: AbortSignal,
  context?: TargetWindowContext,
): Promise<z.infer<typeof OutputSchema>> {
  const start = performance.now();
  const normalized = normalizeKeyCombo(input.combo, runtime.platform);
  const repeat = input.repeat ?? 1;

  let targetWindowId = input.windowId;
  let targetApp = input.app;
  let guardWindow = context?.expectedWindow;

  if (input.windowId || input.app) {
    const resolved = await runtime.client.resolveTargetWindow(
      {
        ...(input.windowId !== undefined ? { windowId: input.windowId } : {}),
        ...(input.app !== undefined ? { app: input.app } : {}),
        includeHidden: input.windowId !== undefined,
      },
      signal,
    );
    if (resolved) {
      await ensureWindowAppActive(runtime, resolved, { ...(signal ? { signal } : {}) });
      runtime.overlay.showWindowHalo(resolved.bounds);
      guardWindow = resolved;
      // 目标应用已稳定激活至前台后，直接向前台发送物理按键，避免 agent-desktop 再次做冗长 focus 校验
      targetWindowId = undefined;
      targetApp = undefined;
    }
  }

  runtime.overlay.showKeyBadge(normalized, runtime.platform);

  for (let i = 0; i < repeat; i += 1) {
    await dispatchGuardedKey(
      runtime,
      normalized,
      {
        ...(guardWindow !== undefined ? { expectedWindow: guardWindow } : {}),
        ...(targetWindowId !== undefined ? { windowId: targetWindowId } : {}),
        ...(targetApp !== undefined ? { app: targetApp } : {}),
        headed: true,
      },
      signal,
    );
    if (i + 1 < repeat) {
      await runtime.sleep(40, signal);
    }
  }

  return {
    pressed: true,
    combo: normalized,
    repeat,
    elapsedMs: Math.round(performance.now() - start),
  };
}

export function createDesktopPressKeyTool(runtime: DesktopRuntime) {
  return defineTool({
    name: "desktop_press_key",
    description:
      "发送键盘按键或组合快捷键（如 cmd+f 搜索、return 确认、escape 取消、up/down 导航、cmd+c/v 复制粘贴）。",
    input: PressKeyInputSchema,
    output: OutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (input, ctx) => {
      const badge = formatKeyComboBadge(
        normalizeKeyCombo(input.combo, runtime.platform),
        runtime.platform,
      );
      return runWithOverlaySession(
        runtime.overlay,
        ctx.signal,
        { title: `如意 · 正在按下 ${badge}` },
        (signal) => runDesktopPressKey(runtime, input, signal),
        () => `已按下 ${badge}`,
      );
    },
  });
}

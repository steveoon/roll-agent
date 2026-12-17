import { StructuredToolError, defineTool } from "@roll-agent/sdk";
import { z } from "zod";
import { isAxRef, isOcrRef } from "../observation-store.ts";
import { formatTypePreview, runWithOverlaySession } from "../overlay.ts";
import type { DesktopRuntime } from "../runtime.ts";
import { CoordinateSpaceSchema, normalizeKeyCombo } from "./schemas.ts";
import {
  assertFrontmostMatchesExpectedWindow,
  dispatchGuardedKey,
  dispatchPhysicalClick,
  focusAndResolveCoordinatePoint,
  focusAndResolveOcrPoint,
  type TargetWindowContext,
} from "./targeting.ts";

const PASTE_SETTLE_MS = 180;

export const TypeInputSchema = z
  .object({
    text: z.string().min(1).describe("要输入的文本（完整支持中文、标点、换行与 emoji）"),
    ref: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("可选目标输入框引用（@snap:eN 或 ocr_...）；省略则向当前焦点直接输入"),
    x: z.number().optional().describe("可选点击聚焦坐标 X（逻辑坐标 pt）"),
    y: z.number().optional().describe("可选点击聚焦坐标 Y（逻辑坐标 pt）"),
    coordinateSpace: CoordinateSpaceSchema.optional().describe(
      "x/y 坐标系：window（默认，始终相对完整目标窗口左上角）、region（相对最近局部裁剪图左上角）或 screen（全局绝对坐标）",
    ),
    clearFirst: z.boolean().optional().describe("输入前是否先清空当前输入框内容，默认 false"),
    method: z
      .enum(["auto", "paste", "ax"])
      .optional()
      .describe("输入方式：auto（默认，中文/自绘输入框自动使用安全剪贴板粘贴）、paste、ax"),
    submit: z
      .boolean()
      .optional()
      .describe("输入后是否按下回车键，默认 false（避免未核对即发送消息）"),
  })
  .refine((value) => (value.x === undefined) === (value.y === undefined), {
    message: "x 和 y 必须同时提供或同时省略",
  });

export type TypeInput = z.infer<typeof TypeInputSchema>;

const OutputSchema = z.object({
  typed: z.boolean(),
  method: z.enum(["ax-set-value", "ax-type", "clipboard-paste"]),
  length: z.number(),
  submitted: z.boolean(),
  elapsedMs: z.number().optional(),
  clipboardRestored: z.boolean().optional(),
});

function isPureAsciiSingleLine(text: string): boolean {
  return /^[\x20-\x7e]+$/u.test(text);
}

export async function runDesktopType(
  runtime: DesktopRuntime,
  input: TypeInput,
  signal?: AbortSignal,
  context?: TargetWindowContext,
): Promise<z.infer<typeof OutputSchema>> {
  const start = performance.now();
  const method = input.method ?? "auto";
  const clearFirst = input.clearFirst ?? false;
  const submit = input.submit ?? false;
  const primaryMod = runtime.platform === "darwin" ? "cmd" : "ctrl";

  // 路径 1：原生 AX 无头控件写入（不动用户鼠标与剪贴板；支持 clearFirst 中文/多行 AXSetValue 与 ASCII typeRef）
  if (
    input.ref &&
    isAxRef(input.ref) &&
    (method === "ax" || (method === "auto" && (clearFirst || isPureAsciiSingleLine(input.text))))
  ) {
    const axMatch = runtime.observations.findAxRef(input.ref);
    const axWindow = axMatch?.window ?? runtime.observations.findWindowByAxRef(input.ref);
    const isSensitiveField =
      axMatch?.element.role !== undefined && /secure|password/iu.test(axMatch.element.role);
    if (axWindow) {
      runtime.overlay.showWindowHalo(axWindow.bounds);
    }
    if (
      axMatch?.element.bounds &&
      axMatch.element.bounds.width > 1 &&
      axMatch.element.bounds.height > 1
    ) {
      const b = axMatch.element.bounds;
      runtime.overlay.showHighlight(b, 360);
      runtime.overlay.moveCursor(Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2), {
        label: "无头输入",
      });
    }
    try {
      if (clearFirst) {
        await runtime.client.setValueRef(input.ref, input.text, signal);
      } else {
        await runtime.client.typeRef(input.ref, input.text, {
          ...(signal ? { signal } : {}),
        });
      }
      runtime.overlay.showTypeBadge(input.text, { sensitive: isSensitiveField });

      if (submit) {
        if (axWindow) {
          await runtime.client.pressKey(normalizeKeyCombo("return", runtime.platform), {
            windowId: axWindow.id,
            headed: false,
            ...(signal ? { signal } : {}),
          });
        } else {
          await runtime.client.clickRef(input.ref, {
            headed: true,
            ...(signal ? { signal } : {}),
          });
          await runtime.sleep(60, signal);
          await runtime.client.pressKey(normalizeKeyCombo("return", runtime.platform), {
            headed: true,
            ...(signal ? { signal } : {}),
          });
        }
      }

      return {
        typed: true,
        method: clearFirst ? ("ax-set-value" as const) : ("ax-type" as const),
        length: input.text.length,
        submitted: submit,
        elapsedMs: Math.round(performance.now() - start),
      };
    } catch (error) {
      if (method === "ax") {
        throw error;
      }
      // auto 模式下 AX 写入失败优雅回退到点击 + 剪贴板粘贴
    }
  } else if (method === "ax") {
    throw new StructuredToolError({
      code: "invalid_input",
      message: "method='ax' 需要提供有效的 AX 引用（@snap:eN）。",
    });
  }

  // 路径 2：先按需点击聚焦目标控件，再通过高速安全剪贴板粘贴输入
  let guardWindow = context?.expectedWindow;
  if (input.ref) {
    if (isAxRef(input.ref)) {
      guardWindow =
        runtime.observations.findAxRef(input.ref)?.window ??
        runtime.observations.findWindowByAxRef(input.ref) ??
        guardWindow;
      await runtime.client.clickRef(input.ref, {
        headed: true,
        ...(signal ? { signal } : {}),
      });
      await runtime.sleep(60, signal);
    } else if (isOcrRef(input.ref)) {
      const resolved = await focusAndResolveOcrPoint(runtime, input.ref, signal);
      if (resolved.window) {
        guardWindow = resolved.window;
        runtime.overlay.showWindowHalo(resolved.window.bounds);
      }
      if (resolved.elementBounds) {
        runtime.overlay.showHighlight(resolved.elementBounds, 360);
      }
      runtime.overlay.moveCursor(resolved.point.x, resolved.point.y, {
        label: "聚焦输入框",
      });
      if (runtime.overlay.cursorGlideMs > 0) {
        await runtime.sleep(runtime.overlay.cursorGlideMs, signal);
      }
      runtime.overlay.showClickRipple(resolved.point.x, resolved.point.y, {
        button: "left",
        clickCount: 1,
      });
      await dispatchPhysicalClick(
        runtime,
        resolved.point,
        {
          actionLabel: "聚焦输入框",
          ...(resolved.window !== undefined ? { expectedPid: resolved.window.pid } : {}),
        },
        signal,
      );
      await runtime.sleep(60, signal);
    } else {
      throw new StructuredToolError({
        code: "invalid_ref",
        message: `无法识别的引用格式「${input.ref}」。`,
      });
    }
  } else if (input.x !== undefined && input.y !== undefined) {
    const resolved = await focusAndResolveCoordinatePoint(
      runtime,
      input.x,
      input.y,
      input.coordinateSpace ?? "window",
      signal,
      context,
    );
    if (resolved.window) {
      guardWindow = resolved.window;
      runtime.overlay.showWindowHalo(resolved.window.bounds);
    }
    runtime.overlay.moveCursor(resolved.point.x, resolved.point.y, { label: "聚焦输入框" });
    if (runtime.overlay.cursorGlideMs > 0) {
      await runtime.sleep(runtime.overlay.cursorGlideMs, signal);
    }
    runtime.overlay.showClickRipple(resolved.point.x, resolved.point.y, {
      button: "left",
      clickCount: 1,
    });
    await dispatchPhysicalClick(
      runtime,
      resolved.point,
      {
        actionLabel: "聚焦输入框",
        ...(resolved.window !== undefined ? { expectedPid: resolved.window.pid } : {}),
      },
      signal,
    );
    await runtime.sleep(60, signal);
  }

  // 已经在目标前台聚焦状态时，不向 pressKey 传 --window-id，避免触发 agent-desktop 冗长 focus 校验与假阴性
  if (clearFirst) {
    await dispatchGuardedKey(
      runtime,
      `${primaryMod}+a`,
      {
        ...(guardWindow !== undefined ? { expectedWindow: guardWindow } : {}),
        actionLabel: "清空输入框",
      },
      signal,
    );
    await runtime.sleep(30, signal);
    await dispatchGuardedKey(
      runtime,
      "backspace",
      {
        ...(guardWindow !== undefined ? { expectedWindow: guardWindow } : {}),
        actionLabel: "删除旧文本",
      },
      signal,
    );
    await runtime.sleep(30, signal);
  }

  const refAxRole =
    input.ref && isAxRef(input.ref)
      ? runtime.observations.findAxRef(input.ref)?.element.role
      : undefined;
  const sensitiveInput = refAxRole !== undefined && /secure|password/iu.test(refAxRole);
  runtime.overlay.showTypeBadge(input.text, { sensitive: sensitiveInput });
  await assertFrontmostMatchesExpectedWindow(runtime, guardWindow, "文本输入", signal);
  const previousClipboard = await runtime.client.clipboardGetText(signal);
  const needsClipboardSwap = previousClipboard !== input.text;
  let clipboardRestored: boolean | undefined;

  try {
    if (needsClipboardSwap) {
      await runtime.client.clipboardSetText(input.text, signal);
      await runtime.sleep(30, signal);
    }
    // 真正派发 Cmd+V 前一刻通过统一守卫核验焦点，中止时仍由 finally 恢复剪贴板
    await dispatchGuardedKey(
      runtime,
      `${primaryMod}+v`,
      {
        ...(guardWindow !== undefined ? { expectedWindow: guardWindow } : {}),
        actionLabel: "粘贴输入",
      },
      signal,
    );
    await runtime.sleep(PASTE_SETTLE_MS, signal);
  } finally {
    if (needsClipboardSwap && previousClipboard !== undefined) {
      try {
        await runtime.client.clipboardSetText(previousClipboard);
        clipboardRestored = true;
      } catch {
        clipboardRestored = false;
      }
    }
  }

  if (submit) {
    await dispatchGuardedKey(
      runtime,
      normalizeKeyCombo("return", runtime.platform),
      {
        ...(guardWindow !== undefined ? { expectedWindow: guardWindow } : {}),
        actionLabel: "回车提交",
      },
      signal,
    );
  }

  return {
    typed: true,
    method: "clipboard-paste" as const,
    length: input.text.length,
    submitted: submit,
    elapsedMs: Math.round(performance.now() - start),
    ...(clipboardRestored !== undefined ? { clipboardRestored } : {}),
  };
}

export function createDesktopTypeTool(runtime: DesktopRuntime) {
  return defineTool({
    name: "desktop_type",
    description:
      "向桌面应用输入任意文本（完美支持中文、多行和 emoji）。macOS 下走原生高速剪贴板粘贴并自动恢复原剪贴板，默认不自动回车。",
    input: TypeInputSchema,
    output: OutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (input, ctx) =>
      runWithOverlaySession(
        runtime.overlay,
        ctx.signal,
        {
          title: `如意 · ${formatTypePreview(input.text)}`,
        },
        (signal) => runDesktopType(runtime, input, signal),
        (res) => `已完成输入（${String(res.length)} 字）`,
      ),
  });
}

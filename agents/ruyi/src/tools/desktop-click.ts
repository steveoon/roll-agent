import { StructuredToolError, defineTool } from "@roll-agent/sdk";
import { z } from "zod";
import { isAxRef, isOcrRef } from "../observation-store.ts";
import { runWithOverlaySession } from "../overlay.ts";
import type { DesktopRuntime } from "../runtime.ts";
import { CoordinateSpaceSchema } from "./schemas.ts";
import {
  dispatchPhysicalClick,
  focusAndResolveCoordinatePoint,
  focusAndResolveOcrPoint,
  type TargetWindowContext,
} from "./targeting.ts";

export const ClickInputSchema = z
  .object({
    ref: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("元素引用：AX 引用（@snap:eN）或 OCR 文本引用（ocr_...）"),
    x: z.number().optional().describe("点击横坐标（无 ref 时必填，逻辑坐标 pt）"),
    y: z.number().optional().describe("点击纵坐标（无 ref 时必填，逻辑坐标 pt）"),
    coordinateSpace: CoordinateSpaceSchema.optional().describe(
      "x/y 坐标系：window（默认，始终相对完整目标窗口左上角，不受 region 裁剪影响）、region（显式相对最近局部裁剪图左上角）或 screen（全局屏幕绝对坐标）",
    ),
    button: z.enum(["left", "right", "middle"]).optional().describe("鼠标按键，默认 left"),
    clickCount: z
      .union([z.literal(1), z.literal(2)])
      .optional()
      .describe("点击次数：1 单击，2 双击"),
    modifiers: z
      .array(z.enum(["cmd", "shift", "ctrl", "alt", "meta"]))
      .optional()
      .describe("点击时按住的修饰键"),
    headed: z
      .boolean()
      .optional()
      .describe("对 AX ref 是否强制使用物理鼠标点击（OCR/坐标点击始终走物理点击）"),
  })
  .refine((value) => value.ref !== undefined || (value.x !== undefined && value.y !== undefined), {
    message: "必须提供 ref，或同时提供 x 与 y 坐标",
  });

export type ClickInput = z.infer<typeof ClickInputSchema>;

const OutputSchema = z.object({
  clicked: z.boolean(),
  method: z.enum(["ax-ref", "ocr-ref", "coordinates"]),
  target: z.string(),
  cursorRestored: z.boolean().optional(),
  elapsedMs: z.number().optional(),
  screenPoint: z.object({ x: z.number(), y: z.number() }).optional(),
});

export async function runDesktopClick(
  runtime: DesktopRuntime,
  input: ClickInput,
  signal?: AbortSignal,
  context?: TargetWindowContext,
): Promise<z.infer<typeof OutputSchema>> {
  const start = performance.now();
  const button = input.button ?? "left";
  const clickCount = input.clickCount ?? 1;

  if (input.ref) {
    if (isAxRef(input.ref)) {
      if (button === "middle" || (input.modifiers && input.modifiers.length > 0)) {
        throw new StructuredToolError({
          code: "invalid_input",
          message: "AX 引用暂不支持中键或修饰键点击，请改传 x/y 坐标执行物理点击。",
        });
      }
      // 读取缓存 AX 控件几何坐标驱动纯视觉虚拟光标，后台无头 AXPress 完全不动用户物理鼠标
      const axMatch = runtime.observations.findAxRef(input.ref);
      let visualCenter: { readonly x: number; readonly y: number } | undefined;
      if (axMatch?.window) {
        runtime.overlay.showWindowHalo(axMatch.window.bounds);
      }
      if (
        axMatch?.element.bounds &&
        axMatch.element.bounds.width > 1 &&
        axMatch.element.bounds.height > 1
      ) {
        const b = axMatch.element.bounds;
        visualCenter = {
          x: Math.round(b.x + b.width / 2),
          y: Math.round(b.y + b.height / 2),
        };
        const axLabel = axMatch.element.name
          ? `点击「${axMatch.element.name.length > 10 ? `${axMatch.element.name.slice(0, 10)}…` : axMatch.element.name}」`
          : "无头点击";
        runtime.overlay.showHighlight(b, 380);
        runtime.overlay.moveCursor(visualCenter.x, visualCenter.y, { label: axLabel });
        if (runtime.overlay.cursorGlideMs > 0) {
          await runtime.sleep(runtime.overlay.cursorGlideMs, signal);
        }
        runtime.overlay.showClickRipple(visualCenter.x, visualCenter.y, { button, clickCount });
      }
      await runtime.client.clickRef(input.ref, {
        button,
        clickCount,
        ...(input.headed !== undefined ? { headed: input.headed } : {}),
        ...(signal ? { signal } : {}),
      });
      return {
        clicked: true,
        method: "ax-ref" as const,
        target: axMatch?.element.name ? `${input.ref} (${axMatch.element.name})` : input.ref,
        cursorRestored: true,
        elapsedMs: Math.round(performance.now() - start),
        ...(visualCenter !== undefined ? { screenPoint: visualCenter } : {}),
      };
    }

    if (isOcrRef(input.ref)) {
      const resolved = await focusAndResolveOcrPoint(runtime, input.ref, signal);
      if (resolved.window) {
        runtime.overlay.showWindowHalo(resolved.window.bounds);
      }
      if (resolved.elementBounds) {
        runtime.overlay.showHighlight(resolved.elementBounds, 380);
      }
      const shortText =
        resolved.element.text.length > 10
          ? `${resolved.element.text.slice(0, 10)}…`
          : resolved.element.text;
      runtime.overlay.moveCursor(resolved.point.x, resolved.point.y, {
        label: `点击「${shortText}」`,
      });
      if (runtime.overlay.cursorGlideMs > 0) {
        await runtime.sleep(runtime.overlay.cursorGlideMs, signal);
      }
      runtime.overlay.showClickRipple(resolved.point.x, resolved.point.y, { button, clickCount });
      const { cursorRestored } = await dispatchPhysicalClick(
        runtime,
        resolved.point,
        {
          button,
          clickCount,
          ...(input.modifiers !== undefined ? { modifiers: input.modifiers } : {}),
          ...(resolved.window !== undefined ? { expectedPid: resolved.window.pid } : {}),
        },
        signal,
      );
      return {
        clicked: true,
        method: "ocr-ref" as const,
        target: `${input.ref} (${resolved.element.text})`,
        ...(cursorRestored !== undefined ? { cursorRestored } : {}),
        elapsedMs: Math.round(performance.now() - start),
        screenPoint: resolved.point,
      };
    }

    throw new StructuredToolError({
      code: "invalid_ref",
      message: `无法识别的引用格式「${input.ref}」，期望 @snap:eN 或 ocr_...。`,
    });
  }

  const x = input.x!;
  const y = input.y!;
  const resolved = await focusAndResolveCoordinatePoint(
    runtime,
    x,
    y,
    input.coordinateSpace ?? "window",
    signal,
    context,
  );
  if (resolved.window) {
    runtime.overlay.showWindowHalo(resolved.window.bounds);
  }
  runtime.overlay.moveCursor(resolved.point.x, resolved.point.y, {
    label: button === "right" ? "右键点击" : clickCount === 2 ? "双击" : "点击",
  });
  if (runtime.overlay.cursorGlideMs > 0) {
    await runtime.sleep(runtime.overlay.cursorGlideMs, signal);
  }
  runtime.overlay.showClickRipple(resolved.point.x, resolved.point.y, { button, clickCount });
  const { cursorRestored } = await dispatchPhysicalClick(
    runtime,
    resolved.point,
    {
      button,
      clickCount,
      ...(input.modifiers !== undefined ? { modifiers: input.modifiers } : {}),
      ...(resolved.window !== undefined ? { expectedPid: resolved.window.pid } : {}),
    },
    signal,
  );
  return {
    clicked: true,
    method: "coordinates" as const,
    target: `${resolved.resolvedFrom}(${String(x)},${String(y)})`,
    ...(cursorRestored !== undefined ? { cursorRestored } : {}),
    elapsedMs: Math.round(performance.now() - start),
    screenPoint: resolved.point,
  };
}

export function createDesktopClickTool(runtime: DesktopRuntime) {
  return defineTool({
    name: "desktop_click",
    description:
      "点击桌面元素：支持 AX 引用（@snap:eN）、OCR 文本引用（ocr_...，支持弹窗/下拉浮层免主窗校验）或逻辑坐标（x, y），支持单击、双击、右键与修饰键。",
    input: ClickInputSchema,
    output: OutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (input, ctx) =>
      runWithOverlaySession(
        runtime.overlay,
        ctx.signal,
        {
          title: `如意 · 正在点击${input.ref ? ` ${input.ref}` : ` (${String(input.x)}, ${String(input.y)})`}`,
        },
        (signal) => runDesktopClick(runtime, input, signal),
        (res) => `已完成点击：${res.target}`,
      ),
  });
}

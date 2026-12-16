import { StructuredToolError, defineTool } from "@roll-agent/sdk";
import { z } from "zod";
import { isOcrRef } from "../observation-store.ts";
import { runWithOverlaySession } from "../overlay.ts";
import type { DesktopRuntime } from "../runtime.ts";
import { CoordinateSpaceSchema } from "./schemas.ts";
import {
  ensurePointInteractiveOnWindow,
  ensureWindowAppActive,
  fetchLiveWindow,
  focusAndResolveCoordinatePoint,
  focusAndResolveOcrPoint,
  type TargetWindowContext,
} from "./targeting.ts";

export const ScrollInputSchema = z
  .object({
    direction: z.enum(["up", "down", "left", "right"]).describe("滚动方向"),
    amount: z.number().int().min(1).max(50).optional().describe("滚动幅度（行数），默认 5"),
    ref: z.string().trim().min(1).optional().describe("可选 OCR 引用（ocr_...），在该位置执行滚动"),
    x: z.number().optional().describe("可选滚动位置横坐标（逻辑坐标 pt）"),
    y: z.number().optional().describe("可选滚动位置纵坐标（逻辑坐标 pt）"),
    coordinateSpace: CoordinateSpaceSchema.optional().describe(
      "x/y 坐标系：window（默认，始终相对完整目标窗口左上角）、region（相对最近局部裁剪图左上角）或 screen（全局绝对坐标）",
    ),
  })
  .refine((value) => (value.x === undefined) === (value.y === undefined), {
    message: "x 和 y 必须同时提供或同时省略",
  });

export type ScrollInput = z.infer<typeof ScrollInputSchema>;

const OutputSchema = z.object({
  scrolled: z.boolean(),
  direction: z.enum(["up", "down", "left", "right"]),
  amount: z.number(),
  elapsedMs: z.number().optional(),
  screenPoint: z.object({ x: z.number(), y: z.number() }),
});

export async function runDesktopScroll(
  runtime: DesktopRuntime,
  input: ScrollInput,
  signal?: AbortSignal,
  context?: TargetWindowContext,
): Promise<z.infer<typeof OutputSchema>> {
  const start = performance.now();
  const amount = input.amount ?? 5;
  let screenPoint: { readonly x: number; readonly y: number };

  if (input.ref) {
    if (!isOcrRef(input.ref)) {
      throw new StructuredToolError({
        code: "invalid_ref",
        message: "desktop_scroll 的 ref 仅支持 OCR 引用（ocr_...），或直接传 x/y 坐标。",
      });
    }
    const resolved = await focusAndResolveOcrPoint(runtime, input.ref, signal);
    screenPoint = resolved.point;
  } else if (input.x !== undefined && input.y !== undefined) {
    const resolved = await focusAndResolveCoordinatePoint(
      runtime,
      input.x,
      input.y,
      input.coordinateSpace ?? "window",
      signal,
      context,
    );
    screenPoint = resolved.point;
  } else {
    const latest = runtime.observations.latest();
    const targetWindow = context?.expectedWindow ?? latest?.window;
    let bounds = targetWindow?.bounds ?? latest?.captureBounds;
    if (!bounds) {
      throw new StructuredToolError({
        code: "no_observation",
        message: "缺少滚动目标位置：请先调用 desktop_observe，或显式传入 x/y 坐标。",
      });
    }
    let liveWindow = targetWindow;
    if (targetWindow) {
      await ensureWindowAppActive(runtime, targetWindow, { ...(signal ? { signal } : {}) });
      liveWindow = await fetchLiveWindow(runtime, targetWindow, signal);
      if (!liveWindow) {
        throw new StructuredToolError({
          code: "window_not_found",
          message: `目标窗口 ${targetWindow.appName} (${targetWindow.id}) 已关闭或不可见，请重新观察桌面。`,
        });
      }
      bounds = liveWindow.bounds;
    }
    screenPoint = {
      x: Math.round(bounds.x + bounds.width / 2),
      y: Math.round(bounds.y + bounds.height / 2),
    };
    if (liveWindow) {
      await ensurePointInteractiveOnWindow(runtime, liveWindow, screenPoint, signal);
    }
  }

  const dx = input.direction === "right" ? amount : input.direction === "left" ? -amount : 0;
  const dy = input.direction === "up" ? amount : input.direction === "down" ? -amount : 0;

  runtime.overlay.moveCursor(screenPoint.x, screenPoint.y, { label: "滚动" });
  if (runtime.overlay.cursorGlideMs > 0) {
    await runtime.sleep(Math.min(runtime.overlay.cursorGlideMs, 100), signal);
  }
  runtime.overlay.showScrollBadge(screenPoint.x, screenPoint.y, input.direction, amount);

  await runtime.client.mouseWheel(screenPoint.x, screenPoint.y, {
    dx,
    dy,
    ...(signal ? { signal } : {}),
  });

  return {
    scrolled: true,
    direction: input.direction,
    amount,
    elapsedMs: Math.round(performance.now() - start),
    screenPoint,
  };
}

export function createDesktopScrollTool(runtime: DesktopRuntime) {
  return defineTool({
    name: "desktop_scroll",
    description: "在指定元素、坐标或最近观察窗口的中心位置执行鼠标滚轮滚动（支持上下左右滚动）。",
    input: ScrollInputSchema,
    output: OutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (input, ctx) =>
      runWithOverlaySession(
        runtime.overlay,
        ctx.signal,
        {
          title: `如意 · 正在向${input.direction === "up" ? "上" : input.direction === "down" ? "下" : input.direction === "left" ? "左" : "右"}滚动`,
        },
        (signal) => runDesktopScroll(runtime, input, signal),
        () => "已完成滚动操作",
      ),
  });
}

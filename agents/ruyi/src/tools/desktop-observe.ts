import { StructuredToolError, defineTool, type ToolResultImage } from "@roll-agent/sdk";
import { z } from "zod";
import type { DesktopSnapshotData, DesktopWindow, Rect } from "../client.ts";
import { indexAxTree } from "../observation-store.ts";
import { runWithOverlaySession } from "../overlay.ts";
import type { DesktopRuntime } from "../runtime.ts";
import type { OcrElement } from "../vision.ts";
import { McpImageSchema, RectSchema, WindowSummarySchema, formatCompactAxTree } from "./schemas.ts";

const SPARSE_AX_REF_THRESHOLD = 10;

const SECURITY_ALERT_PATTERNS: readonly RegExp[] = [
  /为了你的账号安全/u,
  /请重新登录/u,
  /账号安全提示/u,
  /扫码登录/u,
  /请进行安全验证/u,
  /登录已失效/u,
];

export function detectSecurityAlert(ocrBlocks: readonly OcrElement[]): string | undefined {
  const matchedTexts: string[] = [];
  for (const block of ocrBlocks) {
    if (SECURITY_ALERT_PATTERNS.some((pattern) => pattern.test(block.text))) {
      matchedTexts.push(block.text);
    }
  }
  if (matchedTexts.length === 0) return undefined;
  return `检测到疑似登录失效或账号安全弹窗（${matchedTexts.slice(0, 3).join(" / ")}），请立即停止自动点击和输入，交由用户手动处理。`;
}

export const ObserveInputSchema = z.object({
  app: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("目标应用名（支持中英文如 '微信'/'WeChat'）；省略则观察当前焦点窗口"),
  windowId: z.string().trim().min(1).optional().describe("指定窗口 ID（优先于 app）"),
  screen: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("观察整块屏幕（0 为主屏）；传此项时不限定单个窗口"),
  region: RectSchema.optional().describe(
    "可选局部裁剪观察区域（窗口/屏幕内逻辑坐标 x,y,width,height），显著加快 OCR 并减少图片 Token",
  ),
  includeAx: z
    .boolean()
    .optional()
    .describe("是否读取无障碍交互元素树（@snap:eN）；默认自动（已确认稀疏 AX 的应用自动跳过提速）"),
  interactiveOnly: z
    .boolean()
    .optional()
    .describe("AX 树是否仅保留可交互控件，默认 true；需看静态 AX 文字时设 false"),
  maxDepth: z.number().int().min(1).max(20).optional().describe("AX 树最大遍历深度，默认 6"),
  rootRef: z.string().trim().min(1).optional().describe("从指定 AX ref 开始局部钻取"),
  includeImage: z
    .boolean()
    .optional()
    .describe("是否通过多模态图像通道返回当前画面截图，默认 true"),
  ocr: z
    .enum(["auto", "always", "never"])
    .optional()
    .describe(
      "本地 Vision OCR 策略：auto（默认，在 AX 节点稀少如微信/自绘应用或全屏时自动启用）、always、never",
    ),
  maxImageEdge: z
    .number()
    .int()
    .min(320)
    .max(2560)
    .optional()
    .describe("返回截图的最长边像素上限，默认 1280"),
});

export type ObserveInput = z.infer<typeof ObserveInputSchema>;

const OcrBlockSchema = z.object({
  ref: z.string(),
  text: z.string(),
  bounds: RectSchema,
});

export const ObserveOutputSchema = z.object({
  observationId: z.string(),
  elapsedMs: z.number().optional(),
  window: WindowSummarySchema.optional(),
  coordinateSpace: z
    .object({
      origin: z.enum(["window", "display"]),
      width: z.number(),
      height: z.number(),
      screenOffset: z.object({ x: z.number(), y: z.number() }),
      cropped: z.boolean().optional(),
      cropRegion: RectSchema.optional(),
      hint: z.string(),
    })
    .optional(),
  ax: z
    .object({
      snapshotId: z.string(),
      refCount: z.number(),
      complete: z.boolean(),
      truncated: z.boolean(),
      tree: z.array(z.string()),
    })
    .optional(),
  axSkippedReason: z.string().optional(),
  axError: z.string().optional(),
  ocr: z.array(OcrBlockSchema).optional(),
  ocrNotice: z.string().optional(),
  securityAlert: z.string().optional(),
  mcpImages: z.array(McpImageSchema).optional(),
});

export type ObserveOutput = z.infer<typeof ObserveOutputSchema>;

export async function runDesktopObserve(
  runtime: DesktopRuntime,
  input: ObserveInput,
  signal?: AbortSignal,
): Promise<ObserveOutput> {
  const start = performance.now();
  const observationId = runtime.observations.nextObservationId();
  const includeImage = input.includeImage ?? true;
  const ocrMode = input.ocr ?? "auto";

  let targetWindow: DesktopWindow | undefined;
  if (input.screen === undefined) {
    targetWindow = await runtime.client.resolveTargetWindow(
      {
        ...(input.app !== undefined ? { app: input.app } : {}),
        ...(input.windowId !== undefined ? { windowId: input.windowId } : {}),
        includeHidden: input.windowId !== undefined,
      },
      signal,
    );
    if (!targetWindow) {
      throw new StructuredToolError({
        code: "window_not_found",
        message:
          input.app !== undefined
            ? `未找到应用「${input.app}」的可见窗口。请先调用 desktop_focus 启动/前置该应用，或调用 desktop_list_windows 查看当前窗口。`
            : "未找到可观察的可见窗口。",
      });
    }
  }

  // 若未显式要求 includeAx，且本会话已确认该应用属于稀疏 AX（如微信仅 3 个节点），自动跳过无效 AX 扫描以提速并减噪
  const knownSparseAx =
    targetWindow !== undefined &&
    input.includeAx === undefined &&
    input.rootRef === undefined &&
    runtime.observations.isKnownSparseAxApp(targetWindow.appName);
  const includeAx =
    input.screen !== undefined ? false : knownSparseAx ? false : (input.includeAx ?? true);
  const axSkippedReason =
    knownSparseAx && targetWindow !== undefined
      ? `已缓存 ${targetWindow.appName} 为稀疏 AX 应用，自动跳过 AX 遍历直走视觉/OCR 通道（如需强制扫描可传 includeAx: true）。`
      : undefined;

  let axData: DesktopSnapshotData | undefined;
  let axError: string | undefined;
  let fullBounds: Rect | undefined = targetWindow?.bounds;
  let captureBounds: Rect | undefined = targetWindow?.bounds;
  let visualCaptured = false;
  let ocrBlocks: readonly OcrElement[] = [];
  let ocrNotice: string | undefined;
  let image: ToolResultImage | undefined;

  const runAxSnapshot = async (): Promise<void> => {
    if (!includeAx || !targetWindow) return;
    try {
      axData = await runtime.client.snapshot({
        windowId: targetWindow.id,
        ...(input.interactiveOnly !== undefined ? { interactiveOnly: input.interactiveOnly } : {}),
        maxDepth: input.maxDepth ?? 6,
        ...(input.rootRef !== undefined ? { rootRef: input.rootRef } : {}),
        ...(signal ? { signal } : {}),
      });
      if (input.rootRef === undefined && (input.interactiveOnly ?? true)) {
        runtime.observations.recordAxRefCount(targetWindow.appName, axData.refCount);
      }
    } catch (error) {
      axError = error instanceof Error ? error.message : String(error);
    }
  };

  const runVisualCapture = async (runOcr: boolean): Promise<void> => {
    if (!includeImage && !runOcr) return;
    if (targetWindow) {
      runtime.overlay.showWindowHalo(targetWindow.bounds);
    }
    const visual = await runtime.capture({
      client: runtime.client,
      observationId,
      ...(targetWindow !== undefined ? { window: targetWindow } : {}),
      ...(input.screen !== undefined ? { screenIndex: input.screen } : {}),
      ...(input.region !== undefined ? { region: input.region } : {}),
      includeImage,
      runOcr,
      ...(input.maxImageEdge !== undefined ? { maxImageEdge: input.maxImageEdge } : {}),
      ...(signal ? { signal } : {}),
    });
    fullBounds = visual.fullBounds ?? targetWindow?.bounds ?? visual.captureBounds;
    captureBounds = visual.captureBounds;
    visualCaptured = true;
    ocrBlocks = visual.ocrBlocks;
    ocrNotice = visual.ocrNotice;
    image = visual.image;
  };

  let shouldRunOcr: boolean;
  // 当 OCR 策略不依赖 AX refCount（显式 always/never，或已跳过 AX）时，并行执行 AX 遍历与截屏分析，省去串行等待
  if (ocrMode !== "auto" || !includeAx || input.screen !== undefined) {
    shouldRunOcr =
      ocrMode === "always" || (ocrMode === "auto" && (!includeAx || input.screen !== undefined));
    await Promise.all([runAxSnapshot(), runVisualCapture(shouldRunOcr)]);
  } else {
    await runAxSnapshot();
    shouldRunOcr = axData === undefined || axData.refCount < SPARSE_AX_REF_THRESHOLD;
    await runVisualCapture(shouldRunOcr);
  }

  const ocrByRef = new Map<string, OcrElement>();
  for (const block of ocrBlocks) {
    ocrByRef.set(block.ref, block);
  }

  const isCropped = input.region !== undefined && visualCaptured && captureBounds !== undefined;
  runtime.observations.record({
    id: observationId,
    ...(targetWindow !== undefined ? { window: targetWindow } : {}),
    ...(fullBounds !== undefined ? { fullBounds } : {}),
    ...(captureBounds !== undefined ? { captureBounds } : {}),
    ...(isCropped ? { cropped: true } : {}),
    ...(axData?.snapshotId ? { axSnapshotId: axData.snapshotId } : {}),
    ...(axData?.tree ? { axByRef: indexAxTree(axData.tree) } : {}),
    ocrByRef,
  });

  const compactAx = axData ? formatCompactAxTree(axData.tree, targetWindow?.bounds) : undefined;
  const spaceOrigin = input.screen !== undefined ? ("display" as const) : ("window" as const);
  const securityAlert = shouldRunOcr ? detectSecurityAlert(ocrBlocks) : undefined;
  const referenceBounds =
    spaceOrigin === "window" && targetWindow ? targetWindow.bounds : (fullBounds ?? captureBounds);
  const cropRegion =
    isCropped && captureBounds && referenceBounds
      ? {
          x: Math.round(captureBounds.x - referenceBounds.x),
          y: Math.round(captureBounds.y - referenceBounds.y),
          width: Math.round(captureBounds.width),
          height: Math.round(captureBounds.height),
        }
      : undefined;

  return {
    observationId,
    elapsedMs: Math.round(performance.now() - start),
    ...(targetWindow
      ? {
          window: {
            id: targetWindow.id,
            appName: targetWindow.appName,
            title: targetWindow.title,
            pid: targetWindow.pid,
            bounds: targetWindow.bounds,
            isFocused: targetWindow.isFocused,
          },
        }
      : {}),
    ...(referenceBounds
      ? {
          coordinateSpace: {
            origin: spaceOrigin,
            width: Math.round(referenceBounds.width),
            height: Math.round(referenceBounds.height),
            screenOffset: {
              x: Math.round(referenceBounds.x),
              y: Math.round(referenceBounds.y),
            },
            ...(isCropped ? { cropped: true } : {}),
            ...(cropRegion !== undefined ? { cropRegion } : {}),
            hint:
              spaceOrigin === "window"
                ? isCropped
                  ? "当前为窗口局部裁剪观察：无论是否裁剪，coordinateSpace='window' 与 ocr[].bounds、region 入参均统一以完整窗口左上角 (0,0) 为原点；仅按本裁剪图左上角量取坐标时才传 coordinateSpace='region'，文字点击优先直接传 ocr_... 引用。"
                  : "点击或滚动时优先传 ref（@snap:eN 或 ocr_...）；若传 x/y，默认 coordinateSpace='window' 始终以完整窗口左上角 (0,0) 为原点，'screen' 以主屏左上角 (0,0) 为全局绝对原点。"
                : isCropped
                  ? "当前为显示器局部裁剪观察：coordinateSpace='window' 与 ocr[].bounds 均以整块显示器左上角（screenOffset）为原点；按本裁剪图左上角量取坐标时传 coordinateSpace='region'，传 'screen' 以主屏 (0,0) 为全局绝对原点。"
                  : "当前观察整块显示器：传 x/y 时默认 coordinateSpace='window' 以本显示器左上角（screenOffset）为相对原点，传 'screen' 以主屏 (0,0) 为全局绝对原点。",
          },
        }
      : {}),
    ...(axData && compactAx
      ? {
          ax: {
            snapshotId: axData.snapshotId,
            refCount: axData.refCount,
            complete: axData.complete,
            truncated: compactAx.truncated,
            tree: [...compactAx.lines],
          },
        }
      : {}),
    ...(axSkippedReason !== undefined ? { axSkippedReason } : {}),
    ...(axError !== undefined ? { axError } : {}),
    ...(shouldRunOcr
      ? {
          ocr: ocrBlocks.map((block) => ({
            ref: block.ref,
            text: block.text,
            bounds: block.localBounds,
          })),
        }
      : {}),
    ...(ocrNotice !== undefined ? { ocrNotice } : {}),
    ...(securityAlert !== undefined ? { securityAlert } : {}),
    ...(image !== undefined ? { mcpImages: [image] } : {}),
  };
}

export function createDesktopObserveTool(runtime: DesktopRuntime) {
  return defineTool({
    name: "desktop_observe",
    description: [
      "融合观察指定窗口、局部区域（region）或屏幕：按需返回无障碍控件树（@snap:eN）、常驻本地 Vision OCR 文本及坐标引用（ocr_...）与多模态截图。",
      "微信等自绘/Qt 应用会自动跳过冗余 AX 遍历并启用本地 Vision OCR；支持 region 局部裁剪显著提速。检测到账号安全/重新登录弹窗时自动返回 securityAlert。",
    ].join("\n"),
    input: ObserveInputSchema,
    output: ObserveOutputSchema,
    annotations: { readOnlyHint: true },
    execute: async (input, ctx) =>
      runWithOverlaySession(
        runtime.overlay,
        ctx.signal,
        {
          title: `如意 · 正在观察「${input.app ?? (input.screen !== undefined ? `屏幕 ${String(input.screen)}` : "当前窗口")}」`,
          ...(input.region !== undefined ? { subtitle: "局部区域精准扫描中…" } : {}),
        },
        (signal) => runDesktopObserve(runtime, input, signal),
        (res) => (res.window ? `已完成「${res.window.appName}」画面采集` : "已完成画面采集"),
      ),
  });
}

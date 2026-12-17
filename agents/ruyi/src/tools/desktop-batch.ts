import { StructuredToolError, defineTool, type ToolResultImage } from "@roll-agent/sdk";
import { z } from "zod";
import type { DesktopWindow } from "../client.ts";
import { isAxRef, isOcrRef } from "../observation-store.ts";
import { formatKeyComboBadge, looksSensitiveText } from "../overlay.ts";
import type { DesktopRuntime } from "../runtime.ts";
import { runDesktopClick } from "./desktop-click.ts";
import { runDesktopFocus } from "./desktop-focus.ts";
import { ObserveOutputSchema, runDesktopObserve, type ObserveInput } from "./desktop-observe.ts";
import { runDesktopPressKey } from "./desktop-press-key.ts";
import { runDesktopScroll } from "./desktop-scroll.ts";
import { runDesktopType } from "./desktop-type.ts";
import { CoordinateSpaceSchema, McpImageSchema, RectSchema, normalizeKeyCombo } from "./schemas.ts";

const BatchStepSchema = z.object({
  action: z
    .enum(["focus", "click", "type", "press_key", "scroll", "wait"])
    .describe("动作类型：focus、click、type、press_key、scroll、wait"),
  app: z.string().trim().min(1).optional().describe("[focus/press_key] 目标应用名"),
  windowId: z.string().trim().min(1).optional().describe("[focus/press_key] 目标窗口 ID"),
  title: z.string().trim().min(1).optional().describe("[focus] 可选窗口标题关键字"),
  launchIfNotRunning: z
    .boolean()
    .optional()
    .describe("[focus] 应用未运行时是否自动启动，默认 true"),
  ref: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("[click/type/scroll] 元素引用（@snap:eN 或 ocr_...）"),
  x: z.number().optional().describe("[click/type/scroll] 逻辑横坐标 pt"),
  y: z.number().optional().describe("[click/type/scroll] 逻辑纵坐标 pt"),
  coordinateSpace: CoordinateSpaceSchema.optional().describe(
    "[click/type/scroll] x/y 坐标系：window（默认，始终相对完整窗口左上角）、region（相对局部裁剪图）或 screen（全局屏幕）",
  ),
  button: z.enum(["left", "right", "middle"]).optional().describe("[click] 鼠标按键，默认 left"),
  clickCount: z.number().int().min(1).max(2).optional().describe("[click] 点击次数 1 或 2"),
  modifiers: z
    .array(z.enum(["cmd", "shift", "ctrl", "alt", "meta"]))
    .optional()
    .describe("[click] 点击时按住的修饰键"),
  headed: z.boolean().optional().describe("[click] AX ref 是否强制走物理点击"),
  text: z.string().min(1).optional().describe("[type] 要输入的文本（完整支持中文与 emoji）"),
  clearFirst: z.boolean().optional().describe("[type] 输入前是否先全选清空，默认 false"),
  method: z.enum(["auto", "paste", "ax"]).optional().describe("[type] 输入方式，默认 auto"),
  submit: z.boolean().optional().describe("[type] 输入后是否回车，默认 false"),
  combo: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("[press_key] 按键或组合键，如 cmd+f、return、escape、down"),
  repeat: z.number().int().min(1).max(20).optional().describe("[press_key] 重复按键次数，默认 1"),
  direction: z.enum(["up", "down", "left", "right"]).optional().describe("[scroll] 滚动方向"),
  amount: z.number().int().min(1).max(50).optional().describe("[scroll] 滚动行数，默认 5"),
  ms: z
    .number()
    .int()
    .min(10)
    .max(5000)
    .optional()
    .describe("[wait] 等待毫秒数（10-5000），默认 200"),
});

export type BatchStep = z.infer<typeof BatchStepSchema>;

const ObserveAfterOptionsSchema = z.object({
  app: z.string().trim().min(1).optional().describe("收尾观察的应用名（默认沿用本批次应用）"),
  windowId: z.string().trim().min(1).optional().describe("收尾观察的窗口 ID"),
  screen: z.number().int().min(0).optional().describe("收尾观察的屏幕索引"),
  region: RectSchema.optional().describe("收尾观察的局部裁剪区域（逻辑坐标）"),
  includeAx: z.boolean().optional().describe("收尾观察是否包含 AX 树"),
  includeImage: z.boolean().optional().describe("收尾观察是否返回截图，默认 true"),
  ocr: z.enum(["auto", "always", "never"]).optional().describe("收尾观察 OCR 策略，默认 auto"),
  maxImageEdge: z.number().int().min(320).max(2560).optional().describe("收尾截图最长边上限"),
});

export const BatchInputSchema = z.object({
  intent: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .optional()
    .describe(
      "给用户展示的简短中文操作意图（如 '搜索文件传输助手'、'新建文稿并填入报告'），将实时显示在桌面顶部悬浮胶囊中",
    ),
  app: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("目标应用名；传入时自动在执行前聚焦（已在前台则 0ms 跳过），并作为收尾观察默认目标"),
  windowId: z.string().trim().min(1).optional().describe("可选目标窗口 ID"),
  steps: z
    .array(BatchStepSchema)
    .min(1)
    .max(20)
    .describe("按顺序执行的动作列表（1-20 步），建议将无需中间决策的连贯动作一次合并"),
  stopOnError: z.boolean().optional().describe("某一步失败时是否中止后续步骤，默认 true"),
  observeAfter: z
    .boolean()
    .optional()
    .describe("批量动作完成后是否自动执行一次 desktop_observe 返回最新 OCR 与截图，默认 true"),
  observeOptions: ObserveAfterOptionsSchema.optional().describe("收尾自动观察的可选参数"),
});

export type BatchInput = z.infer<typeof BatchInputSchema>;

const StepResultSchema = z.object({
  index: z.number(),
  action: z.enum(["focus", "click", "type", "press_key", "scroll", "wait"]),
  ok: z.boolean(),
  elapsedMs: z.number(),
  cursorRestored: z.boolean().optional(),
  screenPoint: z.object({ x: z.number(), y: z.number() }).optional(),
  summary: z.string().optional(),
  error: z.string().optional(),
});

const BatchObservationSchema = ObserveOutputSchema.omit({ mcpImages: true });

export const BatchOutputSchema = z.object({
  completed: z.boolean(),
  stoppedByUser: z.boolean().optional(),
  executedSteps: z.number(),
  totalSteps: z.number(),
  elapsedMs: z.number(),
  prefocused: z.boolean().optional(),
  results: z.array(StepResultSchema),
  observation: BatchObservationSchema.optional(),
  observeError: z.string().optional(),
  securityAlert: z.string().optional(),
  note: z.string().optional(),
  mcpImages: z.array(McpImageSchema).optional(),
});

export type BatchOutput = z.infer<typeof BatchOutputSchema>;

function formatErrorMessage(error: unknown): string {
  if (error instanceof StructuredToolError) {
    return `[${error.payload.code}] ${error.payload.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

const SAFETY_ABORT_ERROR_CODES = new Set([
  "focus_lost",
  "target_occluded",
  "target_out_of_bounds",
  "window_not_found",
  "timeout",
]);

function isSafetyAbortError(error: unknown): boolean {
  return error instanceof StructuredToolError && SAFETY_ABORT_ERROR_CODES.has(error.payload.code);
}

function isUserStoppedError(error: unknown): boolean {
  return error instanceof StructuredToolError && error.payload.code === "user_stopped";
}

function describeBatchStep(runtime: DesktopRuntime, step: BatchStep, fallbackApp?: string): string {
  switch (step.action) {
    case "focus":
      return `切换至「${step.app ?? fallbackApp ?? "目标窗口"}」`;
    case "click": {
      if (step.ref && isAxRef(step.ref)) {
        const axMatch = runtime.observations.findAxRef(step.ref);
        if (axMatch?.element.name) {
          const text =
            axMatch.element.name.length > 12
              ? `${axMatch.element.name.slice(0, 12)}…`
              : axMatch.element.name;
          return `点击「${text}」`;
        }
      }
      if (step.ref && isOcrRef(step.ref)) {
        const match = runtime.observations.findOcrRef(step.ref);
        if (match?.element.text) {
          const text =
            match.element.text.length > 12
              ? `${match.element.text.slice(0, 12)}…`
              : match.element.text;
          return `点击「${text}」`;
        }
      }
      if (step.ref) return `点击 ${step.ref}`;
      return `点击 (${String(Math.round(step.x ?? 0))}, ${String(Math.round(step.y ?? 0))})`;
    }
    case "type": {
      const raw = step.text ?? "";
      const axRole =
        step.ref && isAxRef(step.ref)
          ? runtime.observations.findAxRef(step.ref)?.element.role
          : undefined;
      if ((axRole && /secure|password/iu.test(axRole)) || looksSensitiveText(raw)) {
        return `输入敏感内容（${String(raw.length)} 字）`;
      }
      const flat = raw.replace(/\r?\n/gu, " ").trim();
      const clipped = flat.length > 14 ? `${flat.slice(0, 14)}…` : flat;
      return `输入「${clipped}」`;
    }
    case "press_key": {
      const normalized = normalizeKeyCombo(step.combo ?? "", runtime.platform);
      return `按下 ${formatKeyComboBadge(normalized, runtime.platform)}`;
    }
    case "scroll": {
      const dir =
        step.direction === "up"
          ? "上"
          : step.direction === "down"
            ? "下"
            : step.direction === "left"
              ? "左"
              : "右";
      return `向${dir}滚动 ${String(step.amount ?? 5)} 行`;
    }
    case "wait":
      return `等待 ${String(step.ms ?? 200)}ms`;
  }
}

function buildNextStepsPreview(
  runtime: DesktopRuntime,
  steps: readonly BatchStep[],
  currentIndex: number,
  observeAfter: boolean,
  fallbackApp?: string,
): string {
  const upcoming: string[] = [];
  for (let j = currentIndex + 1; j < steps.length && upcoming.length < 2; j += 1) {
    const nextStep = steps[j]!;
    if (nextStep.action === "wait" && j + 1 < steps.length) {
      continue;
    }
    upcoming.push(describeBatchStep(runtime, nextStep, fallbackApp));
  }
  if (upcoming.length === 0) {
    return observeAfter ? "下一步：截屏并核验画面" : "最后一步执行中";
  }
  if (observeAfter && upcoming.length === 1 && currentIndex + 2 >= steps.length) {
    upcoming.push("核验画面");
  }
  return `下一步：${upcoming.join(" → ")}`;
}

export async function runDesktopBatch(
  runtime: DesktopRuntime,
  input: BatchInput,
  externalSignal?: AbortSignal,
): Promise<BatchOutput> {
  const start = performance.now();
  const stopOnError = input.stopOnError ?? true;
  const observeAfter = input.observeAfter ?? true;
  const session = runtime.overlay.beginActionSession(externalSignal);
  const signal = session.signal;

  let activeApp = input.app;
  let activeWindowId = input.windowId;
  // 仅在批次显式声明了 windowId / app 或执行了 focus 步骤时才绑定焦点守卫目标，绝不隐式继承历史观察窗口
  let activeWindow: DesktopWindow | undefined =
    input.windowId !== undefined
      ? runtime.observations.findObservationByWindowId(input.windowId)?.window
      : undefined;
  let activeWindowBounds = activeWindow?.bounds ?? runtime.observations.latest()?.window?.bounds;
  let prefocused: boolean | undefined;
  let prefocusNote: string | undefined;
  let stoppedByUser = false;

  const titlePrefix = input.intent ? `如意 · ${input.intent}` : "如意";
  const results: Array<z.infer<typeof StepResultSchema>> = [];
  let allSucceeded = true;

  try {
    const firstStep = input.steps[0];
    if (
      (input.app !== undefined || input.windowId !== undefined) &&
      firstStep?.action !== "focus"
    ) {
      runtime.overlay.showStatus({
        title: `${titlePrefix} · 准备切换至「${input.app ?? input.windowId ?? "目标窗口"}」`,
        subtitle: buildNextStepsPreview(runtime, input.steps, -1, observeAfter, activeApp),
        progress: `0/${String(input.steps.length)}`,
        state: "acting",
        showStop: true,
        ...(activeWindowBounds ? { targetBounds: activeWindowBounds } : {}),
      });
      const focusRes = await runDesktopFocus(
        runtime,
        {
          ...(input.app !== undefined ? { app: input.app } : {}),
          ...(input.windowId !== undefined ? { windowId: input.windowId } : {}),
        },
        signal,
      );
      prefocused = true;
      prefocusNote = focusRes.note;
      if (focusRes.window) {
        activeWindow = focusRes.window;
        activeApp = focusRes.window.appName;
        activeWindowId = focusRes.window.id;
        activeWindowBounds = focusRes.window.bounds;
      }
    }

    for (let i = 0; i < input.steps.length; i += 1) {
      const step = input.steps[i]!;
      if (session.isUserStopped()) {
        stoppedByUser = true;
        allSucceeded = false;
        break;
      }
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
      }

      const stepDesc = describeBatchStep(runtime, step, activeApp);
      runtime.overlay.showStatus({
        title: input.intent ? `${input.intent} · ${stepDesc}` : `如意 · ${stepDesc}`,
        subtitle: buildNextStepsPreview(runtime, input.steps, i, observeAfter, activeApp),
        progress: `${String(i + 1)}/${String(input.steps.length)}`,
        state: "acting",
        showStop: true,
        ...(activeWindowBounds ? { targetBounds: activeWindowBounds } : {}),
      });

      const stepStart = performance.now();
      try {
        let summary: string;
        let cursorRestored: boolean | undefined;
        let screenPoint: { readonly x: number; readonly y: number } | undefined;
        const targetCtx = activeWindow ? { expectedWindow: activeWindow } : undefined;

        switch (step.action) {
          case "focus": {
            const targetApp = step.app ?? activeApp;
            const targetWindowId =
              step.windowId ?? (step.app === undefined ? activeWindowId : undefined);
            if (targetApp === undefined && targetWindowId === undefined) {
              throw new StructuredToolError({
                code: "invalid_input",
                message: `第 ${String(i + 1)} 步 focus 缺少 app 或 windowId`,
              });
            }
            const res = await runDesktopFocus(
              runtime,
              {
                ...(targetApp !== undefined ? { app: targetApp } : {}),
                ...(targetWindowId !== undefined ? { windowId: targetWindowId } : {}),
                ...(step.title !== undefined ? { title: step.title } : {}),
                ...(step.launchIfNotRunning !== undefined
                  ? { launchIfNotRunning: step.launchIfNotRunning }
                  : {}),
              },
              signal,
            );
            if (res.window) {
              activeWindow = res.window;
              activeApp = res.window.appName;
              activeWindowId = res.window.id;
              activeWindowBounds = res.window.bounds;
            } else if (targetApp !== undefined) {
              activeWindow = undefined;
              activeApp = targetApp;
            }
            summary = `聚焦 ${res.window?.appName ?? targetApp ?? targetWindowId ?? ""}${res.fastPath ? " (fastPath)" : ""}${!res.hasVisibleWindow ? " (无可见窗口，可 cmd+n 新建)" : ""}`;
            break;
          }

          case "click": {
            if (step.ref === undefined && (step.x === undefined || step.y === undefined)) {
              throw new StructuredToolError({
                code: "invalid_input",
                message: `第 ${String(i + 1)} 步 click 必须提供 ref 或同时提供 x、y`,
              });
            }
            const res = await runDesktopClick(
              runtime,
              {
                ...(step.ref !== undefined ? { ref: step.ref } : {}),
                ...(step.x !== undefined ? { x: step.x } : {}),
                ...(step.y !== undefined ? { y: step.y } : {}),
                ...(step.coordinateSpace !== undefined
                  ? { coordinateSpace: step.coordinateSpace }
                  : {}),
                ...(step.button !== undefined ? { button: step.button } : {}),
                ...(step.clickCount !== undefined
                  ? { clickCount: step.clickCount === 2 ? (2 as const) : (1 as const) }
                  : {}),
                ...(step.modifiers !== undefined ? { modifiers: step.modifiers } : {}),
                ...(step.headed !== undefined ? { headed: step.headed } : {}),
              },
              signal,
              targetCtx,
            );
            summary = `点击 ${res.target}`;
            cursorRestored = res.cursorRestored;
            screenPoint = res.screenPoint;
            break;
          }

          case "type": {
            if (step.text === undefined || step.text.length === 0) {
              throw new StructuredToolError({
                code: "invalid_input",
                message: `第 ${String(i + 1)} 步 type 缺少非空 text`,
              });
            }
            if ((step.x === undefined) !== (step.y === undefined)) {
              throw new StructuredToolError({
                code: "invalid_input",
                message: `第 ${String(i + 1)} 步 type 的 x 和 y 必须同时提供或同时省略`,
              });
            }
            const res = await runDesktopType(
              runtime,
              {
                text: step.text,
                ...(step.ref !== undefined ? { ref: step.ref } : {}),
                ...(step.x !== undefined ? { x: step.x } : {}),
                ...(step.y !== undefined ? { y: step.y } : {}),
                ...(step.coordinateSpace !== undefined
                  ? { coordinateSpace: step.coordinateSpace }
                  : {}),
                ...(step.clearFirst !== undefined ? { clearFirst: step.clearFirst } : {}),
                ...(step.method !== undefined ? { method: step.method } : {}),
                ...(step.submit !== undefined ? { submit: step.submit } : {}),
              },
              signal,
              targetCtx,
            );
            summary = `输入 ${String(res.length)} 字符 (${res.method}${res.submitted ? "+回车" : ""})`;
            break;
          }

          case "press_key": {
            if (step.combo === undefined || step.combo.length === 0) {
              throw new StructuredToolError({
                code: "invalid_input",
                message: `第 ${String(i + 1)} 步 press_key 缺少 combo`,
              });
            }
            const res = await runDesktopPressKey(
              runtime,
              {
                combo: step.combo,
                ...(step.app !== undefined ? { app: step.app } : {}),
                ...(step.windowId !== undefined ? { windowId: step.windowId } : {}),
                ...(step.repeat !== undefined ? { repeat: step.repeat } : {}),
              },
              signal,
              targetCtx,
            );
            summary =
              res.repeat > 1 ? `按键 ${res.combo} x${String(res.repeat)}` : `按键 ${res.combo}`;
            break;
          }

          case "scroll": {
            if (step.direction === undefined) {
              throw new StructuredToolError({
                code: "invalid_input",
                message: `第 ${String(i + 1)} 步 scroll 缺少 direction`,
              });
            }
            if ((step.x === undefined) !== (step.y === undefined)) {
              throw new StructuredToolError({
                code: "invalid_input",
                message: `第 ${String(i + 1)} 步 scroll 的 x 和 y 必须同时提供或同时省略`,
              });
            }
            const res = await runDesktopScroll(
              runtime,
              {
                direction: step.direction,
                ...(step.amount !== undefined ? { amount: step.amount } : {}),
                ...(step.ref !== undefined ? { ref: step.ref } : {}),
                ...(step.x !== undefined ? { x: step.x } : {}),
                ...(step.y !== undefined ? { y: step.y } : {}),
                ...(step.coordinateSpace !== undefined
                  ? { coordinateSpace: step.coordinateSpace }
                  : {}),
              },
              signal,
              targetCtx,
            );
            summary = `滚动 ${res.direction} x${String(res.amount)}`;
            screenPoint = res.screenPoint;
            break;
          }

          case "wait": {
            const waitMs = step.ms ?? 200;
            await runtime.sleep(waitMs, signal);
            summary = `等待 ${String(waitMs)}ms`;
            break;
          }
        }

        results.push({
          index: i,
          action: step.action,
          ok: true,
          elapsedMs: Math.round(performance.now() - stepStart),
          ...(cursorRestored !== undefined ? { cursorRestored } : {}),
          ...(screenPoint !== undefined ? { screenPoint } : {}),
          summary,
        });
      } catch (error) {
        allSucceeded = false;
        if (session.isUserStopped() || isUserStoppedError(error)) {
          stoppedByUser = true;
          results.push({
            index: i,
            action: step.action,
            ok: false,
            elapsedMs: Math.round(performance.now() - stepStart),
            error: formatErrorMessage(error),
          });
          break;
        }
        results.push({
          index: i,
          action: step.action,
          ok: false,
          elapsedMs: Math.round(performance.now() - stepStart),
          error: formatErrorMessage(error),
        });
        if (stopOnError || isSafetyAbortError(error)) {
          break;
        }
      }
    }

    if (stoppedByUser) {
      return {
        completed: false,
        stoppedByUser: true,
        executedSteps: results.length,
        totalSteps: input.steps.length,
        elapsedMs: Math.round(performance.now() - start),
        ...(prefocused !== undefined ? { prefocused } : {}),
        results,
        note: "用户点击了如意悬浮栏的「停止」按钮，已立即中止后续桌面动作，请停止继续自动操作并向用户确认下一步指示。",
      };
    }

    let observation: z.infer<typeof BatchObservationSchema> | undefined;
    let mcpImages: readonly ToolResultImage[] | undefined;
    let observeError: string | undefined;
    let securityAlert: string | undefined;

    if (observeAfter && !signal.aborted) {
      runtime.overlay.showStatus({
        title: `${titlePrefix} · 正在截屏并核验画面`,
        subtitle: "即将把结果交回规划",
        progress: `${String(results.length)}/${String(input.steps.length)}`,
        state: "acting",
        showStop: true,
        ...(activeWindowBounds ? { targetBounds: activeWindowBounds } : {}),
      });

      const opts = input.observeOptions;
      const hasExplicitTarget =
        opts?.screen !== undefined || opts?.windowId !== undefined || opts?.app !== undefined;

      const observeInput: ObserveInput = {
        ...(opts?.app !== undefined ? { app: opts.app } : {}),
        ...(opts?.windowId !== undefined ? { windowId: opts.windowId } : {}),
        ...(opts?.screen !== undefined ? { screen: opts.screen } : {}),
        ...(!hasExplicitTarget && activeApp !== undefined
          ? { app: activeApp }
          : !hasExplicitTarget && activeWindowId !== undefined
            ? { windowId: activeWindowId }
            : {}),
        ...(opts?.region !== undefined ? { region: opts.region } : {}),
        ...(opts?.includeAx !== undefined ? { includeAx: opts.includeAx } : {}),
        ...(opts?.includeImage !== undefined ? { includeImage: opts.includeImage } : {}),
        ...(opts?.ocr !== undefined ? { ocr: opts.ocr } : {}),
        ...(opts?.maxImageEdge !== undefined ? { maxImageEdge: opts.maxImageEdge } : {}),
      };

      try {
        const obs = await runDesktopObserve(runtime, observeInput, signal);
        const { mcpImages: extractedImages, ...restObs } = obs;
        observation = restObs;
        if (extractedImages && extractedImages.length > 0) {
          mcpImages = extractedImages;
        }
        securityAlert = restObs.securityAlert;
      } catch (error) {
        if (session.isUserStopped() || isUserStoppedError(error)) {
          stoppedByUser = true;
        } else {
          const baseErr = formatErrorMessage(error);
          observeError = prefocusNote ? `${baseErr}（${prefocusNote}）` : baseErr;
        }
      }
    }

    if (stoppedByUser) {
      return {
        completed: false,
        stoppedByUser: true,
        executedSteps: results.length,
        totalSteps: input.steps.length,
        elapsedMs: Math.round(performance.now() - start),
        ...(prefocused !== undefined ? { prefocused } : {}),
        results,
        note: "用户点击了如意悬浮栏的「停止」按钮，已立即中止后续桌面动作，请停止继续自动操作并向用户确认下一步指示。",
      };
    }

    runtime.overlay.showThinking(
      input.intent ? `已完成「${input.intent}」，等待下一步指令…` : undefined,
    );

    return {
      completed: allSucceeded,
      executedSteps: results.length,
      totalSteps: input.steps.length,
      elapsedMs: Math.round(performance.now() - start),
      ...(prefocused !== undefined ? { prefocused } : {}),
      results,
      ...(observation !== undefined ? { observation } : {}),
      ...(observeError !== undefined ? { observeError } : {}),
      ...(securityAlert !== undefined ? { securityAlert } : {}),
      ...(mcpImages !== undefined ? { mcpImages: [...mcpImages] } : {}),
    };
  } catch (error) {
    if (session.isUserStopped() || isUserStoppedError(error)) {
      return {
        completed: false,
        stoppedByUser: true,
        executedSteps: results.length,
        totalSteps: input.steps.length,
        elapsedMs: Math.round(performance.now() - start),
        ...(prefocused !== undefined ? { prefocused } : {}),
        results,
        note: "用户点击了如意悬浮栏的「停止」按钮，已立即中止后续桌面动作，请停止继续自动操作并向用户确认下一步指示。",
      };
    }
    runtime.overlay.showStatus({
      title: "如意 · 批量操作未完成",
      subtitle: formatErrorMessage(error).slice(0, 46),
      state: "error",
      showStop: false,
      autoHideMs: 4_000,
    });
    throw error;
  } finally {
    session.dispose();
  }
}

export function createDesktopBatchTool(runtime: DesktopRuntime) {
  return defineTool({
    name: "desktop_batch",
    description: [
      "高速批量执行一连串桌面动作（focus / click / type / press_key / scroll / wait），并在结束时可选自动返回一次最新融合观察（OCR + 截图）。",
      "强烈建议将无需中间思考的连贯操作合并为一次 desktop_batch（例如：聚焦微信 → cmd+f → 输入联系人名 → wait 250ms → 按 return 进会话 → 自动观察聊天画面），把多轮调用压缩到 1 次，大幅提速！",
    ].join("\n"),
    input: BatchInputSchema,
    output: BatchOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (input, ctx) => runDesktopBatch(runtime, input, ctx.signal),
  });
}

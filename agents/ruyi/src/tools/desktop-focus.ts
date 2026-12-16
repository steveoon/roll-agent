import { StructuredToolError, defineTool } from "@roll-agent/sdk";
import { z } from "zod";
import { resolveLaunchCandidates, type DesktopWindow } from "../client.ts";
import { runWithOverlaySession } from "../overlay.ts";
import type { DesktopRuntime } from "../runtime.ts";
import { WindowSummarySchema } from "./schemas.ts";
import { ensureWindowAppActive } from "./targeting.ts";

const InputSchema = z
  .object({
    app: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("应用名称或 Bundle ID（支持中英文如 '微信'/'WeChat'、'访达'/'Finder'）"),
    windowId: z.string().trim().min(1).optional().describe("来自 desktop_list_windows 的窗口 ID"),
    title: z.string().trim().min(1).optional().describe("可选窗口标题关键字（部分匹配）"),
    launchIfNotRunning: z
      .boolean()
      .optional()
      .describe("当应用尚未打开窗口时是否尝试启动应用，默认 true"),
  })
  .refine((value) => value.app !== undefined || value.windowId !== undefined, {
    message: "至少提供 app 或 windowId 之一",
  });

const OutputSchema = z.object({
  focused: z.boolean(),
  launched: z.boolean(),
  fastPath: z.boolean().optional(),
  hasVisibleWindow: z.boolean().optional(),
  elapsedMs: z.number().optional(),
  note: z.string().optional(),
  window: WindowSummarySchema.optional(),
});

export type FocusDesktopOptions = z.infer<typeof InputSchema>;

export async function runDesktopFocus(
  runtime: DesktopRuntime,
  input: FocusDesktopOptions,
  signal?: AbortSignal,
): Promise<{
  readonly focused: boolean;
  readonly launched: boolean;
  readonly fastPath: boolean;
  readonly hasVisibleWindow: boolean;
  readonly elapsedMs: number;
  readonly note?: string;
  readonly window?: DesktopWindow;
}> {
  const start = performance.now();
  let target = await runtime.client.resolveTargetWindow(
    {
      ...(input.app !== undefined ? { app: input.app } : {}),
      ...(input.windowId !== undefined ? { windowId: input.windowId } : {}),
    },
    signal,
  );

  // macOS 上常见常驻应用（如访达/文本编辑/Chrome）关闭全部窗口后进程仍在运行；
  // 此时直接用原生 activateApp 毫秒级切前台，绝不调会傻等 30s 弹窗的 agent-desktop launch。
  if (!target && input.app && input.windowId === undefined) {
    const runningApp = await runtime.client.resolveRunningApp(input.app, signal);
    if (runningApp && runtime.platform === "darwin") {
      const frontmost = await runtime.getFrontmostApp(signal);
      const alreadyFront = frontmost?.pid !== undefined && frontmost.pid === runningApp.pid;
      let activatedOk = alreadyFront;

      if (!alreadyFront) {
        const activated = await runtime.activateApp(
          {
            pid: runningApp.pid,
            ...(runningApp.bundleId !== undefined ? { bundleId: runningApp.bundleId } : {}),
          },
          signal,
        );
        activatedOk = Boolean(activated?.activated || activated?.frontmostPid === runningApp.pid);
        if (activatedOk) {
          await runtime.sleep(120, signal);
        }
      }

      if (activatedOk) {
        target = await runtime.client.resolveTargetWindow({ app: runningApp.name }, signal);
        if (target) {
          runtime.overlay.showWindowHalo(target.bounds);
          return {
            focused: true,
            launched: false,
            fastPath: alreadyFront,
            hasVisibleWindow: true,
            elapsedMs: Math.round(performance.now() - start),
            window: target,
          };
        }
        return {
          focused: true,
          launched: false,
          fastPath: alreadyFront,
          hasVisibleWindow: false,
          elapsedMs: Math.round(performance.now() - start),
          note: `应用「${runningApp.name}」进程已在运行并切至前台，但当前没有可见窗口，可直接发送 cmd+n 新建窗口。`,
        };
      }
    }
  }

  let launched = false;
  if (!target && input.app && input.launchIfNotRunning !== false) {
    const candidates = resolveLaunchCandidates(input.app, runtime.platform);
    let lastError: unknown;
    for (const candidate of candidates) {
      try {
        await runtime.client.launch(candidate, {
          activate: true,
          ...(signal ? { signal } : {}),
        });
        launched = true;
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        // 若首次启动已发生超时（说明应用可能已在启动或无自动弹窗），避免叠加重试打穿 MCP 超时
        if (error instanceof StructuredToolError && error.payload.code === "timeout") {
          break;
        }
      }
    }
    if (!launched) {
      throw lastError instanceof Error
        ? lastError
        : new StructuredToolError({
            code: "launch_failed",
            message: `无法启动应用「${input.app}」`,
          });
    }
    // 冷启动后窗口创建耗时因应用而异，做最多 3 次有界短轮询，首窗出现即刻返回
    for (const delayMs of [300, 350, 450]) {
      await runtime.sleep(delayMs, signal);
      target = await runtime.client.resolveTargetWindow({ app: input.app }, signal);
      if (target) {
        break;
      }
    }
  }

  if (!target) {
    if (!launched) {
      throw new StructuredToolError({
        code: "window_not_found",
        message:
          input.windowId !== undefined
            ? `未找到窗口 ${input.windowId}`
            : `未找到应用「${input.app ?? ""}」的可见窗口（可允许 launchIfNotRunning=true 自动启动）`,
      });
    }
    return {
      focused: true,
      launched: true,
      fastPath: false,
      hasVisibleWindow: false,
      elapsedMs: Math.round(performance.now() - start),
      note: `应用「${input.app ?? ""}」已启动并置前，但尚未打开可见窗口，可直接发送 cmd+n 新建窗口。`,
    };
  }

  const needsSpecificWindowRaise =
    input.title !== undefined || (input.windowId !== undefined && !target.isFocused);
  const { fastPath } = await ensureWindowAppActive(runtime, target, {
    ...(needsSpecificWindowRaise ? { forceWindowFocus: true } : {}),
    ...(signal ? { signal } : {}),
  });

  const refreshed = fastPath
    ? target
    : ((await runtime.client.resolveTargetWindow(
        { windowId: target.id, app: target.appName, includeHidden: true },
        signal,
      )) ?? target);

  runtime.overlay.showWindowHalo(refreshed.bounds);

  return {
    focused: true,
    launched,
    fastPath,
    hasVisibleWindow: true,
    elapsedMs: Math.round(performance.now() - start),
    window: refreshed,
  };
}

export function createDesktopFocusTool(runtime: DesktopRuntime) {
  return defineTool({
    name: "desktop_focus",
    description:
      "激活并前置指定桌面应用或窗口；若已在前台则零等待快速返回，若应用尚未启动且 launchIfNotRunning 为 true（默认）会自动启动并前置。",
    input: InputSchema,
    output: OutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (input, ctx) =>
      runWithOverlaySession(
        runtime.overlay,
        ctx.signal,
        {
          title: `如意 · 正在切换至「${input.app ?? input.windowId ?? "目标窗口"}」`,
        },
        async (signal) => {
          const result = await runDesktopFocus(runtime, input, signal);
          return {
            focused: result.focused,
            launched: result.launched,
            fastPath: result.fastPath,
            hasVisibleWindow: result.hasVisibleWindow,
            elapsedMs: result.elapsedMs,
            ...(result.note !== undefined ? { note: result.note } : {}),
            ...(result.window
              ? {
                  window: {
                    id: result.window.id,
                    appName: result.window.appName,
                    title: result.window.title,
                    pid: result.window.pid,
                    bounds: result.window.bounds,
                    isFocused: true,
                  },
                }
              : {}),
          };
        },
        (res) => (res.window ? `已前置「${res.window.appName}」` : undefined),
      ),
  });
}

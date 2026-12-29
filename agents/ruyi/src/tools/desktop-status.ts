import { StructuredToolError, defineTool } from "@roll-agent/sdk";
import { z } from "zod";
import type { DesktopRuntime } from "../runtime.ts";

const InputSchema = z.object({});

const OutputSchema = z.object({
  agent: z.string(),
  platform: z.string(),
  agentDesktopVersion: z.string(),
  binarySource: z.enum(["env", "bundled", "path"]),
  permissions: z.record(
    z.string(),
    z.object({
      state: z.string(),
      detail: z.string().optional(),
    }),
  ),
  visionOcrReady: z.boolean(),
  supportedSurfaces: z.array(z.string()),
  guidance: z.array(z.string()),
});

export function createDesktopStatusTool(runtime: DesktopRuntime) {
  return defineTool({
    name: "desktop_status",
    description:
      "检查如意 (Ruyi) 桌面操控运行状态、agent-desktop 版本、系统辅助功能/录屏权限及本地 Vision OCR 可用性。",
    input: InputSchema,
    output: OutputSchema,
    annotations: { readOnlyHint: true },
    execute: async (_input, ctx) => {
      const [status, visionOcrReady] = await Promise.all([
        runtime.client.status(ctx.signal),
        runtime.checkVisionReady(),
      ]);

      const permissions = { ...status.permissions };
      const guidance: string[] = [];
      let axState = permissions["accessibility"]?.state;
      const screenState = permissions["screen_recording"]?.state;

      if (runtime.platform === "darwin" && axState === "granted") {
        // Cross-check global window listing to detect macOS 27+ per-target-only Accessibility overrides.
        try {
          await runtime.client.listWindows({
            timeoutMs: 2_500,
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          });
        } catch (error) {
          const isPermDenied =
            error instanceof StructuredToolError &&
            (error.payload.code === "perm_denied" ||
              /perm_denied|-25211|AXFrontmost/iu.test(error.message));
          if (isPermDenied) {
            axState = "partial";
            permissions["accessibility"] = {
              state: "partial",
              detail:
                "仅授权了部分 App（系统与 App 保护覆盖），读取前台窗口或关联组件返回 -25211；请为 Roll Server / 当前终端开启完整辅助功能权限（控制整台 Mac 和所有 App）。",
            };
          }
        }
      }

      if (runtime.platform === "darwin") {
        if (axState === "partial") {
          guidance.push(
            "辅助功能目前为部分授权（仅限单个 App），切换窗口或操作小程序等子进程会报 -25211：请前往「系统设置 → 隐私与安全性 → 辅助功能」，允许 Roll Server / 当前终端控制整台 Mac 和所有 App（后台定时任务可运行 roll schedule setup 一键引导）。",
          );
        } else if (axState !== "granted") {
          guidance.push(
            "缺少 macOS 辅助功能（Accessibility）权限：请前往「系统设置 → 隐私与安全性 → 辅助功能」，为 Roll Server（后台任务）或当前终端开启完整授权后重试。",
          );
        }
        if (screenState !== "granted") {
          guidance.push(
            "缺少 macOS 屏幕录制（Screen Recording）权限：请前往「系统设置 → 隐私与安全性 → 录屏与系统录音」，为 Roll Server（后台任务）或当前终端开启后才能截图与运行本地 Vision OCR。",
          );
        }
        if (!visionOcrReady) {
          guidance.push(
            "内置 macOS 助手未能响应，请确认系统版本和执行权限，必要时重新安装如意。无需安装 Xcode。",
          );
        }
      }

      return {
        agent: "ruyi-agent",
        platform: status.platform,
        agentDesktopVersion: status.version,
        binarySource: runtime.client.binary.source,
        permissions,
        visionOcrReady,
        supportedSurfaces: [...status.supportedSurfaces],
        guidance,
      };
    },
  });
}

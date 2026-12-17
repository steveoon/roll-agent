import { defineTool } from "@roll-agent/sdk";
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

      const guidance: string[] = [];
      const axState = status.permissions["accessibility"]?.state;
      const screenState = status.permissions["screen_recording"]?.state;

      if (runtime.platform === "darwin") {
        if (axState !== "granted") {
          guidance.push(
            "缺少 macOS 辅助功能（Accessibility）权限：请前往「系统设置 → 隐私与安全性 → 辅助功能」，为当前终端或 Roll 宿主应用开启授权后重试。",
          );
        }
        if (screenState !== "granted") {
          guidance.push(
            "缺少 macOS 屏幕录制（Screen Recording）权限：请前往「系统设置 → 隐私与安全性 → 录屏与系统录音」，开启后才能截图与运行本地 Vision OCR。",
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
        permissions: { ...status.permissions },
        visionOcrReady,
        supportedSurfaces: [...status.supportedSurfaces],
        guidance,
      };
    },
  });
}

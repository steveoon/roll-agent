import { defineTool } from "@roll-agent/sdk";
import { z } from "zod";
import { matchWindowByAppQuery } from "../client.ts";
import type { DesktopRuntime } from "../runtime.ts";
import { RectSchema, WindowSummarySchema } from "./schemas.ts";

const InputSchema = z.object({
  app: z.string().trim().min(1).optional().describe("按应用名称过滤（支持中英文名称）"),
  includeHidden: z.boolean().optional().describe("是否包含隐藏或极小的系统幽灵窗口，默认 false"),
});

const OutputSchema = z.object({
  windows: z.array(WindowSummarySchema),
  displays: z.array(
    z.object({
      id: z.string(),
      isPrimary: z.boolean(),
      scale: z.number(),
      bounds: RectSchema,
    }),
  ),
});

export function createDesktopListWindowsTool(runtime: DesktopRuntime) {
  return defineTool({
    name: "desktop_list_windows",
    description:
      "列出当前桌面可见的应用窗口（窗口 ID、应用名、标题、逻辑坐标与尺寸、焦点状态）以及显示器布局。",
    input: InputSchema,
    output: OutputSchema,
    annotations: { readOnlyHint: true },
    execute: async (input, ctx) => {
      let scopedApp: string | undefined;
      if (input.app) {
        scopedApp = await runtime.client.resolveAppDisplayName(input.app, ctx.signal);
      }

      const [allWindows, displays] = await Promise.all([
        runtime.client.listWindows({
          ...(scopedApp !== undefined ? { app: scopedApp } : {}),
          ...(input.includeHidden !== undefined ? { includeHidden: input.includeHidden } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        }),
        runtime.client.listDisplays(ctx.signal),
      ]);

      let filtered = allWindows;
      if (input.app && scopedApp === undefined) {
        const matched = matchWindowByAppQuery(allWindows, input.app);
        const targetAppName = matched?.appName.toLowerCase();
        const queryLower = input.app.toLowerCase();
        filtered = allWindows.filter(
          (win) =>
            (targetAppName !== undefined && win.appName.toLowerCase() === targetAppName) ||
            win.appName.toLowerCase().includes(queryLower) ||
            win.title.toLowerCase().includes(queryLower),
        );
      }

      return {
        windows: filtered.map((win) => ({
          id: win.id,
          appName: win.appName,
          title: win.title,
          pid: win.pid,
          bounds: win.bounds,
          isFocused: win.isFocused,
        })),
        displays: displays.map((d) => ({
          id: d.id,
          isPrimary: d.isPrimary,
          scale: d.scale,
          bounds: d.bounds,
        })),
      };
    },
  });
}

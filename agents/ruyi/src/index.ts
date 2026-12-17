import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentLogger, defineAgent, type AnyToolDefinition } from "@roll-agent/sdk";
import { createDesktopRuntime, type DesktopRuntime } from "./runtime.ts";
import { createDesktopBatchTool } from "./tools/desktop-batch.ts";
import { createDesktopClickTool } from "./tools/desktop-click.ts";
import { createDesktopFocusTool } from "./tools/desktop-focus.ts";
import { createDesktopListWindowsTool } from "./tools/desktop-list-windows.ts";
import { createDesktopObserveTool } from "./tools/desktop-observe.ts";
import { createDesktopPressKeyTool } from "./tools/desktop-press-key.ts";
import { createDesktopScrollTool } from "./tools/desktop-scroll.ts";
import { createDesktopStatusTool } from "./tools/desktop-status.ts";
import { createDesktopTypeTool } from "./tools/desktop-type.ts";

function canonicalPath(filePath: string): string {
  const abs = resolve(filePath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * 判断当前模块是否为 Node 主入口。
 * 使用 fileURLToPath + realpathSync 归一化，兼容含空格/中文路径、相对路径及 symlink。
 */
export function isMainEntrypoint(
  moduleUrl: string,
  entryArg: string | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!entryArg) return false;
  try {
    const modulePath = canonicalPath(fileURLToPath(moduleUrl));
    const argPath = canonicalPath(entryArg);
    return platform === "win32"
      ? modulePath.toLowerCase() === argPath.toLowerCase()
      : modulePath === argPath;
  } catch {
    return false;
  }
}

export function createRuyiTools(runtime: DesktopRuntime): readonly AnyToolDefinition[] {
  return [
    createDesktopStatusTool(runtime),
    createDesktopListWindowsTool(runtime),
    createDesktopFocusTool(runtime),
    createDesktopObserveTool(runtime),
    createDesktopBatchTool(runtime),
    createDesktopClickTool(runtime),
    createDesktopTypeTool(runtime),
    createDesktopPressKeyTool(runtime),
    createDesktopScrollTool(runtime),
  ];
}

export function createRuyiAgent(runtime: DesktopRuntime = createDesktopRuntime()) {
  return defineAgent(
    {
      name: "ruyi-agent",
      tools: createRuyiTools(runtime),
    },
    {
      onShutdown: async () => {
        runtime.shutdown();
      },
    },
  );
}

async function main(): Promise<void> {
  const logger = createAgentLogger("ruyi-agent");
  const agent = createRuyiAgent();
  await agent.listen({ transport: { type: "stdio" } });
  logger.info("Ruyi desktop-use agent ready");
}

if (isMainEntrypoint(import.meta.url, process.argv[1])) {
  main().catch((error: unknown) => {
    const logger = createAgentLogger("ruyi-agent");
    logger.error(
      `Fatal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    process.exit(1);
  });
}

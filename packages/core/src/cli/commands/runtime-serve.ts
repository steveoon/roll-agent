import { defineCommand } from "citty";
import { resolve } from "node:path";
import { captureDesktopBrowserBridgeConfigFromEnv } from "@roll-agent/runtime/desktop-browser";
import { startPerfSpan } from "@roll-agent/runtime/perf-trace";
import { captureHostAuthBridgeConfigFromEnv } from "../../auth/roll/host-bridge.ts";
import { loadConfig } from "../../config/loader.ts";
import { loadRuntimeConfig, resolveRuntimeConfigContext } from "../../config/runtime-context.ts";
import { log } from "../utils/output.ts";

const moduleExtension = import.meta.url.endsWith(".ts") ? "ts" : "js";

async function loadRuntimeServerHost(): Promise<
  typeof import("../../runtime-host/runtime-server-host.ts")
> {
  const specifier = new URL(
    `../../runtime-host/runtime-server-host.${moduleExtension}`,
    import.meta.url,
  ).href;
  return (await import(specifier)) as typeof import("../../runtime-host/runtime-server-host.ts");
}

export default defineCommand({
  meta: {
    description: "通过版本化 Runtime Protocol 提供本地 Roll Runtime",
  },
  args: {
    config: { type: "string", description: "明确指定配置文件" },
    "config-workspace": { type: "string", description: "配置内相对资源路径的绝对基准目录" },
    stdio: {
      type: "boolean",
      description: "使用 NDJSON JSON-RPC over stdio transport",
      default: false,
    },
  },
  async run({ args }) {
    captureDesktopBrowserBridgeConfigFromEnv();
    captureHostAuthBridgeConfigFromEnv();
    if (!args.stdio) {
      log.error("当前仅支持 stdio transport；请使用 `roll runtime serve --stdio`");
      process.exitCode = 1;
      return;
    }
    const configSpan = startPerfSpan("runtime.serve.config");
    const options = {
      ...(args.config === undefined ? {} : { configPath: args.config }),
      ...(args["config-workspace"] === undefined
        ? {}
        : { configWorkspace: args["config-workspace"] }),
    };
    const { config, configPath } = loadRuntimeConfig(options);
    const context = resolveRuntimeConfigContext(options);
    const boundPath = configPath === undefined ? undefined : resolve(configPath);
    const readBoundConfig =
      context !== undefined
        ? () => loadRuntimeConfig(context).config
        : boundPath === undefined
          ? undefined
          : () => loadConfig({ configPath: boundPath }).config;
    configSpan.end();

    const hostImportSpan = startPerfSpan("runtime.serve.hostImport");
    const { runServer } = await loadRuntimeServerHost();
    hostImportSpan.end();
    await runServer(config, context, readBoundConfig);
  },
});

import "../cli/default-node-env.ts";
import { resolve } from "node:path";
import { captureDesktopBrowserBridgeConfigFromEnv } from "@roll-agent/runtime/desktop-browser";
import { startPerfSpan } from "@roll-agent/runtime/perf-trace";
import { captureHostAuthBridgeConfigFromEnv } from "../auth/roll/host-bridge.ts";
import { loadConfig } from "../config/loader.ts";
import { loadRuntimeConfig, resolveRuntimeConfigContext } from "../config/runtime-context.ts";
import { getExecutionEnvironment } from "../execution-environment/index.ts";
import { log, resolveLogLevelFromArgv, setLogLevel } from "../cli/utils/output.ts";
import { runServer } from "./runtime-server-host.ts";

export interface ParsedRuntimeServeArgs {
  readonly stdio: boolean;
  readonly config?: string;
  readonly configWorkspace?: string;
}

function readOptionValue(
  argv: readonly string[],
  index: number,
  flag: string,
): { readonly value: string; readonly nextIndex: number } | undefined {
  const token = argv[index];
  if (token === undefined) {
    return undefined;
  }
  const eqPrefix = `${flag}=`;
  if (token.startsWith(eqPrefix)) {
    return { value: token.slice(eqPrefix.length), nextIndex: index };
  }
  if (token === flag) {
    const next = argv[index + 1];
    if (next === undefined) {
      return undefined;
    }
    return { value: next, nextIndex: index + 1 };
  }
  return undefined;
}

/**
 * Parse argv for the fast-path `roll runtime serve --stdio` invocation.
 * Returns undefined if argv does not match the strict supported surface so callers can fall back to citty.
 */
export function parseRuntimeServeArgv(argv: readonly string[]): ParsedRuntimeServeArgs | undefined {
  const positionals: string[] = [];
  let stdio = false;
  let config: string | undefined;
  let configWorkspace: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) {
      continue;
    }
    if (token === "--stdio" || token === "--stdio=true") {
      stdio = true;
      continue;
    }
    if (token === "--no-stdio" || token === "--stdio=false") {
      stdio = false;
      continue;
    }
    if (token === "--verbose" || token === "-v") {
      continue;
    }
    const configOption = readOptionValue(argv, index, "--config");
    if (configOption !== undefined) {
      config = configOption.value;
      index = configOption.nextIndex;
      continue;
    }
    const workspaceOption = readOptionValue(argv, index, "--config-workspace");
    if (workspaceOption !== undefined) {
      configWorkspace = workspaceOption.value;
      index = workspaceOption.nextIndex;
      continue;
    }
    if (token.startsWith("-")) {
      return undefined;
    }
    positionals.push(token);
  }

  if (positionals.length !== 2 || positionals[0] !== "runtime" || positionals[1] !== "serve") {
    return undefined;
  }

  return {
    stdio,
    ...(config === undefined ? {} : { config }),
    ...(configWorkspace === undefined ? {} : { configWorkspace }),
  };
}

export async function runRuntimeServeEntry(
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  captureDesktopBrowserBridgeConfigFromEnv();
  captureHostAuthBridgeConfigFromEnv();
  setLogLevel(resolveLogLevelFromArgv(argv));
  getExecutionEnvironment();

  const parsed = parseRuntimeServeArgv(argv);
  if (parsed === undefined || !parsed.stdio) {
    log.error("当前仅支持 stdio transport；请使用 `roll runtime serve --stdio`");
    process.exitCode = 1;
    return;
  }

  const configSpan = startPerfSpan("runtime.serve.config");
  const options = {
    ...(parsed.config === undefined ? {} : { configPath: parsed.config }),
    ...(parsed.configWorkspace === undefined ? {} : { configWorkspace: parsed.configWorkspace }),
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

  await runServer(config, context, readBoundConfig);
}

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineCommand } from "citty";
import { createDefaultCompanionApplication } from "../../companion-host/application.ts";
import { CONFIG_UI_SECRET_SENTINEL } from "../../config/application-service.ts";
import { hasUnresolvedEnvPlaceholder, inspectLlmConfigReadiness } from "../../config/helpers.ts";
import { loadConfig, resolveConfigPath } from "../../config/loader.ts";
import { readSecretsEnvVariables } from "../../config/secrets-env.ts";
import {
  discoverLmStudioInstances,
  isLoopbackLmStudioBaseUrl,
  LM_STUDIO_BASE_URL,
  LM_STUDIO_DISCOVERY_ERROR_CODES,
  LmStudioDiscoveryError,
  normalizeLmStudioBaseUrl,
} from "../../llm/lmstudio.ts";
import {
  createFileSystemStaticAssetProvider,
  createRollUiChatGptController,
  createRollUiCompanionController,
  createRollUiRuntimeController,
  startRollUiServer,
  type RollUiCompanionController,
  type RollUiScheduleController,
  type RollUiServerHandle,
} from "../../ui/index.ts";
import { createDefaultScheduleController } from "./ui-schedule-controller.ts";
import { log } from "../utils/output.ts";

interface RunRollUiOptions {
  readonly configPath?: string;
  readonly open: boolean;
}

interface RunRollUiDependencies {
  readonly assetsDirectory?: string;
  readonly openExternalUrl?: (url: string) => Promise<void>;
  readonly waitForShutdown?: () => Promise<NodeJS.Signals>;
}

interface ExternalOpenCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export default defineCommand({
  meta: { description: "启动本地 Web 配置台" },
  args: {
    config: {
      type: "string",
      description: "配置文件路径（默认按 roll.config.yaml 发现链查找）",
      required: false,
    },
    open: {
      type: "boolean",
      description: "自动在默认浏览器打开（可用 --no-open 跳过）",
      default: true,
    },
  },
  async run({ args }) {
    try {
      await runRollUi({
        ...(args.config !== undefined ? { configPath: args.config } : {}),
        open: args.open,
      });
    } catch (error) {
      log.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  },
});

export async function runRollUi(
  options: RunRollUiOptions,
  dependencies: RunRollUiDependencies = {},
): Promise<void> {
  const configPath = resolveRollUiConfigPath(options.configPath);
  const assetsDirectory = dependencies.assetsDirectory ?? resolveRollUiAssetsDirectory();
  assertRollUiAssetsAvailable(assetsDirectory);
  const companionController = resolveCompanionController();
  const scheduleController = await resolveScheduleController(configPath);

  const server = await startRollUiServer({
    chatGptController: createRollUiChatGptController(),
    listLocalInstances: async (requestOptions) => {
      const { config } = loadConfig({ configPath });
      const saved = config.llm.providers.lmstudio;
      const hasDraftOverrides =
        requestOptions?.baseUrl !== undefined || requestOptions?.apiKey !== undefined;

      if (hasDraftOverrides) {
        const targetUrl = normalizeLmStudioBaseUrl(
          requestOptions?.baseUrl ?? saved?.baseUrl ?? LM_STUDIO_BASE_URL,
        );
        const usingUnsavedUrl = requestOptions?.baseUrl !== undefined;
        const usingUnsavedKey =
          requestOptions?.apiKey !== undefined &&
          requestOptions.apiKey !== CONFIG_UI_SECRET_SENTINEL;
        if ((usingUnsavedUrl || usingUnsavedKey) && !isLoopbackLmStudioBaseUrl(targetUrl)) {
          throw new LmStudioDiscoveryError(
            LM_STUDIO_DISCOVERY_ERROR_CODES.nonLoopbackUnsaved,
            "自定义非本机回环地址需先保存配置，再读取模型实例。",
          );
        }

        let apiKey = "";
        if (
          requestOptions?.apiKey === undefined ||
          requestOptions.apiKey === CONFIG_UI_SECRET_SENTINEL
        ) {
          if (saved !== undefined && !hasUnresolvedEnvPlaceholder(saved.apiKey.trim())) {
            try {
              const savedUrl = normalizeLmStudioBaseUrl(saved.baseUrl);
              if (new URL(savedUrl).origin === new URL(targetUrl).origin) {
                apiKey = saved.apiKey;
              }
            } catch {
              // Saved baseUrl is malformed; probe loopback URL without credentials.
            }
          }
        } else {
          const draftKey = requestOptions.apiKey.trim();
          const singleEnvMatch = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/u.exec(draftKey);
          if (singleEnvMatch?.[1] !== undefined) {
            const varName = singleEnvMatch[1];
            const secrets = readSecretsEnvVariables().variables;
            const resolved = process.env[varName] ?? secrets[varName];
            if (typeof resolved !== "string" || resolved.trim().length === 0) {
              throw new LmStudioDiscoveryError(
                LM_STUDIO_DISCOVERY_ERROR_CODES.unresolvedApiKey,
                `当前运行 roll ui 的环境中未找到环境变量 ${varName}（且 ~/.roll-agent/secrets.env 未配置）。请写入 ~/.roll-agent/secrets.env，或直接在输入框粘贴实际 API Token。`,
              );
            }
            apiKey = resolved.trim();
          } else {
            apiKey = draftKey;
          }
        }
        const instances = await discoverLmStudioInstances(targetUrl, apiKey);
        return Array.from(instances, ([id, contextWindow]) => ({ id, contextWindow }));
      }

      if (saved === undefined) {
        const instances = await discoverLmStudioInstances(LM_STUDIO_BASE_URL, "");
        return Array.from(instances, ([id, contextWindow]) => ({ id, contextWindow }));
      }
      const ready = inspectLlmConfigReadiness(config, { provider: "lmstudio" });
      if (!ready.configured || !ready.providerConfig) {
        throw new LmStudioDiscoveryError(
          ready.status === "unresolved-api-key"
            ? LM_STUDIO_DISCOVERY_ERROR_CODES.unresolvedApiKey
            : LM_STUDIO_DISCOVERY_ERROR_CODES.unconfigured,
          ready.message,
        );
      }
      const instances = await discoverLmStudioInstances(
        ready.providerConfig.baseUrl ?? LM_STUDIO_BASE_URL,
        ready.providerConfig.apiKey,
      );
      return Array.from(instances, ([id, contextWindow]) => ({ id, contextWindow }));
    },
    controller: createRollUiRuntimeController({ configPath }),
    staticAssets: createFileSystemStaticAssetProvider(assetsDirectory),
    ...(companionController !== undefined ? { companionController } : {}),
    ...(scheduleController !== undefined ? { scheduleController } : {}),
    onError: (error) => {
      log.error(`配置台请求失败：${error instanceof Error ? error.message : String(error)}`);
    },
  });

  try {
    log.info(`配置文件：${configPath}`);
    await presentLaunchUrl(server, options.open, dependencies.openExternalUrl ?? openExternalUrl);
    log.info("配置台仅监听 127.0.0.1；按 Ctrl+C 停止。");
    await (dependencies.waitForShutdown ?? waitForShutdownSignal)();
  } finally {
    await server.close();
    log.success("Roll 配置台已停止。");
  }
}

export function resolveRollUiConfigPath(explicitPath?: string): string {
  const discovered = resolveConfigPath({
    ...(explicitPath !== undefined ? { configPath: explicitPath } : {}),
  });
  return resolve(discovered ?? resolve(homedir(), "roll.config.yaml"));
}

export function resolveCompanionController(
  platform: NodeJS.Platform = process.platform,
): RollUiCompanionController | undefined {
  if (platform !== "darwin" && platform !== "win32") return undefined;
  try {
    return createRollUiCompanionController({ application: createDefaultCompanionApplication() });
  } catch (error) {
    log.warn(`Companion 管理面板不可用：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export async function resolveScheduleController(
  configPath?: string,
): Promise<RollUiScheduleController | undefined> {
  try {
    return await createDefaultScheduleController(
      configPath !== undefined ? { configPath } : undefined,
    );
  } catch (error) {
    log.warn(`定时任务管理面板不可用：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export function resolveRollUiAssetsDirectory(moduleUrl = import.meta.url): string {
  const commandDirectory = dirname(fileURLToPath(moduleUrl));
  return moduleUrl.endsWith(".ts")
    ? resolve(commandDirectory, "../../../dist/ui-assets")
    : resolve(commandDirectory, "../../ui-assets");
}

export function getExternalOpenCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): ExternalOpenCommand {
  if (platform === "darwin") return { command: "open", args: [url] };
  if (platform === "win32") {
    return { command: "cmd.exe", args: ["/d", "/s", "/c", "start", "", url] };
  }
  return { command: "xdg-open", args: [url] };
}

async function presentLaunchUrl(
  server: RollUiServerHandle,
  shouldOpen: boolean,
  openUrl: (url: string) => Promise<void>,
): Promise<void> {
  if (shouldOpen) {
    try {
      await openUrl(server.url);
      log.success(`配置台已在默认浏览器打开：${server.origin}`);
      return;
    } catch (error) {
      log.warn(`无法自动打开浏览器：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // The fragment contains a one-time bootstrap credential. Emit it only when manual opening is
  // required; a successful automatic launch logs the non-sensitive origin instead.
  console.log(server.url);
  log.info("请打开上方一次性链接；认证完成后 URL 中的 token 会立即移除并失效。");
}

function assertRollUiAssetsAvailable(assetsDirectory: string): void {
  if (existsSync(resolve(assetsDirectory, "index.html"))) return;
  throw new Error(
    `Roll UI 静态资源不存在：${assetsDirectory}。请先运行 \`pnpm --filter @roll-agent/core build\`。`,
  );
}

function openExternalUrl(url: string): Promise<void> {
  const command = getExternalOpenCommand(url);
  return new Promise((resolve, reject) => {
    const child = spawn(command.command, [...command.args], {
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command.command} 退出码：${String(code)}`));
    });
  });
}

function waitForShutdownSignal(): Promise<NodeJS.Signals> {
  return new Promise((resolve) => {
    const onSignal = (signal: NodeJS.Signals): void => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      resolve(signal);
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  });
}

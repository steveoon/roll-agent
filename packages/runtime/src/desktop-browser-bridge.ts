import { isValidDesktopBrowserBridgeUrl } from "@roll-agent/protocol";

export { isValidDesktopBrowserBridgeUrl };

export const DESKTOP_BROWSER_BRIDGE_ENV_PREFIX = "ROLL_DESKTOP_BROWSER_BRIDGE_" as const;
export const DESKTOP_BROWSER_BRIDGE_URL_ENV = "ROLL_DESKTOP_BROWSER_BRIDGE_URL" as const;
export const DESKTOP_BROWSER_BRIDGE_TOKEN_ENV = "ROLL_DESKTOP_BROWSER_BRIDGE_TOKEN" as const;
export const ROLL_DESKTOP_BROWSER_META_KEY = "roll/desktopBrowser" as const;
export const DESKTOP_BROWSER_TARGET_AGENT_NAME = "browser-use-agent" as const;
export interface DesktopBrowserBridgeCredentials {
  readonly bridgeUrl: string;
  readonly authToken: string;
}

export interface DesktopBrowserToolMeta extends DesktopBrowserBridgeCredentials {
  readonly threadId: string;
  readonly turnId: string;
}

function validCredentials(bridgeUrl: string, authToken: string): boolean {
  return (
    typeof bridgeUrl === "string" &&
    isValidDesktopBrowserBridgeUrl(bridgeUrl) &&
    typeof authToken === "string" &&
    authToken.trim().length > 0
  );
}

/** Read only the declared fields once, including host class getters. Never spread a host object. */
export function snapshotDesktopBrowserBridgeCredentials({
  bridgeUrl,
  authToken,
}: DesktopBrowserBridgeCredentials): DesktopBrowserBridgeCredentials {
  if (!validCredentials(bridgeUrl, authToken)) {
    throw new Error("Invalid Desktop Browser Bridge credentials");
  }
  return Object.freeze({ bridgeUrl, authToken });
}

// Undefined means no host configured. A rejected configuration must never become CLI mode
// merely because an earlier startup layer scrubbed the environment before propagating the error.
let capturedCredentials: DesktopBrowserBridgeCredentials | Error | undefined;

function isDesktopBrowserBridgeEnvKey(key: string): boolean {
  return key.toUpperCase().startsWith(DESKTOP_BROWSER_BRIDGE_ENV_PREFIX);
}

export function stripDesktopBrowserBridgeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  let hasBridgeKey = false;
  for (const key of Object.keys(env)) {
    if (isDesktopBrowserBridgeEnvKey(key)) {
      hasBridgeKey = true;
      break;
    }
  }
  if (!hasBridgeKey) {
    return env;
  }

  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (!isDesktopBrowserBridgeEnvKey(key)) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

/**
 * 从环境变量中捕获本机 Desktop Browser Bridge 凭据存入进程私有内存，
 * 并立即删除所有 `ROLL_DESKTOP_BROWSER_BRIDGE_*`（大小写不敏感）环境变量键。
 *
 * 仅未知前缀键或未提供配置时保留已捕获状态。显式配置无效时拒绝启动，
 * 之后的读取和重复捕获也拒绝，直到宿主重新提供完整有效的配置。
 */
export function captureDesktopBrowserBridgeConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): DesktopBrowserBridgeCredentials | undefined {
  const bridgeKeys = Object.keys(env).filter(isDesktopBrowserBridgeEnvKey);
  const values = new Map<string, string>();
  let conflict = false;
  for (const key of bridgeKeys) {
    const canonical = key.toUpperCase();
    const value = env[key]?.trim() ?? "";
    delete env[key];
    if (
      canonical !== DESKTOP_BROWSER_BRIDGE_URL_ENV &&
      canonical !== DESKTOP_BROWSER_BRIDGE_TOKEN_ENV
    ) {
      continue;
    }
    if (values.has(canonical) && values.get(canonical) !== value) conflict = true;
    values.set(canonical, value);
  }

  if (values.size === 0) return getDesktopBrowserBridgeConfig();
  const rawUrl = values.get(DESKTOP_BROWSER_BRIDGE_URL_ENV);
  const rawToken = values.get(DESKTOP_BROWSER_BRIDGE_TOKEN_ENV);
  if (conflict) {
    capturedCredentials = new Error("Conflicting Desktop Browser Bridge credentials");
  } else if (rawUrl !== undefined && rawToken !== undefined && validCredentials(rawUrl, rawToken)) {
    capturedCredentials = Object.freeze({
      bridgeUrl: rawUrl.replace(/\/+$/, ""),
      authToken: rawToken,
    });
  } else {
    capturedCredentials = new Error("Missing or invalid Desktop Browser Bridge credentials");
  }
  return getDesktopBrowserBridgeConfig();
}

export function getDesktopBrowserBridgeConfig(): DesktopBrowserBridgeCredentials | undefined {
  if (capturedCredentials instanceof Error) throw capturedCredentials;
  return capturedCredentials;
}

export function setDesktopBrowserBridgeConfigForTests(
  credentials: DesktopBrowserBridgeCredentials | undefined,
): void {
  capturedCredentials =
    credentials === undefined ? undefined : snapshotDesktopBrowserBridgeCredentials(credentials);
}

// 模块加载时立即捕获并清除 process.env 中的桥接凭据，避免后续任何子进程继承泄露。
captureDesktopBrowserBridgeConfigFromEnv();

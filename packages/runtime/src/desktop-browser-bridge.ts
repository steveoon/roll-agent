export const DESKTOP_BROWSER_BRIDGE_ENV_PREFIX = "ROLL_DESKTOP_BROWSER_BRIDGE_" as const;
export const DESKTOP_BROWSER_BRIDGE_URL_ENV = "ROLL_DESKTOP_BROWSER_BRIDGE_URL" as const;
export const DESKTOP_BROWSER_BRIDGE_TOKEN_ENV = "ROLL_DESKTOP_BROWSER_BRIDGE_TOKEN" as const;
export const ROLL_DESKTOP_BROWSER_META_KEY = "roll/desktopBrowser" as const;
export const DESKTOP_BROWSER_TARGET_AGENT_NAME = "browser-use-agent" as const;
export const DESKTOP_BROWSER_MODE_ENDPOINT_PATH = "/v1/browser-mode" as const;
export const DEFAULT_DESKTOP_BROWSER_MODE_TIMEOUT_MS = 2_000;

export const DESKTOP_BROWSER_MODES = {
  embedded: "embedded",
  external: "external",
} as const;
export type DesktopBrowserMode = (typeof DESKTOP_BROWSER_MODES)[keyof typeof DESKTOP_BROWSER_MODES];

export interface DesktopBrowserBridgeCredentials {
  readonly bridgeUrl: string;
  readonly authToken: string;
}

export interface DesktopBrowserToolMeta extends DesktopBrowserBridgeCredentials {
  readonly threadId: string;
  readonly turnId?: string;
}

export type DesktopBrowserModeFetch = (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: Parameters<typeof globalThis.fetch>[1],
) => ReturnType<typeof globalThis.fetch>;

export interface ResolveDesktopBrowserModeInput extends DesktopBrowserBridgeCredentials {
  readonly threadId: string;
  readonly turnId?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetch?: DesktopBrowserModeFetch;
}

let capturedCredentials: DesktopBrowserBridgeCredentials | undefined;

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export function isValidDesktopBrowserBridgeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      isLoopbackHostname(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function isDesktopBrowserBridgeEnvKey(key: string): boolean {
  return key.toUpperCase().startsWith(DESKTOP_BROWSER_BRIDGE_ENV_PREFIX);
}

function readCaseInsensitiveEnvValue(
  env: NodeJS.ProcessEnv,
  canonicalKey: string,
): string | undefined {
  const exact = env[canonicalKey]?.trim();
  if (exact !== undefined && exact.length > 0) {
    return exact;
  }
  const targetUpper = canonicalKey.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === targetUpper) {
      const trimmed = value?.trim();
      if (trimmed !== undefined && trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return undefined;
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
 * 若本次 `env` 中未出现任何桥接环境变量，保持已捕获的私有内存不变；
 * 若出现新值（含不完整或非法值），会立即覆盖旧凭据并清空环境变量，防止凭据泄露或残留。
 */
export function captureDesktopBrowserBridgeConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): DesktopBrowserBridgeCredentials | undefined {
  const bridgeKeys = Object.keys(env).filter(isDesktopBrowserBridgeEnvKey);
  if (bridgeKeys.length === 0) {
    return capturedCredentials;
  }

  const rawUrl = readCaseInsensitiveEnvValue(env, DESKTOP_BROWSER_BRIDGE_URL_ENV);
  const rawToken = readCaseInsensitiveEnvValue(env, DESKTOP_BROWSER_BRIDGE_TOKEN_ENV);

  for (const key of bridgeKeys) {
    delete env[key];
  }

  if (
    rawUrl !== undefined &&
    rawUrl.length > 0 &&
    rawToken !== undefined &&
    rawToken.length > 0 &&
    isValidDesktopBrowserBridgeUrl(rawUrl)
  ) {
    capturedCredentials = Object.freeze({
      bridgeUrl: rawUrl.replace(/\/+$/, ""),
      authToken: rawToken,
    });
  } else {
    capturedCredentials = undefined;
  }

  return capturedCredentials;
}

export function getDesktopBrowserBridgeConfig(): DesktopBrowserBridgeCredentials | undefined {
  return capturedCredentials;
}

export function setDesktopBrowserBridgeConfigForTests(
  credentials: DesktopBrowserBridgeCredentials | undefined,
): void {
  capturedCredentials =
    credentials === undefined
      ? undefined
      : Object.freeze({
          bridgeUrl: credentials.bridgeUrl,
          authToken: credentials.authToken,
        });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function createAbortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/**
 * 向本机 Desktop Browser Bridge 实时查询当前对话应使用的浏览器模式（`GET /v1/browser-mode`）。
 *
 * 路由与安全边界（严格 fail-closed）：
 * - 仅当响应严格为 HTTP 200 且 JSON 为 `{ mode: "external" }` 时返回 `"external"`；
 * - 返回 `mode: "embedded"`、HTTP 404（兼容旧版 Bridge）、或任何网络错误/超时/非 200/非法响应时，
 *   一律返回 `"embedded"`，绝不因 Bridge 故障静默回退到外部 Chrome；
 * - 若调用方传入的 `signal` 自身已取消（而非探测超时），则直接抛出取消错误，避免继续发起幽灵工具调用。
 */
export async function resolveDesktopBrowserMode(
  input: ResolveDesktopBrowserModeInput,
): Promise<DesktopBrowserMode> {
  if (input.signal !== undefined && isSignalAborted(input.signal)) {
    throw createAbortError(input.signal);
  }

  const fetchImpl = input.fetch ?? globalThis.fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_DESKTOP_BROWSER_MODE_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal =
    input.signal !== undefined ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
  const url = `${input.bridgeUrl.replace(/\/+$/, "")}${DESKTOP_BROWSER_MODE_ENDPOINT_PATH}`;

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${input.authToken}`,
        "X-Roll-Thread-Id": input.threadId,
        ...(input.turnId !== undefined ? { "X-Roll-Turn-Id": input.turnId } : {}),
      },
      signal: requestSignal,
    });
  } catch (error) {
    if (isSignalAborted(input.signal)) {
      throw error;
    }
    return DESKTOP_BROWSER_MODES.embedded;
  }

  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    return DESKTOP_BROWSER_MODES.embedded;
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (isSignalAborted(input.signal)) {
      throw error;
    }
    return DESKTOP_BROWSER_MODES.embedded;
  }

  if (isRecord(body) && body["mode"] === DESKTOP_BROWSER_MODES.external) {
    return DESKTOP_BROWSER_MODES.external;
  }
  return DESKTOP_BROWSER_MODES.embedded;
}

/**
 * 解析发往 `browser-use-agent` 的请求级 `_meta["roll/desktopBrowser"]` 载荷：
 * - 当宿主明确路由为 `mode: "external"` 时返回 `undefined`，跳过 `_meta` 注入让 `browser-use-agent` 走外部 Chrome；
 * - 其他情况（`embedded` / 旧 Bridge 404 / 任何故障）严格 fail-closed 返回受控桥接 `_meta`。
 */
export async function resolveDesktopBrowserToolMeta(
  input: ResolveDesktopBrowserModeInput,
): Promise<DesktopBrowserToolMeta | undefined> {
  const mode = await resolveDesktopBrowserMode(input);
  if (mode === DESKTOP_BROWSER_MODES.external) {
    return undefined;
  }
  return {
    bridgeUrl: input.bridgeUrl,
    authToken: input.authToken,
    threadId: input.threadId,
    ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
  };
}

// 模块加载时立即捕获并清除 process.env 中的桥接凭据，避免后续任何子进程继承泄露。
captureDesktopBrowserBridgeConfigFromEnv();

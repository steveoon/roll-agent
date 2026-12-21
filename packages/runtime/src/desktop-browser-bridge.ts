import { isValidDesktopBrowserBridgeUrl } from "@roll-agent/protocol";

export { isValidDesktopBrowserBridgeUrl };

export const DESKTOP_BROWSER_BRIDGE_ENV_PREFIX = "ROLL_DESKTOP_BROWSER_BRIDGE_" as const;
export const DESKTOP_BROWSER_BRIDGE_URL_ENV = "ROLL_DESKTOP_BROWSER_BRIDGE_URL" as const;
export const DESKTOP_BROWSER_BRIDGE_TOKEN_ENV = "ROLL_DESKTOP_BROWSER_BRIDGE_TOKEN" as const;
export const DESKTOP_BROWSER_BRIDGE_CALL_AUTHORIZATION_ENV =
  "ROLL_DESKTOP_BROWSER_BRIDGE_CALL_AUTHORIZATION" as const;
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
  /** Required at launch for direct, per-call authorization. Never inferred from an HTTP error. */
  readonly callAuthorization?: "required";
}

export interface DesktopBrowserToolMeta extends DesktopBrowserBridgeCredentials {
  readonly threadId: string;
  readonly turnId?: string;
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
  callAuthorization,
}: DesktopBrowserBridgeCredentials): DesktopBrowserBridgeCredentials {
  if (
    !validCredentials(bridgeUrl, authToken) ||
    (callAuthorization !== undefined && callAuthorization !== "required")
  ) {
    throw new Error("Invalid Desktop Browser Bridge credentials or authorization");
  }
  return Object.freeze({
    bridgeUrl,
    authToken,
    ...(callAuthorization === undefined ? {} : { callAuthorization }),
  });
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
      canonical !== DESKTOP_BROWSER_BRIDGE_TOKEN_ENV &&
      canonical !== DESKTOP_BROWSER_BRIDGE_CALL_AUTHORIZATION_ENV
    ) {
      continue;
    }
    if (values.has(canonical) && values.get(canonical) !== value) conflict = true;
    values.set(canonical, value);
  }

  if (values.size === 0) return getDesktopBrowserBridgeConfig();
  const rawUrl = values.get(DESKTOP_BROWSER_BRIDGE_URL_ENV);
  const rawToken = values.get(DESKTOP_BROWSER_BRIDGE_TOKEN_ENV);
  const authorization = values.get(DESKTOP_BROWSER_BRIDGE_CALL_AUTHORIZATION_ENV);
  if (conflict) {
    capturedCredentials = new Error("Conflicting Desktop Browser Bridge credentials");
  } else if (authorization !== undefined && authorization !== "required") {
    capturedCredentials = new Error("Unsupported Desktop Browser call authorization");
  } else if (rawUrl !== undefined && rawToken !== undefined && validCredentials(rawUrl, rawToken)) {
    capturedCredentials = Object.freeze({
      bridgeUrl: rawUrl.replace(/\/+$/, ""),
      authToken: rawToken,
      ...(authorization === "required" ? { callAuthorization: authorization } : {}),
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
  const bridge = snapshotDesktopBrowserBridgeCredentials(input);
  if (bridge.callAuthorization !== undefined) {
    throw new Error("Desktop Browser Bridge requires per-call authorization");
  }
  if (input.signal !== undefined && isSignalAborted(input.signal)) {
    throw createAbortError(input.signal);
  }

  const fetchImpl = input.fetch ?? globalThis.fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_DESKTOP_BROWSER_MODE_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal =
    input.signal !== undefined ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
  const url = `${bridge.bridgeUrl.replace(/\/+$/, "")}${DESKTOP_BROWSER_MODE_ENDPOINT_PATH}`;

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${bridge.authToken}`,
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

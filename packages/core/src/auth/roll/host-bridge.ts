import { isAbsolute } from "node:path";
import { z } from "zod/v4";
import { isLoopbackHostname } from "./constants.ts";
import { RollAccountError } from "./errors.ts";

export const HOST_AUTH_BRIDGE_ENV_PREFIX = "ROLL_HOST_AUTH_BRIDGE_" as const;
export const HOST_AUTH_BRIDGE_URL_ENV = "ROLL_HOST_AUTH_BRIDGE_URL" as const;
export const HOST_AUTH_BRIDGE_TOKEN_ENV = "ROLL_HOST_AUTH_BRIDGE_TOKEN" as const;
export const HOST_AUTH_STATUS_PATH = "/v1/auth/status" as const;
export const HOST_AUTH_REPLY_AUTHORITY_EXCHANGE_PATH = "/v1/auth/reply-authority/exchange" as const;

const STATUS_TIMEOUT_MS = 5_000;
const EXCHANGE_TIMEOUT_MS = 15_000;
const AUTH_SCOPE_PATTERN = /^[a-z0-9][a-z0-9:_-]{0,63}$/u;

export interface HostAuthBridgeCredentials {
  readonly bridgeUrl: string;
  readonly authToken: string;
}

const absolutePathSchema = z
  .string()
  .trim()
  .min(1)
  .refine((value) => isAbsolute(value), { message: "must be an absolute path" });

export const authScopeSchema = z.string().regex(AUTH_SCOPE_PATTERN);

const replyAuthorityBaseUrlSchema = z
  .string()
  .trim()
  .min(1)
  .refine((raw) => isValidReplyAuthorityBaseUrl(raw), {
    message: "must be an https:// URL or loopback http:// URL without credentials/query/hash",
  })
  .transform((raw) => raw.replace(/\/+$/u, ""));

export const hostAuthStatusSchema = z.object({
  signedIn: z.boolean(),
  authScope: authScopeSchema,
  tokenFilePath: absolutePathSchema,
  outboxDbPath: absolutePathSchema.optional(),
});

export type HostAuthStatus = z.infer<typeof hostAuthStatusSchema>;

export const hostReplyAuthorityExchangeResponseSchema = z.object({
  tokenFilePath: absolutePathSchema,
  accessToken: z.string().min(1),
  baseUrl: replyAuthorityBaseUrlSchema,
  expiresAt: z.number().int().positive(),
  tenantIds: z.array(z.string().min(1)).min(1),
  scopes: z.array(z.string()),
  authScope: authScopeSchema,
  refreshed: z.boolean(),
});

export type HostReplyAuthorityExchangeResult = z.infer<
  typeof hostReplyAuthorityExchangeResponseSchema
>;

const bridgeErrorPayloadSchema = z.object({
  error: z.string().optional(),
  message: z.string().optional(),
});

export function isValidAuthScope(value: string): boolean {
  return AUTH_SCOPE_PATTERN.test(value);
}

export function isValidHostAuthBridgeUrl(rawUrl: string): boolean {
  try {
    if (!/^https?:\/\/[^/@?#\\\s]+(?:\/[^?#\\\s]*)?$/iu.test(rawUrl)) {
      return false;
    }
    return isLoopbackHostname(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

function isValidReplyAuthorityBaseUrl(rawUrl: string): boolean {
  try {
    if (!/^https?:\/\/[^/@?#\\\s]+(?:\/[^?#\\\s]*)?$/iu.test(rawUrl)) {
      return false;
    }
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") {
      return true;
    }
    return parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

function validCredentials(bridgeUrl: string, authToken: string): boolean {
  return (
    typeof bridgeUrl === "string" &&
    isValidHostAuthBridgeUrl(bridgeUrl) &&
    typeof authToken === "string" &&
    authToken.trim().length > 0
  );
}

function isHostAuthBridgeEnvKey(key: string): boolean {
  return key.toUpperCase().startsWith(HOST_AUTH_BRIDGE_ENV_PREFIX);
}

// Undefined means standard CLI mode. A rejected host configuration must never fall back to CLI
// credentials merely because an earlier startup step scrubbed process.env before propagating.
let capturedCredentials: HostAuthBridgeCredentials | Error | undefined;

export function stripHostAuthBridgeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  let hasBridgeKey = false;
  for (const key of Object.keys(env)) {
    if (isHostAuthBridgeEnvKey(key)) {
      hasBridgeKey = true;
      break;
    }
  }
  if (!hasBridgeKey) {
    return env;
  }

  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (!isHostAuthBridgeEnvKey(key)) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

/**
 * 从环境变量捕获宿主私有 Auth Bridge 凭据到进程私有内存，并立即删除所有
 * `ROLL_HOST_AUTH_BRIDGE_*`（大小写不敏感）环境变量键，避免泄露给任何子进程。
 *
 * 未提供 `URL`/`TOKEN` 时保留当前状态；显式配置冲突或非法时锁定错误态（Fail-Closed），
 * 绝不回退读取 CLI 的 `~/.roll-agent/auth/roll/session.json`。
 */
export function captureHostAuthBridgeConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): HostAuthBridgeCredentials | undefined {
  const bridgeKeys = Object.keys(env).filter(isHostAuthBridgeEnvKey);
  const values = new Map<string, string>();
  let conflict = false;
  for (const key of bridgeKeys) {
    const canonical = key.toUpperCase();
    const value = env[key]?.trim() ?? "";
    delete env[key];
    if (canonical !== HOST_AUTH_BRIDGE_URL_ENV && canonical !== HOST_AUTH_BRIDGE_TOKEN_ENV) {
      continue;
    }
    if (values.has(canonical) && values.get(canonical) !== value) {
      conflict = true;
    }
    values.set(canonical, value);
  }

  if (values.size === 0) {
    return getHostAuthBridgeConfig();
  }

  const rawUrl = values.get(HOST_AUTH_BRIDGE_URL_ENV);
  const rawToken = values.get(HOST_AUTH_BRIDGE_TOKEN_ENV);
  if (conflict) {
    capturedCredentials = new RollAccountError(
      "host_auth_bridge_invalid",
      "宿主认证桥接环境变量存在冲突，已拒绝回退至 CLI 登录态。",
    );
  } else if (rawUrl !== undefined && rawToken !== undefined && validCredentials(rawUrl, rawToken)) {
    capturedCredentials = Object.freeze({
      bridgeUrl: rawUrl.replace(/\/+$/u, ""),
      authToken: rawToken,
    });
  } else {
    capturedCredentials = new RollAccountError(
      "host_auth_bridge_invalid",
      "宿主认证桥接配置缺失或无效，已拒绝回退至 CLI 登录态。",
    );
  }
  return getHostAuthBridgeConfig();
}

export function getHostAuthBridgeConfig(): HostAuthBridgeCredentials | undefined {
  if (capturedCredentials instanceof Error) {
    throw capturedCredentials;
  }
  return capturedCredentials;
}

/** 返回当前进程是否声明了宿主认证桥接（包括配置非法锁定的 fail-closed 状态）。 */
export function hasHostAuthBridgeConfig(): boolean {
  return capturedCredentials !== undefined;
}

export function setHostAuthBridgeConfigForTests(
  credentials: HostAuthBridgeCredentials | Error | undefined,
): void {
  if (credentials === undefined || credentials instanceof Error) {
    capturedCredentials = credentials;
    return;
  }
  if (!validCredentials(credentials.bridgeUrl, credentials.authToken)) {
    throw new Error("Invalid Host Auth Bridge credentials");
  }
  capturedCredentials = Object.freeze({
    bridgeUrl: credentials.bridgeUrl.replace(/\/+$/u, ""),
    authToken: credentials.authToken.trim(),
  });
}

export interface HostAuthBridgeClientOptions {
  readonly credentials: HostAuthBridgeCredentials;
  readonly fetch?: typeof globalThis.fetch;
}

export class HostAuthBridgeClient {
  private readonly credentials: HostAuthBridgeCredentials;
  private readonly fetch: typeof globalThis.fetch;

  constructor(options: HostAuthBridgeClientOptions) {
    if (!validCredentials(options.credentials.bridgeUrl, options.credentials.authToken)) {
      throw new RollAccountError(
        "host_auth_bridge_invalid",
        "宿主认证桥接配置无效，已拒绝回退至 CLI 登录态。",
      );
    }
    this.credentials = Object.freeze({
      bridgeUrl: options.credentials.bridgeUrl.replace(/\/+$/u, ""),
      authToken: options.credentials.authToken.trim(),
    });
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  async getStatus(signal?: AbortSignal): Promise<HostAuthStatus> {
    signal?.throwIfAborted();
    const response = await this.request(
      HOST_AUTH_STATUS_PATH,
      { method: "GET" },
      STATUS_TIMEOUT_MS,
      "host_auth_bridge_unreachable",
      "无法连接 Roll 宿主认证桥接以确认登录状态，请重试。",
      signal,
    );

    if (!response.ok) {
      throw await toHostBridgeError(response, "获取 Roll 宿主登录状态失败");
    }

    let rawPayload: unknown;
    try {
      rawPayload = await response.json();
    } catch {
      throw new RollAccountError(
        "host_auth_bridge_invalid_response",
        "Roll 宿主认证桥接返回了无效的状态响应。",
      );
    }

    const parsed = hostAuthStatusSchema.safeParse(rawPayload);
    if (!parsed.success) {
      throw new RollAccountError(
        "host_auth_bridge_invalid_response",
        "Roll 宿主认证桥接返回了格式不完整的状态响应。",
      );
    }
    return parsed.data;
  }

  async ensureToken(options?: {
    readonly signal?: AbortSignal;
    readonly forceRefresh?: boolean;
  }): Promise<HostReplyAuthorityExchangeResult> {
    options?.signal?.throwIfAborted();
    const response = await this.request(
      HOST_AUTH_REPLY_AUTHORITY_EXCHANGE_PATH,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ forceRefresh: options?.forceRefresh === true }),
      },
      EXCHANGE_TIMEOUT_MS,
      "reply_authority_exchange_unreachable",
      "无法连接 Roll 宿主认证桥接换取 Reply Authority 票据，请重试。",
      options?.signal,
    );

    if (!response.ok) {
      throw await toHostBridgeError(response, "换取 Reply Authority 访问票据失败");
    }

    let rawPayload: unknown;
    try {
      rawPayload = await response.json();
    } catch {
      throw new RollAccountError(
        "reply_authority_exchange_invalid",
        "Roll 宿主认证桥接返回了无效的 Reply Authority 票据响应。",
      );
    }

    const parsed = hostReplyAuthorityExchangeResponseSchema.safeParse(rawPayload);
    if (!parsed.success) {
      throw new RollAccountError(
        "reply_authority_exchange_invalid",
        "Roll 宿主认证桥接返回了格式不完整的 Reply Authority 票据响应。",
      );
    }
    return parsed.data;
  }

  private async request(
    path: string,
    init: RequestInit,
    timeoutMs: number,
    unreachableCode: string,
    unreachableMessage: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const requestSignal =
      signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);

    try {
      return await this.fetch(`${this.credentials.bridgeUrl}${path}`, {
        ...init,
        headers: {
          ...init.headers,
          authorization: `Bearer ${this.credentials.authToken}`,
        },
        signal: requestSignal,
      });
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      throw new RollAccountError(unreachableCode, unreachableMessage);
    }
  }
}

export function createCapturedHostAuthBridgeClient(
  fetchImpl?: typeof globalThis.fetch,
): HostAuthBridgeClient | undefined {
  const credentials = getHostAuthBridgeConfig();
  if (credentials === undefined) {
    return undefined;
  }
  return new HostAuthBridgeClient({
    credentials,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}

async function toHostBridgeError(
  response: Response,
  fallbackPrefix: string,
): Promise<RollAccountError> {
  let code: string | undefined;
  let message: string | undefined;
  try {
    const parsed = bridgeErrorPayloadSchema.safeParse(await response.json());
    if (parsed.success) {
      if (parsed.data.error && parsed.data.error.trim().length > 0) {
        code = parsed.data.error.trim();
      }
      if (parsed.data.message && parsed.data.message.trim().length > 0) {
        message = parsed.data.message.trim().slice(0, 500);
      }
    }
  } catch {
    // Ignore non-JSON bodies.
  }

  if (response.status === 401) {
    return new RollAccountError(
      code ?? "login_required",
      message ?? "尚未登录 Roll 账号，请先在桌面端完成登录。",
      401,
    );
  }
  if (response.status === 409) {
    return new RollAccountError(
      code ?? "session_changed",
      message ?? "Roll 登录会话已变更，请重新发起请求。",
      409,
    );
  }
  return new RollAccountError(
    code ?? `http_${String(response.status)}`,
    message ?? `${fallbackPrefix}（HTTP ${String(response.status)}）。`,
    response.status,
  );
}

// 模块加载时立即捕获并擦除 process.env 中的桥接凭据，防止后续任意子进程继承泄露。
captureHostAuthBridgeConfigFromEnv();

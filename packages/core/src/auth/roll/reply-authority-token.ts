import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { z } from "zod/v4";
import {
  AgentLifecycleBusyError,
  acquireAgentLifecycleLock,
} from "../../registry/process-manager.ts";
import { RollAccountError } from "./errors.ts";
import { getRollAccountService, type RollAccountService } from "./service.ts";

const EXCHANGE_TIMEOUT_MS = 15_000;
const REFRESH_LEAD_TIME_MS = 90_000;
const REPLY_AUTHORITY_AUDIENCE = "reply-authority" as const;

const exchangeResponseSchema = z.object({
  tokenType: z.literal("Bearer"),
  accessToken: z.string().min(1),
  expiresIn: z.number().int().positive(),
  expiresAt: z.string().min(1),
  audience: z.literal(REPLY_AUTHORITY_AUDIENCE),
  baseUrl: z.string().url(),
  tenantIds: z.array(z.string().min(1)).min(1),
  scopes: z.array(z.string()),
});

const exchangeErrorSchema = z.object({
  error: z.string().optional(),
  message: z.string().optional(),
});

const cachedTokenFileSchema = z.object({
  version: z.literal(1),
  issuer: z.string().url(),
  userId: z.string().min(1),
  baseUrl: z.string().url(),
  accessToken: z.string().min(1),
  expiresAt: z.number().int().positive(),
  tenantIds: z.array(z.string().min(1)).min(1),
  scopes: z.array(z.string()),
});

type CachedReplyAuthorityToken = z.infer<typeof cachedTokenFileSchema>;

export interface ReplyAuthorityTokenResult {
  readonly tokenFilePath: string;
  readonly accessToken: string;
  readonly baseUrl: string;
  readonly expiresAt: number;
  readonly tenantIds: readonly string[];
  readonly scopes: readonly string[];
  readonly refreshed: boolean;
}

export type RollReplyAuthorityTokenAuth = Pick<
  RollAccountService,
  "getIssuer" | "getCredentialDirectory" | "getAccessToken" | "whoami" | "commitIfCurrent"
>;

export interface RollReplyAuthorityTokenProviderOptions {
  readonly auth?: RollReplyAuthorityTokenAuth;
  readonly directory?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
}

export class RollReplyAuthorityTokenProvider {
  private readonly auth: RollReplyAuthorityTokenAuth;
  private readonly directory: string;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;

  constructor(options: RollReplyAuthorityTokenProviderOptions = {}) {
    const auth: RollReplyAuthorityTokenAuth = options.auth ?? getRollAccountService();
    this.auth = auth;
    this.directory = resolvePath(options.directory ?? auth.getCredentialDirectory());
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }

  getTokenFilePath(): string {
    return resolvePath(this.directory, "reply-authority-token.json");
  }

  clear(): void {
    const target = this.getTokenFilePath();
    if (existsSync(target)) {
      try {
        unlinkSync(target);
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  async ensureToken(options?: {
    readonly signal?: AbortSignal;
    readonly forceRefresh?: boolean;
  }): Promise<ReplyAuthorityTokenResult> {
    options?.signal?.throwIfAborted();
    const status = await this.auth.whoami({
      verifyRemote: false,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (!status.signedIn || !status.user) {
      throw new RollAccountError("login_required", "尚未登录 Roll 账号。请运行 roll login。");
    }

    const issuer = this.auth.getIssuer().replace(/\/+$/u, "");
    const userId = status.user.id;
    const cached = options?.forceRefresh ? undefined : this.readMatchingCache(issuer, userId);
    if (cached && cached.expiresAt > this.now() + REFRESH_LEAD_TIME_MS) {
      return this.toResult(cached, false);
    }

    return this.withLock(async () => {
      options?.signal?.throwIfAborted();
      if (!options?.forceRefresh) {
        const rechecked = this.readMatchingCache(issuer, userId);
        if (rechecked && rechecked.expiresAt > this.now() + REFRESH_LEAD_TIME_MS) {
          return this.toResult(rechecked, false);
        }
      }

      const rollAccessToken = await this.auth.getAccessToken(options?.signal);
      const timeoutSignal = AbortSignal.timeout(EXCHANGE_TIMEOUT_MS);
      const requestSignal =
        options?.signal === undefined
          ? timeoutSignal
          : AbortSignal.any([options.signal, timeoutSignal]);

      let response: Response;
      try {
        response = await this.fetch(`${issuer}/api/tokens/exchange`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${rollAccessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ audience: REPLY_AUTHORITY_AUDIENCE }),
          signal: requestSignal,
        });
      } catch (error) {
        if (options?.signal?.aborted) {
          throw error;
        }
        // If exchange transiently fails but we still have a non-expired cached token, reuse it.
        const fallback = this.readMatchingCache(issuer, userId);
        if (fallback && fallback.expiresAt > this.now()) {
          return this.toResult(fallback, false);
        }
        throw new RollAccountError(
          "reply_authority_exchange_unreachable",
          "暂时无法连接 Roll 控制面换取 Reply Authority 访问票据，请检查网络后重试。",
        );
      }

      if (!response.ok) {
        throw await toExchangeError(response);
      }

      let rawPayload: unknown;
      try {
        rawPayload = await response.json();
      } catch {
        throw new RollAccountError(
          "reply_authority_exchange_invalid",
          "Roll 控制面返回了无效的 Reply Authority 票据响应。",
        );
      }

      const parsed = exchangeResponseSchema.safeParse(rawPayload);
      if (!parsed.success) {
        throw new RollAccountError(
          "reply_authority_exchange_invalid",
          "Roll 控制面返回了格式不完整的 Reply Authority 票据响应。",
        );
      }

      const expiresAtMs = Date.parse(parsed.data.expiresAt);
      const record: CachedReplyAuthorityToken = {
        version: 1,
        issuer,
        userId,
        baseUrl: parsed.data.baseUrl.replace(/\/+$/u, ""),
        accessToken: parsed.data.accessToken,
        expiresAt: Number.isFinite(expiresAtMs)
          ? Math.floor(expiresAtMs)
          : this.now() + parsed.data.expiresIn * 1000,
        tenantIds: parsed.data.tenantIds,
        scopes: parsed.data.scopes,
      };
      const committed = await this.auth.commitIfCurrent(
        userId,
        rollAccessToken,
        () => this.writeCacheAtomic(record),
        options?.signal,
      );
      if (!committed) {
        throw new RollAccountError("session_changed", "Roll 登录会话已变更，请重新发起请求。");
      }
      return this.toResult(record, true);
    }, options?.signal);
  }

  private toResult(
    record: CachedReplyAuthorityToken,
    refreshed: boolean,
  ): ReplyAuthorityTokenResult {
    return {
      tokenFilePath: this.getTokenFilePath(),
      accessToken: record.accessToken,
      baseUrl: record.baseUrl,
      expiresAt: record.expiresAt,
      tenantIds: record.tenantIds,
      scopes: record.scopes,
      refreshed,
    };
  }

  private readMatchingCache(issuer: string, userId: string): CachedReplyAuthorityToken | undefined {
    const target = this.getTokenFilePath();
    if (!existsSync(target)) {
      return undefined;
    }
    try {
      if (!lstatSync(target).isFile()) {
        return undefined;
      }
      if (process.platform !== "win32") {
        chmodSync(target, 0o600);
      }
      const parsed = cachedTokenFileSchema.safeParse(JSON.parse(readFileSync(target, "utf8")));
      if (!parsed.success) {
        return undefined;
      }
      if (parsed.data.issuer !== issuer || parsed.data.userId !== userId) {
        return undefined;
      }
      return parsed.data;
    } catch {
      return undefined;
    }
  }

  private writeCacheAtomic(record: CachedReplyAuthorityToken): void {
    this.ensureDirectory();
    const target = this.getTokenFilePath();
    const temporary = `${target}.${randomUUID()}.tmp`;
    let descriptor: number | undefined;
    try {
      descriptor = openSync(temporary, "wx", 0o600);
      writeFileSync(descriptor, `${JSON.stringify(record)}\n`, "utf8");
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      renameSync(temporary, target);
      if (process.platform !== "win32") {
        descriptor = openSync(dirname(target), "r");
        fsyncSync(descriptor);
        closeSync(descriptor);
        descriptor = undefined;
      }
    } finally {
      if (descriptor !== undefined) {
        closeSync(descriptor);
      }
      if (existsSync(temporary)) {
        unlinkSync(temporary);
      }
    }
  }

  private ensureDirectory(): void {
    for (const dir of [this.directory, resolvePath(this.directory, "pids")]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!lstatSync(dir).isDirectory()) {
        throw new Error("Roll 账号凭证目录必须是本地目录。");
      }
      if (process.platform !== "win32") {
        chmodSync(dir, 0o700);
      }
    }
  }

  private async withLock<T>(operation: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    this.ensureDirectory();
    const deadline = Date.now() + 30_000;
    while (true) {
      signal?.throwIfAborted();
      let lock;
      try {
        lock = acquireAgentLifecycleLock(this.directory, "roll-reply-authority-token");
      } catch (error) {
        if (!(error instanceof AgentLifecycleBusyError)) {
          throw error;
        }
        if (Date.now() >= deadline) {
          throw new RollAccountError(
            "reply_authority_lock_timeout",
            "正在刷新 Reply Authority 票据，请稍后重试。",
          );
        }
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          }, 30);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
        continue;
      }
      try {
        return await operation();
      } finally {
        lock.release();
      }
    }
  }
}

async function toExchangeError(response: Response): Promise<RollAccountError> {
  if (response.status === 401) {
    return new RollAccountError("login_required", "Roll 登录会话已失效，请重新运行 roll login。");
  }
  try {
    const parsed = exchangeErrorSchema.safeParse(await response.json());
    if (parsed.success) {
      const code = parsed.data.error ?? `http_${String(response.status)}`;
      const message =
        parsed.data.message && parsed.data.message.trim().length > 0
          ? parsed.data.message.trim()
          : `换取 Reply Authority 访问票据失败（HTTP ${String(response.status)}）。`;
      return new RollAccountError(code, message);
    }
  } catch {
    // Ignore non-JSON bodies.
  }
  return new RollAccountError(
    `http_${String(response.status)}`,
    `换取 Reply Authority 访问票据失败（HTTP ${String(response.status)}）。`,
  );
}

let defaultProvider: RollReplyAuthorityTokenProvider | undefined;

export function getRollReplyAuthorityTokenProvider(
  service?: RollAccountService,
): RollReplyAuthorityTokenProvider {
  if (service !== undefined) {
    return new RollReplyAuthorityTokenProvider({ auth: service });
  }
  defaultProvider ??= new RollReplyAuthorityTokenProvider();
  return defaultProvider;
}

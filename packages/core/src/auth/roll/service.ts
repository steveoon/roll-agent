import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { hostname, homedir } from "node:os";
import { resolve } from "node:path";
import { createLocalJWKSet, jwtVerify } from "jose";
import { z } from "zod/v4";
import {
  ROLL_ACCESS_TOKEN_AUDIENCE,
  ROLL_ACCOUNT_SCOPE,
  ROLL_CLI_CLIENT_ID,
  isLoopbackHostname,
  normalizeRollAuthIssuer,
  resolveRollAuthIssuer,
} from "./constants.ts";
import { RollAccountError, isTemporaryRollAuthError, isTerminalRollAuthError } from "./errors.ts";
import {
  rollAccountLoginProgressSchema,
  rollAccountLogoutResultSchema,
  rollAccountStatusSchema,
  rollAccountUserSchema,
  type RollAccountLoginProgress,
  type RollAccountLogoutResult,
  type RollAccountSessionRecord,
  type RollAccountStatus,
  type RollAccountUser,
} from "./schemas.ts";
import { RollAccountCredentialStore } from "./storage.ts";
export { RollAccountError } from "./errors.ts";

const discoveryMetadataSchema = z.object({
  issuer: z.string().url(),
  authorization_endpoint: z.string().url(),
  token_endpoint: z.string().url(),
  revocation_endpoint: z.string().url().optional(),
  userinfo_endpoint: z.string().url().optional(),
  jwks_uri: z.string().url(),
});

const tokenResponseSchema = z.object({
  token_type: z.literal("Bearer"),
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  scope: z.string().optional(),
  user: rollAccountUserSchema.optional(),
});

const userInfoResponseSchema = z.object({
  user: rollAccountUserSchema,
});

const jwksSchema = z.object({
  keys: z.array(z.object({ kty: z.string() }).passthrough()).min(1),
});

const errorCodeSchema = z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/);

export type RollAccountServiceOptions = {
  directory?: string;
  store?: RollAccountCredentialStore;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  openBrowser?: (url: string) => Promise<void>;
  issuer?: string;
  clientId?: string;
  deviceName?: string;
  loginTimeoutMs?: number;
};

type LoginAttempt = {
  progress: RollAccountLoginProgress;
  server: Server;
  abort: AbortController;
  timer: ReturnType<typeof setTimeout>;
};

export class RollAccountService {
  private readonly store: RollAccountCredentialStore;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly openBrowser: (url: string) => Promise<void>;
  private readonly issuer: string;
  private readonly clientId: string;
  private readonly deviceName: string;
  private readonly loginTimeoutMs: number;
  private metadataCache: z.infer<typeof discoveryMetadataSchema> | undefined;
  private readonly attempts = new Map<string, LoginAttempt>();

  constructor(options: RollAccountServiceOptions = {}) {
    this.store =
      options.store ??
      new RollAccountCredentialStore(
        options.directory ?? resolve(homedir(), ".roll-agent", "auth", "roll"),
      );
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.openBrowser = options.openBrowser ?? openSystemBrowser;
    this.issuer =
      options.issuer === undefined
        ? resolveRollAuthIssuer()
        : normalizeRollAuthIssuer(options.issuer, "issuer");
    this.clientId = options.clientId ?? ROLL_CLI_CLIENT_ID;
    this.deviceName = options.deviceName ?? `${hostname()} (${process.platform})`;
    this.loginTimeoutMs = options.loginTimeoutMs ?? 5 * 60_000;
  }

  getIssuer(): string {
    return this.issuer;
  }

  getCredentialDirectory(): string {
    return this.store.directory;
  }

  async beginLogin(): Promise<RollAccountLoginProgress> {
    const metadata = await this.metadata();
    const id = randomUUID();
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(48).toString("base64url");
    const server = createServer();

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const address = server.address();
    if (address === null || typeof address === "string") {
      server.close();
      throw new RollAccountError("callback_unavailable", "无法创建本机登录回调服务。");
    }

    const redirectUri = `http://127.0.0.1:${String(address.port)}/auth/callback`;
    const authorization = new URL(metadata.authorization_endpoint);
    for (const [key, value] of Object.entries({
      client_id: this.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: ROLL_ACCOUNT_SCOPE,
      state,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      device_name: this.deviceName,
    })) {
      authorization.searchParams.set(key, value);
    }

    const attempt: LoginAttempt = {
      progress: {
        id,
        state: "waiting",
        authorizeUrl: authorization.href,
        browserOpened: false,
      },
      server,
      abort: new AbortController(),
      timer: setTimeout(
        () => this.finishAttempt(id, "timed-out", "登录已超时，请重新执行 roll login。"),
        this.loginTimeoutMs,
      ),
    };
    this.attempts.set(id, attempt);
    this.pruneAttempts();

    server.on("request", (request, response) => {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Connection", "close");
      let callback: URL;
      try {
        callback = new URL(request.url ?? "/", redirectUri);
      } catch {
        response.statusCode = 400;
        response.end(renderCallbackHtml("登录回调无效", "请返回终端重新执行 roll login。"));
        return;
      }

      if (
        request.method !== "GET" ||
        callback.origin !== new URL(redirectUri).origin ||
        callback.pathname !== "/auth/callback" ||
        callback.searchParams.get("state") !== state ||
        attempt.progress.state !== "waiting"
      ) {
        response.statusCode = 400;
        response.end(renderCallbackHtml("登录回调无效或已结束", "请返回终端确认状态。"));
        return;
      }

      const oauthError = callback.searchParams.get("error");
      if (oauthError !== null) {
        this.finishAttempt(
          id,
          oauthError === "access_denied" ? "denied" : "failed",
          oauthError === "access_denied" ? "已取消 Roll 账号授权。" : "Roll 账号授权未完成。",
        );
        response.end(renderCallbackHtml("未完成登录", "你可以关闭此窗口并返回终端。"));
        return;
      }

      const code = callback.searchParams.get("code");
      if (!code) {
        this.finishAttempt(id, "failed", "登录回调缺少授权码。");
        response.statusCode = 400;
        response.end(renderCallbackHtml("登录失败", "回调缺少授权码，请返回终端重试。"));
        return;
      }

      attempt.progress = {
        ...attempt.progress,
        state: "exchanging",
      };
      response.end(
        renderCallbackHtml("授权已完成", "正在终端保存登录状态，可以关闭此浏览器标签页。"),
      );
      this.completeLogin(attempt, { code, verifier, redirectUri });
    });

    try {
      await this.openBrowser(authorization.href);
      if (attempt.progress.state === "waiting" || attempt.progress.state === "exchanging") {
        attempt.progress = { ...attempt.progress, browserOpened: true };
      }
    } catch {
      if (attempt.progress.state === "waiting" || attempt.progress.state === "exchanging") {
        attempt.progress = { ...attempt.progress, browserOpened: false };
      }
    }

    return this.loginStatus(id);
  }

  loginStatus(id: string): RollAccountLoginProgress {
    const attempt = this.attempts.get(id);
    if (!attempt) {
      throw new RollAccountError("login_not_found", "此登录操作不存在或已过期，请重新发起登录。");
    }
    return rollAccountLoginProgressSchema.parse(attempt.progress);
  }

  cancelLogin(id: string): RollAccountLoginProgress {
    const progress = this.loginStatus(id);
    if (progress.state === "waiting" || progress.state === "exchanging") {
      this.finishAttempt(id, "cancelled", "已取消登录。");
    }
    return this.loginStatus(id);
  }

  async getAccessToken(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    let session = this.readMatchingSession();
    if (!session) {
      throw new RollAccountError("login_required", "尚未登录 Roll 账号。请运行 roll login。");
    }

    if (session.credentials.expiresAt <= this.now() + 60_000) {
      try {
        await this.refreshSession(session, signal);
      } catch (error) {
        const latest = this.readMatchingSession();
        if (
          !latest ||
          !isTemporaryRollAuthError(error) ||
          latest.credentials.expiresAt <= this.now()
        ) {
          throw error;
        }
      }
      session = this.readMatchingSession();
      if (!session) {
        throw new RollAccountError(
          "login_required",
          "Roll 登录会话已失效，请重新运行 roll login。",
        );
      }
    }

    if (session.credentials.expiresAt <= this.now()) {
      throw new RollAccountError("token_expired", "Roll 访问令牌已过期，请重新运行 roll login。");
    }

    return session.credentials.accessToken;
  }

  async refresh(signal?: AbortSignal): Promise<{ refreshed: boolean; user: RollAccountUser }> {
    const before = this.readMatchingSession();
    if (!before) {
      throw new RollAccountError("login_required", "尚未登录 Roll 账号。请运行 roll login。");
    }

    return this.refreshSession(before, signal);
  }

  private async refreshSession(
    before: RollAccountSessionRecord,
    signal?: AbortSignal,
  ): Promise<{ refreshed: boolean; user: RollAccountUser }> {
    return this.store.withLock(async () => {
      signal?.throwIfAborted();
      const current = this.readMatchingSession();
      if (!current) {
        throw new RollAccountError(
          "login_required",
          "Roll 登录会话已失效，请重新运行 roll login。",
        );
      }

      // Another process signed in or rotated the session while we waited.
      if (
        current.credentials.accessToken !== before.credentials.accessToken ||
        current.credentials.refreshToken !== before.credentials.refreshToken
      ) {
        return { refreshed: false, user: current.user };
      }

      try {
        // Load JWKS before consuming a rotating refresh token so transient key outages
        // never strand a newly rotated token.
        const verificationKeys = await this.identityKeys(signal);
        const token = await this.exchange(
          {
            grant_type: "refresh_token",
            client_id: this.clientId,
            refresh_token: current.credentials.refreshToken,
          },
          signal,
          true,
        );
        await this.verifyAccessToken(token.access_token, current.user.id, verificationKeys);
        const user = token.user ?? current.user;
        this.store.save({
          version: 1,
          issuer: this.issuer,
          clientId: this.clientId,
          user,
          credentials: {
            accessToken: token.access_token,
            refreshToken: token.refresh_token,
            expiresAt: this.now() + token.expires_in * 1000,
            savedAt: this.now(),
            scope: token.scope ?? current.credentials.scope,
          },
        });
        return { refreshed: true, user };
      } catch (error) {
        if (isTerminalRollAuthError(error)) {
          this.store.clear();
          throw new RollAccountError(
            error instanceof RollAccountError ? error.code : "invalid_grant",
            "Roll 登录会话已失效，请重新运行 roll login。",
            error instanceof RollAccountError ? error.status : undefined,
          );
        }
        throw error;
      }
    }, signal);
  }

  /** Serialize only the final write with login, logout and refresh. Network I/O stays outside. */
  async commitIfCurrent(
    userId: string,
    accessToken: string,
    commit: () => void,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.store.withLock(() => {
      const current = this.readMatchingSession();
      if (current?.user.id !== userId || current.credentials.accessToken !== accessToken) {
        return false;
      }
      commit();
      return true;
    }, signal);
  }

  private localStatus(): RollAccountStatus {
    const session = this.readMatchingSession();
    return rollAccountStatusSchema.parse({
      signedIn: session !== undefined,
      issuer: this.issuer,
      ...(session ? { user: session.user, expiresAt: session.credentials.expiresAt } : {}),
    });
  }

  async whoami(
    options: { verifyRemote?: boolean; signal?: AbortSignal } = {},
  ): Promise<RollAccountStatus> {
    const status = this.localStatus();
    if (!status.signedIn || options.verifyRemote === false) {
      return status;
    }

    try {
      const accessToken = await this.getAccessToken(options.signal);
      const metadata = await this.metadata(options.signal);
      const latestSession = this.readMatchingSession();
      if (!metadata.userinfo_endpoint || latestSession?.credentials.accessToken !== accessToken) {
        return this.localStatus();
      }

      const response = await this.fetchWithTimeout(
        metadata.userinfo_endpoint,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${accessToken}` },
        },
        options.signal,
      );

      if (response.status === 401 || response.status === 403) {
        await this.refreshSession(latestSession, options.signal);
        return this.localStatus();
      }

      if (!response.ok) {
        const error = await this.responseError(response, "userinfo_failed");
        if (isTerminalRollAuthError(error)) {
          await this.commitIfCurrent(
            latestSession.user.id,
            accessToken,
            () => this.store.clear(),
            options.signal,
          );
        }
        throw error;
      }

      const { user } = userInfoResponseSchema.parse(await response.json());
      await this.commitIfCurrent(
        user.id,
        accessToken,
        () => this.store.save({ ...latestSession, user }),
        options.signal,
      );
      return this.localStatus();
    } catch (error) {
      if (isTerminalRollAuthError(error)) {
        // Refresh and userinfo already clear their own session under the account lock.
        const current = this.localStatus();
        return current.signedIn
          ? current
          : {
              ...current,
              warning: error instanceof Error ? error.message : "登录会话已失效，请重新登录。",
            };
      }
      if (isTemporaryRollAuthError(error)) {
        const cached = this.localStatus();
        if (cached.signedIn) {
          return {
            ...cached,
            offline: true,
            warning: "当前无法连接 Roll 认证服务，已展示本机缓存账号信息。",
          };
        }
      }
      throw error;
    }
  }

  async logout(): Promise<RollAccountLogoutResult> {
    return this.store.withLock(async () => {
      const existing = this.readMatchingSession();
      if (!existing) {
        return rollAccountLogoutResultSchema.parse({
          signedOut: true,
          hadSession: false,
          revocationConfirmed: true,
        });
      }

      let revocationConfirmed = false;
      for (let retry = 0; retry < 3; retry += 1) {
        try {
          const endpoint = (await this.metadata()).revocation_endpoint;
          if (endpoint === undefined) {
            break;
          }
          const response = await this.fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              token: existing.credentials.refreshToken,
              client_id: this.clientId,
              token_type_hint: "refresh_token",
            }),
            signal: AbortSignal.timeout(10_000),
          });
          if (response.status === 200) {
            revocationConfirmed = true;
            break;
          }
          if (response.status < 500) {
            break;
          }
        } catch {
          // Local sign-out always completes even if remote revocation is unreachable.
        }
        if (retry < 2) {
          await new Promise<void>((resolve) => setTimeout(resolve, 200 * 2 ** retry));
        }
      }

      this.store.clear();
      return rollAccountLogoutResultSchema.parse({
        signedOut: true,
        hadSession: true,
        revocationConfirmed,
      });
    });
  }

  private readMatchingSession(): RollAccountSessionRecord | undefined {
    try {
      const record = this.store.read();
      if (!record || record.issuer !== this.issuer) {
        return undefined;
      }
      return record;
    } catch {
      return undefined;
    }
  }

  private async completeLogin(
    attempt: LoginAttempt,
    input: { code: string; verifier: string; redirectUri: string },
  ): Promise<void> {
    try {
      await this.store.withLock(async () => {
        if (attempt.abort.signal.aborted) {
          return;
        }
        const verificationKeys = await this.identityKeys(attempt.abort.signal);
        const token = await this.exchange(
          {
            grant_type: "authorization_code",
            client_id: this.clientId,
            code: input.code,
            code_verifier: input.verifier,
            redirect_uri: input.redirectUri,
          },
          attempt.abort.signal,
        );
        const verified = await this.verifyAccessToken(
          token.access_token,
          undefined,
          verificationKeys,
        );

        let user = token.user;
        if (!user) {
          const metadata = await this.metadata(attempt.abort.signal);
          if (!metadata.userinfo_endpoint) {
            throw new RollAccountError("invalid_token_response", "登录响应缺少用户信息。");
          }
          const response = await this.fetchWithTimeout(
            metadata.userinfo_endpoint,
            {
              method: "GET",
              headers: { Authorization: `Bearer ${token.access_token}` },
            },
            attempt.abort.signal,
          );
          if (!response.ok) {
            throw await this.responseError(response, "userinfo_failed");
          }
          user = userInfoResponseSchema.parse(await response.json()).user;
        }

        if (user.id !== verified.subject) {
          throw new RollAccountError("invalid_access_token", "访问令牌主体与用户信息不匹配。");
        }

        if (attempt.abort.signal.aborted) {
          return;
        }

        this.store.save({
          version: 1,
          issuer: this.issuer,
          clientId: this.clientId,
          user,
          credentials: {
            accessToken: token.access_token,
            refreshToken: token.refresh_token,
            expiresAt: this.now() + token.expires_in * 1000,
            savedAt: this.now(),
            scope: token.scope ?? ROLL_ACCOUNT_SCOPE,
          },
        });
        this.finishAttempt(attempt.progress.id, "succeeded", "Roll 账号登录成功。", user);
      }, attempt.abort.signal);
    } catch (error) {
      if (!attempt.abort.signal.aborted) {
        this.finishAttempt(
          attempt.progress.id,
          "failed",
          error instanceof RollAccountError ? error.message : "Roll 账号登录失败，请重试。",
        );
      }
    }
  }

  private async metadata(signal?: AbortSignal): Promise<z.infer<typeof discoveryMetadataSchema>> {
    signal?.throwIfAborted();
    if (this.metadataCache) {
      return this.metadataCache;
    }

    const response = await this.fetchWithTimeout(
      `${this.issuer}/.well-known/openid-configuration`,
      { method: "GET" },
      signal,
    );
    if (!response.ok) {
      throw new RollAccountError(
        "discovery_failed",
        `无法获取 Roll 认证服务配置（HTTP ${String(response.status)}）。`,
        response.status,
      );
    }

    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new RollAccountError("discovery_failed", "Roll 认证服务返回了无效的配置响应。");
    }

    const parsed = discoveryMetadataSchema.parse(raw);
    const normalizedIssuer = normalizeRollAuthIssuer(parsed.issuer, "discovery.issuer");
    if (normalizedIssuer !== this.issuer) {
      throw new RollAccountError("invalid_issuer", "Roll 认证服务 issuer 不匹配。");
    }

    const issuerUrl = new URL(this.issuer);
    const allowHttp = isLoopbackHostname(issuerUrl.hostname);
    for (const endpoint of [
      parsed.authorization_endpoint,
      parsed.token_endpoint,
      parsed.revocation_endpoint,
      parsed.userinfo_endpoint,
      parsed.jwks_uri,
    ]) {
      if (endpoint === undefined) {
        continue;
      }
      const parsedEndpoint = new URL(endpoint);
      if (
        parsedEndpoint.origin !== issuerUrl.origin ||
        (parsedEndpoint.protocol !== "https:" &&
          !(allowHttp && parsedEndpoint.protocol === "http:"))
      ) {
        throw new RollAccountError("invalid_endpoint", "Roll 认证服务 endpoint 不可信。");
      }
    }

    this.metadataCache = parsed;
    return parsed;
  }

  private async identityKeys(signal?: AbortSignal) {
    const metadata = await this.metadata(signal);
    const response = await this.fetchWithTimeout(metadata.jwks_uri, { method: "GET" }, signal);
    if (!response.ok) {
      throw new RollAccountError(
        "jwks_unavailable",
        `无法获取 Roll 认证服务公钥（HTTP ${String(response.status)}）。`,
        response.status,
      );
    }
    return createLocalJWKSet(jwksSchema.parse(await response.json()));
  }

  private async verifyAccessToken(
    accessToken: string,
    expectedSubject: string | undefined,
    verificationKeys: ReturnType<typeof createLocalJWKSet>,
  ): Promise<{ subject: string }> {
    try {
      const { payload } = await jwtVerify(accessToken, verificationKeys, {
        issuer: this.issuer,
        audience: ROLL_ACCESS_TOKEN_AUDIENCE,
        algorithms: ["EdDSA"],
        currentDate: new Date(this.now()),
        requiredClaims: ["sub", "exp", "sid"],
      });
      if (!payload.sub || (expectedSubject !== undefined && payload.sub !== expectedSubject)) {
        throw new Error("Subject mismatch");
      }
      return { subject: payload.sub };
    } catch {
      throw new RollAccountError(
        "invalid_access_token",
        "Roll 访问令牌签名或声明校验失败，请重新登录。",
      );
    }
  }

  private async exchange(
    parameters: Record<string, string>,
    signal?: AbortSignal,
    finishAfterDispatch = false,
  ): Promise<z.infer<typeof tokenResponseSchema>> {
    const metadata = await this.metadata(signal);
    signal?.throwIfAborted();
    let response: Response;
    try {
      response = await this.fetch(metadata.token_endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(parameters),
        signal:
          signal === undefined || finishAfterDispatch
            ? AbortSignal.timeout(30_000)
            : AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
    } catch {
      throw new RollAccountError(
        "network_error",
        "无法连接 Roll 认证服务，请检查网络或代理设置后重试。",
      );
    }

    if (!response.ok) {
      throw await this.responseError(response, "token_exchange_failed");
    }

    try {
      return tokenResponseSchema.parse(await response.json());
    } catch {
      throw new RollAccountError(
        "invalid_token_response",
        "Roll 认证服务返回了无法校验的令牌响应，请重新登录。",
        response.status,
      );
    }
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    signal?: AbortSignal,
  ): Promise<Response> {
    try {
      return await this.fetch(url, {
        ...init,
        signal:
          signal === undefined
            ? AbortSignal.timeout(20_000)
            : AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      });
    } catch {
      throw new RollAccountError("network_error", "无法连接 Roll 认证服务，请检查网络设置后重试。");
    }
  }

  private async responseError(response: Response, fallback: string): Promise<RollAccountError> {
    let code = fallback;
    let detail: string | undefined;
    try {
      const data: unknown = await response.json();
      const parsed = z
        .object({
          error: z.string().optional(),
          message: z.string().optional(),
          error_description: z.string().optional(),
        })
        .safeParse(data);
      if (parsed.success) {
        if (parsed.data.error && errorCodeSchema.safeParse(parsed.data.error).success) {
          code = parsed.data.error;
        }
        detail = parsed.data.message ?? parsed.data.error_description;
      }
    } catch {
      // Keep a safe diagnostic without leaking arbitrary body text.
    }

    return new RollAccountError(
      code,
      detail
        ? `${detail}（HTTP ${String(response.status)}）`
        : `Roll 认证请求失败（HTTP ${String(response.status)}, ${code}）。`,
      response.status,
    );
  }

  private finishAttempt(
    id: string,
    state: RollAccountLoginProgress["state"],
    message: string,
    user?: RollAccountUser,
  ): void {
    const attempt = this.attempts.get(id);
    if (!attempt) {
      return;
    }
    attempt.progress = {
      ...attempt.progress,
      state,
      message,
      ...(user === undefined ? {} : { user }),
    };
    clearTimeout(attempt.timer);
    attempt.abort.abort();
    attempt.server.close();
    attempt.server.closeIdleConnections();
    if (state === "cancelled" || state === "timed-out") {
      attempt.server.closeAllConnections();
    }
    attempt.server.unref();
  }

  private pruneAttempts(): void {
    for (const [id, attempt] of this.attempts) {
      if (this.attempts.size <= 20) {
        return;
      }
      if (attempt.progress.state !== "waiting" && attempt.progress.state !== "exchanging") {
        this.attempts.delete(id);
      }
    }
  }
}

function renderCallbackHtml(title: string, body: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:system-ui,-apple-system,sans-serif;background:#0e0e10;color:#f4f4f5;display:grid;place-items:center;min-height:100vh;margin:0}main{max-width:420px;padding:28px;border:1px solid #27272a;border-radius:12px;background:#18181b}h1{margin:0 0 10px;font-size:18px}p{margin:0;color:#a1a1aa;font-size:14px;line-height:1.6}</style></head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;
}

function openSystemBrowser(url: string): Promise<void> {
  const command =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 10_000 }, (error) => {
      if (error) {
        reject(new RollAccountError("browser_failed", "无法打开系统浏览器。"));
      } else {
        resolve();
      }
    });
  });
}

let defaultService: RollAccountService | undefined;

export function getRollAccountService(): RollAccountService {
  defaultService ??= new RollAccountService();
  return defaultService;
}

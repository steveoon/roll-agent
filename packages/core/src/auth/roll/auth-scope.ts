import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod/v4";
import { hasUnresolvedEnvPlaceholder } from "../../config/helpers.ts";
import {
  resolveDefaultRollCredentialDirectory,
  resolveDefaultRollReplyAuthorityTokenFilePath,
  resolveRollAuthIssuer,
} from "./constants.ts";

export const STATIC_AUTH_SCOPE = "static" as const;
export const CLI_ANONYMOUS_AUTH_SCOPE = "cli:anon" as const;

const REPLY_AUTHORITY_BEARER_ENV = "REPLY_AUTHORITY_BEARER_TOKEN";
const REPLY_AUTHORITY_TOKEN_FILE_ENV = "REPLY_AUTHORITY_TOKEN_FILE";
const MAX_LOCAL_SESSION_FILE_BYTES = 64 * 1024;

const localSessionIdentitySchema = z.object({
  issuer: z.string().min(1),
  user: z.object({
    id: z.string().min(1),
  }),
});

export function formatCliUserAuthScope(issuer: string, userId: string): string {
  const normalizedIssuer = issuer.trim().replace(/\/+$/u, "");
  const digest = createHash("sha256")
    .update(`${normalizedIssuer}\0${userId.trim()}`)
    .digest("hex")
    .slice(0, 16);
  return `cli:${digest}`;
}

export function deriveFallbackOutboxDbPath(tokenFilePath: string, authScope: string): string {
  const suffix = createHash("sha256").update(authScope).digest("hex").slice(0, 16);
  return resolve(dirname(tokenFilePath), `reply-feedback-outbox-${suffix}.sqlite`);
}

function hasConfiguredEnvValue(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && !hasUnresolvedEnvPlaceholder(trimmed);
}

/**
 * 零网络、同步只读本地 CLI session.json 计算非敏感 authScope。
 * 文件不存在、损坏或与当前目标 issuer 不匹配时回退为 `cli:anon`。
 */
export function readLocalCliAuthScope(options?: {
  readonly credentialDirectory?: string;
  readonly issuer?: string;
  readonly env?: NodeJS.ProcessEnv;
}): string {
  let targetIssuer: string;
  try {
    targetIssuer = (options?.issuer ?? resolveRollAuthIssuer(options?.env)).replace(/\/+$/u, "");
  } catch {
    return CLI_ANONYMOUS_AUTH_SCOPE;
  }

  const directory = resolve(
    options?.credentialDirectory ?? resolveDefaultRollCredentialDirectory(),
  );
  const sessionPath = resolve(directory, "session.json");
  if (!existsSync(sessionPath)) {
    return CLI_ANONYMOUS_AUTH_SCOPE;
  }

  try {
    const stat = lstatSync(sessionPath);
    if (!stat.isFile() || stat.size > MAX_LOCAL_SESSION_FILE_BYTES) {
      return CLI_ANONYMOUS_AUTH_SCOPE;
    }
    const parsed = localSessionIdentitySchema.safeParse(
      JSON.parse(readFileSync(sessionPath, "utf8")) as unknown,
    );
    if (!parsed.success) {
      return CLI_ANONYMOUS_AUTH_SCOPE;
    }
    const recordIssuer = parsed.data.issuer.trim().replace(/\/+$/u, "");
    if (recordIssuer !== targetIssuer) {
      return CLI_ANONYMOUS_AUTH_SCOPE;
    }
    return formatCliUserAuthScope(recordIssuer, parsed.data.user.id);
  } catch {
    return CLI_ANONYMOUS_AUTH_SCOPE;
  }
}

/**
 * 为 CLI 启动路径推导 core-managed 动态票据 Agent 的默认 authScope。
 * 显式静态 Bearer 或非默认静态票据文件归为 `static`，其余按本地 CLI 登录身份计算。
 */
export function resolveCliManagedAgentAuthScope(
  mergedEnv: NodeJS.ProcessEnv,
  options?: {
    readonly credentialDirectory?: string;
    readonly issuer?: string;
  },
): string {
  if (hasConfiguredEnvValue(mergedEnv[REPLY_AUTHORITY_BEARER_ENV])) {
    return STATIC_AUTH_SCOPE;
  }

  const rawTokenFile = mergedEnv[REPLY_AUTHORITY_TOKEN_FILE_ENV];
  if (hasConfiguredEnvValue(rawTokenFile) && rawTokenFile !== undefined) {
    const defaultTokenFile =
      options?.credentialDirectory !== undefined
        ? resolve(options.credentialDirectory, "reply-authority-token.json")
        : resolveDefaultRollReplyAuthorityTokenFilePath();
    if (resolve(rawTokenFile.trim()) !== resolve(defaultTokenFile)) {
      return STATIC_AUTH_SCOPE;
    }
  }

  return readLocalCliAuthScope({
    ...(options?.credentialDirectory !== undefined
      ? { credentialDirectory: options.credentialDirectory }
      : {}),
    ...(options?.issuer !== undefined ? { issuer: options.issuer } : {}),
    env: mergedEnv,
  });
}

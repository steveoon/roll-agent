import { homedir } from "node:os";
import { resolve } from "node:path";

export const DEFAULT_ROLL_AUTH_ISSUER = "https://roll.duliday.com" as const;
export const ROLL_AUTH_ISSUER_ENV = "ROLL_AUTH_ISSUER" as const;
export const ROLL_CLI_CLIENT_ID = "roll-cli" as const;
export const ROLL_ACCESS_TOKEN_AUDIENCE = "roll-account" as const;
export const ROLL_ACCOUNT_SCOPE = "openid profile offline_access" as const;
export const ROLL_REPLY_AUTHORITY_TOKEN_FILENAME = "reply-authority-token.json" as const;

export function resolveDefaultRollCredentialDirectory(homeDir: string = homedir()): string {
  return resolve(homeDir, ".roll-agent", "auth", "roll");
}

export function resolveDefaultRollReplyAuthorityTokenFilePath(homeDir: string = homedir()): string {
  return resolve(
    resolveDefaultRollCredentialDirectory(homeDir),
    ROLL_REPLY_AUTHORITY_TOKEN_FILENAME,
  );
}

const LOOPBACK_IPV4_PATTERN = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (normalized === "localhost" || normalized === "[::1]" || normalized === "::1") {
    return true;
  }
  const match = LOOPBACK_IPV4_PATTERN.exec(normalized);
  if (match === null) {
    return false;
  }
  return match.slice(1).every((octet) => Number(octet) <= 255);
}

export function normalizeRollAuthIssuer(
  raw: string,
  source: string = ROLL_AUTH_ISSUER_ENV,
): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`无效的 ${source} 地址：${raw}`);
  }

  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${source} 不得包含凭据、查询参数或片段。`);
  }

  const loopback = isLoopbackHostname(url.hostname);
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) {
    throw new Error(`${source} 必须使用 https://（仅本机 loopback 允许 http://）。`);
  }

  const pathname = url.pathname.replace(/\/+$/u, "");
  return `${url.origin}${pathname}`;
}

export function resolveRollAuthIssuer(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[ROLL_AUTH_ISSUER_ENV]?.trim();
  if (override !== undefined && override.length > 0) {
    return normalizeRollAuthIssuer(override, ROLL_AUTH_ISSUER_ENV);
  }
  return DEFAULT_ROLL_AUTH_ISSUER;
}

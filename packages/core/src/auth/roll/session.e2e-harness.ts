import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_ROLL_AUTH_ISSUER, ROLL_ACCOUNT_SCOPE, ROLL_CLI_CLIENT_ID } from "./constants.ts";
import type { RollAccountSessionRecord } from "./schemas.ts";

export interface SeedTestRollAccountSessionOptions {
  readonly issuer?: string;
  readonly expiresAt?: number;
  readonly userId?: string;
  readonly displayName?: string;
}

/**
 * Test-only helper that writes a valid Roll account session into an isolated test HOME directory.
 * Never imported by production code; excluded from tsconfig.build.json via *.e2e-harness.ts.
 */
export function seedTestRollAccountSession(
  homeDir: string,
  options: SeedTestRollAccountSessionOptions = {},
): string {
  const now = Date.now();
  const dir = resolve(homeDir, ".roll-agent", "auth", "roll");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = resolve(dir, "session.json");
  const record: RollAccountSessionRecord = {
    version: 1,
    issuer: options.issuer ?? DEFAULT_ROLL_AUTH_ISSUER,
    clientId: ROLL_CLI_CLIENT_ID,
    user: {
      id: options.userId ?? "00000000-0000-4000-8000-000000000001",
      displayName: options.displayName ?? "E2E Test User",
      role: "user",
      maskedPhone: "138****0000",
      maskedEmail: null,
    },
    credentials: {
      accessToken: "test-access-token",
      refreshToken: "test-refresh-token",
      expiresAt: options.expiresAt ?? now + 60 * 60_000,
      savedAt: now,
      scope: ROLL_ACCOUNT_SCOPE,
    },
  };
  writeFileSync(target, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    chmodSync(target, 0o600);
  }
  return target;
}

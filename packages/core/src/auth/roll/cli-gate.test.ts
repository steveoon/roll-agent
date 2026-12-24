import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  ensureRollCliAuthenticated,
  formatRollAccountIdentity,
  formatRollIssuerHost,
  runInteractiveRollBrowserLogin,
  tryReadValidLocalRollSession,
  type RollCliAuthService,
} from "./cli-gate.ts";
import { RollAccountError } from "./errors.ts";
import type { RollAccountLoginProgress, RollAccountStatus, RollAccountUser } from "./schemas.ts";
import { seedTestRollAccountSession } from "./session.e2e-harness.ts";

const TEST_USER: RollAccountUser = {
  id: "a90a8ff7-f463-4629-8a65-ad97c4034313",
  displayName: "思文",
  role: "admin",
  maskedPhone: "185****3621",
  maskedEmail: null,
};

function createStubService(
  overrides: Partial<RollCliAuthService> & { readonly status?: RollAccountStatus } = {},
): RollCliAuthService {
  const defaultStatus: RollAccountStatus = overrides.status ?? {
    signedIn: false,
    issuer: "https://roll.duliday.com",
  };
  return {
    getIssuer: overrides.getIssuer ?? (() => "https://roll.duliday.com"),
    whoami: overrides.whoami ?? (async () => defaultStatus),
    refresh: overrides.refresh ?? (async () => ({ refreshed: true, user: TEST_USER })),
    beginLogin:
      overrides.beginLogin ??
      (async () => ({
        id: "attempt-1",
        state: "waiting",
        authorizeUrl: "https://roll.duliday.com/oauth/authorize?state=1",
        browserOpened: true,
      })),
    loginStatus:
      overrides.loginStatus ??
      (() => ({
        id: "attempt-1",
        state: "succeeded",
        authorizeUrl: "https://roll.duliday.com/oauth/authorize?state=1",
        browserOpened: true,
        message: "登录成功",
        user: TEST_USER,
      })),
    cancelLogin:
      overrides.cancelLogin ??
      (() => ({
        id: "attempt-1",
        state: "cancelled",
        authorizeUrl: "https://roll.duliday.com/oauth/authorize?state=1",
        browserOpened: true,
      })),
  };
}

describe("ensureRollCliAuthenticated", () => {
  it("allows valid non-expired local sessions without calling refresh", async () => {
    let refreshCalls = 0;
    const now = 1_700_000_000_000;
    const service = createStubService({
      status: {
        signedIn: true,
        issuer: "https://roll.duliday.com",
        user: TEST_USER,
        expiresAt: now + 10 * 60_000,
      },
      refresh: async () => {
        refreshCalls += 1;
        return { refreshed: true, user: TEST_USER };
      },
    });

    const result = await ensureRollCliAuthenticated({
      commandName: "roll run",
      service,
      now: () => now,
    });

    assert.equal(result.ok, true);
    assert.equal(refreshCalls, 0);
    assert.equal(result.user.id, TEST_USER.id);
  });

  it("blocks signed-out non-interactive commands with login guidance", async () => {
    const result = await ensureRollCliAuthenticated({
      commandName: "roll ask",
      service: createStubService(),
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, "login_required");
    assert.match(result.message, /roll ask/);
    assert.match(result.message, /roll login/);
  });

  it("silently refreshes expired local sessions and allows execution on success", async () => {
    let refreshCalls = 0;
    const now = 1_700_000_000_000;
    const service = createStubService({
      status: {
        signedIn: true,
        issuer: "https://roll.duliday.com",
        user: TEST_USER,
        expiresAt: now - 1_000,
      },
      refresh: async () => {
        refreshCalls += 1;
        return { refreshed: true, user: TEST_USER };
      },
    });

    const result = await ensureRollCliAuthenticated({
      commandName: "roll chat",
      service,
      now: () => now,
    });

    assert.equal(result.ok, true);
    assert.equal(refreshCalls, 1);
    assert.equal(result.refreshed, true);
  });

  it("allows offline grace with warning when refresh fails due to transient network error", async () => {
    const now = 1_700_000_000_000;
    const service = createStubService({
      status: {
        signedIn: true,
        issuer: "https://roll.duliday.com",
        user: TEST_USER,
        expiresAt: now - 5_000,
      },
      refresh: async () => {
        throw new RollAccountError("network_error", "无法连接 Roll 认证服务。");
      },
    });

    const result = await ensureRollCliAuthenticated({
      commandName: "roll chat",
      service,
      now: () => now,
    });

    assert.equal(result.ok, true);
    assert.equal(result.offlineFallback, true);
    assert.match(result.warning ?? "", /本机缓存登录态/);
  });

  it("blocks execution on terminal refresh failure", async () => {
    const now = 1_700_000_000_000;
    const service = createStubService({
      status: {
        signedIn: true,
        issuer: "https://roll.duliday.com",
        user: TEST_USER,
        expiresAt: now - 5_000,
      },
      refresh: async () => {
        throw new RollAccountError("invalid_grant", "会话已失效", 401);
      },
    });

    const result = await ensureRollCliAuthenticated({
      commandName: "roll run",
      service,
      now: () => now,
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, "session_expired");
    assert.match(result.message, /roll login/);
  });

  it("supports interactive login prompt when enabled and proceeds on login success", async () => {
    let promptReason: string | undefined;
    let loginInvoked = false;
    const result = await ensureRollCliAuthenticated({
      commandName: "roll chat",
      interactiveLogin: true,
      service: createStubService(),
      promptLogin: async (reason) => {
        promptReason = reason;
        return true;
      },
      runLogin: async () => {
        loginInvoked = true;
        return { user: TEST_USER };
      },
    });

    assert.equal(promptReason, "login_required");
    assert.equal(loginInvoked, true);
    assert.equal(result.ok, true);
    assert.equal(result.loggedInNow, true);
    assert.equal(result.user.displayName, "思文");
  });

  it("blocks when user declines interactive login prompt", async () => {
    let loginInvoked = false;
    const result = await ensureRollCliAuthenticated({
      commandName: "roll chat",
      interactiveLogin: true,
      service: createStubService(),
      promptLogin: async () => false,
      runLogin: async () => {
        loginInvoked = true;
        return { user: TEST_USER };
      },
    });

    assert.equal(loginInvoked, false);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "login_required");
    assert.match(result.message, /已取消登录/);
  });
});

describe("runInteractiveRollBrowserLogin", () => {
  it("polls login progress until succeeded and formats identity", async () => {
    const lines: string[] = [];
    const states: RollAccountLoginProgress[] = [
      {
        id: "attempt-1",
        state: "waiting",
        authorizeUrl: "https://roll.duliday.com/oauth/authorize?state=1",
        browserOpened: true,
      },
      {
        id: "attempt-1",
        state: "succeeded",
        authorizeUrl: "https://roll.duliday.com/oauth/authorize?state=1",
        browserOpened: true,
        message: "Roll 账号登录成功。",
        user: TEST_USER,
      },
    ];
    let index = 0;
    const service = createStubService({
      loginStatus: () => states[Math.min(index++, states.length - 1)]!,
    });

    const completed = await runInteractiveRollBrowserLogin(service, {
      pollIntervalMs: 1,
      writeLine: (line) => lines.push(line),
    });

    assert.equal(completed.user.id, TEST_USER.id);
    assert.equal(formatRollAccountIdentity(completed.user), "思文 (185****3621)");
    assert.equal(formatRollIssuerHost("https://roll.duliday.com"), "roll.duliday.com");
    assert.ok(lines.some((line) => line.includes("https://roll.duliday.com/oauth/authorize")));
  });
});

describe("tryReadValidLocalRollSession", () => {
  it("reads valid non-expired session and rejects expired, mismatched issuer, or corrupt files", () => {
    const dir = mkdtempSync(join(tmpdir(), "roll-cli-gate-fast-"));
    try {
      assert.equal(tryReadValidLocalRollSession({ homeDir: dir }), undefined);

      const now = 1_700_000_000_000;
      const sessionPath = seedTestRollAccountSession(dir, {
        issuer: "https://roll.duliday.com",
        expiresAt: now + 600_000,
        userId: TEST_USER.id,
        displayName: "思文",
      });

      const valid = tryReadValidLocalRollSession({
        homeDir: dir,
        issuer: "https://roll.duliday.com",
        now: () => now,
      });
      assert.equal(valid?.id, TEST_USER.id);
      assert.equal(valid?.displayName, "思文");

      assert.equal(
        tryReadValidLocalRollSession({
          homeDir: dir,
          issuer: "https://other.example.com",
          now: () => now,
        }),
        undefined,
      );

      assert.equal(
        tryReadValidLocalRollSession({
          homeDir: dir,
          issuer: "https://roll.duliday.com",
          now: () => now + 590_000,
        }),
        undefined,
      );

      writeFileSync(sessionPath, "{not-json", "utf8");
      assert.equal(
        tryReadValidLocalRollSession({
          homeDir: dir,
          issuer: "https://roll.duliday.com",
          now: () => now,
        }),
        undefined,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

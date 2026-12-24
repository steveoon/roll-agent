import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { describe, it } from "node:test";
import {
  CLI_ANONYMOUS_AUTH_SCOPE,
  STATIC_AUTH_SCOPE,
  deriveFallbackOutboxDbPath,
  formatCliUserAuthScope,
  readLocalCliAuthScope,
  resolveCliManagedAgentAuthScope,
} from "./auth-scope.ts";
import { RollAccountError } from "./errors.ts";
import {
  HOST_AUTH_BRIDGE_TOKEN_ENV,
  HOST_AUTH_BRIDGE_URL_ENV,
  HOST_AUTH_REPLY_AUTHORITY_EXCHANGE_PATH,
  HOST_AUTH_STATUS_PATH,
  HostAuthBridgeClient,
  captureHostAuthBridgeConfigFromEnv,
  createCapturedHostAuthBridgeClient,
  getHostAuthBridgeConfig,
  hasHostAuthBridgeConfig,
  isValidAuthScope,
  isValidHostAuthBridgeUrl,
  setHostAuthBridgeConfigForTests,
  stripHostAuthBridgeEnv,
} from "./host-bridge.ts";

describe("Host Auth Bridge env capture and validation", () => {
  it("validates loopback-only bridge URLs and authScope format", () => {
    assert.equal(isValidHostAuthBridgeUrl("http://127.0.0.1:41234"), true);
    assert.equal(isValidHostAuthBridgeUrl("http://localhost:41234/bridge"), true);
    assert.equal(isValidHostAuthBridgeUrl("http://[::1]:41234"), true);
    assert.equal(isValidHostAuthBridgeUrl("https://127.0.0.1:41234"), true);

    assert.equal(isValidHostAuthBridgeUrl("https://roll.duliday.com"), false);
    assert.equal(isValidHostAuthBridgeUrl("http://192.168.1.10:41234"), false);
    assert.equal(isValidHostAuthBridgeUrl("http://user:pass@127.0.0.1:41234"), false);
    assert.equal(isValidHostAuthBridgeUrl("http://127.0.0.1:41234?foo=1"), false);
    assert.equal(isValidHostAuthBridgeUrl("http://127.0.0.1:41234#frag"), false);
    assert.equal(isValidHostAuthBridgeUrl("file:///tmp/sock"), false);

    assert.equal(isValidAuthScope("static"), true);
    assert.equal(isValidAuthScope("cli:anon"), true);
    assert.equal(isValidAuthScope("desktop:9f3c2a1b4d8e7021"), true);
    assert.equal(isValidAuthScope(""), false);
    assert.equal(isValidAuthScope("../escape"), false);
    assert.equal(isValidAuthScope("UPPERCASE"), false);
  });

  it("captures credentials, scrubs all case variants from env, and keeps fail-closed error state", () => {
    try {
      setHostAuthBridgeConfigForTests(undefined);
      assert.equal(hasHostAuthBridgeConfig(), false);
      assert.equal(getHostAuthBridgeConfig(), undefined);

      const env: NodeJS.ProcessEnv = {
        PATH: "/usr/bin",
        roll_host_auth_bridge_url: "http://127.0.0.1:54321/",
        ROLL_HOST_AUTH_BRIDGE_TOKEN: "secret-token-1",
        ROLL_HOST_AUTH_BRIDGE_EXTRA: "unknown-extra",
      };
      const captured = captureHostAuthBridgeConfigFromEnv(env);
      assert.deepEqual(captured, {
        bridgeUrl: "http://127.0.0.1:54321",
        authToken: "secret-token-1",
      });
      assert.equal(env["roll_host_auth_bridge_url"], undefined);
      assert.equal(env["ROLL_HOST_AUTH_BRIDGE_TOKEN"], undefined);
      assert.equal(env["ROLL_HOST_AUTH_BRIDGE_EXTRA"], undefined);
      assert.equal(env["PATH"], "/usr/bin");
      assert.equal(hasHostAuthBridgeConfig(), true);

      // Invalid explicit host configuration locks into fail-closed error state.
      const invalidEnv: NodeJS.ProcessEnv = {
        [HOST_AUTH_BRIDGE_URL_ENV]: "https://evil.example.com",
        [HOST_AUTH_BRIDGE_TOKEN_ENV]: "secret",
      };
      assert.throws(() => captureHostAuthBridgeConfigFromEnv(invalidEnv), RollAccountError);
      assert.equal(invalidEnv[HOST_AUTH_BRIDGE_URL_ENV], undefined);
      assert.equal(invalidEnv[HOST_AUTH_BRIDGE_TOKEN_ENV], undefined);
      assert.equal(hasHostAuthBridgeConfig(), true);
      assert.throws(() => getHostAuthBridgeConfig(), /拒绝回退至 CLI/);
      assert.throws(() => createCapturedHostAuthBridgeClient(), /拒绝回退至 CLI/);

      // Conflicting case keys fail closed as well.
      const conflictEnv: NodeJS.ProcessEnv = {
        ROLL_HOST_AUTH_BRIDGE_URL: "http://127.0.0.1:5000",
        roll_host_auth_bridge_url: "http://127.0.0.1:5001",
        ROLL_HOST_AUTH_BRIDGE_TOKEN: "secret",
      };
      assert.throws(() => captureHostAuthBridgeConfigFromEnv(conflictEnv), /存在冲突/);
    } finally {
      setHostAuthBridgeConfigForTests(undefined);
    }
  });

  it("stripHostAuthBridgeEnv removes all matching keys and keeps reference when clean", () => {
    const clean: NodeJS.ProcessEnv = { PATH: "/usr/bin", HOME: "/tmp" };
    assert.equal(stripHostAuthBridgeEnv(clean), clean);

    const dirty: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      ROLL_HOST_AUTH_BRIDGE_URL: "http://127.0.0.1:5000",
      roll_host_auth_bridge_token: "secret",
      ROLL_HOST_AUTH_BRIDGE_CUSTOM: "x",
    };
    assert.deepEqual(stripHostAuthBridgeEnv(dirty), { PATH: "/usr/bin" });
  });
});

describe("HostAuthBridgeClient HTTP contract", () => {
  it("calls GET /v1/auth/status and POST /v1/auth/reply-authority/exchange over loopback", async () => {
    const expectedToken = "bridge-secret-xyz";
    const tokenFile = resolvePath(tmpdir(), "desktop-auth-test", "reply-authority-token.json");
    const outboxDb = resolvePath(tmpdir(), "desktop-auth-test", "reply-feedback-outbox.sqlite");
    let nextMode: "ok" | "unauthorized" | "forbidden" | "session-changed" | "invalid-json" = "ok";
    const seenRequests: Array<{ method: string; url: string; auth: string | undefined }> = [];

    const server = createServer((req, res) => {
      seenRequests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        auth: req.headers.authorization,
      });
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: "unauthorized", message: "bad bridge secret" }));
        return;
      }
      if (req.method === "GET" && req.url === HOST_AUTH_STATUS_PATH) {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            signedIn: true,
            authScope: "desktop:abcdef0123456789",
            tokenFilePath: tokenFile,
            outboxDbPath: outboxDb,
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === HOST_AUTH_REPLY_AUTHORITY_EXCHANGE_PATH) {
        res.setHeader("content-type", "application/json");
        if (nextMode === "unauthorized") {
          res.statusCode = 401;
          res.end(
            JSON.stringify({
              error: "login_required",
              message: "尚未登录 Roll Desktop 账号。",
            }),
          );
          return;
        }
        if (nextMode === "forbidden") {
          res.statusCode = 403;
          res.end(
            JSON.stringify({
              error: "no_tenant_access",
              message: "未开通智能回复租户权限。",
            }),
          );
          return;
        }
        if (nextMode === "session-changed") {
          res.statusCode = 409;
          res.end(
            JSON.stringify({
              error: "session_changed",
              message: "桌面端已切换账号。",
            }),
          );
          return;
        }
        if (nextMode === "invalid-json") {
          res.end("not-json");
          return;
        }
        res.end(
          JSON.stringify({
            tokenFilePath: tokenFile,
            accessToken: "jwt-desktop-1",
            baseUrl: "https://reply-authority.duliday.com/",
            expiresAt: Date.now() + 600_000,
            tenantIds: ["tenant-a"],
            scopes: ["reply:generate"],
            authScope: "desktop:abcdef0123456789",
            refreshed: true,
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    try {
      const client = new HostAuthBridgeClient({
        credentials: {
          bridgeUrl: `http://127.0.0.1:${String(address.port)}`,
          authToken: expectedToken,
        },
      });

      const status = await client.getStatus();
      assert.deepEqual(status, {
        signedIn: true,
        authScope: "desktop:abcdef0123456789",
        tokenFilePath: tokenFile,
        outboxDbPath: outboxDb,
      });

      const ticket = await client.ensureToken();
      assert.equal(ticket.accessToken, "jwt-desktop-1");
      assert.equal(ticket.baseUrl, "https://reply-authority.duliday.com");
      assert.equal(ticket.authScope, "desktop:abcdef0123456789");
      assert.equal(ticket.refreshed, true);

      nextMode = "unauthorized";
      await assert.rejects(
        client.ensureToken(),
        (error: unknown) =>
          error instanceof RollAccountError &&
          error.code === "login_required" &&
          error.status === 401,
      );

      nextMode = "forbidden";
      await assert.rejects(
        client.ensureToken(),
        (error: unknown) =>
          error instanceof RollAccountError &&
          error.code === "no_tenant_access" &&
          error.status === 403 &&
          /未开通智能回复租户权限/.test(error.message),
      );

      nextMode = "session-changed";
      await assert.rejects(
        client.ensureToken(),
        (error: unknown) =>
          error instanceof RollAccountError &&
          error.code === "session_changed" &&
          error.status === 409,
      );

      nextMode = "invalid-json";
      await assert.rejects(
        client.ensureToken(),
        (error: unknown) =>
          error instanceof RollAccountError && error.code === "reply_authority_exchange_invalid",
      );

      assert.equal(seenRequests[0]?.auth, `Bearer ${expectedToken}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("auth-scope derivation helpers", () => {
  it("computes deterministic CLI user scope, anonymous fallback, static scope, and outbox path", () => {
    const dir = mkdtempSync(join(tmpdir(), "roll-auth-scope-test-"));
    try {
      assert.equal(
        readLocalCliAuthScope({
          credentialDirectory: dir,
          issuer: "https://roll.duliday.com",
        }),
        CLI_ANONYMOUS_AUTH_SCOPE,
      );

      writeFileSync(
        join(dir, "session.json"),
        JSON.stringify({
          version: 1,
          issuer: "https://roll.duliday.com",
          user: { id: "user-123" },
        }),
        "utf8",
      );

      const expectedUserScope = formatCliUserAuthScope("https://roll.duliday.com", "user-123");
      assert.match(expectedUserScope, /^cli:[0-9a-f]{16}$/);
      assert.equal(
        readLocalCliAuthScope({
          credentialDirectory: dir,
          issuer: "https://roll.duliday.com/",
        }),
        expectedUserScope,
      );
      assert.equal(
        readLocalCliAuthScope({
          credentialDirectory: dir,
          issuer: "https://other.example.com",
        }),
        CLI_ANONYMOUS_AUTH_SCOPE,
      );

      assert.equal(
        resolveCliManagedAgentAuthScope(
          { REPLY_AUTHORITY_BEARER_TOKEN: "static-token" },
          { credentialDirectory: dir, issuer: "https://roll.duliday.com" },
        ),
        STATIC_AUTH_SCOPE,
      );
      assert.equal(
        resolveCliManagedAgentAuthScope(
          { REPLY_AUTHORITY_TOKEN_FILE: "/custom/static-token.json" },
          { credentialDirectory: dir, issuer: "https://roll.duliday.com" },
        ),
        STATIC_AUTH_SCOPE,
      );
      assert.equal(
        resolveCliManagedAgentAuthScope(
          { REPLY_AUTHORITY_TOKEN_FILE: join(dir, "reply-authority-token.json") },
          { credentialDirectory: dir, issuer: "https://roll.duliday.com" },
        ),
        expectedUserScope,
      );

      const derivedOutbox = deriveFallbackOutboxDbPath(
        join(dir, "reply-authority-token.json"),
        "desktop:abcdef0123456789",
      );
      assert.equal(derivedOutbox.startsWith(resolvePath(dir, "reply-feedback-outbox-")), true);
      assert.equal(derivedOutbox.endsWith(".sqlite"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

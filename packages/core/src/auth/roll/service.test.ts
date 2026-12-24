import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportJWK, SignJWT } from "jose";
import { normalizeRollAuthIssuer } from "./constants.ts";
import { RollAccountError } from "./errors.ts";
import { RollReplyAuthorityTokenProvider } from "./reply-authority-token.ts";
import { RollAccountService } from "./service.ts";
import { RollAccountCredentialStore } from "./storage.ts";

const ISSUER = "https://roll.auth.test";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const publicJwk = {
  ...(await exportJWK(publicKey)),
  kid: "test-ed25519",
  alg: "EdDSA",
  use: "sig",
};

function sendLoopbackGet(targetUrl: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(targetUrl, { method: "GET" }, (res) => {
      res.resume();
      res.once("end", () => resolve(res.statusCode ?? 0));
    });
    req.once("error", reject);
    req.end();
  });
}

function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), "roll-account-test-"));
  const store = new RollAccountCredentialStore(dir);
  const user = {
    id: randomUUID(),
    displayName: "测试用户",
    role: "operator" as const,
    maskedPhone: "138****8000",
    maskedEmail: "test***@duliday.com",
  };

  let now = Date.now();
  let refreshCount = 0;
  let revokeCount = 0;
  let forceReusedRefresh = false;
  let networkDown = false;
  let currentRefreshToken = "refresh-v1";
  let expectedChallenge = "";
  let issuedCode = "";
  let expectedRedirectUri = "";

  async function mintAccessToken(expiresInSeconds = 900) {
    const iat = Math.floor(now / 1000);
    return new SignJWT({
      sid: randomUUID(),
      cid: "roll-cli",
      role: user.role,
      scope: "openid profile offline_access",
    })
      .setProtectedHeader({ alg: "EdDSA", typ: "JWT", kid: "test-ed25519" })
      .setIssuer(ISSUER)
      .setSubject(user.id)
      .setAudience("roll-account")
      .setIssuedAt(iat)
      .setExpirationTime(iat + expiresInSeconds)
      .sign(privateKey);
  }

  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    if (networkDown) {
      throw new TypeError("simulated network outage");
    }
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth/authorize`,
        token_endpoint: `${ISSUER}/api/oauth/token`,
        revocation_endpoint: `${ISSUER}/api/oauth/revoke`,
        userinfo_endpoint: `${ISSUER}/api/oauth/userinfo`,
        jwks_uri: `${ISSUER}/.well-known/jwks.json`,
      });
    }

    if (url === `${ISSUER}/.well-known/jwks.json`) {
      return Response.json({ keys: [publicJwk] });
    }

    if (url === `${ISSUER}/api/oauth/userinfo`) {
      return Response.json({ user });
    }

    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, string>) : {};

    if (url === `${ISSUER}/api/oauth/token`) {
      if (body.grant_type === "authorization_code") {
        const computed = createHash("sha256")
          .update(body.code_verifier ?? "")
          .digest("base64url");
        if (
          body.code !== issuedCode ||
          body.redirect_uri !== expectedRedirectUri ||
          computed !== expectedChallenge
        ) {
          return Response.json(
            { error: "invalid_grant", message: "PKCE or code invalid" },
            { status: 400 },
          );
        }
        return Response.json({
          token_type: "Bearer",
          access_token: await mintAccessToken(900),
          refresh_token: currentRefreshToken,
          expires_in: 900,
          scope: "openid profile offline_access",
          user,
        });
      }

      if (body.grant_type === "refresh_token") {
        refreshCount += 1;
        if (forceReusedRefresh || body.refresh_token !== currentRefreshToken) {
          return Response.json(
            { error: "refresh_token_reused", message: "Refresh token reused" },
            { status: 400 },
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
        currentRefreshToken = `refresh-v${String(refreshCount + 1)}`;
        return Response.json({
          token_type: "Bearer",
          access_token: await mintAccessToken(900),
          refresh_token: currentRefreshToken,
          expires_in: 900,
          scope: "openid profile offline_access",
          user,
        });
      }
    }

    if (url === `${ISSUER}/api/oauth/revoke`) {
      revokeCount += 1;
      return Response.json({ revoked: true });
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  };

  return {
    dir,
    store,
    user,
    fakeFetch,
    getNow: () => now,
    advanceNow: (ms: number) => {
      now += ms;
    },
    getRefreshCount: () => refreshCount,
    getRevokeCount: () => revokeCount,
    setForceReusedRefresh: (flag: boolean) => {
      forceReusedRefresh = flag;
    },
    setNetworkDown: (flag: boolean) => {
      networkDown = flag;
    },
    seedSession: async () => {
      const accessToken = await mintAccessToken(900);
      store.save({
        version: 1,
        issuer: ISSUER,
        clientId: "roll-cli",
        user,
        credentials: {
          accessToken,
          refreshToken: currentRefreshToken,
          expiresAt: now + 900_000,
          savedAt: now,
          scope: "openid profile offline_access",
        },
      });
    },
    approveAuthorizeUrl: async (authorizeUrl: string) => {
      const parsed = new URL(authorizeUrl);
      expectedChallenge = parsed.searchParams.get("code_challenge") ?? "";
      expectedRedirectUri = parsed.searchParams.get("redirect_uri") ?? "";
      issuedCode = `code-${randomUUID()}`;
      const callback = new URL(expectedRedirectUri);
      callback.searchParams.set("code", issuedCode);
      callback.searchParams.set("state", parsed.searchParams.get("state") ?? "");
      const status = await sendLoopbackGet(callback.toString());
      assert.equal(status, 200);
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("enforces HTTPS on non-loopback auth issuers", () => {
  assert.equal(normalizeRollAuthIssuer("https://roll.duliday.com/"), "https://roll.duliday.com");
  assert.equal(normalizeRollAuthIssuer("http://127.0.0.1:3100"), "http://127.0.0.1:3100");
  assert.throws(() => normalizeRollAuthIssuer("http://roll.duliday.com"), /https:\/\//);
  assert.throws(() => normalizeRollAuthIssuer("https://user:pass@roll.duliday.com"), /凭据/);
});

test("serializes concurrent refreshes via cross-process lock, supports offline fallback, and revokes on logout", async () => {
  const fx = createFixture();
  try {
    await fx.seedSession();
    const service = new RollAccountService({
      store: fx.store,
      issuer: ISSUER,
      fetch: fx.fakeFetch,
      now: fx.getNow,
    });

    if (process.platform !== "win32") {
      assert.equal(statSync(join(fx.dir, "session.json")).mode & 0o777, 0o600);
    }

    const who = await service.whoami();
    assert.equal(who.signedIn, true);
    assert.equal(who.user?.id, fx.user.id);

    // Offline outage preserves local session and reports offline flag.
    fx.setNetworkDown(true);
    const offlineWho = await service.whoami();
    assert.equal(offlineWho.signedIn, true);
    assert.equal(offlineWho.offline, true);
    fx.setNetworkDown(false);

    // Advance near expiry and trigger two concurrent refreshes across separate instances.
    fx.advanceNow(860_000);
    const peer = new RollAccountService({
      directory: fx.dir,
      issuer: ISSUER,
      fetch: fx.fakeFetch,
      now: fx.getNow,
    });
    const [t1, t2] = await Promise.all([service.getAccessToken(), peer.getAccessToken()]);
    assert.equal(t1, t2);
    assert.equal(fx.getRefreshCount(), 1, "cross-process lock must coalesce concurrent refreshes");

    // Logout revokes remote session and clears local store.
    const logout = await service.logout();
    assert.equal(logout.signedOut, true);
    assert.equal(logout.hadSession, true);
    assert.equal(logout.revocationConfirmed, true);
    assert.equal(fx.getRevokeCount(), 1);
    assert.equal(fx.store.read(), undefined);
  } finally {
    fx.cleanup();
  }
});

test("whoami discards an earlier account's response after another login", async (t) => {
  const fx = createFixture();
  t.after(fx.cleanup);
  const next = createFixture();
  t.after(next.cleanup);
  await next.seedSession();
  const replacement = next.store.read();
  assert.ok(replacement);
  for (const status of [200, 401, 400]) {
    await fx.seedSession();
    const service = new RollAccountService({
      store: fx.store,
      issuer: ISSUER,
      fetch: async (input, init) => {
        if (String(input).endsWith("/userinfo")) {
          await fx.store.withLock(() => fx.store.save(replacement));
          if (status !== 200) return Response.json({ error: "invalid_grant" }, { status });
        }
        return fx.fakeFetch(input, init);
      },
    });

    assert.equal((await service.whoami()).user?.id, next.user.id);
    assert.equal(fx.getRefreshCount(), 0);
    assert.deepEqual(fx.store.read(), replacement);
  }
});

test("an exchange completing after logout or a new login cannot recreate the old ticket", async (t) => {
  const fx = createFixture();
  t.after(fx.cleanup);
  const auth = new RollAccountService({ store: fx.store, issuer: ISSUER, fetch: fx.fakeFetch });
  for (const action of ["logout", "login"]) {
    await fx.seedSession();
    const provider = new RollReplyAuthorityTokenProvider({
      auth,
      fetch: async () => {
        if (action === "logout") {
          await auth.logout();
        } else {
          // A fresh login as the same user must also invalidate the in-flight request.
          await fx.store.withLock(fx.seedSession);
        }
        return Response.json({
          tokenType: "Bearer",
          accessToken: "old-ticket",
          expiresIn: 600,
          expiresAt: new Date(fx.getNow() + 600_000).toISOString(),
          audience: "reply-authority",
          baseUrl: "https://ra.test",
          tenantIds: ["test"],
          scopes: [],
        });
      },
    });
    await assert.rejects(provider.ensureToken(), { code: "session_changed" });
    assert.equal(existsSync(provider.getTokenFilePath()), false);
  }
});

test("clears local credentials on terminal refresh_token_reused error", async () => {
  const fx = createFixture();
  try {
    await fx.seedSession();
    const service = new RollAccountService({
      store: fx.store,
      issuer: ISSUER,
      fetch: fx.fakeFetch,
      now: fx.getNow,
    });

    fx.setForceReusedRefresh(true);
    fx.advanceNow(860_000);

    await assert.rejects(
      () => service.getAccessToken(),
      (error: unknown) =>
        error instanceof RollAccountError && error.code === "refresh_token_reused",
    );
    assert.equal(fx.store.read(), undefined);
  } finally {
    fx.cleanup();
  }
});

test("completes loopback PKCE login and verifies EdDSA JWT when loopback sockets are allowed", async (t) => {
  const fx = createFixture();
  try {
    const service = new RollAccountService({
      store: fx.store,
      issuer: ISSUER,
      fetch: fx.fakeFetch,
      now: fx.getNow,
      openBrowser: async (url) => {
        await fx.approveAuthorizeUrl(url);
      },
    });

    let attempt;
    try {
      attempt = await service.beginLogin();
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EPERM") {
        t.skip("loopback socket listen is disabled in sandbox");
        return;
      }
      throw error;
    }

    let progress = service.loginStatus(attempt.id);
    for (
      let i = 0;
      i < 40 && (progress.state === "waiting" || progress.state === "exchanging");
      i += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      progress = service.loginStatus(attempt.id);
    }

    if (attempt.browserOpened) {
      assert.equal(progress.state, "succeeded");
      assert.equal(progress.user?.id, fx.user.id);
    } else {
      service.cancelLogin(attempt.id);
      t.skip("loopback client connect is disabled in sandbox");
    }
  } finally {
    fx.cleanup();
  }
});

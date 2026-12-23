import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RollAccountError } from "./errors.ts";
import { RollReplyAuthorityTokenProvider } from "./reply-authority-token.ts";

test("exchanges, caches with 0600 permissions, refreshes inside lead window, and clears on demand", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-ra-token-"));
  try {
    let nowMs = Date.parse("2026-12-23T10:00:00.000Z");
    let exchangeCalls = 0;

    const provider = new RollReplyAuthorityTokenProvider({
      directory: dir,
      now: () => nowMs,
      auth: {
        getIssuer: () => "https://roll.duliday.com",
        getCredentialDirectory: () => dir,
        getAccessToken: async () => "roll-access-token",
        whoami: async () => ({
          signedIn: true,
          user: { id: "a90a8ff7-f463-4629-8a65-ad97c4034313" },
        }),
      },
      fetch: async (input, init) => {
        exchangeCalls += 1;
        assert.equal(String(input), "https://roll.duliday.com/api/tokens/exchange");
        const headers = new Headers(init?.headers);
        assert.equal(headers.get("authorization"), "Bearer roll-access-token");
        assert.deepEqual(JSON.parse(String(init?.body)), { audience: "reply-authority" });

        return new Response(
          JSON.stringify({
            tokenType: "Bearer",
            accessToken: `ra-jwt-${String(exchangeCalls)}`,
            expiresIn: 600,
            expiresAt: new Date(nowMs + 600_000).toISOString(),
            audience: "reply-authority",
            baseUrl: "https://reply-authority.duliday.com/",
            tenantIds: ["chengdu-liujie"],
            scopes: ["reply-policy:read"],
          }),
          { status: 200 },
        );
      },
    });

    // First call hits /api/tokens/exchange and persists 0600 file.
    const first = await provider.ensureToken();
    assert.equal(first.refreshed, true);
    assert.equal(first.accessToken, "ra-jwt-1");
    assert.equal(first.baseUrl, "https://reply-authority.duliday.com");
    assert.equal(exchangeCalls, 1);
    assert.equal(statSync(first.tokenFilePath).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(first.tokenFilePath, "utf8")).accessToken, "ra-jwt-1");

    // Second call well before lead window reuses disk cache without network.
    nowMs += 4 * 60_000;
    const second = await provider.ensureToken();
    assert.equal(second.refreshed, false);
    assert.equal(second.accessToken, "ra-jwt-1");
    assert.equal(exchangeCalls, 1);

    // Concurrent calls inside the 90s refresh window serialize via lock to a single network call.
    nowMs += 5 * 60_000; // 9 min elapsed -> 60s left (< 90s lead time)
    const [thirdA, thirdB] = await Promise.all([provider.ensureToken(), provider.ensureToken()]);
    assert.equal(thirdA.accessToken, "ra-jwt-2");
    assert.equal(thirdB.accessToken, "ra-jwt-2");
    assert.equal(exchangeCalls, 2);

    provider.clear();
    assert.equal(existsSync(first.tokenFilePath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("maps 403 NO_REPLY_AUTHORITY_GRANT clearly and falls back to non-expired cache on transient outage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-ra-token-err-"));
  try {
    let nowMs = Date.parse("2026-12-23T10:00:00.000Z");
    let mode: "ok" | "no_grant" | "offline" = "no_grant";

    const provider = new RollReplyAuthorityTokenProvider({
      directory: dir,
      now: () => nowMs,
      auth: {
        getIssuer: () => "https://roll.duliday.com",
        getCredentialDirectory: () => dir,
        getAccessToken: async () => "roll-access-token",
        whoami: async () => ({
          signedIn: true,
          user: { id: "a90a8ff7-f463-4629-8a65-ad97c4034313" },
        }),
      },
      fetch: async () => {
        if (mode === "no_grant") {
          return new Response(
            JSON.stringify({
              error: "NO_REPLY_AUTHORITY_GRANT",
              message: "当前 Roll 账号尚未开通 Reply Authority 租户授权",
            }),
            { status: 403 },
          );
        }
        if (mode === "offline") {
          throw new Error("ECONNREFUSED");
        }
        return new Response(
          JSON.stringify({
            tokenType: "Bearer",
            accessToken: "ra-jwt-valid",
            expiresIn: 600,
            expiresAt: new Date(nowMs + 600_000).toISOString(),
            audience: "reply-authority",
            baseUrl: "https://reply-authority.duliday.com",
            tenantIds: ["BP-1"],
            scopes: [],
          }),
          { status: 200 },
        );
      },
    });

    await assert.rejects(provider.ensureToken(), (error: unknown) => {
      assert.ok(error instanceof RollAccountError);
      assert.equal(error.code, "NO_REPLY_AUTHORITY_GRANT");
      assert.match(error.message, /尚未开通 Reply Authority/);
      return true;
    });

    mode = "ok";
    const ok = await provider.ensureToken();
    assert.equal(ok.accessToken, "ra-jwt-valid");

    // Advance into refresh lead window (30s left), simulate transient outage -> reuse valid cached token.
    nowMs += 570_000;
    mode = "offline";
    const fallback = await provider.ensureToken();
    assert.equal(fallback.accessToken, "ra-jwt-valid");
    assert.equal(fallback.refreshed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

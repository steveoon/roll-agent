import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve as resolvePath } from "node:path";
import { test } from "node:test";
import type { AskFailedResult } from "../types/ask.ts";
import {
  buildConfigYaml,
  runRoll,
  runRollAsync,
  seedTestRollAccountSession,
} from "./smoke.e2e-harness.ts";

test(
  "e2e auth gate: blocks gated commands when signed out and allows exempted commands",
  { timeout: 60_000 },
  () => {
    const workspace = mkdtempSync(resolvePath(tmpdir(), `roll-auth-gate-${randomUUID()}-`));
    try {
      writeFileSync(
        resolvePath(workspace, "roll.config.yaml"),
        buildConfigYaml(resolvePath(workspace, "agents")),
        "utf8",
      );

      const blockedInvocations: ReadonlyArray<readonly string[]> = [
        ["chat", "--screen-mode", "inline"],
        ["chat", "--list", "--json"],
        ["ask", "hello"],
        ["run", "smoke-agent", "ping"],
        ["schedule", "add", "check", "--name", "demo", "--every", "30m"],
        ["schedule", "run-now", "missing-id"],
        ["schedule", "resume", "missing-id"],
      ];

      for (const args of blockedInvocations) {
        const result = runRoll(args, workspace, { skipAuthSeed: true });
        assert.equal(
          result.status,
          1,
          `expected ${args.join(" ")} to be blocked when signed out\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
        );
        assert.match(result.stderr, /roll login/);
        assert.equal(result.stdout, "");
      }

      const ask = runRoll(["ask", "hello", "--json"], workspace, { skipAuthSeed: true });
      assert.equal(ask.status, 1);
      const askFailure = JSON.parse(ask.stdout) as AskFailedResult;
      assert.equal(askFailure.status, "failed");
      assert.equal(askFailure.stage, "auth");
      assert.match(askFailure.message, /roll login/);

      for (const args of [
        ["run", "smoke-agent", "ping", "--json"],
        ["run", "--batch-json", '[{"agent":"smoke-agent","tool":"ping","input":{}}]', "--json"],
      ]) {
        const run = runRoll(args, workspace, { skipAuthSeed: true });
        assert.equal(run.status, 1);
        const failure = JSON.parse(run.stdout) as { ok: boolean; code: string; error: string };
        assert.equal(failure.ok, false);
        assert.equal(failure.code, "login_required");
        assert.match(failure.error, /roll login/);
      }

      // Exempted commands remain available without signing in.
      const whoami = runRoll(["whoami", "--json"], workspace, { skipAuthSeed: true });
      assert.equal(whoami.status, 0, whoami.stderr);
      assert.equal((JSON.parse(whoami.stdout) as { signedIn: boolean }).signedIn, false);

      const doctor = runRoll(["doctor", "--json"], workspace, { skipAuthSeed: true });
      const doctorChecks = JSON.parse(doctor.stdout) as ReadonlyArray<{
        readonly name: string;
        readonly status: string;
      }>;
      assert.ok(
        doctorChecks.some((check) => check.name === "Roll 账号" && check.status === "warn"),
        `expected Roll 账号 warn in doctor output: ${doctor.stdout}`,
      );

      const chatHelp = runRoll(["chat", "--help"], workspace, { skipAuthSeed: true });
      assert.equal(chatHelp.status, 0, chatHelp.stderr);

      const runtimeServeMissingStdio = runRoll(["runtime", "serve"], workspace, {
        skipAuthSeed: true,
      });
      assert.equal(runtimeServeMissingStdio.status, 1);
      assert.match(runtimeServeMissingStdio.stderr, /--stdio/);
      assert.doesNotMatch(runtimeServeMissingStdio.stderr, /roll login/);

      const scheduleList = runRoll(["schedule", "list", "--json"], workspace, {
        skipAuthSeed: true,
      });
      assert.equal(scheduleList.status, 0, scheduleList.stderr);

      // Once signed in, gated commands and doctor pass.
      seedTestRollAccountSession(workspace);
      const listed = runRoll(["chat", "--list", "--json"], workspace, { skipAuthSeed: true });
      assert.equal(listed.status, 0, listed.stderr);
      assert.deepEqual(JSON.parse(listed.stdout), []);

      const doctorSignedIn = runRoll(["doctor", "--json"], workspace, { skipAuthSeed: true });
      const signedInChecks = JSON.parse(doctorSignedIn.stdout) as ReadonlyArray<{
        readonly name: string;
        readonly status: string;
      }>;
      assert.ok(
        signedInChecks.some((check) => check.name === "Roll 账号" && check.status === "ok"),
        `expected Roll 账号 ok in doctor output: ${doctorSignedIn.stdout}`,
      );
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  },
);

test(
  "e2e auth gate: expired session allows offline grace on transient outage and blocks on terminal revocation",
  { timeout: 60_000 },
  async (t) => {
    const workspace = mkdtempSync(resolvePath(tmpdir(), `roll-auth-gate-expiry-${randomUUID()}-`));
    const { publicKey } = generateKeyPairSync("ed25519");
    const publicJwk = {
      ...publicKey.export({ format: "jwk" }),
      kid: "test-key",
      use: "sig",
      alg: "EdDSA",
    };
    let tokenEndpointHits = 0;
    const server = createServer((req, res) => {
      if (req.url === "/.well-known/openid-configuration") {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        const issuer = `http://127.0.0.1:${String(port)}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer,
            authorization_endpoint: `${issuer}/oauth/authorize`,
            token_endpoint: `${issuer}/oauth/token`,
            revocation_endpoint: `${issuer}/oauth/revoke`,
            jwks_uri: `${issuer}/.well-known/jwks.json`,
          }),
        );
        return;
      }
      if (req.url === "/.well-known/jwks.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ keys: [publicJwk] }));
        return;
      }
      if (req.url === "/oauth/token") {
        tokenEndpointHits += 1;
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_grant", message: "Refresh token revoked" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      writeFileSync(
        resolvePath(workspace, "roll.config.yaml"),
        buildConfigYaml(resolvePath(workspace, "agents")),
        "utf8",
      );

      // 1. Transient outage (unreachable loopback port) -> offline grace with stderr warning.
      const offlineIssuer = "http://127.0.0.1:1";
      const offlineSessionPath = seedTestRollAccountSession(workspace, {
        issuer: offlineIssuer,
        expiresAt: Date.now() - 60_000,
      });
      const offlineResult = runRoll(["chat", "--list", "--json"], workspace, {
        skipAuthSeed: true,
        env: { ROLL_AUTH_ISSUER: offlineIssuer },
      });
      assert.equal(offlineResult.status, 0, offlineResult.stderr);
      assert.match(offlineResult.stderr, /本机缓存登录态/);
      assert.equal(existsSync(offlineSessionPath), true);

      // 2. Terminal 401 invalid_grant from issuer -> clears local session and blocks command.
      let issuer: string;
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => resolve());
        });
        const address = server.address();
        if (!address || typeof address === "string") {
          throw new Error("failed to bind loopback test server");
        }
        issuer = `http://127.0.0.1:${String(address.port)}`;
      } catch {
        t.skip("loopback server bind unavailable in sandbox");
        return;
      }

      const revokedSessionPath = seedTestRollAccountSession(workspace, {
        issuer,
        expiresAt: Date.now() - 60_000,
      });
      const revokedResult = await runRollAsync(["ask", "hello"], workspace, {
        skipAuthSeed: true,
        env: { ROLL_AUTH_ISSUER: issuer },
      });
      assert.equal(revokedResult.status, 1, revokedResult.stderr);
      assert.match(revokedResult.stderr, /会话已失效|roll login/);
      assert.equal(tokenEndpointHits, 1);
      assert.equal(existsSync(revokedSessionPath), false);
    } finally {
      server.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  },
);

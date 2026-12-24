import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { resetReplyAuthorityKeyStoreForTests, setReplyAuthorityKeysForTests } from "./key-store.ts";
import { resetReplyEnvelopeReplayStoreForTests } from "./replay-store.ts";
import { verifySignedReplyEnvelope } from "./verifier.ts";

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_KEYS_URL = process.env.REPLY_AUTHORITY_KEYS_URL;
const ORIGINAL_URL = process.env.REPLY_AUTHORITY_URL;
const ORIGINAL_TOKEN_FILE = process.env.REPLY_AUTHORITY_TOKEN_FILE;

function createSignedEnvelope(overrides: Partial<Record<string, unknown>> = {}): string {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    v: 2,
    iss: "reply-authority-service",
    kid: "reply-signing-key-2026-04",
    jti: "550e8400-e29b-41d4-a716-446655440000",
    iat: now - 5,
    exp: now + 300,
    aud: "browser-use-agent/zhipin_send_reply",
    platform: "zhipin",
    tenantId: "tenant-001",
    conversationId: "685501091-0",
    candidateId: "candidate-123",
    reply: "你好，欢迎了解这个岗位。",
    policyVersion: "tenant:file:v1",
    recruiterBinding: {
      platform: "zhipin",
      username: "recruiter-alice",
    },
    ...overrides,
  };

  setReplyAuthorityKeysForTests([
    {
      kid: String(payload.kid),
      algorithm: "Ed25519",
      publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
      validFrom: "2026-04-10T12:00:00.000Z",
    },
  ]);

  const payloadJson = JSON.stringify(payload);
  const payloadBase64 = Buffer.from(payloadJson, "utf-8").toString("base64url");
  const signatureBase64 = sign(null, Buffer.from(payloadJson, "utf-8"), privateKey).toString(
    "base64url",
  );
  return `${payloadBase64}.${signatureBase64}`;
}

afterEach(() => {
  resetReplyAuthorityKeyStoreForTests();
  resetReplyEnvelopeReplayStoreForTests();
  globalThis.fetch = ORIGINAL_FETCH;

  if (ORIGINAL_KEYS_URL === undefined) delete process.env.REPLY_AUTHORITY_KEYS_URL;
  else process.env.REPLY_AUTHORITY_KEYS_URL = ORIGINAL_KEYS_URL;
  if (ORIGINAL_URL === undefined) delete process.env.REPLY_AUTHORITY_URL;
  else process.env.REPLY_AUTHORITY_URL = ORIGINAL_URL;
  if (ORIGINAL_TOKEN_FILE === undefined) delete process.env.REPLY_AUTHORITY_TOKEN_FILE;
  else process.env.REPLY_AUTHORITY_TOKEN_FILE = ORIGINAL_TOKEN_FILE;
});

describe("verifySignedReplyEnvelope", () => {
  it("verifies a valid signed envelope", async () => {
    const envelope = createSignedEnvelope();
    const payload = await verifySignedReplyEnvelope(envelope);

    assert.equal(payload.aud, "browser-use-agent/zhipin_send_reply");
    assert.equal(payload.candidateId, "candidate-123");
    assert.equal(payload.recruiterBinding.username, "recruiter-alice");
  });

  it("round-trips CJK recruiterBinding.username through base64url decode", async () => {
    const envelope = createSignedEnvelope({
      recruiterBinding: {
        platform: "zhipin",
        username: "祝东升",
      },
    });
    const payload = await verifySignedReplyEnvelope(envelope);

    assert.equal(payload.recruiterBinding.username, "祝东升");
  });

  it("rejects envelopes with an unsupported version", async () => {
    const envelope = createSignedEnvelope({ v: 1 });

    await assert.rejects(
      async () => await verifySignedReplyEnvelope(envelope),
      /unexpected envelope version/,
    );
  });

  it("rejects expired envelopes", async () => {
    const now = Math.floor(Date.now() / 1000);
    const envelope = createSignedEnvelope({
      iat: now - 300,
      exp: now - 120,
    });

    await assert.rejects(async () => await verifySignedReplyEnvelope(envelope), /Envelope expired/);
  });

  it("rejects envelopes signed by an unknown kid", async () => {
    const envelope = createSignedEnvelope({ kid: "missing-key" });
    resetReplyAuthorityKeyStoreForTests();
    process.env.REPLY_AUTHORITY_KEYS_URL =
      "https://reply-authority.duliday.com/.well-known/reply-authority-keys";
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ keys: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    await assert.rejects(async () => await verifySignedReplyEnvelope(envelope), /Unknown key ID/);
  });

  it("rejects malformed compact envelope strings", async () => {
    await assert.rejects(
      async () => await verifySignedReplyEnvelope("not-a-valid-envelope"),
      /Invalid signed envelope format/,
    );
  });

  it("derives keys endpoint from REPLY_AUTHORITY_TOKEN_FILE baseUrl when explicit URLs are absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "browser-use-verifier-token-"));
    try {
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const now = Math.floor(Date.now() / 1000);
      const payload = {
        v: 2,
        iss: "reply-authority-service",
        kid: "derived-key-2026",
        jti: "550e8400-e29b-41d4-a716-446655440001",
        iat: now - 5,
        exp: now + 300,
        aud: "browser-use-agent/zhipin_send_reply",
        platform: "zhipin",
        tenantId: "tenant-001",
        conversationId: "685501091-0",
        candidateId: "candidate-123",
        reply: "欢迎面试。",
        policyVersion: "tenant:file:v1",
        recruiterBinding: {
          platform: "zhipin",
          username: "recruiter-alice",
        },
      };
      const payloadJson = JSON.stringify(payload);
      const envelope = `${Buffer.from(payloadJson, "utf-8").toString("base64url")}.${sign(
        null,
        Buffer.from(payloadJson, "utf-8"),
        privateKey,
      ).toString("base64url")}`;

      const tokenPath = join(dir, "reply-authority-token.json");
      writeFileSync(
        tokenPath,
        JSON.stringify({
          accessToken: "short-jwt",
          baseUrl: "https://reply-authority.example.com",
        }),
      );
      delete process.env.REPLY_AUTHORITY_KEYS_URL;
      delete process.env.REPLY_AUTHORITY_URL;
      process.env.REPLY_AUTHORITY_TOKEN_FILE = tokenPath;

      const requestedUrls: string[] = [];
      globalThis.fetch = async (input) => {
        requestedUrls.push(String(input));
        return new Response(
          JSON.stringify({
            keys: [
              {
                kid: payload.kid,
                algorithm: "Ed25519",
                publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
                validFrom: "2026-04-10T12:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      };

      const verified = await verifySignedReplyEnvelope(envelope);
      assert.equal(verified.reply, "欢迎面试。");
      assert.deepEqual(requestedUrls, [
        "https://reply-authority.example.com/.well-known/reply-authority-keys",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

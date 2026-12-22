import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deviceIdSchema, workspaceIdSchema } from "@roll-agent/relay-protocol";
import { FileCompanionConfigStore } from "./config-store.ts";
import { MacOsKeychainCredentialStore } from "./credentials.ts";
import {
  CompanionEnrollmentService,
  OfficialDeviceEnrollmentClient,
  readPairingCodeFromStdin,
} from "./enrollment.ts";
import { RELAY_HOST_OVERRIDE_ENV, resolveRelayEndpoint } from "./constants.ts";
import { FileCompanionLogger } from "./logger.ts";
import type { ProcessInvocation, ProcessResult, ProcessRunner } from "./process-runner.ts";
import { Readable } from "node:stream";

class RecordingRunner implements ProcessRunner {
  readonly invocations: ProcessInvocation[] = [];

  async run(invocation: ProcessInvocation): Promise<ProcessResult> {
    this.invocations.push(invocation);
    return { code: 0, stdout: "", stderr: "" };
  }
}

test("enrollment never persists or logs pairing code and device credential", async () => {
  const root = await mkdtemp(join(tmpdir(), "roll-companion-enroll-"));
  try {
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const configPath = join(root, "config.yaml");
    const logPath = join(root, "companion.log");
    const pairingCode = "pairing-code-secret";
    const deviceCredential = "device-credential-secret-value";
    const runner = new RecordingRunner();
    const service = new CompanionEnrollmentService({
      configStore: new FileCompanionConfigStore(configPath),
      credentialStore: new MacOsKeychainCredentialStore(runner),
      enrollmentClient: {
        async redeem(receivedCode) {
          assert.equal(receivedCode, pairingCode);
          return {
            deviceId: deviceIdSchema.parse("11111111-1111-4111-8111-111111111111"),
            workspaceId: workspaceIdSchema.parse("22222222-2222-4222-8222-222222222222"),
            deviceCredential,
          };
        },
      },
    });
    await service.enroll({ pairingCode, workspace });
    const logger = new FileCompanionLogger(logPath);
    logger.info("Companion enrollment completed");
    await new Promise((resolve) => setTimeout(resolve, 25));

    const config = await readFile(configPath, "utf8");
    const log = await readFile(logPath, "utf8");
    const argv = runner.invocations.flatMap((invocation) => invocation.args).join(" ");
    for (const secret of [pairingCode, deviceCredential]) {
      assert.equal(config.includes(secret), false);
      assert.equal(log.includes(secret), false);
      assert.equal(argv.includes(secret), false);
    }
    assert.equal(runner.invocations[0]?.input?.includes(`-w "${deviceCredential}"`), true);
    assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("redeem targets the resolved official Relay endpoint", async () => {
  const previousOverride = process.env[RELAY_HOST_OVERRIDE_ENV];
  delete process.env[RELAY_HOST_OVERRIDE_ENV];
  try {
    const endpoint = resolveRelayEndpoint();
    assert.equal(endpoint.source, "official");
    assert.equal(endpoint.enrollmentUrl.startsWith("https://"), true);
    let requestedUrl = "";
    const client = new OfficialDeviceEnrollmentClient(async (input) => {
      requestedUrl = String(input);
      return new Response(
        JSON.stringify({
          deviceId: "11111111-1111-4111-8111-111111111111",
          workspaceId: "22222222-2222-4222-8222-222222222222",
          deviceCredential: "device-credential-secret-value",
        }),
        { status: 200 },
      );
    });
    await client.redeem("pairing-code-secret");
    assert.equal(requestedUrl, endpoint.enrollmentUrl);
  } finally {
    if (previousOverride !== undefined) {
      process.env[RELAY_HOST_OVERRIDE_ENV] = previousOverride;
    }
  }
});

test("redeem honors a loopback relay override with a plain http endpoint", async () => {
  const previousOverride = process.env[RELAY_HOST_OVERRIDE_ENV];
  process.env[RELAY_HOST_OVERRIDE_ENV] = "127.0.0.1:8787";
  try {
    let requestedUrl = "";
    const client = new OfficialDeviceEnrollmentClient(async (input) => {
      requestedUrl = String(input);
      return new Response(
        JSON.stringify({
          deviceId: "11111111-1111-4111-8111-111111111111",
          workspaceId: "22222222-2222-4222-8222-222222222222",
          deviceCredential: "device-credential-secret-value",
        }),
        { status: 200 },
      );
    });
    await client.redeem("pairing-code-secret");
    assert.equal(requestedUrl, "http://127.0.0.1:8787/v1/device-enrollments/redeem");
  } finally {
    if (previousOverride === undefined) {
      delete process.env[RELAY_HOST_OVERRIDE_ENV];
    } else {
      process.env[RELAY_HOST_OVERRIDE_ENV] = previousOverride;
    }
  }
});

test("pairing code stdin reader accepts a small piped value and rejects oversized input", async () => {
  assert.equal(
    await readPairingCodeFromStdin(Readable.from([" code-from-pipe\n"])),
    "code-from-pipe",
  );
  await assert.rejects(
    readPairingCodeFromStdin(Readable.from(["x".repeat(4 * 1024 + 1)])),
    /too large/,
  );
});

test("revoke sends Bearer deviceCredential to /v1/device-enrollments/revoke and treats 401 as already revoked", async () => {
  const previousOverride = process.env[RELAY_HOST_OVERRIDE_ENV];
  process.env[RELAY_HOST_OVERRIDE_ENV] = "127.0.0.1:8787";
  try {
    const calls: Array<{ url: string; auth: string | null; body: string }> = [];
    let statusToReturn = 200;
    const client = new OfficialDeviceEnrollmentClient(async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        auth: headers.get("authorization"),
        body: String(init?.body ?? ""),
      });
      return new Response(JSON.stringify({ ok: statusToReturn === 200 }), {
        status: statusToReturn,
      });
    });

    const input = {
      deviceId: deviceIdSchema.parse("11111111-1111-4111-8111-111111111111"),
      workspaceId: workspaceIdSchema.parse("22222222-2222-4222-8222-222222222222"),
      deviceCredential: "device-credential-secret-value",
    };

    await client.revoke(input);
    statusToReturn = 401;
    await client.revoke(input);

    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.url, "http://127.0.0.1:8787/v1/device-enrollments/revoke");
    assert.equal(calls[0]?.auth, "Bearer device-credential-secret-value");
    assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), {
      deviceId: input.deviceId,
      workspaceId: input.workspaceId,
    });

    statusToReturn = 503;
    await assert.rejects(client.revoke(input), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /HTTP 503/);
      assert.equal(error.message.includes(input.deviceCredential), false);
      return true;
    });
  } finally {
    if (previousOverride === undefined) {
      delete process.env[RELAY_HOST_OVERRIDE_ENV];
    } else {
      process.env[RELAY_HOST_OVERRIDE_ENV] = previousOverride;
    }
  }
});

test("unenroll revokes on Relay before deleting local credentials and still cleans up locally on remote failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "roll-companion-unenroll-"));
  try {
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const configStore = new FileCompanionConfigStore(join(root, "config.yaml"));
    const events: string[] = [];
    const deviceId = deviceIdSchema.parse("11111111-1111-4111-8111-111111111111");
    const workspaceId = workspaceIdSchema.parse("22222222-2222-4222-8222-222222222222");
    let failRemote = false;

    const credentialStore = {
      async put() {
        return "keychain:11111111-1111-4111-8111-111111111111" as never;
      },
      async get() {
        events.push("credential.get");
        return "device-credential-secret-value";
      },
      async delete() {
        events.push("credential.delete");
      },
    };

    const service = new CompanionEnrollmentService({
      configStore,
      credentialStore,
      enrollmentClient: {
        async redeem() {
          return {
            deviceId,
            workspaceId,
            deviceCredential: "device-credential-secret-value",
          };
        },
        async revoke(input) {
          events.push(`relay.revoke:${input.workspaceId}`);
          if (failRemote) {
            throw new Error("relay offline");
          }
        },
      },
    });

    await service.enroll({ pairingCode: "code-1", workspace });
    const first = await service.unenroll();
    assert.deepEqual(first, {
      removed: true,
      workspaceId,
      deviceId,
      remoteRevocationConfirmed: true,
    });
    assert.deepEqual(events, [
      "credential.get",
      `relay.revoke:${workspaceId}`,
      "credential.delete",
    ]);
    assert.equal(await configStore.load(), null);

    events.length = 0;
    failRemote = true;
    await service.enroll({ pairingCode: "code-2", workspace });
    const second = await service.unenroll();
    assert.deepEqual(second, {
      removed: true,
      workspaceId,
      deviceId,
      remoteRevocationConfirmed: false,
    });
    assert.deepEqual(events, [
      "credential.get",
      `relay.revoke:${workspaceId}`,
      "credential.delete",
    ]);
    assert.equal(await configStore.load(), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

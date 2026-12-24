import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { runCommand } from "citty";
import { RollAccountService } from "../../auth/roll/service.ts";
import { CompanionApplication } from "../../companion-host/application.ts";
import { RollCompanionControlPlaneClient } from "../../companion-host/roll-control-plane.ts";
import companionUnenroll from "./companion-unenroll.ts";
import logout from "./logout.ts";

function setup(
  t: TestContext,
  platform: NodeJS.Platform = process.platform === "win32" ? "win32" : "darwin",
) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  assert.ok(descriptor);
  const previousExitCode = process.exitCode;
  t.after(() => {
    Object.defineProperty(process, "platform", descriptor);
    process.exitCode = previousExitCode;
  });
  Object.defineProperty(process, "platform", { value: platform });
  const stdout: string[] = [];
  const stderr: string[] = [];
  t.mock.method(console, "log", (line: string) => stdout.push(line));
  t.mock.method(console, "error", (line: string) => stderr.push(line));
  const signOut = t.mock.method(RollAccountService.prototype, "logout", async () => ({
    signedOut: true,
    hadSession: true,
    revocationConfirmed: true,
  }));
  const enrolled = t.mock.method(CompanionApplication.prototype, "getEnrolledConfig", async () => ({
    workspaceId: "test-workspace",
  }));
  const unenroll = t.mock.method(CompanionApplication.prototype, "unenroll", async () => ({
    removed: true,
    workspaceId: "test-workspace",
    remoteRevocationConfirmed: false,
  }));
  const revoked = t.mock.method(
    RollCompanionControlPlaneClient.prototype,
    "revokeWorkspace",
    async () => {
      throw new Error("offline");
    },
  );
  return { stdout, stderr, signOut, enrolled, unenroll, revoked };
}

test("logout on Linux does not require Companion support", async (t) => {
  const { stdout, signOut } = setup(t, "linux");
  for (const rawArgs of [["--json"], ["--json", "--unenroll-companion"]]) {
    await runCommand(logout, { rawArgs });
    assert.match(stdout.shift() ?? "", /"signedOut": true/);
  }
  assert.equal(signOut.mock.callCount(), 2);
  assert.equal(process.exitCode ?? 0, 0);
});

test("logout reports unconfirmed device revocation separately from account logout", async (t) => {
  const { stdout, stderr, revoked } = setup(t);
  await runCommand(logout, { rawArgs: ["--unenroll-companion", "--json"] });
  assert.equal(revoked.mock.callCount(), 1);
  assert.equal(process.exitCode, 1);
  const result = JSON.parse(stdout.join("")) as Record<string, unknown>;
  assert.equal(result["revocationConfirmed"], true);
  assert.equal(result["companionUnenrolled"], true);
  assert.equal(result["companionStillEnrolled"], false);
  assert.equal(result["companionRemoteRevocationConfirmed"], false);
  assert.match(String(result["companionUnenrollError"]), /未能确认云端/);
  await runCommand(logout, { rawArgs: ["--unenroll-companion"] });
  assert.match(stderr.join("\n"), /未能确认云端/);
});

test("companion unenroll warns without reporting success when both remote calls fail", async (t) => {
  const { stderr, signOut } = setup(t);
  await runCommand(companionUnenroll, { rawArgs: [] });
  assert.match(stderr.join("\n"), /未能确认云端/);
  assert.doesNotMatch(stderr.join("\n"), /Companion 已解除绑定/);
  assert.equal(signOut.mock.callCount(), 0);
});

test("logout accepts control-plane confirmation if direct Relay revocation failed", async (t) => {
  const { stdout, revoked } = setup(t);
  revoked.mock.mockImplementation(async () => true);
  await runCommand(logout, { rawArgs: ["--unenroll-companion", "--json"] });
  assert.match(stdout.join(""), /"companionRemoteRevocationConfirmed": true/);
  assert.equal(process.exitCode ?? 0, 0);
});

test("logout preserves the device when stopping Companion fails", async (t) => {
  const { stdout, signOut, unenroll, revoked } = setup(t);
  unenroll.mock.mockImplementation(async () => {
    throw new Error("stop failed");
  });
  await runCommand(logout, { rawArgs: ["--unenroll-companion", "--json"] });
  assert.equal(signOut.mock.callCount(), 1);
  assert.equal(revoked.mock.callCount(), 0);
  assert.equal(process.exitCode, 1);
  assert.match(stdout.join(""), /"companionStillEnrolled": true/);
});

test("logout still signs out when a requested unenrollment cannot read device state", async (t) => {
  const { stdout, signOut, enrolled, unenroll } = setup(t);
  enrolled.mock.mockImplementation(async () => {
    throw new Error("cannot read binding");
  });
  await runCommand(logout, { rawArgs: ["--unenroll-companion", "--json"] });
  assert.equal(signOut.mock.callCount(), 1);
  assert.equal(unenroll.mock.callCount(), 0);
  assert.equal(process.exitCode, 1);
  assert.match(stdout.join(""), /"companionUnenrollError": "cannot read binding"/);
});

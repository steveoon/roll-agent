import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { getRollReplyAuthorityTokenProvider } from "../auth/roll/reply-authority-token.ts";
import { getRollAccountService } from "../auth/roll/service.ts";
import { inspectAgentEnvRequirements } from "../config/helpers.ts";
import {
  inspectAgentRuntimeEnvRequirements,
  summarizeAgentRuntimeEnvReport,
} from "../config/runtime-env.ts";
import { discoverAgent } from "../registry/discovery.ts";
import { inspectAgentRuntimeEnv } from "./agent-diagnostics.ts";
import { ManagedAgentConnectionScope } from "./managed-agent-connection.ts";

test("doctor distinguishes incomplete static auth from failed Smart Reply ticket exchange", async (t) => {
  const installPath = resolve(import.meta.dirname, "../../../../agents/smart-reply");
  const agent = {
    ...discoverAgent(installPath),
    installPath,
    registeredAt: new Date().toISOString(),
    status: "idle" as const,
  };
  const env = process.env;
  t.after(() => {
    process.env = env;
  });
  process.env = { ...env };
  delete process.env.REPLY_AUTHORITY_URL;
  delete process.env.REPLY_AUTHORITY_BEARER_TOKEN;
  delete process.env.REPLY_AUTHORITY_TOKEN_FILE;
  t.mock.method(getRollAccountService(), "whoami", async () => ({
    signedIn: true,
    issuer: "https://roll.example.com",
  }));
  const exchange = t.mock.method(getRollReplyAuthorityTokenProvider(), "ensureToken", async () => {
    throw new Error("private provider error");
  });
  const connect = t.mock.method(ManagedAgentConnectionScope.prototype, "connect", async () => {
    assert.fail("an unsuccessful auth probe should not start the agent");
  });

  async function check(settings: Record<string, string>) {
    const agentsConfig = { dataDir: installPath, env: { [agent.skill.name]: settings } };
    const report = inspectAgentEnvRequirements(agent.skill.name, agent.skill.env, agentsConfig.env);
    assert.ok(report);
    const inspection = await inspectAgentRuntimeEnv(agent, { agentsConfig });
    assert.equal(inspection.status, "unverified");
    return summarizeAgentRuntimeEnvReport(
      inspectAgentRuntimeEnvRequirements(report, settings, inspection),
    );
  }

  const missingUrl = await check({ REPLY_AUTHORITY_BEARER_TOKEN: "static-token" });
  assert.equal(missingUrl.status, "fail");
  assert.match(missingUrl.message, /REPLY_AUTHORITY_URL/);
  assert.equal(exchange.mock.callCount(), 0);

  const unavailable = await check({});
  assert.equal(unavailable.status, "warn");
  assert.match(unavailable.message, /换票失败/);
  assert.doesNotMatch(unavailable.message, /private provider error/);
  assert.equal(exchange.mock.callCount(), 1);
  assert.equal(connect.mock.callCount(), 0);
});

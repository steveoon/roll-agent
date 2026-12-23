import assert from "node:assert/strict";
import test from "node:test";
import type { RollConfig } from "../config/schema.ts";
import type { RegisteredAgent } from "../types/agent.ts";
import { resolveAgentRuntimeEnv, wrapClientWithToolCallPrep } from "./agent-runtime-env.ts";

function makeAgent(name: string, requiredEnv: string[] = []): RegisteredAgent {
  return {
    skill: {
      name,
      description: "test agent",
      ...(requiredEnv.length > 0
        ? { env: { required: requiredEnv.map((envName) => ({ name: envName })) } }
        : {}),
    },
    transport: { type: "stdio", command: "node", args: ["dist/index.js"] },
    runtime: { ownership: "on-demand" },
    installPath: "/tmp/agent",
    status: "idle",
    registeredAt: "2026-12-23T00:00:00.000Z",
  } as unknown as RegisteredAgent;
}

function makeConfig(agentEnv?: Record<string, Record<string, string>>): RollConfig {
  return {
    agents: {
      dataDir: "/tmp/agents",
      ...(agentEnv ? { env: agentEnv } : {}),
    },
  } as unknown as RollConfig;
}

test("preserves explicit static REPLY_AUTHORITY_BEARER_TOKEN without calling Roll token exchange", async () => {
  let tokenExchangeCalls = 0;
  const agent = makeAgent("smart-reply-agent", [
    "REPLY_AUTHORITY_URL",
    "REPLY_AUTHORITY_BEARER_TOKEN",
  ]);
  const resolved = await resolveAgentRuntimeEnv(agent, {
    config: makeConfig({
      "smart-reply-agent": {
        REPLY_AUTHORITY_URL: "https://custom-ra.example.com",
        REPLY_AUTHORITY_BEARER_TOKEN: "static-secret-token",
      },
    }),
    processEnv: {},
    accountService: {
      whoami: async () => ({ signedIn: true, issuer: "https://roll.duliday.com" }),
    },
    tokenProvider: {
      ensureToken: async () => {
        tokenExchangeCalls += 1;
        throw new Error("should not be called");
      },
    },
  });

  assert.equal(resolved.usedRollAccountToken, false);
  assert.equal(resolved.refreshBeforeToolCall, undefined);
  assert.equal(resolved.env?.REPLY_AUTHORITY_BEARER_TOKEN, "static-secret-token");
  assert.equal(tokenExchangeCalls, 0);
});

test("supplies dynamic REPLY_AUTHORITY_TOKEN_FILE and tool-call refresher when signed in without static token", async () => {
  let ensureCalls = 0;
  const agent = makeAgent("smart-reply-agent", [
    "REPLY_AUTHORITY_URL",
    "REPLY_AUTHORITY_BEARER_TOKEN",
  ]);

  const resolved = await resolveAgentRuntimeEnv(agent, {
    config: makeConfig(),
    processEnv: {},
    accountService: {
      whoami: async () => ({ signedIn: true, issuer: "https://roll.duliday.com" }),
    },
    tokenProvider: {
      ensureToken: async () => {
        ensureCalls += 1;
        return {
          tokenFilePath: "/tmp/roll/reply-authority-token.json",
          accessToken: `dynamic-jwt-${String(ensureCalls)}`,
          baseUrl: "https://reply-authority.duliday.com",
          expiresAt: Date.now() + 600_000,
          tenantIds: ["chengdu-liujie"],
          scopes: [],
          refreshed: true,
        };
      },
    },
  });

  assert.equal(resolved.usedRollAccountToken, true);
  assert.equal(resolved.env?.REPLY_AUTHORITY_URL, "https://reply-authority.duliday.com");
  assert.equal(resolved.env?.REPLY_AUTHORITY_TOKEN_FILE, "/tmp/roll/reply-authority-token.json");
  assert.equal(resolved.env?.REPLY_AUTHORITY_BEARER_TOKEN, "dynamic-jwt-1");
  assert.ok(resolved.refreshBeforeToolCall);
  assert.equal(ensureCalls, 1);

  const events: string[] = [];
  const wrapped = wrapClientWithToolCallPrep(
    {
      callTool: async (params: { readonly name: string }) => {
        events.push(`call:${params.name}`);
        return { content: [] };
      },
    } as never,
    async () => {
      events.push("refresh");
      await resolved.refreshBeforeToolCall?.();
    },
  );

  await wrapped.callTool({ name: "generate_reply", arguments: {} });
  assert.deepEqual(events, ["refresh", "call:generate_reply"]);
  assert.equal(ensureCalls, 2);
});

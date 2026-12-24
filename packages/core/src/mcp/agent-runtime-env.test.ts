import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { discoverAgent } from "../registry/discovery.ts";
import type { RegisteredAgent } from "../types/agent.ts";
import {
  getAgentRuntimeIssues,
  resolveAgentRuntimeEnv,
  wrapClientWithToolCallPrep,
} from "./agent-runtime-env.ts";

const legacyAgent: RegisteredAgent = {
  skill: { name: "smart-reply-agent", description: "test agent", metadata: {} },
  transport: { type: "stdio", command: "node", args: ["dist/index.js"] },
  runtime: { ownership: "on-demand" },
  installPath: process.cwd(),
  status: "idle",
  registeredAt: "2026-12-23T00:00:00.000Z",
};

const tokenFile = "/tmp/roll/reply-authority-token.json";
const signedIn = { whoami: async () => ({ signedIn: true, issuer: "https://roll.duliday.com" }) };

function ticket(accessToken: string) {
  return {
    tokenFilePath: tokenFile,
    accessToken,
    baseUrl: "https://reply-authority.duliday.com",
    expiresAt: Date.now() + 600_000,
    tenantIds: ["demo"],
    scopes: [],
    refreshed: true,
  };
}

test("static credentials skip Roll token exchange", async () => {
  const env = {
    REPLY_AUTHORITY_URL: "https://custom-ra.example.com",
    REPLY_AUTHORITY_BEARER_TOKEN: "static-token",
  };
  const resolved = await resolveAgentRuntimeEnv(legacyAgent, {
    agentsConfig: { dataDir: "/tmp/agents", env: { "smart-reply-agent": env } },
    processEnv: {},
    accountService: signedIn,
    tokenProvider: {
      getTokenFilePath: () => assert.fail("should not use dynamic token file"),
      ensureToken: async () => assert.fail("should not exchange tokens"),
    },
  });

  assert.equal(resolved.prepareToolCall, undefined);
  assert.deepEqual(resolved.env, env);
});

test("chat discovers smart-reply offline and retries exchange on the same client after failure", async () => {
  const { skill } = discoverAgent(resolve(import.meta.dirname, "../../../../agents/smart-reply"));
  const agent = { ...legacyAgent, skill };
  const events: string[] = [];
  const resolved = await resolveAgentRuntimeEnv(agent, {
    processEnv: {},
    accountService: signedIn,
    tokenProvider: {
      getTokenFilePath: () => tokenFile,
      ensureToken: async () => {
        events.push("exchange");
        if (events.length === 1) throw new Error("offline");
        return ticket("current");
      },
    },
  });
  assert.deepEqual(resolved.env, { REPLY_AUTHORITY_TOKEN_FILE: tokenFile });
  assert.equal(events.length, 0);
  assert.deepEqual(getAgentRuntimeIssues(agent, resolved), []);
  const wrapped = wrapClientWithToolCallPrep(
    agent,
    {
      async callTool({ name }) {
        events.push(name);
        return { content: [] };
      },
    },
    resolved,
  );
  await wrapped.callTool({ name: "diagnostic_status" });
  assert.deepEqual(events, ["diagnostic_status"]);
  events.length = 0;
  await assert.rejects(wrapped.callTool({ name: "generate_reply" }), /offline/);
  await wrapped.callTool({ name: "generate_reply" });
  assert.deepEqual(events, ["exchange", "exchange", "generate_reply"]);
});

test("legacy stdio agents receive the new bearer in the child environment after a batch refresh", async () => {
  const server = `
    const fresh = process.env.REPLY_AUTHORITY_BEARER_TOKEN === "next"
      && process.env.REPLY_AUTHORITY_URL === "https://custom.example.com";
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      const result = method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "legacy", version: "1.0.0" } }
        : { content: [{ type: "text", text: fresh ? "fresh" : "stale" }] };
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  `;
  const agent: RegisteredAgent = {
    ...legacyAgent,
    transport: { type: "stdio", command: process.execPath, args: ["-e", server] },
  };
  let bearer = "initial";
  const resolved = await resolveAgentRuntimeEnv(agent, {
    toolName: "generate_reply",
    agentsConfig: {
      dataDir: "/tmp/agents",
      env: { "smart-reply-agent": { REPLY_AUTHORITY_URL: "https://custom.example.com" } },
    },
    processEnv: {},
    accountService: signedIn,
    tokenProvider: {
      getTokenFilePath: () => tokenFile,
      ensureToken: async () => ticket(bearer),
    },
  });
  assert.equal(resolved.env?.REPLY_AUTHORITY_BEARER_TOKEN, "initial");
  assert.equal(resolved.env?.REPLY_AUTHORITY_TOKEN_FILE, tokenFile);
  const wrapped = wrapClientWithToolCallPrep(
    agent,
    {
      async callTool() {
        return { content: [] };
      },
    },
    resolved,
  );
  assert.deepEqual((await wrapped.callTool({ name: "generate_reply" })).content, []);
  bearer = "next";
  assert.deepEqual((await wrapped.callTool({ name: "generate_reply" })).content, [
    { type: "text", text: "fresh" },
  ]);
});

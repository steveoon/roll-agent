import assert from "node:assert/strict";
import test from "node:test";
import { dirname, resolve } from "node:path";
import { RollAccountError } from "../auth/roll/errors.ts";
import { setHostAuthBridgeConfigForTests } from "../auth/roll/host-bridge.ts";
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

test("smart-reply rejects a standalone bearer before business calls but allows diagnostics", async () => {
  const { skill } = discoverAgent(resolve(import.meta.dirname, "../../../../agents/smart-reply"));
  const agent = { ...legacyAgent, skill };
  const bearer = { REPLY_AUTHORITY_BEARER_TOKEN: "static-token" };
  const agentsConfig = { dataDir: "/tmp/agents", env: { [skill.name]: bearer } };
  const invalid = await resolveAgentRuntimeEnv(agent, { agentsConfig, processEnv: {} });
  const inherited = await resolveAgentRuntimeEnv(agent, {
    processEnv: { ...bearer, REPLY_AUTHORITY_URL: "  " },
  });
  for (const resolved of [invalid, inherited]) {
    assert.deepEqual(
      getAgentRuntimeIssues(agent, resolved).map((issue) => issue.name),
      ["REPLY_AUTHORITY_URL"],
    );
  }
  const calls: string[] = [];
  const client = wrapClientWithToolCallPrep(
    agent,
    {
      async callTool({ name }) {
        calls.push(name);
        return { content: [] };
      },
    },
    invalid,
  );
  await client.callTool({ name: "diagnostic_status" });
  await assert.rejects(client.callTool({ name: "generate_reply" }), /REPLY_AUTHORITY_URL/);
  assert.deepEqual(calls, ["diagnostic_status"]);

  for (const processEnv of [
    { REPLY_AUTHORITY_URL: "https://reply.example.com" },
    { REPLY_AUTHORITY_TOKEN_FILE: tokenFile },
  ]) {
    const resolved = await resolveAgentRuntimeEnv(agent, { agentsConfig, processEnv });
    assert.deepEqual(getAgentRuntimeIssues(agent, resolved), []);
  }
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

test("browser-use-agent injects token file without probing network and refreshes only Reply Authority tools", async () => {
  const { skill } = discoverAgent(resolve(import.meta.dirname, "../../../../agents/browser-use"));
  const browserAgent: RegisteredAgent = {
    skill,
    transport: { type: "streamable-http", endpoint: "http://127.0.0.1:4321/mcp" },
    runtime: {
      ownership: "core-managed",
      start: { command: "node", args: ["dist/index.js"] },
      endpoint: { path: "/mcp", port: 4321 },
    },
    installPath: process.cwd(),
    status: "online",
    registeredAt: "2026-12-24T00:00:00.000Z",
  };

  let signedInNow = false;
  let shouldFailExchange = false;
  const events: string[] = [];

  const resolved = await resolveAgentRuntimeEnv(browserAgent, {
    probe: true,
    processEnv: {},
    accountService: {
      whoami: async () => ({ signedIn: signedInNow, issuer: "https://roll.duliday.com" }),
    },
    tokenProvider: {
      getTokenFilePath: () => tokenFile,
      ensureToken: async () => {
        events.push("exchange");
        if (shouldFailExchange) {
          throw new Error("no reply authority tenant");
        }
        return ticket("browser-jwt");
      },
    },
  });

  // Connect and probe never hit the exchange endpoint, even when signed out.
  assert.deepEqual(resolved.env, { REPLY_AUTHORITY_TOKEN_FILE: tokenFile });
  assert.equal(events.length, 0);

  const wrapped = wrapClientWithToolCallPrep(
    browserAgent,
    {
      async callTool({ name }) {
        events.push(`call:${name}`);
        return { content: [] };
      },
    },
    resolved,
  );

  // Generic browser tools and read tools never trigger token exchange.
  await wrapped.callTool({ name: "browser_status" });
  await wrapped.callTool({ name: "navigate_active_tab" });
  await wrapped.callTool({ name: "zhipin_read_messages" });
  assert.deepEqual(events, [
    "call:browser_status",
    "call:navigate_active_tab",
    "call:zhipin_read_messages",
  ]);
  events.length = 0;

  // Signed-out calls skip exchange and pass through to browser-use-agent directly.
  await wrapped.callTool({ name: "zhipin_generate_reply_preview" });
  assert.deepEqual(events, ["call:zhipin_generate_reply_preview"]);
  events.length = 0;

  // Once signed in mid-session, required tools refresh the token file in place without restart.
  signedInNow = true;
  await wrapped.callTool({ name: "zhipin_generate_reply_preview" });
  await wrapped.callTool({ name: "zhipin_judge_prepared_reply" });
  await wrapped.callTool({ name: "zhipin_send_prepared_reply" });
  await wrapped.callTool({ name: "zhipin_send_reply" });
  assert.deepEqual(events, [
    "exchange",
    "call:zhipin_generate_reply_preview",
    "exchange",
    "call:zhipin_judge_prepared_reply",
    "exchange",
    "call:zhipin_send_prepared_reply",
    "exchange",
    "call:zhipin_send_reply",
  ]);
  events.length = 0;

  // zhipin_get_candidate_info pre-warms best-effort and never blocks on exchange failures.
  shouldFailExchange = true;
  await wrapped.callTool({ name: "zhipin_get_candidate_info" });
  assert.deepEqual(events, ["exchange", "call:zhipin_get_candidate_info"]);
  events.length = 0;

  // Required Reply Authority tools surface exchange errors cleanly.
  await assert.rejects(
    wrapped.callTool({ name: "zhipin_generate_reply_preview" }),
    /no reply authority tenant/,
  );
  assert.deepEqual(events, ["exchange"]);
});

test("browser-use-agent respects static bearer token and static keys URL overrides", async () => {
  const { skill } = discoverAgent(resolve(import.meta.dirname, "../../../../agents/browser-use"));
  const browserAgent: RegisteredAgent = {
    skill,
    transport: { type: "streamable-http", endpoint: "http://127.0.0.1:4321/mcp" },
    runtime: {
      ownership: "core-managed",
      start: { command: "node", args: ["dist/index.js"] },
      endpoint: { path: "/mcp", port: 4321 },
    },
    installPath: process.cwd(),
    status: "online",
    registeredAt: "2026-12-24T00:00:00.000Z",
  };

  // Static bearer token disables dynamic token file injection completely.
  const staticResolved = await resolveAgentRuntimeEnv(browserAgent, {
    agentsConfig: {
      dataDir: "/tmp/agents",
      env: { "browser-use-agent": { REPLY_AUTHORITY_BEARER_TOKEN: "static-token" } },
    },
    processEnv: {},
    accountService: signedIn,
    tokenProvider: {
      getTokenFilePath: () => assert.fail("should not use dynamic token file"),
      ensureToken: async () => assert.fail("should not exchange tokens"),
    },
  });
  assert.equal(staticResolved.prepareToolCall, undefined);
  assert.deepEqual(getAgentRuntimeIssues(browserAgent, staticResolved), []);
  assert.deepEqual(staticResolved.env, { REPLY_AUTHORITY_BEARER_TOKEN: "static-token" });

  // Static REPLY_AUTHORITY_KEYS_URL lets zhipin_send_reply skip token exchange.
  const events: string[] = [];
  const keysOnlyResolved = await resolveAgentRuntimeEnv(browserAgent, {
    agentsConfig: {
      dataDir: "/tmp/agents",
      env: {
        "browser-use-agent": {
          REPLY_AUTHORITY_KEYS_URL: "https://ra.example.com/.well-known/reply-authority-keys",
        },
      },
    },
    processEnv: {},
    accountService: signedIn,
    tokenProvider: {
      getTokenFilePath: () => tokenFile,
      ensureToken: async () => {
        events.push("exchange");
        return ticket("unused");
      },
    },
  });
  const wrapped = wrapClientWithToolCallPrep(
    browserAgent,
    {
      async callTool({ name }) {
        events.push(`call:${name}`);
        return { content: [] };
      },
    },
    keysOnlyResolved,
  );
  await wrapped.callTool({ name: "zhipin_send_reply" });
  assert.deepEqual(events, ["call:zhipin_send_reply"]);
});

test("host auth bridge isolates browser-use-agent from CLI login, derives outbox db, and fails closed on session change", async () => {
  const { skill } = discoverAgent(resolve(import.meta.dirname, "../../../../agents/browser-use"));
  const browserAgent: RegisteredAgent = {
    skill,
    transport: { type: "streamable-http", endpoint: "http://127.0.0.1:4321/mcp" },
    runtime: {
      ownership: "core-managed",
      start: { command: "node", args: ["dist/index.js"] },
      endpoint: { path: "/mcp", port: 4321 },
    },
    installPath: process.cwd(),
    status: "online",
    registeredAt: "2026-12-24T00:00:00.000Z",
  };

  const desktopTokenFile = "/tmp/roll-desktop-auth/reply-authority-token.json";
  let currentScope = "desktop:1111111111111111";
  let currentSignedIn = true;
  const events: string[] = [];

  const resolved = await resolveAgentRuntimeEnv(browserAgent, {
    processEnv: {},
    accountService: {
      whoami: async () => assert.fail("host bridge mode must never read CLI accountService"),
    },
    tokenProvider: {
      getTokenFilePath: () => assert.fail("host bridge mode must never use CLI tokenProvider"),
      ensureToken: async () => assert.fail("host bridge mode must never call CLI ensureToken"),
    },
    hostBridge: {
      getStatus: async () => {
        events.push("status");
        return {
          signedIn: currentSignedIn,
          authScope: currentScope,
          tokenFilePath: desktopTokenFile,
        };
      },
      ensureToken: async () => {
        events.push("exchange");
        if (!currentSignedIn) {
          throw new RollAccountError("login_required", "尚未登录 Roll Desktop 账号。", 401);
        }
        return {
          tokenFilePath: desktopTokenFile,
          accessToken: "desktop-jwt-1",
          baseUrl: "https://reply-authority.duliday.com",
          expiresAt: Date.now() + 600_000,
          tenantIds: ["tenant-a"],
          scopes: ["reply:generate"],
          authScope: currentScope,
          refreshed: true,
        };
      },
    },
  });

  assert.equal(resolved.authScope, "desktop:1111111111111111");
  assert.equal(resolved.env?.REPLY_AUTHORITY_TOKEN_FILE, desktopTokenFile);
  assert.ok(
    resolved.env?.REPLY_FEEDBACK_OUTBOX_DB_PATH?.startsWith(
      resolve(dirname(desktopTokenFile), "reply-feedback-outbox-"),
    ),
  );
  assert.deepEqual(events, ["status"]);
  events.length = 0;

  const wrapped = wrapClientWithToolCallPrep(
    browserAgent,
    {
      async callTool({ name }) {
        events.push(`call:${name}`);
        return { content: [] };
      },
    },
    resolved,
  );

  // Generic browser tool skips host exchange completely.
  await wrapped.callTool({ name: "browser_snapshot" });
  assert.deepEqual(events, ["call:browser_snapshot"]);
  events.length = 0;

  // Required tool refreshes via host bridge.
  await wrapped.callTool({ name: "zhipin_generate_reply_preview" });
  assert.deepEqual(events, ["exchange", "call:zhipin_generate_reply_preview"]);
  events.length = 0;

  // Desktop signs out -> required tool fails with login_required instead of falling back to CLI.
  currentSignedIn = false;
  await assert.rejects(
    wrapped.callTool({ name: "zhipin_generate_reply_preview" }),
    (error: unknown) => error instanceof RollAccountError && error.code === "login_required",
  );
  assert.deepEqual(events, ["exchange"]);
  events.length = 0;

  // Desktop switches to another user -> fails closed with session_changed on stale runtime.
  currentSignedIn = true;
  currentScope = "desktop:2222222222222222";
  await assert.rejects(
    wrapped.callTool({ name: "zhipin_generate_reply_preview" }),
    (error: unknown) => error instanceof RollAccountError && error.code === "session_changed",
  );
});

test("host auth bridge powers smart-reply-agent and rejects invalid captured bridge config without CLI fallback", async () => {
  const { skill } = discoverAgent(resolve(import.meta.dirname, "../../../../agents/smart-reply"));
  const agent = { ...legacyAgent, skill };
  const desktopTokenFile = "/tmp/roll-desktop-auth/reply-authority-token.json";
  const events: string[] = [];

  const resolved = await resolveAgentRuntimeEnv(agent, {
    processEnv: {},
    accountService: {
      whoami: async () => assert.fail("host bridge mode must never read CLI accountService"),
    },
    hostBridge: {
      getStatus: async () => {
        events.push("status");
        return {
          signedIn: false,
          authScope: "desktop:signed-out",
          tokenFilePath: desktopTokenFile,
        };
      },
      ensureToken: async () => {
        events.push("exchange");
        return {
          tokenFilePath: desktopTokenFile,
          accessToken: "desktop-jwt-smart",
          baseUrl: "https://reply-authority.duliday.com",
          expiresAt: Date.now() + 600_000,
          tenantIds: ["tenant-a"],
          scopes: ["reply:generate"],
          authScope: "desktop:1111111111111111",
          refreshed: true,
        };
      },
    },
  });

  // Discovery succeeds even before login; first real tool call exchanges via host bridge.
  assert.deepEqual(resolved.env, { REPLY_AUTHORITY_TOKEN_FILE: desktopTokenFile });
  assert.deepEqual(getAgentRuntimeIssues(agent, resolved), []);
  assert.deepEqual(events, ["status"]);
  events.length = 0;

  const wrapped = wrapClientWithToolCallPrep(
    agent,
    {
      async callTool({ name }) {
        events.push(`call:${name}`);
        return { content: [] };
      },
    },
    resolved,
  );
  await wrapped.callTool({ name: "generate_reply" });
  assert.deepEqual(events, ["exchange", "call:generate_reply"]);

  // Signed-in smart-reply session fails closed if desktop switches account mid-session.
  const signedInResolved = await resolveAgentRuntimeEnv(agent, {
    processEnv: {},
    hostBridge: {
      getStatus: async () => ({
        signedIn: true,
        authScope: "desktop:1111111111111111",
        tokenFilePath: desktopTokenFile,
      }),
      ensureToken: async () => ({
        tokenFilePath: desktopTokenFile,
        accessToken: "desktop-jwt-switched",
        baseUrl: "https://reply-authority.duliday.com",
        expiresAt: Date.now() + 600_000,
        tenantIds: ["tenant-b"],
        scopes: ["reply:generate"],
        authScope: "desktop:2222222222222222",
        refreshed: true,
      }),
    },
  });
  const switchedWrapped = wrapClientWithToolCallPrep(
    agent,
    {
      async callTool() {
        return { content: [] };
      },
    },
    signedInResolved,
  );
  await assert.rejects(
    switchedWrapped.callTool({ name: "generate_reply" }),
    (error: unknown) => error instanceof RollAccountError && error.code === "session_changed",
  );

  // Invalid captured host auth bridge must fail closed instead of falling back to CLI.
  try {
    setHostAuthBridgeConfigForTests(
      new RollAccountError("host_auth_bridge_invalid", "invalid bridge"),
    );
    await assert.rejects(
      resolveAgentRuntimeEnv(agent, {
        processEnv: {},
        accountService: signedIn,
      }),
      (error: unknown) =>
        error instanceof RollAccountError && error.code === "host_auth_bridge_invalid",
    );
  } finally {
    setHostAuthBridgeConfigForTests(undefined);
  }
});

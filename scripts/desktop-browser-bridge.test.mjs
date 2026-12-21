import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { json } from "node:stream/consumers";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  DESKTOP_BROWSER_CAPABILITY_META_KEY,
  desktopBrowserToolCapabilitySchema,
} from "../packages/protocol/src/index.ts";
import { BrowserRuntimeConfigSchema } from "../packages/browser/src/index.ts";
import { buildAgentToolset } from "../packages/runtime/src/tool-bridge/build-tools.ts";
import { successfulToolResult } from "../packages/runtime/src/tool-bridge/normalize-result.ts";
import { ToolExecutionCoordinator } from "../packages/runtime/src/tool-bridge/tool-execution-coordinator.ts";
import { createContext, registerTool } from "../packages/sdk/src/define-agent.ts";
import { initRuntime, shutdownRuntime } from "../agents/browser-use/src/runtime-holder.ts";
import { resetBrowserActionApprovalsForTests } from "../agents/browser-use/src/browser-action-approval.ts";
import { resetDesktopBrowserSessionsForTests } from "../agents/browser-use/src/desktop-browser-session.ts";
import { browserOperate } from "../agents/browser-use/src/tools/browser-operate.ts";
import { zhipinReadMessages } from "../agents/browser-use/src/tools/zhipin-read-messages.ts";
import { browserSnapshot } from "../agents/browser-use/src/tools/browser-snapshot.ts";
import { browserStop } from "../agents/browser-use/src/tools/browser-stop.ts";
import { browserStatus } from "../agents/browser-use/src/tools/browser-status.ts";
import { withBrowserInstanceInput } from "../agents/browser-use/src/tools/browser-instance-input.ts";
import { listPages } from "../agents/browser-use/src/tools/list-pages.ts";

// Use the SDK's own MCP dependency without coupling the Runtime to the Agent.
const sdkRequire = createRequire(new URL("../packages/sdk/package.json", import.meta.url));
const { Client } = sdkRequire("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = sdkRequire("@modelcontextprotocol/sdk/inMemory.js");
const { McpServer } = sdkRequire("@modelcontextprotocol/sdk/server/mcp.js");

async function desktopFixture(t, { security, requestApproval } = {}) {
  t.after(resetBrowserActionApprovalsForTests);
  t.after(resetDesktopBrowserSessionsForTests);
  const tickets = [];
  const creations = [];
  const runtimeToken = "runtime-secret";
  const grants = new Map();
  const requests = [];
  const bridge = createServer(async (req, res) => {
    const path = req.method + " " + req.url;
    const bearer = req.headers.authorization;
    const turn = req.headers["x-roll-turn-id"];
    requests.push(path);
    function send(body, status = 200) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    }

    // An external CDP endpoint is available. Its requests are observable even on fallback.
    if (req.url === "/json/list") return send([]);
    if (req.url === "/json/version") return send({});
    if (req.headers["x-roll-thread-id"] !== "T" || !turn) return send({}, 401);
    if (path === "POST /v1/browser-calls") {
      if (bearer !== "Bearer " + runtimeToken || turn === "denied") return send({}, 401);
      const { tool, browserInstance } = await json(req);
      if (turn === "external") return send({ mode: "external" });
      const authToken = "roll-call-v1." + randomUUID();
      tickets.push("Bearer " + authToken);
      grants.set("Bearer " + authToken, { tool, turn, browserInstance });
      return send({ mode: "embedded", authToken });
    }
    const grant = grants.get(bearer);
    if (!grant || grant.turn !== turn) return send({}, 401);
    if (path === "DELETE /v1/browser-calls") {
      grants.delete(bearer);
      return send({});
    }
    const { tool, browserInstance } = grant;
    if (path === "GET /v1/browser-calls/current") {
      if (turn === "revoked") {
        return send({ error: { code: "TAB_REVOKED", message: "invalid " + bearer } }, 403);
      }
      if (tool === "browser_status") {
        return send({
          kind: "status",
          scopeId: "host-scope",
          tool,
          instances: [{ id: "A", platform: "zhipin" }, { id: "B" }],
          defaultInstanceId: "A",
        });
      }
      return send({
        kind: "instance",
        scopeId: "host-scope",
        tool,
        browserInstance: turn === "mismatch" ? "B" : browserInstance,
        instanceId: browserInstance,
        resourceId: "partition-" + browserInstance,
        bindingId: "task-" + browserInstance,
        ...(tool === "zhipin_read_messages"
          ? { platform: "zhipin", allowInitialNavigation: true }
          : {}),
      });
    }
    if (tool === "zhipin_read_messages") {
      if (path === "GET /v1/tabs") return send({ tabs: [] });
      if (path === "POST /v1/tabs") {
        creations.push(bearer);
        return send({}, 403); // Stop after observing navigation, before any real CDP.
      }
    }
    if (path === "GET /v1/tabs" && tool === "list_pages") {
      const tabId = "tab-" + browserInstance;
      return send({
        boundPrimaryTabId: tabId,
        tabs: [{ tabId, title: "Same title", url: "https://example.org/" }],
      });
    }
    return send({}, 404);
  });
  bridge.listen(0, "127.0.0.1");
  await once(bridge, "listening");
  t.after(() => bridge.close());
  const bridgeUrl = "http://127.0.0.1:" + bridge.address().port;
  await initRuntime(
    BrowserRuntimeConfigSchema.parse({ mode: "existing-session", cdpUrl: bridgeUrl, security }),
  );
  t.after(shutdownRuntime);

  const agentName = "browser-use-agent";
  const server = new McpServer({ name: agentName, version: "1.0.0" });
  const ctx = createContext(agentName, "error", server);
  for (const tool of [
    browserStatus,
    listPages,
    browserSnapshot,
    browserStop,
    browserOperate,
    zhipinReadMessages,
  ]) {
    registerTool(server, withBrowserInstanceInput(tool), ctx);
  }
  const client = new Client({ name: "roll-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const { tools } = await client.listTools();
  const coordinator = new ToolExecutionCoordinator();
  const state = { turnId: "discovery" };
  const built = buildAgentToolset(
    [
      {
        agentName,
        client,
        tools: tools.map((tool) => ({
          tool,
          annotations: tool.annotations,
          resourceHints: tool._meta?.["roll/resourceHints"],
        })),
      },
    ],
    {
      coordinator,
      requestApproval: requestApproval ?? (async () => assert.fail("unexpected approval")),
      resolveDesktopBrowserContext: async () => ({
        bridgeUrl,
        authToken: runtimeToken,
        threadId: "T",
        turnId: state.turnId,
        callAuthorization: "required",
      }),
    },
  );
  async function call(name, input, abortSignal) {
    const id = built.registry.findId(agentName, name);
    const result = await built.tools[id].execute(input, {
      toolCallId: randomUUID(),
      messages: [],
      abortSignal,
    });
    assert.doesNotMatch(JSON.stringify(result), /runtime-secret|roll-call-v1\.|host-scope/);
    return result;
  }

  const toolId = (name) => built.registry.findId(agentName, name);
  return {
    state,
    call,
    requests,
    grants,
    tickets,
    creations,
    client,
    tools,
    bridgeUrl,
    runtimeToken,
    coordinator,
    toolId,
  };
}

test("Runtime → MCP → browser-use keeps Desktop calls scoped and revokes each ticket", async (t) => {
  const { state, call, requests, grants, client, tools, bridgeUrl, runtimeToken } =
    await desktopFixture(t);
  const listed = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  const capability = DESKTOP_BROWSER_CAPABILITY_META_KEY;
  for (const tool of tools) desktopBrowserToolCapabilitySchema.parse(tool._meta[capability]);
  assert.ok(listed.list_pages.inputSchema.properties.browserInstance);
  assert.equal(listed.browser_status._meta[capability].target, "status");
  assert.equal(listed.list_pages._meta[capability].pageAccess, "inspect");
  assert.equal(listed.browser_stop._meta[capability].supported, false);
  assert.ok(
    listed.browser_snapshot._meta["roll/resourceHints"].some(
      (hint) => hint.field === "browserInstance" && hint.kind === "browser-session",
    ),
  );
  const malformed = await client.callTool({
    name: "browser_status",
    arguments: {},
    _meta: { "roll/desktopBrowser": { bridgeUrl, authToken: runtimeToken } },
  });
  assert.equal(malformed.isError, true);
  assert.equal(JSON.parse(malformed.content[0].text).code, "DESKTOP_BRIDGE_UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(malformed), /runtime-secret/);
  assert.deepEqual(requests, []);

  const status = await call("browser_status", {});
  assert.equal(status.outcome.kind, "success", JSON.stringify(status.display));
  const inventory = JSON.parse(status.raw.content[0].text);
  assert.deepEqual(
    inventory.instances.map((item) => item.id),
    ["A", "B"],
  );
  assert.equal(inventory.defaultInstanceId, "A");
  assert.deepEqual(inventory.effectiveEnvSources, {});
  assert.deepEqual(requests, [
    "POST /v1/browser-calls",
    "GET /v1/browser-calls/current",
    "DELETE /v1/browser-calls",
  ]);
  assert.equal(grants.size, 0);

  state.turnId = "parallel";
  const list = async (browserInstance) => {
    const result = await call("list_pages", { browserInstance });
    assert.equal(result.outcome.kind, "success", JSON.stringify(result.display));
    return JSON.parse(result.raw.content[0].text).pages.map((page) => page.pageId);
  };
  assert.deepEqual(await Promise.all([list("A"), list("B")]), [["tab-A"], ["tab-B"]]);
  state.turnId = "continue";
  assert.deepEqual(await list("A"), ["tab-A"]);
  assert.equal(grants.size, 0);

  for (state.turnId of ["revoked", "mismatch"]) {
    const failed = await call("list_pages", { browserInstance: "A" });
    assert.equal(failed.outcome.kind, "tool_failed");
    assert.equal(grants.size, 0);
  }
  assert.equal(requests.filter((path) => path === "GET /v1/tabs").length, 3);
  state.turnId = "denied";
  const before = requests.length;
  const denied = await call("browser_status", {});
  assert.equal(denied.outcome.kind, "tool_failed");
  assert.equal(JSON.parse(denied.raw.content[0].text).code, "DESKTOP_BRIDGE_UNAVAILABLE");
  assert.deepEqual(requests.slice(before), ["POST /v1/browser-calls"]);
  assert.ok(!requests.some((path) => path.includes("/json/")));

  // Positive control: the same process uses external CDP only when explicitly routed.
  state.turnId = "external";
  const external = await call("browser_status", {});
  assert.equal(external.outcome.kind, "success", JSON.stringify(external.display));
  assert.equal(JSON.parse(external.raw.content[0].text).mode, "existing-session");
  assert.ok(requests.includes("GET /json/list"));
});

for (const decision of ["reject", "cancel", "approve"]) {
  test("MCP cold start requires exactly one Runtime approval: " + decision, async (t) => {
    const controller = new AbortController();
    const prompts = [];
    const { call, tickets, grants, creations, requests } = await desktopFixture(t, {
      security: { actionPolicy: "confirm" },
      requestApproval: async (prompt) => {
        prompts.push(prompt);
        assert.equal(grants.size, 0);
        assert.deepEqual(creations, []);
        if (decision === "cancel") controller.abort();
        return { approved: decision !== "reject" };
      },
    });
    const result = await call("zhipin_read_messages", { browserInstance: "A" }, controller.signal);
    assert.equal(prompts.length, 1, JSON.stringify(result.display));
    assert.equal(prompts[0].reason, "tool_requested_confirmation");
    assert.deepEqual(prompts[0].input, { browserInstance: "A" });
    assert.doesNotMatch(
      JSON.stringify(result.model),
      /retryInput|approvalRequest|browserActionApproval|[0-9a-f]{8}-[0-9a-f]{4}-/i,
    );
    const approved = decision === "approve";
    assert.equal(tickets.length, approved ? 2 : 1);
    assert.equal(new Set(tickets).size, tickets.length);
    assert.equal(grants.size, 0);
    assert.deepEqual(creations, approved ? [tickets[1]] : []);
    assert.equal(requests.filter((req) => req === "POST /v1/tabs").length, creations.length);
    assert.equal(
      result.outcome.kind,
      { reject: "user_rejected", cancel: "cancelled", approve: "tool_failed" }[decision],
    );
  });
}

test("Runtime batch admits independent browser instances and diagnostics while A is busy", async (t) => {
  const { coordinator, toolId, requests } = await desktopFixture(t);
  const operate = (browserInstance, pageId) => ({
    browserInstance,
    pageId,
    goal: "inspect",
    allowedOrigins: ["https://example.org"],
  });
  const batch = [
    ["A1", toolId("browser_operate"), operate("A", "shared-tab")],
    ["A2", toolId("browser_operate"), operate("A", "other-tab")],
    ["B", toolId("browser_operate"), operate("B", "shared-tab")],
    ["status", toolId("browser_status"), {}],
    ["list", toolId("list_pages"), {}],
  ];
  coordinator.startBatch("parallel");
  for (const args of batch) await coordinator.prepare(...args);
  coordinator.sealBatch("parallel");
  const started = [];
  const release = Promise.withResolvers();
  // Keep each admitted operation in its critical section without executing a live page action.
  const pending = batch.map(([id, tool, input]) =>
    coordinator.execute(id, tool, input, undefined, async () => {
      started.push(id);
      await release.promise;
      return successfulToolResult(id);
    }),
  );
  await setImmediate();
  const firstWave = started.slice().sort();
  release.resolve();
  const results = await Promise.all(pending);
  for (const result of results) {
    assert.equal(result.outcome.kind, "success", JSON.stringify(result.display));
  }
  assert.deepEqual(firstWave, ["A1", "B", "list", "status"]);
  assert.equal(started.at(-1), "A2");
  assert.deepEqual(requests, []);
});

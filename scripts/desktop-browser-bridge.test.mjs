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
  desktopBrowserCallRequestSchema,
  desktopBrowserToolCapabilitySchema,
} from "../packages/protocol/src/index.ts";
import { rollConfigSchema } from "../packages/core/src/config/schema.ts";
import { CoreAgentHost } from "../packages/core/src/runtime-host/agent-host.ts";
import { BrowserRuntimeConfigSchema, DesktopBridgeAdapter } from "../packages/browser/src/index.ts";
import { buildAgentToolset } from "../packages/runtime/src/tool-bridge/build-tools.ts";
import { successfulToolResult } from "../packages/runtime/src/tool-bridge/normalize-result.ts";
import { ToolExecutionCoordinator } from "../packages/runtime/src/tool-bridge/tool-execution-coordinator.ts";
import { createContext, registerTool } from "../packages/sdk/src/define-agent.ts";
import { initRuntime, shutdownRuntime } from "../agents/browser-use/src/runtime-holder.ts";
import { resetBrowserActionApprovalsForTests } from "../agents/browser-use/src/browser-action-approval.ts";
import { setRecruitmentEventPostDepsForTests } from "../agents/browser-use/src/recruitment-events/client.ts";
import {
  recordZhipinMessageReceivedEvents,
  recordZhipinMessageSentEvent,
  recordZhipinCandidateContactedEvent,
  recordZhipinWechatRequestedEvent,
} from "../agents/browser-use/src/recruitment-events/zhipin-events.ts";
import {
  getActiveDesktopBrowserRequest,
  resetDesktopBrowserSessionsForTests,
} from "../agents/browser-use/src/desktop-browser-session.ts";
import { browserOperate } from "../agents/browser-use/src/tools/browser-operate.ts";
import {
  setZhipinReadMessagesDepsForTests,
  zhipinReadMessages,
} from "../agents/browser-use/src/tools/zhipin-read-messages.ts";
import {
  setZhipinGetCandidateInfoDepsForTests,
  zhipinGetCandidateInfo,
} from "../agents/browser-use/src/tools/zhipin-get-candidate-info.ts";
import { browserSnapshot } from "../agents/browser-use/src/tools/browser-snapshot.ts";
import { browserStop } from "../agents/browser-use/src/tools/browser-stop.ts";
import { browserStatus } from "../agents/browser-use/src/tools/browser-status.ts";
import { withBrowserInstanceInput } from "../agents/browser-use/src/tools/browser-instance-input.ts";
import { listPages } from "../agents/browser-use/src/tools/list-pages.ts";
import { openPlatform } from "../agents/browser-use/src/tools/open-platform.ts";
import { selectPage } from "../agents/browser-use/src/tools/select-page.ts";
import { attachBrowserSession } from "../agents/browser-use/src/tools/attach-browser-session.ts";
import { yupaoReadMessages } from "../agents/browser-use/src/tools/yupao-read-messages.ts";
import { yupaoSendReply } from "../agents/browser-use/src/tools/yupao-send-reply.ts";

// Use the SDK's own MCP dependency without coupling the Runtime to the Agent.
const sdkRequire = createRequire(new URL("../packages/sdk/package.json", import.meta.url));
const { Client } = sdkRequire("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = sdkRequire("@modelcontextprotocol/sdk/inMemory.js");
const { McpServer } = sdkRequire("@modelcontextprotocol/sdk/server/mcp.js");

async function desktopFixture(
  t,
  { security, requestApproval, tracking, zhipinTools = [zhipinReadMessages], extraTools = [] } = {},
) {
  t.after(resetBrowserActionApprovalsForTests);
  t.after(resetDesktopBrowserSessionsForTests);
  const tickets = [];
  const creations = [];
  const runtimeToken = "runtime-secret";
  const grants = new Map();
  const requests = [];
  const authorizations = [];
  const bridge = createServer(async (req, res) => {
    const path = req.method + " " + req.url;
    const bearer = req.headers.authorization;
    const turn = req.headers["x-roll-turn-id"];
    if (tracking && path === "POST /api/v1/recruitment-events") {
      if (bearer !== "Bearer test-events") return send({}, 401);
      const { events } = await json(req);
      tracking.events.push(...events);
      await tracking.beforeResponse?.(events[0]);
      return send({});
    }
    requests.push(path);
    function send(body, status = 200) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    }

    // An external CDP endpoint is available. Its requests are observable even on fallback.
    if (req.url === "/json/list") return send([]);
    if (req.url === "/json/version") return send({});
    const thread = req.headers["x-roll-thread-id"];
    if ((thread !== "T" && thread !== "external-thread") || !turn) return send({}, 401);
    if (path === "POST /v1/browser-calls") {
      if (bearer !== "Bearer " + runtimeToken || turn === "denied") return send({}, 401);
      const parsed = desktopBrowserCallRequestSchema.safeParse(await json(req));
      if (!parsed.success) return send({}, 400);
      authorizations.push(parsed.data);
      const { tool, browserInstance, capability } = parsed.data;
      if (thread === "external-thread" || turn === "external") return send({ mode: "external" });
      if (!capability?.supported) return send({ error: { code: "FORBIDDEN" } }, 403);
      const authToken = "roll-call-v1." + randomUUID();
      tickets.push("Bearer " + authToken);
      grants.set("Bearer " + authToken, { tool, turn, browserInstance, capability, reads: 0 });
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
      if (grant.capability.target === "status") {
        return send({
          kind: "status",
          scopeId: "host-scope",
          tool,
          instances: [{ id: "A", platform: "zhipin" }, { id: "B" }],
          defaultInstanceId: "A",
        });
      }
      const instanceId = browserInstance === "alias-A" ? "A" : (browserInstance ?? "A");
      if (tracking?.revokeQueued && ++grant.reads > 1) {
        return send({ error: { code: "TAB_REVOKED" } }, 403);
      }
      return send({
        kind: "instance",
        scopeId: "host-scope",
        tool,
        browserInstance: turn === "mismatch" ? "B" : browserInstance,
        instanceId,
        resourceId: "partition-" + instanceId,
        bindingId: "task-" + instanceId,
        ...(grant.capability.platforms?.includes("zhipin")
          ? {
              platform: "zhipin",
              allowInitialNavigation: !tracking || tracking.coldStart,
              trackingAgentId: tracking?.ids[instanceId],
            }
          : {}),
      });
    }
    if (tool === "zhipin_read_messages") {
      if (path === "GET /v1/tabs") {
        return send({
          tabs: tracking?.pageReady
            ? [{ tabId: "bound", boundPrimary: true, url: "https://www.zhipin.com/web/chat/index" }]
            : [],
        });
      }
      if (path === "POST /v1/tabs") {
        creations.push(bearer);
        if (tracking) {
          return send({ tabId: "created", boundPrimary: true, url: (await json(req)).url });
        }
        return send({}, 403); // Stop after observing navigation, before any real CDP.
      }
    }
    if (path === "GET /v1/tabs" && grant.capability.pageAccess === "inspect") {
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
    ...zhipinTools,
  ]) {
    registerTool(server, withBrowserInstanceInput(tool), ctx);
  }
  for (const tool of extraTools) registerTool(server, tool, ctx);
  const client = new Client({ name: "roll-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  // Only substitute the connection. Core discovers and normalizes the real MCP tool list.
  const host = new CoreAgentHost({
    config: rollConfigSchema.parse({
      llm: { defaultProvider: "mock", defaultModel: "mock", providers: {} },
      ask: {},
      agents: { dataDir: import.meta.dirname },
    }),
    agents: [
      {
        skill: { name: agentName, description: agentName, metadata: {} },
        transport: { type: "streamable-http", url: bridgeUrl },
        runtime: { ownership: "external-managed" },
        installPath: import.meta.dirname,
        registeredAt: new Date().toISOString(),
        status: "idle",
      },
    ],
    skillLibrary: null,
    acquireAgentUsage: async () => undefined,
    clientManager: {
      connectScoped: async () => ({
        client,
        commit() {},
        async rollback() {},
        async release() {},
        setSampling() {},
      }),
    },
  });
  t.after(() => host.dispose());
  const discovery = t.mock.method(client, "listTools");
  const { sources } = await host.prepare({ model: {}, signal: new AbortController().signal });
  assert.equal(sources.length, 1);
  assert.equal(discovery.mock.callCount(), 1);
  const { tools } = await discovery.mock.calls[0].result;
  function bindThread(threadId, state) {
    const coordinator = new ToolExecutionCoordinator();
    const built = buildAgentToolset(sources, {
      coordinator,
      requestApproval: requestApproval ?? (async () => assert.fail("unexpected approval")),
      resolveDesktopBrowserContext: async () => ({
        bridgeUrl,
        authToken: runtimeToken,
        threadId,
        turnId: state.turnId,
      }),
    });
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
    return { call, coordinator, toolId };
  }
  const state = { turnId: "discovery" };
  return {
    state,
    ...bindThread("T", state),
    bindThread,
    requests,
    authorizations,
    grants,
    tickets,
    creations,
    client,
    tools,
    bridgeUrl,
    runtimeToken,
  };
}

test("Runtime → MCP → browser-use keeps Desktop calls scoped and revokes each ticket", async (t) => {
  const { state, call, requests, grants, client, tools, authorizations, bridgeUrl, runtimeToken } =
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
    _meta: {
      "roll/desktopBrowser": { bridgeUrl, authToken: runtimeToken, threadId: "T", turnId: "turn" },
    },
  });
  assert.equal(malformed.isError, true);
  assert.equal(JSON.parse(malformed.content[0].text).code, "DESKTOP_BRIDGE_UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(malformed), /runtime-secret/);
  assert.deepEqual(requests, []);

  const status = await call("browser_status", {});
  assert.deepEqual(authorizations[0], {
    tool: "browser_status",
    capability: listed.browser_status._meta[capability],
  });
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
  for (const request of authorizations.slice(1)) {
    assert.deepEqual(request.capability, listed.list_pages._meta[capability]);
  }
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

test("Runtime rejects a missing required platform before Desktop authorization or MCP dispatch", async (t) => {
  const { call, client, requests } = await desktopFixture(t, {
    extraTools: [withBrowserInstanceInput(openPlatform), withBrowserInstanceInput(selectPage)],
  });
  const spy = t.mock.method(client, "callTool");
  assert.equal((await call("open_platform", {})).outcome.kind, "invalid_input");
  assert.equal((await call("select_page", { pageId: "tab-A" })).outcome.kind, "invalid_input");
  assert.deepEqual(requests, []);
  assert.equal(spy.mock.callCount(), 0);
});

test("Desktop rejects unsupported or undeclared tools before MCP without hiding external tools", async (t) => {
  const { call, bindThread, client, authorizations, requests, tickets } = await desktopFixture(t, {
    extraTools: [
      withBrowserInstanceInput(attachBrowserSession),
      withBrowserInstanceInput(yupaoReadMessages),
      withBrowserInstanceInput(yupaoSendReply),
      { ...browserStatus, name: "legacy_status" },
    ],
  });
  const spy = t.mock.method(client, "callTool");
  const attempts = [
    ["browser_stop", { browserInstance: "missing" }],
    ["attach_browser_session", {}],
    ["yupao_read_messages", {}],
    ["yupao_send_reply", { conversationId: "fixture", message: "fixture" }],
    ["legacy_status", {}],
  ];
  for (const [tool, input] of attempts) {
    const result = await call(tool, input);
    assert.equal(result.outcome.kind, "tool_failed");
    assert.equal(JSON.parse(result.raw.content[0].text).code, "FORBIDDEN");
    assert.deepEqual(authorizations.at(-1), {
      tool,
      ...(input.browserInstance ? { browserInstance: input.browserInstance } : {}),
      ...(tool === "legacy_status" ? {} : { capability: { supported: false } }),
    });
  }
  assert.equal(spy.mock.callCount(), 0);
  assert.deepEqual(tickets, []);
  assert.deepEqual(
    requests,
    attempts.map(() => "POST /v1/browser-calls"),
  );

  const external = bindThread("external-thread", { turnId: "discovery" });
  const input = { browserInstance: "missing" };
  const [denied, result] = await Promise.all([
    call("browser_stop", input),
    external.call("browser_stop", input),
  ]);
  assert.equal(JSON.parse(denied.raw.content[0].text).code, "FORBIDDEN");
  assert.equal(spy.mock.callCount(), 1);
  assert.equal(JSON.parse(result.raw.content[0].text).results[0].status, "not_found");
});

for (const decision of ["reject", "cancel", "approve"]) {
  test("MCP cold start requires exactly one Runtime approval: " + decision, async (t) => {
    const controller = new AbortController();
    const prompts = [];
    const { call, tickets, grants, creations, requests, authorizations } = await desktopFixture(t, {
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
    if (approved) assert.deepEqual(authorizations[1], authorizations[0]);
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

// Use a synthetic tool body for deterministic interleaving of four event builders.
// The nativeTools case below keeps the real tools and substitutes only page ports.
async function trackingFixture(t, options = {}) {
  const tracking = {
    posts: [],
    ids: { A: "agent-A", B: "agent-B" },
    events: [],
    async execute(_, { logger }) {
      const position = getActiveDesktopBrowserRequest().grant.instanceId;
      await tracking.beforeAction?.(position);
      const target = {
        conversationId: "conv",
        candidateId: "candidate",
        candidateName: "person",
        candidateDetails: { candidateInfo: { communicationPosition: position } },
      };
      recordZhipinMessageReceivedEvents(
        [{ ...target, name: "person", position, hasUnread: true, unreadCount: 1, preview: "text" }],
        logger,
      );
      recordZhipinMessageSentEvent(
        { ...target, replyId: "reply", message: "hello", unreadCountBeforeReply: 1 },
        logger,
      );
      recordZhipinCandidateContactedEvent(
        { ...target, clicked: true, name: "person", expectedPosition: position },
        logger,
      );
      recordZhipinWechatRequestedEvent(target, logger);
      return { success: true };
    },
  };
  const fixture = await desktopFixture(t, {
    ...options,
    tracking,
    zhipinTools: options.nativeTools
      ? [zhipinReadMessages, zhipinGetCandidateInfo]
      : [{ ...zhipinReadMessages, execute: tracking.execute }],
  });
  setRecruitmentEventPostDepsForTests({
    env: {
      RECRUITMENT_EVENTS_ENABLED: "true",
      RECRUITMENT_EVENTS_API_TOKEN: "test-events",
      RECRUITMENT_EVENTS_DEFAULT_AGENT_ID: "wrong-default",
      RECRUITMENT_EVENTS_API_BASE_URL: fixture.bridgeUrl,
    },
    fetch: (...args) => {
      const request = fetch(...args);
      tracking.posts.push(request);
      return request;
    },
  });
  t.after(() => setRecruitmentEventPostDepsForTests(undefined));
  async function read(browserInstance) {
    const result = await fixture.call(
      "zhipin_read_messages",
      browserInstance ? { browserInstance } : {},
    );
    assert.equal(result.outcome.kind, "success", JSON.stringify(result.display));
    return result;
  }
  async function flush() {
    await Promise.all(tracking.posts.splice(0));
    return tracking.events.splice(0);
  }
  return { ...fixture, read, tracking, flush };
}

function checkEvents(events, ...instances) {
  const expected = instances.flatMap((id) =>
    ["message_received", "message_sent", "candidate_contacted", "wechat_exchanged"].map((type) => [
      id,
      "agent-" + id,
      type,
    ]),
  );
  assert.deepEqual(
    events.map((e) => [e.candidate.position, e.agentId, e.eventType]).sort(),
    expected.sort(),
  );
}

test("the real message and candidate tools attribute received messages and completed WeChat exchanges", async (t) => {
  const { call, flush } = await trackingFixture(t, { nativeTools: true });
  const selected = { conversationId: "conv", candidateId: "person", candidateName: "Test" };
  const deps = {
    createNativeVisualActivitySession: () => ({
      begin() {},
      highlightSelector() {},
      succeed() {},
      fail() {},
    }),
    openNativePagePort: async () => {
      const position = getActiveDesktopBrowserRequest().grant.instanceId;
      return {
        close() {},
        waitForSelector: async () => true,
        readChatCandidates: async () => [
          {
            ...selected,
            name: selected.candidateName,
            position,
            index: 0,
            hasUnread: true,
            unreadCount: 1,
            messagePreview: "hello",
            lastMessageTime: "10:20",
          },
        ],
        isChatSurfaceOpen: async () => true,
        readActiveChatPanel: async () => selected,
        readSelectedChatTarget: async () => selected,
        waitForChatMessages: async () => true,
        readCandidateChatDetails: async () => ({
          candidateInfo: {
            name: selected.candidateName,
            age: "",
            experience: "",
            education: "",
            communicationPosition: position,
            expectedJobText: position,
            expectedSalary: "",
            tags: [],
          },
          messages: [
            {
              index: 0,
              sender: "system",
              messageType: "wechat-exchange",
              content: "已交换微信",
              time: "10:21",
            },
          ],
        }),
      };
    },
  };
  for (const setDeps of [
    setZhipinReadMessagesDepsForTests,
    setZhipinGetCandidateInfoDepsForTests,
  ]) {
    setDeps(deps);
    t.after(() => setDeps(undefined));
  }
  const results = await Promise.all([
    call("zhipin_read_messages", { browserInstance: "alias-A" }),
    call("zhipin_get_candidate_info", { browserInstance: "B" }),
  ]);
  for (const result of results) {
    assert.equal(result.outcome.kind, "success", JSON.stringify(result.display));
  }
  const events = await flush();
  assert.deepEqual(
    events
      .map((e) => [e.candidate.position, e.agentId, e.eventType, e.details?.exchangeType])
      .sort(),
    [
      ["A", "agent-A", "message_received", undefined],
      ["B", "agent-B", "wechat_exchanged", "completed"],
    ],
  );
});

test(
  "one MCP connection attributes serial, aliased, default and overlapping events to their authorized instances",
  { timeout: 10000 },
  async (t) => {
    const { read, call, tracking, flush, tools } = await trackingFixture(t);
    assert.doesNotMatch(JSON.stringify(tools), /trackingAgentId/);
    assert.doesNotMatch(
      JSON.stringify(await call("browser_status", {})),
      /agent-A|agent-B|trackingAgentId/,
    );
    for (const instance of ["A", "B", "A", "alias-A", undefined]) {
      await read(instance);
      checkEvents(await flush(), instance === "B" ? "B" : "A");
    }
    const first = Promise.withResolvers();
    const release = Promise.withResolvers();
    tracking.beforeAction = async (id) => {
      if (id === "A") {
        first.resolve();
        await release.promise;
      }
    };
    // B acts first, but keep its HTTP replies pending while A finishes reporting.
    const delayed = Promise.withResolvers();
    t.after(() => delayed.resolve());
    tracking.beforeResponse = (event) =>
      event.candidate.position === "B" ? delayed.promise : undefined;
    const a = read("A");
    await first.promise;
    await read("B");
    const bPosts = tracking.posts.length;
    release.resolve();
    await a;
    await Promise.all(tracking.posts.slice(bPosts));
    delayed.resolve();
    const events = await flush();
    checkEvents(events, "A", "B");
    const sent = events.filter((e) => e.eventType === "message_sent");
    assert.equal(sent[0].idempotencyKey, sent[1].idempotencyKey);
  },
);

test("forged, missing and malformed tracking mappings never fall back to the worker identity", async (t) => {
  const { read, call, tracking, flush } = await trackingFixture(t);
  const forged = await call("zhipin_read_messages", {
    browserInstance: "A",
    trackingAgentId: "agent-B",
  });
  assert.equal(forged.outcome.kind, "success");
  checkEvents(await flush(), "A");
  delete tracking.ids.A;
  await read("A");
  const action = t.mock.fn();
  tracking.beforeAction = action;
  for (const badId of ["  ", " agent-A", "agent-A ", "a".repeat(51), 42]) {
    tracking.ids.A = badId;
    const invalid = await call("zhipin_read_messages", { browserInstance: "A" });
    assert.equal(invalid.outcome.kind, "tool_failed");
  }
  assert.equal(action.mock.callCount(), 0);
  assert.deepEqual(await flush(), []);
});

test("a queued alias cannot post after its grant is revoked", { timeout: 10000 }, async (t) => {
  const { read, call, tracking, flush } = await trackingFixture(t);
  tracking.revokeQueued = true;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  tracking.beforeAction = async () => {
    entered.resolve();
    await release.promise;
  };
  const first = read("A");
  await entered.promise;
  // Observe actual grant resolution, then yield until the alias has queued on A's lock.
  const resolved = Promise.withResolvers();
  const original = DesktopBridgeAdapter.prototype.resolveCallGrant;
  t.mock.method(DesktopBridgeAdapter.prototype, "resolveCallGrant", async function (...args) {
    const grant = await original.apply(this, args);
    resolved.resolve();
    return grant;
  });
  const alias = call("zhipin_read_messages", { browserInstance: "alias-A" });
  await resolved.promise;
  await setImmediate();
  release.resolve();
  await first;
  const rejected = await alias;
  assert.match(JSON.stringify(rejected.raw), /TAB_REVOKED/);
  checkEvents(await flush(), "A");
});

test(
  "initial navigation resumes with a fresh ticket after another instance acts during approval",
  { timeout: 10000 },
  async (t) => {
    const { read, tracking, flush, tickets, grants } = await trackingFixture(t, {
      security: { actionPolicy: "confirm" },
      requestApproval: async () => {
        assert.equal(grants.size, 0);
        assert.deepEqual(tracking.events, []);
        tracking.coldStart = false;
        await read("A");
        checkEvents(await flush(), "A");
        tracking.coldStart = true;
        return { approved: true };
      },
    });
    tracking.coldStart = true;
    await read("B");
    assert.equal(new Set(tickets).size, 3);
    checkEvents(await flush(), "B");
  },
);

for (const pageState of ["cold", "navigation disabled", "page already open"]) {
  test(`approval stops when the tracking identity changes (${pageState})`, async (t) => {
    const { call, tracking, flush, creations, tickets } = await trackingFixture(t, {
      security: { actionPolicy: "confirm" },
      requestApproval: async () => {
        tracking.ids.B = "agent-A";
        tracking.coldStart = pageState !== "navigation disabled";
        tracking.pageReady = pageState === "page already open";
        return { approved: true };
      },
    });
    tracking.coldStart = true;
    const action = t.mock.fn();
    tracking.beforeAction = action;
    const resumed = await call("zhipin_read_messages", { browserInstance: "B" });
    assert.equal(tickets.length, 2);
    assert.equal(resumed.outcome.kind, "tool_failed", JSON.stringify(resumed.display));
    assert.equal(action.mock.callCount(), 0);
    assert.deepEqual(creations, []);
    assert.deepEqual(await flush(), []);
  });
}

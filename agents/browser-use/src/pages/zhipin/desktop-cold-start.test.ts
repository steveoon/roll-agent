import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";
import { BrowserSecurityConfigSchema, DesktopBridgeAdapter } from "@roll-agent/browser";
import { StructuredToolError, createAgentLogger, type AgentContext } from "@roll-agent/sdk";
import { resetBrowserActionApprovalsForTests } from "../../browser-action-approval.ts";
import { resetDesktopBrowserSessionsForTests } from "../../desktop-browser-session.ts";
import { setRuntimeStateForTests } from "../../runtime-holder.ts";
import { withBrowserInstanceInput } from "../../tools/browser-instance-input.ts";
import { zhipinOpenChatPage } from "../../tools/zhipin-open-chat-page.ts";
import { zhipinSendPreparedReply } from "../../tools/zhipin-send-prepared-reply.ts";
import { zhipinReadMessages } from "../../tools/zhipin-read-messages.ts";
import { ZHIPIN_CHAT_URL } from "./chat-navigation.ts";

afterEach(() => {
  setRuntimeStateForTests({});
  resetBrowserActionApprovalsForTests();
  resetDesktopBrowserSessionsForTests();
});

function fixture(t: TestContext, security: unknown = {}) {
  const desktopBrowser = {
    bridgeUrl: "http://127.0.0.1:9000",
    authToken: "roll-call-v1.test",
    threadId: "thread",
    turnId: "turn",
  };
  const ctx: AgentContext = {
    hostContext: { desktopBrowser },
    logger: createAgentLogger("test", "error"),
    llm: { generateText: async () => "" },
  };
  setRuntimeStateForTests({
    runtime: new DesktopBridgeAdapter({
      ...desktopBrowser,
      security: BrowserSecurityConfigSchema.parse(security),
    }),
  });
  const grant = {
    kind: "instance",
    tool: zhipinReadMessages.name,
    platform: "zhipin",
    scopeId: "host",
    instanceId: "A",
    browserInstance: "A",
    resourceId: "partition-A",
    bindingId: "task-A",
    allowInitialNavigation: true,
  };
  const opened: unknown[] = [];
  const state = { listing: { tabs: [] } as unknown, boundPrimary: true, calls: 0 };
  t.mock.method(globalThis, "fetch", async (url: URL | string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/v1/browser-calls/current") return Response.json(grant);
    assert.equal(path, "/v1/tabs");
    if (init.method === "GET") return Response.json(state.listing);
    assert.equal(init.method, "POST");
    assert.equal(typeof init.body, "string");
    opened.push(JSON.parse(String(init.body)));
    return Response.json({ tabId: "A1", boundPrimary: state.boundPrimary, url: ZHIPIN_CHAT_URL });
  });
  // Exercise the production selection and admission path, without connecting a live page.
  const tool = withBrowserInstanceInput({
    ...zhipinReadMessages,
    execute: async () => {
      state.calls++;
    },
  });
  const read = async (id?: string) => {
    const input = tool.input.parse({
      browserInstance: grant.browserInstance,
      ...(id && { browserActionApproval: { id } }),
    });
    await tool.execute(input as never, ctx);
  };
  return { grant, opened, state, read, ctx };
}

function hasCode(code: string) {
  return (error: unknown) => error instanceof StructuredToolError && error.payload.code === code;
}

for (const security of [{ domainAllowlist: ["example.org"] }, { actionPolicy: "deny" }]) {
  test(`Desktop cold start blocks navigation for ${JSON.stringify(security)}`, async (t) => {
    const { read, state, opened } = fixture(t, security);
    await assert.rejects(read(), hasCode("action_denied"));
    assert.deepEqual(opened, []);
    assert.equal(state.calls, 0);
  });
}

async function requestNavigationApproval(read: ReturnType<typeof fixture>["read"]) {
  let id: string | undefined;
  await assert.rejects(read(), (error) => {
    assert.ok(error instanceof StructuredToolError);
    assert.equal(error.payload.code, "needs_confirmation");
    assert.equal(error.payload.details?.["executionState"], "not_executed");
    const request = error.payload.details?.["approvalRequest"];
    assert.ok(
      request && typeof request === "object" && "id" in request && typeof request.id === "string",
    );
    id = request.id;
    return true;
  });
  assert.ok(id);
  return id;
}

test("Desktop cold start consumes a single navigation approval before entering the page tool", async (t) => {
  const { read, state, opened, grant } = fixture(t, { actionPolicy: "confirm" });
  const id = await requestNavigationApproval(read);
  assert.equal(state.calls, 0);
  assert.deepEqual(opened, []);
  grant.scopeId = "other-host";
  await assert.rejects(read(id), hasCode("needs_confirmation"));
  assert.deepEqual(opened, []);
  grant.scopeId = "host";
  await read(id);
  assert.deepEqual(opened, [{ url: ZHIPIN_CHAT_URL }]);
  assert.equal(state.calls, 1);
  // A subsequent cold session cannot spend the same approval again.
  resetDesktopBrowserSessionsForTests();
  await assert.rejects(read(id), hasCode("needs_confirmation"));
  assert.equal(opened.length, 1);
});

for (const pageOpened of [false, true]) {
  test(`a stale navigation approval cannot be retried after ${pageOpened ? "page creation" : "permission withdrawal"}`, async (t) => {
    const { read, state, opened, grant } = fixture(t, { actionPolicy: "confirm" });
    const id = await requestNavigationApproval(read);
    if (pageOpened) {
      state.listing = { tabs: [{ tabId: "A1", url: ZHIPIN_CHAT_URL, boundPrimary: true }] };
    } else {
      grant.allowInitialNavigation = false;
    }
    await assert.rejects(read(id), hasCode("needs_confirmation"));
    grant.allowInitialNavigation = true;
    state.listing = { tabs: [] };
    resetDesktopBrowserSessionsForTests();
    await assert.rejects(read(id), hasCode("needs_confirmation"));
    assert.deepEqual(opened, []);
    assert.equal(state.calls, 0);
  });
}

test("existing pages and missing creation grants never trigger implicit navigation", async (t) => {
  const { grant, opened, read, state } = fixture(t);
  grant.allowInitialNavigation = false;
  await read();
  grant.allowInitialNavigation = true;
  state.listing = { tabs: [{ tabId: "A1", url: "https://www.zhipin.com", boundPrimary: true }] };
  await read();
  state.listing = { tabs: [], boundPrimaryTabId: null };
  await assert.rejects(read(), hasCode("BOUND_PRIMARY_TAB_CLOSED"));
  assert.deepEqual(opened, []);
});

test("revoked pages cannot be replaced and an unbound creation aborts the tool", async (t) => {
  const { opened, read, state } = fixture(t);
  state.listing = { tabs: [], revokedTabIds: ["lost"] };
  await assert.rejects(read(), hasCode("TAB_REVOKED"));
  assert.deepEqual(opened, []);
  resetDesktopBrowserSessionsForTests();
  state.listing = { tabs: [] };
  state.boundPrimary = false;
  await assert.rejects(read(), hasCode("DESKTOP_BRIDGE_UNAVAILABLE"));
  assert.equal(opened.length, 1);
  assert.equal(state.calls, 0);
});

test("reload and prepared reply require the existing target, even with a creation grant", async (t) => {
  const { grant, ctx, opened } = fixture(t);
  for (const [definition, args] of [
    [zhipinOpenChatPage, { forceReload: true }],
    [zhipinSendPreparedReply, { preparedReplyId: "prior-draft" }],
  ] as const) {
    grant.tool = definition.name;
    const tool = withBrowserInstanceInput({ ...definition, execute: async () => {} });
    const input = tool.input.parse({ browserInstance: "A", ...args });
    await tool.execute(input as never, ctx);
  }
  assert.deepEqual(opened, []);
});

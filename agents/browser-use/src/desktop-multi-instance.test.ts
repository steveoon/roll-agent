import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  createAgentLogger,
  defineTool,
  StructuredToolError,
  type AgentContext,
} from "@roll-agent/sdk";
import { z } from "zod";
import { browserElementRefStore } from "./element-ref-store.ts";
import {
  resetDesktopBrowserSessionsForTests,
  getActiveDesktopBrowserRequest,
} from "./desktop-browser-session.ts";
import { withBrowserInstanceInput } from "./tools/browser-instance-input.ts";
import { resolveNativePageForBrowserTool } from "./tools/browser-native-page.ts";
import { browserSnapshot } from "./tools/browser-snapshot.ts";
import { browserStatus } from "./tools/browser-status.ts";
import { listPages } from "./tools/list-pages.ts";
import { clickRef } from "./tools/click-ref.ts";
import { zhipinDiagnoseBrowserState } from "./tools/zhipin-diagnose-browser-state.ts";

afterEach(resetDesktopBrowserSessionsForTests);

function context(token: string, threadId = "T"): AgentContext {
  return {
    hostContext: {
      desktopBrowser: {
        bridgeUrl: "http://127.0.0.1:12345",
        authToken: "roll-call-v1." + token,
        threadId,
        turnId: token,
      },
    },
    logger: createAgentLogger("test", "error"),
    llm: { generateText: async () => "" },
  };
}

function fixture(t: TestContext) {
  const grants = new Map<string, Record<string, unknown>>();
  const revoked = new Set<string>();
  const seen: string[] = [];
  const tabs = new Map<string, string>();
  t.mock.method(globalThis, "fetch", async (address: string, init: RequestInit) => {
    const url = new URL(address);
    const token = new Headers(init.headers)
      .get("Authorization")
      ?.slice("Bearer roll-call-v1.".length);
    assert.ok(token);
    seen.push(token);
    const grant = grants.get(token);
    if (!grant || revoked.has(token)) {
      return Response.json({ error: { code: "TAB_REVOKED" } }, { status: 403 });
    }
    if (url.pathname === "/v1/browser-calls/current") return Response.json(grant);
    assert.equal(url.pathname, "/v1/tabs");
    const primary = tabs.get(token) ?? "original";
    return Response.json({
      boundPrimaryTabId: primary,
      tabs: ["foreground", primary].map((tabId) => ({
        tabId,
        title: "same",
        url: "https://example.org/",
        active: tabId === "foreground",
      })),
    });
  });
  function issue(token: string, instance: string, extra: Record<string, unknown> = {}) {
    grants.set(token, {
      kind: "instance",
      scopeId: "host-1",
      bindingId: "task",
      tool: "probe",
      instanceId: instance,
      browserInstance: instance,
      resourceId: "partition-" + instance,
      ...extra,
    });
  }
  return { issue, revoked, seen, tabs };
}

function probe(run: () => Promise<void>) {
  const tool = withBrowserInstanceInput(
    defineTool({
      name: "probe",
      description: "probe",
      input: z.strictObject({}),
      output: z.object({}),
      execute: async (input) => {
        assert.deepEqual(input, {});
        await run();
        return {};
      },
    }),
  );
  return (token: string, browserInstance: string, thread?: string) =>
    tool.execute({ browserInstance } as never, context(token, thread));
}

function isCode(code: string) {
  return (error: unknown) => error instanceof StructuredToolError && error.payload.code === code;
}

test("direct and registered status calls resolve one grant each without accessing tabs or an external pool", async (t) => {
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(new URL(url).pathname);
    return Response.json({
      kind: "status",
      tool: "browser_status",
      scopeId: "host",
      instances: [],
    });
  });
  const direct = await browserStatus.execute({}, context("direct"));
  const registered = await withBrowserInstanceInput(browserStatus).execute(
    {} as never,
    context("registered"),
  );
  assert.deepEqual(registered, direct);
  assert.deepEqual(direct.instances, []);
  assert.deepEqual(requests, ["/v1/browser-calls/current", "/v1/browser-calls/current"]);
});

test("A → B → A restores the original binding and refs, including identical page and thread ids", async (t) => {
  const { issue, tabs } = fixture(t);
  const previous: (string | undefined)[] = [];
  const invoke = probe(async () => {
    const active = getActiveDesktopBrowserRequest();
    assert.ok(active);
    const page = await resolveNativePageForBrowserTool({
      ctxManager: active.contextManager,
      runtime: active.adapter,
    });
    assert.equal(page.targetId, "original");
    assert.equal(active.grant.kind, "instance");
    const turn = active.hostContext.turnId;
    previous.push(browserElementRefStore.getRef(page.targetId, "@e1")?.name);
    browserElementRefStore.saveSnapshot(page.targetId, {
      browserInstance: active.grant.instanceId,
      pageId: page.targetId,
      snapshotId: turn,
      documentId: "doc",
      nodes: [],
      refs: [{ ref: "@e1", role: "button", name: turn, nth: 0, disabled: false }],
      nodeCount: 1,
      maxNodes: 10,
      truncated: false,
      interactiveOnly: true,
    });
  });
  issue("a1", "a");
  issue("b1", "b");
  issue("other", "a", { scopeId: "host-2" });
  issue("a2", "a");
  await invoke("a1", "a");
  await invoke("b1", "b");
  await invoke("other", "a");
  await invoke("a2", "a");
  assert.deepEqual(previous, [undefined, undefined, undefined, "a1"]);
  assert.equal(browserElementRefStore.getRef("original", "@e1"), undefined);
  tabs.set("a2", "replacement");
  await assert.rejects(invoke("a2", "a"), isCode("BOUND_PRIMARY_TAB_CLOSED"));
});

test(
  "independent resources enter concurrently, an alias in another conversation queues and rechecks its grant",
  { timeout: 5000 },
  async (t) => {
    const { issue, revoked, seen } = fixture(t);
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const actions: string[] = [];
    const invoke = probe(async () => {
      const turn = getActiveDesktopBrowserRequest()?.hostContext.turnId ?? "";
      actions.push(turn);
      if (turn === "first") {
        entered.resolve();
        await release.promise;
      }
    });
    issue("first", "a");
    issue("queued", "a", { browserInstance: "alias" });
    issue("free", "b");
    const first = invoke("first", "a");
    await entered.promise;
    const queued = invoke("queued", "alias", "other-thread");
    await invoke("free", "b");
    await setImmediate();
    assert.deepEqual(actions, ["first", "free"]);
    assert.ok(seen.includes("queued"));
    revoked.add("queued");
    release.resolve();
    await first;
    await assert.rejects(queued, isCode("TAB_REVOKED"));
    assert.deepEqual(actions, ["first", "free"]);
    assert.equal(seen.filter((token) => token === "queued").length, 2);
  },
);

test("list_pages filters the ordinary instance without requesting a recruiting instance", async (t) => {
  const { issue, seen } = fixture(t);
  issue("filtered-web", "web", { tool: "list_pages", browserInstance: undefined });
  const tool = withBrowserInstanceInput(listPages);
  const result = await tool.execute({ platform: "zhipin" } as never, context("filtered-web"));
  assert.deepEqual(result, { pages: [] });
  assert.deepEqual(seen, ["filtered-web", "filtered-web"]);
});

test("rejects implicit recruitment selection, mismatched phases, unscoped refs and legacy target switches before page access", async (t) => {
  const { issue, seen } = fixture(t);
  const invoke = async (
    tool: Parameters<typeof withBrowserInstanceInput>[0],
    args: unknown,
    token: string,
  ) => await withBrowserInstanceInput(tool).execute(args as never, context(token));
  issue("ordinary", "a", {
    tool: "browser_snapshot",
    platform: "zhipin",
    browserInstance: undefined,
  });
  await assert.rejects(invoke(browserSnapshot, {}, "ordinary"), isCode("FORBIDDEN"));
  issue("filtered", "a", { tool: "list_pages", platform: "zhipin", browserInstance: undefined });
  await assert.rejects(invoke(listPages, { platform: "zhipin" }, "filtered"), isCode("FORBIDDEN"));
  issue("diagnose", "a", {
    tool: "zhipin_diagnose_browser_state",
    platform: "zhipin",
    phase: "native",
  });
  await assert.rejects(
    invoke(
      zhipinDiagnoseBrowserState,
      { browserInstance: "a", phase: "native-page-bring-front" },
      "diagnose",
    ),
    isCode("FORBIDDEN"),
  );
  issue("ref", "a", { tool: "click_ref" });
  await assert.rejects(
    invoke(clickRef, { browserInstance: "a", ref: "@e1" }, "ref"),
    isCode("needs_input"),
  );
  const legacy = context("legacy").hostContext?.desktopBrowser;
  assert.ok(legacy);
  await assert.rejects(
    withBrowserInstanceInput(browserSnapshot).execute({ browserInstance: "b" } as never, {
      ...context("legacy"),
      hostContext: { desktopBrowser: { ...legacy, authToken: "legacy" } },
    }),
    isCode("UNAUTHORIZED"),
  );
  assert.deepEqual(seen, ["ordinary", "filtered", "diagnose", "ref"]);
});

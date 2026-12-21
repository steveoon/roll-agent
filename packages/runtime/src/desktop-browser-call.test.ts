import assert from "node:assert/strict";
import { test } from "node:test";
import { createDesktopBrowserCall } from "./desktop-browser-call.ts";
import {
  isValidDesktopBrowserBridgeUrl,
  type DesktopBrowserToolMeta,
} from "./desktop-browser-bridge.ts";
import { buildAgentToolset } from "./tool-bridge/build-tools.ts";

const context = {
  bridgeUrl: "http://127.0.0.1:4000",
  authToken: "host-secret",
  threadId: "T1",
  turnId: "turn1",
} as const;

test("a CLI call with no host needs no grant and cannot switch into Desktop during approval", async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    return Response.json({ mode: "external" });
  });
  let configured = false;
  const call = createDesktopBrowserCall("browser_status", () => (configured ? context : undefined));
  await call({}, async (meta) => assert.equal(meta, undefined));
  configured = true;
  await assert.rejects(
    call({}, async () => assert.fail()),
    /changed during approval/,
  );
  assert.equal(attempts, 0);
});

test("bridge bases can include paths but never userinfo, query or hash before endpoint suffixes", async (t) => {
  let fetched = false;
  t.mock.method(globalThis, "fetch", async () => {
    fetched = true;
    return Response.json({ mode: "external" });
  });
  for (const bridgeUrl of ["http://localhost/base/", "https://[::1]:43123/path/to/bridge"]) {
    assert.ok(isValidDesktopBrowserBridgeUrl(bridgeUrl));
  }
  for (const bridgeUrl of [
    "http://name:secret@localhost",
    "http://@localhost",
    "http://localhost?",
    "http://localhost#",
    "http://localhost/path?a=1",
    "http://localhost/path#tab",
    "http://localhost\\foo",
    "http:localhost",
    "https://remote.example",
  ]) {
    assert.equal(isValidDesktopBrowserBridgeUrl(bridgeUrl), false);
    const direct = createDesktopBrowserCall("browser_status", () => ({ ...context, bridgeUrl }));
    await assert.rejects(
      direct({}, async () => assert.fail()),
      /Invalid Desktop Browser/,
    );
  }
  assert.equal(fetched, false);
});

test("explicit host contexts with blank credentials or identifiers never probe or dispatch", async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    return Response.json({ mode: "external" });
  });
  for (const invalid of [
    { ...context, authToken: "" },
    { ...context, authToken: "  " },
    { ...context, threadId: "" },
    { ...context, turnId: "  " },
  ]) {
    const call = createDesktopBrowserCall("browser_status", () => invalid);
    await assert.rejects(
      call({}, async () => attempts++),
      /Invalid Desktop Browser/,
    );
  }
  assert.equal(attempts, 0);
});

test("approval retries bind to one host call ID, exchange again and revoke before prompting", async (t) => {
  const sent: unknown[] = [];
  const calls: Request[] = [];
  const tokens = ["roll-call-v1.first", "roll-call-v1.second"];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const request = new Request(url, init);
    calls.push(request);
    return request.method === "DELETE"
      ? new Response(null, { status: 204 })
      : Response.json({ mode: "embedded", authToken: tokens[sent.length] });
  });
  const tool = "browser_execute";
  const capability = { supported: true, target: "instance", pageAccess: "control" } as const;
  const discovered = { ...capability };
  const args = { browserInstance: "A", pageId: "p", source: "private script" };
  const approval = { id: "approval-1" };
  const built = buildAgentToolset(
    [
      {
        agentName: "browser-use-agent",
        client: {
          callTool: async (request) => {
            sent.push(request);
            return sent.length === 1
              ? {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        code: "needs_confirmation",
                        details: {
                          executionState: "not_executed",
                          approvalRequest: {
                            id: approval.id,
                            tool,
                            expiresAt: new Date(Date.now() + 60000).toISOString(),
                            retryInput: { scriptApproval: approval },
                          },
                        },
                      }),
                    },
                  ],
                }
              : { content: [{ type: "text", text: "ok" }] };
          },
        },
        tools: [
          {
            tool: {
              name: tool,
              inputSchema: {
                type: "object",
                properties: {
                  browserInstance: { type: "string" },
                  pageId: { type: "string" },
                  source: { type: "string" },
                  scriptApproval: { type: "object" },
                },
              },
            },
            annotations: undefined,
            desktopBrowserCapability: discovered,
          },
        ],
      },
    ],
    {
      policy: { check: () => ({ action: "allow" }) },
      resolveDesktopBrowserContext: () => context,
      requestApproval: async (request) => {
        assert.equal(calls.at(-1)?.method, "DELETE");
        assert.deepEqual(request.input, args);
        // A source object changing while the prompt is open must not change the retry.
        Object.assign(discovered, { pageAccess: "none" });
        return { approved: true };
      },
    },
  );
  const action = Object.values(built.tools)[0]?.execute;
  assert.ok(action);
  await action(args, { toolCallId: "tool-id", messages: [], context: undefined });
  assert.deepEqual(
    calls.map((call) => call.method),
    ["POST", "DELETE", "POST", "DELETE"],
  );
  assert.deepEqual(
    calls.map((call) => call.headers.get("authorization")),
    [
      "Bearer host-secret",
      "Bearer roll-call-v1.first",
      "Bearer host-secret",
      "Bearer roll-call-v1.second",
    ],
  );
  const callId = calls[0]?.headers.get("X-Roll-Call-Id");
  assert.ok(callId);
  for (const req of calls) {
    assert.equal(req.url, context.bridgeUrl + "/v1/browser-calls");
    assert.equal(req.redirect, "error");
    assert.equal(req.headers.get("X-Roll-Thread-Id"), context.threadId);
    assert.equal(req.headers.get("X-Roll-Turn-Id"), context.turnId);
    assert.equal(req.headers.get("X-Roll-Call-Id"), callId);
    if (req.method === "POST") {
      assert.deepEqual(await req.json(), { tool, browserInstance: "A", pageId: "p", capability });
    }
  }
  assert.deepEqual(
    sent,
    tokens.map((token, index) => ({
      name: tool,
      arguments: index === 0 ? args : { ...args, scriptApproval: approval },
      _meta: {
        "roll/desktopBrowser": {
          bridgeUrl: context.bridgeUrl,
          authToken: token,
          threadId: context.threadId,
          turnId: context.turnId,
        },
      },
    })),
  );
});

test("only browser discovery supplies capability, never tool arguments or another agent", async (t) => {
  const bodies: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    bodies.push(await new Request(url, init).json());
    return Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 });
  });
  const dispatched: string[] = [];
  const declaration = { supported: false } as const;
  const { tools } = buildAgentToolset(
    ["browser-use-agent", "other-agent"].map((agentName) => ({
      agentName,
      client: {
        callTool: async ({ name }) => {
          dispatched.push(agentName + "/" + name);
          return { content: [{ type: "text", text: "ok" }] };
        },
      },
      tools: ["browser_stop", "undeclared"].map((name) => ({
        tool: {
          name,
          inputSchema: { type: "object", properties: { capability: { type: "object" } } },
        },
        annotations: undefined,
        ...(name === "browser_stop" ? { desktopBrowserCapability: declaration } : {}),
      })),
    })),
    {
      resolveDesktopBrowserContext: () => context,
      requestApproval: async () => ({ approved: false }),
    },
  );
  const forged = { supported: true, target: "global", pageAccess: "none" };
  for (const [id, tool] of Object.entries(tools)) {
    assert.ok(tool.execute);
    await tool.execute(
      { capability: forged },
      { toolCallId: id, messages: [], context: undefined },
    );
  }
  assert.deepEqual(bodies, [
    { tool: "browser_stop", capability: { supported: false } },
    { tool: "undeclared" },
  ]);
  assert.deepEqual(dispatched, ["other-agent/browser_stop", "other-agent/undeclared"]);
});

test("failed authorization never dispatches tools or forwards host errors", async (t) => {
  let next: Response | Error;
  t.mock.method(globalThis, "fetch", async () => {
    if (next instanceof Error) throw next;
    return next;
  });
  for (next of [
    new Error("host-secret"),
    new DOMException("host-secret", "TimeoutError"),
    new Response("host-secret"),
    Response.json({ mode: "external", authToken: "host-secret" }),
    Response.json({ mode: "embedded", authToken: "host-secret" }),
    Response.json({ mode: "embedded", authToken: "roll-call-v1." }),
    ...[401, 404, 500, 302].map((status) => Response.json({ mode: "external" }, { status })),
  ]) {
    const invoke = createDesktopBrowserCall("browser_status", () => context, undefined);
    const failure = JSON.stringify(await invoke({}, async () => assert.fail()));
    assert.match(failure, /DESKTOP_BRIDGE_UNAVAILABLE/);
    assert.doesNotMatch(failure, /host-secret/);
  }
});

test("diagnostic targetPageId is sent as pageId, repeated tickets are not usable for approval", async (t) => {
  const requests: Request[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    requests.push(new Request(url, init));
    return Response.json({ mode: "embedded", authToken: "roll-call-v1.same" });
  });
  const invoke = createDesktopBrowserCall("diagnose", () => context, undefined);
  const args = {
    targetPageId: "tab-A",
    platform: "zhipin",
    phase: "native-watch",
    private: "not-for-host",
  };
  await invoke(args, async () => undefined);
  const result = await invoke(args, async () => assert.fail("reused a revoked ticket"));
  assert.match(JSON.stringify(result), /DESKTOP_BRIDGE_UNAVAILABLE/);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.deepEqual(await request.json(), {
      tool: "diagnose",
      pageId: "tab-A",
      platform: "zhipin",
      phase: "native-watch",
    });
  }
});

test("malformed diagnostic phases are never forwarded to the host or MCP", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json({ mode: "external" });
  });
  for (const phase of [
    "",
    " native",
    "native-",
    "native--watch",
    "private data",
    "a".repeat(65),
    "native\nsecret",
    false,
    {},
  ]) {
    const invoke = createDesktopBrowserCall("diagnose", () => context);
    const result = await invoke({ phase }, async () => assert.fail("unsafe phase reached MCP"));
    assert.match(JSON.stringify(result), /DESKTOP_BRIDGE_UNAVAILABLE/);
  }
  assert.equal(calls, 0);
});

test("generation, host and mode cannot change during an approval continuation", async (t) => {
  let current: DesktopBrowserToolMeta | undefined = context;
  let mode = "embedded";
  const released: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "DELETE") {
      released.push(new Headers(init.headers).get("authorization")!);
      return new Response(null, { status: 204 });
    }
    return Response.json(mode === "external" ? { mode } : { mode, authToken: "roll-call-v1.test" });
  });
  const invoke = createDesktopBrowserCall("browser_execute", () => current, undefined);
  await invoke({}, async (meta) => assert.equal(meta?.authToken, "roll-call-v1.test"));
  for (current of [
    { ...context, authToken: "rotated" },
    { ...context, bridgeUrl: "http://localhost" },
    { ...context, turnId: "turn2" },
    undefined,
  ]) {
    await assert.rejects(
      invoke({}, async () => assert.fail()),
      /changed during approval/,
    );
  }
  current = context;
  mode = "external";
  await assert.rejects(
    invoke({}, async () => assert.fail()),
    /mode changed/,
  );
  const external = createDesktopBrowserCall("browser_execute", () => current, undefined);
  await external({}, async (meta) => assert.equal(meta, undefined));
  mode = "embedded";
  await assert.rejects(
    external({}, async () => assert.fail()),
    /mode changed/,
  );
  assert.deepEqual(released, ["Bearer roll-call-v1.test", "Bearer roll-call-v1.test"]);
});

test("revokes once on MCP failure or cancellation, even while the client remains blocked", async (t) => {
  let revoked = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "DELETE") {
      assert.equal(init.signal?.aborted, false);
      revoked++;
      throw new Error("host disconnected");
    }
    return Response.json({ mode: "embedded", authToken: "roll-call-v1.test" + revoked });
  });
  const controller = new AbortController();
  const invoke = createDesktopBrowserCall("browser_execute", () => context, controller.signal);
  await assert.rejects(
    invoke({}, async () => {
      throw new Error("MCP error");
    }),
    /MCP error/,
  );
  assert.equal(revoked, 1);
  await assert.rejects(
    invoke({}, async () => {
      controller.abort();
      assert.equal(revoked, 2);
      controller.signal.throwIfAborted();
    }),
    /abort/i,
  );
  assert.equal(revoked, 2);
});

test("host refusals expose only known codes and runtime-owned messages", async (t) => {
  let code = "private-invalid-host-code";
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      { error: { code, message: "host-secret", details: { token: "host-secret" } } },
      { status: 403 },
    ),
  );
  const invoke = createDesktopBrowserCall("browser_execute", () => context, undefined);
  const failure = JSON.stringify(await invoke({}, async () => assert.fail()));
  assert.match(failure, /DESKTOP_BRIDGE_UNAVAILABLE/);
  assert.doesNotMatch(failure, /host-secret|private-invalid-host-code/);
  for (code of [
    "needs_input",
    "browser_instance_not_found",
    "PAGE_BUSY",
    "TAB_REVOKED",
    "BOUND_PRIMARY_TAB_CLOSED",
    "FORBIDDEN",
  ]) {
    const result = await invoke({}, async () => assert.fail());
    const serialized = JSON.stringify(result);
    assert.ok(serialized.includes(code));
    assert.ok(serialized.includes('"isError":true'));
    assert.ok(!serialized.includes("host-secret"));
  }
});

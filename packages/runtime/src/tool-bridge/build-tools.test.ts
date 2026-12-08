import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { asSchema } from "ai";
import { SessionApprovalMemory } from "../approval/approval-memory.ts";
import { resolveDesktopBrowserToolMeta } from "../desktop-browser-bridge.ts";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  buildAgentToolset,
  gateToolCall,
  readExecutionTimeoutMs,
  type ApprovalRequest,
  type ToolBridgeContext,
} from "./build-tools.ts";

test("MCP discriminated unions are projected for the model without changing the source or execution input", async () => {
  const recurrence = {
    oneOf: ["daily", "weekly"].map((kind) => ({
      type: "object",
      properties: { kind: { type: "string", const: kind } },
      required: ["kind"],
      additionalProperties: false,
    })),
  };
  const inputSchema = {
    type: "object" as const,
    properties: { recurrence },
    required: ["recurrence"],
  };
  const before = structuredClone(inputSchema);
  const calls: unknown[] = [];
  const built = buildAgentToolset(
    [
      {
        agentName: "raw-agent",
        client: {
          callTool: async (request: unknown) => {
            calls.push(request);
            return { content: [{ type: "text", text: "ok" }] };
          },
        } as unknown as Client,
        tools: [{ tool: { name: "repeat", inputSchema }, annotations: undefined }],
      },
    ],
    { requestApproval: async () => ({ approved: true }) },
  );
  const tool = Object.values(built.tools)[0];
  assert.ok(tool?.execute);
  const wire = await asSchema(tool.inputSchema).jsonSchema;
  assert.deepEqual(wire.properties?.recurrence, { anyOf: recurrence.oneOf });
  assert.deepEqual(inputSchema, before);
  const options = { toolCallId: "fixture", messages: [], context: undefined };
  await tool.execute({}, options);
  assert.equal(calls.length, 0, "preflight still rejects missing required input");
  const input = { recurrence: { kind: "daily" } };
  await tool.execute(input, { ...options, toolCallId: "fixture-valid" });
  assert.deepEqual(calls, [{ name: "repeat", arguments: input }]);
});

test("execution timeout metadata is bounded and propagated with cancellation", async () => {
  for (const value of [undefined, -1, 0, 999, 1.5, Infinity, 1_800_001, "120000"]) {
    assert.equal(readExecutionTimeoutMs({ "roll/executionTimeoutMs": value }), undefined);
  }
  assert.equal(readExecutionTimeoutMs({ "roll/executionTimeoutMs": 120000 }), 120000);
  const abort = new AbortController();
  let requestOptions: unknown;
  const built = buildAgentToolset(
    [
      {
        agentName: "slow-agent",
        client: {
          callTool: async (_request: unknown, _schema: unknown, options: unknown) => {
            requestOptions = options;
            return { content: [{ type: "text", text: "ok" }] };
          },
        } as unknown as Client,
        tools: [
          {
            tool: {
              name: "slow",
              inputSchema: { type: "object", properties: {} },
              executionTimeoutMs: 120000,
            },
            annotations: undefined,
          },
        ],
      },
    ],
    { requestApproval: async () => ({ approved: true }) },
  );
  const callable = Object.values(built.tools)[0];
  assert.ok(callable?.execute);
  await callable.execute(
    {},
    { toolCallId: "slow-1", messages: [], abortSignal: abort.signal, context: undefined },
  );
  assert.deepEqual(requestOptions, { signal: abort.signal, timeout: 120000 });
});

function confirmPolicyCtx(
  memory: SessionApprovalMemory | undefined,
  decisions: Array<{ approved: boolean; scope?: "once" | "session" }>,
) {
  const approvals: ApprovalRequest[] = [];
  const ctx: ToolBridgeContext = {
    policy: { check: () => ({ action: "confirm", reason: "测试" }) },
    requestApproval: (request) => {
      approvals.push(request);
      const next = decisions.shift();
      return Promise.resolve(next ?? { approved: false });
    },
    ...(memory ? { approvalMemory: memory } : {}),
  };
  return { ctx, approvals };
}

test("记忆命中时跳过 requestApproval", async () => {
  const memory = new SessionApprovalMemory();
  memory.grant("edit_file:workdir");
  const { ctx, approvals } = confirmPolicyCtx(memory, []);
  const result = await gateToolCall(ctx, "roll", "edit_file", {}, undefined, {
    memoryKey: "edit_file:workdir",
  });
  assert.equal(result, undefined);
  assert.equal(approvals.length, 0);
});

test("scope=session 的批准写入记忆，后续调用免确认", async () => {
  const memory = new SessionApprovalMemory();
  const { ctx, approvals } = confirmPolicyCtx(memory, [{ approved: true, scope: "session" }]);
  const first = await gateToolCall(ctx, "roll", "edit_file", {}, undefined, {
    memoryKey: "edit_file:workdir",
  });
  assert.equal(first, undefined);
  assert.equal(approvals.length, 1);
  const second = await gateToolCall(ctx, "roll", "edit_file", {}, undefined, {
    memoryKey: "edit_file:workdir",
  });
  assert.equal(second, undefined);
  assert.equal(approvals.length, 1);
});

test("scope 缺省的批准不写记忆，下次仍确认", async () => {
  const memory = new SessionApprovalMemory();
  const { ctx, approvals } = confirmPolicyCtx(memory, [{ approved: true }, { approved: true }]);
  await gateToolCall(ctx, "roll", "edit_file", {}, undefined, { memoryKey: "k" });
  await gateToolCall(ctx, "roll", "edit_file", {}, undefined, { memoryKey: "k" });
  assert.equal(approvals.length, 2);
});

test("无 memoryKey 或无 memory 时行为与既有一致", async () => {
  const { ctx, approvals } = confirmPolicyCtx(undefined, [{ approved: true, scope: "session" }]);
  await gateToolCall(ctx, "roll", "edit_file", {}, undefined, {});
  assert.equal(approvals.length, 1);
});

test("有 memoryKey 且提供 sessionGrantLabel 时写入 ApprovalRequest", async () => {
  const { ctx, approvals } = confirmPolicyCtx(new SessionApprovalMemory(), [
    { approved: true, scope: "session" },
  ]);
  await gateToolCall(ctx, "roll", "edit_file", {}, undefined, {
    memoryKey: "edit_file:workdir",
    sessionGrantLabel: "本会话内不再询问：修改工作目录内的文件",
  });
  assert.equal(approvals[0]?.sessionGrantLabel, "本会话内不再询问：修改工作目录内的文件");
});

test("无 memoryKey 时不带 sessionGrantLabel", async () => {
  const { ctx, approvals } = confirmPolicyCtx(undefined, [{ approved: true }]);
  await gateToolCall(ctx, "roll", "edit_file", {}, undefined, {
    sessionGrantLabel: "不应出现",
  });
  assert.equal(approvals[0]?.sessionGrantLabel, undefined);
});

test("拒绝不写记忆", async () => {
  const memory = new SessionApprovalMemory();
  const { ctx } = confirmPolicyCtx(memory, [{ approved: false, scope: "session" }]);
  const result = await gateToolCall(ctx, "roll", "edit_file", {}, undefined, { memoryKey: "k" });
  assert.ok(result !== undefined);
  assert.equal(memory.isGranted("k"), false);
});

test("display.diff 原样透传进 ApprovalRequest，缺席时不带 diff 键", async () => {
  const { ctx, approvals } = confirmPolicyCtx(undefined, [{ approved: true }, { approved: true }]);
  const diff = {
    path: "a.txt",
    change: "modify",
    added: 1,
    removed: 1,
    hunks: 1,
    unified: "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-x\n+y\n",
    truncated: false,
  } as const;
  const gated = await gateToolCall(ctx, "roll", "edit_file", { file_path: "a.txt" }, undefined, {
    explanation: "修改 a.txt：1 处编辑",
    diff,
  });
  assert.equal(gated, undefined);
  assert.deepEqual(approvals[0]?.diff, diff);
  await gateToolCall(ctx, "roll", "edit_file", { file_path: "a.txt" }, undefined, {
    explanation: "无 diff",
  });
  assert.equal(Object.hasOwn(approvals[1] ?? {}, "diff"), false);
});

test("buildAgentToolset inlines local $ref defensively even when a source bypassed normalizeListedTools", () => {
  const { ctx } = confirmPolicyCtx(undefined, []);
  const built = buildAgentToolset(
    [
      {
        agentName: "raw-agent",
        client: { callTool: async () => ({ content: [] }) } as unknown as Client,
        tools: [
          {
            tool: {
              name: "filter",
              inputSchema: {
                type: "object",
                properties: {
                  city: { type: "string" },
                  district: { $ref: "#/properties/city", description: "区" },
                },
              },
            },
            annotations: undefined,
          },
        ],
      },
    ],
    ctx,
  );
  const id = Object.keys(built.tools).find((key) => key.endsWith("filter"));
  assert.ok(id);
  const tool = built.tools[id];
  assert.ok(tool);
  const schema = (
    tool.inputSchema as { readonly jsonSchema: { readonly properties: Record<string, unknown> } }
  ).jsonSchema;
  assert.deepEqual(schema.properties.district, { type: "string", description: "区" });
  assert.deepEqual(built.schemaIssuesByToolId, {});
});

test("buildAgentToolset records unresolved refs per tool id, merging issues already attached", () => {
  const { ctx } = confirmPolicyCtx(undefined, []);
  const built = buildAgentToolset(
    [
      {
        agentName: "raw-agent",
        client: { callTool: async () => ({ content: [] }) } as unknown as Client,
        tools: [
          {
            tool: {
              name: "broken",
              inputSchema: {
                type: "object",
                properties: { x: { $ref: "#/properties/nope" } },
              },
              schemaIssues: [
                { path: "/properties/y", ref: "#/properties/gone", reason: "unresolvable" },
              ],
            },
            annotations: undefined,
          },
        ],
      },
    ],
    ctx,
  );
  const id = Object.keys(built.tools).find((key) => key.endsWith("broken"));
  assert.ok(id);
  assert.deepEqual(built.schemaIssuesByToolId[id], [
    { path: "/properties/y", ref: "#/properties/gone", reason: "unresolvable" },
    { path: "/properties/x", ref: "#/properties/nope", reason: "unresolvable" },
  ]);
});

test("injects _meta['roll/desktopBrowser'] only for browser-use-agent and tracks concurrent threads and token rotation", async () => {
  const browserCalls: unknown[] = [];
  const otherCalls: unknown[] = [];
  const approvals: ApprovalRequest[] = [];
  let currentToken = "token-v1";
  let currentThread = "thread-A";
  let currentTurn: string | undefined = "turn-1";

  const built = buildAgentToolset(
    [
      {
        agentName: "browser-use-agent",
        client: {
          callTool: async (request: unknown) => {
            browserCalls.push(request);
            return { content: [{ type: "text", text: "ok" }] };
          },
        } as unknown as Client,
        tools: [
          {
            tool: {
              name: "list_pages",
              inputSchema: { type: "object", properties: {} },
            },
            annotations: undefined,
          },
        ],
      },
      {
        agentName: "smart-reply-agent",
        client: {
          callTool: async (request: unknown) => {
            otherCalls.push(request);
            return { content: [{ type: "text", text: "ok" }] };
          },
        } as unknown as Client,
        tools: [
          {
            tool: {
              name: "generate_reply",
              inputSchema: { type: "object", properties: {} },
            },
            annotations: undefined,
          },
        ],
      },
    ],
    {
      policy: { check: () => ({ action: "confirm", reason: "audit" }) },
      requestApproval: async (request) => {
        approvals.push(request);
        return { approved: true };
      },
      resolveDesktopBrowserContext: () => ({
        bridgeUrl: "http://127.0.0.1:45678",
        authToken: currentToken,
        threadId: currentThread,
        ...(currentTurn !== undefined ? { turnId: currentTurn } : {}),
      }),
    },
  );

  const browserTool = Object.entries(built.tools).find(([key]) => key.includes("list_pages"))?.[1];
  const otherTool = Object.entries(built.tools).find(([key]) =>
    key.includes("generate_reply"),
  )?.[1];
  assert.ok(browserTool?.execute);
  assert.ok(otherTool?.execute);

  const execOptions = { toolCallId: "tc-1", messages: [], context: undefined };
  await browserTool.execute({}, execOptions);
  await otherTool.execute({}, { ...execOptions, toolCallId: "tc-2" });

  // 换代新 token + 另一个并发对话
  currentToken = "token-v2";
  currentThread = "thread-B";
  currentTurn = undefined;
  await browserTool.execute({}, { ...execOptions, toolCallId: "tc-3" });

  assert.deepEqual(browserCalls, [
    {
      name: "list_pages",
      arguments: {},
      _meta: {
        "roll/desktopBrowser": {
          bridgeUrl: "http://127.0.0.1:45678",
          authToken: "token-v1",
          threadId: "thread-A",
          turnId: "turn-1",
        },
      },
    },
    {
      name: "list_pages",
      arguments: {},
      _meta: {
        "roll/desktopBrowser": {
          bridgeUrl: "http://127.0.0.1:45678",
          authToken: "token-v2",
          threadId: "thread-B",
        },
      },
    },
  ]);

  // 非目标 Agent 完全收不到 _meta
  assert.deepEqual(otherCalls, [{ name: "generate_reply", arguments: {} }]);

  // 桥接凭据不进入 ApprovalRequest.input
  assert.equal(approvals.length, 3);
  assert.deepEqual(approvals[0]?.input, {});
  assert.equal(JSON.stringify(approvals).includes("token-v1"), false);
  assert.equal(JSON.stringify(approvals).includes("token-v2"), false);
});

test("buildAgentToolset probes GET /v1/browser-mode only for browser-use-agent, supports dynamic per-thread switching, fails closed, and honors abortSignal", async () => {
  const modeByThread = new Map<string, { status: number; body?: unknown; hang?: boolean }>([
    ["thread-ext", { status: 200, body: { mode: "external" } }],
    ["thread-emb", { status: 200, body: { mode: "embedded" } }],
    ["thread-404", { status: 404, body: { error: "not found" } }],
    ["thread-500", { status: 500, body: { error: "boom" } }],
    ["thread-abort", { status: 200, hang: true }],
  ]);
  const probedThreads: string[] = [];

  const server = createServer((req, res) => {
    const threadId = String(req.headers["x-roll-thread-id"] ?? "");
    probedThreads.push(threadId);
    const entry = modeByThread.get(threadId);
    if (!entry) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (entry.hang) {
      return;
    }
    res.writeHead(entry.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(entry.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const bridgeUrl = `http://127.0.0.1:${String(port)}`;

  try {
    const browserCalls: unknown[] = [];
    const otherCalls: unknown[] = [];
    let activeThreadId = "thread-ext";

    const built = buildAgentToolset(
      [
        {
          agentName: "browser-use-agent",
          client: {
            callTool: async (request: unknown) => {
              browserCalls.push(request);
              return { content: [{ type: "text", text: "ok" }] };
            },
          } as unknown as Client,
          tools: [
            {
              tool: { name: "list_pages", inputSchema: { type: "object", properties: {} } },
              annotations: undefined,
            },
          ],
        },
        {
          agentName: "smart-reply-agent",
          client: {
            callTool: async (request: unknown) => {
              otherCalls.push(request);
              return { content: [{ type: "text", text: "ok" }] };
            },
          } as unknown as Client,
          tools: [
            {
              tool: { name: "draft_reply", inputSchema: { type: "object", properties: {} } },
              annotations: undefined,
            },
          ],
        },
      ],
      {
        requestApproval: async () => ({ approved: true }),
        resolveDesktopBrowserContext: async (opts) =>
          await resolveDesktopBrowserToolMeta({
            bridgeUrl,
            authToken: "tok-mode",
            threadId: activeThreadId,
            ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
            timeoutMs: 1_000,
          }),
      },
    );

    const browserTool = Object.entries(built.tools).find(([k]) => k.includes("list_pages"))?.[1];
    const otherTool = Object.entries(built.tools).find(([k]) => k.includes("draft_reply"))?.[1];
    assert.ok(browserTool?.execute);
    assert.ok(otherTool?.execute);

    const baseOpts = { toolCallId: "t1", messages: [], context: undefined };

    // 1) 非目标 Agent：0 次探测 GET /v1/browser-mode，无 _meta
    await otherTool.execute({}, baseOpts);
    assert.deepEqual(probedThreads, []);
    assert.deepEqual(otherCalls, [{ name: "draft_reply", arguments: {} }]);

    // 2) thread-ext 返回 mode=external -> 不注入 _meta
    activeThreadId = "thread-ext";
    await browserTool.execute({}, { ...baseOpts, toolCallId: "t2" });
    assert.deepEqual(browserCalls[0], { name: "list_pages", arguments: {} });

    // 3) thread-emb 返回 mode=embedded -> 注入 _meta
    activeThreadId = "thread-emb";
    await browserTool.execute({}, { ...baseOpts, toolCallId: "t3" });
    assert.deepEqual(browserCalls[1], {
      name: "list_pages",
      arguments: {},
      _meta: {
        "roll/desktopBrowser": {
          bridgeUrl,
          authToken: "tok-mode",
          threadId: "thread-emb",
        },
      },
    });

    // 4) 同一对话动态切换 external -> embedded，无需重启 Runtime
    modeByThread.set("thread-ext", { status: 200, body: { mode: "embedded" } });
    activeThreadId = "thread-ext";
    await browserTool.execute({}, { ...baseOpts, toolCallId: "t4" });
    assert.equal(
      (browserCalls[2] as { _meta?: Record<string, unknown> })._meta?.["roll/desktopBrowser"] !==
        undefined,
      true,
    );

    // 5) 旧 Bridge 404 与 500 均严格 fail-closed 注入 _meta
    for (const tid of ["thread-404", "thread-500"]) {
      activeThreadId = tid;
      await browserTool.execute({}, { ...baseOpts, toolCallId: `t-${tid}` });
      const last = browserCalls[browserCalls.length - 1] as {
        _meta?: { "roll/desktopBrowser"?: { threadId?: string } };
      };
      assert.equal(last._meta?.["roll/desktopBrowser"]?.threadId, tid);
    }

    // 6) abortSignal 在探测期间取消 -> 向上抛出取消错误且不执行 client.callTool（无幽灵调用）
    const beforeAbortCount = browserCalls.length;
    activeThreadId = "thread-abort";
    const abortController = new AbortController();
    setTimeout(() => abortController.abort(), 25);
    await assert.rejects(
      () =>
        browserTool.execute!(
          {},
          { ...baseOpts, toolCallId: "t-abort", abortSignal: abortController.signal },
        ),
      /abort/i,
    );
    assert.equal(browserCalls.length, beforeAbortCount);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

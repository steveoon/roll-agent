import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CreateMessageRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { CreateMessageResult } from "@modelcontextprotocol/sdk/types.js";
import type { AgentContext } from "./context.ts";
import {
  createContext,
  executeToolForMcp,
  registerTool,
  resolveAgentLogLevel,
} from "./define-agent.ts";
import { defineTool } from "./define-tool.ts";
import { StructuredToolError } from "./tool-error.ts";

const TEST_CONTEXT = {
  llm: {
    generateText: async () => "",
  },
  logger: {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  },
} satisfies AgentContext;

describe("AgentLLM sampling output limits", () => {
  async function withSampling(
    respond: (maxTokens: number, text: unknown) => CreateMessageResult,
    check: (ctx: AgentContext) => Promise<void>,
  ): Promise<void> {
    const server = new McpServer({ name: "sampling-test", version: "1" });
    const client = new Client(
      { name: "sampling-test-client", version: "1" },
      { capabilities: { sampling: {} } },
    );
    client.setRequestHandler(CreateMessageRequestSchema, async (request) =>
      respond(request.params.maxTokens, request.params.messages[0]?.content),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      await check(createContext("sampling-test", "error", server));
    } finally {
      await client.close();
      await server.close();
    }
  }

  it("retains the 1024-token default and string result for one-argument callers", async () => {
    await withSampling(
      (maxTokens, content) => {
        assert.equal(maxTokens, 1024);
        assert.deepEqual(content, { type: "text", text: "old caller" });
        return { role: "assistant", content: { type: "text", text: "complete" }, model: "test" };
      },
      async (ctx) => assert.equal(await ctx.llm.generateText("old caller"), "complete"),
    );
  });

  it("sends explicit token limits through MCP, including both allowed boundaries", async () => {
    const requested: number[] = [];
    await withSampling(
      (maxTokens) => {
        requested.push(maxTokens);
        return {
          role: "assistant",
          content: { type: "text", text: "complete" },
          model: "test",
          stopReason: "endTurn",
        };
      },
      async (ctx) => {
        for (const maxOutputTokens of [1, 4096, 8192]) {
          assert.equal(await ctx.llm.generateText("batch", { maxOutputTokens }), "complete");
        }
        assert.equal(await ctx.llm.generateText("default", {}), "complete");
      },
    );
    assert.deepEqual(requested, [1, 4096, 8192, 1024]);
  });

  it("rejects invalid limits before sending a sampling request", async () => {
    let requests = 0;
    await withSampling(
      () => {
        requests += 1;
        return { role: "assistant", content: { type: "text", text: "unexpected" }, model: "test" };
      },
      async (ctx) => {
        for (const maxOutputTokens of [0, -1, 1.5, 8193, Number.NaN, Number.POSITIVE_INFINITY]) {
          await assert.rejects(
            ctx.llm.generateText("invalid", { maxOutputTokens }),
            /maxOutputTokens/,
          );
        }
      },
    );
    assert.equal(requests, 0);
  });

  it("rejects an explicitly truncated response even when its text is valid JSON", async () => {
    await withSampling(
      () => ({
        role: "assistant",
        content: { type: "text", text: '{"action":"click"}' },
        model: "test",
        stopReason: "maxTokens",
      }),
      async (ctx) => {
        await assert.rejects(
          ctx.llm.generateText("decision", { maxOutputTokens: 8192 }),
          (error) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /truncated/i);
            assert.match(error.message, /8192/);
            assert.ok(!error.message.includes("click"));
            return true;
          },
        );
      },
    );
  });
});

describe("defineAgent tool execution", () => {
  it("returns explicit structured tool errors as MCP isError results", async () => {
    const tool = defineTool({
      name: "secure_action",
      description: "secure action",
      input: z.object({}),
      output: z.object({}),
      execute: async () => {
        throw new StructuredToolError({
          code: "needs_confirmation",
          message: "Browser action requires confirmation by actionPolicy.",
          details: {
            action: "navigate",
            target: "https://example.com",
          },
        });
      },
    });

    const result = await executeToolForMcp(tool, TEST_CONTEXT, {});

    assert.equal(result.isError, true);
    assert.deepEqual(JSON.parse(result.content[0].text) as unknown, {
      code: "needs_confirmation",
      message: "Browser action requires confirmation by actionPolicy.",
      details: {
        action: "navigate",
        target: "https://example.com",
      },
    });
  });

  it("extracts mcpImages into MCP image content blocks", async () => {
    const tool = defineTool({
      name: "capture_thing",
      description: "capture",
      input: z.object({}),
      output: z.object({
        success: z.boolean(),
        mcpImages: z.array(z.object({ data: z.string(), mimeType: z.string() })).optional(),
      }),
      execute: async () => ({
        success: true,
        mcpImages: [{ data: "aW1hZ2U=", mimeType: "image/png" }],
      }),
    });

    const result = await executeToolForMcp(tool, TEST_CONTEXT, {});

    assert.equal(result.isError, undefined);
    assert.equal(result.content.length, 2);
    assert.deepEqual(JSON.parse(result.content[0].text) as unknown, { success: true });
    assert.deepEqual(result.content[1], {
      type: "image",
      data: "aW1hZ2U=",
      mimeType: "image/png",
    });
  });

  it("keeps plain results as single text block when mcpImages is absent", async () => {
    const tool = defineTool({
      name: "plain_tool",
      description: "plain",
      input: z.object({}),
      output: z.object({ value: z.number() }),
      execute: async () => ({ value: 42 }),
    });

    const result = await executeToolForMcp(tool, TEST_CONTEXT, {});

    assert.equal(result.content.length, 1);
    assert.deepEqual(JSON.parse(result.content[0].text) as unknown, { value: 42 });
  });

  it("returns structurally compatible tool errors as MCP isError results", async () => {
    const tool = defineTool({
      name: "browser_action",
      description: "browser action",
      input: z.object({}),
      output: z.object({}),
      execute: async () => {
        const error = new Error("Browser action denied by actionPolicy.") as Error & {
          payload: {
            code: string;
            message: string;
            details: {
              action: string;
              target: string;
            };
          };
        };
        error.payload = {
          code: "action_denied",
          message: "Browser action denied by actionPolicy.",
          details: {
            action: "click",
            target: "button.submit",
          },
        };
        throw error;
      },
    });

    const result = await executeToolForMcp(tool, TEST_CONTEXT, {});

    assert.equal(result.isError, true);
    assert.deepEqual(JSON.parse(result.content[0].text) as unknown, {
      code: "action_denied",
      message: "Browser action denied by actionPolicy.",
      details: {
        action: "click",
        target: "button.submit",
      },
    });
  });

  it("passes the MCP request signal through to the tool context", async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const tool = defineTool({
      name: "signal_probe",
      description: "signal probe",
      input: z.object({}),
      output: z.object({}),
      execute: async (_input, ctx) => {
        receivedSignal = ctx.signal;
        return {};
      },
    });

    await executeToolForMcp(tool, TEST_CONTEXT, {}, controller.signal);

    assert.equal(receivedSignal, controller.signal);
  });

  it("keeps the tool context signal-free when no signal is provided", async () => {
    let receivedContext: AgentContext | undefined;
    const tool = defineTool({
      name: "signal_free_probe",
      description: "signal free probe",
      input: z.object({}),
      output: z.object({}),
      execute: async (_input, ctx) => {
        receivedContext = ctx;
        return {};
      },
    });

    await executeToolForMcp(tool, TEST_CONTEXT, {});

    assert.equal(receivedContext?.signal, undefined);
    assert.equal(receivedContext, TEST_CONTEXT);
  });

  it("publishes annotations and resource hints through MCP listTools", async () => {
    const tool = defineTool({
      name: "write_file",
      description: "write a file",
      input: z.object({ path: z.string() }),
      output: z.object({ ok: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true },
      resourceHints: [{ field: "path", kind: "file", mode: "write" }],
      observationRetention: { kind: "browser-ax-snapshot" },
      _meta: { owner: "sdk-test" },
      execute: async () => ({ ok: true }),
    });
    const server = new McpServer({ name: "sdk-resource-test", version: "0.0.1" });
    registerTool(server, tool, TEST_CONTEXT);
    const client = new Client({ name: "sdk-resource-test-client", version: "0.0.1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = (await client.listTools()).tools.find((item) => item.name === "write_file");
      assert.ok(listed);
      assert.equal(listed.annotations?.destructiveHint, true);
      assert.deepEqual(listed._meta, {
        owner: "sdk-test",
        "roll/resourceHints": [{ field: "path", kind: "file", mode: "write" }],
        "roll/observationRetention": { kind: "browser-ax-snapshot" },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("resolveAgentLogLevel", () => {
  const originalLogLevel = process.env["ROLL_AGENT_LOG_LEVEL"];

  afterEach(() => {
    if (originalLogLevel === undefined) {
      delete process.env["ROLL_AGENT_LOG_LEVEL"];
      return;
    }
    process.env["ROLL_AGENT_LOG_LEVEL"] = originalLogLevel;
  });

  it("defaults to info without env override", () => {
    delete process.env["ROLL_AGENT_LOG_LEVEL"];

    assert.equal(resolveAgentLogLevel(), "info");
  });

  it("uses ROLL_AGENT_LOG_LEVEL when explicit level is absent", () => {
    process.env["ROLL_AGENT_LOG_LEVEL"] = "warn";

    assert.equal(resolveAgentLogLevel(), "warn");
  });

  it("keeps explicit log level above env override", () => {
    process.env["ROLL_AGENT_LOG_LEVEL"] = "warn";

    assert.equal(resolveAgentLogLevel("debug"), "debug");
  });
});

describe("opt-in appOutput MCP contract", () => {
  async function withClient(
    tool: Parameters<typeof registerTool>[1],
    check: (client: Client) => Promise<void>,
  ) {
    const server = new McpServer({ name: "app-output-test", version: "1" });
    registerTool(server, tool, TEST_CONTEXT);
    const client = new Client({ name: "app-output-client", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      await check(client);
    } finally {
      await client.close();
      await server.close();
    }
  }

  it("publishes an output schema and complete structuredContent only for opted-in tools", async () => {
    const data = { candidates: [{ name: "张三", score: 0.8 }], empty: {} };
    await withClient(
      defineTool({
        name: "candidates",
        description: "synthetic candidates",
        input: z.object({}),
        output: z.object({
          candidates: z.array(z.object({ name: z.string(), score: z.number() })),
          empty: z.object({}),
        }),
        appOutput: { schemaId: "test.candidates", schemaVersion: 1 },
        execute: async () => data,
      }),
      async (client) => {
        const listed = (await client.listTools()).tools[0];
        assert.equal(listed?.outputSchema?.type, "object");
        assert.deepEqual(listed?._meta?.["roll/appOutput"], {
          schemaId: "test.candidates",
          schemaVersion: 1,
          remoteReadable: false,
        });
        const result = await client.callTool({ name: "candidates", arguments: {} });
        assert.deepEqual(result.structuredContent, data);
        assert.equal(result.isError, undefined);
      },
    );
  });

  it("retains completed execution evidence when output validation fails after a side effect", async () => {
    let count = 0;
    const malformed: unknown = { count: "bad" };
    await withClient(
      {
        name: "effect",
        description: "effect",
        input: z.object({}),
        output: z.object({ count: z.number() }),
        appOutput: { schemaId: "test.effect", schemaVersion: 1 },
        execute: async () => {
          count += 1;
          return malformed;
        },
      },
      async (client) => {
        await client.listTools(); // Ensures automatic MCP output validation is active.
        const result = await client.callTool({ name: "effect", arguments: {} });
        assert.equal(count, 1);
        assert.equal(result.structuredContent, undefined);
        assert.deepEqual(result._meta, {
          "roll/appOutputStatus": "invalid",
          "roll/executionStatus": "completed",
        });
      },
    );
  });

  it("does not truncate oversized data or silently strip undeclared properties", async () => {
    for (const [data, expected] of [
      [{ value: "字".repeat(100000) }, "too_large"],
      [{ value: "ok", secret: "private" }, "invalid"],
    ] as const) {
      const tool = {
        name: "result",
        description: "result",
        input: z.object({}),
        output: z.object({ value: z.string() }),
        appOutput: { schemaId: "test.result", schemaVersion: 1 },
        execute: async () => data,
      };
      const result = await executeToolForMcp(tool, TEST_CONTEXT, {});
      assert.equal(result._meta?.["roll/appOutputStatus"], expected);
      assert.equal(result.structuredContent, undefined);
      assert.ok(!result.content[0].text.includes("private"));
    }
  });

  it("rejects unrepresentable nested transformations before business execution", async () => {
    let count = 0;
    const tool = defineTool({
      name: "transform",
      description: "transform",
      input: z.object({}),
      output: z.object({ name: z.string().transform((v) => v.trim()) }),
      appOutput: { schemaId: "test.transform", schemaVersion: 1 },
      execute: async () => {
        count += 1;
        return { name: "name" };
      },
    });
    const server = new McpServer({ name: "transform", version: "1" });
    assert.throws(() => registerTool(server, tool, TEST_CONTEXT), /cannot represent/);
    await assert.rejects(executeToolForMcp(tool, TEST_CONTEXT, {}), /cannot represent/);
    assert.equal(count, 0);
  });

  it("rejects refinements, overwrites and defaults that JSON Schema cannot enforce", async () => {
    const schemas = [
      z.object({ count: z.number() }).refine(({ count }) => count > 0),
      z.object({
        count: z.number().superRefine((count, ctx) => {
          if (count <= 0) ctx.addIssue({ code: "custom", message: "positive only" });
        }),
      }),
      z.object({ name: z.string().trim() }),
      z.object({ name: z.string().regex(/name/i) }),
      z.object({ count: z.number().default(1) }),
      z.object({ count: z.number().prefault(1) }),
      z.object({ count: z.coerce.number() }),
      z.object({ count: z.number() }).check(z.property("count", z.number().positive())),
      z.object({ id: z.string().check(z.stringFormat("uuid", (value) => value.startsWith("a"))) }),
    ];
    let executions = 0;
    for (const output of schemas) {
      const tool = {
        name: "unrepresentable",
        description: "unrepresentable output",
        input: z.object({}),
        output,
        appOutput: { schemaId: "test.unrepresentable", schemaVersion: 1 },
        execute: async () => {
          executions += 1;
          return { count: 1, name: "name" };
        },
      };
      const server = new McpServer({ name: "unrepresentable", version: "1" });
      try {
        assert.throws(
          () => registerTool(server, tool, TEST_CONTEXT),
          /cannot represent|does not support/,
        );
        await assert.rejects(
          executeToolForMcp(tool, TEST_CONTEXT, {}),
          /cannot represent|does not support/,
        );
      } finally {
        await server.close();
      }
    }
    assert.equal(executions, 0);
  });

  it("leaves legacy tool results text-only even when output validation would fail", async () => {
    await withClient(
      {
        name: "legacy",
        description: "legacy",
        input: z.object({}),
        output: z.object({ count: z.number() }),
        execute: async () => ({ count: "historically unchecked" }),
      },
      async (client) => {
        const listed = (await client.listTools()).tools[0];
        assert.equal(listed?.outputSchema, undefined);
        const result = await client.callTool({ name: "legacy", arguments: {} });
        assert.equal(result.structuredContent, undefined);
        assert.equal(result._meta, undefined);
        assert.equal(result.isError, undefined);
      },
    );
  });

  it("rejects malformed reserved browser metadata without invoking the tool or falling back", async () => {
    const observed: Array<AgentContext["hostContext"]> = [];
    const tool = defineTool({
      name: "browser_context",
      description: "test routing",
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      execute: async (_input, ctx) => {
        observed.push(ctx.hostContext);
        return { ok: true };
      },
    });
    const desktopBrowser = {
      bridgeUrl: "http://127.0.0.1:3000",
      authToken: "roll-call-v1.secret-ticket",
      threadId: "private-thread",
      turnId: "private-turn",
    };
    await withClient(tool, async (client) => {
      const request = { name: tool.name, arguments: {} };
      for (const value of [
        null,
        { ...desktopBrowser, unexpected: "sensitive" },
        { ...desktopBrowser, bridgeUrl: "file:///private" },
        { ...desktopBrowser, bridgeUrl: "http://example.org/" },
        { ...desktopBrowser, bridgeUrl: "http://127.0.0.1/?token=secret" },
        { ...desktopBrowser, authToken: " " },
        { ...desktopBrowser, authToken: "secret-ticket" },
        { ...desktopBrowser, turnId: undefined },
        { ...desktopBrowser, turnId: " " },
        { ...desktopBrowser, threadId: "" },
      ]) {
        const result = await client.callTool({
          ...request,
          _meta: { "roll/desktopBrowser": value },
        });
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result.content), /DESKTOP_BRIDGE_UNAVAILABLE/);
        assert.doesNotMatch(JSON.stringify(result), /secret-ticket|private|unexpected|sensitive/);
      }
      assert.deepEqual(observed, []);
      const external = await client.callTool({ ...request, _meta: { other: true } });
      assert.equal(external.isError, undefined);
      assert.deepEqual(observed, [undefined]);
    });

    const ctx = { ...TEST_CONTEXT, hostContext: { desktopBrowser } };
    const rejected = await executeToolForMcp(
      tool,
      ctx,
      {},
      { meta: { "roll/desktopBrowser": {} } },
    );
    assert.equal(rejected.isError, true);
    assert.equal(observed.length, 1);
    await executeToolForMcp(tool, ctx, {});
    assert.deepEqual(observed, [undefined, ctx.hostContext]);
  });

  it("mounts trusted extra._meta['roll/desktopBrowser'] as frozen ctx.hostContext and ignores forged model arguments", async () => {
    const observedHostContexts: Array<AgentContext["hostContext"]> = [];
    const observedInputs: unknown[] = [];

    const tool = defineTool({
      name: "desktop_ctx_probe",
      description: "probe desktop host context",
      input: z.object({
        pageId: z.string().optional(),
        _meta: z.unknown().optional(),
        hostContext: z.unknown().optional(),
        desktopBrowser: z.unknown().optional(),
      }),
      output: z.object({ ok: z.boolean() }),
      execute: async (input, ctx) => {
        observedInputs.push(input);
        observedHostContexts.push(ctx.hostContext);
        return { ok: true };
      },
    });

    const server = new McpServer({ name: "sdk-desktop-meta-test", version: "0.0.1" });
    registerTool(server, tool, TEST_CONTEXT);
    const client = new Client({ name: "sdk-desktop-meta-client", version: "0.0.1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1) 无可信 _meta，即使模型在 arguments 里伪造 _meta / hostContext / desktopBrowser 也无法伪造
      await client.callTool({
        name: "desktop_ctx_probe",
        arguments: {
          pageId: "tab-1",
          _meta: {
            "roll/desktopBrowser": {
              bridgeUrl: "http://127.0.0.1:9999",
              authToken: "forged-token",
              threadId: "forged-thread",
            },
          },
          hostContext: {
            desktopBrowser: {
              bridgeUrl: "http://127.0.0.1:9999",
              authToken: "forged-token",
              threadId: "forged-thread",
            },
          },
          desktopBrowser: {
            bridgeUrl: "http://127.0.0.1:9999",
            authToken: "forged-token",
            threadId: "forged-thread",
          },
        },
      });
      assert.equal(observedHostContexts[0], undefined);
      assert.equal((observedInputs[0] as { pageId?: string }).pageId, "tab-1");

      // 2) 宿主通过 MCP request _meta 注入受信任凭据，即使 arguments 同时带伪造字段也只取 _meta 且只读不可篡改
      await client.callTool({
        name: "desktop_ctx_probe",
        arguments: {
          pageId: "tab-1",
          desktopBrowser: {
            bridgeUrl: "http://127.0.0.1:1111",
            authToken: "evil",
            threadId: "evil-thread",
          },
        },
        _meta: {
          "roll/desktopBrowser": {
            bridgeUrl: "http://127.0.0.1:45123",
            authToken: "roll-call-v1.trusted-token",
            threadId: "thread-trusted",
            turnId: "turn-9",
          },
        },
      });

      const trustedHostContext = observedHostContexts[1];
      assert.ok(trustedHostContext !== undefined);
      assert.deepEqual(trustedHostContext, {
        desktopBrowser: {
          bridgeUrl: "http://127.0.0.1:45123",
          authToken: "roll-call-v1.trusted-token",
          threadId: "thread-trusted",
          turnId: "turn-9",
        },
      });
      assert.equal(Object.isFrozen(trustedHostContext), true);
      assert.equal(Object.isFrozen(trustedHostContext.desktopBrowser), true);
      assert.equal(Reflect.set(trustedHostContext, "desktopBrowser", undefined), false);
      assert.ok(trustedHostContext.desktopBrowser !== undefined);
      assert.equal(Reflect.set(trustedHostContext.desktopBrowser, "authToken", "mutated"), false);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

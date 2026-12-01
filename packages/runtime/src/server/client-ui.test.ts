import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type {
  LanguageModelV4CallOptions,
  LanguageModelV4FinishReason,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import {
  RUNTIME_EVENT_NOTIFICATION,
  RUNTIME_METHODS,
  RUNTIME_SERVER_REQUEST_CANCEL_NOTIFICATION,
  RUNTIME_SERVER_REQUEST_METHODS,
  interactionIdSchema,
  runtimeInstanceIdSchema,
  threadIdSchema,
  turnIdSchema,
  type ClientUiRequestParams,
  type RuntimeEventEnvelope,
} from "@roll-agent/protocol";
import { AgentSession } from "../engine/agent-session.ts";
import { CAPABILITY_TURN_ORIGIN_KINDS } from "../engine/capability-manifest.ts";
import { ConversationEngine } from "../engine/conversation-engine.ts";
import { runtimeSettingsSchema } from "../host-contracts/runtime-settings.ts";
import { DefaultToolPolicy } from "../policy/default-policy.ts";
import { RuntimeService } from "../service/runtime-service.ts";
import { ThreadStore } from "../store/thread-store.ts";
import {
  DEFAULT_CLIENT_UI_REQUEST_TIMEOUT_MS,
  RuntimeClientRequestCoordinator,
  RuntimeClientRequestExpiredError,
  createRuntimeClientResponderId,
} from "./runtime-client-request-coordinator.ts";
import { RuntimeServer } from "./runtime-server.ts";
import {
  isRequest,
  type JsonRpcConnection,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
} from "./protocol.ts";

const STOP: LanguageModelV4FinishReason = { unified: "stop", raw: "stop" };
const TOOL_CALLS: LanguageModelV4FinishReason = { unified: "tool-calls", raw: "tool-calls" };
const settings = runtimeSettingsSchema.parse({});

function usage() {
  return {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  };
}

function streamStep(chunks: LanguageModelV4StreamPart[]) {
  return {
    stream: simulateReadableStream<LanguageModelV4StreamPart>({
      chunks,
      initialDelayInMs: null,
      chunkDelayInMs: null,
    }),
  };
}

interface DuplexPair {
  readonly serverConn: JsonRpcConnection;
  readonly clientConn: JsonRpcConnection;
  disconnect(): void;
}

function createDuplexPair(): DuplexPair {
  const serverListeners: Array<(message: JsonRpcMessage) => void> = [];
  const clientListeners: Array<(message: JsonRpcMessage) => void> = [];
  const serverCloseListeners: Array<() => void> = [];
  const clientCloseListeners: Array<() => void> = [];
  let closed = false;

  const disconnect = (): void => {
    if (closed) return;
    closed = true;
    for (const fn of [...serverCloseListeners]) fn();
    for (const fn of [...clientCloseListeners]) fn();
  };

  return {
    serverConn: {
      send(message) {
        if (closed) return;
        queueMicrotask(() => {
          if (closed) return;
          for (const listener of clientListeners) listener(message);
        });
      },
      onMessage(listener) {
        serverListeners.push(listener);
      },
      onClose(listener) {
        serverCloseListeners.push(listener);
      },
      close() {
        disconnect();
      },
    },
    clientConn: {
      send(message) {
        if (closed) return;
        queueMicrotask(() => {
          if (closed) return;
          for (const listener of serverListeners) listener(message);
        });
      },
      onMessage(listener) {
        clientListeners.push(listener);
      },
      onClose(listener) {
        clientCloseListeners.push(listener);
      },
      close() {
        disconnect();
      },
    },
    disconnect,
  };
}

function createRpcClient(connection: JsonRpcConnection) {
  const pending = new Map<
    JsonRpcId,
    { resolve: (value: unknown) => void; reject: (error: unknown) => void }
  >();
  const events: RuntimeEventEnvelope[] = [];
  const cancellations: Array<{ readonly interactionId: string; readonly reason: string }> = [];
  let serverRequestHandler: ((request: JsonRpcRequest) => Promise<unknown> | unknown) | undefined;

  connection.onMessage((message) => {
    if (isRequest(message)) {
      if (serverRequestHandler === undefined) {
        connection.send({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32_601, message: "Method not found" },
        });
        return;
      }
      Promise.resolve(serverRequestHandler(message)).then(
        (result) => {
          if (result !== undefined) {
            connection.send({ jsonrpc: "2.0", id: message.id, result });
          }
        },
        (error: unknown) => {
          connection.send({
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32_603,
              message: error instanceof Error ? error.message : String(error),
            },
          });
        },
      );
      return;
    }
    if ("method" in message && !("id" in message)) {
      const notification = message as JsonRpcNotification;
      if (notification.method === RUNTIME_EVENT_NOTIFICATION) {
        events.push(notification.params as RuntimeEventEnvelope);
      } else if (notification.method === RUNTIME_SERVER_REQUEST_CANCEL_NOTIFICATION) {
        cancellations.push(
          notification.params as { readonly interactionId: string; readonly reason: string },
        );
      }
      return;
    }
    if (
      !("method" in message) &&
      "id" in message &&
      (typeof message.id === "string" || typeof message.id === "number")
    ) {
      const entry = pending.get(message.id);
      if (entry !== undefined) {
        pending.delete(message.id);
        if ("error" in message) {
          entry.reject(message.error);
        } else {
          entry.resolve(message.result);
        }
      }
    }
  });

  let nextId = 1;
  return {
    events,
    cancellations,
    onServerRequest(handler: (request: JsonRpcRequest) => Promise<unknown> | unknown) {
      serverRequestHandler = handler;
    },
    request<TResult = unknown>(method: string, params: unknown): Promise<TResult> {
      const id = nextId++;
      return new Promise<TResult>((resolve, reject) => {
        pending.set(id, {
          resolve: (value) => resolve(value as TResult),
          reject,
        });
        connection.send({ jsonrpc: "2.0", id, method, params });
      });
    },
  };
}

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (predicate()) return;
  throw new Error(`Timed out waiting for ${label}`);
}

test("RuntimeClientRequestCoordinator excludes clientUi.request from pendingInteractions, fails immediately when unnegotiated and defaults to 15s timeout", async () => {
  const clockMs = Date.parse("2026-11-30T12:00:00.000Z");
  const coordinator = new RuntimeClientRequestCoordinator({ now: () => clockMs });
  const runtimeScope = runtimeInstanceIdSchema.parse(randomUUID());
  const responderId = createRuntimeClientResponderId();
  const outbound: JsonRpcMessage[] = [];

  const detach = coordinator.attachResponder(
    {
      id: responderId,
      scopeId: runtimeScope,
      send: (msg) => outbound.push(msg),
      close: () => {},
    },
    { acceptedServerRequestMethods: [], capabilitiesAcknowledged: false },
  );

  // Unnegotiated clientUi.request rejects immediately even before capability ACK.
  const unnegotiated = coordinator.request(
    RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest,
    {
      interactionId: interactionIdSchema.parse(randomUUID()),
      threadId: threadIdSchema.parse(randomUUID()),
      turnId: turnIdSchema.parse(randomUUID()),
      sensitivity: "normal",
      operation: "snapshot",
    },
    {
      key: "ui-unnegotiated",
      scopeId: runtimeScope,
      eligibleResponderId: responderId,
      protocolVersion: "1.8",
    },
  );
  await assert.rejects(unnegotiated.result, /未协商/u);

  // Negotiate clientUi.request and verify default 15s deadline + empty pendingInteractions.
  coordinator.setResponderServerRequestMethods(
    responderId,
    [RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest],
    "enable client-ui",
  );
  const threadId = threadIdSchema.parse(randomUUID());
  const inFlight = coordinator.request(
    RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest,
    {
      interactionId: interactionIdSchema.parse(randomUUID()),
      threadId,
      turnId: turnIdSchema.parse(randomUUID()),
      sensitivity: "normal",
      operation: "snapshot",
      includeCatalog: true,
    },
    {
      key: "ui-default-timeout",
      scopeId: runtimeScope,
      eligibleResponderId: responderId,
      protocolVersion: "1.8",
    },
  );

  assert.equal(outbound.length, 1);
  const sentReq = outbound[0] as JsonRpcRequest;
  assert.equal(sentReq.method, RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest);
  const sentParams = sentReq.params as ClientUiRequestParams;
  assert.equal(Date.parse(sentParams.expiresAt) - clockMs, DEFAULT_CLIENT_UI_REQUEST_TIMEOUT_MS);
  assert.deepEqual(coordinator.getPendingInteractionProjections(responderId, threadId), []);

  // Detach cancels immediately.
  detach();
  await assert.rejects(inFlight.result, /已关闭/u);

  // Verify 15s expiration timer fires when clock advances.
  const responderId2 = createRuntimeClientResponderId();
  coordinator.attachResponder(
    {
      id: responderId2,
      scopeId: runtimeScope,
      send: () => {},
      close: () => {},
    },
    {
      acceptedServerRequestMethods: [RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest],
      capabilitiesAcknowledged: true,
    },
  );
  let shortClock = Date.parse("2026-11-30T12:00:00.000Z");
  const fastCoordinator = new RuntimeClientRequestCoordinator({ now: () => shortClock });
  fastCoordinator.attachResponder(
    {
      id: responderId2,
      scopeId: runtimeScope,
      send: () => {},
      close: () => {},
    },
    {
      acceptedServerRequestMethods: [RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest],
      capabilitiesAcknowledged: true,
    },
  );
  const shortDeadline = new Date(shortClock + 25).toISOString();
  const expiring = fastCoordinator.request(
    RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest,
    {
      interactionId: interactionIdSchema.parse(randomUUID()),
      threadId,
      turnId: turnIdSchema.parse(randomUUID()),
      expiresAt: shortDeadline,
      sensitivity: "normal",
      operation: "snapshot",
    },
    {
      key: "ui-expiring",
      scopeId: runtimeScope,
      eligibleResponderId: responderId2,
      protocolVersion: "1.8",
      expiresAt: shortDeadline,
    },
  );
  shortClock += 30;
  await assert.rejects(expiring.result, RuntimeClientRequestExpiredError);
});

test("Protocol 1.8 RuntimeServer hides client UI tools until negotiated, keeps activeTurn running without pendingInteractions, emits capabilities.changed and degrades on withdrawal", async () => {
  const storeDir = mkdtempSync(join(tmpdir(), "roll-client-ui-server-"));
  const store = new ThreadStore(storeDir);
  const capturedCalls: LanguageModelV4CallOptions[] = [];
  let stepIndex = 0;

  const modelSteps: LanguageModelV4StreamPart[][] = [
    // Turn 1 (before clientUi capability): plain text response
    [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "plain-reply" },
      { type: "text-end", id: "t1" },
      { type: "finish", usage: usage(), finishReason: STOP },
    ],
    // Turn 2 Step 1 (with clientUi capability): call inspect
    [
      { type: "stream-start", warnings: [] },
      {
        type: "tool-call",
        toolCallId: "ui-inspect-1",
        toolName: "roll__client_ui_inspect",
        input: JSON.stringify({ includeCatalog: true }),
      },
      { type: "finish", usage: usage(), finishReason: TOOL_CALLS },
    ],
    // Turn 2 Step 2: call update (returns rejected with issues)
    [
      { type: "stream-start", warnings: [] },
      {
        type: "tool-call",
        toolCallId: "ui-update-1",
        toolName: "roll__client_ui_update",
        input: JSON.stringify({
          operation: "patch",
          summary: "打开工作台",
          expectedRevision: 1,
          payload: {
            kind: "workbench",
            open: true,
            surface: { mode: "declarative", specVersion: 1, root: { type: "BadWidget" } },
          },
        }),
      },
      { type: "finish", usage: usage(), finishReason: TOOL_CALLS },
    ],
    // Turn 2 Step 3: finish after reading rejected issues
    [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "t2" },
      { type: "text-delta", id: "t2", delta: "ui-done" },
      { type: "text-end", id: "t2" },
      { type: "finish", usage: usage(), finishReason: STOP },
    ],
    // Turn 3 Step 1: in-flight client_ui_inspect while capability is withdrawn
    [
      { type: "stream-start", warnings: [] },
      {
        type: "tool-call",
        toolCallId: "ui-inspect-withdrawn",
        toolName: "roll__client_ui_inspect",
        input: JSON.stringify({ includeCatalog: false }),
      },
      { type: "finish", usage: usage(), finishReason: TOOL_CALLS },
    ],
    // Turn 3 Step 2: graceful finish after unavailable
    [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "t3" },
      { type: "text-delta", id: "t3", delta: "degraded-cleanly" },
      { type: "text-end", id: "t3" },
      { type: "finish", usage: usage(), finishReason: STOP },
    ],
  ];

  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      capturedCalls.push(options);
      const chunks = modelSteps[stepIndex] ?? modelSteps.at(-1) ?? [];
      stepIndex += 1;
      return streamStep(chunks);
    },
  });

  const engine = new ConversationEngine({
    provider: "mock",
    modelName: "mock",
    settings,
    model,
    sources: [],
    policy: new DefaultToolPolicy(),
    store,
  });
  const service = new RuntimeService(engine, store, { runtimeVersion: "1.8-test" });
  const pair = createDuplexPair();
  const server = new RuntimeServer(engine, pair.serverConn, { runtimeService: service });
  const client = createRpcClient(pair.clientConn);

  try {
    const init = await client.request<{
      readonly protocolVersion: string;
      readonly features: readonly string[];
    }>(RUNTIME_METHODS.initialize, {
      protocolVersions: ["1.8", "1.7"],
      client: { name: "desktop-mvp", version: "1.0.0" },
    });
    assert.equal(init.protocolVersion, "1.8");
    assert.equal(init.features.includes("client-ui"), true);

    // Revision 1: empty capabilities -> client UI tools must stay hidden!
    await client.request(RUNTIME_METHODS.clientCapabilitiesSet, {
      revision: 1,
      serverRequestMethods: [],
    });

    const created = await client.request<{ readonly thread: { readonly id: string } }>(
      RUNTIME_METHODS.threadCreate,
      { requestId: randomUUID(), title: "UI Test" },
    );
    const threadId = created.thread.id;
    await client.request(RUNTIME_METHODS.threadOpen, { threadId });

    const turn1 = randomUUID();
    await client.request(RUNTIME_METHODS.turnStart, {
      requestId: randomUUID(),
      threadId,
      turnId: turn1,
      input: { text: "hello" },
    });
    await waitUntil(
      () =>
        client.events.some(
          (envelope) => envelope.turnId === turn1 && envelope.event.type === "turn.completed",
        ),
      "turn1 completed",
    );

    const call1Tools = (capturedCalls[0]?.tools ?? []).map((entry) => entry.name);
    assert.equal(call1Tools.includes("roll__client_ui_inspect"), false);
    assert.equal(call1Tools.includes("roll__client_ui_update"), false);
    const call1System = JSON.stringify(capturedCalls[0]?.prompt ?? []);
    assert.equal(call1System.includes("# 客户端界面与自由工作台"), false);

    // Revision 2: dynamically enable clientUi.request on an open session -> emits capabilities.changed
    const capAck2 = await client.request<{
      readonly acceptedServerRequestMethods: readonly string[];
    }>(RUNTIME_METHODS.clientCapabilitiesSet, {
      revision: 2,
      serverRequestMethods: [RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest],
    });
    assert.deepEqual(capAck2.acceptedServerRequestMethods, [
      RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest,
    ]);
    await waitUntil(
      () => client.events.some((envelope) => envelope.event.type === "capabilities.changed"),
      "capabilities.changed emitted",
    );

    let releaseInspectGate: (() => void) | undefined;
    let inspectArrived = false;
    let holdNextInspectForWithdrawal = false;
    let capturedPatchExpectedRevision: number | undefined;

    client.onServerRequest(async (req) => {
      assert.equal(req.method, RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest);
      const params = req.params as ClientUiRequestParams;
      if (params.operation === "snapshot") {
        if (holdNextInspectForWithdrawal) {
          inspectArrived = true;
          await new Promise<void>(() => {
            // Wait to be cancelled by capability withdrawal
          });
          return undefined;
        }
        inspectArrived = true;
        await new Promise<void>((resolve) => {
          releaseInspectGate = resolve;
        });
        return {
          status: "ok",
          revision: 1,
          snapshot: {
            capabilities: {
              shellTokens: ["--accent"],
              workbenchModes: ["declarative"],
              catalog: { DataTable: {} },
            },
            shell: { density: "comfortable" },
            workbench: { open: false },
          },
        };
      }
      if (params.operation === "patch") {
        capturedPatchExpectedRevision = params.expectedRevision;
      }
      return {
        status: "rejected",
        reason: "不支持的组件 BadWidget",
        issues: [{ path: "payload.surface.root.type", message: "Unknown widget BadWidget" }],
      };
    });

    const turn2 = randomUUID();
    await client.request(RUNTIME_METHODS.turnStart, {
      requestId: randomUUID(),
      threadId,
      turnId: turn2,
      input: { text: "定制工作台" },
    });

    await waitUntil(() => inspectArrived, "inspect request arrived at client");

    // While clientUi.request is in-flight: activeTurn.status MUST remain "running" and pendingInteractions MUST be []!
    const midTurnSnapshot = await client.request<{
      readonly activeTurn?: { readonly status: string };
      readonly pendingInteractions: readonly unknown[];
    }>(RUNTIME_METHODS.threadSnapshot, { threadId, limit: 20 });
    assert.equal(midTurnSnapshot.activeTurn?.status, "running");
    assert.deepEqual(midTurnSnapshot.pendingInteractions, []);

    releaseInspectGate?.();

    await waitUntil(
      () =>
        client.events.some(
          (envelope) => envelope.turnId === turn2 && envelope.event.type === "turn.completed",
        ),
      "turn2 completed",
    );
    assert.equal(
      client.events.some((envelope) => envelope.event.type === "approval.required"),
      false,
    );

    assert.equal(capturedPatchExpectedRevision, 1);
    const turn2ToolEvents = client.events.filter(
      (
        envelope,
      ): envelope is RuntimeEventEnvelope & {
        readonly event: Extract<RuntimeEventEnvelope["event"], { readonly type: "tool.completed" }>;
      } => envelope.turnId === turn2 && envelope.event.type === "tool.completed",
    );
    assert.equal(turn2ToolEvents.length, 2);
    assert.equal(turn2ToolEvents[0]?.event.toolCallId, "ui-inspect-1");
    assert.equal(turn2ToolEvents[0]?.event.outcome?.kind, "success");
    assert.equal(turn2ToolEvents[1]?.event.toolCallId, "ui-update-1");
    assert.equal(turn2ToolEvents[1]?.event.outcome?.kind, "invalid_input");

    // Model saw client UI tools + system prompt section, and received rejected issues intact
    const turn2CallTools = (capturedCalls[1]?.tools ?? []).map((entry) => entry.name);
    assert.equal(turn2CallTools.includes("roll__client_ui_inspect"), true);
    assert.equal(turn2CallTools.includes("roll__client_ui_update"), true);
    assert.equal(
      JSON.stringify(capturedCalls[1]?.prompt ?? []).includes("# 客户端界面与自由工作台"),
      true,
    );
    const step3PromptText = JSON.stringify(capturedCalls[3]?.prompt ?? []);
    assert.equal(step3PromptText.includes("Unknown widget BadWidget"), true);
    assert.equal(step3PromptText.includes("payload.surface.root.type"), true);

    // Turn 3: withdraw clientUi.request while request is in-flight -> cancels request and degrades to status="unavailable"
    inspectArrived = false;
    holdNextInspectForWithdrawal = true;
    const turn3 = randomUUID();
    await client.request(RUNTIME_METHODS.turnStart, {
      requestId: randomUUID(),
      threadId,
      turnId: turn3,
      input: { text: "再次读取快照" },
    });
    await waitUntil(() => inspectArrived, "turn3 inspect arrived");

    await client.request(RUNTIME_METHODS.clientCapabilitiesSet, {
      revision: 3,
      serverRequestMethods: [],
    });

    await waitUntil(
      () =>
        client.events.some(
          (envelope) => envelope.turnId === turn3 && envelope.event.type === "turn.completed",
        ),
      "turn3 completed cleanly after withdrawal",
    );
    assert.equal(client.cancellations.length >= 1, true);
    const turn3ToolEvents = client.events.filter(
      (
        envelope,
      ): envelope is RuntimeEventEnvelope & {
        readonly event: Extract<RuntimeEventEnvelope["event"], { readonly type: "tool.completed" }>;
      } => envelope.turnId === turn3 && envelope.event.type === "tool.completed",
    );
    assert.equal(turn3ToolEvents.length, 1);
    assert.equal(turn3ToolEvents[0]?.event.outcome?.kind, "tool_failed");
    const finalCallPrompt = JSON.stringify(capturedCalls.at(-1)?.prompt ?? []);
    assert.equal(finalCallPrompt.includes("unavailable"), true);
  } finally {
    await server.abortAll();
    await engine.dispose();
    store.close();
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test("Protocol 1.7 connection ignores clientUi.request in capability negotiation and unattended turns hide client UI tools", async () => {
  // 1. Verify Protocol 1.7 filters out clientUi.request
  const storeDir = mkdtempSync(join(tmpdir(), "roll-client-ui-v17-"));
  const store = new ThreadStore(storeDir);
  const model = new MockLanguageModelV4({
    doStream: async () =>
      streamStep([
        { type: "stream-start", warnings: [] },
        { type: "finish", usage: usage(), finishReason: STOP },
      ]),
  });
  const engine = new ConversationEngine({
    provider: "mock",
    modelName: "mock",
    settings,
    model,
    sources: [],
    policy: new DefaultToolPolicy(),
    store,
  });
  const service = new RuntimeService(engine, store);
  const pair = createDuplexPair();
  const server = new RuntimeServer(engine, pair.serverConn, { runtimeService: service });
  const client = createRpcClient(pair.clientConn);

  try {
    const init = await client.request<{ readonly protocolVersion: string }>(
      RUNTIME_METHODS.initialize,
      {
        protocolVersions: ["1.7"],
        client: { name: "legacy-v17", version: "1.0.0" },
      },
    );
    assert.equal(init.protocolVersion, "1.7");

    const ack = await client.request<{
      readonly acceptedServerRequestMethods: readonly string[];
    }>(RUNTIME_METHODS.clientCapabilitiesSet, {
      revision: 1,
      serverRequestMethods: [RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest],
    });
    assert.deepEqual(ack.acceptedServerRequestMethods, []);
  } finally {
    await server.abortAll();
    await engine.dispose();
    store.close();
    rmSync(storeDir, { recursive: true, force: true });
  }

  // 2. Verify AgentSession hides client UI tools on unattended turns even when clientUiAvailable is true
  const unattendedCalls: LanguageModelV4CallOptions[] = [];
  const unattendedSession = new AgentSession({
    id: "sess-unattended-check",
    model: new MockLanguageModelV4({
      doStream: async (options) => {
        unattendedCalls.push(options);
        return streamStep([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "u1" },
          { type: "text-delta", id: "u1", delta: "scheduled-done" },
          { type: "text-end", id: "u1" },
          { type: "finish", usage: usage(), finishReason: STOP },
        ]);
      },
    }),
    sources: [],
    maxSteps: 4,
    resolveDynamicCapabilityContext: () => ({
      origin: {
        kind: CAPABILITY_TURN_ORIGIN_KINDS.scheduled,
        scheduleId: "sched-1",
        invocationId: "inv-1",
        scheduledFor: "2026-11-30T12:00:00.000Z",
        unattended: true,
      },
    }),
  });

  unattendedSession.setClientUiHandler(async () => ({ status: "ok", revision: 1 }));
  unattendedSession.setClientUiAvailable(true);
  assert.equal(
    unattendedSession
      .getCapabilityManifest()
      .tools.some((tool) => tool.id === "roll__client_ui_inspect"),
    true,
  );

  for await (const event of unattendedSession.send("run scheduled check")) {
    assert.ok(event.type.length > 0);
  }

  const unattendedTools = (unattendedCalls[0]?.tools ?? []).map((entry) => entry.name);
  assert.equal(unattendedTools.includes("roll__client_ui_inspect"), false);
  assert.equal(unattendedTools.includes("roll__client_ui_update"), false);
  assert.equal(
    JSON.stringify(unattendedCalls[0]?.prompt ?? []).includes("# 客户端界面与自由工作台"),
    false,
  );
  assert.equal(
    unattendedSession
      .getCapabilityTurnContext()
      ?.effectiveToolIds.includes("roll__client_ui_inspect"),
    false,
  );
  await unattendedSession.close();
});

test("embedded AgentSession enforces 15s client UI deadline, aborts signal and ignores late ok results", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  t.mock.timers.setTime(Date.parse("2026-12-01T12:00:00.000Z"));

  const capturedCalls: LanguageModelV4CallOptions[] = [];
  let modelStep = 0;
  const steps: LanguageModelV4StreamPart[][] = [
    [
      { type: "stream-start", warnings: [] },
      {
        type: "tool-call",
        toolCallId: "embedded-ui-timeout-1",
        toolName: "roll__client_ui_inspect",
        input: JSON.stringify({}),
      },
      { type: "finish", usage: usage(), finishReason: TOOL_CALLS },
    ],
    [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "txt-timeout" },
      { type: "text-delta", id: "txt-timeout", delta: "handled-timeout" },
      { type: "text-end", id: "txt-timeout" },
      { type: "finish", usage: usage(), finishReason: STOP },
    ],
  ];

  const session = new AgentSession({
    id: "sess-embedded-timeout",
    model: new MockLanguageModelV4({
      doStream: async (options) => {
        capturedCalls.push(options);
        const chunks = steps[modelStep] ?? steps.at(-1) ?? [];
        modelStep += 1;
        return streamStep(chunks);
      },
    }),
    sources: [],
    maxSteps: 4,
  });

  const handlerStarted = Promise.withResolvers<void>();
  let observedSignal: AbortSignal | undefined;
  let resolveLateHandler: ((result: { status: "ok"; revision: number }) => void) | undefined;

  session.setClientUiHandler(async (_operation, context) => {
    observedSignal = context.signal;
    handlerStarted.resolve();
    return await new Promise<{ status: "ok"; revision: number }>((resolve) => {
      resolveLateHandler = resolve;
    });
  });
  session.setClientUiAvailable(true);

  const collectedEvents: Array<{ readonly type: string }> = [];
  const turnPromise = (async () => {
    for await (const event of session.send("读取工作台快照")) {
      collectedEvents.push(event);
    }
  })();

  await handlerStarted.promise;
  assert.equal(observedSignal?.aborted, false);

  // Advance 14,999ms: still waiting before the 15s deadline.
  t.mock.timers.tick(14_999);
  await Promise.resolve();
  assert.equal(observedSignal?.aborted, false);

  // Advance past 15,000ms: AgentSession aborts signal and settles unavailable without waiting for rogue handler.
  t.mock.timers.tick(1);
  // Late handler tries to resolve "ok" after deadline; must be ignored.
  resolveLateHandler?.({ status: "ok", revision: 99 });

  await turnPromise;
  assert.equal(observedSignal?.aborted, true);

  const records = session.getToolExecutions();
  assert.equal(records.length, 1);
  assert.equal(records[0]?.outcome.kind, "tool_failed");
  const secondModelPrompt = JSON.stringify(capturedCalls[1]?.prompt ?? []);
  assert.equal(secondModelPrompt.includes("unavailable"), true);
  assert.equal(secondModelPrompt.includes("超时"), true);
  assert.equal(secondModelPrompt.includes('"revision":99'), false);

  await session.close();
});

test("embedded AgentSession settles immediately with withdrawal reason when setClientUiAvailable(false) is called on a hanging handler", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const startMs = Date.parse("2026-12-01T12:05:00.000Z");
  t.mock.timers.setTime(startMs);

  const capturedCalls: LanguageModelV4CallOptions[] = [];
  let modelStep = 0;
  const steps: LanguageModelV4StreamPart[][] = [
    [
      { type: "stream-start", warnings: [] },
      {
        type: "tool-call",
        toolCallId: "embedded-ui-withdraw-1",
        toolName: "roll__client_ui_inspect",
        input: JSON.stringify({}),
      },
      { type: "finish", usage: usage(), finishReason: TOOL_CALLS },
    ],
    [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "txt-withdraw" },
      { type: "text-delta", id: "txt-withdraw", delta: "handled-withdraw" },
      { type: "text-end", id: "txt-withdraw" },
      { type: "finish", usage: usage(), finishReason: STOP },
    ],
  ];

  const session = new AgentSession({
    id: "sess-embedded-withdraw",
    model: new MockLanguageModelV4({
      doStream: async (options) => {
        capturedCalls.push(options);
        const chunks = steps[modelStep] ?? steps.at(-1) ?? [];
        modelStep += 1;
        return streamStep(chunks);
      },
    }),
    sources: [],
    maxSteps: 4,
  });

  const handlerStarted = Promise.withResolvers<void>();
  let observedSignal: AbortSignal | undefined;

  session.setClientUiHandler(async (_operation, context) => {
    observedSignal = context.signal;
    handlerStarted.resolve();
    // Deliberately ignore context.signal and never settle!
    return await new Promise<never>(() => {});
  });
  session.setClientUiAvailable(true);

  const turnPromise = (async () => {
    for await (const event of session.send("读取工作台快照")) {
      assert.ok(event.type.length > 0);
    }
  })();

  await handlerStarted.promise;
  assert.equal(observedSignal?.aborted, false);

  // Withdraw capability without advancing fake clock at all (0ms elapsed, well before 15,000ms).
  session.setClientUiAvailable(false);
  assert.equal(observedSignal?.aborted, true);

  await turnPromise;
  assert.equal(Date.now(), startMs);

  const records = session.getToolExecutions();
  assert.equal(records.length, 1);
  assert.deepEqual(records[0]?.outcome, {
    kind: "tool_failed",
    reason: "当前客户端已撤销界面定制与工作台操作能力",
  });
  const secondModelPrompt = JSON.stringify(capturedCalls[1]?.prompt ?? []);
  assert.equal(secondModelPrompt.includes("当前客户端已撤销界面定制与工作台操作能力"), true);
  assert.equal(secondModelPrompt.includes("超时"), false);

  await session.close();
});

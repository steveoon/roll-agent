import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import {
  APPROVAL_DIFF_PREVIEW_KEY,
  APPROVAL_EXPLANATION_MAX_CHARS,
  APPROVAL_EXPLANATION_PREVIEW_KEY,
  FILE_CHANGE_DIFF_UNIFIED_MAX_CHARS,
  CLIENT_CAPABILITY_METHOD_MAX_COUNT,
  CLIENT_CAPABILITY_METHOD_MAX_CHARS,
  RUNTIME_EVENT_NOTIFICATION,
  RUNTIME_ERROR_CODES,
  RUNTIME_ERROR_CODES_V12,
  RUNTIME_METHODS,
  RUNTIME_PROTOCOL_CAPABILITIES,
  RUNTIME_PROTOCOL_REGISTRY,
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_SERVER_REQUEST_CANCEL_NOTIFICATION,
  RUNTIME_SERVER_REQUEST_METHODS,
  RUNTIME_SERVER_REQUEST_METHOD_VALUES,
  RUNTIME_SERVER_REQUEST_METHOD_VALUES_V11,
  RUNTIME_SERVER_REQUEST_METHOD_VALUES_V12,
  RUNTIME_V13_DEFAULT_REPLAY_BUFFER_BYTES,
  RUNTIME_V13_MAX_DURABLE_EVENT_RECORD_BYTES,
  RUNTIME_V13_MAX_DURABLE_EVENT_RECORDS,
  RUNTIME_V13_MIN_CLIENT_FRAME_BYTES,
  RUNTIME_V13_RECOVERY_SNAPSHOT_METADATA_MAX_CHARS,
  RUNTIME_V13_RECOVERY_SNAPSHOT_TIMESTAMP_MAX_CHARS,
  SUPPORTED_RUNTIME_PROTOCOL_VERSIONS,
  SUPPORTED_RUNTIME_PROTOCOL_VERSIONS_V11,
  SUPPORTED_RUNTIME_PROTOCOL_VERSIONS_V12,
  SUPPORTED_RUNTIME_PROTOCOL_VERSIONS_V13,
  SUPPORTED_RUNTIME_PROTOCOL_VERSIONS_V16,
  SUPPORTED_RUNTIME_PROTOCOL_VERSIONS_V17,
  CLIENT_UI_WORKBENCH_INTENTS,
  clientUiRequestParamsSchema,
  clientUiRequestResultSchema,
  clientUiSavedWorkbenchSummarySchema,
  clientUiWorkbenchIntentSchema,
  initializeResultV18Schema,
  runtimeEventEnvelopeV18Schema,
  USER_INPUT_CHOICE_OPTION_MAX_COUNT,
  USER_INPUT_CONTROL_ID_MAX_CHARS,
  USER_INPUT_CONTROL_MAX_COUNT,
  USER_INPUT_DESCRIPTION_MAX_CHARS,
  USER_INPUT_LABEL_MAX_CHARS,
  USER_INPUT_TEXT_MAX_CHARS,
  activeTurnV11Schema,
  activeTurnV12Schema,
  approvalIdSchema,
  approvalRequestParamsV12Schema,
  clientCapabilitiesSetParamsSchema,
  clientCapabilitiesSetResultSchema,
  compareRuntimeEventCursors,
  fileChangeDiffSchema,
  fileChangeDisplaySchema,
  getApprovalDiffPreview,
  getApprovalExplanation,
  getFileChangeDisplay,
  getRuntimeProtocolCapabilities,
  getRuntimeProtocolRegistry,
  initializeParamsSchema,
  initializeResultSchema,
  interactionIdSchema,
  isLatestRuntimeServerRequestMethod,
  isRuntimeMethodAvailable,
  isRuntimeServerRequestMethod,
  isRuntimeServerRequestMethodAvailable,
  isRuntimeServerRequestMethodRequired,
  normalizeUserInputResult,
  operationGetResultSchema,
  parseRuntimeMethodResult,
  parseRuntimeMethodResultForVersion,
  parseRuntimeServerRequestParams,
  parseRuntimeMethodParamsForVersion,
  parseRuntimeProtocolErrorDataForVersion,
  parseRuntimeServerRequestCancelParamsForVersion,
  parseRuntimeServerRequestParamsForVersion,
  parseRuntimeServerRequestResult,
  parseRuntimeServerRequestResultForVersion,
  pendingApprovalSchema,
  pendingInteractionProjectionSchema,
  pendingUserInputInteractionProjectionSchema,
  projectClientCapabilitiesSetResult,
  projectRuntimeEventEnvelopeForVersion,
  projectRuntimeServerRequestCancelParams,
  projectRuntimeServerRequestParams,
  projectThreadSnapshotForVersion,
  runtimeDurableEventV13Schema,
  runtimeEventEnvelopeSchema,
  runtimeEventEnvelopeV11Schema,
  runtimeEventEnvelopeV13Schema,
  runtimeEventEnvelopeV16Schema,
  runtimeEventEnvelopeV17Schema,
  runtimeEventCursorDistance,
  runtimeEventCursorSchema,
  runtimeEventIdSchema,
  runtimeEventsResumeParamsSchema,
  runtimeEventsResumeResultSchema,
  runtimeMethodSchemas,
  runtimeProtocolErrorDataSchema,
  runtimeServerRequestCancelParamsSchema,
  runtimeServerRequestCancelParamsV12Schema,
  runtimeServerRequestSchemas,
  threadSnapshotSchema,
  threadSnapshotParamsV12Schema,
  threadSnapshotParamsV13Schema,
  threadSnapshotV12Schema,
  threadSnapshotV11Schema,
  userInputFormSchema,
  userInputRequestParamsV12Schema,
  userInputResultSchema,
  type ApprovalId,
  type InteractionId,
  type LatestRuntimeServerRequestInput,
  type LatestRuntimeServerRequestParams,
  type LatestRuntimeServerRequestResult,
  type RuntimeProtocolVersion,
  type RuntimeEventCursor,
  type RuntimeEventId,
  type RuntimeServerRequestCancelParamsForVersion,
  type RuntimeServerRequestHandlers,
  type RuntimeServerRequestInputForSupportedVersions,
  type RuntimeServerRequestParamsForVersion,
  type RuntimeServerRequestParamsForSupportedVersions,
  type RuntimeServerRequestResultForSupportedVersions,
  type UserInputForm,
  type UserInputRequestParamsV12,
  type UserInputResult,
} from "./index.ts";

test("Runtime Protocol 1.3 frame and replay budgets cover the durable retention window", () => {
  assert.equal(RUNTIME_V13_MAX_DURABLE_EVENT_RECORD_BYTES, 16 * 1_024 * 1_024);
  assert.equal(RUNTIME_V13_MAX_DURABLE_EVENT_RECORDS, 10_000);
  assert.equal(RUNTIME_V13_MIN_CLIENT_FRAME_BYTES, 17 * 1_024 * 1_024);
  assert.equal(RUNTIME_V13_DEFAULT_REPLAY_BUFFER_BYTES, 32 * 1_024 * 1_024);

  const nearLimitEvent = {
    jsonrpc: "2.0",
    method: RUNTIME_EVENT_NOTIFICATION,
    params: runtimeEventEnvelopeV13Schema.parse({
      protocolVersion: "1.3",
      runtimeInstanceId: "00000000-0000-4000-8000-000000000001",
      sequence: Number.MAX_SAFE_INTEGER,
      timestamp: "2026-08-04T12:00:00.000Z",
      threadId: "00000000-0000-4000-8000-000000000002",
      turnId: "00000000-0000-4000-8000-000000000003",
      durability: "durable",
      eventId: "00000000-0000-4000-8000-000000000004",
      cursor:
        "rte1:00000000-0000-4000-8000-000000000005:9007199254740991:00000000-0000-4000-8000-000000000004",
      event: {
        type: "message.completed",
        streamId: "00000000-0000-4000-8000-000000000006",
        text: "x".repeat(RUNTIME_V13_MAX_DURABLE_EVENT_RECORD_BYTES - 4_096),
      },
    }),
  } as const;
  assert.ok(
    Buffer.byteLength(JSON.stringify(nearLimitEvent), "utf8") < RUNTIME_V13_MIN_CLIENT_FRAME_BYTES,
  );
});

const IDS = {
  runtime: "00000000-0000-4000-8000-000000000001",
  thread: "00000000-0000-4000-8000-000000000002",
  turn: "00000000-0000-4000-8000-000000000003",
  stream: "00000000-0000-4000-8000-000000000004",
  approval: "00000000-0000-4000-8000-000000000005",
  interaction: "00000000-0000-4000-8000-000000000006",
  event: "00000000-0000-4000-8000-000000000007",
  event2: "00000000-0000-4000-8000-000000000008",
  eventLog: "00000000-0000-4000-8000-000000000009",
} as const;

const CURSORS = {
  first: `rte1:${IDS.eventLog}:0:${IDS.event}`,
  second: `rte1:${IDS.eventLog}:1:${IDS.event2}`,
} as const;

function fixture(name: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/v1/${name}`, import.meta.url), "utf8"),
  ) as Record<string, unknown>;
}

function fixtureV12(name: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/v1.2/${name}`, import.meta.url), "utf8"),
  ) as Record<string, unknown>;
}

function fixtureV13(name: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/v1.3/${name}`, import.meta.url), "utf8"),
  ) as Record<string, unknown>;
}

function fixtureV14(name: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/v1.4/${name}`, import.meta.url), "utf8"),
  ) as Record<string, unknown>;
}

function parseNegotiatedCancel(
  version: RuntimeProtocolVersion,
  value: unknown,
): RuntimeServerRequestCancelParamsForVersion<RuntimeProtocolVersion> {
  return parseRuntimeServerRequestCancelParamsForVersion(version, value);
}

function parseNegotiatedApproval(
  version: Exclude<RuntimeProtocolVersion, "1.0">,
  value: unknown,
): RuntimeServerRequestParamsForVersion<
  Exclude<RuntimeProtocolVersion, "1.0">,
  typeof RUNTIME_SERVER_REQUEST_METHODS.approvalRequest
> {
  return parseRuntimeServerRequestParamsForVersion(
    version,
    RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
    value,
  );
}

function userInputRequestParams(controls: UserInputForm["controls"]): UserInputRequestParamsV12 {
  return userInputRequestParamsV12Schema.parse({
    interactionId: IDS.interaction,
    threadId: IDS.thread,
    turnId: IDS.turn,
    expiresAt: "2026-07-29T12:10:00.000Z",
    sensitivity: "normal",
    title: "部署配置",
    description: "请确认本次部署所需的普通配置，不要填写密码或 token。",
    controls,
  });
}

test("initialize advertises v1.8 first without changing the strict request shape", () => {
  const input = {
    protocolVersions: [...SUPPORTED_RUNTIME_PROTOCOL_VERSIONS],
    client: { name: "fixture-client", version: "1.0.0" },
  } as const;
  const parsed = initializeParamsSchema.parse(input);
  assert.equal(RUNTIME_PROTOCOL_VERSION, "1.8");
  assert.deepEqual(parsed.protocolVersions, [
    "1.8",
    "1.7",
    "1.6",
    "1.5",
    "1.4",
    "1.3",
    "1.2",
    "1.1",
    "1.0",
  ]);
  assert.deepEqual(SUPPORTED_RUNTIME_PROTOCOL_VERSIONS_V17, [
    "1.7",
    "1.6",
    "1.5",
    "1.4",
    "1.3",
    "1.2",
    "1.1",
    "1.0",
  ]);
  assert.deepEqual(SUPPORTED_RUNTIME_PROTOCOL_VERSIONS_V16, [
    "1.6",
    "1.5",
    "1.4",
    "1.3",
    "1.2",
    "1.1",
    "1.0",
  ]);
  assert.deepEqual(SUPPORTED_RUNTIME_PROTOCOL_VERSIONS_V13, ["1.3", "1.2", "1.1", "1.0"]);
  assert.deepEqual(SUPPORTED_RUNTIME_PROTOCOL_VERSIONS_V12, ["1.2", "1.1", "1.0"]);
  assert.deepEqual(SUPPORTED_RUNTIME_PROTOCOL_VERSIONS_V11, ["1.1", "1.0"]);
  for (const version of SUPPORTED_RUNTIME_PROTOCOL_VERSIONS) {
    assert.deepEqual(
      parseRuntimeMethodParamsForVersion(version, RUNTIME_METHODS.initialize, input),
      parsed,
    );
    assert.throws(() =>
      parseRuntimeMethodParamsForVersion(version, RUNTIME_METHODS.initialize, {
        ...parsed,
        serverRequestMethods: [RUNTIME_SERVER_REQUEST_METHODS.approvalRequest],
      }),
    );
  }
  assert.equal(
    initializeResultSchema.parse({
      protocolVersion: "1.0",
      runtimeInstanceId: IDS.runtime,
      server: {
        name: "fixture-runtime",
        version: "1.0.0",
        runtimeVersion: "1.0.0",
      },
      features: [],
      limits: {
        maxFrameBytes: 1,
        maxPageSize: 1,
        eventReplay: false,
        idempotencyCacheEntries: 1,
      },
    }).protocolVersion,
    "1.0",
  );
  const latestResult = initializeResultSchema.parse({
    protocolVersion: "1.3",
    runtimeInstanceId: IDS.runtime,
    server: {
      name: "fixture-runtime",
      version: "1.0.0",
      runtimeVersion: "1.0.0",
    },
    features: [],
    limits: {
      maxFrameBytes: 1,
      maxPageSize: 1,
      eventReplay: true,
      idempotencyCacheEntries: 1,
    },
  });
  assert.equal(
    parseRuntimeMethodResultForVersion("1.3", RUNTIME_METHODS.initialize, latestResult)
      .protocolVersion,
    "1.3",
  );
  assert.throws(() =>
    parseRuntimeMethodResultForVersion("1.1", RUNTIME_METHODS.initialize, latestResult),
  );
  assert.throws(() =>
    parseRuntimeMethodResultForVersion("1.1", RUNTIME_METHODS.initialize, {
      ...latestResult,
      protocolVersion: "1.4",
    }),
  );
  assert.equal(RUNTIME_EVENT_NOTIFICATION, "runtime.event");
});

test("protocol capabilities centralize version-specific control behavior", () => {
  assert.deepEqual(getRuntimeProtocolCapabilities("1.2"), RUNTIME_PROTOCOL_CAPABILITIES["1.2"]);
  assert.equal(getRuntimeProtocolCapabilities("1.2").serverRequests, true);
  assert.equal(getRuntimeProtocolCapabilities("1.2").serverRequestCapabilityNegotiation, true);
  assert.equal(
    isRuntimeServerRequestMethodRequired("1.2", RUNTIME_SERVER_REQUEST_METHODS.approvalRequest),
    false,
  );
  assert.equal(
    isRuntimeServerRequestMethodRequired("1.2", RUNTIME_SERVER_REQUEST_METHODS.userInputRequest),
    false,
  );
  assert.deepEqual(getRuntimeProtocolCapabilities("1.1"), RUNTIME_PROTOCOL_CAPABILITIES["1.1"]);
  assert.equal(getRuntimeProtocolCapabilities("1.1").serverRequests, true);
  assert.equal(getRuntimeProtocolCapabilities("1.1").serverRequestCapabilityNegotiation, false);
  assert.equal(getRuntimeProtocolCapabilities("1.1").approvalResolvedEvents, true);
  assert.equal(getRuntimeProtocolCapabilities("1.1").clientApprovalResponses, false);
  assert.equal(
    isRuntimeServerRequestMethodRequired("1.1", RUNTIME_SERVER_REQUEST_METHODS.approvalRequest),
    true,
  );
  assert.equal(getRuntimeProtocolCapabilities("1.0").serverRequests, false);
  assert.equal(getRuntimeProtocolCapabilities("1.0").serverRequestCapabilityNegotiation, false);
  assert.equal(getRuntimeProtocolCapabilities("1.0").approvalResolvedEvents, false);
  assert.equal(getRuntimeProtocolCapabilities("1.0").clientApprovalResponses, true);
  assert.equal(
    isRuntimeServerRequestMethodRequired("1.0", RUNTIME_SERVER_REQUEST_METHODS.approvalRequest),
    false,
  );
});

test("protocol registry isolates v1.2 capability negotiation from older versions", () => {
  assert.equal(getRuntimeProtocolRegistry("1.2"), RUNTIME_PROTOCOL_REGISTRY["1.2"]);
  assert.equal(getRuntimeProtocolRegistry("1.1"), RUNTIME_PROTOCOL_REGISTRY["1.1"]);
  assert.equal(getRuntimeProtocolRegistry("1.0"), RUNTIME_PROTOCOL_REGISTRY["1.0"]);

  assert.equal(isRuntimeMethodAvailable("1.2", RUNTIME_METHODS.clientCapabilitiesSet), true);
  assert.equal(isRuntimeMethodAvailable("1.1", RUNTIME_METHODS.clientCapabilitiesSet), false);
  assert.equal(isRuntimeMethodAvailable("1.0", RUNTIME_METHODS.clientCapabilitiesSet), false);
  assert.equal(
    isRuntimeServerRequestMethodAvailable("1.2", RUNTIME_SERVER_REQUEST_METHODS.approvalRequest),
    true,
  );
  assert.equal(
    isRuntimeServerRequestMethodAvailable("1.2", RUNTIME_SERVER_REQUEST_METHODS.userInputRequest),
    true,
  );
  assert.equal(
    isRuntimeServerRequestMethodAvailable("1.1", RUNTIME_SERVER_REQUEST_METHODS.approvalRequest),
    true,
  );
  assert.equal(
    isRuntimeServerRequestMethodAvailable("1.1", RUNTIME_SERVER_REQUEST_METHODS.userInputRequest),
    false,
  );
  assert.equal(
    isRuntimeServerRequestMethodAvailable("1.0", RUNTIME_SERVER_REQUEST_METHODS.approvalRequest),
    false,
  );
  assert.equal(RUNTIME_PROTOCOL_REGISTRY["1.0"].serverRequestCancelParamsSchema, null);
  assert.deepEqual(RUNTIME_PROTOCOL_REGISTRY["1.2"].serverRequestMethods, [
    RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
    RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
  ]);
  assert.deepEqual(
    RUNTIME_PROTOCOL_REGISTRY["1.1"].serverRequestMethods,
    RUNTIME_SERVER_REQUEST_METHOD_VALUES_V11,
  );
});

test("client.capabilities.set validates bounds and projects the ordered registry intersection", () => {
  const parsed = parseRuntimeMethodParamsForVersion("1.2", RUNTIME_METHODS.clientCapabilitiesSet, {
    revision: 7,
    serverRequestMethods: [
      RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
      "future.request",
      RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
    ],
  });
  assert.deepEqual(parsed.serverRequestMethods, [
    "userInput.request",
    "future.request",
    "approval.request",
  ]);
  assert.deepEqual(projectClientCapabilitiesSetResult(parsed), {
    revision: 7,
    acceptedServerRequestMethods: [
      RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
      RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
    ],
  });

  for (const value of [
    { revision: 0, serverRequestMethods: [] },
    { revision: 1.5, serverRequestMethods: [] },
    { revision: 1, serverRequestMethods: [""] },
    { revision: 1, serverRequestMethods: ["x".repeat(CLIENT_CAPABILITY_METHOD_MAX_CHARS + 1)] },
    { revision: 1, serverRequestMethods: ["duplicate", "duplicate"] },
    {
      revision: 1,
      serverRequestMethods: Array.from(
        { length: CLIENT_CAPABILITY_METHOD_MAX_COUNT + 1 },
        (_, index) => `future.${String(index)}`,
      ),
    },
  ]) {
    assert.throws(() => clientCapabilitiesSetParamsSchema.parse(value));
  }

  assert.throws(() =>
    clientCapabilitiesSetResultSchema.parse({
      revision: 1,
      acceptedServerRequestMethods: ["future.request"],
    }),
  );
  assert.throws(() =>
    clientCapabilitiesSetResultSchema.parse({
      revision: 1,
      acceptedServerRequestMethods: ["approval.request", "approval.request"],
    }),
  );
});

test("v1.2 errors stay frozen while v1.3 adds replay cursor failures", () => {
  const error = {
    rollCode: RUNTIME_ERROR_CODES.capabilityRevisionConflict,
    retryable: false,
  } as const;
  assert.equal(
    parseRuntimeProtocolErrorDataForVersion("1.2", error).rollCode,
    "CAPABILITY_REVISION_CONFLICT",
  );
  assert.equal(parseRuntimeProtocolErrorDataForVersion("1.3", error).rollCode, error.rollCode);
  assert.throws(() => runtimeProtocolErrorDataSchema.parse(error));
  assert.throws(() => parseRuntimeProtocolErrorDataForVersion("1.1", error));

  for (const rollCode of [
    RUNTIME_ERROR_CODES.eventCursorExpired,
    RUNTIME_ERROR_CODES.eventCursorGap,
  ] as const) {
    assert.equal(
      parseRuntimeProtocolErrorDataForVersion("1.3", { rollCode, retryable: false }).rollCode,
      rollCode,
    );
    assert.equal(
      (Object.values(RUNTIME_ERROR_CODES_V12) as readonly string[]).includes(rollCode),
      false,
    );
    assert.throws(() =>
      parseRuntimeProtocolErrorDataForVersion("1.2", { rollCode, retryable: false }),
    );
  }
});

test("InteractionId is validated and nominally distinct from ApprovalId", () => {
  const interactionId: InteractionId = interactionIdSchema.parse(IDS.interaction);
  const approvalId: ApprovalId = approvalIdSchema.parse(IDS.approval);
  assert.equal(interactionId, IDS.interaction);
  assert.equal(approvalId, IDS.approval);

  // @ts-expect-error ApprovalId and InteractionId must not be interchangeable.
  const wrongInteractionId: InteractionId = approvalId;
  assert.equal(wrongInteractionId, IDS.approval);
});

test("Runtime Event ids and opaque cursors are nominally distinct and null-aware", () => {
  const eventId: RuntimeEventId = runtimeEventIdSchema.parse(IDS.event);
  const first: RuntimeEventCursor = runtimeEventCursorSchema.parse(CURSORS.first);
  const second = runtimeEventCursorSchema.parse(CURSORS.second);
  assert.equal(compareRuntimeEventCursors(null, null), 0);
  assert.equal(compareRuntimeEventCursors(null, first), -1);
  assert.equal(compareRuntimeEventCursors(first, null), 1);
  assert.equal(compareRuntimeEventCursors(first, second), -1);
  assert.equal(runtimeEventCursorDistance(null, first), 1n);
  assert.equal(runtimeEventCursorDistance(null, second), 2n);
  assert.equal(runtimeEventCursorDistance(first, second), 1n);
  assert.equal(runtimeEventCursorDistance(second, null), -2n);

  // @ts-expect-error RuntimeEventId and RuntimeEventCursor must not be interchangeable.
  const wrongCursor: RuntimeEventCursor = eventId;
  assert.equal(wrongCursor, IDS.event);
  assert.throws(() =>
    compareRuntimeEventCursors(
      first,
      runtimeEventCursorSchema.parse(`rte1:${IDS.runtime}:1:${IDS.event2}`),
    ),
  );
  assert.throws(() =>
    compareRuntimeEventCursors(
      first,
      runtimeEventCursorSchema.parse(`rte1:${IDS.eventLog}:0:${IDS.event2}`),
    ),
  );
});

test("runtime.events.resume is v1.3-only and accepts the null checkpoint", () => {
  assert.equal(isRuntimeMethodAvailable("1.3", RUNTIME_METHODS.runtimeEventsResume), true);
  for (const version of SUPPORTED_RUNTIME_PROTOCOL_VERSIONS_V12) {
    assert.equal(isRuntimeMethodAvailable(version, RUNTIME_METHODS.runtimeEventsResume), false);
  }
  assert.deepEqual(
    runtimeEventsResumeParamsSchema.parse({ threadId: IDS.thread, afterCursor: null }),
    {
      threadId: IDS.thread,
      afterCursor: null,
    },
  );
  assert.deepEqual(
    runtimeEventsResumeResultSchema.parse({ throughCursor: null, replayedCount: 0 }),
    {
      throughCursor: null,
      replayedCount: 0,
    },
  );
  assert.equal(
    parseRuntimeMethodParamsForVersion("1.3", RUNTIME_METHODS.runtimeEventsResume, {
      threadId: IDS.thread,
      afterCursor: CURSORS.first,
    }).afterCursor,
    CURSORS.first,
  );
  assert.throws(() => runtimeEventsResumeParamsSchema.parse({ threadId: IDS.thread }));
});

test("runtime method registry exposes the complete v1 surface", () => {
  assert.deepEqual(Object.keys(runtimeMethodSchemas).sort(), Object.values(RUNTIME_METHODS).sort());
  assert.throws(() =>
    runtimeMethodSchemas[RUNTIME_METHODS.turnStart].params.parse({
      requestId: IDS.turn,
      threadId: IDS.thread,
      turnId: "not-a-uuid",
      input: { text: "hello" },
    }),
  );
});

test("model reload is a strict optional 1.6 extension", () => {
  for (const method of [RUNTIME_METHODS.modelConfigGet, RUNTIME_METHODS.modelConfigReload]) {
    assert.equal(isRuntimeMethodAvailable("1.5", method), false);
    assert.equal(isRuntimeMethodAvailable("1.6", method), true);
  }
  const reload = runtimeMethodSchemas[RUNTIME_METHODS.modelConfigReload];
  assert.deepEqual(reload.params.parse({ requestId: IDS.turn }), { requestId: IDS.turn });
  assert.throws(() => reload.params.parse({ requestId: IDS.turn, configPath: "/private/config" }));
  const active = { provider: "qwen", model: "qwen3.7-plus", revision: 0, reasoning: null };
  assert.deepEqual(reload.result.parse({ status: "pending", revision: 1, active }), {
    status: "pending",
    revision: 1,
    active,
  });
  assert.throws(() => reload.result.parse({ status: "failed", revision: 1, active }));
  assert.throws(() =>
    reload.result.parse({
      status: "failed",
      revision: 1,
      active,
      reason: "sensitive raw error",
    }),
  );
});

test("runtime event envelope is ordered by runtime instance and sequence", () => {
  const input = {
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
    runtimeInstanceId: IDS.runtime,
    sequence: 7,
    timestamp: "2026-07-28T12:00:00.000Z",
    threadId: IDS.thread,
    turnId: IDS.turn,
    durability: "ephemeral",
    event: {
      type: "message.delta",
      streamId: IDS.stream,
      delta: "hello",
    },
  } as const;
  const parsed = runtimeEventEnvelopeV18Schema.parse(input);
  assert.equal(parsed.sequence, 7);
  assert.equal(parsed.event.type, "message.delta");
  assert.equal(
    runtimeEventEnvelopeV17Schema.parse({ ...input, protocolVersion: "1.7" }).sequence,
    7,
  );
  assert.equal(
    runtimeEventEnvelopeV16Schema.parse({ ...input, protocolVersion: "1.6" }).sequence,
    7,
  );
  assert.throws(() =>
    runtimeEventEnvelopeV18Schema.parse({
      ...input,
      durability: "durable",
      eventId: IDS.event,
      cursor: CURSORS.first,
    }),
  );
  assert.throws(() =>
    runtimeEventEnvelopeV13Schema.parse({
      ...input,
      eventId: IDS.event,
      cursor: CURSORS.first,
    }),
  );
});

test("local thinking subscription and ephemeral event are available only on 1.6+", () => {
  const envelope = {
    protocolVersion: "1.6",
    runtimeInstanceId: IDS.runtime,
    sequence: 2,
    timestamp: "2026-07-28T12:00:00.000Z",
    threadId: IDS.thread,
    turnId: IDS.turn,
    durability: "ephemeral",
    event: { type: "reasoning.text.delta", reasoningId: "r", delta: "thinking" },
  };
  for (const modernVersion of ["1.6", "1.7", "1.8"] as const) {
    assert.equal(isRuntimeMethodAvailable(modernVersion, "reasoning.text.subscribe"), true);
    assert.equal(
      runtimeEventEnvelopeSchema.safeParse({ ...envelope, protocolVersion: modernVersion }).success,
      true,
    );
    assert.equal(
      projectRuntimeEventEnvelopeForVersion(modernVersion, envelope).protocolVersion,
      modernVersion,
    );
  }
  assert.equal(
    runtimeEventEnvelopeSchema.safeParse({
      ...envelope,
      durability: "durable",
      eventId: IDS.event,
      cursor: CURSORS.first,
    }).success,
    false,
  );
  for (const version of SUPPORTED_RUNTIME_PROTOCOL_VERSIONS.filter(
    (version) => version !== "1.6" && version !== "1.7" && version !== "1.8",
  )) {
    assert.equal(isRuntimeMethodAvailable(version, "reasoning.text.subscribe"), false);
    assert.equal(
      runtimeEventEnvelopeSchema.safeParse({ ...envelope, protocolVersion: version }).success,
      false,
    );
    assert.throws(() => projectRuntimeEventEnvelopeForVersion(version, envelope));
  }
});

test("runtime event envelopes project explicitly to the frozen v1.1 shape", () => {
  const latest = runtimeEventEnvelopeSchema.parse({
    protocolVersion: "1.3",
    runtimeInstanceId: IDS.runtime,
    sequence: 7,
    timestamp: "2026-07-28T12:00:00.000Z",
    threadId: IDS.thread,
    turnId: IDS.turn,
    durability: "durable",
    eventId: IDS.event,
    cursor: CURSORS.first,
    event: {
      type: "message.completed",
      streamId: IDS.stream,
      text: "hello",
    },
  });

  assert.throws(() => runtimeEventEnvelopeV11Schema.parse(latest));
  assert.throws(() =>
    runtimeEventEnvelopeV11Schema.parse({
      ...latest,
      protocolVersion: "1.3",
    }),
  );
  const projected = projectRuntimeEventEnvelopeForVersion("1.1", latest);
  assert.deepEqual(projected, {
    protocolVersion: "1.1",
    runtimeInstanceId: IDS.runtime,
    sequence: 7,
    timestamp: "2026-07-28T12:00:00.000Z",
    threadId: IDS.thread,
    turnId: IDS.turn,
    event: latest.event,
  });
  assert.equal(runtimeEventEnvelopeV11Schema.parse(projected).protocolVersion, "1.1");
  const v12 = projectRuntimeEventEnvelopeForVersion("1.2", latest);
  assert.equal(v12.protocolVersion, "1.2");
  assert.equal("durability" in v12, false);
  assert.equal("eventId" in v12, false);
  assert.equal("cursor" in v12, false);
  assert.deepEqual(projectRuntimeEventEnvelopeForVersion("1.1", v12), projected);
  assert.throws(() => projectRuntimeEventEnvelopeForVersion("1.3", v12));
  assert.deepEqual(projectRuntimeEventEnvelopeForVersion("1.3", latest), latest);
});

test("server request registry derives typed approval request params and results", async () => {
  assert.deepEqual(
    Object.keys(runtimeServerRequestSchemas),
    RUNTIME_SERVER_REQUEST_METHOD_VALUES_V11,
  );
  assert.deepEqual(RUNTIME_SERVER_REQUEST_METHOD_VALUES_V12, [
    RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
    RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
  ]);
  assert.deepEqual(RUNTIME_SERVER_REQUEST_METHOD_VALUES, [
    RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
    RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
    RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest,
  ]);
  assert.equal(isRuntimeServerRequestMethod("approval.request"), true);
  assert.equal(isRuntimeServerRequestMethod("approval.respond"), false);

  const params = parseRuntimeServerRequestParams(RUNTIME_SERVER_REQUEST_METHODS.approvalRequest, {
    threadId: IDS.thread,
    approval: {
      id: IDS.approval,
      turnId: IDS.turn,
      agentName: "browser-use-agent",
      toolName: "click",
      preview: {
        selector: "#submit",
        [APPROVAL_EXPLANATION_PREVIEW_KEY]: "提交当前表单，以完成用户要求的操作。",
      },
      reason: "提交动作需确认",
    },
    expiresAt: "2026-07-29T12:10:00.000Z",
  });
  assert.equal(params.approval.id, IDS.approval);
  assert.equal(getApprovalExplanation(params.approval), "提交当前表单，以完成用户要求的操作。");
  assert.equal(params.approval.reason, "提交动作需确认");

  const handlers: RuntimeServerRequestHandlers = {
    [RUNTIME_SERVER_REQUEST_METHODS.approvalRequest]: async () => ({
      decision: "approve",
    }),
  };
  const approvalHandler = handlers[RUNTIME_SERVER_REQUEST_METHODS.approvalRequest];
  assert.ok(approvalHandler);
  assert.equal(
    parseRuntimeServerRequestResult(
      RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
      await approvalHandler(params),
    ).decision,
    "approve",
  );
  assert.throws(() =>
    parseRuntimeServerRequestResult(RUNTIME_SERVER_REQUEST_METHODS.approvalRequest, {
      decision: "approve",
      reason: "not valid for approval",
    }),
  );
});

test("v1.2 approval.request carries strict interaction metadata and projects to frozen v1.1", () => {
  const input = {
    interactionId: IDS.interaction,
    threadId: IDS.thread,
    turnId: IDS.turn,
    expiresAt: "2026-07-29T12:10:00.000Z",
    sensitivity: "normal",
    approval: {
      id: IDS.approval,
      turnId: IDS.turn,
      agentName: "browser-use-agent",
      toolName: "click",
      preview: { selector: "#submit" },
      reason: "提交动作需确认",
    },
  } as const;
  const parsed = parseRuntimeServerRequestParamsForVersion(
    "1.2",
    RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
    input,
  );
  assert.equal(parsed.interactionId, IDS.interaction);
  assert.equal(parsed.turnId, parsed.approval.turnId);
  assert.equal(parsed.sensitivity, "normal");
  assert.equal(parseNegotiatedApproval("1.2", input).approval.id, IDS.approval);

  assert.deepEqual(
    projectRuntimeServerRequestParams("1.2", RUNTIME_SERVER_REQUEST_METHODS.approvalRequest, input),
    parsed,
  );
  const projectedV11 = projectRuntimeServerRequestParams(
    "1.1",
    RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
    input,
  );
  assert.deepEqual(projectedV11, {
    threadId: IDS.thread,
    approval: input.approval,
    expiresAt: input.expiresAt,
  });
  assert.equal("interactionId" in projectedV11, false);
  assert.equal(
    parseRuntimeServerRequestParamsForVersion(
      "1.1",
      RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
      projectedV11,
    ).approval.id,
    IDS.approval,
  );
  assert.throws(() =>
    parseRuntimeServerRequestParams(RUNTIME_SERVER_REQUEST_METHODS.approvalRequest, parsed),
  );
  assert.throws(() =>
    projectRuntimeServerRequestParams("1.0", RUNTIME_SERVER_REQUEST_METHODS.approvalRequest, input),
  );

  for (const invalid of [
    { ...input, interactionId: undefined },
    { ...input, expiresAt: undefined },
    { ...input, sensitivity: "secret" },
    { ...input, approval: { ...input.approval, turnId: IDS.interaction } },
    { ...input, unexpected: true },
  ]) {
    assert.throws(() => approvalRequestParamsV12Schema.parse(invalid));
  }
});

test("v1.2 userInput.request derives all safe controls from one strict form schema", () => {
  const controls: UserInputForm["controls"] = [
    {
      type: "text",
      id: "deployment-region",
      label: "部署区域",
      description: "填写普通区域名称，例如 华东。",
      required: true,
      minLength: 2,
      maxLength: 20,
    },
    {
      type: "multiline",
      id: "release-notes",
      label: "发布说明",
      required: false,
      maxLength: 200,
    },
    {
      type: "number",
      id: "replicas",
      label: "实例数量",
      required: true,
      min: 1,
      max: 5,
      integer: true,
    },
    {
      type: "boolean",
      id: "dry-run",
      label: "仅预演",
      required: true,
    },
    {
      type: "choice",
      id: "target-workspace",
      label: "目标 Workspace",
      required: true,
      multiple: false,
      options: [
        { id: "workspace-a", label: "Workspace A" },
        { id: "workspace-b", label: "Workspace B" },
      ],
    },
    {
      type: "choice",
      id: "reviewers",
      label: "复核人",
      required: false,
      multiple: true,
      minSelections: 0,
      maxSelections: 2,
      options: [
        { id: "reviewer-a", label: "复核人 A" },
        { id: "reviewer-b", label: "复核人 B" },
        { id: "reviewer-c", label: "复核人 C" },
      ],
    },
  ];
  const input = userInputRequestParams(controls) satisfies LatestRuntimeServerRequestInput<
    typeof RUNTIME_SERVER_REQUEST_METHODS.userInputRequest
  >;
  const parsed = parseRuntimeServerRequestParamsForVersion(
    "1.2",
    RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
    input,
  );
  assert.deepEqual(parsed.controls, controls);
  assert.equal(parsed.sensitivity, "normal");
  assert.deepEqual(
    userInputFormSchema.parse({
      title: parsed.title,
      description: parsed.description,
      controls: parsed.controls,
    }),
    {
      title: input.title,
      description: input.description,
      controls,
    },
  );
  assert.deepEqual(
    projectRuntimeServerRequestParams(
      "1.2",
      RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
      input,
    ),
    parsed,
  );
  assert.throws(() =>
    projectRuntimeServerRequestParams(
      "1.1",
      RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
      input,
    ),
  );
  assert.equal(
    isLatestRuntimeServerRequestMethod(RUNTIME_SERVER_REQUEST_METHODS.userInputRequest),
    true,
  );
  assert.equal(
    isRuntimeServerRequestMethod(RUNTIME_SERVER_REQUEST_METHODS.userInputRequest),
    false,
  );
});

test("user input form rejects unsafe bounds, duplicate ids and incoherent choice definitions", () => {
  const validText = {
    type: "text",
    id: "region",
    label: "部署区域",
    required: true,
    minLength: 1,
    maxLength: 20,
  } as const;
  const validChoice = {
    type: "choice",
    id: "workspace",
    label: "目标 Workspace",
    required: true,
    multiple: false,
    options: [
      { id: "workspace-a", label: "Workspace A" },
      { id: "workspace-b", label: "Workspace B" },
    ],
  } as const;
  assert.deepEqual(userInputFormSchema.parse({ controls: [validText, validChoice] }).controls, [
    validText,
    validChoice,
  ]);

  const invalidForms: readonly unknown[] = [
    { controls: [] },
    {
      controls: Array.from({ length: USER_INPUT_CONTROL_MAX_COUNT + 1 }, (_, index) => ({
        ...validText,
        id: `region-${String(index)}`,
      })),
    },
    { controls: [validText, { ...validChoice, id: validText.id }] },
    { controls: [{ ...validText, id: "x".repeat(USER_INPUT_CONTROL_ID_MAX_CHARS + 1) }] },
    { controls: [{ ...validText, label: "x".repeat(USER_INPUT_LABEL_MAX_CHARS + 1) }] },
    {
      description: "x".repeat(USER_INPUT_DESCRIPTION_MAX_CHARS + 1),
      controls: [validText],
    },
    { controls: [{ ...validText, minLength: 21, maxLength: 20 }] },
    { controls: [{ ...validText, minLength: undefined, maxLength: 0 }] },
    { controls: [{ ...validText, maxLength: USER_INPUT_TEXT_MAX_CHARS + 1 }] },
    {
      controls: [
        {
          type: "number",
          id: "replicas",
          label: "实例数量",
          required: true,
          min: 5,
          max: 1,
        },
      ],
    },
    {
      controls: [
        {
          type: "number",
          id: "replicas",
          label: "实例数量",
          required: true,
          integer: true,
          min: 0.1,
          max: 0.9,
        },
      ],
    },
    {
      controls: [
        {
          ...validChoice,
          options: [
            { id: "same", label: "A" },
            { id: "same", label: "B" },
          ],
        },
      ],
    },
    { controls: [{ ...validChoice, minSelections: 2, maxSelections: 1 }] },
    { controls: [{ ...validChoice, maxSelections: 2 }] },
    {
      controls: [
        {
          ...validChoice,
          multiple: true,
          maxSelections: 3,
        },
      ],
    },
    {
      controls: [
        {
          ...validChoice,
          multiple: true,
          options: Array.from({ length: USER_INPUT_CHOICE_OPTION_MAX_COUNT + 1 }, (_, index) => ({
            id: `option-${String(index)}`,
            label: `Option ${String(index)}`,
          })),
        },
      ],
    },
  ];
  for (const form of invalidForms) {
    assert.throws(() => userInputFormSchema.parse(form));
  }

  const validParams = userInputRequestParams([validText]);
  assert.throws(() =>
    userInputRequestParamsV12Schema.parse({ ...validParams, sensitivity: "secret" }),
  );
  assert.throws(() => userInputRequestParamsV12Schema.parse({ ...validParams, password: "no" }));
});

test("normalizeUserInputResult correlates values and returns form definition order", () => {
  const params = userInputRequestParams([
    {
      type: "text",
      id: "region",
      label: "部署区域",
      required: true,
      minLength: 2,
      maxLength: 10,
    },
    {
      type: "number",
      id: "replicas",
      label: "实例数量",
      required: true,
      min: 1,
      max: 5,
      integer: true,
    },
    {
      type: "boolean",
      id: "dry-run",
      label: "仅预演",
      required: true,
    },
    {
      type: "choice",
      id: "workspace",
      label: "目标 Workspace",
      required: true,
      multiple: false,
      options: [
        { id: "workspace-a", label: "Workspace A" },
        { id: "workspace-b", label: "Workspace B" },
      ],
    },
    {
      type: "choice",
      id: "reviewers",
      label: "复核人",
      required: false,
      multiple: true,
      maxSelections: 2,
      options: [
        { id: "reviewer-a", label: "复核人 A" },
        { id: "reviewer-b", label: "复核人 B" },
      ],
    },
  ]);
  const raw: UserInputResult = {
    status: "submitted",
    values: [
      { id: "reviewers", value: ["reviewer-b", "reviewer-a"] },
      { id: "workspace", value: "workspace-b" },
      { id: "dry-run", value: false },
      { id: "replicas", value: 3 },
      { id: "region", value: "华东" },
    ],
  };
  const normalized = normalizeUserInputResult(params, raw);
  assert.deepEqual(normalized, {
    status: "submitted",
    values: [
      { id: "region", value: "华东" },
      { id: "replicas", value: 3 },
      { id: "dry-run", value: false },
      { id: "workspace", value: "workspace-b" },
      { id: "reviewers", value: ["reviewer-b", "reviewer-a"] },
    ],
  });
  assert.deepEqual(normalizeUserInputResult(params, { status: "cancelled", reason: "用户取消" }), {
    status: "cancelled",
    reason: "用户取消",
  });
});

test("normalizeUserInputResult rejects missing, unknown, duplicate and incompatible values", () => {
  const params = userInputRequestParams([
    {
      type: "text",
      id: "region",
      label: "部署区域",
      required: true,
      minLength: 2,
      maxLength: 4,
    },
    {
      type: "number",
      id: "replicas",
      label: "实例数量",
      required: true,
      min: 1,
      max: 3,
      integer: true,
    },
    {
      type: "boolean",
      id: "dry-run",
      label: "仅预演",
      required: true,
    },
    {
      type: "choice",
      id: "workspace",
      label: "目标 Workspace",
      required: true,
      multiple: false,
      options: [{ id: "workspace-a", label: "Workspace A" }],
    },
    {
      type: "choice",
      id: "reviewers",
      label: "复核人",
      required: true,
      multiple: true,
      minSelections: 1,
      maxSelections: 2,
      options: [
        { id: "reviewer-a", label: "复核人 A" },
        { id: "reviewer-b", label: "复核人 B" },
        { id: "reviewer-c", label: "复核人 C" },
      ],
    },
  ]);
  const validValues = [
    { id: "region", value: "华东" },
    { id: "replicas", value: 2 },
    { id: "dry-run", value: false },
    { id: "workspace", value: "workspace-a" },
    { id: "reviewers", value: ["reviewer-a"] },
  ] as const;
  const invalidValues: readonly (readonly unknown[])[] = [
    [],
    [...validValues, { id: "unknown", value: "x" }],
    [...validValues, { id: "region", value: "华南" }],
    validValues.map((entry) => (entry.id === "region" ? { ...entry, value: 1 } : entry)),
    validValues.map((entry) => (entry.id === "region" ? { ...entry, value: "x" } : entry)),
    validValues.map((entry) => (entry.id === "region" ? { ...entry, value: "12345" } : entry)),
    validValues.map((entry) => (entry.id === "replicas" ? { ...entry, value: "2" } : entry)),
    validValues.map((entry) => (entry.id === "replicas" ? { ...entry, value: 1.5 } : entry)),
    validValues.map((entry) => (entry.id === "replicas" ? { ...entry, value: 0 } : entry)),
    validValues.map((entry) => (entry.id === "replicas" ? { ...entry, value: 4 } : entry)),
    validValues.map((entry) => (entry.id === "dry-run" ? { ...entry, value: "false" } : entry)),
    validValues.map((entry) =>
      entry.id === "workspace" ? { ...entry, value: ["workspace-a"] } : entry,
    ),
    validValues.map((entry) =>
      entry.id === "workspace" ? { ...entry, value: "workspace-b" } : entry,
    ),
    validValues.map((entry) =>
      entry.id === "reviewers" ? { ...entry, value: "reviewer-a" } : entry,
    ),
    validValues.map((entry) => (entry.id === "reviewers" ? { ...entry, value: [] } : entry)),
    validValues.map((entry) =>
      entry.id === "reviewers" ? { ...entry, value: ["reviewer-a", "reviewer-a"] } : entry,
    ),
    validValues.map((entry) =>
      entry.id === "reviewers" ? { ...entry, value: ["reviewer-unknown"] } : entry,
    ),
    validValues.map((entry) =>
      entry.id === "reviewers"
        ? { ...entry, value: ["reviewer-a", "reviewer-b", "reviewer-c"] }
        : entry,
    ),
  ];
  for (const values of invalidValues) {
    assert.throws(() => normalizeUserInputResult(params, { status: "submitted", values }));
  }
  assert.throws(() => userInputResultSchema.parse({ status: "cancelled", reason: "" }));
  assert.throws(() =>
    userInputResultSchema.parse({ status: "submitted", values: [], token: "no" }),
  );
});

test("server request legacy, latest and supported-version aliases derive from registries", () => {
  const latestInput = {
    interactionId: IDS.interaction,
    threadId: IDS.thread,
    turnId: IDS.turn,
    expiresAt: "2026-07-29T12:10:00.000Z",
    sensitivity: "normal",
    approval: {
      id: IDS.approval,
      turnId: IDS.turn,
      agentName: "browser-use-agent",
      toolName: "click",
      preview: { selector: "#submit" },
    },
  } as const satisfies LatestRuntimeServerRequestInput<
    typeof RUNTIME_SERVER_REQUEST_METHODS.approvalRequest
  >;
  const latestParams: LatestRuntimeServerRequestParams<
    typeof RUNTIME_SERVER_REQUEST_METHODS.approvalRequest
  > = parseRuntimeServerRequestParamsForVersion(
    RUNTIME_PROTOCOL_VERSION,
    RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
    latestInput,
  );
  const legacyInput = projectRuntimeServerRequestParams(
    "1.1",
    RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
    latestInput,
  );
  const supportedInputs: readonly RuntimeServerRequestInputForSupportedVersions<
    typeof RUNTIME_SERVER_REQUEST_METHODS.approvalRequest
  >[] = [legacyInput, latestInput];
  const supportedParams: readonly RuntimeServerRequestParamsForSupportedVersions<
    typeof RUNTIME_SERVER_REQUEST_METHODS.approvalRequest
  >[] = [
    parseRuntimeServerRequestParams(RUNTIME_SERVER_REQUEST_METHODS.approvalRequest, legacyInput),
    latestParams,
  ];
  const latestResult: LatestRuntimeServerRequestResult<
    typeof RUNTIME_SERVER_REQUEST_METHODS.approvalRequest
  > = { decision: "approve" };
  const supportedResult: RuntimeServerRequestResultForSupportedVersions<
    typeof RUNTIME_SERVER_REQUEST_METHODS.approvalRequest
  > = latestResult;

  assert.equal(supportedInputs.length, 2);
  assert.equal(supportedParams.length, 2);
  assert.deepEqual(supportedResult, { decision: "approve" });
  assert.equal(
    isLatestRuntimeServerRequestMethod(RUNTIME_SERVER_REQUEST_METHODS.approvalRequest),
    true,
  );
  assert.equal(isLatestRuntimeServerRequestMethod("future.request"), false);
  assert.equal(isRuntimeServerRequestMethod(RUNTIME_SERVER_REQUEST_METHODS.approvalRequest), true);
  assert.equal(isRuntimeServerRequestMethod("future.request"), false);
});

test("approval explanation stays inside preview for v1.0/v1.1 wire compatibility", () => {
  const approval = pendingApprovalSchema.parse({
    id: IDS.approval,
    turnId: IDS.turn,
    agentName: "roll",
    toolName: "bash",
    preview: {
      command: "pnpm test",
      explanation: "运行项目测试，确认当前修改没有破坏既有功能。",
    },
  });
  assert.equal(getApprovalExplanation(approval), "运行项目测试，确认当前修改没有破坏既有功能。");
  assert.equal(approval.reason, undefined);
  for (const preview of [
    { command: "pnpm test" },
    { explanation: 7 },
    { explanation: null },
    { explanation: "   " },
    { explanation: "x".repeat(APPROVAL_EXPLANATION_MAX_CHARS + 1) },
    [],
    null,
  ]) {
    assert.equal(getApprovalExplanation({ ...approval, preview }), undefined);
  }
  assert.throws(() =>
    pendingApprovalSchema.parse({
      ...approval,
      explanation: "顶层字段会破坏旧 strict parser",
    }),
  );

  for (const protocolVersion of ["1.1", "1.0"] as const) {
    const parsed = runtimeEventEnvelopeSchema.parse({
      protocolVersion,
      runtimeInstanceId: IDS.runtime,
      sequence: 1,
      timestamp: "2026-07-29T12:10:00.000Z",
      threadId: IDS.thread,
      turnId: IDS.turn,
      event: { type: "approval.required", approval },
    });
    assert.equal(
      parsed.event.type === "approval.required"
        ? getApprovalExplanation(parsed.event.approval)
        : undefined,
      "运行项目测试，确认当前修改没有破坏既有功能。",
    );
    if (parsed.event.type === "approval.required") {
      assert.equal(parsed.event.approval.reason, undefined);
    }
  }

  const snapshot = threadSnapshotSchema.parse({
    contextRecovery: null,
    thread: {
      id: IDS.thread,
      title: "shell approval",
      model: "mock",
      createdAt: "2026-07-29T12:00:00.000Z",
      updatedAt: "2026-07-29T12:00:00.000Z",
      messageCount: 0,
    },
    messages: { items: [], nextBeforeSequence: null },
    operations: { items: [], nextBeforeSequence: null },
    pendingApprovals: [approval],
    pendingInteractions: [
      {
        method: RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
        interactionId: IDS.interaction,
        threadId: IDS.thread,
        turnId: IDS.turn,
        expiresAt: "2026-07-29T12:10:00.000Z",
        sensitivity: "normal",
        approvalId: IDS.approval,
      },
    ],
    transcriptCompleteness: "complete",
    eventCursor: null,
  });
  assert.equal(
    getApprovalExplanation(snapshot.pendingApprovals[0] ?? { preview: null }),
    "运行项目测试，确认当前修改没有破坏既有功能。",
  );
  assert.equal(snapshot.pendingApprovals[0]?.reason, undefined);
});

test("server request cancellation preserves v1.1 and isolates the v1.2 interaction shape", () => {
  const parsed = runtimeServerRequestCancelParamsSchema.parse({
    serverRequestId: "rpc-7",
    approvalId: IDS.approval,
    reason: "turn-cancelled",
  });
  assert.equal(parsed.serverRequestId, "rpc-7");
  assert.equal(RUNTIME_SERVER_REQUEST_CANCEL_NOTIFICATION, "runtime.serverRequest.cancel");

  const projectionInput = {
    interactionId: interactionIdSchema.parse(IDS.interaction),
    serverRequestId: "rpc-7",
    approvalId: approvalIdSchema.parse(IDS.approval),
    reason: "turn-cancelled",
  } as const;
  assert.deepEqual(projectRuntimeServerRequestCancelParams("1.2", projectionInput), {
    interactionId: IDS.interaction,
    reason: "turn-cancelled",
  });
  assert.deepEqual(projectRuntimeServerRequestCancelParams("1.1", projectionInput), {
    serverRequestId: "rpc-7",
    approvalId: IDS.approval,
    reason: "turn-cancelled",
  });
  assert.throws(() => projectRuntimeServerRequestCancelParams("1.0", projectionInput));

  const parsedV12 = parseNegotiatedCancel("1.2", {
    interactionId: IDS.interaction,
    reason: "turn-cancelled",
  });
  assert.equal("interactionId" in parsedV12, true);
  if (!("interactionId" in parsedV12)) {
    assert.fail("v1.2 cancellation must contain interactionId");
  }
  assert.equal(parsedV12.interactionId, IDS.interaction);
  assert.throws(() => runtimeServerRequestCancelParamsV12Schema.parse(parsed));
  assert.throws(() => runtimeServerRequestCancelParamsSchema.parse(parsedV12));
});

test("approval rejection reasons use the same non-empty contract", () => {
  const base = {
    requestId: IDS.turn,
    threadId: IDS.thread,
    turnId: IDS.turn,
    approvalId: IDS.approval,
    decision: "reject",
  } as const;
  assert.throws(() =>
    runtimeMethodSchemas[RUNTIME_METHODS.approvalRespond].params.parse({
      ...base,
      reason: "",
    }),
  );
  assert.equal(
    runtimeMethodSchemas[RUNTIME_METHODS.approvalRespond].params.parse({
      ...base,
      reason: "user declined",
    }).reason,
    "user declined",
  );
});

test("approval resolution remains available from v1.1 onward", () => {
  const envelope = {
    runtimeInstanceId: IDS.runtime,
    sequence: 8,
    timestamp: "2026-07-29T12:00:00.000Z",
    threadId: IDS.thread,
    turnId: IDS.turn,
    event: {
      type: "approval.resolved",
      approvalId: IDS.approval,
      resolution: {
        status: "resolved",
        decision: "reject",
        reason: "user declined",
      },
    },
  } as const;

  assert.equal(
    runtimeEventEnvelopeSchema.parse({
      ...envelope,
      protocolVersion: "1.2",
    }).event.type,
    "approval.resolved",
  );
  assert.equal(
    runtimeEventEnvelopeSchema.parse({
      ...envelope,
      protocolVersion: "1.1",
    }).event.type,
    "approval.resolved",
  );
  assert.throws(() =>
    runtimeEventEnvelopeSchema.parse({
      ...envelope,
      protocolVersion: "1.0",
    }),
  );
});

test("v1.2 snapshot projects only safe pending Interaction metadata to frozen legacy shapes", () => {
  const legacy = {
    thread: {
      id: IDS.thread,
      title: "pending interaction",
      model: "mock",
      createdAt: "2026-07-29T12:00:00.000Z",
      updatedAt: "2026-07-29T12:00:00.000Z",
      messageCount: 0,
    },
    messages: { items: [], nextBeforeSequence: null },
    operations: { items: [], nextBeforeSequence: null },
    pendingApprovals: [],
    transcriptCompleteness: "complete",
  } as const;
  const interaction = pendingInteractionProjectionSchema.parse({
    method: RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
    interactionId: IDS.interaction,
    threadId: IDS.thread,
    turnId: IDS.turn,
    expiresAt: "2026-07-29T12:10:00.000Z",
    sensitivity: "normal",
    approvalId: IDS.approval,
  });
  const sourceV13 = {
    ...legacy,
    pendingInteractions: [interaction],
    eventCursor: CURSORS.first,
  } as const;
  const v12 = projectThreadSnapshotForVersion("1.2", sourceV13);
  assert.deepEqual(projectThreadSnapshotForVersion("1.3", sourceV13), sourceV13);
  assert.deepEqual(projectThreadSnapshotForVersion("1.2", v12), v12);
  assert.throws(() => projectThreadSnapshotForVersion("1.3", v12));
  assert.deepEqual(v12.pendingInteractions, [interaction]);
  assert.equal("eventCursor" in v12, false);
  assert.deepEqual(Object.keys(v12.pendingInteractions[0] ?? {}).sort(), [
    "approvalId",
    "expiresAt",
    "interactionId",
    "method",
    "sensitivity",
    "threadId",
    "turnId",
  ]);
  for (const version of ["1.1", "1.0"] as const) {
    const projected = projectThreadSnapshotForVersion(version, sourceV13);
    assert.deepEqual(projected, legacy);
    assert.deepEqual(projectThreadSnapshotForVersion(version, v12), legacy);
    assert.equal("pendingInteractions" in projected, false);
    assert.deepEqual(
      parseRuntimeMethodResultForVersion(version, RUNTIME_METHODS.threadSnapshot, projected),
      legacy,
    );
  }

  assert.deepEqual(
    parseRuntimeMethodResult(RUNTIME_METHODS.threadSnapshot, legacy),
    threadSnapshotV11Schema.parse(legacy),
  );
  assert.throws(() => parseRuntimeMethodResult(RUNTIME_METHODS.threadSnapshot, v12));
  assert.throws(() => threadSnapshotV11Schema.parse(v12));
  assert.deepEqual(threadSnapshotV12Schema.parse(v12), v12);
  assert.throws(() => threadSnapshotSchema.parse(legacy));
  for (const forbidden of [
    { preview: { selector: "#submit" } },
    { payload: { secret: "do-not-project" } },
    { result: { decision: "approve" } },
    { id: "runtime:delivery-id" },
  ]) {
    assert.throws(() =>
      pendingInteractionProjectionSchema.parse({
        ...interaction,
        ...forbidden,
      }),
    );
  }
});

test("v1.3 recovery Snapshot is explicit, byte-bounded and stripped from frozen versions", () => {
  assert.equal(RUNTIME_V13_RECOVERY_SNAPSHOT_TIMESTAMP_MAX_CHARS, 64);
  const params = {
    threadId: IDS.thread,
    limit: 1,
    recovery: true,
  } as const;
  assert.deepEqual(threadSnapshotParamsV13Schema.parse(params), params);
  assert.deepEqual(
    parseRuntimeMethodParamsForVersion("1.3", RUNTIME_METHODS.threadSnapshot, params),
    params,
  );
  assert.throws(() => threadSnapshotParamsV12Schema.parse(params));
  assert.throws(() =>
    parseRuntimeMethodParamsForVersion("1.2", RUNTIME_METHODS.threadSnapshot, params),
  );

  const recovery = {
    contextRecovery: null,
    thread: {
      id: IDS.thread,
      title: "bounded recovery",
      model: "mock",
      createdAt: "2026-08-04T12:00:00.000Z",
      updatedAt: "2026-08-04T12:00:00.000Z",
      messageCount: 1,
    },
    messages: { items: [], nextBeforeSequence: null },
    operations: { items: [], nextBeforeSequence: null },
    pendingApprovals: [],
    pendingInteractions: [],
    transcriptCompleteness: "complete",
    eventCursor: CURSORS.first,
    recoveryProjection: true,
  } as const;
  assert.deepEqual(threadSnapshotSchema.parse(recovery), recovery);
  assert.throws(() =>
    threadSnapshotSchema.parse({
      ...recovery,
      messages: {
        items: [
          {
            sequence: 0,
            role: "assistant",
            createdAt: "2026-08-04T12:00:00.000Z",
            parts: [{ type: "text", text: "not bounded" }],
          },
        ],
        nextBeforeSequence: null,
      },
    }),
  );
  assert.throws(() =>
    threadSnapshotSchema.parse({
      ...recovery,
      thread: {
        ...recovery.thread,
        title: "x".repeat(RUNTIME_V13_RECOVERY_SNAPSHOT_METADATA_MAX_CHARS + 1),
      },
    }),
  );
  const oversizedTimestamp = `2026-08-04T12:00:00.${"1".repeat(
    RUNTIME_V13_RECOVERY_SNAPSHOT_TIMESTAMP_MAX_CHARS,
  )}Z`;
  assert.throws(() =>
    threadSnapshotSchema.parse({
      ...recovery,
      thread: { ...recovery.thread, createdAt: oversizedTimestamp },
    }),
  );
  assert.throws(() =>
    threadSnapshotSchema.parse({
      ...recovery,
      activeTurn: {
        id: IDS.turn,
        status: "running",
        startedAt: oversizedTimestamp,
      },
    }),
  );

  const v12 = projectThreadSnapshotForVersion("1.2", recovery);
  assert.equal("eventCursor" in v12, false);
  assert.equal("recoveryProjection" in v12, false);
  for (const version of ["1.1", "1.0"] as const) {
    const legacy = projectThreadSnapshotForVersion(version, recovery);
    assert.equal("eventCursor" in legacy, false);
    assert.equal("recoveryProjection" in legacy, false);
  }
});

test("v1.2 pending user input projection contains only interaction metadata and safe form fields", () => {
  const params = userInputRequestParams([
    {
      type: "choice",
      id: "workspace",
      label: "目标 Workspace",
      description: "选择本次操作的目标工作区。",
      required: true,
      multiple: false,
      options: [
        { id: "workspace-a", label: "Workspace A" },
        { id: "workspace-b", label: "Workspace B" },
      ],
    },
  ]);
  const projection = pendingUserInputInteractionProjectionSchema.parse({
    method: RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
    ...params,
  });
  assert.deepEqual(pendingInteractionProjectionSchema.parse(projection), projection);
  assert.deepEqual(Object.keys(projection).sort(), [
    "controls",
    "description",
    "expiresAt",
    "interactionId",
    "method",
    "sensitivity",
    "threadId",
    "title",
    "turnId",
  ]);
  for (const forbidden of [
    { id: "runtime-json-rpc-id" },
    { values: [{ id: "workspace", value: "workspace-a" }] },
    { result: { status: "submitted", values: [] } },
    { token: "do-not-project" },
  ]) {
    assert.throws(() =>
      pendingUserInputInteractionProjectionSchema.parse({
        ...projection,
        ...forbidden,
      }),
    );
  }

  const sourceV13 = {
    thread: {
      id: IDS.thread,
      title: "pending user input",
      model: "mock",
      createdAt: "2026-07-29T12:00:00.000Z",
      updatedAt: "2026-07-29T12:00:00.000Z",
      messageCount: 0,
    },
    messages: { items: [], nextBeforeSequence: null },
    operations: { items: [], nextBeforeSequence: null },
    activeTurn: {
      id: IDS.turn,
      status: "waiting-for-user",
      startedAt: "2026-07-29T12:00:00.000Z",
    },
    pendingApprovals: [],
    pendingInteractions: [projection],
    transcriptCompleteness: "complete",
    eventCursor: null,
  } as const;
  const v12 = projectThreadSnapshotForVersion("1.2", sourceV13);
  assert.deepEqual(v12.pendingInteractions, [projection]);
  for (const version of ["1.1", "1.0"] as const) {
    const legacy = projectThreadSnapshotForVersion(version, sourceV13);
    assert.equal(legacy.activeTurn?.status, "running");
    assert.equal("pendingInteractions" in legacy, false);
  }
});

test("v1.2 active Turn adds waiting-for-user while legacy snapshots map it to running", () => {
  const activeTurn = {
    id: IDS.turn,
    status: "waiting-for-user",
    startedAt: "2026-07-29T12:00:00.000Z",
  } as const;
  assert.deepEqual(activeTurnV12Schema.parse(activeTurn), activeTurn);
  assert.throws(() => activeTurnV11Schema.parse(activeTurn));

  const sourceV13 = {
    thread: {
      id: IDS.thread,
      title: "waiting for user",
      model: "mock",
      createdAt: "2026-07-29T12:00:00.000Z",
      updatedAt: "2026-07-29T12:00:00.000Z",
      messageCount: 0,
    },
    messages: { items: [], nextBeforeSequence: null },
    operations: { items: [], nextBeforeSequence: null },
    activeTurn,
    pendingApprovals: [],
    pendingInteractions: [],
    transcriptCompleteness: "complete",
    eventCursor: null,
  } as const;
  const v12 = projectThreadSnapshotForVersion("1.2", sourceV13);
  assert.equal(v12.activeTurn?.status, "waiting-for-user");

  for (const version of ["1.1", "1.0"] as const) {
    const projected = projectThreadSnapshotForVersion(version, sourceV13);
    assert.equal(projected.activeTurn?.status, "running");
    assert.deepEqual(
      parseRuntimeMethodResultForVersion(version, RUNTIME_METHODS.threadSnapshot, projected),
      projected,
    );
  }
});

test("thread snapshot never exposes raw Tool evidence fields", () => {
  const snapshot = threadSnapshotSchema.parse({
    contextRecovery: null,
    thread: {
      id: IDS.thread,
      title: "demo",
      model: "mock",
      createdAt: "2026-07-28T12:00:00.000Z",
      updatedAt: "2026-07-28T12:00:00.000Z",
      messageCount: 1,
    },
    messages: {
      items: [
        {
          sequence: 0,
          role: "user",
          createdAt: "2026-07-28T12:00:00.000Z",
          parts: [{ type: "text", text: "hello" }],
        },
      ],
      nextBeforeSequence: null,
    },
    operations: { items: [], nextBeforeSequence: null },
    pendingApprovals: [],
    pendingInteractions: [],
    transcriptCompleteness: "complete",
    eventCursor: null,
  });
  const firstPart = snapshot.messages.items[0]?.parts[0];
  assert.ok(firstPart?.type === "text");
  assert.equal(firstPart.text, "hello");
  assert.equal("raw" in snapshot.operations, false);
});

test("structured error data requires a stable Roll error code", () => {
  assert.equal(
    runtimeProtocolErrorDataSchema.parse({
      rollCode: "THREAD_NOT_FOUND",
      retryable: false,
    }).rollCode,
    "THREAD_NOT_FOUND",
  );
  assert.throws(() =>
    runtimeProtocolErrorDataSchema.parse({
      rollCode: "UNKNOWN",
      retryable: false,
    }),
  );
});

test("cross-language golden fixtures keep request, response and event compatibility", () => {
  const initialize = fixture("valid-initialize-request.json");
  assert.equal(initializeParamsSchema.parse(initialize.params).client.name, "golden-client");

  const snapshot = fixture("valid-thread-snapshot-response.json");
  assert.equal(
    parseRuntimeMethodResultForVersion("1.1", RUNTIME_METHODS.threadSnapshot, snapshot.result)
      .messages.items[0]?.parts[0]?.text,
    "hello",
  );
  assert.throws(() => threadSnapshotSchema.parse(snapshot.result));

  const recoveryRequest = fixtureV13("valid-thread-recovery-snapshot-request.json");
  assert.equal(
    parseRuntimeMethodParamsForVersion(
      "1.3",
      RUNTIME_METHODS.threadSnapshot,
      recoveryRequest.params,
    ).recovery,
    true,
  );
  const recoveryResponse = fixtureV13("valid-thread-recovery-snapshot-response.json");
  const parsedRecoveryResponse = parseRuntimeMethodResultForVersion(
    "1.3",
    RUNTIME_METHODS.threadSnapshot,
    recoveryResponse.result,
  );
  assert.equal(
    "recoveryProjection" in parsedRecoveryResponse && parsedRecoveryResponse.recoveryProjection,
    true,
  );
  assert.throws(() =>
    parseRuntimeMethodResultForVersion(
      "1.3",
      RUNTIME_METHODS.threadSnapshot,
      fixtureV13("invalid-thread-recovery-snapshot-response.json").result,
    ),
  );
  assert.throws(() =>
    parseRuntimeMethodResultForVersion(
      "1.3",
      RUNTIME_METHODS.threadSnapshot,
      fixtureV13("invalid-thread-recovery-snapshot-timestamp-response.json").result,
    ),
  );

  const snapshotV12 = fixtureV12("valid-thread-snapshot-response.json");
  assert.equal(
    parseRuntimeMethodResultForVersion("1.2", RUNTIME_METHODS.threadSnapshot, snapshotV12.result)
      .pendingInteractions[0]?.interactionId,
    IDS.interaction,
  );

  const event = fixture("valid-runtime-event-notification.json");
  assert.equal(runtimeEventEnvelopeSchema.parse(event.params).sequence, 7);

  const approvalRequest = fixture("valid-approval-request.json");
  assert.equal(approvalRequest.method, RUNTIME_SERVER_REQUEST_METHODS.approvalRequest);
  assert.equal(
    parseRuntimeServerRequestParams(
      RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
      approvalRequest.params,
    ).approval.id,
    IDS.approval,
  );

  const approvalResponse = fixture("valid-approval-request-response.json");
  assert.equal(
    parseRuntimeServerRequestResult(
      RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
      approvalResponse.result,
    ).decision,
    "reject",
  );

  const userInputRequest = fixtureV12("valid-user-input-request.json");
  assert.equal(userInputRequest.method, RUNTIME_SERVER_REQUEST_METHODS.userInputRequest);
  assert.equal(
    parseRuntimeServerRequestParamsForVersion(
      "1.2",
      RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
      userInputRequest.params,
    ).controls[0]?.label,
    "部署区域",
  );
  const userInputResponse = fixtureV12("valid-user-input-request-response.json");
  assert.equal(
    parseRuntimeServerRequestResultForVersion(
      "1.2",
      RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
      userInputResponse.result,
    ).status,
    "submitted",
  );
  assert.throws(() =>
    userInputRequestParamsV12Schema.parse(
      fixtureV12("invalid-sensitive-user-input-request.json").params,
    ),
  );
  assert.throws(() =>
    userInputResultSchema.parse(fixtureV12("invalid-user-input-request-response.json").result),
  );

  const cancelNotification = fixture("valid-server-request-cancel-notification.json");
  assert.equal(cancelNotification.method, RUNTIME_SERVER_REQUEST_CANCEL_NOTIFICATION);
  const cancelParams = runtimeServerRequestCancelParamsSchema.parse(cancelNotification.params);
  assert.equal(cancelParams.serverRequestId, "approval-rpc-1");
  assert.equal(cancelParams.approvalId, IDS.approval);

  const resolvedEvent = fixture("valid-approval-resolved-event-notification.json");
  assert.equal(
    runtimeEventEnvelopeSchema.parse(resolvedEvent.params).event.type,
    "approval.resolved",
  );

  const invalidTurn = fixture("invalid-turn-start-request.json");
  assert.throws(() =>
    runtimeMethodSchemas[RUNTIME_METHODS.turnStart].params.parse(invalidTurn.params),
  );

  const invalidOperation = fixture("invalid-operation-raw-response.json");
  assert.throws(() => operationGetResultSchema.parse(invalidOperation.result));

  const invalidApprovalResponse = fixture("invalid-approval-request-response.json");
  assert.throws(() =>
    parseRuntimeServerRequestResult(
      RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
      invalidApprovalResponse.result,
    ),
  );

  const invalidV1ResolvedEvent = fixture("invalid-v1-approval-resolved-event-notification.json");
  assert.throws(() => runtimeEventEnvelopeSchema.parse(invalidV1ResolvedEvent.params));
});

test("cross-language event fixtures reject invalid process-local ordering", () => {
  const invalidEvent = fixture("invalid-runtime-event-notification.json");
  assert.throws(() => runtimeEventEnvelopeSchema.parse(invalidEvent.params));
});

test("v1.4 attachment methods stay unavailable to v1.3 sessions", () => {
  for (const method of [
    "attachment.stage",
    "attachment.chunk",
    "attachment.commit",
    "attachment.release",
  ] as const) {
    assert.equal(isRuntimeMethodAvailable("1.4", method), true);
    assert.equal(isRuntimeMethodAvailable("1.3", method), false);
  }
});

test("turn.start attachments are accepted by v1.4 and rejected by v1.3 strict params", () => {
  const attachmentId = "00000000-0000-4000-8000-0000000000c1";
  const base = {
    requestId: "00000000-0000-4000-8000-0000000000c0",
    threadId: IDS.thread,
    turnId: IDS.turn,
  } as const;
  const withAttachments = {
    ...base,
    input: { text: "看下这张图", attachments: [attachmentId] },
  };
  const parsed = parseRuntimeMethodParamsForVersion(
    "1.4",
    RUNTIME_METHODS.turnStart,
    withAttachments,
  );
  assert.deepEqual(parsed.input.attachments, [attachmentId]);
  assert.throws(() =>
    parseRuntimeMethodParamsForVersion("1.3", RUNTIME_METHODS.turnStart, withAttachments),
  );
  assert.throws(() =>
    parseRuntimeMethodParamsForVersion("1.4", RUNTIME_METHODS.turnStart, {
      ...base,
      input: { text: "", attachments: [] },
    }),
  );
  const emptyTextWithAttachment = parseRuntimeMethodParamsForVersion(
    "1.4",
    RUNTIME_METHODS.turnStart,
    { ...base, input: { text: "", attachments: [attachmentId] } },
  );
  assert.equal(emptyTextWithAttachment.input.text, "");
});

test("v1.4 snapshot projects attachment parts down to text-only for v1.3 clients", () => {
  const snapshotV14 = {
    thread: {
      id: IDS.thread,
      title: "demo",
      model: "mock",
      createdAt: "2026-07-28T12:00:00.000Z",
      updatedAt: "2026-07-28T12:00:00.000Z",
      messageCount: 1,
    },
    messages: {
      items: [
        {
          sequence: 0,
          role: "user",
          createdAt: "2026-07-28T12:00:00.000Z",
          parts: [
            { type: "text", text: "看下这张图" },
            { type: "attachment", mediaType: "image/png", bytes: 5161 },
          ],
        },
      ],
      nextBeforeSequence: null,
    },
    operations: { items: [], nextBeforeSequence: null },
    pendingApprovals: [],
    pendingInteractions: [],
    transcriptCompleteness: "complete",
    eventCursor: null,
  } as const;

  const v14 = projectThreadSnapshotForVersion("1.4", snapshotV14);
  assert.equal(v14.messages.items[0]?.parts.length, 2);

  const v13 = projectThreadSnapshotForVersion("1.3", snapshotV14);
  assert.deepEqual(v13.messages.items[0]?.parts, [{ type: "text", text: "看下这张图" }]);
  assert.doesNotMatch(JSON.stringify(v13), /attachment/u);

  const v11 = projectThreadSnapshotForVersion("1.1", snapshotV14);
  assert.deepEqual(v11.messages.items[0]?.parts, [{ type: "text", text: "看下这张图" }]);
});

const FILE_DIFF_FIXTURE = {
  path: "src/a.ts",
  change: "modify",
  added: 1,
  removed: 1,
  hunks: 1,
  unified: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n",
  truncated: false,
} as const;

test("file change diff rides inside approval preview and tool display without touching strict top-level schemas", () => {
  const approval = pendingApprovalSchema.parse({
    id: IDS.approval,
    turnId: IDS.turn,
    agentName: "roll",
    toolName: "edit_file",
    preview: {
      file_path: "src/a.ts",
      explanation: "修改 src/a.ts：1 处编辑",
      [APPROVAL_DIFF_PREVIEW_KEY]: FILE_DIFF_FIXTURE,
    },
  });
  assert.deepEqual(getApprovalDiffPreview(approval), FILE_DIFF_FIXTURE);
  assert.equal(getApprovalExplanation(approval), "修改 src/a.ts：1 处编辑");
  for (const preview of [
    { file_path: "src/a.ts" },
    { diff: null },
    { diff: "not an object" },
    { diff: { ...FILE_DIFF_FIXTURE, change: "delete" } },
    { diff: { ...FILE_DIFF_FIXTURE, added: -1 } },
    { diff: { ...FILE_DIFF_FIXTURE, unified: "x".repeat(FILE_CHANGE_DIFF_UNIFIED_MAX_CHARS + 1) } },
    [],
    null,
  ]) {
    assert.equal(getApprovalDiffPreview({ ...approval, preview }), undefined);
  }
  assert.deepEqual(
    getApprovalDiffPreview({
      ...approval,
      preview: { diff: { ...FILE_DIFF_FIXTURE, futureField: 1 } },
    }),
    FILE_DIFF_FIXTURE,
  );
  const { unified: _dropped, ...statsOnly } = FILE_DIFF_FIXTURE;
  assert.deepEqual(
    getApprovalDiffPreview({ ...approval, preview: { diff: statsOnly } }),
    statsOnly,
  );
  assert.throws(() => pendingApprovalSchema.parse({ ...approval, diff: FILE_DIFF_FIXTURE }));

  for (const protocolVersion of ["1.1", "1.0"] as const) {
    const parsed = runtimeEventEnvelopeSchema.parse({
      protocolVersion,
      runtimeInstanceId: IDS.runtime,
      sequence: 1,
      timestamp: "2026-08-19T12:10:00.000Z",
      threadId: IDS.thread,
      turnId: IDS.turn,
      event: { type: "approval.required", approval },
    });
    assert.deepEqual(
      parsed.event.type === "approval.required"
        ? getApprovalDiffPreview(parsed.event.approval)
        : undefined,
      FILE_DIFF_FIXTURE,
    );
    const completed = runtimeEventEnvelopeSchema.parse({
      protocolVersion,
      runtimeInstanceId: IDS.runtime,
      sequence: 2,
      timestamp: "2026-08-19T12:10:01.000Z",
      threadId: IDS.thread,
      turnId: IDS.turn,
      event: {
        type: "tool.completed",
        toolCallId: "call-1",
        agentName: "roll",
        toolName: "edit_file",
        display: { text: "已完成 1 处修改并写入 src/a.ts：", diff: FILE_DIFF_FIXTURE },
      },
    });
    assert.deepEqual(
      completed.event.type === "tool.completed"
        ? getFileChangeDisplay(completed.event.display)
        : undefined,
      { text: "已完成 1 处修改并写入 src/a.ts：", diff: FILE_DIFF_FIXTURE },
    );
  }
  const durable = runtimeDurableEventV13Schema.parse({
    type: "tool.completed",
    toolCallId: "call-2",
    agentName: "roll",
    toolName: "write_file",
    display: { text: "已写入", diff: FILE_DIFF_FIXTURE },
  });
  assert.deepEqual(
    durable.type === "tool.completed" ? getFileChangeDisplay(durable.display) : undefined,
    { text: "已写入", diff: FILE_DIFF_FIXTURE },
  );
  assert.equal(getFileChangeDisplay("plain text"), undefined);
  assert.equal(getFileChangeDisplay({ text: "x" }), undefined);
  assert.equal(getFileChangeDisplay({ text: 1, diff: FILE_DIFF_FIXTURE }), undefined);
  assert.equal(fileChangeDiffSchema.safeParse(FILE_DIFF_FIXTURE).success, true);
  assert.equal(
    fileChangeDisplaySchema.safeParse({ text: "", diff: FILE_DIFF_FIXTURE }).success,
    true,
  );
});

test("server request projections cover every wire version that supports server requests", () => {
  const cancelInput = {
    interactionId: interactionIdSchema.parse(IDS.interaction),
    serverRequestId: "rpc-7",
    approvalId: approvalIdSchema.parse(IDS.approval),
    reason: "turn-cancelled",
  } as const;
  const approvalInput = {
    interactionId: IDS.interaction,
    threadId: IDS.thread,
    turnId: IDS.turn,
    expiresAt: "2026-07-29T12:10:00.000Z",
    sensitivity: "normal",
    approval: {
      id: IDS.approval,
      turnId: IDS.turn,
      agentName: "browser-use-agent",
      toolName: "click",
      preview: { selector: "#submit" },
    },
  } as const;
  const userInputInput = userInputRequestParams([
    { type: "boolean", id: "dry-run", label: "仅预演", required: true },
  ]);

  for (const version of SUPPORTED_RUNTIME_PROTOCOL_VERSIONS) {
    const capabilities = getRuntimeProtocolCapabilities(version);
    if (!capabilities.serverRequests) {
      assert.throws(() => projectRuntimeServerRequestCancelParams(version, cancelInput), version);
      assert.throws(
        () =>
          projectRuntimeServerRequestParams(
            version,
            RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
            approvalInput,
          ),
        version,
      );
      continue;
    }

    const cancel = projectRuntimeServerRequestCancelParams(version, cancelInput);
    assert.deepEqual(
      parseRuntimeServerRequestCancelParamsForVersion(version, cancel),
      cancel,
      version,
    );
    assert.equal(
      "interactionId" in cancel,
      capabilities.serverRequestCapabilityNegotiation,
      version,
    );

    const approval = projectRuntimeServerRequestParams(
      version,
      RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
      approvalInput,
    );
    assert.deepEqual(
      parseRuntimeServerRequestParamsForVersion(
        version,
        RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
        approval,
      ),
      approval,
      version,
    );

    if (
      isRuntimeServerRequestMethodAvailable(
        version,
        RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
      )
    ) {
      const userInput = projectRuntimeServerRequestParams(
        version,
        RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
        userInputInput,
      );
      assert.deepEqual(
        parseRuntimeServerRequestParamsForVersion(
          version,
          RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
          userInput,
        ),
        userInput,
        version,
      );
    } else {
      assert.throws(
        () =>
          projectRuntimeServerRequestParams(
            version,
            RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
            userInputInput,
          ),
        version,
      );
    }
  }
});

test("Protocol 1.4 golden fixtures keep attachment requests, responses and snapshots compatible", () => {
  const initialized = parseRuntimeMethodResultForVersion(
    "1.4",
    RUNTIME_METHODS.initialize,
    fixtureV14("valid-initialize-response.json").result,
  );
  assert.equal(initialized.protocolVersion, "1.4");
  assert.equal(initialized.features.includes("attachments"), true);
  assert.equal(initialized.limits.maxTurnAttachments, 8);

  const stage = fixtureV14("valid-attachment-stage-request.json");
  assert.equal(
    parseRuntimeMethodParamsForVersion("1.4", RUNTIME_METHODS.attachmentStage, stage.params).source,
    "chunks",
  );
  assert.equal(isRuntimeMethodAvailable("1.3", RUNTIME_METHODS.attachmentStage), false);
  assert.throws(() =>
    parseRuntimeMethodParamsForVersion(
      "1.4",
      RUNTIME_METHODS.attachmentStage,
      fixtureV14("invalid-attachment-stage-sha256-request.json").params,
    ),
  );
  assert.equal(
    parseRuntimeMethodResultForVersion(
      "1.4",
      RUNTIME_METHODS.attachmentStage,
      fixtureV14("valid-attachment-stage-response.json").result,
    ).state,
    "staged",
  );
  assert.equal(
    parseRuntimeMethodParamsForVersion(
      "1.4",
      RUNTIME_METHODS.attachmentChunk,
      fixtureV14("valid-attachment-chunk-request.json").params,
    ).sequence,
    0,
  );
  assert.equal(
    parseRuntimeMethodResultForVersion(
      "1.4",
      RUNTIME_METHODS.attachmentCommit,
      fixtureV14("valid-attachment-commit-response.json").result,
    ).descriptor.displayName,
    "diagram.png",
  );
  for (const name of [
    "valid-attachment-commit-request.json",
    "valid-attachment-release-request.json",
  ] as const) {
    const request = fixtureV14(name);
    assert.equal(
      typeof request.method === "string" && isRuntimeMethodAvailable("1.4", request.method),
      true,
      name,
    );
  }

  const turn = fixtureV14("valid-turn-start-with-attachments-request.json");
  const turnParams = parseRuntimeMethodParamsForVersion(
    "1.4",
    RUNTIME_METHODS.turnStart,
    turn.params,
  );
  assert.equal(turnParams.input.text, "");
  assert.equal(turnParams.input.attachments?.length, 1);
  assert.throws(() =>
    parseRuntimeMethodParamsForVersion("1.3", RUNTIME_METHODS.turnStart, turn.params),
  );
  assert.throws(() =>
    parseRuntimeMethodParamsForVersion(
      "1.4",
      RUNTIME_METHODS.turnStart,
      fixtureV14("invalid-turn-start-too-many-attachments-request.json").params,
    ),
  );

  const snapshot = fixtureV14("valid-thread-snapshot-attachment-part-response.json");
  assert.equal(
    projectThreadSnapshotForVersion("1.4", snapshot.result).messages.items[0]?.parts.length,
    2,
  );
  assert.deepEqual(
    projectThreadSnapshotForVersion("1.3", snapshot.result).messages.items[0]?.parts,
    [{ type: "text", text: "看看这张图" }],
  );

  const event = fixtureV14("valid-runtime-durable-event-notification.json");
  assert.equal(projectRuntimeEventEnvelopeForVersion("1.4", event.params).protocolVersion, "1.4");
});

test("approval.preview 是 1.6 的有界只读扩展，旧版本方法集不变", () => {
  assert.equal(isRuntimeMethodAvailable("1.6", "approval.preview"), true);
  assert.equal(isRuntimeMethodAvailable("1.5", "approval.preview"), false);
  const input = {
    threadId: "00000000-0000-4000-8000-000000000001",
    turnId: "00000000-0000-4000-8000-000000000002",
    approvalId: "00000000-0000-4000-8000-000000000003",
  };
  const params = parseRuntimeMethodParamsForVersion("1.6", "approval.preview", input);
  assert.equal(params.offset, 0);
  assert.equal(params.maxChars, 12_000);
  for (const invalid of [{ offset: -1 }, { maxChars: 0 }, { maxChars: 32_001 }]) {
    assert.throws(() =>
      parseRuntimeMethodParamsForVersion("1.6", "approval.preview", { ...input, ...invalid }),
    );
  }
  assert.throws(() =>
    parseRuntimeMethodResultForVersion("1.6", "approval.preview", {
      text: "x".repeat(32_001),
      totalChars: 32_001,
      nextOffset: null,
    }),
  );
});

test("Protocol 1.8 introduces clientUi.request while keeping 1.0–1.7 registries and pendingInteractions frozen", () => {
  const init18 = initializeResultV18Schema.parse({
    protocolVersion: "1.8",
    runtimeInstanceId: IDS.runtime,
    server: {
      name: "fixture-runtime",
      version: "1.0.0",
      runtimeVersion: "1.0.0",
    },
    features: ["thread-management", "turns", "app-output", "client-ui"],
    limits: {
      maxFrameBytes: RUNTIME_V13_MIN_CLIENT_FRAME_BYTES,
      maxPageSize: 500,
      eventReplay: true,
      idempotencyCacheEntries: 10_000,
      maxAttachmentBytes: 20 * 1_024 * 1_024,
      maxAttachmentChunkBytes: 512 * 1_024,
      maxTurnAttachments: 8,
      maxStagedAttachments: 24,
    },
  });
  assert.equal(init18.protocolVersion, "1.8");
  assert.equal(init18.features.includes("client-ui"), true);
  assert.throws(() =>
    parseRuntimeMethodResultForVersion("1.7", RUNTIME_METHODS.initialize, {
      ...init18,
      protocolVersion: "1.7",
    }),
  );

  assert.equal(
    isRuntimeServerRequestMethodAvailable("1.8", RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest),
    true,
  );
  assert.equal(
    isRuntimeServerRequestMethodRequired("1.8", RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest),
    false,
  );
  for (const legacyVersion of SUPPORTED_RUNTIME_PROTOCOL_VERSIONS_V17) {
    assert.equal(
      isRuntimeServerRequestMethodAvailable(
        legacyVersion,
        RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest,
      ),
      false,
    );
    assert.equal(
      RUNTIME_PROTOCOL_REGISTRY[legacyVersion].serverRequestMethods.some(
        (method: string) => method === RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest,
      ),
      false,
    );
  }

  const capabilityParams = clientCapabilitiesSetParamsSchema.parse({
    revision: 1,
    serverRequestMethods: [
      RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest,
      RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
      RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
    ],
  });
  assert.deepEqual(projectClientCapabilitiesSetResult(capabilityParams, "1.8"), {
    revision: 1,
    acceptedServerRequestMethods: [
      RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
      RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
      RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest,
    ],
  });
  assert.deepEqual(projectClientCapabilitiesSetResult(capabilityParams, "1.7"), {
    revision: 1,
    acceptedServerRequestMethods: [
      RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
      RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
    ],
  });

  const baseInteraction = {
    interactionId: IDS.interaction,
    threadId: IDS.thread,
    turnId: IDS.turn,
    expiresAt: "2026-07-29T12:10:00.000Z",
    sensitivity: "normal" as const,
  };

  const snapshotReq = parseRuntimeServerRequestParamsForVersion(
    "1.8",
    RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest,
    {
      ...baseInteraction,
      operation: "snapshot",
      includeCatalog: true,
    },
  );
  assert.equal(snapshotReq.operation, "snapshot");

  const shellPatchReq = clientUiRequestParamsSchema.parse({
    ...baseInteraction,
    operation: "patch",
    summary: "切换为紧凑模式并添加筛选快捷按钮",
    targetScope: "project",
    payload: {
      kind: "shell",
      tokens: { "--accent": "#2563eb", "--surface-muted": null },
      density: "compact",
      quickActions: [{ id: "qa-filter", label: "筛选高潜", prompt: "筛选高匹配候选人" }],
    },
  });
  assert.equal(shellPatchReq.operation, "patch");

  assert.deepEqual(CLIENT_UI_WORKBENCH_INTENTS, ["upsert", "create", "switch", "delete"]);
  assert.equal(clientUiWorkbenchIntentSchema.parse("create"), "create");

  const workbenchDeclarativeReq = clientUiRequestParamsSchema.parse({
    ...baseInteraction,
    operation: "patch",
    summary: "新建右侧候选人筛选工作台",
    payload: {
      kind: "workbench",
      workbenchId: "wb-candidates",
      intent: "create",
      open: true,
      title: "候选人对比面板",
      widthPx: 520,
      quickActions: [
        { id: "wb-qa-export", label: "导出选中", prompt: "导出当前工作台选中的候选人" },
      ],
      surface: {
        mode: "declarative",
        specVersion: 1,
        root: { type: "DataTable", id: "candidates-table" },
        state: { filter: "senior" },
      },
    },
  });
  assert.equal(workbenchDeclarativeReq.operation, "patch");

  const workbenchSwitchReq = clientUiRequestParamsSchema.parse({
    ...baseInteraction,
    operation: "patch",
    summary: "切换到面试评估工作台",
    payload: {
      kind: "workbench",
      workbenchId: "wb-interview",
      intent: "switch",
      open: true,
    },
  });
  assert.equal(workbenchSwitchReq.operation, "patch");

  const workbenchDeleteReq = clientUiRequestParamsSchema.parse({
    ...baseInteraction,
    operation: "patch",
    summary: "删除已归档工作台",
    payload: {
      kind: "workbench",
      workbenchId: "wb-archived",
      intent: "delete",
      quickActions: null,
    },
  });
  assert.equal(workbenchDeleteReq.operation, "patch");

  const workbenchSandboxedReq = clientUiRequestParamsSchema.parse({
    ...baseInteraction,
    operation: "patch",
    summary: "渲染自定义评分雷达面板",
    payload: {
      kind: "workbench",
      open: true,
      surface: {
        mode: "sandboxed-code",
        entryCode: "export default function Panel() { return null; }",
        props: { candidateCount: 3 },
      },
    },
  });
  assert.equal(workbenchSandboxedReq.operation, "patch");

  const workbenchClearReq = clientUiRequestParamsSchema.parse({
    ...baseInteraction,
    operation: "patch",
    summary: "清空右侧自由工作台",
    expectedRevision: 2,
    payload: {
      kind: "workbench",
      open: false,
      surface: null,
    },
  });
  assert.equal(workbenchClearReq.operation, "patch");
  assert.equal(workbenchClearReq.expectedRevision, 2);

  const actReq = clientUiRequestParamsSchema.parse({
    ...baseInteraction,
    operation: "act",
    expectedRevision: 0,
    componentId: "candidates-table",
    action: "selectRow",
    args: { rowId: "cand-1" },
  });
  assert.equal(actReq.operation, "act");
  assert.equal(actReq.expectedRevision, 0);

  for (const invalidRevisionReq of [
    {
      ...baseInteraction,
      operation: "patch",
      summary: "负版本号",
      expectedRevision: -1,
      payload: { kind: "shell" },
    },
    {
      ...baseInteraction,
      operation: "act",
      expectedRevision: 1.5,
      componentId: "candidates-table",
      action: "selectRow",
    },
    {
      ...baseInteraction,
      operation: "snapshot",
      expectedRevision: 1,
    },
    {
      ...baseInteraction,
      operation: "patch",
      summary: "删除工作台但省略 ID",
      expectedRevision: 2,
      payload: { kind: "workbench", intent: "delete" },
    },
    {
      ...baseInteraction,
      operation: "patch",
      summary: "切换工作台但省略 ID",
      payload: { kind: "workbench", intent: "switch" },
    },
    {
      ...baseInteraction,
      operation: "patch",
      summary: "工作台 ID 仅空白字符",
      payload: { kind: "workbench", intent: "delete", workbenchId: "   " },
    },
    {
      ...baseInteraction,
      operation: "patch",
      summary: "新建工作台但 ID 仅空白字符",
      payload: { kind: "workbench", intent: "create", workbenchId: "\t " },
    },
  ]) {
    assert.throws(() => clientUiRequestParamsSchema.parse(invalidRevisionReq));
  }

  assert.throws(() =>
    parseRuntimeServerRequestParamsForVersion(
      "1.7",
      // @ts-expect-error -- Protocol 1.7 statically excludes clientUi.request
      RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest,
      snapshotReq,
    ),
  );
  assert.throws(() =>
    clientUiRequestParamsSchema.parse({
      ...baseInteraction,
      operation: "patch",
      summary: "",
      payload: { kind: "shell" },
    }),
  );
  assert.throws(() =>
    clientUiRequestParamsSchema.parse({
      ...baseInteraction,
      operation: "patch",
      summary: "非法宽度",
      payload: { kind: "workbench", widthPx: 200 },
    }),
  );
  assert.throws(() =>
    clientUiRequestParamsSchema.parse({
      ...baseInteraction,
      operation: "patch",
      summary: "工作台快捷按钮超限",
      payload: {
        kind: "workbench",
        quickActions: Array.from({ length: 7 }, (_, i) => ({
          id: `qa-${String(i)}`,
          label: "按钮",
          prompt: "执行",
        })),
      },
    }),
  );
  assert.throws(() =>
    clientUiSavedWorkbenchSummarySchema.parse({
      id: "",
      title: "无效",
      hasSurface: true,
      quickActionCount: -1,
      updatedAt: "2026-12-01T00:00:00.000Z",
    }),
  );

  const okRes = parseRuntimeServerRequestResultForVersion(
    "1.8",
    RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest,
    {
      status: "ok",
      revision: 3,
      summary: "已更新右侧工作台",
      snapshot: {
        capabilities: {
          shellTokens: ["--accent"],
          workbenchModes: ["declarative", "sandboxed-code"],
          catalog: { DataTable: { props: ["columns", "rows"] } },
        },
        shell: { density: "compact" },
        workbench: {
          open: true,
          activeWorkbenchId: "wb-candidates",
          title: "候选人对比面板",
          widthPx: 520,
          mode: "declarative",
          quickActions: [
            { id: "wb-qa-export", label: "导出选中", prompt: "导出当前工作台选中的候选人" },
          ],
          savedWorkbenches: [
            {
              id: "wb-candidates",
              title: "候选人对比面板",
              hasSurface: true,
              quickActionCount: 1,
              updatedAt: "2026-12-01T12:00:00.000Z",
            },
            {
              id: "wb-interview",
              title: "面试评估表",
              hasSurface: true,
              quickActionCount: 0,
              updatedAt: "2026-12-01T11:30:00.000Z",
            },
          ],
          stateTree: { selectedRowId: "cand-1" },
        },
      },
      actionResult: { updated: true },
    },
  );
  assert.equal(okRes.status, "ok");

  const rejectedRes = clientUiRequestResultSchema.parse({
    status: "rejected",
    reason: "未知的组件类型",
    issues: [{ path: "payload.surface.root.type", message: "Unsupported block FooChart" }],
  });
  assert.equal(rejectedRes.status, "rejected");

  const unavailableRes = clientUiRequestResultSchema.parse({
    status: "unavailable",
    reason: "当前窗口不支持自由工作台",
  });
  assert.equal(unavailableRes.status, "unavailable");

  assert.equal(
    pendingInteractionProjectionSchema.safeParse({
      ...baseInteraction,
      method: RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest,
      operation: "snapshot",
    }).success,
    false,
  );

  const event18 = runtimeEventEnvelopeV18Schema.parse({
    protocolVersion: "1.8",
    runtimeInstanceId: IDS.runtime,
    sequence: 1,
    timestamp: "2026-07-29T12:10:00.000Z",
    threadId: IDS.thread,
    durability: "durable",
    eventId: IDS.event,
    cursor: CURSORS.first,
    event: { type: "capabilities.changed" },
  });
  assert.equal(event18.protocolVersion, "1.8");

  const protocolPkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as {
    readonly exports: Readonly<Record<string, unknown>>;
    readonly publishConfig: { readonly exports: Readonly<Record<string, unknown>> };
  };
  assert.equal(
    protocolPkg.exports["./schema/1.8"],
    "./dist/schema/roll-runtime-protocol-v1.8.schema.json",
  );
  assert.equal(
    protocolPkg.publishConfig.exports["./schema/1.8"],
    "./dist/schema/roll-runtime-protocol-v1.8.schema.json",
  );
  const schemaV18Url = new URL(
    "../dist/schema/roll-runtime-protocol-v1.8.schema.json",
    import.meta.url,
  );
  const schemaLatestUrl = new URL(
    "../dist/schema/roll-runtime-protocol-v1.schema.json",
    import.meta.url,
  );
  if (existsSync(schemaV18Url) && existsSync(schemaLatestUrl)) {
    const schemaV18 = JSON.parse(readFileSync(schemaV18Url, "utf8")) as { readonly $id: string };
    const schemaLatest = JSON.parse(readFileSync(schemaLatestUrl, "utf8")) as {
      readonly $id: string;
    };
    assert.equal(schemaV18.$id, "urn:roll-agent:schema:runtime-protocol:1.8");
    assert.equal(schemaLatest.$id, schemaV18.$id);
  }
});

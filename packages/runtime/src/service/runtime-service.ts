import { ModelConfigController, type RuntimeModelConfigHost } from "./model-config-controller.ts";
import { startPerfSpan } from "../perf-trace.ts";
import type { SessionClaim } from "../ownership/session-claims.ts";
import { createHash, randomUUID } from "node:crypto";
import type { ModelMessage } from "ai";
import {
  APPROVAL_DIFF_PREVIEW_KEY,
  type AppOutputDescriptor,
  type OperationViewV15,
  type OperationView,
  initializeResultSchema,
  APPROVAL_EXPLANATION_PREVIEW_KEY,
  RUNTIME_ERROR_CODES,
  RUNTIME_FEATURES_V13,
  RUNTIME_METHODS,
  RUNTIME_V14_MAX_ATTACHMENT_BYTES,
  RUNTIME_V14_MAX_ATTACHMENT_CHUNK_BYTES,
  RUNTIME_V14_MAX_STAGED_ATTACHMENTS,
  RUNTIME_V14_MAX_TURN_ATTACHMENTS,
  SUPPORTED_RUNTIME_PROTOCOL_VERSIONS,
  approvalExplanationSchema,
  approvalIdSchema,
  normalizeUserInputResultForForm,
  operationIdSchema,
  parseLatestRuntimeMethodResult,
  runtimeDurableEventV16Schema,
  runtimeEphemeralEventV16Schema,
  runtimeInstanceIdSchema,
  runtimeProtocolVersionSchema,
  streamIdSchema,
  threadIdSchema,
  threadModelStatusV16Schema,
  threadModelStatusV17Schema,
  userInputFormSchema,
  type ActiveTurn,
  type ApprovalResolution,
  type ClientUiOperation,
  type ClientUiRequestResult,
  type InitializeParams,
  type InitializeResult,
  type JsonValue,
  type PendingApproval,
  type RuntimeEvent,
  type RuntimeEventEnvelopeV16,
  type RuntimeEventsResumeParams,
  type RuntimeEventsResumeResult,
  type RuntimeInstanceId,
  type RuntimeModelConfigStatus,
  type LatestRuntimeMethodParams,
  type LatestRuntimeMethodResult,
  type RuntimeMethodParams,
  type RuntimeMethodResult,
  type RuntimeProtocolVersion,
  type RuntimeProtocolErrorDataV14,
  type ThreadSnapshotV16Full,
  type ThreadId,
  type ThreadSummary,
  type TurnId,
  type UiMessageV14,
  type UserInputForm,
  type UserInputResult,
} from "@roll-agent/protocol";
import type { AgentSession } from "../engine/agent-session.ts";
import {
  isEffortAwareModelCatalog,
  ThreadModelError,
  type ThreadModelEngine,
  type ThreadModelEngineStatus,
  type ThreadModelHostCatalog,
} from "../engine/thread-model-engine.ts";
import type { SessionAttachment } from "../engine/session-attachments.ts";
import { AttachmentStore, type AttachmentStoreFailure } from "./attachment-store.ts";
import type { SessionUserInputRequestId } from "../interaction/user-input-interaction-manager.ts";
import { createSafeCapabilitySnapshot } from "../engine/capability-manifest.ts";
import { TurnReasoningDisplay } from "./turn-reasoning-display.ts";
import type { ReasoningPresentation, SessionEvent } from "../types/events.ts";
import {
  isSensitiveFieldName,
  redactSecretText,
  toRedactedToolExecutionRecordSummary,
} from "../tool-bridge/tool-execution-record.ts";
import type { ToolOutcome } from "../tool-bridge/normalize-result.ts";
import {
  RuntimeEventCursorExpiredError,
  RuntimeEventCursorGapError,
  ThreadStore,
  type ReadTranscriptTurnContextOptions,
  type StoredRuntimeEvent,
  type SequencedToolExecutionRecord,
  type ThreadRecord,
  type ToolExecutionTimestampEntry,
  type TranscriptTurnBoundary,
  type TranscriptTurnContext,
} from "../store/thread-store.ts";

export type { RuntimeModelConfigHost } from "./model-config-controller.ts";

const DEFAULT_MAX_FRAME_BYTES = 4 * 1_024 * 1_024;
const DEFAULT_MAX_PAGE_SIZE = 500;
const DEFAULT_IDEMPOTENCY_CACHE_ENTRIES = 10_000;
const MAX_SAFE_STRING_CHARS = 16_000;
const MAX_SAFE_ARRAY_ITEMS = 64;
const MAX_SAFE_OBJECT_KEYS = 128;
const MAX_SAFE_DEPTH = 16;
const REDACTED_KEYS = new Set([
  "_meta",
  "authorization",
  "cookie",
  "password",
  "provideroptions",
  "raw",
  "secret",
  "token",
]);

type RollErrorCode = RuntimeProtocolErrorDataV14["rollCode"];

export type RuntimeServiceSession = Pick<
  AgentSession,
  | "id"
  | "send"
  | "approve"
  | "reject"
  | "cancel"
  | "close"
  | "getCapabilityManifest"
  | "getCapabilityTurnContext"
> &
  Partial<
    Pick<
      AgentSession,
      | "setUserInputAvailable"
      | "resolveUserInput"
      | "cancelUserInput"
      | "setClientUiAvailable"
      | "setClientUiHandler"
      | "assertWritable"
      | "addCloseBarrier"
    >
  >;

export interface RuntimeServiceEngine extends Partial<
  Pick<
    ThreadModelEngine,
    | "supportsThreadEffort"
    | "getModelCatalog"
    | "getThreadModel"
    | "setThreadModel"
    | "setModelBusyCheck"
    | "settleThreadModel"
    | "failThreadModelSettlement"
    | "assertThreadModelReady"
    | "closeModelSelections"
    | "hasThreadReasoning"
  >
> {
  createSession(input?: { readonly title?: string }): Promise<RuntimeServiceSession>;
  resumeSession(threadId: string): Promise<RuntimeServiceSession>;
}

export interface RuntimeServiceOptions {
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly runtimeVersion?: string;
  readonly maxFrameBytes?: number;
  readonly idempotencyCacheEntries?: number;
  /** Accept only source-classified deltas of this kind. Text requires a separate local subscription. */
  readonly providerReasoning?: ReasoningPresentation["kind"];
  readonly modelConfig?: RuntimeModelConfigHost;
  /**
   * Optional host-controlled projection. Raw model reasoning is never sent to public clients.
   * Supplying this enables the `reasoning-summary` capability.
   */
  readonly reasoningSummaryProjector?: (delta: string) => string | undefined;
  /** Supplying this enables the Protocol 1.4 `attachments` capability. */
  readonly attachmentStore?: AttachmentStore;
}

export interface RuntimeApprovalIdentity {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly approvalId: ReturnType<typeof approvalIdSchema.parse>;
}

export type RuntimeApprovalDecision =
  | { readonly decision: "approve"; readonly scope?: "once" | "session" }
  | { readonly decision: "reject"; readonly reason?: string };

interface ActiveTurnState {
  readonly ownership: SessionClaim | undefined;
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly session: RuntimeServiceSession;
  readonly startedAt: string;
  status: ActiveTurn["status"];
  interactionFailure: string | undefined;
}

interface TurnProjectionState {
  readonly reasoning: TurnReasoningDisplay | undefined;
  streamId: ReturnType<typeof streamIdSchema.parse> | undefined;
  text: string;
  terminalEvent:
    | Extract<
        RuntimeEvent,
        {
          readonly type: "turn.completed" | "turn.cancelled" | "turn.failed";
        }
      >
    | undefined;
}

interface PendingApprovalState {
  readonly ownership: SessionClaim | undefined;
  readonly threadId: ThreadId;
  readonly session: RuntimeServiceSession;
  readonly approval: PendingApproval;
  readonly expiresAt: string | undefined;
  readonly fullDiff: string | undefined;
}

interface PendingUserInputState {
  readonly requestId: SessionUserInputRequestId;
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly session: RuntimeServiceSession;
  readonly form: UserInputForm;
  readonly expiresAt: string;
}

export type RuntimeThreadSnapshot = Omit<ThreadSnapshotV16Full, "pendingInteractions">;

export interface RuntimeEventReplayBatch extends RuntimeEventsResumeResult {
  readonly events: readonly StoredRuntimeEvent[];
}

export type RuntimeUserInputInteractionEvent =
  | {
      readonly type: "required";
      readonly requestId: SessionUserInputRequestId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly form: UserInputForm;
      readonly expiresAt: string;
    }
  | {
      readonly type: "settled";
      readonly requestId: SessionUserInputRequestId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly reason: string;
    };

export interface RuntimeClientUiRequestInput {
  readonly requestId: string;
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly operation: ClientUiOperation;
  readonly expiresAt: string;
  readonly signal: AbortSignal;
}

export type RuntimeClientUiRequester = (
  input: RuntimeClientUiRequestInput,
) => Promise<ClientUiRequestResult>;

export class RuntimeServiceError extends Error {
  readonly rollCode: RollErrorCode;
  readonly retryable: boolean;
  readonly details: unknown;

  constructor(
    rollCode: RollErrorCode,
    message: string,
    options: { readonly retryable?: boolean; readonly details?: unknown } = {},
  ) {
    super(message);
    this.name = "RuntimeServiceError";
    this.rollCode = rollCode;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }
}

type MutationRuntimeMethod =
  | typeof RUNTIME_METHODS.threadModelSet
  | typeof RUNTIME_METHODS.modelConfigReload
  | typeof RUNTIME_METHODS.threadCreate
  | typeof RUNTIME_METHODS.threadRename
  | typeof RUNTIME_METHODS.threadDelete
  | typeof RUNTIME_METHODS.threadDetach
  | typeof RUNTIME_METHODS.turnStart
  | typeof RUNTIME_METHODS.turnCancel
  | typeof RUNTIME_METHODS.approvalRespond
  | typeof RUNTIME_METHODS.attachmentStage
  | typeof RUNTIME_METHODS.attachmentChunk
  | typeof RUNTIME_METHODS.attachmentCommit
  | typeof RUNTIME_METHODS.attachmentRelease;

interface MutationRequestEntry {
  readonly method: MutationRuntimeMethod;
  readonly fingerprint: string;
  readonly response: Promise<unknown>;
}

function mutationRequestFingerprint(params: unknown): string {
  const serialized = JSON.stringify(params);
  if (serialized === undefined) {
    throw new RuntimeServiceError(
      RUNTIME_ERROR_CODES.invalidParams,
      "无法为 mutation 请求生成稳定指纹",
    );
  }
  return createHash("sha256").update(serialized).digest("hex");
}

type CachedMutationResult<TMethod extends MutationRuntimeMethod> =
  TMethod extends typeof RUNTIME_METHODS.threadModelSet
    ? ThreadModelEngineStatus
    : LatestRuntimeMethodResult<TMethod>;

function parseCachedMutationResult<TMethod extends MutationRuntimeMethod>(
  method: TMethod,
  result: unknown,
): CachedMutationResult<TMethod> {
  if (method === RUNTIME_METHODS.threadModelSet) {
    const latest = threadModelStatusV17Schema.safeParse(result);
    return (
      latest.success ? latest.data : threadModelStatusV16Schema.parse(result)
    ) as CachedMutationResult<TMethod>;
  }
  return parseLatestRuntimeMethodResult(method, result) as CachedMutationResult<TMethod>;
}

export class MutationRequestCache {
  private readonly maxEntries: number;
  private readonly inFlight = new Map<string, MutationRequestEntry>();
  private readonly settled = new Map<string, MutationRequestEntry>();

  constructor(maxEntries: number) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error("idempotencyCacheEntries must be a positive integer");
    }
    this.maxEntries = maxEntries;
  }

  run<TMethod extends MutationRuntimeMethod>(
    requestId: string,
    method: TMethod,
    params: LatestRuntimeMethodParams<TMethod>,
    action: () => CachedMutationResult<TMethod> | Promise<CachedMutationResult<TMethod>>,
  ): Promise<CachedMutationResult<TMethod>> {
    const fingerprint = mutationRequestFingerprint(params);
    const inFlight = this.inFlight.get(requestId);
    if (inFlight !== undefined) {
      this.assertMatchingRequest(requestId, method, fingerprint, inFlight);
      return inFlight.response.then((result) => parseCachedMutationResult(method, result));
    }
    const settled = this.settled.get(requestId);
    if (settled !== undefined) {
      this.assertMatchingRequest(requestId, method, fingerprint, settled);
      this.settled.delete(requestId);
      this.settled.set(requestId, settled);
      return settled.response.then((result) => parseCachedMutationResult(method, result));
    }
    const pending = Promise.resolve().then(action);
    const entry: MutationRequestEntry = {
      method,
      fingerprint,
      response: pending,
    };
    this.inFlight.set(requestId, entry);
    pending.then(
      () => {
        this.settle(requestId, entry);
      },
      () => {
        this.settle(requestId, entry);
      },
    );
    return pending;
  }

  async settlePending(): Promise<void> {
    await Promise.allSettled([...this.inFlight.values()].map((entry) => entry.response));
  }

  clear(): void {
    this.inFlight.clear();
    this.settled.clear();
  }

  private assertMatchingRequest(
    requestId: string,
    method: MutationRuntimeMethod,
    fingerprint: string,
    entry: MutationRequestEntry,
  ): void {
    if (entry.method === method && entry.fingerprint === fingerprint) {
      return;
    }
    throw new RuntimeServiceError(
      RUNTIME_ERROR_CODES.invalidParams,
      `requestId "${requestId}" 已用于不同请求`,
    );
  }

  private settle(requestId: string, entry: MutationRequestEntry): void {
    if (this.inFlight.get(requestId) !== entry) {
      return;
    }
    this.inFlight.delete(requestId);
    this.settled.set(requestId, entry);
    while (this.settled.size > this.maxEntries) {
      const oldestRequestId = this.settled.keys().next().value;
      if (oldestRequestId === undefined) {
        return;
      }
      this.settled.delete(oldestRequestId);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeJson(value: unknown, key: string | undefined, depth = 0): JsonValue {
  if (key !== undefined && (REDACTED_KEYS.has(key.toLowerCase()) || isSensitiveFieldName(key))) {
    return "[redacted]";
  }
  if (depth >= MAX_SAFE_DEPTH) {
    return "[nested value omitted]";
  }
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const redacted = redactSecretText(value);
    return redacted.length <= MAX_SAFE_STRING_CHARS
      ? redacted
      : `${redacted.slice(0, MAX_SAFE_STRING_CHARS)}\n[value clipped]`;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (Array.isArray(value)) {
    const visible = value
      .slice(0, MAX_SAFE_ARRAY_ITEMS)
      .map((item) => safeJson(item, undefined, depth + 1));
    if (value.length > MAX_SAFE_ARRAY_ITEMS) {
      visible.push(`[${String(value.length - MAX_SAFE_ARRAY_ITEMS)} items omitted]`);
    }
    return visible;
  }
  if (isRecord(value)) {
    const output: Record<string, JsonValue> = {};
    for (const [childKey, childValue] of Object.entries(value).slice(0, MAX_SAFE_OBJECT_KEYS)) {
      if (childValue !== undefined) {
        output[childKey] = safeJson(childValue, childKey, depth + 1);
      }
    }
    if (Object.keys(value).length > MAX_SAFE_OBJECT_KEYS) {
      output._omitted = `${String(Object.keys(value).length - MAX_SAFE_OBJECT_KEYS)} keys omitted`;
    }
    return output;
  }
  return value === undefined ? null : String(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function messageText(message: ModelMessage): string {
  const content: unknown = message.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((part) =>
      isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
    )
    .join("");
}

function base64ByteLength(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor(data.length / 4) * 3 - padding);
}

function messageAttachmentParts(
  message: ModelMessage,
): Extract<UiMessageV14["parts"][number], { type: "attachment" }>[] {
  const content: unknown = message.content;
  if (message.role !== "user" || !Array.isArray(content)) {
    return [];
  }
  return content.flatMap((part) => {
    if (!isRecord(part)) {
      return [];
    }
    if (
      part.type === "file" &&
      typeof part.mediaType === "string" &&
      typeof part.data === "string"
    ) {
      return [
        {
          type: "attachment" as const,
          mediaType: part.mediaType,
          bytes: base64ByteLength(part.data),
        },
      ];
    }
    if (part.type === "image" && typeof part.image === "string") {
      return [
        {
          type: "attachment" as const,
          mediaType: "image/*",
          bytes: base64ByteLength(part.image),
        },
      ];
    }
    return [];
  });
}

function toThreadId(id: string): ThreadId {
  return threadIdSchema.parse(id);
}

function toThreadSummary(store: ThreadStore, record: ThreadRecord): ThreadSummary {
  return {
    id: toThreadId(record.id),
    ...(record.title !== undefined ? { title: record.title } : {}),
    ...(record.model !== undefined ? { model: record.model } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    messageCount: store.countTranscriptMessages(record.id),
  };
}

function toUiMessage(
  entry: ReturnType<ThreadStore["listRecentTranscriptMessages"]>["entries"][number],
): UiMessageV14 | undefined {
  if (entry.message.role !== "user" && entry.message.role !== "assistant") {
    return undefined;
  }
  const text = redactSecretText(messageText(entry.message));
  return {
    sequence: entry.sequence,
    role: entry.message.role,
    createdAt: entry.createdAt,
    parts: [
      ...(text.length > 0 ? [{ type: "text" as const, text }] : []),
      ...messageAttachmentParts(entry.message),
    ],
  };
}

function messageToolCallIds(message: ModelMessage): readonly string[] {
  if (!Array.isArray(message.content)) {
    return [];
  }
  const seen = new Set<string>();
  if (message.role === "assistant") {
    for (const part of message.content) {
      if (part.type === "tool-call" && part.toolCallId.length > 0) {
        seen.add(part.toolCallId);
      }
    }
  } else if (message.role === "tool") {
    for (const part of message.content) {
      if (part.type === "tool-result" && part.toolCallId.length > 0) {
        seen.add(part.toolCallId);
      }
    }
  }
  return [...seen];
}

interface SnapshotProjectionDeps {
  readonly hasAnyToolExecutions: () => boolean;
  readonly readTurnContext: (
    firstSequence: number,
    lastSequence: number,
    options: ReadTranscriptTurnContextOptions,
  ) => TranscriptTurnContext;
  readonly lookupToolTimestamps: (
    toolCallIds: readonly string[],
  ) => readonly ToolExecutionTimestampEntry[];
}

interface SnapshotProjectionNode {
  readonly sequence: number;
  readonly role: string;
  readonly storedMs: number;
  readonly toolCallIds: readonly string[];
  readonly pageUiMessage: UiMessageV14 | undefined;
}

interface TurnToolInvocationSlot {
  readonly callNodeSequence: number;
  resultNodeSequence: number | undefined;
  matchedMs: number | undefined;
}

interface TurnProjectionSegment {
  readonly nodes: readonly SnapshotProjectionNode[];
  readonly turnUserMs: number | undefined;
  readonly nextUserSequence: number;
  readonly nextUserMs: number | undefined;
}

const UI_MESSAGE_ROLES = ["user", "assistant"] as const;
type UiMessageRole = (typeof UI_MESSAGE_ROLES)[number];

function isUiMessageRole(role: string): role is UiMessageRole {
  return role === UI_MESSAGE_ROLES[0] || role === UI_MESSAGE_ROLES[1];
}

function buildTurnProjectionSegments(
  allNodes: readonly SnapshotProjectionNode[],
  nextUserAfterWindow: TranscriptTurnBoundary | undefined,
): TurnProjectionSegment[] {
  const segments: TurnProjectionSegment[] = [];
  let currentNodes: SnapshotProjectionNode[] = [];
  let currentTurnUserMs: number | undefined;
  for (const node of allNodes) {
    if (node.role === "user") {
      if (currentNodes.length > 0) {
        segments.push({
          nodes: currentNodes,
          turnUserMs: currentTurnUserMs,
          nextUserSequence: node.sequence,
          nextUserMs: Number.isFinite(node.storedMs) ? node.storedMs : undefined,
        });
      }
      currentNodes = [node];
      currentTurnUserMs = Number.isFinite(node.storedMs) ? node.storedMs : undefined;
    } else {
      currentNodes.push(node);
    }
  }
  if (currentNodes.length > 0) {
    const afterMs =
      nextUserAfterWindow === undefined ? undefined : Date.parse(nextUserAfterWindow.createdAt);
    segments.push({
      nodes: currentNodes,
      turnUserMs: currentTurnUserMs,
      nextUserSequence: nextUserAfterWindow?.sequence ?? Number.POSITIVE_INFINITY,
      nextUserMs: afterMs !== undefined && Number.isFinite(afterMs) ? afterMs : undefined,
    });
  }
  return segments;
}

function matchSegmentToolBounds(
  segment: TurnProjectionSegment,
  timestampsByCallId: ReadonlyMap<string, readonly ToolExecutionTimestampEntry[]>,
): ({ readonly minMs: number; readonly maxMs: number } | undefined)[] {
  const { nodes } = segment;
  const firstNode = nodes[0];
  if (firstNode === undefined) {
    return [];
  }
  const segmentFirstSequence = firstNode.sequence;
  const slotsByCallId = new Map<string, TurnToolInvocationSlot[]>();
  const pendingSlotsByCallId = new Map<string, TurnToolInvocationSlot[]>();
  const nodeSlots: (readonly TurnToolInvocationSlot[])[] = nodes.map((node) => {
    if ((node.role !== "assistant" && node.role !== "tool") || node.toolCallIds.length === 0) {
      return [];
    }
    return node.toolCallIds.map((toolCallId) => {
      let allSlots = slotsByCallId.get(toolCallId);
      if (allSlots === undefined) {
        allSlots = [];
        slotsByCallId.set(toolCallId, allSlots);
      }
      let pending = pendingSlotsByCallId.get(toolCallId);
      if (pending === undefined) {
        pending = [];
        pendingSlotsByCallId.set(toolCallId, pending);
      }
      if (node.role === "assistant") {
        // Any prior unmatched call with the same ID from an earlier assistant message is dangling.
        pending.length = 0;
        const slot: TurnToolInvocationSlot = {
          callNodeSequence: node.sequence,
          resultNodeSequence: undefined,
          matchedMs: undefined,
        };
        allSlots.push(slot);
        pending.push(slot);
        return slot;
      }
      const openSlot = pending.shift();
      if (openSlot !== undefined) {
        openSlot.resultNodeSequence = node.sequence;
        return openSlot;
      }
      const orphanSlot: TurnToolInvocationSlot = {
        callNodeSequence: node.sequence,
        resultNodeSequence: node.sequence,
        matchedMs: undefined,
      };
      allSlots.push(orphanSlot);
      return orphanSlot;
    });
  });

  const consumedSequences = new Set<number>();
  for (const [toolCallId, slots] of slotsByCallId) {
    const bucket = timestampsByCallId.get(toolCallId);
    if (bucket === undefined || slots.length === 0) {
      continue;
    }
    const candidates = bucket.flatMap((item) => {
      if (consumedSequences.has(item.sequence)) {
        return [];
      }
      const itemMs = Date.parse(item.createdAt);
      if (!Number.isFinite(itemMs)) {
        return [];
      }
      if (item.coverageTranscriptSequence !== null) {
        return item.coverageTranscriptSequence >= segmentFirstSequence &&
          item.coverageTranscriptSequence < segment.nextUserSequence
          ? [{ item, itemMs }]
          : [];
      }
      if (segment.turnUserMs !== undefined && itemMs < segment.turnUserMs) {
        return [];
      }
      if (segment.nextUserMs !== undefined && itemMs >= segment.nextUserMs) {
        return [];
      }
      return [{ item, itemMs }];
    });
    if (candidates.length === 0) {
      continue;
    }
    const completedSlots = slots.filter((slot) => slot.resultNodeSequence !== undefined);
    const effectiveSlots =
      completedSlots.length > 0 && candidates.length <= completedSlots.length
        ? completedSlots
        : slots;
    const matchableCandidates = candidates.flatMap((candidate) => {
      const covSeq = candidate.item.coverageTranscriptSequence;
      if (covSeq === null) {
        return [{ ...candidate, maxSlotIndex: effectiveSlots.length - 1 }];
      }
      let maxSlotIndex = -1;
      for (let slotIndex = 0; slotIndex < effectiveSlots.length; slotIndex += 1) {
        const slot = effectiveSlots[slotIndex];
        if (slot !== undefined && slot.callNodeSequence <= covSeq) {
          maxSlotIndex = slotIndex;
        }
      }
      return maxSlotIndex >= 0 ? [{ ...candidate, maxSlotIndex }] : [];
    });
    let slotCursor = effectiveSlots.length - 1;
    for (
      let candidateIndex = matchableCandidates.length - 1;
      candidateIndex >= 0 && slotCursor >= 0;
      candidateIndex -= 1
    ) {
      const candidate = matchableCandidates[candidateIndex];
      if (candidate === undefined) {
        continue;
      }
      slotCursor = Math.min(slotCursor, candidate.maxSlotIndex);
      const targetSlot = effectiveSlots[slotCursor];
      if (targetSlot !== undefined) {
        consumedSequences.add(candidate.item.sequence);
        targetSlot.matchedMs = candidate.itemMs;
      }
      slotCursor -= 1;
    }
  }

  return nodeSlots.map((slotsForNode) => {
    let minMs = Number.POSITIVE_INFINITY;
    let maxMs = Number.NEGATIVE_INFINITY;
    for (const slot of slotsForNode) {
      if (slot.matchedMs !== undefined) {
        minMs = Math.min(minMs, slot.matchedMs);
        maxMs = Math.max(maxMs, slot.matchedMs);
      }
    }
    return Number.isFinite(minMs) && Number.isFinite(maxMs) ? { minMs, maxMs } : undefined;
  });
}

function projectSingleTurnSegment(
  segment: TurnProjectionSegment,
  timestampsByCallId: ReadonlyMap<string, readonly ToolExecutionTimestampEntry[]>,
): UiMessageV14[] {
  const { nodes } = segment;
  const matchedToolBounds = matchSegmentToolBounds(segment, timestampsByCallId);
  const laterAnchorCeilingMs = new Array<number>(nodes.length).fill(Number.POSITIVE_INFINITY);
  let runningCeilingMs = Number.POSITIVE_INFINITY;
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (node === undefined) {
      continue;
    }
    if (node.role === "user") {
      runningCeilingMs = Number.POSITIVE_INFINITY;
      continue;
    }
    laterAnchorCeilingMs[index] = runningCeilingMs;
    const bounds = matchedToolBounds[index];
    if (bounds !== undefined) {
      runningCeilingMs = Math.min(runningCeilingMs, bounds.minMs);
    }
  }

  let prevTurnUiMs: number | undefined;
  let prevTurnToolMaxMs: number | undefined;
  const projected: UiMessageV14[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (node === undefined) {
      continue;
    }
    const bounds = matchedToolBounds[index];
    if (!isUiMessageRole(node.role)) {
      if (bounds !== undefined) {
        prevTurnToolMaxMs =
          prevTurnToolMaxMs === undefined
            ? bounds.maxMs
            : Math.max(prevTurnToolMaxMs, bounds.maxMs);
      }
      continue;
    }
    if (node.role === "user") {
      prevTurnUiMs = Number.isFinite(node.storedMs) ? node.storedMs : undefined;
      prevTurnToolMaxMs = undefined;
      if (node.pageUiMessage !== undefined) {
        projected.push(node.pageUiMessage);
      }
      continue;
    }
    if (!Number.isFinite(node.storedMs)) {
      if (node.pageUiMessage !== undefined) {
        projected.push(node.pageUiMessage);
      }
      continue;
    }
    const ceilingMs = laterAnchorCeilingMs[index] ?? Number.POSITIVE_INFINITY;
    let targetMs = node.storedMs;
    if (bounds !== undefined) {
      const upperMs = Math.min(bounds.minMs, ceilingMs);
      targetMs = Math.min(node.storedMs, upperMs);
      if (prevTurnToolMaxMs !== undefined) {
        const afterPrevToolMs =
          prevTurnToolMaxMs + 1 <= upperMs
            ? prevTurnToolMaxMs + 1
            : Math.min(prevTurnToolMaxMs, upperMs);
        targetMs = Math.max(targetMs, afterPrevToolMs);
      }
      if (prevTurnUiMs !== undefined) {
        targetMs = Math.max(targetMs, Math.min(prevTurnUiMs, upperMs));
      }
      prevTurnToolMaxMs =
        prevTurnToolMaxMs === undefined ? bounds.maxMs : Math.max(prevTurnToolMaxMs, bounds.maxMs);
    } else if (Number.isFinite(ceilingMs) && node.storedMs > ceilingMs) {
      targetMs = Math.min(node.storedMs, ceilingMs);
      if (prevTurnToolMaxMs !== undefined) {
        targetMs = Math.max(targetMs, Math.min(prevTurnToolMaxMs + 1, ceilingMs));
      }
      if (prevTurnUiMs !== undefined) {
        targetMs = Math.max(targetMs, Math.min(prevTurnUiMs, ceilingMs));
      }
    } else {
      if (prevTurnToolMaxMs !== undefined) {
        targetMs = Math.max(targetMs, prevTurnToolMaxMs + 1);
      }
      if (prevTurnUiMs !== undefined) {
        targetMs = Math.max(targetMs, prevTurnUiMs);
      }
    }
    prevTurnUiMs = targetMs;
    if (node.pageUiMessage !== undefined) {
      projected.push(
        targetMs === node.storedMs
          ? node.pageUiMessage
          : {
              ...node.pageUiMessage,
              createdAt: new Date(targetMs).toISOString(),
            },
      );
    }
  }
  return projected;
}

function projectSnapshotUiMessages(
  entries: ReturnType<ThreadStore["listRecentTranscriptMessages"]>["entries"],
  deps: SnapshotProjectionDeps,
): UiMessageV14[] {
  const firstEntry = entries[0];
  const lastEntry = entries[entries.length - 1];
  if (firstEntry === undefined || lastEntry === undefined) {
    return [];
  }
  const pageNodes: SnapshotProjectionNode[] = entries.map((entry) => ({
    sequence: entry.sequence,
    role: entry.message.role,
    storedMs: Date.parse(entry.createdAt),
    toolCallIds: messageToolCallIds(entry.message),
    pageUiMessage: toUiMessage(entry),
  }));
  const defaultMessages = (): UiMessageV14[] =>
    pageNodes.flatMap((node) => (node.pageUiMessage === undefined ? [] : [node.pageUiMessage]));
  if (!pageNodes.some((node) => node.pageUiMessage !== undefined)) {
    return [];
  }
  if (!deps.hasAnyToolExecutions()) {
    return defaultMessages();
  }
  const includeLeadingTurn = firstEntry.message.role !== "user";
  const includeTrailingTurn = lastEntry.message.role !== "user";
  if (!includeLeadingTurn && !includeTrailingTurn && pageNodes.length === 1) {
    return defaultMessages();
  }
  const turnContext = deps.readTurnContext(firstEntry.sequence, lastEntry.sequence, {
    includeLeadingTurn,
    includeTrailingTurn,
  });
  const allNodes: SnapshotProjectionNode[] = [
    ...turnContext.leadingTurnNodes.map((node) => ({
      sequence: node.sequence,
      role: node.role,
      storedMs: Date.parse(node.createdAt),
      toolCallIds: node.toolCallIds,
      pageUiMessage: undefined,
    })),
    ...pageNodes,
    ...turnContext.trailingTurnNodes.map((node) => ({
      sequence: node.sequence,
      role: node.role,
      storedMs: Date.parse(node.createdAt),
      toolCallIds: node.toolCallIds,
      pageUiMessage: undefined,
    })),
  ];
  const allToolCallIds = allNodes.flatMap((node) => node.toolCallIds);
  if (allToolCallIds.length === 0) {
    return defaultMessages();
  }

  const timestampsByCallId = new Map<string, ToolExecutionTimestampEntry[]>();
  for (const record of deps.lookupToolTimestamps(allToolCallIds)) {
    const existing = timestampsByCallId.get(record.toolCallId);
    if (existing === undefined) {
      timestampsByCallId.set(record.toolCallId, [record]);
    } else {
      existing.push(record);
    }
  }
  if (timestampsByCallId.size === 0) {
    return defaultMessages();
  }

  return buildTurnProjectionSegments(allNodes, turnContext.nextUserAfterWindow).flatMap((segment) =>
    projectSingleTurnSegment(segment, timestampsByCallId),
  );
}

function toOperationView(
  record: SequencedToolExecutionRecord,
  appOutput: AppOutputDescriptor = { status: "not_provided" },
): OperationViewV15 {
  const redacted = toRedactedToolExecutionRecordSummary(record);
  return {
    id: operationIdSchema.parse(redacted.id),
    sequence: record.sequence,
    toolCallId: redacted.toolCallId,
    agentName: redacted.agentName,
    toolName: redacted.toolName,
    createdAt: redacted.createdAt,
    outcome: {
      kind: redacted.outcome.kind,
      ...("reason" in redacted.outcome && redacted.outcome.reason !== undefined
        ? { reason: redacted.outcome.reason }
        : {}),
    },
    display: safeJson(redacted.display, undefined),
    appOutput,
  };
}

function toPendingApproval(
  turnId: TurnId,
  event: Extract<SessionEvent, { readonly type: "confirmation-required" }>,
): PendingApproval {
  const safePreview = safeJson(event.input, undefined);
  const parsedExplanation =
    event.explanation === undefined
      ? undefined
      : approvalExplanationSchema.safeParse(redactSecretText(event.explanation));
  const safeDiff = event.diff === undefined ? undefined : safeJson(event.diff, undefined);
  const preview = isRecord(safePreview)
    ? {
        ...safePreview,
        ...(parsedExplanation?.success === true
          ? { [APPROVAL_EXPLANATION_PREVIEW_KEY]: parsedExplanation.data }
          : {}),
        ...(safeDiff !== undefined ? { [APPROVAL_DIFF_PREVIEW_KEY]: safeDiff } : {}),
        ...(event.fullDiff !== undefined ? { fullDiffAvailable: true } : {}),
      }
    : safePreview;
  return {
    id: approvalIdSchema.parse(event.approvalId),
    turnId,
    agentName: event.agentName,
    toolName: event.toolName,
    preview,
    ...(event.reason !== undefined ? { reason: redactSecretText(event.reason) } : {}),
  };
}

export class RuntimeService {
  private closePromise: Promise<void> | undefined;
  private readonly openingSessions = new Map<string, Promise<RuntimeServiceSession>>();
  private readonly closingThreads = new Set<string>();
  private readonly ownership = new Map<string, SessionClaim>();
  private readonly turnJobs = new Map<string, Promise<void>>();

  readonly runtimeInstanceId: RuntimeInstanceId;

  private readonly engine: RuntimeServiceEngine;
  private readonly store: ThreadStore;
  private readonly serverName: string;
  private readonly serverVersion: string;
  private readonly runtimeVersion: string;
  private readonly maxFrameBytes: number;
  private readonly idempotencyCacheEntries: number;
  private readonly reasoningSummaryProjector:
    | RuntimeServiceOptions["reasoningSummaryProjector"]
    | undefined;
  private providerReasoning: RuntimeServiceOptions["providerReasoning"];
  private readonly modelConfigController: ModelConfigController | undefined;
  private reasoningTextSubscription:
    | { deliver: (event: RuntimeEventEnvelopeV16) => void }
    | undefined;
  private readonly attachmentStore: AttachmentStore | undefined;
  private readonly sessions = new Map<string, RuntimeServiceSession>();
  private readonly activeTurns = new Map<string, ActiveTurnState>();
  private readonly activeTurnOwners = new Map<TurnId, ThreadId>();
  private readonly settledTurnOwners = new Map<TurnId, ThreadId>();
  private readonly pendingApprovals = new Map<string, PendingApprovalState>();
  private readonly pendingUserInputs = new Map<SessionUserInputRequestId, PendingUserInputState>();
  private readonly listeners = new Set<(event: RuntimeEventEnvelopeV16) => void>();
  private readonly fatalErrorListeners = new Set<(error: unknown) => void>();
  private readonly userInputListeners = new Set<
    (event: RuntimeUserInputInteractionEvent) => void
  >();
  private readonly mutationRequests: MutationRequestCache;
  private sequence = 0;
  private closing = false;
  private userInputAvailable = false;
  private clientUiAvailable = false;
  private clientUiRequester: RuntimeClientUiRequester | undefined;

  constructor(
    engine: RuntimeServiceEngine,
    store: ThreadStore,
    options: RuntimeServiceOptions = {},
  ) {
    this.engine = engine;
    engine.setModelBusyCheck?.((id) => this.activeTurns.has(id) || this.turnJobs.has(id));
    this.store = store;
    this.serverName = options.serverName ?? "roll-runtime";
    this.serverVersion = options.serverVersion ?? "1.0";
    this.runtimeVersion = options.runtimeVersion ?? "development";
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.idempotencyCacheEntries =
      options.idempotencyCacheEntries ?? DEFAULT_IDEMPOTENCY_CACHE_ENTRIES;
    this.mutationRequests = new MutationRequestCache(this.idempotencyCacheEntries);
    this.reasoningSummaryProjector = options.reasoningSummaryProjector;
    this.providerReasoning = options.providerReasoning;
    this.modelConfigController =
      options.modelConfig === undefined
        ? undefined
        : new ModelConfigController({
            host: options.modelConfig,
            isBusy: () => this.activeTurns.size > 0 || this.turnJobs.size > 0,
            ...(this.providerReasoning === undefined
              ? {}
              : { initialReasoning: this.providerReasoning }),
            onApplied: (result) => {
              this.providerReasoning = result.reasoning;
            },
          });
    this.attachmentStore = options.attachmentStore;
    this.runtimeInstanceId = runtimeInstanceIdSchema.parse(randomUUID());
  }

  private supportsProtocolV17(): boolean {
    if (this.engine.supportsThreadEffort !== undefined) {
      return this.engine.supportsThreadEffort();
    }
    if (this.engine.getModelCatalog === undefined) {
      return true;
    }
    try {
      return isEffortAwareModelCatalog(this.engine.getModelCatalog());
    } catch {
      return true;
    }
  }

  private supportedProtocolVersions(): readonly RuntimeProtocolVersion[] {
    return this.supportsProtocolV17()
      ? SUPPORTED_RUNTIME_PROTOCOL_VERSIONS
      : SUPPORTED_RUNTIME_PROTOCOL_VERSIONS.filter(
          (version) => version !== "1.7" && version !== "1.8",
        );
  }

  initialize(params: InitializeParams): InitializeResult {
    this.assertOpen();
    const supportedVersions = this.supportedProtocolVersions();
    let protocolVersion: RuntimeProtocolVersion | undefined;
    for (const candidate of params.protocolVersions) {
      const parsed = runtimeProtocolVersionSchema.safeParse(candidate);
      if (parsed.success && supportedVersions.includes(parsed.data)) {
        protocolVersion = parsed.data;
        break;
      }
    }
    if (protocolVersion === undefined) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.protocolVersionUnsupported,
        `不支持客户端协议版本：${params.protocolVersions.join(", ")}`,
        {
          details: {
            supportedVersions,
          },
        },
      );
    }
    const legacyFeatures = RUNTIME_FEATURES_V13.filter(
      (feature) =>
        feature !== "reasoning-summary" ||
        this.providerReasoning === "summary" ||
        (this.providerReasoning === undefined && this.reasoningSummaryProjector !== undefined),
    );
    const commonResult = {
      protocolVersion,
      runtimeInstanceId: this.runtimeInstanceId,
      server: {
        name: this.serverName,
        version: this.serverVersion,
        runtimeVersion: this.runtimeVersion,
      },
      features: legacyFeatures,
      limits: {
        maxFrameBytes: this.maxFrameBytes,
        maxPageSize: DEFAULT_MAX_PAGE_SIZE,
        idempotencyCacheEntries: this.idempotencyCacheEntries,
      },
    };
    if (
      protocolVersion === "1.4" ||
      protocolVersion === "1.5" ||
      protocolVersion === "1.6" ||
      protocolVersion === "1.7" ||
      protocolVersion === "1.8"
    ) {
      const storeLimits = this.attachmentStore?.limits;
      return initializeResultSchema.parse({
        ...commonResult,
        protocolVersion,
        features: [
          ...legacyFeatures,
          ...(this.attachmentStore !== undefined ? ["attachments" as const] : []),
          ...(protocolVersion === "1.5" ||
          protocolVersion === "1.6" ||
          protocolVersion === "1.7" ||
          protocolVersion === "1.8"
            ? ["app-output" as const]
            : []),
          ...(protocolVersion === "1.8" ? ["client-ui" as const] : []),
        ],
        limits: {
          ...commonResult.limits,
          eventReplay: true,
          maxAttachmentBytes: storeLimits?.maxAttachmentBytes ?? RUNTIME_V14_MAX_ATTACHMENT_BYTES,
          maxAttachmentChunkBytes:
            storeLimits?.maxAttachmentChunkBytes ?? RUNTIME_V14_MAX_ATTACHMENT_CHUNK_BYTES,
          maxTurnAttachments: RUNTIME_V14_MAX_TURN_ATTACHMENTS,
          maxStagedAttachments:
            storeLimits?.maxStagedAttachments ?? RUNTIME_V14_MAX_STAGED_ATTACHMENTS,
        },
      });
    }
    return protocolVersion === "1.3"
      ? {
          ...commonResult,
          protocolVersion,
          limits: { ...commonResult.limits, eventReplay: true },
        }
      : {
          ...commonResult,
          protocolVersion,
          limits: { ...commonResult.limits, eventReplay: false },
        };
  }

  subscribeReasoningText(
    listener: (event: RuntimeEventEnvelopeV16) => void,
  ): (() => void) | undefined {
    this.assertOpen();
    if (
      (this.providerReasoning !== "text" && !this.engine.hasThreadReasoning?.("text")) ||
      this.reasoningTextSubscription
    ) {
      return undefined;
    }
    const subscription = { deliver: listener };
    this.reasoningTextSubscription = subscription;
    return () => {
      if (this.reasoningTextSubscription === subscription) {
        this.reasoningTextSubscription = undefined;
      }
    };
  }

  onEvent(listener: (event: RuntimeEventEnvelopeV16) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onFatalError(listener: (error: unknown) => void): () => void {
    this.fatalErrorListeners.add(listener);
    return () => {
      this.fatalErrorListeners.delete(listener);
    };
  }

  onUserInputInteraction(listener: (event: RuntimeUserInputInteractionEvent) => void): () => void {
    this.userInputListeners.add(listener);
    return () => {
      this.userInputListeners.delete(listener);
    };
  }

  setUserInputAvailable(available: boolean): void {
    if (this.userInputAvailable === available) {
      return;
    }
    this.userInputAvailable = available;
    if (!available) {
      this.cancelAllPendingUserInputs("当前客户端已撤销用户输入处理能力");
    }
    for (const session of this.sessions.values()) {
      session.setUserInputAvailable?.(available);
    }
  }

  setClientUiRequester(requester: RuntimeClientUiRequester | undefined): void {
    this.clientUiRequester = requester;
  }

  setClientUiAvailable(available: boolean, options: { readonly emitEvent?: boolean } = {}): void {
    if (this.clientUiAvailable === available) {
      return;
    }
    this.clientUiAvailable = available;
    const shouldEmit = (options.emitEvent ?? true) && !this.closing;
    for (const [sessionId, session] of this.sessions.entries()) {
      session.setClientUiAvailable?.(available);
      if (shouldEmit && !this.closingThreads.has(sessionId)) {
        const parsedThreadId = threadIdSchema.safeParse(sessionId);
        if (parsedThreadId.success) {
          this.emit(
            this.ownership.get(sessionId),
            parsedThreadId.data,
            this.activeTurns.get(sessionId)?.turnId,
            { type: "capabilities.changed" },
          );
        }
      }
    }
  }

  listThreads(params: RuntimeMethodParams<"thread.list">): RuntimeMethodResult<"thread.list"> {
    this.assertOpen();
    const offset = params.cursor === undefined ? 0 : Number(params.cursor);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.invalidParams,
        "thread.list cursor 超出安全整数范围",
      );
    }
    const records = this.store.listThreads({ origin: "interactive" });
    const items = records
      .slice(offset, offset + params.limit)
      .map((record) => toThreadSummary(this.store, record));
    const nextOffset = offset + items.length;
    return {
      items,
      nextCursor: nextOffset < records.length ? String(nextOffset) : null,
    };
  }

  /** Pure committed-history browsing: never bootstrap an engine or acquire a session claim. */
  browseThreads(
    params: LatestRuntimeMethodParams<"thread.browse">,
  ): LatestRuntimeMethodResult<"thread.browse"> {
    this.assertOpen();
    const offset = params.cursor === undefined ? 0 : Number(params.cursor);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.invalidParams,
        "thread.browse cursor 超出安全整数范围",
      );
    }
    const records = this.store.listThreads({
      origin: "interactive",
      ...(params.workspace === undefined ? {} : { workspace: params.workspace }),
    });
    const items = records.slice(offset, offset + params.limit).map((record) => ({
      thread: toThreadSummary(this.store, record),
      workspace: record.workspace ?? null,
      occupancy: this.store.inspectSessionOccupancy(record.id),
    }));
    const nextOffset = offset + items.length;
    return {
      items,
      nextCursor: nextOffset < records.length ? String(nextOffset) : null,
    };
  }

  async createThread(
    params: RuntimeMethodParams<"thread.create">,
  ): Promise<RuntimeMethodResult<"thread.create">> {
    return this.mutationRequests.run(
      params.requestId,
      RUNTIME_METHODS.threadCreate,
      params,
      async () => {
        const span = startPerfSpan("runtime.thread.create");
        this.assertOpen();
        const session = await this.engine.createSession(
          params.title !== undefined ? { title: params.title } : {},
        );
        this.rememberSession(session);
        const result = {
          thread: toThreadSummary(this.store, this.requireThread(session.id)),
        };
        span.end({ reused: false });
        return result;
      },
    );
  }

  async openThread(params: RuntimeMethodParams<"thread.open">): Promise<RuntimeThreadSnapshot> {
    const span = startPerfSpan("runtime.thread.open");
    this.assertOpen();
    const record = this.requireThread(params.threadId);
    const wasLoaded = this.sessions.has(params.threadId);
    if (record.origin.kind !== "scheduled") {
      await this.requireSession(params.threadId);
    }
    const snapshot = this.snapshotThread({
      threadId: params.threadId,
      limit: 100,
    });
    span.end({ reused: wasLoaded, scheduled: record.origin.kind === "scheduled" });
    return snapshot;
  }

  snapshotThread(params: RuntimeMethodParams<"thread.snapshot">): RuntimeThreadSnapshot {
    this.assertOpen();
    const record = this.requireThread(params.threadId);
    const messagePage = this.store.listRecentTranscriptMessages(params.threadId, {
      ...(params.messageBeforeSequence !== undefined
        ? { beforeSequence: params.messageBeforeSequence }
        : {}),
      limit: params.limit,
    });
    const operationPage = this.store.listRecentToolExecutions(params.threadId, {
      ...(params.operationBeforeSequence !== undefined
        ? { beforeSequence: params.operationBeforeSequence }
        : {}),
      limit: params.limit,
    });
    const active = this.activeTurns.get(params.threadId);
    const activeTurn: ActiveTurn | undefined =
      active === undefined
        ? undefined
        : {
            id: active.turnId,
            status: active.status,
            startedAt: active.startedAt,
          };
    return {
      thread: toThreadSummary(this.store, record),
      messages: {
        items: projectSnapshotUiMessages(messagePage.entries, {
          hasAnyToolExecutions: () => this.store.hasAnyToolExecutions(params.threadId),
          readTurnContext: (firstSequence, lastSequence, options) =>
            this.store.readTranscriptTurnContext(
              params.threadId,
              firstSequence,
              lastSequence,
              options,
            ),
          lookupToolTimestamps: (toolCallIds) =>
            this.store.listToolExecutionTimestampsByCallIds(params.threadId, toolCallIds),
        }),
        nextBeforeSequence: messagePage.nextBeforeSequence ?? null,
      },
      operations: {
        items: operationPage.entries.map((entry) =>
          toOperationView(entry, this.store.getAppOutputDescriptor(params.threadId, entry.id)),
        ),
        nextBeforeSequence: operationPage.nextBeforeSequence ?? null,
      },
      ...(activeTurn !== undefined ? { activeTurn } : {}),
      pendingApprovals: [...this.pendingApprovals.values()]
        .filter((pending) => pending.threadId === params.threadId)
        .map((pending) => pending.approval),
      transcriptCompleteness: this.store.getTranscriptCompleteness(params.threadId),
      eventCursor: this.store.getRuntimeEventCursor(params.threadId),
      // V1.6 remains readable for legacy event replay; new sessions have no recovery gate.
      contextRecovery: null,
    };
  }

  resumeEvents(params: RuntimeEventsResumeParams): RuntimeEventReplayBatch {
    this.assertOpen();
    this.requireThread(params.threadId);
    try {
      return this.store.resumeRuntimeEvents(params.threadId, params.afterCursor);
    } catch (error: unknown) {
      if (error instanceof RuntimeEventCursorExpiredError) {
        throw new RuntimeServiceError(
          RUNTIME_ERROR_CODES.eventCursorExpired,
          "Runtime Event cursor 已超出当前 Thread 的保留窗口，请回退到 thread.snapshot",
          { details: { threadId: params.threadId } },
        );
      }
      if (error instanceof RuntimeEventCursorGapError) {
        throw new RuntimeServiceError(
          RUNTIME_ERROR_CODES.eventCursorGap,
          "Runtime Event cursor 与当前 Thread 事件日志不连续，请回退到 thread.snapshot",
          { details: { threadId: params.threadId } },
        );
      }
      throw error;
    }
  }

  async renameThread(
    params: RuntimeMethodParams<"thread.rename">,
  ): Promise<RuntimeMethodResult<"thread.rename">> {
    return this.mutationRequests.run(params.requestId, RUNTIME_METHODS.threadRename, params, () => {
      this.assertThreadOpen(params.threadId);
      this.requireThread(params.threadId);
      this.store.updateTitle(params.threadId, params.title);
      return {
        thread: toThreadSummary(this.store, this.requireThread(params.threadId)),
      };
    });
  }

  async deleteThread(
    params: RuntimeMethodParams<"thread.delete">,
  ): Promise<RuntimeMethodResult<"thread.delete">> {
    return this.mutationRequests.run(
      params.requestId,
      RUNTIME_METHODS.threadDelete,
      params,
      async () => {
        this.assertThreadOpen(params.threadId);
        this.requireThread(params.threadId);
        if (this.activeTurns.has(params.threadId)) {
          throw new RuntimeServiceError(
            RUNTIME_ERROR_CODES.threadBusy,
            `Thread "${params.threadId}" 仍有活动 Turn`,
            { retryable: true },
          );
        }
        const hold = this.store.retainThread(params.threadId);
        this.closingThreads.add(params.threadId);
        let cleanupSettled = false;
        try {
          await Promise.allSettled([this.openingSessions.get(params.threadId)]);
          const session = this.sessions.get(params.threadId);
          await session?.close();
          await this.turnJobs.get(params.threadId);
          this.finishThread(params.threadId);
          cleanupSettled = true;
          hold?.assert();
          this.store.deleteThread(params.threadId);
          return { deleted: true };
        } finally {
          // Failed cleanup must keep fencing writers. A failed DELETE after settled cleanup
          // has no producer left to fence, so release the temporary hold and allow retry.
          if (cleanupSettled) {
            hold?.release();
            this.closingThreads.delete(params.threadId);
          }
        }
      },
    );
  }

  async detachThread(
    params: RuntimeMethodParams<"thread.detach">,
  ): Promise<RuntimeMethodResult<"thread.detach">> {
    return this.mutationRequests.run(
      params.requestId,
      RUNTIME_METHODS.threadDetach,
      params,
      async () => {
        this.assertOpen();
        this.requireThread(params.threadId);
        if (this.closingThreads.has(params.threadId)) return { detached: false };
        this.closingThreads.add(params.threadId);
        await Promise.allSettled([this.openingSessions.get(params.threadId)]);
        const session = this.sessions.get(params.threadId);
        if (session === undefined && !this.ownership.has(params.threadId)) {
          this.closingThreads.delete(params.threadId);
          return { detached: false };
        }
        await session?.close();
        await this.turnJobs.get(params.threadId);
        this.finishThread(params.threadId);
        this.closingThreads.delete(params.threadId);
        return { detached: true };
      },
    );
  }

  async threadCapabilities(
    params: RuntimeMethodParams<"thread.capabilities">,
  ): Promise<RuntimeMethodResult<"thread.capabilities">> {
    const session = await this.requireSession(params.threadId);
    return {
      manifest: safeJson(
        createSafeCapabilitySnapshot(
          session.getCapabilityManifest(),
          session.getCapabilityTurnContext(),
        ),
        undefined,
      ),
    };
  }

  getModelConfig(): RuntimeModelConfigStatus {
    this.assertOpen();
    if (this.modelConfigController === undefined) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.capabilityUnavailable,
        "当前 Runtime 没有可重新加载的模型配置来源",
      );
    }
    return this.modelConfigController.getStatus();
  }

  listModels(): ThreadModelHostCatalog {
    this.assertOpen();
    if (!this.engine.getModelCatalog) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.capabilityUnavailable,
        "当前宿主不支持会话模型选择",
      );
    }
    return this.engine.getModelCatalog();
  }

  getThreadModel(params: LatestRuntimeMethodParams<"thread.model.get">): ThreadModelEngineStatus {
    this.assertOpen();
    this.requireThread(params.threadId);
    if (!this.engine.getThreadModel) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.capabilityUnavailable,
        "当前宿主不支持会话模型选择",
      );
    }
    try {
      return this.engine.getThreadModel(params.threadId);
    } catch (error) {
      if (!(error instanceof ThreadModelError)) throw error;
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.capabilityUnavailable,
        "当前对话尚未打开或正在关闭，请先打开对话",
        { retryable: true },
      );
    }
  }

  setThreadModel(
    params: LatestRuntimeMethodParams<"thread.model.set">,
  ): Promise<ThreadModelEngineStatus> {
    return this.mutationRequests.run(
      params.requestId,
      RUNTIME_METHODS.threadModelSet,
      params,
      async () => {
        this.assertThreadOpen(params.threadId);
        if (this.requireThread(params.threadId).origin.kind === "scheduled") {
          throw new RuntimeServiceError(
            RUNTIME_ERROR_CODES.invalidParams,
            "定时执行会话是只读记录",
          );
        }
        if (!this.engine.setThreadModel) {
          throw new RuntimeServiceError(
            RUNTIME_ERROR_CODES.capabilityUnavailable,
            "当前宿主不支持会话模型选择",
          );
        }
        // A delayed mutation must not undo detach by implicitly reacquiring the session.
        const session = this.sessions.get(params.threadId);
        if (session === undefined) {
          throw new RuntimeServiceError(
            RUNTIME_ERROR_CODES.capabilityUnavailable,
            "当前对话尚未打开或正在关闭，请先打开对话",
            { retryable: true },
          );
        }
        session.assertWritable?.();
        this.ownership.get(params.threadId)?.assert();
        try {
          return await this.engine.setThreadModel(params);
        } catch (error) {
          if (!(error instanceof ThreadModelError)) throw error;
          const retryable =
            error.reason === "unavailable" ||
            error.reason === "revision-conflict" ||
            error.reason === "config-changed";
          throw new RuntimeServiceError(
            error.reason === "unavailable"
              ? RUNTIME_ERROR_CODES.capabilityUnavailable
              : RUNTIME_ERROR_CODES.invalidParams,
            error.message,
            { retryable, details: { modelSelection: error.reason } },
          );
        }
      },
    );
  }

  reloadModelConfig(
    params: LatestRuntimeMethodParams<"runtime.modelConfig.reload">,
  ): Promise<RuntimeModelConfigStatus> {
    return this.mutationRequests.run(
      params.requestId,
      RUNTIME_METHODS.modelConfigReload,
      params,
      () => {
        this.getModelConfig();
        return this.modelConfigController?.reload() ?? this.getModelConfig();
      },
    );
  }

  private applyPendingModelConfig(): void {
    if (!this.closing) this.modelConfigController?.tryApply();
  }

  private assertModelConfigReady(): void {
    const status = this.modelConfigController?.getStatus().status;
    if (status === "pending" || status === "failed") {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.capabilityUnavailable,
        status === "pending"
          ? "模型配置待应用，请等待当前轮次结束"
          : "模型配置应用失败，请重试应用",
        { retryable: true, details: { modelConfigStatus: status } },
      );
    }
  }

  async startTurn(
    params: LatestRuntimeMethodParams<"turn.start">,
  ): Promise<LatestRuntimeMethodResult<"turn.start">> {
    return this.mutationRequests.run(
      params.requestId,
      RUNTIME_METHODS.turnStart,
      params,
      async () => {
        const span = startPerfSpan("runtime.turn.start");
        this.assertOpen();
        if (this.requireThread(params.threadId).origin.kind === "scheduled") {
          throw new RuntimeServiceError(
            RUNTIME_ERROR_CODES.invalidParams,
            "定时执行会话是只读记录；请基于该次运行创建新对话",
          );
        }
        const existingOwner = this.findTurnOwner(params.turnId, params.threadId);
        if (existingOwner !== undefined) {
          if (existingOwner === params.threadId) {
            return { accepted: true, turnId: params.turnId };
          }
          throw new RuntimeServiceError(
            RUNTIME_ERROR_CODES.turnAlreadyActive,
            `Turn "${params.turnId}" 已属于另一个 Thread`,
          );
        }
        if (this.activeTurns.has(params.threadId) || this.turnJobs.has(params.threadId)) {
          throw new RuntimeServiceError(
            RUNTIME_ERROR_CODES.turnAlreadyActive,
            `Thread "${params.threadId}" 已有活动 Turn`,
            { retryable: true },
          );
        }
        this.assertModelConfigReady();
        const session = await this.requireSession(params.threadId);
        const ownerAfterOpen = this.findTurnOwner(params.turnId, params.threadId);
        if (ownerAfterOpen !== undefined) {
          if (ownerAfterOpen === params.threadId) {
            return { accepted: true, turnId: params.turnId };
          }
          throw new RuntimeServiceError(
            RUNTIME_ERROR_CODES.turnAlreadyActive,
            `Turn "${params.turnId}" 已属于另一个 Thread`,
          );
        }
        if (this.activeTurns.has(params.threadId) || this.turnJobs.has(params.threadId)) {
          throw new RuntimeServiceError(
            RUNTIME_ERROR_CODES.turnAlreadyActive,
            `Thread "${params.threadId}" 已有活动 Turn`,
            { retryable: true },
          );
        }
        this.assertThreadOpen(params.threadId);
        this.assertModelConfigReady();
        try {
          this.engine.assertThreadModelReady?.(params.threadId);
        } catch (error) {
          if (!(error instanceof ThreadModelError)) throw error;
          throw new RuntimeServiceError(
            RUNTIME_ERROR_CODES.capabilityUnavailable,
            "当前对话的模型尚未应用，请选择可用模型或跟随默认设置",
            { retryable: true },
          );
        }
        const attachments = this.resolveTurnAttachments(params);
        const state: ActiveTurnState = {
          ownership: this.ownership.get(params.threadId),
          threadId: params.threadId,
          turnId: params.turnId,
          session,
          startedAt: new Date().toISOString(),
          status: "running",
          interactionFailure: undefined,
        };
        const reasoning = this.createTurnReasoningDisplay(state);
        this.activeTurns.set(params.threadId, state);
        this.activeTurnOwners.set(params.turnId, params.threadId);
        try {
          this.emit(state.ownership, params.threadId, params.turnId, { type: "turn.started" });
        } catch (error: unknown) {
          this.activeTurns.delete(params.threadId);
          this.activeTurnOwners.delete(params.turnId);
          throw error;
        }
        const job = this.driveTurn(state, params.input.text, attachments, reasoning);
        this.turnJobs.set(params.threadId, job);
        job.then(
          () => {
            if (this.turnJobs.get(params.threadId) === job) this.turnJobs.delete(params.threadId);
            this.applyPendingModelConfig();
            this.engine.settleThreadModel?.(params.threadId).catch(() => {
              this.engine.failThreadModelSettlement?.(params.threadId);
            });
          },
          () => {
            this.modelConfigController?.fail();
            this.engine.failThreadModelSettlement?.(params.threadId);
          },
        ); // Failed projection remains a failed close barrier; never release it.

        span.end({ accepted: true });
        return { accepted: true, turnId: params.turnId };
      },
    );
  }

  async cancelTurn(
    params: RuntimeMethodParams<"turn.cancel">,
  ): Promise<RuntimeMethodResult<"turn.cancel">> {
    return this.mutationRequests.run(params.requestId, RUNTIME_METHODS.turnCancel, params, () => {
      this.assertOpen();
      const state = this.activeTurns.get(params.threadId);
      if (state === undefined || state.turnId !== params.turnId) {
        throw new RuntimeServiceError(
          RUNTIME_ERROR_CODES.turnNotFound,
          `Turn "${params.turnId}" 不存在或已结束`,
        );
      }
      state.status = "cancelling";
      let cancelling = false;
      try {
        this.cancelPendingUserInputsForTurn(params.turnId, "Turn 已由客户端取消");
        this.cancelPendingApprovalsForTurn(params.turnId, {
          status: "cancelled",
          reason: "Turn 已由客户端取消",
        });
      } finally {
        cancelling = state.session.cancel();
      }
      return { cancelling };
    });
  }

  async respondApproval(
    params: LatestRuntimeMethodParams<"approval.respond">,
  ): Promise<LatestRuntimeMethodResult<"approval.respond">> {
    return this.mutationRequests.run(
      params.requestId,
      RUNTIME_METHODS.approvalRespond,
      params,
      () =>
        this.resolvePendingApproval(
          params,
          params.decision === "approve"
            ? { decision: "approve" }
            : {
                decision: "reject",
                ...(params.reason !== undefined ? { reason: params.reason } : {}),
              },
        ),
    );
  }

  resolvePendingApproval(
    identity: RuntimeApprovalIdentity,
    decision: RuntimeApprovalDecision,
  ): RuntimeMethodResult<"approval.respond"> {
    this.assertOpen();
    const pending = this.requirePendingApproval(identity);
    const resolved =
      decision.decision === "approve"
        ? pending.session.approve(identity.approvalId, decision.scope)
        : pending.session.reject(identity.approvalId, decision.reason);
    this.pendingApprovals.delete(identity.approvalId);
    if (!resolved) {
      this.emitApprovalResolved(pending, {
        status: "cancelled",
        reason: "审批已失效",
      });
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.approvalNotFound,
        `Approval "${identity.approvalId}" 已失效`,
      );
    }
    this.emitApprovalResolved(
      pending,
      decision.decision === "approve"
        ? { status: "resolved", decision: "approve" }
        : {
            status: "resolved",
            decision: "reject",
            ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
          },
    );
    return { resolved: true };
  }

  getPendingApprovalExpiresAt(identity: RuntimeApprovalIdentity): string | undefined {
    return this.findPendingApproval(identity)?.expiresAt;
  }

  async stageAttachment(
    params: LatestRuntimeMethodParams<"attachment.stage">,
  ): Promise<LatestRuntimeMethodResult<"attachment.stage">> {
    return this.mutationRequests.run(
      params.requestId,
      RUNTIME_METHODS.attachmentStage,
      params,
      () => {
        this.assertThreadOpen(params.threadId);
        this.requireThread(params.threadId);
        this.retainOwnership(params.threadId);
        this.requireThread(params.threadId);
        const result = this.requireAttachmentStore().stage({
          threadId: params.threadId,
          fileName: params.fileName,
          mediaType: params.mediaType,
          bytes: params.bytes,
          sha256: params.sha256,
          source: params.source,
          sourcePath: params.sourcePath,
        });
        if (!result.ok) {
          this.throwAttachmentFailure(result);
        }
        return {
          attachmentId: result.attachmentId,
          state: result.state,
          ...(result.descriptor !== undefined ? { descriptor: result.descriptor } : {}),
        };
      },
    );
  }

  async appendAttachmentChunk(
    params: LatestRuntimeMethodParams<"attachment.chunk">,
  ): Promise<LatestRuntimeMethodResult<"attachment.chunk">> {
    return this.mutationRequests.run(
      params.requestId,
      RUNTIME_METHODS.attachmentChunk,
      params,
      () => {
        this.assertThreadOpen(params.threadId);
        this.requireThread(params.threadId);
        this.retainOwnership(params.threadId);
        const result = this.requireAttachmentStore().appendChunk({
          threadId: params.threadId,
          attachmentId: params.attachmentId,
          sequence: params.sequence,
          dataBase64: params.dataBase64,
        });
        if (!result.ok) {
          this.throwAttachmentFailure(result);
        }
        return { receivedBytes: result.receivedBytes, nextSequence: result.nextSequence };
      },
    );
  }

  async commitAttachment(
    params: LatestRuntimeMethodParams<"attachment.commit">,
  ): Promise<LatestRuntimeMethodResult<"attachment.commit">> {
    return this.mutationRequests.run(
      params.requestId,
      RUNTIME_METHODS.attachmentCommit,
      params,
      () => {
        this.assertThreadOpen(params.threadId);
        this.requireThread(params.threadId);
        this.retainOwnership(params.threadId);
        const result = this.requireAttachmentStore().commit({
          threadId: params.threadId,
          attachmentId: params.attachmentId,
        });
        if (!result.ok) {
          this.throwAttachmentFailure(result);
        }
        return { descriptor: result.descriptor };
      },
    );
  }

  async releaseAttachment(
    params: LatestRuntimeMethodParams<"attachment.release">,
  ): Promise<LatestRuntimeMethodResult<"attachment.release">> {
    return this.mutationRequests.run(
      params.requestId,
      RUNTIME_METHODS.attachmentRelease,
      params,
      () => {
        this.assertThreadOpen(params.threadId);
        this.requireThread(params.threadId);
        this.retainOwnership(params.threadId);
        const result = this.requireAttachmentStore().release({
          threadId: params.threadId,
          attachmentId: params.attachmentId,
        });
        return { released: result.released };
      },
    );
  }

  private requireAttachmentStore(): AttachmentStore {
    if (this.attachmentStore === undefined) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.capabilityUnavailable,
        "Runtime 未配置附件存储，attachments 能力不可用",
      );
    }
    return this.attachmentStore;
  }

  private throwAttachmentFailure(failure: AttachmentStoreFailure): never {
    throw new RuntimeServiceError(failure.code, failure.message, {
      ...(failure.retryable !== undefined ? { retryable: failure.retryable } : {}),
    });
  }

  private resolveTurnAttachments(
    params: LatestRuntimeMethodParams<"turn.start">,
  ): SessionAttachment[] | undefined {
    const ids = params.input.attachments;
    if (ids === undefined || ids.length === 0) {
      return undefined;
    }
    const store = this.requireAttachmentStore();
    const seen = new Set<string>();
    const resolved: SessionAttachment[] = [];
    for (const attachmentId of ids) {
      if (seen.has(attachmentId)) {
        throw new RuntimeServiceError(
          RUNTIME_ERROR_CODES.invalidParams,
          `附件 "${attachmentId}" 在同一 Turn 中重复引用`,
        );
      }
      seen.add(attachmentId);
      const read = store.readCommitted({ threadId: params.threadId, attachmentId });
      if (!read.ok) {
        this.throwAttachmentFailure(read);
      }
      resolved.push({ data: read.dataBase64, mediaType: read.descriptor.mediaType });
    }
    return resolved;
  }

  private cancelPendingApproval(
    identity: RuntimeApprovalIdentity,
    resolution: Extract<ApprovalResolution, { readonly status: "cancelled" | "expired" }>,
  ): boolean {
    const pending = this.findPendingApproval(identity);
    if (pending === undefined) {
      return false;
    }
    this.pendingApprovals.delete(identity.approvalId);
    this.emitApprovalResolved(pending, resolution);
    return true;
  }

  async failPendingApprovalInteraction(
    identity: RuntimeApprovalIdentity,
    reason: string,
    resolution: Extract<ApprovalResolution, { readonly status: "cancelled" | "expired" }> = {
      status: "cancelled",
      reason,
    },
  ): Promise<boolean> {
    const pending = this.findPendingApproval(identity);
    if (pending === undefined) {
      return false;
    }
    const activeTurn = this.activeTurns.get(identity.threadId);
    if (activeTurn !== undefined && activeTurn.turnId === identity.turnId) {
      activeTurn.interactionFailure = reason;
    }
    this.pendingApprovals.delete(identity.approvalId);
    try {
      this.emitApprovalResolved(pending, resolution);
    } finally {
      pending.session.cancel();
    }
    return true;
  }

  resolvePendingUserInput(requestId: SessionUserInputRequestId, result: UserInputResult): boolean {
    const pending = this.pendingUserInputs.get(requestId);
    if (pending === undefined) {
      return false;
    }
    let normalized: UserInputResult;
    try {
      normalized = normalizeUserInputResultForForm(pending.form, result);
    } catch {
      this.cancelPendingUserInput(requestId, "用户输入不符合原始表单约束");
      return false;
    }
    this.pendingUserInputs.delete(requestId);
    const resolved = pending.session.resolveUserInput?.(requestId, normalized) ?? false;
    if (!resolved) {
      const reason = "用户输入请求已失效";
      pending.session.cancelUserInput?.(requestId, reason);
      this.restoreRunningStatus(pending);
      this.emitUserInputInteraction({
        type: "settled",
        requestId,
        threadId: pending.threadId,
        turnId: pending.turnId,
        reason,
      });
      return false;
    }
    this.restoreRunningStatus(pending);
    this.emitUserInputInteraction({
      type: "settled",
      requestId,
      threadId: pending.threadId,
      turnId: pending.turnId,
      reason: normalized.status === "submitted" ? "用户已提交输入" : "用户已取消输入",
    });
    return resolved;
  }

  cancelPendingUserInput(requestId: SessionUserInputRequestId, reason: string): boolean {
    const pending = this.pendingUserInputs.get(requestId);
    if (pending === undefined) {
      return false;
    }
    this.pendingUserInputs.delete(requestId);
    const cancelled = pending.session.cancelUserInput?.(requestId, reason) ?? false;
    this.restoreRunningStatus(pending);
    this.emitUserInputInteraction({
      type: "settled",
      requestId,
      threadId: pending.threadId,
      turnId: pending.turnId,
      reason,
    });
    return cancelled;
  }

  getApprovalPreview(
    params: LatestRuntimeMethodParams<"approval.preview">,
  ): LatestRuntimeMethodResult<"approval.preview"> {
    this.assertOpen();
    const pending = this.requirePendingApproval(params);
    if (
      pending.fullDiff === undefined ||
      (pending.expiresAt !== undefined && Date.parse(pending.expiresAt) <= Date.now())
    ) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.approvalNotFound,
        "完整预览不存在或审批已失效",
      );
    }
    const text = pending.fullDiff.slice(params.offset, params.offset + params.maxChars);
    const end = params.offset + text.length;
    return {
      text,
      totalChars: pending.fullDiff.length,
      nextOffset: end < pending.fullDiff.length ? end : null,
    };
  }

  getOperation(
    params: RuntimeMethodParams<"operation.get">,
  ): LatestRuntimeMethodResult<"operation.get"> {
    this.assertOpen();
    this.requireThread(params.threadId);
    const record = this.store.getToolExecution(params.threadId, params.operationId);
    return {
      operation:
        record === undefined
          ? null
          : toOperationView(record, this.store.getAppOutputDescriptor(params.threadId, record.id)),
    };
  }

  getOperationResult(
    params: LatestRuntimeMethodParams<"operation.result.get">,
  ): LatestRuntimeMethodResult<"operation.result.get"> {
    this.assertOpen();
    this.requireThread(params.threadId);
    const record = this.store.getToolExecution(params.threadId, params.operationId);
    if (record === undefined) return { result: null };
    const output = this.store.getAppOutput(params.threadId, params.operationId) ?? {
      status: "not_provided" as const,
    };
    return {
      result: {
        threadId: params.threadId,
        operationId: params.operationId,
        agentName: record.agentName,
        toolName: record.toolName,
        createdAt: record.createdAt,
        output,
      },
    };
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closing = true;
    this.engine.closeModelSelections?.();
    this.modelConfigController?.close();
    this.setUserInputAvailable(false);
    this.setClientUiAvailable(false, { emitEvent: false });
    this.clientUiRequester = undefined;
    for (const turn of this.activeTurns.values()) turn.session.cancel();
    this.closePromise = (async () => {
      await this.mutationRequests.settlePending();
      await Promise.allSettled(this.openingSessions.values());
      const results = await Promise.allSettled(
        [...this.sessions.values()].map((session) => session.close()),
      );
      const failures = results.filter((result) => result.status === "rejected");
      if (failures.length > 0) {
        throw new AggregateError(
          failures.map((result) => result.reason),
          "Runtime session cleanup failed",
        );
      }
      await Promise.all(this.turnJobs.values());
      for (const id of this.ownership.keys()) this.finishThread(id);
      this.sessions.clear();
      this.activeTurns.clear();
      this.activeTurnOwners.clear();
      this.settledTurnOwners.clear();
      this.pendingApprovals.clear();
      this.pendingUserInputs.clear();
      this.userInputListeners.clear();
      this.reasoningTextSubscription = undefined;
      this.attachmentStore?.close();
      this.mutationRequests.clear();
      this.fatalErrorListeners.clear();
    })();
    return this.closePromise;
  }

  private assertOpen(): void {
    if (this.closing) {
      throw new RuntimeServiceError(RUNTIME_ERROR_CODES.runtimeClosing, "Runtime 正在关闭", {
        retryable: true,
      });
    }
  }

  private requireThread(threadId: string): ThreadRecord {
    const record = this.store.getThread(threadId);
    if (record === undefined) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.threadNotFound,
        `Thread "${threadId}" 不存在`,
      );
    }
    return record;
  }

  private async requireSession(threadId: ThreadId): Promise<RuntimeServiceSession> {
    this.assertThreadOpen(threadId);
    this.requireThread(threadId);
    const existing = this.sessions.get(threadId);
    if (existing !== undefined) {
      existing.assertWritable?.();
      this.ownership.get(threadId)?.assert();
      return existing;
    }
    const pending = this.openingSessions.get(threadId);
    if (pending !== undefined) return pending;
    const result = this.engine
      .resumeSession(threadId)
      .then((session) => {
        this.rememberSession(session);
        this.assertThreadOpen(threadId);
        return session;
      })
      .finally(() => this.openingSessions.delete(threadId));
    this.openingSessions.set(threadId, result);
    return result;
  }

  private assertThreadOpen(threadId: string): void {
    this.assertOpen();
    if (this.closingThreads.has(threadId)) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.threadBusy,
        "会话正在关闭，请等待清理完成",
        { retryable: true },
      );
    }
  }

  private retainOwnership(threadId: string): void {
    this.assertThreadOpen(threadId);
    const existing = this.ownership.get(threadId);
    if (existing !== undefined) {
      existing.assert();
      return;
    }
    const claim = this.store.retainThread(threadId);
    if (claim !== undefined) this.ownership.set(threadId, claim);
  }

  private finishThread(threadId: string): void {
    this.ownership.get(threadId)?.assert();
    this.sessions.get(threadId)?.setClientUiHandler?.(undefined);
    this.attachmentStore?.releaseThread(threadIdSchema.parse(threadId));
    this.ownership.get(threadId)?.release();
    this.ownership.delete(threadId);
    this.sessions.delete(threadId);
  }

  private rememberSession(session: RuntimeServiceSession): void {
    if (this.sessions.get(session.id) === session) return;
    const claim = this.ownership.get(session.id) ?? this.store.retainThread(session.id);
    if (claim !== undefined) {
      claim.assert();
      this.ownership.set(session.id, claim);
    }
    session.addCloseBarrier?.(async () => {
      await this.turnJobs.get(session.id);
      claim?.assert();
      if (this.sessions.get(session.id) !== session) {
        throw new RuntimeServiceError(
          RUNTIME_ERROR_CODES.threadBusy,
          "会话已关闭，不能释放后续会话的占用",
        );
      }
      this.finishThread(session.id);
    });
    session.setUserInputAvailable?.(this.userInputAvailable);
    session.setClientUiHandler?.((operation, context) =>
      this.forwardClientUiRequest(session.id, operation, context),
    );
    session.setClientUiAvailable?.(this.clientUiAvailable);
    this.sessions.set(session.id, session);
  }

  private async forwardClientUiRequest(
    sessionId: string,
    operation: ClientUiOperation,
    context: {
      readonly requestId: string;
      readonly expiresAt: string;
      readonly signal: AbortSignal;
    },
  ): Promise<ClientUiRequestResult> {
    const activeTurn = this.activeTurns.get(sessionId);
    const requester = this.clientUiRequester;
    if (
      this.closing ||
      !this.clientUiAvailable ||
      activeTurn === undefined ||
      requester === undefined
    ) {
      return {
        status: "unavailable",
        reason: "当前没有可处理客户端界面请求的活跃轮次或连接",
      };
    }
    return requester({
      requestId: context.requestId,
      threadId: activeTurn.threadId,
      turnId: activeTurn.turnId,
      operation,
      expiresAt: context.expiresAt,
      signal: context.signal,
    });
  }

  private emit(
    ownership: SessionClaim | undefined,
    threadId: ThreadId,
    turnId: TurnId | undefined,
    event: RuntimeEvent,
  ): void {
    // A late callback must never borrow a newer session's claim from the map.
    ownership?.assert();
    const timestamp = new Date().toISOString();
    const commonEnvelope = {
      protocolVersion: "1.6",
      runtimeInstanceId: this.runtimeInstanceId,
      sequence: this.sequence,
      timestamp,
      threadId,
      ...(turnId !== undefined ? { turnId } : {}),
    } as const;
    const durableEvent = runtimeDurableEventV16Schema.safeParse(event);
    const envelope: RuntimeEventEnvelopeV16 = durableEvent.success
      ? (() => {
          let stored: StoredRuntimeEvent;
          try {
            stored = this.store.appendRuntimeEvent({
              threadId,
              ...(turnId === undefined ? {} : { turnId }),
              timestamp,
              event: durableEvent.data,
            });
          } catch (error: unknown) {
            this.notifyFatalError(error);
            throw error;
          }
          return {
            ...commonEnvelope,
            durability: "durable" as const,
            eventId: stored.eventId,
            cursor: stored.cursor,
            event: durableEvent.data,
          };
        })()
      : {
          ...commonEnvelope,
          durability: "ephemeral",
          event: runtimeEphemeralEventV16Schema.parse(event),
        };
    this.sequence += 1;
    const listeners =
      event.type === "reasoning.text.delta"
        ? this.reasoningTextSubscription
          ? [this.reasoningTextSubscription.deliver]
          : []
        : this.listeners;
    for (const listener of listeners) {
      try {
        listener(envelope);
      } catch {
        // Event consumers are observers. A broken transport/listener must not corrupt Runtime state.
      }
    }
  }

  private notifyFatalError(error: unknown): void {
    for (const turn of this.activeTurns.values()) {
      try {
        turn.session.cancel();
      } catch {
        // A cancellation failure must not replace the durable Store error that triggered shutdown.
      }
    }
    for (const listener of this.fatalErrorListeners) {
      try {
        listener(error);
      } catch {
        // Fatal observers are best-effort shutdown signals; the storage error remains primary.
      }
    }
  }

  private createTurnReasoningDisplay(state: ActiveTurnState): TurnReasoningDisplay | undefined {
    const kind = this.engine.getThreadModel
      ? (this.engine.getThreadModel(state.threadId).active?.reasoning ?? undefined)
      : this.providerReasoning;
    const legacy = this.engine.getThreadModel ? undefined : this.reasoningSummaryProjector;
    if (kind === undefined && !legacy) return undefined;
    const subscription = this.reasoningTextSubscription;
    if (kind === "text" && !subscription) return undefined;
    const type = kind === "text" ? "reasoning.text.delta" : "reasoning.summary.delta";
    const canDeliver = () => kind !== "text" || subscription === this.reasoningTextSubscription;
    return new TurnReasoningDisplay(
      (event) => {
        if (!canDeliver()) return undefined;
        if (kind === undefined) return legacy?.(event.delta);
        return event.presentation === kind ? event.delta : undefined;
      },
      (reasoningId, delta) => {
        if (canDeliver()) {
          this.emit(state.ownership, state.threadId, state.turnId, { type, reasoningId, delta });
        }
      },
      kind === undefined,
    );
  }

  private async driveTurn(
    state: ActiveTurnState,
    input: string,
    attachments: readonly SessionAttachment[] | undefined,
    reasoning: TurnReasoningDisplay | undefined,
  ): Promise<void> {
    const projection: TurnProjectionState = {
      reasoning,
      streamId: undefined,
      text: "",
      terminalEvent: undefined,
    };
    const sendInput =
      attachments !== undefined && attachments.length > 0 ? { text: input, attachments } : input;
    let terminalEvent: NonNullable<TurnProjectionState["terminalEvent"]>;
    try {
      for await (const event of state.session.send(sendInput, { turnId: state.turnId })) {
        this.projectSessionEvent(state, projection, event);
      }
      terminalEvent = projection.terminalEvent ?? { type: "turn.completed" };
    } catch (error: unknown) {
      projection.reasoning?.reset();
      terminalEvent = projection.terminalEvent ?? {
        type: "turn.failed",
        stage: "execute",
        message: redactSecretText(errorMessage(error)),
      };
    } finally {
      if (this.activeTurns.get(state.threadId) === state) {
        this.activeTurns.delete(state.threadId);
      }
      this.settleTurnOwner(state);
    }
    // A denied SDK preparation or cancellation may end an open presentation stream.
    // Completing the message only closes that stream; the turn retains its own outcome.
    if (projection.streamId !== undefined) {
      this.projectSessionEvent(state, projection, {
        type: "message-finish",
        text: projection.text,
      });
    }
    this.emitTurnTerminal(state, terminalEvent);
  }

  private findTurnOwner(turnId: TurnId, expectedThreadId: ThreadId): ThreadId | undefined {
    const activeOwner = this.activeTurnOwners.get(turnId);
    if (activeOwner !== undefined) {
      return activeOwner;
    }
    const settledOwner = this.settledTurnOwners.get(turnId);
    if (settledOwner === expectedThreadId) {
      this.settledTurnOwners.delete(turnId);
      this.settledTurnOwners.set(turnId, settledOwner);
    }
    return settledOwner;
  }

  private settleTurnOwner(state: ActiveTurnState): void {
    if (this.activeTurnOwners.get(state.turnId) !== state.threadId) {
      return;
    }
    this.activeTurnOwners.delete(state.turnId);
    if (this.closing) {
      return;
    }
    this.settledTurnOwners.set(state.turnId, state.threadId);
    while (this.settledTurnOwners.size > this.idempotencyCacheEntries) {
      const oldestTurnId = this.settledTurnOwners.keys().next().value;
      if (oldestTurnId === undefined) {
        return;
      }
      this.settledTurnOwners.delete(oldestTurnId);
    }
  }

  private projectSessionEvent(
    state: ActiveTurnState,
    projection: TurnProjectionState,
    event: SessionEvent,
  ): void {
    switch (event.type) {
      case "message-start": {
        projection.reasoning?.reset();
        // Internal context maintenance rebuilds the SDK stream without ending the
        // logical message. Keep its identity and already displayed text.
        if (projection.streamId !== undefined) return;
        const streamId = streamIdSchema.parse(randomUUID());
        projection.streamId = streamId;
        projection.text = "";
        this.emit(state.ownership, state.threadId, state.turnId, {
          type: "message.started",
          streamId,
        });
        return;
      }
      case "text-delta": {
        const streamId = projection.streamId ?? streamIdSchema.parse(randomUUID());
        if (projection.streamId === undefined) {
          projection.streamId = streamId;
          this.emit(state.ownership, state.threadId, state.turnId, {
            type: "message.started",
            streamId,
          });
        }
        projection.text += event.delta;
        this.emit(state.ownership, state.threadId, state.turnId, {
          type: "message.delta",
          streamId,
          delta: event.delta,
        });
        return;
      }
      case "message-finish": {
        projection.reasoning?.finish();
        const streamId = projection.streamId ?? streamIdSchema.parse(randomUUID());
        if (projection.streamId === undefined) {
          this.emit(state.ownership, state.threadId, state.turnId, {
            type: "message.started",
            streamId,
          });
        }
        this.emit(state.ownership, state.threadId, state.turnId, {
          type: "message.completed",
          streamId,
          text: redactSecretText(projection.text || event.text),
        });
        projection.streamId = undefined;
        projection.text = "";
        return;
      }
      case "reasoning-start":
        projection.reasoning?.start(event.reasoningId);
        return;
      case "reasoning-delta":
        projection.reasoning?.append(event);
        return;
      case "reasoning-end":
        projection.reasoning?.end(event.reasoningId);
        return;
      case "tool-call":
        this.emit(state.ownership, state.threadId, state.turnId, {
          type: "tool.started",
          toolCallId: event.toolCallId,
          agentName: event.agentName,
          toolName: event.toolName,
          input: safeJson(event.input, undefined),
        });
        return;
      case "tool-output-delta":
        this.emit(state.ownership, state.threadId, state.turnId, {
          type: "tool.output",
          toolCallId: event.toolCallId,
          agentName: event.agentName,
          toolName: event.toolName,
          stream: event.stream,
          delta: redactSecretText(event.delta),
        });
        return;
      case "tool-result":
        this.emit(state.ownership, state.threadId, state.turnId, {
          type: "tool.completed",
          appOutput:
            event.executionId === undefined
              ? { status: "not_provided" }
              : (this.store.getAppOutputDescriptor(state.threadId, event.executionId) ?? {
                  status: "not_provided",
                }),
          toolCallId: event.toolCallId,
          agentName: event.agentName,
          toolName: event.toolName,
          ...(event.executionId !== undefined
            ? { operationId: operationIdSchema.parse(event.executionId) }
            : {}),
          ...(event.outcome !== undefined
            ? { outcome: this.projectToolOutcome(event.outcome) }
            : {}),
          display: safeJson(event.display, undefined),
        });
        return;
      case "confirmation-required": {
        const approval = toPendingApproval(state.turnId, event);
        this.pendingApprovals.set(approval.id, {
          ownership: state.ownership,
          threadId: state.threadId,
          session: state.session,
          approval,
          expiresAt: event.expiresAt,
          // Redact the whole snapshot once, before pagination, so page boundaries cannot reveal secrets.
          fullDiff: event.fullDiff === undefined ? undefined : redactSecretText(event.fullDiff),
        });
        this.emit(state.ownership, state.threadId, state.turnId, {
          type: "approval.required",
          approval,
        });
        return;
      }
      case "user-input-required": {
        if (
          !this.userInputAvailable ||
          state.session.resolveUserInput === undefined ||
          state.session.cancelUserInput === undefined
        ) {
          state.session.cancelUserInput?.(event.requestId, "当前客户端未协商用户输入处理能力");
          return;
        }
        const storedForm = userInputFormSchema.parse(event.form);
        const exposedForm = userInputFormSchema.parse(storedForm);
        const pending: PendingUserInputState = {
          requestId: event.requestId,
          threadId: state.threadId,
          turnId: state.turnId,
          session: state.session,
          form: storedForm,
          expiresAt: event.expiresAt,
        };
        this.pendingUserInputs.set(event.requestId, pending);
        state.status = "waiting-for-user";
        const delivered = this.emitUserInputInteraction({
          type: "required",
          requestId: event.requestId,
          threadId: state.threadId,
          turnId: state.turnId,
          form: exposedForm,
          expiresAt: event.expiresAt,
        });
        if (!delivered) {
          this.cancelPendingUserInput(event.requestId, "当前没有可处理用户输入请求的客户端");
        }
        return;
      }
      case "user-input-settled": {
        const pending = this.pendingUserInputs.get(event.requestId);
        if (pending === undefined) {
          return;
        }
        this.pendingUserInputs.delete(event.requestId);
        this.restoreRunningStatus(pending);
        this.emitUserInputInteraction({
          type: "settled",
          requestId: pending.requestId,
          threadId: pending.threadId,
          turnId: pending.turnId,
          reason: event.status === "submitted" ? "用户输入请求已结算" : "用户输入请求已取消",
        });
        return;
      }
      case "turn-cancelled": {
        projection.reasoning?.reset();
        projection.terminalEvent ??=
          state.interactionFailure === undefined
            ? {
                type: "turn.cancelled",
                reason: event.reason,
                message: redactSecretText(event.message),
              }
            : {
                type: "turn.failed",
                stage: "execute",
                message: redactSecretText(state.interactionFailure),
              };
        break;
      }
      case "error":
        projection.reasoning?.reset();
        projection.terminalEvent ??= {
          type: "turn.failed",
          stage: event.stage,
          message: redactSecretText(event.message),
        };
        break;
      case "context-recovery":
        this.emit(state.ownership, state.threadId, state.turnId, {
          type: "context.recovery.changed",
          contextRecovery: event.state,
        });
        break;
      case "model-step-start":
      case "model-recovery":
        projection.reasoning?.reset();
        break;
      case "step-finish":
        projection.reasoning?.finish();
        break;
      case "debug":
      case "tool-input-activity": // UI-only metadata: not durable Runtime Protocol events.
      case "compaction-start":
      case "context-compacted":
        break;
    }
  }

  private projectToolOutcome(outcome: ToolOutcome): OperationView["outcome"] {
    return {
      kind: outcome.kind,
      ...("reason" in outcome && outcome.reason !== undefined
        ? { reason: redactSecretText(outcome.reason) }
        : {}),
    };
  }

  private findPendingApproval(identity: RuntimeApprovalIdentity): PendingApprovalState | undefined {
    const pending = this.pendingApprovals.get(identity.approvalId);
    if (
      pending === undefined ||
      pending.threadId !== identity.threadId ||
      pending.approval.turnId !== identity.turnId
    ) {
      return undefined;
    }
    return pending;
  }

  private requirePendingApproval(identity: RuntimeApprovalIdentity): PendingApprovalState {
    const pending = this.findPendingApproval(identity);
    if (pending === undefined) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.approvalNotFound,
        `Approval "${identity.approvalId}" 不存在或已失效`,
      );
    }
    return pending;
  }

  private emitApprovalResolved(
    pending: PendingApprovalState,
    resolution: ApprovalResolution,
  ): void {
    const safeResolution: ApprovalResolution =
      "reason" in resolution && resolution.reason !== undefined
        ? { ...resolution, reason: redactSecretText(resolution.reason) }
        : resolution;
    this.emit(pending.ownership, pending.threadId, pending.approval.turnId, {
      type: "approval.resolved",
      approvalId: pending.approval.id,
      resolution: safeResolution,
    });
  }

  private cancelPendingApprovalsForTurn(
    turnId: TurnId,
    resolution: Extract<ApprovalResolution, { readonly status: "cancelled" | "expired" }>,
  ): void {
    const pendingForTurn = [...this.pendingApprovals.values()].filter(
      (pending) => pending.approval.turnId === turnId,
    );
    let firstListenerError: unknown;
    for (const pending of pendingForTurn) {
      try {
        this.cancelPendingApproval(
          {
            threadId: pending.threadId,
            turnId: pending.approval.turnId,
            approvalId: pending.approval.id,
          },
          resolution,
        );
      } catch (error: unknown) {
        firstListenerError ??= error;
      }
    }
    if (firstListenerError !== undefined) {
      throw firstListenerError;
    }
  }

  private cancelPendingUserInputsForTurn(turnId: TurnId, reason: string): void {
    const requestIds = [...this.pendingUserInputs.values()]
      .filter((pending) => pending.turnId === turnId)
      .map((pending) => pending.requestId);
    for (const requestId of requestIds) {
      this.cancelPendingUserInput(requestId, reason);
    }
  }

  private cancelAllPendingUserInputs(reason: string): void {
    for (const requestId of [...this.pendingUserInputs.keys()]) {
      this.cancelPendingUserInput(requestId, reason);
    }
  }

  private restoreRunningStatus(pending: PendingUserInputState): void {
    const active = this.activeTurns.get(pending.threadId);
    if (
      active !== undefined &&
      active.turnId === pending.turnId &&
      active.status === "waiting-for-user"
    ) {
      active.status = "running";
    }
  }

  private emitUserInputInteraction(event: RuntimeUserInputInteractionEvent): boolean {
    let delivered = false;
    for (const listener of this.userInputListeners) {
      try {
        listener(event);
        delivered = true;
      } catch {
        // Interaction observers cannot corrupt Runtime state. Deadlines remain fail-closed.
      }
    }
    return delivered;
  }

  private emitTurnTerminal(
    state: ActiveTurnState,
    event: Extract<
      RuntimeEvent,
      {
        readonly type: "turn.completed" | "turn.cancelled" | "turn.failed";
      }
    >,
  ): void {
    this.cancelPendingUserInputsForTurn(state.turnId, `Turn 已终止：${event.type}`);
    this.cancelPendingApprovalsForTurn(
      state.turnId,
      event.type === "turn.cancelled" && event.reason === "timeout"
        ? { status: "expired", reason: "Turn 已超时" }
        : { status: "cancelled", reason: `Turn 已终止：${event.type}` },
    );
    this.emit(state.ownership, state.threadId, state.turnId, event);
  }
}

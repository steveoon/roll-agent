import { randomUUID } from "node:crypto";
import { startPerfSpan } from "../perf-trace.ts";
import {
  RUNTIME_ERROR_CODES,
  RUNTIME_EVENT_NOTIFICATION,
  RUNTIME_METHODS,
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_SERVER_REQUEST_METHODS,
  RUNTIME_V13_DEFAULT_REPLAY_BUFFER_BYTES,
  RUNTIME_V13_MAX_DURABLE_EVENT_RECORDS,
  RUNTIME_V13_RECOVERY_SNAPSHOT_METADATA_MAX_CHARS,
  clientCapabilitiesSetParamsSchema,
  clientUiRequestParamsSchema,
  clientUiUnavailableResultSchema,
  getRuntimeProtocolCapabilities,
  getRuntimeProtocolRegistry,
  interactionIdSchema,
  isRuntimeMethodAvailable,
  isRuntimeServerRequestMethodAvailable,
  normalizeUserInputResult,
  parseRuntimeMethodParamsForVersion,
  projectClientCapabilitiesSetResult,
  projectRuntimeEventEnvelopeForVersion,
  projectRuntimeModelCatalogForVersion,
  projectThreadModelStatusForVersion,
  projectThreadSnapshotForVersion,
  projectOperationViewForVersion,
  runtimeMethodSchemas,
  runtimeDurableEventV16Schema,
  turnIdSchema,
  type ApprovalResolution,
  type ClientCapabilitiesSetResult,
  type ClientUiRequestParams,
  type ClientUiRequestResult,
  type LatestRuntimeMethod,
  type PendingInteractionProjection,
  type RuntimeEventEnvelopeV16,
  type RuntimeEventsResumeResult,
  type RuntimeProtocolVersion,
  type ThreadId,
  type ThreadSnapshotForVersion,
  type UserInputRequestParamsV12,
} from "@roll-agent/protocol";
import {
  RuntimeService,
  RuntimeServiceError,
  type RuntimeApprovalDecision,
  type RuntimeApprovalIdentity,
  type RuntimeClientUiRequestInput,
  type RuntimeThreadSnapshot,
  type RuntimeEventReplayBatch,
  type RuntimeUserInputInteractionEvent,
} from "../service/runtime-service.ts";
import {
  RuntimeClientRequestCancelledError,
  RuntimeClientRequestCoordinator,
  RuntimeClientRequestExpiredError,
  createRuntimeClientResponderId,
  getRuntimeClientRequestCoordinatorInternal,
  type RuntimeClientRequest,
  type RuntimeClientResponderId,
} from "./runtime-client-request-coordinator.ts";
import type { JsonRpcConnection, JsonRpcMessage, JsonRpcRequest } from "./protocol.ts";

const CLIENT_APPROVAL_FAILURE_REASON = "客户端未完成审批请求，Runtime 已终止当前 Turn";
const CLIENT_USER_INPUT_FAILURE_REASON = "客户端未完成用户输入请求";
const ACTIVE_RUNTIME_PROTOCOL_SERVICES = new WeakSet<RuntimeService>();
const MAX_REPLAY_LIVE_BUFFER_EVENTS = RUNTIME_V13_MAX_DURABLE_EVENT_RECORDS;
const MAX_REPLAY_LIVE_BUFFER_BYTES = RUNTIME_V13_DEFAULT_REPLAY_BUFFER_BYTES;

interface RuntimeEventReplayGate {
  readonly threadId: ThreadId;
  readonly buffered: RuntimeEventEnvelopeV16[];
  bufferedBytes: number;
}

export interface RuntimeProtocolDispatchResult {
  readonly result: unknown;
  readonly afterResponse?: (sent: boolean) => void;
}

function userInputInteractionKey(
  requestId: Extract<RuntimeUserInputInteractionEvent, { readonly type: "required" }>["requestId"],
): string {
  return `user-input:${requestId}`;
}

function approvalResolutionReason(resolution: ApprovalResolution): string {
  switch (resolution.status) {
    case "resolved":
      return resolution.decision === "approve" ? "审批已批准" : "审批已拒绝";
    case "cancelled":
      return resolution.reason;
    case "expired":
      return resolution.reason ?? "审批已到期";
  }
}

export class RuntimeProtocolAdapter {
  private readonly service: RuntimeService;
  private readonly connection: JsonRpcConnection;
  private readonly clientRequests: RuntimeClientRequestCoordinator;
  private readonly responderId: RuntimeClientResponderId;
  private readonly unsubscribe: () => void;
  private readonly unsubscribeFatalError: () => void;
  private readonly unsubscribeUserInput: () => void;
  private readonly settlementTasks = new Set<Promise<void>>();
  private detachResponder: (() => void) | undefined;
  private initialized = false;
  private closing = false;
  private transportFailed = false;
  private controlsService = false;
  private protocolVersion: RuntimeProtocolVersion | undefined;
  private unsubscribeReasoningText: (() => void) | undefined;
  private capabilityRevision: number | undefined;
  private capabilityMethods: readonly string[] | undefined;
  private capabilityResult: ClientCapabilitiesSetResult | undefined;
  private readonly replayGates = new Map<ThreadId, RuntimeEventReplayGate>();
  private eventSequence = 0;
  private closePromise: Promise<void> | undefined;

  constructor(
    service: RuntimeService,
    connection: JsonRpcConnection,
    clientRequests: RuntimeClientRequestCoordinator,
  ) {
    if (ACTIVE_RUNTIME_PROTOCOL_SERVICES.has(service)) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.capabilityUnavailable,
        "当前 RuntimeService 已绑定 Runtime Protocol Adapter",
      );
    }
    ACTIVE_RUNTIME_PROTOCOL_SERVICES.add(service);
    this.controlsService = true;
    this.service = service;
    this.connection = connection;
    this.clientRequests = clientRequests;
    this.responderId = createRuntimeClientResponderId();
    try {
      this.unsubscribe = service.onEvent((event) => this.handleServiceEvent(event));
    } catch (error: unknown) {
      this.releaseServiceControl();
      throw error;
    }
    try {
      this.unsubscribeUserInput = service.onUserInputInteraction((event) =>
        this.handleUserInputInteraction(event),
      );
    } catch (error: unknown) {
      this.unsubscribe();
      this.releaseServiceControl();
      throw error;
    }
    try {
      this.unsubscribeFatalError = service.onFatalError(() => this.closeBrokenTransport());
    } catch (error: unknown) {
      this.unsubscribeUserInput();
      this.unsubscribe();
      this.releaseServiceControl();
      throw error;
    }
    service.setClientUiRequester((input) => this.requestClientUi(input));
  }

  private modelProtocolVersion(): "1.6" | "1.7" | "1.8" {
    return this.protocolVersion === "1.8" ? "1.8" : this.protocolVersion === "1.7" ? "1.7" : "1.6";
  }

  private dispatchEventResume(request: JsonRpcRequest): RuntimeProtocolDispatchResult {
    if (!this.initialized) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.initializeRequired,
        "调用 Runtime Protocol 方法前必须先完成 initialize",
      );
    }
    if (
      this.protocolVersion !== "1.3" &&
      this.protocolVersion !== "1.4" &&
      this.protocolVersion !== "1.5" &&
      this.protocolVersion !== "1.6" &&
      this.protocolVersion !== "1.7" &&
      this.protocolVersion !== "1.8"
    ) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.capabilityUnavailable,
        `Runtime Protocol ${String(this.protocolVersion)} 不支持方法：${request.method}`,
      );
    }
    const params = runtimeMethodSchemas[RUNTIME_METHODS.runtimeEventsResume].params.parse(
      request.params,
    );
    if (this.replayGates.has(params.threadId)) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.threadBusy,
        `Thread "${params.threadId}" 已有进行中的 Runtime Event replay`,
        { retryable: true },
      );
    }
    const gate: RuntimeEventReplayGate = {
      threadId: params.threadId,
      buffered: [],
      bufferedBytes: 0,
    };
    this.replayGates.set(params.threadId, gate);
    try {
      const replay: RuntimeEventReplayBatch = this.service.resumeEvents(params);
      for (const stored of replay.events) {
        const replayEnvelope: RuntimeEventEnvelopeV16 = {
          protocolVersion: "1.6",
          runtimeInstanceId: this.service.runtimeInstanceId,
          sequence: this.eventSequence,
          timestamp: stored.timestamp,
          threadId: params.threadId,
          ...(stored.turnId === undefined ? {} : { turnId: turnIdSchema.parse(stored.turnId) }),
          durability: "durable",
          eventId: stored.eventId,
          cursor: stored.cursor,
          event: runtimeDurableEventV16Schema.parse(stored.event),
        };
        if (!this.sendEvent(replayEnvelope)) {
          throw new Error("Runtime Event replay transport write failed");
        }
      }
      const result: RuntimeEventsResumeResult = {
        throughCursor: replay.throughCursor,
        replayedCount: replay.replayedCount,
      };
      return {
        result,
        afterResponse: (sent) => {
          if (!sent) {
            this.releaseReplayGate(gate);
            return;
          }
          this.flushReplayGate(gate);
        },
      };
    } catch (error: unknown) {
      this.releaseReplayGate(gate);
      throw error;
    }
  }

  handles(method: string): method is LatestRuntimeMethod {
    return isRuntimeMethodAvailable(RUNTIME_PROTOCOL_VERSION, method);
  }

  handleResponse(message: JsonRpcMessage): boolean {
    if (
      this.protocolVersion === undefined ||
      !getRuntimeProtocolCapabilities(this.protocolVersion).serverRequests ||
      this.detachResponder === undefined
    ) {
      return false;
    }
    const attachmentResult = getRuntimeClientRequestCoordinatorInternal(
      this.clientRequests,
    ).handleResponseForAttachment(this.detachResponder, message);
    return attachmentResult ?? this.clientRequests.handleResponse(this.responderId, message);
  }

  async dispatch(request: JsonRpcRequest): Promise<RuntimeProtocolDispatchResult> {
    if (request.method === RUNTIME_METHODS.runtimeEventsResume) {
      return this.dispatchEventResume(request);
    }
    if (request.method === RUNTIME_METHODS.clientCapabilitiesSet) {
      return this.dispatchClientCapabilitiesSet(request);
    }
    return { result: await this.dispatchValue(request) };
  }

  private dispatchClientCapabilitiesSet(request: JsonRpcRequest): RuntimeProtocolDispatchResult {
    if (!this.initialized) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.initializeRequired,
        "调用 Runtime Protocol 方法前必须先完成 initialize",
      );
    }
    if (
      this.protocolVersion === undefined ||
      !getRuntimeProtocolCapabilities(this.protocolVersion).serverRequestCapabilityNegotiation
    ) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.capabilityUnavailable,
        `Runtime Protocol ${String(this.protocolVersion)} 不支持 capability negotiation：${request.method}`,
      );
    }
    return this.setClientCapabilities(clientCapabilitiesSetParamsSchema.parse(request.params));
  }

  private async dispatchValue(request: JsonRpcRequest): Promise<unknown> {
    if (!this.handles(request.method)) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.capabilityUnavailable,
        `未知 Runtime Protocol 方法：${request.method}`,
      );
    }
    if (request.method === RUNTIME_METHODS.initialize) {
      const initSpan = startPerfSpan("runtime.rpc.initialize");
      if (this.initialized) {
        throw new RuntimeServiceError(
          RUNTIME_ERROR_CODES.capabilityUnavailable,
          "当前连接已完成 initialize，不能重新协商 Runtime Protocol",
        );
      }
      const params = runtimeMethodSchemas[RUNTIME_METHODS.initialize].params.parse(request.params);
      const result = this.service.initialize(params);
      this.protocolVersion = result.protocolVersion;
      if (getRuntimeProtocolCapabilities(result.protocolVersion).serverRequests) {
        const requiresCapabilityAck = getRuntimeProtocolCapabilities(
          result.protocolVersion,
        ).serverRequestCapabilityNegotiation;
        this.detachResponder = this.clientRequests.attachResponder(
          {
            id: this.responderId,
            scopeId: result.runtimeInstanceId,
            send: (message) => this.connection.send(message),
            close: () => this.connection.close(),
          },
          {
            acceptedServerRequestMethods: requiresCapabilityAck
              ? []
              : getRuntimeProtocolRegistry(result.protocolVersion).serverRequestMethods,
            capabilitiesAcknowledged: !requiresCapabilityAck,
          },
        );
        if (requiresCapabilityAck) {
          const internal = getRuntimeClientRequestCoordinatorInternal(this.clientRequests);
          const initialized =
            internal.beginCapabilityNegotiationForAttachment(this.detachResponder) ??
            this.clientRequests.beginResponderCapabilityNegotiation(this.responderId);
          if (!initialized) {
            throw new RuntimeServiceError(
              RUNTIME_ERROR_CODES.capabilityUnavailable,
              "Runtime 客户端 responder 无法进入 capability negotiation",
            );
          }
        }
      }
      this.initialized = true;
      initSpan.end({ protocolVersion: result.protocolVersion });
      return result;
    }
    if (!this.initialized) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.initializeRequired,
        "调用 Runtime Protocol 方法前必须先完成 initialize",
      );
    }
    if (
      this.protocolVersion === undefined ||
      !isRuntimeMethodAvailable(this.protocolVersion, request.method)
    ) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.capabilityUnavailable,
        `Runtime Protocol ${String(this.protocolVersion)} 不支持方法：${request.method}`,
      );
    }
    if (
      request.method === RUNTIME_METHODS.approvalRespond &&
      this.protocolVersion !== undefined &&
      !getRuntimeProtocolCapabilities(this.protocolVersion).clientApprovalResponses
    ) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.capabilityUnavailable,
        "当前协商协议的审批只能通过 approval.request 响应完成",
      );
    }

    switch (request.method) {
      case RUNTIME_METHODS.modelsList: {
        const modelVersion = this.modelProtocolVersion();
        parseRuntimeMethodParamsForVersion(
          modelVersion,
          RUNTIME_METHODS.modelsList,
          request.params,
        );
        return projectRuntimeModelCatalogForVersion(modelVersion, this.service.listModels());
      }
      case RUNTIME_METHODS.threadModelGet: {
        const modelVersion = this.modelProtocolVersion();
        const params = parseRuntimeMethodParamsForVersion(
          modelVersion,
          RUNTIME_METHODS.threadModelGet,
          request.params,
        );
        return projectThreadModelStatusForVersion(
          modelVersion,
          this.service.getThreadModel(params),
        );
      }
      case RUNTIME_METHODS.threadModelSet: {
        const modelVersion = this.modelProtocolVersion();
        const params = parseRuntimeMethodParamsForVersion(
          modelVersion,
          RUNTIME_METHODS.threadModelSet,
          request.params,
        );
        return projectThreadModelStatusForVersion(
          modelVersion,
          await this.service.setThreadModel(params),
        );
      }
      case RUNTIME_METHODS.modelConfigGet:
        runtimeMethodSchemas[RUNTIME_METHODS.modelConfigGet].params.parse(request.params);
        return this.service.getModelConfig();
      case RUNTIME_METHODS.modelConfigReload:
        return this.service.reloadModelConfig(
          runtimeMethodSchemas[RUNTIME_METHODS.modelConfigReload].params.parse(request.params),
        );
      case RUNTIME_METHODS.reasoningTextSubscribe:
        runtimeMethodSchemas[RUNTIME_METHODS.reasoningTextSubscribe].params.parse(request.params);
        this.unsubscribeReasoningText ??= this.service.subscribeReasoningText((event) =>
          this.handleServiceEvent(event),
        );
        return { subscribed: this.unsubscribeReasoningText !== undefined };
      case RUNTIME_METHODS.threadList:
        return this.service.listThreads(
          runtimeMethodSchemas[RUNTIME_METHODS.threadList].params.parse(request.params),
        );
      case RUNTIME_METHODS.threadBrowse:
        return this.service.browseThreads(
          runtimeMethodSchemas[RUNTIME_METHODS.threadBrowse].params.parse(request.params),
        );
      case RUNTIME_METHODS.threadCreate:
        return this.service.createThread(
          runtimeMethodSchemas[RUNTIME_METHODS.threadCreate].params.parse(request.params),
        );
      case RUNTIME_METHODS.threadOpen:
        return this.projectThreadSnapshot(
          await this.service.openThread(
            runtimeMethodSchemas[RUNTIME_METHODS.threadOpen].params.parse(request.params),
          ),
        );
      case RUNTIME_METHODS.threadSnapshot: {
        const params = parseRuntimeMethodParamsForVersion(
          this.protocolVersion,
          RUNTIME_METHODS.threadSnapshot,
          request.params,
        );
        const recoveryProjection =
          (this.protocolVersion === "1.3" ||
            this.protocolVersion === "1.4" ||
            this.protocolVersion === "1.5" ||
            this.protocolVersion === "1.6" ||
            this.protocolVersion === "1.7" ||
            this.protocolVersion === "1.8") &&
          "recovery" in params &&
          params.recovery === true;
        return this.projectThreadSnapshot(
          this.service.snapshotThread({
            threadId: params.threadId,
            ...(params.messageBeforeSequence === undefined
              ? {}
              : { messageBeforeSequence: params.messageBeforeSequence }),
            ...(params.operationBeforeSequence === undefined
              ? {}
              : { operationBeforeSequence: params.operationBeforeSequence }),
            limit: params.limit,
          }),
          recoveryProjection,
        );
      }
      case RUNTIME_METHODS.threadRename:
        return this.service.renameThread(
          runtimeMethodSchemas[RUNTIME_METHODS.threadRename].params.parse(request.params),
        );
      case RUNTIME_METHODS.threadDelete:
        return this.service.deleteThread(
          runtimeMethodSchemas[RUNTIME_METHODS.threadDelete].params.parse(request.params),
        );
      case RUNTIME_METHODS.threadDetach:
        return this.service.detachThread(
          runtimeMethodSchemas[RUNTIME_METHODS.threadDetach].params.parse(request.params),
        );
      case RUNTIME_METHODS.threadCapabilities:
        return this.service.threadCapabilities(
          runtimeMethodSchemas[RUNTIME_METHODS.threadCapabilities].params.parse(request.params),
        );
      case RUNTIME_METHODS.turnStart:
        return this.service.startTurn(
          parseRuntimeMethodParamsForVersion(
            this.protocolVersion,
            RUNTIME_METHODS.turnStart,
            request.params,
          ),
        );
      case RUNTIME_METHODS.turnCancel:
        return this.service.cancelTurn(
          runtimeMethodSchemas[RUNTIME_METHODS.turnCancel].params.parse(request.params),
        );
      case RUNTIME_METHODS.approvalRespond:
        return this.service.respondApproval(
          parseRuntimeMethodParamsForVersion(
            this.protocolVersion,
            RUNTIME_METHODS.approvalRespond,
            request.params,
          ),
        );
      case RUNTIME_METHODS.approvalPreview:
        return this.service.getApprovalPreview(
          runtimeMethodSchemas[RUNTIME_METHODS.approvalPreview].params.parse(request.params),
        );
      case RUNTIME_METHODS.operationGet: {
        const result = this.service.getOperation(
          runtimeMethodSchemas[RUNTIME_METHODS.operationGet].params.parse(request.params),
        );
        return {
          operation:
            result.operation === null
              ? null
              : projectOperationViewForVersion(this.protocolVersion, result.operation),
        };
      }
      case RUNTIME_METHODS.operationResultGet:
        return this.service.getOperationResult(
          runtimeMethodSchemas[RUNTIME_METHODS.operationResultGet].params.parse(request.params),
        );
      case RUNTIME_METHODS.attachmentStage:
        return this.service.stageAttachment(
          runtimeMethodSchemas[RUNTIME_METHODS.attachmentStage].params.parse(request.params),
        );
      case RUNTIME_METHODS.attachmentChunk:
        return this.service.appendAttachmentChunk(
          runtimeMethodSchemas[RUNTIME_METHODS.attachmentChunk].params.parse(request.params),
        );
      case RUNTIME_METHODS.attachmentCommit:
        return this.service.commitAttachment(
          runtimeMethodSchemas[RUNTIME_METHODS.attachmentCommit].params.parse(request.params),
        );
      case RUNTIME_METHODS.attachmentRelease:
        return this.service.releaseAttachment(
          runtimeMethodSchemas[RUNTIME_METHODS.attachmentRelease].params.parse(request.params),
        );
      case RUNTIME_METHODS.runtimeEventsResume:
        throw new Error("runtime.events.resume requires the response-barrier dispatch path");
      case RUNTIME_METHODS.clientCapabilitiesSet:
        throw new Error("client.capabilities.set requires the response-barrier dispatch path");
    }
  }

  async close(): Promise<void> {
    this.closePromise ??= this.performClose();
    await this.closePromise;
  }

  disposeConstructionFailure(): void {
    this.closing = true;
    this.service.setClientUiAvailable(false, { emitEvent: false });
    this.service.setClientUiRequester(undefined);
    this.unsubscribeReasoningText?.();
    this.unsubscribeFatalError();
    this.unsubscribe();
    this.unsubscribeUserInput();
    this.releaseServiceControl();
  }

  releaseServiceControl(): void {
    if (!this.controlsService) {
      return;
    }
    ACTIVE_RUNTIME_PROTOCOL_SERVICES.delete(this.service);
    this.controlsService = false;
  }

  private async performClose(): Promise<void> {
    this.closing = true;
    this.replayGates.clear();
    this.service.setUserInputAvailable(false);
    this.service.setClientUiAvailable(false, { emitEvent: false });
    this.service.setClientUiRequester(undefined);
    this.detachResponder?.();
    this.detachResponder = undefined;
    while (this.settlementTasks.size > 0) {
      await Promise.allSettled([...this.settlementTasks]);
    }
    this.unsubscribeReasoningText?.();
    this.unsubscribeFatalError();
    this.unsubscribe();
    this.unsubscribeUserInput();
  }

  private handleServiceEvent(envelope: RuntimeEventEnvelopeV16): void {
    if (!this.initialized || this.closing || this.protocolVersion === undefined) {
      return;
    }
    const replayGate = this.replayGates.get(envelope.threadId);
    if (replayGate !== undefined) {
      if (!this.bufferReplayLiveEvent(replayGate, envelope)) {
        this.closeBrokenTransport();
      }
      return;
    }
    this.deliverLiveEvent(envelope);
  }

  private deliverLiveEvent(envelope: RuntimeEventEnvelopeV16): boolean {
    if (!this.initialized || this.closing || this.protocolVersion === undefined) {
      return false;
    }
    const capabilities = getRuntimeProtocolCapabilities(this.protocolVersion);
    if (capabilities.serverRequests && envelope.event.type === "approval.resolved") {
      this.clientRequests.cancel(
        envelope.event.approvalId,
        approvalResolutionReason(envelope.event.resolution),
      );
    }
    if (capabilities.serverRequests && envelope.event.type === "approval.required") {
      this.requestApproval(envelope.threadId, envelope.event.approval);
    }
    return this.sendEvent(envelope);
  }

  private sendEvent(envelope: RuntimeEventEnvelopeV16): boolean {
    if (this.protocolVersion === undefined) {
      return false;
    }
    if (
      !getRuntimeProtocolCapabilities(this.protocolVersion).approvalResolvedEvents &&
      envelope.event.type === "approval.resolved"
    ) {
      return true;
    }
    const sequenced: RuntimeEventEnvelopeV16 = {
      ...envelope,
      sequence: Math.max(this.eventSequence, envelope.sequence),
    };
    this.eventSequence = sequenced.sequence + 1;
    const projected = projectRuntimeEventEnvelopeForVersion(this.protocolVersion, sequenced);
    try {
      this.connection.send({
        jsonrpc: "2.0",
        method: RUNTIME_EVENT_NOTIFICATION,
        params: projected,
      });
      return true;
    } catch {
      this.closeBrokenTransport();
      return false;
    }
  }

  private bufferReplayLiveEvent(
    gate: RuntimeEventReplayGate,
    envelope: RuntimeEventEnvelopeV16,
  ): boolean {
    const bytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");
    if (
      gate.buffered.length >= MAX_REPLAY_LIVE_BUFFER_EVENTS ||
      gate.bufferedBytes + bytes > MAX_REPLAY_LIVE_BUFFER_BYTES
    ) {
      this.releaseReplayGate(gate);
      return false;
    }
    gate.buffered.push(envelope);
    gate.bufferedBytes += bytes;
    return true;
  }

  private flushReplayGate(gate: RuntimeEventReplayGate): void {
    if (this.replayGates.get(gate.threadId) !== gate) {
      return;
    }
    let index = 0;
    while (index < gate.buffered.length) {
      const envelope = gate.buffered[index];
      index += 1;
      if (envelope !== undefined && !this.deliverLiveEvent(envelope)) {
        this.releaseReplayGate(gate);
        return;
      }
    }
    this.releaseReplayGate(gate);
  }

  private releaseReplayGate(gate: RuntimeEventReplayGate): void {
    if (this.replayGates.get(gate.threadId) === gate) {
      this.replayGates.delete(gate.threadId);
    }
    gate.buffered.length = 0;
    gate.bufferedBytes = 0;
  }

  private closeBrokenTransport(): void {
    if (this.closing) {
      return;
    }
    this.transportFailed = true;
    this.closing = true;
    this.replayGates.clear();
    this.service.setUserInputAvailable(false);
    this.service.setClientUiAvailable(false, { emitEvent: false });
    this.service.setClientUiRequester(undefined);
    this.detachResponder?.();
    this.detachResponder = undefined;
    this.unsubscribeReasoningText?.();
    this.unsubscribeFatalError();
    this.unsubscribe();
    this.unsubscribeUserInput();
    try {
      this.connection.close();
    } catch {
      // The write already proved the transport unusable; local state is detached above.
    }
  }

  private projectThreadSnapshot(
    snapshot: RuntimeThreadSnapshot,
    recoveryProjection = false,
  ): ThreadSnapshotForVersion<RuntimeProtocolVersion> {
    const protocolVersion = this.protocolVersion;
    if (protocolVersion === undefined) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.initializeRequired,
        "投影 Thread Snapshot 前必须先完成 initialize",
      );
    }
    let pendingInteractions: readonly PendingInteractionProjection[] = [];
    if (
      !recoveryProjection &&
      getRuntimeProtocolCapabilities(protocolVersion).serverRequestCapabilityNegotiation
    ) {
      if (this.detachResponder === undefined) {
        throw new RuntimeServiceError(
          RUNTIME_ERROR_CODES.capabilityUnavailable,
          "Runtime Protocol 1.2 responder 已失效",
        );
      }
      const projected = getRuntimeClientRequestCoordinatorInternal(
        this.clientRequests,
      ).getPendingInteractionProjectionsForAttachment(this.detachResponder, snapshot.thread.id);
      const responderProjection =
        projected ??
        this.clientRequests.getPendingInteractionProjections(this.responderId, snapshot.thread.id);
      if (responderProjection === undefined) {
        throw new RuntimeServiceError(
          RUNTIME_ERROR_CODES.capabilityUnavailable,
          "Runtime Protocol 1.2 responder attachment 已失效",
        );
      }
      pendingInteractions = responderProjection;
    }
    if (recoveryProjection) {
      const clipMetadata = (value: string | undefined): string | undefined =>
        value?.slice(0, RUNTIME_V13_RECOVERY_SNAPSHOT_METADATA_MAX_CHARS);
      const title = clipMetadata(snapshot.thread.title);
      const model = clipMetadata(snapshot.thread.model);
      return projectThreadSnapshotForVersion(protocolVersion, {
        ...snapshot,
        thread: {
          ...snapshot.thread,
          ...(title === undefined ? {} : { title }),
          ...(model === undefined ? {} : { model }),
        },
        messages: { items: [], nextBeforeSequence: null },
        operations: { items: [], nextBeforeSequence: null },
        pendingApprovals: [],
        pendingInteractions: [],
        recoveryProjection: true,
      });
    }
    return projectThreadSnapshotForVersion(protocolVersion, { ...snapshot, pendingInteractions });
  }

  private handleUserInputInteraction(event: RuntimeUserInputInteractionEvent): void {
    if (event.type === "settled") {
      this.clientRequests.cancel(userInputInteractionKey(event.requestId), event.reason);
      return;
    }
    if (
      this.closing ||
      !this.initialized ||
      this.protocolVersion === undefined ||
      !getRuntimeProtocolCapabilities(this.protocolVersion).serverRequestCapabilityNegotiation
    ) {
      this.service.cancelPendingUserInput(event.requestId, CLIENT_USER_INPUT_FAILURE_REASON);
      return;
    }
    this.requestUserInput(event);
  }

  private requestUserInput(
    interaction: Extract<RuntimeUserInputInteractionEvent, { readonly type: "required" }>,
  ): void {
    const protocolVersion = this.protocolVersion;
    if (
      protocolVersion === undefined ||
      !getRuntimeProtocolCapabilities(protocolVersion).serverRequestCapabilityNegotiation
    ) {
      this.service.cancelPendingUserInput(interaction.requestId, CLIENT_USER_INPUT_FAILURE_REASON);
      return;
    }
    const params: UserInputRequestParamsV12 = {
      interactionId: interactionIdSchema.parse(randomUUID()),
      threadId: interaction.threadId,
      turnId: interaction.turnId,
      expiresAt: interaction.expiresAt,
      sensitivity: "normal",
      ...interaction.form,
    };
    let request: RuntimeClientRequest<typeof RUNTIME_SERVER_REQUEST_METHODS.userInputRequest>;
    try {
      request = this.clientRequests.request(
        RUNTIME_SERVER_REQUEST_METHODS.userInputRequest,
        params,
        {
          key: userInputInteractionKey(interaction.requestId),
          scopeId: this.service.runtimeInstanceId,
          eligibleResponderId: this.responderId,
          protocolVersion,
          expiresAt: interaction.expiresAt,
        },
      );
    } catch {
      this.service.cancelPendingUserInput(interaction.requestId, CLIENT_USER_INPUT_FAILURE_REASON);
      return;
    }
    const task = request.result.then(
      (candidate) => {
        try {
          const normalized = normalizeUserInputResult(params, candidate);
          this.service.resolvePendingUserInput(interaction.requestId, normalized);
        } catch {
          this.service.cancelPendingUserInput(
            interaction.requestId,
            "客户端返回的用户输入不符合原始表单约束",
          );
        }
      },
      (error: unknown) => {
        const reason =
          error instanceof RuntimeClientRequestExpiredError
            ? "用户输入请求已超时"
            : error instanceof RuntimeClientRequestCancelledError
              ? error.reason
              : CLIENT_USER_INPUT_FAILURE_REASON;
        this.service.cancelPendingUserInput(interaction.requestId, reason);
      },
    );
    this.trackSettlement(task);
  }

  private requestApproval(
    threadId: RuntimeApprovalIdentity["threadId"],
    approval: Extract<
      RuntimeEventEnvelopeV16["event"],
      { readonly type: "approval.required" }
    >["approval"],
  ): void {
    const identity: RuntimeApprovalIdentity = {
      threadId,
      turnId: approval.turnId,
      approvalId: approval.id,
    };
    let request:
      | RuntimeClientRequest<typeof RUNTIME_SERVER_REQUEST_METHODS.approvalRequest>
      | undefined;
    try {
      const protocolVersion = this.protocolVersion;
      if (protocolVersion === undefined || protocolVersion === "1.0") {
        throw new RuntimeClientRequestCancelledError("当前协议不支持 Server Request");
      }
      const expiresAt = this.service.getPendingApprovalExpiresAt(identity);
      const usesInteractionMetadata =
        getRuntimeProtocolCapabilities(protocolVersion).serverRequestCapabilityNegotiation;
      const interactionExpiresAt = usesInteractionMetadata
        ? (() => {
            if (expiresAt === undefined) {
              throw new RuntimeClientRequestCancelledError(
                "Runtime Protocol 1.2 审批请求缺少绝对 expiresAt deadline",
              );
            }
            return expiresAt;
          })()
        : undefined;
      const params = usesInteractionMetadata
        ? {
            interactionId: interactionIdSchema.parse(randomUUID()),
            threadId,
            turnId: approval.turnId,
            expiresAt: interactionExpiresAt,
            sensitivity: "normal" as const,
            approval,
          }
        : {
            threadId,
            approval,
          };
      request = this.clientRequests.request(
        RUNTIME_SERVER_REQUEST_METHODS.approvalRequest,
        params,
        {
          key: approval.id,
          scopeId: this.service.runtimeInstanceId,
          eligibleResponderId: this.responderId,
          approvalId: approval.id,
          protocolVersion,
          ...(interactionExpiresAt === undefined ? {} : { expiresAt: interactionExpiresAt }),
        },
      );
    } catch {
      const task = Promise.resolve()
        .then(() =>
          this.service.failPendingApprovalInteraction(identity, CLIENT_APPROVAL_FAILURE_REASON),
        )
        .then(() => undefined);
      this.trackSettlement(task);
      return;
    }
    const task = request.result.then(
      async (result) => {
        const decision: RuntimeApprovalDecision =
          result.decision === "approve"
            ? { decision: "approve" }
            : {
                decision: "reject",
                ...(result.reason !== undefined ? { reason: result.reason } : {}),
              };
        try {
          this.service.resolvePendingApproval(identity, decision);
        } catch (error: unknown) {
          if (
            !(error instanceof RuntimeServiceError) ||
            error.rollCode !== RUNTIME_ERROR_CODES.approvalNotFound
          ) {
            await this.service.failPendingApprovalInteraction(
              identity,
              CLIENT_APPROVAL_FAILURE_REASON,
            );
          }
        }
      },
      async (error: unknown) => {
        if (this.closing && !this.transportFailed) {
          return;
        }
        if (error instanceof RuntimeClientRequestExpiredError) {
          await this.service.failPendingApprovalInteraction(identity, "审批请求已到期", {
            status: "expired",
            reason: "审批请求已到期",
          });
          return;
        }
        const reason =
          error instanceof RuntimeClientRequestCancelledError
            ? error.reason
            : CLIENT_APPROVAL_FAILURE_REASON;
        await this.service.failPendingApprovalInteraction(identity, reason);
      },
    );
    this.trackSettlement(task);
  }

  private setClientCapabilities(
    params: ReturnType<typeof clientCapabilitiesSetParamsSchema.parse>,
  ): RuntimeProtocolDispatchResult {
    if (
      this.protocolVersion === undefined ||
      !getRuntimeProtocolCapabilities(this.protocolVersion).serverRequestCapabilityNegotiation ||
      this.detachResponder === undefined
    ) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.capabilityUnavailable,
        "client.capabilities.set 仅可用于支持 capability negotiation 的 Runtime Protocol",
      );
    }
    const canonicalMethods = [...params.serverRequestMethods].sort();
    if (this.capabilityRevision !== undefined) {
      const isSameRevision = params.revision === this.capabilityRevision;
      const isSameMethods =
        canonicalMethods.length === this.capabilityMethods?.length &&
        canonicalMethods.every((method, index) => method === this.capabilityMethods?.[index]);
      if (isSameRevision && isSameMethods && this.capabilityResult !== undefined) {
        return { result: this.capabilityResult };
      }
      if (params.revision <= this.capabilityRevision) {
        throw new RuntimeServiceError(
          RUNTIME_ERROR_CODES.capabilityRevisionConflict,
          `Capability revision ${String(params.revision)} 与当前 revision ${String(
            this.capabilityRevision,
          )} 冲突`,
        );
      }
    }
    const result = projectClientCapabilitiesSetResult(params, this.protocolVersion);
    const reason = `Runtime 客户端已在 capability revision ${String(params.revision)} 撤销处理能力`;
    const internal = getRuntimeClientRequestCoordinatorInternal(this.clientRequests);
    const commit =
      internal.setServerRequestMethodsForAttachment(
        this.detachResponder,
        result.acceptedServerRequestMethods,
        reason,
      ) ??
      internal.setServerRequestMethodsForResponder(
        this.responderId,
        result.acceptedServerRequestMethods,
        reason,
      );
    if (commit === false) {
      throw new RuntimeServiceError(
        RUNTIME_ERROR_CODES.capabilityUnavailable,
        "Runtime 客户端 responder 已失效",
      );
    }
    this.service.setUserInputAvailable(
      result.acceptedServerRequestMethods.includes(RUNTIME_SERVER_REQUEST_METHODS.userInputRequest),
    );
    this.service.setClientUiAvailable(
      result.acceptedServerRequestMethods.includes(RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest),
    );
    this.capabilityRevision = params.revision;
    this.capabilityMethods = canonicalMethods;
    this.capabilityResult = result;
    return {
      result,
      afterResponse: (sent) => {
        if (sent) {
          commit();
        }
      },
    };
  }

  private async requestClientUi(
    input: RuntimeClientUiRequestInput,
  ): Promise<ClientUiRequestResult> {
    const protocolVersion = this.protocolVersion;
    if (
      this.closing ||
      !this.initialized ||
      protocolVersion === undefined ||
      !isRuntimeServerRequestMethodAvailable(
        protocolVersion,
        RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest,
      )
    ) {
      return {
        status: "unavailable",
        reason: "当前连接未协商支持 clientUi.request 的协议版本",
      };
    }
    if (input.signal.aborted) {
      return this.toClientUiUnavailableResult(input.signal.reason, "客户端界面请求已取消");
    }
    const key = `client-ui:${input.requestId}`;
    const params: ClientUiRequestParams = clientUiRequestParamsSchema.parse({
      interactionId: interactionIdSchema.parse(randomUUID()),
      threadId: input.threadId,
      turnId: input.turnId,
      expiresAt: input.expiresAt,
      sensitivity: "normal",
      ...input.operation,
    });
    let request: RuntimeClientRequest<typeof RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest>;
    try {
      request = this.clientRequests.request(
        RUNTIME_SERVER_REQUEST_METHODS.clientUiRequest,
        params,
        {
          key,
          scopeId: this.service.runtimeInstanceId,
          eligibleResponderId: this.responderId,
          protocolVersion,
          expiresAt: input.expiresAt,
        },
      );
    } catch (error: unknown) {
      return this.toClientUiUnavailableResult(error, "客户端无法接收界面请求");
    }
    const onAbort = (): void => {
      const abortReason =
        typeof input.signal.reason === "string" && input.signal.reason.length > 0
          ? input.signal.reason
          : "客户端界面请求已取消";
      this.clientRequests.cancel(key, abortReason);
    };
    input.signal.addEventListener("abort", onAbort, { once: true });
    if (input.signal.aborted) {
      onAbort();
    }
    try {
      return await request.result;
    } catch (error: unknown) {
      if (error instanceof RuntimeClientRequestExpiredError) {
        return { status: "unavailable", reason: "客户端界面请求已超时" };
      }
      if (error instanceof RuntimeClientRequestCancelledError) {
        return this.toClientUiUnavailableResult(error.reason, "客户端界面请求已取消");
      }
      return this.toClientUiUnavailableResult(error, "客户端未完成界面请求");
    } finally {
      input.signal.removeEventListener("abort", onAbort);
    }
  }

  private toClientUiUnavailableResult(cause: unknown, fallback: string): ClientUiRequestResult {
    const raw =
      typeof cause === "string" ? cause.trim() : cause instanceof Error ? cause.message.trim() : "";
    const reason = (raw.length > 0 ? raw : fallback).slice(0, 500);
    return clientUiUnavailableResultSchema.parse({
      status: "unavailable",
      reason,
    });
  }

  private trackSettlement(task: Promise<void>): void {
    this.settlementTasks.add(task);
    task.finally(() => this.settlementTasks.delete(task)).catch(() => undefined);
  }
}

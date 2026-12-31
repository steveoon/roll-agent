import { randomUUID } from "node:crypto";
import type { AgentSession, SessionAttachment, SessionEvent } from "@roll-agent/runtime";
import type { ChatThinkingDisplay } from "../../config/schema.ts";
import type { ThinkingLevel } from "../../llm/providers.ts";
import { formatDebugEvent } from "../utils/debug-format.ts";
import { log } from "../utils/output.ts";
import type { DiffDisplayMode } from "./diff-display.ts";
import {
  chatReducer,
  createInitialState,
  type ChatUiAction,
  type ChatUiState,
  type ConfirmDecision,
  type HistoryItem,
  type InitialStateOptions,
  type PendingUserInput,
} from "./state.ts";
import {
  terminalAgentOutcomeAfterEvent,
  type TerminalAgentOutcome,
  type TerminalAgentStatus,
  type TerminalAgentTurn,
} from "./terminal-agent-status.ts";

export interface ChatSessionSubmitAttachment extends SessionAttachment {
  readonly name: string;
}

export interface ChatSessionRunnerOptions {
  readonly terminalAgentStatus?: TerminalAgentStatus;
  readonly beforeSend?: (signal: AbortSignal) => Promise<void>;
  readonly model: string;
  readonly contextWindow: number | undefined;
  readonly initialHistory?: readonly HistoryItem[];
  readonly initialThinkingLevel?: ThinkingLevel;
  readonly initialThinkingDisplay?: ChatThinkingDisplay;
  readonly initialDiffDisplay?: DiffDisplayMode;
  readonly initialAutoApprove?: boolean;
  readonly onThinkingChange?: (level: ThinkingLevel) => void;
  /** Override delta batching window (ms) for deterministic tests. Default: 32 ms. */
  readonly streamFlushMs?: number;
}

type StreamDeltaEvent = Extract<SessionEvent, { type: "text-delta" | "reasoning-delta" }>;
type UserInputResult = Parameters<NonNullable<AgentSession["resolveUserInput"]>>[1];

interface PendingUserInputDecision {
  readonly requestId: PendingUserInput["requestId"];
  readonly resolve: (result: UserInputResult) => void;
}

const DEFAULT_STREAM_FLUSH_MS = 32;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Framework-agnostic chat session driver over `AgentSession` + `chatReducer`.
 * Keeps approval policy and execution strictly inside Runtime while exposing a
 * subscribe/getState contract for terminal UIs.
 */
export class ChatSessionRunner {
  private session: AgentSession;
  private state: ChatUiState;
  private readonly listeners = new Set<() => void>();
  private readonly terminalAgentStatus: TerminalAgentStatus | undefined;
  private readonly beforeSend: ((signal: AbortSignal) => Promise<void>) | undefined;
  private readonly onThinkingChange: ((level: ThinkingLevel) => void) | undefined;
  private readonly streamFlushMs: number;

  private decisionSetter: ((decision: ConfirmDecision) => void) | null = null;
  private userInputDecision: PendingUserInputDecision | null = null;
  private autoMode: boolean;
  private busy = false;
  private disposed = false;
  private preparation: AbortController | undefined;
  private confirmDeadlineMs: number | undefined;

  constructor(session: AgentSession, options: ChatSessionRunnerOptions) {
    this.session = session;
    this.terminalAgentStatus = options.terminalAgentStatus;
    this.beforeSend = options.beforeSend;
    this.onThinkingChange = options.onThinkingChange;
    this.streamFlushMs = options.streamFlushMs ?? DEFAULT_STREAM_FLUSH_MS;
    this.autoMode = options.initialAutoApprove === true;
    this.state = createInitialState(options.model, options.contextWindow, {
      ...(options.initialHistory ? { history: options.initialHistory } : {}),
      ...(options.initialThinkingLevel ? { thinkingLevel: options.initialThinkingLevel } : {}),
      ...(options.initialThinkingDisplay
        ? { thinkingDisplay: options.initialThinkingDisplay }
        : {}),
      ...(options.initialDiffDisplay ? { diffDisplay: options.initialDiffDisplay } : {}),
      autoApprove: this.autoMode,
    });
  }

  start(): void {
    this.disposed = false;
    this.session.setUserInputAvailable?.(true);
  }

  dispose(): void {
    this.disposed = true;
    this.preparation?.abort();
    this.preparation = undefined;
    this.decisionSetter?.({ approved: false });
    this.decisionSetter = null;
    this.confirmDeadlineMs = undefined;
    this.userInputDecision?.resolve({
      status: "cancelled",
      reason: "用户输入界面已关闭",
    });
    this.userInputDecision = null;
    this.session.setUserInputAvailable?.(false);
    this.listeners.clear();
  }

  getSession(): AgentSession {
    return this.session;
  }

  getState(): ChatUiState {
    return this.state;
  }

  getConfirmDeadlineMs(): number | undefined {
    return this.confirmDeadlineMs;
  }

  isBusy(): boolean {
    return this.busy;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private dispatch(action: ChatUiAction): void {
    const next = chatReducer(this.state, action);
    if (next !== this.state) {
      this.state = next;
      this.emit();
    }
  }

  replaceSession(
    nextSession: AgentSession,
    model: string,
    contextWindow: number | undefined,
    options?: InitialStateOptions,
  ): void {
    this.preparation?.abort();
    this.preparation = undefined;
    this.decisionSetter?.({ approved: false });
    this.decisionSetter = null;
    this.confirmDeadlineMs = undefined;
    this.userInputDecision?.resolve({
      status: "cancelled",
      reason: "已切换会话",
    });
    this.userInputDecision = null;
    this.session.setUserInputAvailable?.(false);

    this.session = nextSession;
    this.busy = false;
    if (options?.autoApprove !== undefined) {
      this.autoMode = options.autoApprove;
    }
    this.state = createInitialState(model, contextWindow, {
      thinkingLevel: options?.thinkingLevel ?? this.state.status.thinkingLevel,
      thinkingDisplay: options?.thinkingDisplay ?? this.state.thinkingDisplay,
      diffDisplay: options?.diffDisplay ?? this.state.diffDisplay,
      autoApprove: this.autoMode,
      ...(options?.history ? { history: options.history } : {}),
    });
    if (!this.disposed) {
      this.session.setUserInputAvailable?.(true);
    }
    this.emit();
  }

  submit(
    text: string,
    attachments?: readonly ChatSessionSubmitAttachment[],
    onPreparationCancelled?: () => void,
  ): void {
    if (this.busy || this.disposed) {
      return;
    }
    this.busy = true;
    const statusTurn = this.terminalAgentStatus?.beginTurn();
    this.dispatch({
      type: "submit-user",
      id: randomUUID(),
      text,
      ...(attachments !== undefined && attachments.length > 0
        ? { attachmentLabels: attachments.map((attachment) => attachment.name) }
        : {}),
    });

    const input =
      attachments !== undefined && attachments.length > 0
        ? {
            text,
            attachments: attachments.map((attachment) => ({
              data: attachment.data,
              mediaType: attachment.mediaType,
            })),
          }
        : text;

    if (!this.beforeSend) {
      this.drive(this.session.send(input), statusTurn).catch(() => undefined);
      return;
    }

    const preparation = new AbortController();
    this.preparation = preparation;
    const beforeSend = this.beforeSend;
    const activeSession = this.session;

    const preparedTurn = async function* (runner: ChatSessionRunner): AsyncIterable<SessionEvent> {
      try {
        await beforeSend(preparation.signal);
        preparation.signal.throwIfAborted();
      } catch (error) {
        onPreparationCancelled?.();
        throw error;
      } finally {
        if (runner.preparation === preparation) {
          runner.preparation = undefined;
        }
      }
      yield* activeSession.send(input);
    };

    this.drive(preparedTurn(this), statusTurn, preparation.signal).catch(() => undefined);
  }

  compact(): void {
    if (this.busy || this.disposed) {
      return;
    }
    this.busy = true;
    this.dispatch({ type: "start-compaction" });
    this.drive(this.session.compact("manual"), this.terminalAgentStatus?.beginTurn()).catch(
      () => undefined,
    );
  }

  cancel(): void {
    if (!this.busy) {
      return;
    }
    if (this.preparation) {
      this.preparation.abort();
      this.dispatch({ type: "cancel-requested" });
      return;
    }
    if (this.session.cancel()) {
      this.decisionSetter?.({ approved: false });
      this.dispatch({ type: "cancel-requested" });
    }
  }

  resolveConfirm(decision: ConfirmDecision): void {
    this.decisionSetter?.(decision);
  }

  resolveUserInput(requestId: PendingUserInput["requestId"], result: UserInputResult): void {
    if (this.userInputDecision?.requestId === requestId) {
      this.userInputDecision.resolve(result);
    }
  }

  setDraft(value: string): void {
    this.dispatch({ type: "set-draft", value });
  }

  setThinking(level: ThinkingLevel): void {
    try {
      this.onThinkingChange?.(level);
      this.dispatch({ type: "set-thinking", level });
    } catch (error) {
      this.dispatch({
        type: "commit-history",
        item: {
          kind: "notice",
          id: randomUUID(),
          text: errorMessage(error),
        },
      });
    }
  }

  setModel(model: string, contextWindow: number | undefined, thinkingLevel?: ThinkingLevel): void {
    this.dispatch({ type: "set-model", model, contextWindow });
    if (thinkingLevel !== undefined) {
      this.dispatch({ type: "set-thinking", level: thinkingLevel });
    }
  }

  setThinkingDisplay(value: ChatThinkingDisplay): void {
    this.dispatch({ type: "set-thinking-display", value });
  }

  setDiffDisplay(value: DiffDisplayMode): void {
    this.dispatch({ type: "set-diff-display", value });
  }

  setAutoMode(value: boolean): void {
    this.autoMode = value;
    this.dispatch({ type: "set-auto", value });
    if (value) {
      this.decisionSetter?.({ approved: true });
    }
  }

  toggleAutoMode(): void {
    this.setAutoMode(!this.autoMode);
  }

  commitHistory(item: HistoryItem): void {
    this.dispatch({ type: "commit-history", item });
  }

  private async drive(
    iterable: AsyncIterable<SessionEvent>,
    statusTurn: TerminalAgentTurn | undefined,
    preparationSignal?: AbortSignal,
  ): Promise<void> {
    const activeSession = this.session;
    let outcome: TerminalAgentOutcome = "completed";
    let pendingDelta: StreamDeltaEvent | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;

    const flushPending = (): void => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (pendingDelta !== undefined) {
        const event = pendingDelta;
        pendingDelta = undefined;
        this.dispatch({ type: "session-event", id: randomUUID(), at: Date.now(), event });
      }
    };

    const bufferDelta = (event: StreamDeltaEvent): void => {
      if (pendingDelta === undefined) {
        pendingDelta = event;
      } else if (pendingDelta.type === "text-delta" && event.type === "text-delta") {
        pendingDelta = { type: "text-delta", delta: pendingDelta.delta + event.delta };
      } else if (
        pendingDelta.type === "reasoning-delta" &&
        event.type === "reasoning-delta" &&
        pendingDelta.reasoningId === event.reasoningId
      ) {
        pendingDelta = {
          type: "reasoning-delta",
          reasoningId: event.reasoningId,
          delta: pendingDelta.delta + event.delta,
        };
      } else {
        flushPending();
        pendingDelta = event;
      }
      if (this.streamFlushMs <= 0) {
        flushPending();
        return;
      }
      if (flushTimer === undefined) {
        flushTimer = setTimeout(flushPending, this.streamFlushMs);
      }
    };

    try {
      for await (const event of iterable) {
        if (this.session !== activeSession) {
          break;
        }
        outcome = terminalAgentOutcomeAfterEvent(outcome, event);
        if (event.type === "debug") {
          log.debug(formatDebugEvent(event));
          continue;
        }
        if (event.type === "text-delta" || event.type === "reasoning-delta") {
          bufferDelta(event);
          continue;
        }
        flushPending();

        if (event.type === "confirmation-required") {
          const deadlineMs =
            event.expiresAt === undefined ? undefined : Date.parse(event.expiresAt);
          if (deadlineMs !== undefined && !Number.isFinite(deadlineMs)) {
            activeSession.reject(event.approvalId, "审批请求截止时间无效");
            continue;
          }
          if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
            activeSession.reject(event.approvalId, "审批请求已超时");
            continue;
          }
          if (this.autoMode) {
            activeSession.approve(event.approvalId);
            continue;
          }

          let expired = false;
          this.confirmDeadlineMs = deadlineMs;
          const decisionPromise = new Promise<ConfirmDecision>((resolve) => {
            let settled = false;
            let expiryTimer: ReturnType<typeof setTimeout> | undefined;
            const settle = (decision: ConfirmDecision): void => {
              if (settled) return;
              settled = true;
              expired = deadlineMs !== undefined && Date.now() >= deadlineMs;
              if (expiryTimer !== undefined) clearTimeout(expiryTimer);
              if (this.decisionSetter === settle) {
                this.decisionSetter = null;
                this.confirmDeadlineMs = undefined;
              }
              resolve(expired ? { approved: false } : decision);
            };
            const scheduleExpiry = (): void => {
              if (deadlineMs === undefined) return;
              const remainingMs = deadlineMs - Date.now();
              if (remainingMs <= 0) {
                settle({ approved: false });
              } else {
                expiryTimer = setTimeout(scheduleExpiry, Math.min(remainingMs + 1, 2_147_483_647));
              }
            };
            this.decisionSetter = settle;
            scheduleExpiry();
          });

          if (!expired) {
            this.dispatch({ type: "session-event", id: randomUUID(), at: Date.now(), event });
            statusTurn?.wait("permission");
          }
          const decision = await decisionPromise;
          statusTurn?.resume();
          if (expired || (deadlineMs !== undefined && Date.now() >= deadlineMs)) {
            activeSession.reject(event.approvalId, "审批请求已超时");
          } else if (decision.approved) {
            activeSession.approve(event.approvalId, decision.scope);
          } else {
            activeSession.reject(event.approvalId, "用户取消");
          }
          this.dispatch({ type: "confirm-resolved" });
          continue;
        }

        if (event.type === "user-input-required") {
          this.dispatch({ type: "session-event", id: randomUUID(), at: Date.now(), event });
          const result = await new Promise<UserInputResult>((resolve) => {
            let settled = false;
            const expiresAt = Date.parse(event.expiresAt);
            const remainingMs = Number.isFinite(expiresAt)
              ? Math.max(0, expiresAt - Date.now())
              : 0;
            const expiryTimer = setTimeout(() => {
              settle({ status: "cancelled", reason: "用户输入请求已超时" });
            }, remainingMs);
            const settle = (candidate: UserInputResult): void => {
              if (settled) return;
              settled = true;
              clearTimeout(expiryTimer);
              resolve(candidate);
            };
            this.userInputDecision = {
              requestId: event.requestId,
              resolve: settle,
            };
            if (remainingMs > 0) {
              statusTurn?.wait("question");
            }
          });
          statusTurn?.resume();
          if (this.userInputDecision?.requestId === event.requestId) {
            this.userInputDecision = null;
          }
          if (result.status === "submitted") {
            activeSession.resolveUserInput?.(event.requestId, result);
          } else {
            activeSession.cancelUserInput?.(event.requestId, result.reason);
          }
          this.dispatch({ type: "user-input-resolved", requestId: event.requestId });
          continue;
        }

        this.dispatch({ type: "session-event", id: randomUUID(), at: Date.now(), event });
      }
    } catch (error) {
      outcome = preparationSignal?.aborted === true ? "cancelled" : "failed";
      flushPending();
      if (this.session === activeSession) {
        this.dispatch({
          type: "session-event",
          id: randomUUID(),
          at: Date.now(),
          event: { type: "error", stage: "execute", message: errorMessage(error) },
        });
      }
    } finally {
      flushPending();
      if (this.session === activeSession) {
        this.busy = false;
        this.dispatch({ type: "turn-end" });
      }
      statusTurn?.finish(outcome);
    }
  }
}

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { resolveLLMCall } from "../../packages/core/src/llm/providers.ts";
import {
  AgentSession,
  ThreadStore,
  compactMessages,
  findTurnBoundaries,
  type AgentSessionOptions,
} from "../../packages/runtime/src/index.ts";
import { estimatePreparedRequest } from "../../packages/runtime/src/engine/request-budget.ts";
import { TIGHT_WINDOW_FIXTURES, selectMultiGenFixtures } from "./fixtures/index.ts";
import { PROBE_SCORING_HELPERS_SOURCE, probesForFixture } from "./probes.ts";
import { checkComparability, renderAuditMarkdown, renderReportMarkdown } from "./reporting.ts";
import {
  EVAL_PROFILES,
  EVAL_TRACKS,
  type BenchmarkRunOutput,
  type ComparabilityFingerprint,
  type ComparabilityReport,
  type EvalCompactionSettings,
  type EvalModel,
  type EvalModelMessage,
  type EvalProfile,
  type EvalRunnerOptions,
  type EvalTrack,
  type MultiGenFixture,
  type RecordedModelCall,
  type TightWindowCase,
  type TokenUsageSnapshot,
  type TrackACaseResult,
  type TrackBFixtureResult,
  type TrackBGenerationResult,
  type TrackCProbeRun,
  type TrackCProbeSummary,
} from "./types.ts";

type DoGenerateParams = Parameters<EvalModel["doGenerate"]>[0];
type DoStreamParams = Parameters<EvalModel["doStream"]>[0];
type StreamPart =
  Awaited<ReturnType<EvalModel["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const REPO_OUTPUTS_ROOT = resolve(import.meta.dirname, "../..", "outputs");

interface InstrumentedModelHandle {
  readonly model: EvalModel;
  readonly calls: RecordedModelCall[];
  readonly deliveredTranscriptOutputs: readonly string[];
  clear: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Exact identifier-boundary check so e.g. `g1` never prefix-matches `g10`/`g12`. */
export function containsMarker(text: string, marker: string): boolean {
  const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(marker)}(?![A-Za-z0-9_-])`, "u");
  return pattern.test(text);
}

function normalizeMessagesForHash(messages: readonly EvalModelMessage[]): unknown[] {
  return messages.map((message) => ({
    role: message.role,
    content: message.content,
  }));
}

function hashMessages(messages: readonly EvalModelMessage[]): string {
  return sha256(normalizeMessagesForHash(messages));
}

function extractUsageSnapshot(sdkInputEstimate: number, usage: unknown): TokenUsageSnapshot {
  if (!isRecord(usage)) {
    return { sdkInputEstimate };
  }
  const inputTokens = isRecord(usage.inputTokens) ? toNumber(usage.inputTokens.total) : undefined;
  const outputObj = isRecord(usage.outputTokens) ? usage.outputTokens : undefined;
  const outputTokens = outputObj ? toNumber(outputObj.total) : undefined;
  const textOutputTokens = outputObj ? toNumber(outputObj.text) : undefined;
  const reasoningOutputTokens = outputObj ? toNumber(outputObj.reasoning) : undefined;
  return {
    sdkInputEstimate,
    ...(inputTokens === undefined ? {} : { providerInputTokens: inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(textOutputTokens === undefined ? {} : { textOutputTokens }),
    ...(reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens }),
  };
}

function extractFinishReason(reason: unknown): string {
  if (typeof reason === "string") return reason;
  if (isRecord(reason) && typeof reason.unified === "string") return reason.unified;
  return "unknown";
}

function readCheckpointSummary(checkpoint: ReturnType<ThreadStore["getLatestCheckpoint"]>): string {
  return checkpoint !== undefined && "taskSummary" in checkpoint ? checkpoint.taskSummary : "";
}

function serializeDeliveredToolOutput(output: unknown): string {
  if (!isRecord(output)) return String(output ?? "");
  if (
    (output.type === "text" || output.type === "error-text") &&
    typeof output.value === "string"
  ) {
    return output.value;
  }
  if ((output.type === "json" || output.type === "error-json") && "value" in output) {
    return JSON.stringify(output.value);
  }
  return JSON.stringify(output);
}

export function instrumentModel(
  baseModel: EvalModel,
  options: {
    readonly contextWindow: number;
    readonly temperature?: number;
  },
): InstrumentedModelHandle {
  const calls: RecordedModelCall[] = [];
  const transcriptCallIds = new Set<string>();
  const deliveredByCallId = new Map<string, string>();

  const captureDeliveredTranscriptResults = (prompt: DoStreamParams["prompt"]): void => {
    for (const message of prompt) {
      if (message.role !== "tool") continue;
      for (const part of message.content) {
        if (
          part.type === "tool-result" &&
          part.toolName === "roll__transcript" &&
          transcriptCallIds.has(part.toolCallId) &&
          !deliveredByCallId.has(part.toolCallId)
        ) {
          deliveredByCallId.set(part.toolCallId, serializeDeliveredToolOutput(part.output));
        }
      }
    }
  };

  const wrapped: EvalModel = {
    specificationVersion: baseModel.specificationVersion,
    provider: baseModel.provider,
    modelId: baseModel.modelId,
    supportedUrls: baseModel.supportedUrls,
    async doGenerate(params: DoGenerateParams) {
      const effectiveParams: DoGenerateParams =
        options.temperature === undefined
          ? params
          : { ...params, temperature: options.temperature };
      const sdkInputEstimate = estimatePreparedRequest(
        effectiveParams,
        {
          provider: baseModel.provider,
          model: baseModel.modelId,
          window: options.contextWindow,
        },
        0,
      ).rawInputEstimate;
      const started = performance.now();
      let result: Awaited<ReturnType<EvalModel["doGenerate"]>>;
      try {
        result = await baseModel.doGenerate(effectiveParams);
      } catch (error) {
        calls.push({
          kind: "generate",
          completed: false,
          durationMs: performance.now() - started,
          finishReason: `error:${error instanceof Error ? error.message : String(error)}`,
          usage: { sdkInputEstimate },
          toolCalls: [],
        });
        throw error;
      }
      const durationMs = performance.now() - started;
      const toolCalls: string[] = [];
      for (const item of result.content) {
        if (item.type === "tool-call") {
          toolCalls.push(item.toolName);
        }
      }
      calls.push({
        kind: "generate",
        completed: true,
        durationMs,
        finishReason: extractFinishReason(result.finishReason),
        usage: extractUsageSnapshot(sdkInputEstimate, result.usage),
        toolCalls,
      });
      return result;
    },
    async doStream(params: DoStreamParams) {
      const effectiveParams: DoStreamParams =
        options.temperature === undefined
          ? params
          : { ...params, temperature: options.temperature };
      // Capture the exact post-redaction / post-chunking roll__transcript tool-results
      // actually delivered into the model's prompt on subsequent turns.
      captureDeliveredTranscriptResults(effectiveParams.prompt);

      const sdkInputEstimate = estimatePreparedRequest(
        effectiveParams,
        {
          provider: baseModel.provider,
          model: baseModel.modelId,
          window: options.contextWindow,
        },
        0,
      ).rawInputEstimate;
      const started = performance.now();
      let result: Awaited<ReturnType<EvalModel["doStream"]>>;
      try {
        result = await baseModel.doStream(effectiveParams);
      } catch (error) {
        calls.push({
          kind: "stream",
          completed: false,
          durationMs: performance.now() - started,
          finishReason: `error:${error instanceof Error ? error.message : String(error)}`,
          usage: { sdkInputEstimate },
          toolCalls: [],
        });
        throw error;
      }

      const toolCalls: string[] = [];
      let finishReason = "unknown";
      let sawFinish = false;
      let usageSnapshot: TokenUsageSnapshot = { sdkInputEstimate };
      let recorded = false;
      const recordOnce = (completed: boolean, overrideFinishReason?: string) => {
        if (recorded) return;
        recorded = true;
        calls.push({
          kind: "stream",
          completed,
          durationMs: performance.now() - started,
          finishReason: overrideFinishReason ?? finishReason,
          usage: usageSnapshot,
          toolCalls,
        });
      };

      const sourceReader = result.stream.getReader();
      const observedStream = new ReadableStream<StreamPart>({
        async pull(controller) {
          try {
            const next = await sourceReader.read();
            if (next.done) {
              recordOnce(sawFinish);
              controller.close();
              return;
            }
            const chunk = next.value;
            if (chunk.type === "tool-call") {
              toolCalls.push(chunk.toolName);
              if (chunk.toolName === "roll__transcript") {
                transcriptCallIds.add(chunk.toolCallId);
              }
            } else if (chunk.type === "finish") {
              sawFinish = true;
              finishReason = extractFinishReason(chunk.finishReason);
              usageSnapshot = extractUsageSnapshot(sdkInputEstimate, chunk.usage);
            }
            controller.enqueue(chunk);
          } catch (error) {
            recordOnce(false, `error:${error instanceof Error ? error.message : String(error)}`);
            controller.error(error);
          }
        },
        async cancel(reason) {
          recordOnce(false, "cancelled");
          await sourceReader.cancel(reason);
        },
      });

      return {
        ...result,
        stream: observedStream,
      };
    },
  };

  return {
    model: wrapped,
    calls,
    get deliveredTranscriptOutputs() {
      return [...deliveredByCallId.values()];
    },
    clear: () => {
      calls.length = 0;
      transcriptCallIds.clear();
      deliveredByCallId.clear();
    },
  };
}

function createPersistedSession(
  store: ThreadStore,
  id: string,
  options: Omit<AgentSessionOptions, "id" | "initialMessages" | "initialCheckpoint">,
): AgentSession {
  const state = store.loadSessionState(id);
  return new AgentSession({
    ...options,
    id,
    initialMessages: state.messages,
    ...(state.checkpoint === undefined ? {} : { initialCheckpoint: state.checkpoint }),
    onAcceptInput: (inputId, message) => store.acceptTurnInput(id, inputId, message),
    onPersist: (messages, appendOptions) => store.appendMessages(id, messages, appendOptions),
    onReplace: (messages) => store.replaceMessages(id, messages),
    onToolExecution: (record) => store.appendToolExecution(id, record),
    listToolExecutions: (readOptions) => store.listToolExecutions(id, readOptions),
    getToolExecution: (executionId) => store.getToolExecution(id, executionId),
    listTranscriptMessages: (readOptions) => store.listTranscriptMessages(id, readOptions),
    commitCompaction: (input) => store.commitCompaction(id, input),
    readTranscriptHistory: (headId, request) => store.readTranscriptHistory(id, headId, request),
    readCheckpointTranscript: (readOptions) => store.readCheckpointTranscript(id, readOptions),
  });
}

async function collectEvents<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

function canonicalizeTargetPath(targetPath: string): string {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    return realpathSync(abs);
  }
  const missingSegments: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(basename(cursor));
    cursor = parent;
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return join(realBase, ...missingSegments);
}

export function assertPrivateThreadSafety(options: {
  readonly provider: string;
  readonly baseUrl?: string;
  readonly outputDir: string;
  readonly outputsRoot?: string;
}): void {
  const effectiveUrl =
    options.baseUrl ?? (options.provider === "lmstudio" ? "http://127.0.0.1:1234/v1" : undefined);
  const allowedLocal =
    options.provider === "mock-eval" || (effectiveUrl !== undefined && isLoopbackUrl(effectiveUrl));
  if (!allowedLocal) {
    throw new Error(
      `Privacy guard: --thread-dir requires a loopback model endpoint (127.0.0.1 / localhost / [::1]); refusing provider="${options.provider}" baseUrl="${options.baseUrl ?? "(default cloud)"}"`,
    );
  }

  // Always anchor ignored outputs/ root to the repository root rather than process.cwd().
  const allowedRoot = canonicalizeTargetPath(options.outputsRoot ?? REPO_OUTPUTS_ROOT);
  const resolvedOut = canonicalizeTargetPath(options.outputDir);
  const rel = relative(allowedRoot, resolvedOut);
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(
      `Privacy guard: --thread-dir output directory must stay strictly inside repository ignored "${allowedRoot}"; got "${resolvedOut}"`,
    );
  }
}

async function runTightWindowCase(
  testCase: TightWindowCase,
  options: EvalRunnerOptions,
): Promise<TrackACaseResult> {
  const effectiveOutputBudget = Math.min(
    testCase.maxOutputTokens,
    Math.max(1, Math.floor(testCase.contextWindow / 4)),
  );
  const directory = mkdtempSync(join(tmpdir(), "roll-eval-track-a-"));
  const store = new ThreadStore(directory);
  const id = store.createThread();
  store.appendMessages(id, [...testCase.messages]);

  const handle = instrumentModel(options.model, {
    contextWindow: testCase.contextWindow,
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
  });

  const compaction: EvalCompactionSettings = {
    enabled: true,
    strategy: "summarize",
    threshold: 0.75,
    keepRecentTurns: 4,
    keepRecentTokens: 32_000,
    maxOutputTokens: testCase.maxOutputTokens,
    timeoutMs: options.timeoutMs,
  };

  const session = createPersistedSession(store, id, {
    model: handle.model,
    sources: [],
    maxSteps: 1,
    contextWindow: testCase.contextWindow,
    compaction,
  });

  try {
    const events = await collectEvents(session.send(testCase.followUpUserMessage));
    const budgetState = session.getRequestBudgetState();
    const compactedEvent = events.findLast(
      (event): event is Extract<typeof event, { readonly type: "context-compacted" }> =>
        event.type === "context-compacted" && event.removed > 0,
    );
    const errorEvent = events.find(
      (event): event is Extract<typeof event, { readonly type: "error" }> => event.type === "error",
    );
    const generateCalls = handle.calls.filter((call) => call.kind === "generate");
    const streamCalls = handle.calls.filter((call) => call.kind === "stream");
    const summaryCall = generateCalls.at(-1);
    const latestCheckpoint = store.getLatestCheckpoint(id);
    const summaryChars = readCheckpointSummary(latestCheckpoint).length;
    const summaryCommitted =
      compactedEvent !== undefined && compactedEvent.removed > 0 && summaryChars > 0;

    // Authoritative Runtime request-budget measurements (never contaminated by assistant reply).
    const preCompactMainEstimate =
      budgetState.comparison?.before.rawInputEstimate ?? budgetState.last?.rawInputEstimate;
    const postCompactMainEstimate =
      budgetState.comparison?.after?.rawInputEstimate ??
      streamCalls[0]?.usage.sdkInputEstimate ??
      budgetState.last?.rawInputEstimate;
    const mainInputCeiling =
      budgetState.comparison?.after?.availableInputCeiling ??
      budgetState.comparison?.before.availableInputCeiling ??
      budgetState.last?.availableInputCeiling;
    const savedTokens = budgetState.comparison?.savedTokens;

    // Distinguish dispatched vs cleanly completed (a doStream entry error still dispatched).
    const mainTurnDispatched = budgetState.providerCalls > 0 || streamCalls.length > 0;
    const mainTurnCompleted = streamCalls.some(
      (call) => call.completed && call.finishReason === "stop",
    );
    const isBudgetUnrecoverable =
      errorEvent !== undefined && /budget|context|window|unrecoverable/iu.test(errorEvent.message);
    const outcome =
      mainTurnCompleted && errorEvent === undefined
        ? "continued"
        : isBudgetUnrecoverable
          ? "budget_unrecoverable"
          : "error";

    return {
      caseId: testCase.id,
      label: testCase.label,
      mode: "session-end-to-end",
      contextWindow: testCase.contextWindow,
      configuredMaxOutputTokens: testCase.maxOutputTokens,
      effectiveOutputBudget,
      summaryDispatched: summaryCall !== undefined,
      summaryCommitted,
      summaryFinishReason: summaryCall?.finishReason ?? "not_called",
      summaryChars,
      ...(summaryCall === undefined ? {} : { summaryUsage: summaryCall.usage }),
      ...(summaryCall === undefined ? {} : { summaryDurationMs: summaryCall.durationMs }),
      removedMessages: compactedEvent?.removed ?? 0,
      ...(preCompactMainEstimate === undefined ? {} : { preCompactMainEstimate }),
      ...(postCompactMainEstimate === undefined ? {} : { postCompactMainEstimate }),
      ...(savedTokens === undefined ? {} : { savedTokens }),
      ...(mainInputCeiling === undefined ? {} : { mainInputCeiling }),
      mainTurnDispatched,
      mainFinishReasons: streamCalls.map((call) => call.finishReason),
      outcome,
      ...(errorEvent === undefined ? {} : { errorMessage: errorEvent.message }),
    };
  } catch (error) {
    return {
      caseId: testCase.id,
      label: testCase.label,
      mode: "session-end-to-end",
      contextWindow: testCase.contextWindow,
      configuredMaxOutputTokens: testCase.maxOutputTokens,
      effectiveOutputBudget,
      summaryDispatched: handle.calls.some((call) => call.kind === "generate"),
      summaryCommitted: false,
      summaryFinishReason: "error",
      summaryChars: 0,
      removedMessages: 0,
      mainTurnDispatched: handle.calls.some((call) => call.kind === "stream"),
      outcome: "error",
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await session.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function runPrivateThreadStress(
  threadDir: string,
  threadId: string,
  options: EvalRunnerOptions,
): Promise<{ readonly caseResult: TrackACaseResult; readonly inputHash?: string }> {
  assertPrivateThreadSafety({
    provider: options.provider,
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    outputDir: options.outputDir,
  });

  const effectiveOutputBudget = Math.min(
    options.maxOutputTokens,
    Math.max(1, Math.floor(options.contextWindow / 4)),
  );
  // Use ThreadStore's native readOnly mode (PRAGMA query_only = ON) so live WAL databases
  // are read atomically without fragile manual file-by-file copying or temp file leaks.
  let store: ThreadStore | undefined;
  let inputHash: string | undefined;
  try {
    store = new ThreadStore(threadDir, { readOnly: true });
    const state = store.loadSessionState(threadId);
    const previousSummary = readCheckpointSummary(state.checkpoint);
    inputHash = sha256({
      messages: normalizeMessagesForHash(state.messages),
      previousSummary,
    });

    if (state.messages.length < 2) {
      return {
        inputHash,
        caseResult: {
          caseId: "private-thread-stress",
          label: `Private ThreadStore compaction-only (${basename(threadDir)} / ${threadId.slice(0, 8)})`,
          mode: "compaction-only",
          contextWindow: options.contextWindow,
          configuredMaxOutputTokens: options.maxOutputTokens,
          effectiveOutputBudget,
          summaryDispatched: false,
          summaryCommitted: false,
          summaryFinishReason: "skipped_insufficient_messages",
          summaryChars: 0,
          removedMessages: 0,
          mainTurnDispatched: false,
          outcome: "error",
          errorMessage: "fewer than 2 active messages found for threadId",
        },
      };
    }

    const handle = instrumentModel(options.model, {
      contextWindow: options.contextWindow,
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    });
    const result = await compactMessages({
      messages: state.messages,
      model: handle.model,
      strategy: "summarize",
      keepRecentTurns: 1,
      keepRecentTokens: 1,
      maxOutputTokens: options.maxOutputTokens,
      contextWindow: options.contextWindow,
      timeoutMs: options.timeoutMs,
      ...(previousSummary.length === 0 ? {} : { previousSummary }),
    });
    const summaryCall = handle.calls.at(-1);
    const summaryChars = result.summary?.length ?? 0;
    const summaryCommitted =
      summaryCall?.finishReason === "stop" && result.removed > 0 && summaryChars > 0;

    return {
      inputHash,
      caseResult: {
        caseId: "private-thread-stress",
        label: `Private ThreadStore compaction-only (${basename(threadDir)} / ${threadId.slice(0, 8)})`,
        mode: "compaction-only",
        contextWindow: options.contextWindow,
        configuredMaxOutputTokens: options.maxOutputTokens,
        effectiveOutputBudget,
        summaryDispatched: summaryCall !== undefined,
        summaryCommitted,
        summaryFinishReason: summaryCall?.finishReason ?? "not_called",
        summaryChars,
        ...(summaryCall === undefined ? {} : { summaryUsage: summaryCall.usage }),
        ...(summaryCall === undefined ? {} : { summaryDurationMs: summaryCall.durationMs }),
        removedMessages: result.removed,
        // Compaction-only path does not dispatch a main turn; never fabricate mainTurnDispatched=true.
        mainTurnDispatched: false,
        outcome: summaryCommitted ? "compacted_only" : "error",
      },
    };
  } catch (error) {
    return {
      ...(inputHash === undefined ? {} : { inputHash }),
      caseResult: {
        caseId: "private-thread-stress",
        label: `Private ThreadStore compaction-only (${basename(threadDir)} / ${threadId.slice(0, 8)})`,
        mode: "compaction-only",
        contextWindow: options.contextWindow,
        configuredMaxOutputTokens: options.maxOutputTokens,
        effectiveOutputBudget,
        summaryDispatched: false,
        summaryCommitted: false,
        summaryFinishReason: "error",
        summaryChars: 0,
        removedMessages: 0,
        mainTurnDispatched: false,
        outcome: "error",
        errorMessage: error instanceof Error ? error.message : String(error),
      },
    };
  } finally {
    store?.close();
  }
}

interface BuiltFixtureState {
  readonly fixture: MultiGenFixture;
  readonly storeDir: string;
  readonly threadId: string;
  readonly finalCommitted: boolean;
  readonly keptMessagesHash: string;
  readonly expectedKeptMessagesHash: string;
  readonly keptMessagesMatched: boolean;
  readonly actualKeptMessageCount: number;
  readonly trackBResult: TrackBFixtureResult;
}

async function runMultiGenFixture(
  fixture: MultiGenFixture,
  options: EvalRunnerOptions,
): Promise<BuiltFixtureState> {
  const storeDir = mkdtempSync(join(tmpdir(), `roll-eval-${fixture.id}-`));
  const store = new ThreadStore(storeDir);
  const threadId = store.createThread();
  const generations: TrackBGenerationResult[] = [];
  let previousChars = 0;
  let keptMessagesHash = "";
  let actualKeptMessageCount = 0;
  let hasPersistedCheckpoint = false;
  const expectedKeptMessagesHash = hashMessages(fixture.keptMessages);

  try {
    const firstStage = fixture.stages[0];
    if (firstStage !== undefined) {
      store.appendMessages(threadId, [...firstStage.messages]);
    }

    for (let index = 0; index < fixture.stages.length; index += 1) {
      const stageBeingCompacted = fixture.stages[index]!;
      const nextMessages =
        index + 1 < fixture.stages.length
          ? fixture.stages[index + 1]!.messages
          : fixture.keptMessages;
      store.appendMessages(threadId, [...nextMessages]);

      const keepTurns = Math.max(1, findTurnBoundaries(nextMessages).length);
      const handle = instrumentModel(options.model, {
        contextWindow: options.contextWindow,
        ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      });

      const session = createPersistedSession(store, threadId, {
        model: handle.model,
        sources: [],
        maxSteps: 1,
        contextWindow: options.contextWindow,
        compaction: {
          enabled: true,
          strategy: "summarize",
          threshold: 0.75,
          keepRecentTurns: keepTurns,
          keepRecentTokens: 1,
          maxOutputTokens: options.maxOutputTokens,
          timeoutMs: options.timeoutMs,
        },
      });

      const started = performance.now();
      let removedMessages = 0;
      let finishReason = "not_called";
      let committed = false;
      try {
        const events = await collectEvents(session.compact());
        const compactedEvent = events.findLast(
          (event): event is Extract<typeof event, { readonly type: "context-compacted" }> =>
            event.type === "context-compacted" && event.removed > 0,
        );
        removedMessages = compactedEvent?.removed ?? 0;
        const call = handle.calls.at(-1);
        finishReason = call?.finishReason ?? "not_called";
        const latestAfter = store.getLatestCheckpoint(threadId);
        committed =
          compactedEvent !== undefined &&
          compactedEvent.removed > 0 &&
          readCheckpointSummary(latestAfter).length > 0;
      } catch (error) {
        finishReason = `error:${error instanceof Error ? error.message : String(error)}`;
      } finally {
        await session.close();
      }

      const durationMs = performance.now() - started;
      const checkpoint = store.getLatestCheckpoint(threadId);
      const summaryText = committed ? readCheckpointSummary(checkpoint) : "";
      const summaryChars = summaryText.length;

      const cumulativeObsolete = fixture.stages
        .slice(0, index + 1)
        .flatMap((stage) => stage.obsoleteMarkers ?? []);
      const obsoletePresent = committed
        ? cumulativeObsolete.filter((marker) => containsMarker(summaryText, marker))
        : [];
      const anchorHits = committed
        ? fixture.factAnchors
            .filter((anchor) => anchor.pattern.test(summaryText))
            .map((anchor) => anchor.id)
        : [];
      const shrunkFromPrevious =
        committed && previousChars > 0 && summaryChars > 0 && summaryChars < previousChars;
      if (committed && summaryChars > 0) previousChars = summaryChars;

      const summaryCall = handle.calls.at(-1);
      generations.push({
        generation: stageBeingCompacted.generation,
        label: stageBeingCompacted.label,
        committed,
        removedMessages,
        finishReason,
        summaryChars,
        summaryText,
        ...(summaryCall === undefined ? {} : { usage: summaryCall.usage }),
        durationMs,
        obsoletePresent,
        obsoleteTotal: cumulativeObsolete.length,
        anchorHits,
        anchorTotal: fixture.factAnchors.length,
        shrunkFromPrevious,
      });
    }

    const finalState = store.loadSessionState(threadId);
    actualKeptMessageCount = finalState.messages.length;
    keptMessagesHash = hashMessages(finalState.messages);
    hasPersistedCheckpoint =
      finalState.checkpoint !== undefined &&
      readCheckpointSummary(finalState.checkpoint).length > 0;
  } finally {
    store.close();
  }

  const finalGen = generations.at(-1);
  const stopCount = generations.filter((gen) => gen.finishReason === "stop").length;
  const committedCount = generations.filter((gen) => gen.committed).length;
  const finalCommitted = finalGen?.committed === true && hasPersistedCheckpoint;
  const keptMessagesMatched = keptMessagesHash === expectedKeptMessagesHash;
  const peakSummaryChars = generations.reduce((max, gen) => Math.max(max, gen.summaryChars), 0);
  const finalSummaryChars = finalCommitted ? (finalGen?.summaryChars ?? 0) : 0;
  const shrinkCount = generations.filter((gen) => gen.shrunkFromPrevious).length;
  const finalObsoleteDropRate = !finalCommitted
    ? undefined
    : finalGen.obsoleteTotal === 0
      ? 1
      : (finalGen.obsoleteTotal - finalGen.obsoletePresent.length) / finalGen.obsoleteTotal;
  const finalAnchorHitRate = !finalCommitted
    ? undefined
    : finalGen.anchorTotal === 0
      ? 1
      : finalGen.anchorHits.length / finalGen.anchorTotal;

  return {
    fixture,
    storeDir,
    threadId,
    finalCommitted,
    keptMessagesHash,
    expectedKeptMessagesHash,
    keptMessagesMatched,
    actualKeptMessageCount,
    trackBResult: {
      fixtureId: fixture.id,
      title: fixture.title,
      maxOutputTokens: options.maxOutputTokens,
      contextWindow: options.contextWindow,
      generations,
      stopCount,
      committedCount,
      totalGenerations: generations.length,
      peakSummaryChars,
      finalSummaryChars,
      shrinkCount,
      ...(finalObsoleteDropRate === undefined ? {} : { finalObsoleteDropRate }),
      ...(finalAnchorHitRate === undefined ? {} : { finalAnchorHitRate }),
      keptMessagesHash,
      expectedKeptMessagesHash,
      keptMessagesMatched,
    },
  };
}

async function executeSingleProbeRun(
  built: BuiltFixtureState,
  probe: ReturnType<typeof probesForFixture>[number],
  options: EvalRunnerOptions,
  runIndex: number,
  isTempZeroAnchor: boolean,
  temperature: number | undefined,
): Promise<TrackCProbeRun> {
  const cloneDir = mkdtempSync(join(tmpdir(), `roll-eval-probe-${probe.id}-`));
  cpSync(built.storeDir, cloneDir, { recursive: true });
  const cloneStore = new ThreadStore(cloneDir);

  const handle = instrumentModel(options.model, {
    contextWindow: options.contextWindow,
    ...(temperature === undefined ? {} : { temperature }),
  });

  const disabledCompaction: EvalCompactionSettings = {
    enabled: false,
    strategy: "summarize",
    threshold: 0.99,
    keepRecentTurns: 100,
    keepRecentTokens: 1_000_000,
    maxOutputTokens: options.maxOutputTokens,
  };

  const state = cloneStore.loadSessionState(built.threadId);
  const session =
    probe.mode === "transcript-recall"
      ? createPersistedSession(cloneStore, built.threadId, {
          model: handle.model,
          sources: [],
          maxSteps: probe.maxSteps,
          contextWindow: options.contextWindow,
          compaction: disabledCompaction,
        })
      : new AgentSession({
          id: `${built.threadId}-closed-${String(runIndex)}-${isTempZeroAnchor ? "t0" : "def"}`,
          model: handle.model,
          sources: [],
          maxSteps: probe.maxSteps,
          contextWindow: options.contextWindow,
          initialMessages: state.messages,
          // Inject the persisted V3 checkpoint summary without mounting readCheckpointTranscript,
          // preserving a genuine closed-book (zero-tool) environment.
          ...(state.checkpoint === undefined ? {} : { initialCheckpoint: state.checkpoint }),
          compaction: disabledCompaction,
        });

  const started = performance.now();
  let text = "";
  let finishReason = "unknown";
  try {
    const events = await collectEvents(session.send(probe.prompt));
    const finishEvent = events.findLast(
      (event): event is Extract<typeof event, { readonly type: "message-finish" }> =>
        event.type === "message-finish",
    );
    const errorEvent = events.find(
      (event): event is Extract<typeof event, { readonly type: "error" }> => event.type === "error",
    );
    text = finishEvent?.text ?? "";
    const lastStream = handle.calls.filter((call) => call.kind === "stream").at(-1);
    finishReason =
      errorEvent !== undefined
        ? `error:${errorEvent.message}`
        : (lastStream?.finishReason ?? (finishEvent !== undefined ? "stop" : "unknown"));
  } catch (error) {
    finishReason = `error:${error instanceof Error ? error.message : String(error)}`;
  } finally {
    await session.close();
    cloneStore.close();
    rmSync(cloneDir, { recursive: true, force: true });
  }

  const durationMs = performance.now() - started;
  const streamCalls = handle.calls.filter((call) => call.kind === "stream");
  const allCompleted =
    streamCalls.length > 0 &&
    streamCalls.every((call) => call.completed) &&
    finishReason === "stop";
  const firstStream = streamCalls[0];
  const allToolCalls = streamCalls.flatMap((call) => call.toolCalls);
  const deliveredOutputs = handle.deliveredTranscriptOutputs;

  // Never impute zero cost for failed or aborted provider calls.
  const firstStepSdkInputEstimate =
    allCompleted && firstStream !== undefined ? firstStream.usage.sdkInputEstimate : undefined;
  const totalSdkInputEstimate = allCompleted
    ? streamCalls.reduce((sum, call) => sum + call.usage.sdkInputEstimate, 0)
    : undefined;
  const firstStepProviderInputTokens = allCompleted
    ? firstStream?.usage.providerInputTokens
    : undefined;
  const hasCompleteProviderInput =
    allCompleted && streamCalls.every((call) => call.usage.providerInputTokens !== undefined);
  const totalProviderInputTokens = hasCompleteProviderInput
    ? streamCalls.reduce((sum, call) => sum + (call.usage.providerInputTokens ?? 0), 0)
    : undefined;
  const totalOutputTokens = allCompleted
    ? streamCalls.reduce((sum, call) => sum + (call.usage.outputTokens ?? 0), 0)
    : undefined;
  const totalReasoningTokens = allCompleted
    ? streamCalls.reduce((sum, call) => sum + (call.usage.reasoningOutputTokens ?? 0), 0)
    : undefined;
  const hasOutputTokens =
    allCompleted && streamCalls.some((call) => call.usage.outputTokens !== undefined);
  const hasReasoningTokens =
    allCompleted && streamCalls.some((call) => call.usage.reasoningOutputTokens !== undefined);

  const evaluation = probe.evaluate({
    text,
    finishReason,
    toolCalls: allToolCalls,
    toolOutputs: deliveredOutputs,
  });

  return {
    runIndex,
    isTempZeroAnchor,
    ...(temperature === undefined ? {} : { temperature }),
    finishReason,
    text,
    durationMs,
    toolCalls: allToolCalls,
    ...(probe.mode === "transcript-recall" ? { toolOutputHits: deliveredOutputs.length } : {}),
    totalSteps: streamCalls.length,
    ...(firstStepSdkInputEstimate === undefined ? {} : { firstStepSdkInputEstimate }),
    ...(totalSdkInputEstimate === undefined ? {} : { totalSdkInputEstimate }),
    ...(firstStepProviderInputTokens === undefined ? {} : { firstStepProviderInputTokens }),
    ...(totalProviderInputTokens === undefined ? {} : { totalProviderInputTokens }),
    ...(hasOutputTokens && totalOutputTokens !== undefined
      ? { outputTokens: totalOutputTokens }
      : {}),
    ...(hasReasoningTokens && totalReasoningTokens !== undefined
      ? { reasoningOutputTokens: totalReasoningTokens }
      : {}),
    ...(probe.evalKind === "hard"
      ? { hardPassed: evaluation.passed }
      : { autoHint: evaluation.passed }),
    checkDetail: evaluation.detail,
  };
}

async function runTrackCForFixture(
  built: BuiltFixtureState,
  options: EvalRunnerOptions,
): Promise<TrackCProbeSummary[]> {
  const probes = probesForFixture(built.fixture.id);
  const summaries: TrackCProbeSummary[] = [];

  if (!built.finalCommitted || !built.keptMessagesMatched) {
    const status = !built.finalCommitted ? "skipped_compaction_failed" : "skipped_kept_mismatch";
    const reason = !built.finalCommitted
      ? `compaction did not commit a valid final checkpoint (committed ${String(built.trackBResult.committedCount)}/${String(built.trackBResult.totalGenerations)})`
      : `actual kept messages diverged from fixture.keptMessages (expected ${String(built.fixture.keptMessages.length)} msgs / ${built.expectedKeptMessagesHash}, got ${String(built.actualKeptMessageCount)} msgs / ${built.keptMessagesHash})`;
    for (const probe of probes) {
      summaries.push({
        probeId: probe.id,
        fixtureId: probe.fixtureId,
        title: probe.title,
        category: probe.category,
        mode: probe.mode,
        evalKind: probe.evalKind,
        status,
        skipReason: reason,
        prompt: probe.prompt,
        auditChecklist: probe.auditChecklist,
        defaultRuns: [],
        stopCount: 0,
        validCostRunCount: 0,
        ...(probe.evalKind === "hard" ? { hardPassCount: 0 } : { autoHintCount: 0 }),
        avgDurationMs: 0,
      });
    }
    return summaries;
  }

  for (const probe of probes) {
    const defaultRuns: TrackCProbeRun[] = [];
    for (let index = 0; index < options.runsPerProbe; index += 1) {
      defaultRuns.push(
        await executeSingleProbeRun(built, probe, options, index + 1, false, options.temperature),
      );
    }

    const temp0Anchor =
      options.includeTempZeroAnchor && options.temperature !== 0
        ? await executeSingleProbeRun(built, probe, options, options.runsPerProbe + 1, true, 0)
        : undefined;

    const stopCount = defaultRuns.filter((run) => run.finishReason === "stop").length;
    const validSdkFirst = defaultRuns
      .map((run) => run.firstStepSdkInputEstimate)
      .filter((value): value is number => value !== undefined);
    const validSdkTotal = defaultRuns
      .map((run) => run.totalSdkInputEstimate)
      .filter((value): value is number => value !== undefined);
    const validProvFirst = defaultRuns
      .map((run) => run.firstStepProviderInputTokens)
      .filter((value): value is number => value !== undefined);
    const validProvTotal = defaultRuns
      .map((run) => run.totalProviderInputTokens)
      .filter((value): value is number => value !== undefined);

    const avgFirstStepSdkInputEstimate =
      validSdkFirst.length === 0
        ? undefined
        : validSdkFirst.reduce((sum, value) => sum + value, 0) / validSdkFirst.length;
    const avgTotalSdkInputEstimate =
      validSdkTotal.length === 0
        ? undefined
        : validSdkTotal.reduce((sum, value) => sum + value, 0) / validSdkTotal.length;
    const avgFirstStepProviderInputTokens =
      validProvFirst.length === 0
        ? undefined
        : validProvFirst.reduce((sum, value) => sum + value, 0) / validProvFirst.length;
    const avgTotalProviderInputTokens =
      validProvTotal.length === 0
        ? undefined
        : validProvTotal.reduce((sum, value) => sum + value, 0) / validProvTotal.length;
    const avgDurationMs =
      defaultRuns.length === 0
        ? 0
        : defaultRuns.reduce((sum, run) => sum + run.durationMs, 0) / defaultRuns.length;

    summaries.push({
      probeId: probe.id,
      fixtureId: probe.fixtureId,
      title: probe.title,
      category: probe.category,
      mode: probe.mode,
      evalKind: probe.evalKind,
      status: "executed",
      prompt: probe.prompt,
      auditChecklist: probe.auditChecklist,
      defaultRuns,
      ...(temp0Anchor === undefined ? {} : { temp0Anchor }),
      stopCount,
      validCostRunCount: validSdkTotal.length,
      ...(probe.evalKind === "hard"
        ? { hardPassCount: defaultRuns.filter((run) => run.hardPassed === true).length }
        : { autoHintCount: defaultRuns.filter((run) => run.autoHint === true).length }),
      ...(avgFirstStepSdkInputEstimate === undefined ? {} : { avgFirstStepSdkInputEstimate }),
      ...(avgTotalSdkInputEstimate === undefined ? {} : { avgTotalSdkInputEstimate }),
      ...(avgFirstStepProviderInputTokens === undefined ? {} : { avgFirstStepProviderInputTokens }),
      ...(avgTotalProviderInputTokens === undefined ? {} : { avgTotalProviderInputTokens }),
      avgDurationMs,
    });
  }

  return summaries;
}

function readGitCommit(): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

function computeComparabilityFingerprint(
  profile: EvalProfile,
  selectedFixtures: readonly MultiGenFixture[],
  keptMessagesHashes: Readonly<Record<string, string>>,
  privateThreadInputHash: string | undefined,
): ComparabilityFingerprint {
  const fixturesHash = sha256({
    profile,
    tight: TIGHT_WINDOW_FIXTURES,
    multiGen: selectedFixtures.map((fixture) => ({
      id: fixture.id,
      stages: fixture.stages,
      keptMessages: fixture.keptMessages,
      obsoleteMarkers: fixture.obsoleteMarkers,
      anchors: fixture.factAnchors.map((anchor) => ({
        id: anchor.id,
        pattern: anchor.pattern.source,
      })),
    })),
  });
  const probesHash = sha256({
    helpersSource: PROBE_SCORING_HELPERS_SOURCE,
    probes: selectedFixtures.flatMap((fixture) =>
      probesForFixture(fixture.id).map((probe) => ({
        id: probe.id,
        mode: probe.mode,
        evalKind: probe.evalKind,
        maxSteps: probe.maxSteps,
        prompt: probe.prompt,
        evaluatorSource: probe.evaluate.toString(),
      })),
    ),
  });
  return {
    profile,
    fixturesHash,
    probesHash,
    keptMessagesHashes,
    ...(privateThreadInputHash === undefined ? {} : { privateThreadInputHash }),
  };
}

export async function runLongContextBenchmark(options: EvalRunnerOptions): Promise<{
  readonly output: BenchmarkRunOutput;
  readonly comparability?: ComparabilityReport;
  readonly files: {
    readonly resultsPath: string;
    readonly reportPath: string;
    readonly auditPath: string;
  };
}> {
  if (options.threadDir !== undefined) {
    if (options.threadId === undefined || options.threadId.trim().length === 0) {
      throw new Error("--thread-dir requires --thread-id <id>");
    }
    assertPrivateThreadSafety({
      provider: options.provider,
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
      outputDir: options.outputDir,
    });
  }

  const trackSet = new Set<EvalTrack>(options.tracks);
  const selectedFixtures = selectMultiGenFixtures(options.profile);
  const trackA: TrackACaseResult[] = [];
  const trackB: TrackBFixtureResult[] = [];
  const trackC: TrackCProbeSummary[] = [];
  const keptMessagesHashes: Record<string, string> = {};
  let privateThreadInputHash: string | undefined;

  if (trackSet.has("a")) {
    for (const fixture of TIGHT_WINDOW_FIXTURES) {
      for (const testCase of fixture.cases) {
        process.stderr.write(`[eval] Track A: ${testCase.id} ...\n`);
        trackA.push(await runTightWindowCase(testCase, options));
      }
    }
    if (options.threadDir !== undefined && options.threadId !== undefined) {
      process.stderr.write(
        `[eval] Track A (private ThreadStore compaction-only): ${basename(options.threadDir)} ...\n`,
      );
      const priv = await runPrivateThreadStress(options.threadDir, options.threadId, options);
      privateThreadInputHash = priv.inputHash;
      trackA.push(priv.caseResult);
    }
  }

  if (trackSet.has("b") || trackSet.has("c")) {
    const builtStates: BuiltFixtureState[] = [];
    try {
      for (const fixture of selectedFixtures) {
        process.stderr.write(
          `[eval] Track B build: ${fixture.id} (${String(fixture.stages.length)} gens) ...\n`,
        );
        const built = await runMultiGenFixture(fixture, options);
        builtStates.push(built);
        keptMessagesHashes[fixture.id] = built.keptMessagesHash;
        if (trackSet.has("b")) {
          trackB.push(built.trackBResult);
        }
      }

      if (trackSet.has("c")) {
        for (const built of builtStates) {
          process.stderr.write(`[eval] Track C probes: ${built.fixture.id} ...\n`);
          trackC.push(...(await runTrackCForFixture(built, options)));
        }
      }
    } finally {
      for (const built of builtStates) {
        rmSync(built.storeDir, { recursive: true, force: true });
      }
    }
  }

  const comparabilityFingerprint = computeComparabilityFingerprint(
    options.profile,
    selectedFixtures,
    keptMessagesHashes,
    privateThreadInputHash,
  );

  const output: BenchmarkRunOutput = {
    schemaVersion: 2,
    metadata: {
      timestamp: new Date().toISOString(),
      label: options.label,
      provider: options.provider,
      model: options.modelId,
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
      profile: options.profile,
      tracks: options.tracks,
      runsPerProbe: options.runsPerProbe,
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      includeTempZeroAnchor: options.includeTempZeroAnchor,
      maxOutputTokens: options.maxOutputTokens,
      contextWindow: options.contextWindow,
      timeoutMs: options.timeoutMs,
      ...(options.gitCommit === undefined ? {} : { gitCommit: options.gitCommit }),
      ...(options.threadDir === undefined
        ? {}
        : {
            threadStressSource: `${basename(options.threadDir)}:${(options.threadId ?? "").slice(0, 8)}`,
          }),
      comparability: comparabilityFingerprint,
    },
    trackA,
    trackB,
    trackC,
  };

  let baseline: BenchmarkRunOutput | undefined;
  let comparability: ComparabilityReport | undefined;
  if (options.comparePath !== undefined) {
    baseline = JSON.parse(readFileSync(options.comparePath, "utf8")) as BenchmarkRunOutput;
    comparability = checkComparability(output, baseline);
  }

  mkdirSync(options.outputDir, { recursive: true });
  const resultsPath = join(options.outputDir, "results.json");
  const reportPath = join(options.outputDir, "report.md");
  const auditPath = join(options.outputDir, "audit.md");

  writeFileSync(resultsPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  writeFileSync(
    reportPath,
    renderReportMarkdown(output, baseline, {
      ...(comparability === undefined ? {} : { comparability }),
      allowMismatch: options.allowComparabilityMismatch === true,
    }),
    "utf8",
  );
  writeFileSync(auditPath, renderAuditMarkdown(output), "utf8");

  if (
    comparability !== undefined &&
    !comparability.comparable &&
    options.allowComparabilityMismatch !== true
  ) {
    throw new Error(
      `Baseline comparison failed comparability check (artifacts preserved at ${options.outputDir}): ${comparability.mismatches.join("; ")}. Pass --allow-mismatch to render non-comparable reference diffs.`,
    );
  }

  return {
    output,
    ...(comparability === undefined ? {} : { comparability }),
    files: { resultsPath, reportPath, auditPath },
  };
}

function resolveApiKey(provider: string, apiKeyEnv?: string): string {
  if (apiKeyEnv !== undefined && apiKeyEnv.length > 0) {
    return process.env[apiKeyEnv] ?? "";
  }
  const defaultEnvMap: Readonly<Record<string, string>> = {
    openai: "OPENAI_API_KEY",
    anthropic: "ANTHROPIC_API_KEY",
    deepseek: "DEEPSEEK_API_KEY",
    google: "GOOGLE_GENERATIVE_AI_API_KEY",
    xai: "XAI_API_KEY",
    qwen: "DASHSCOPE_API_KEY",
    lmstudio: "LM_API_TOKEN",
  };
  const envName = defaultEnvMap[provider];
  return envName === undefined ? "" : (process.env[envName] ?? "");
}

function parseTracks(raw: string): readonly EvalTrack[] {
  const valid = new Set<string>(EVAL_TRACKS);
  const parsed = raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
  if (parsed.includes("all")) return EVAL_TRACKS;
  for (const item of parsed) {
    if (!valid.has(item)) {
      throw new Error(
        `Invalid track "${item}". Expected comma-separated values from: a, b, c, all`,
      );
    }
  }
  return parsed as EvalTrack[];
}

function parseProfile(raw: string): EvalProfile {
  const normalized = raw.trim().toLowerCase();
  if ((EVAL_PROFILES as readonly string[]).includes(normalized)) {
    return normalized as EvalProfile;
  }
  throw new Error(`Invalid profile "${raw}". Expected one of: ${EVAL_PROFILES.join(", ")}`);
}

function formatTimestampSlug(date = new Date()): string {
  return date.toISOString().replace(/[:.]/gu, "-").replace("T", "_").slice(0, 19);
}

export function parseCliArgv(argv: readonly string[]) {
  // pnpm 11 forwards a literal leading "--" if the user runs `pnpm eval:long-context -- --model ...`.
  // Strip one leading "--" so both `pnpm eval:long-context --model ...` and `-- --model ...` work.
  const normalized = argv[0] === "--" ? argv.slice(1) : [...argv];
  return parseArgs({
    args: normalized,
    options: {
      provider: { type: "string", default: "lmstudio" },
      model: { type: "string" },
      "base-url": { type: "string" },
      "api-key-env": { type: "string" },
      profile: { type: "string", default: "standard" },
      track: { type: "string", default: "a,b,c" },
      runs: { type: "string", default: "3" },
      temperature: { type: "string" },
      "no-temp0-anchor": { type: "boolean", default: false },
      "max-output-tokens": { type: "string", default: "8192" },
      "context-window": { type: "string", default: "131072" },
      "timeout-ms": { type: "string", default: "180000" },
      label: { type: "string", default: "run" },
      "output-dir": { type: "string" },
      compare: { type: "string" },
      "allow-mismatch": { type: "boolean", default: false },
      "thread-dir": { type: "string" },
      "thread-id": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });
}

async function runCli(): Promise<void> {
  const { values } = parseCliArgv(process.argv.slice(2));

  if (values.help || values.model === undefined || values.model.trim().length === 0) {
    process.stderr.write(
      [
        "Usage: pnpm eval:long-context --model <model-id> [options]",
        "",
        "Options:",
        "  --provider <name>           Provider name (default: lmstudio)",
        "  --model <id>                Model ID (required)",
        "  --base-url <url>            Optional API base URL (e.g. http://127.0.0.1:1234/v1)",
        "  --api-key-env <env-name>    Optional env var holding API key",
        "  --profile <standard|deep|progress>   Fixture profile (default: standard; deep adds 12-gen F4)",
        "  --track <a,b,c|all>         Tracks to execute (default: a,b,c)",
        "  --runs <n>                  Default sampling runs per Track C probe (default: 3)",
        "  --temperature <float>       Optional explicit temperature override",
        "  --no-temp0-anchor           Disable separate temperature=0 anchor run on Track C",
        "  --max-output-tokens <n>     Compaction output token cap (default: 8192)",
        "  --context-window <n>        Context window for Track B/C (default: 131072)",
        "  --timeout-ms <ms>           Compaction timeout in ms (default: 180000)",
        "  --label <slug>              Run label for output directory & reports (default: run)",
        "  --output-dir <path>         Output directory (default: outputs/long-context/<ts>-<label>)",
        "  --compare <results.json>    Optional baseline results.json for paired A/B diff",
        "  --allow-mismatch            Allow rendering reference diff when comparability fails",
        "  --thread-dir <dir>          Optional local Roll threads dir (loopback + outputs/ only)",
        "  --thread-id <id>            Thread ID inside --thread-dir (compaction-only stress)",
        "",
      ].join("\n"),
    );
    process.exitCode = values.help ? 0 : 1;
    return;
  }

  const provider = values.provider.trim();
  const modelId = values.model.trim();
  const baseUrl = values["base-url"]?.trim();
  const apiKey = resolveApiKey(provider, values["api-key-env"]);
  const profile = parseProfile(values.profile);
  const tracks = parseTracks(values.track);
  const runsPerProbe = Math.max(1, Number.parseInt(values.runs, 10));
  const temperature =
    values.temperature === undefined ? undefined : Number.parseFloat(values.temperature);
  const maxOutputTokens = Math.max(256, Number.parseInt(values["max-output-tokens"], 10));
  const contextWindow = Math.max(2048, Number.parseInt(values["context-window"], 10));
  const timeoutMs = Math.max(1_000, Number.parseInt(values["timeout-ms"], 10));
  const safeLabel = values.label.trim().replace(/[^a-zA-Z0-9._-]+/gu, "-") || "run";
  const outputDir = resolve(
    values["output-dir"] ??
      join(REPO_OUTPUTS_ROOT, "long-context", `${formatTimestampSlug()}-${safeLabel}`),
  );

  const resolved = resolveLLMCall(provider, modelId, apiKey, "chat", baseUrl);
  const gitCommit = readGitCommit();

  const { files } = await runLongContextBenchmark({
    label: safeLabel,
    provider,
    modelId,
    model: resolved.model,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    profile,
    tracks,
    runsPerProbe,
    ...(temperature === undefined || Number.isNaN(temperature) ? {} : { temperature }),
    includeTempZeroAnchor: !values["no-temp0-anchor"],
    maxOutputTokens,
    contextWindow,
    timeoutMs,
    outputDir,
    ...(values.compare === undefined ? {} : { comparePath: resolve(values.compare) }),
    allowComparabilityMismatch: values["allow-mismatch"],
    ...(values["thread-dir"] === undefined ? {} : { threadDir: resolve(values["thread-dir"]) }),
    ...(values["thread-id"] === undefined ? {} : { threadId: values["thread-id"].trim() }),
    ...(gitCommit === undefined ? {} : { gitCommit }),
  });

  process.stderr.write(`[eval] Done. Artifacts written to:\n`);
  process.stderr.write(`  - ${files.resultsPath}\n`);
  process.stderr.write(`  - ${files.reportPath}\n`);
  process.stderr.write(`  - ${files.auditPath}\n`);
}

const entryArg = process.argv[1];
if (entryArg !== undefined && import.meta.url === pathToFileURL(resolve(entryArg)).href) {
  await runCli();
}

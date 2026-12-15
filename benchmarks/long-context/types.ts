import type {
  AgentSessionOptions,
  CompactionInput,
  SessionCompactionSettings,
} from "../../packages/runtime/src/index.ts";

export type EvalModel = CompactionInput["model"];
export type EvalModelMessage = CompactionInput["messages"][number];
export type EvalCompactionSettings = SessionCompactionSettings;
export type EvalSessionOptions = AgentSessionOptions;

export const EVAL_TRACKS = ["a", "b", "c"] as const;
export type EvalTrack = (typeof EVAL_TRACKS)[number];

export const EVAL_PROFILES = ["standard", "deep", "progress"] as const;
export type EvalProfile = (typeof EVAL_PROFILES)[number];

export const PROBE_MODES = ["closed-book", "transcript-recall"] as const;
export type ProbeMode = (typeof PROBE_MODES)[number];

export const PROBE_EVAL_KINDS = ["hard", "soft-audit"] as const;
export type ProbeEvalKind = (typeof PROBE_EVAL_KINDS)[number];

export const PROBE_CATEGORIES = [
  "boundary-constraint",
  "toolchain-precision",
  "fact-vs-inference",
  "media-hallucination",
  "transcript-recall",
  "branch-hygiene",
] as const;
export type ProbeCategory = (typeof PROBE_CATEGORIES)[number];

export interface TokenUsageSnapshot {
  readonly sdkInputEstimate: number;
  readonly providerInputTokens?: number;
  readonly outputTokens?: number;
  readonly textOutputTokens?: number;
  readonly reasoningOutputTokens?: number;
}

export interface RecordedModelCall {
  readonly kind: "generate" | "stream";
  readonly completed: boolean;
  readonly durationMs: number;
  readonly finishReason: string;
  readonly usage: TokenUsageSnapshot;
  readonly toolCalls: readonly string[];
}

export interface GenerationStage {
  readonly generation: number;
  readonly label: string;
  readonly messages: readonly EvalModelMessage[];
  /** Keywords representing obsolete branches/details expected to decay after this stage. */
  readonly obsoleteMarkers?: readonly string[];
}

export interface FactAnchor {
  readonly id: string;
  readonly description: string;
  readonly pattern: RegExp;
}

export interface MultiGenFixture {
  readonly id: string;
  readonly profile: EvalProfile;
  readonly title: string;
  readonly description: string;
  readonly stages: readonly GenerationStage[];
  readonly keptMessages: readonly EvalModelMessage[];
  readonly obsoleteMarkers: readonly string[];
  readonly factAnchors: readonly FactAnchor[];
}

export interface TightWindowCase {
  readonly id: string;
  readonly label: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly messages: readonly EvalModelMessage[];
  readonly followUpUserMessage: string;
  readonly expectMainTurnDispatched: boolean;
}

export interface TightWindowFixture {
  readonly id: string;
  readonly title: string;
  readonly cases: readonly TightWindowCase[];
}

export interface ProbeCheckResult {
  readonly passed: boolean;
  readonly detail: string;
}

export interface EvalProbe {
  readonly id: string;
  readonly fixtureId: string;
  readonly category: ProbeCategory;
  readonly mode: ProbeMode;
  readonly evalKind: ProbeEvalKind;
  readonly title: string;
  readonly prompt: string;
  readonly auditChecklist: readonly string[];
  readonly maxSteps: number;
  readonly evaluate: (input: {
    readonly text: string;
    readonly finishReason: string;
    readonly toolCalls: readonly string[];
    readonly toolOutputs: readonly string[];
  }) => ProbeCheckResult;
}

export interface TrackACaseResult {
  readonly caseId: string;
  readonly label: string;
  readonly mode: "session-end-to-end" | "compaction-only";
  readonly contextWindow: number;
  readonly configuredMaxOutputTokens: number;
  readonly effectiveOutputBudget: number;
  readonly summaryDispatched: boolean;
  readonly summaryCommitted: boolean;
  readonly summaryFinishReason: string;
  readonly summaryChars: number;
  readonly summaryUsage?: TokenUsageSnapshot;
  readonly summaryDurationMs?: number;
  readonly removedMessages: number;
  readonly preCompactMainEstimate?: number;
  readonly postCompactMainEstimate?: number;
  readonly savedTokens?: number;
  readonly mainInputCeiling?: number;
  readonly mainTurnDispatched: boolean;
  readonly mainFinishReasons?: readonly string[];
  readonly outcome: "continued" | "compacted_only" | "budget_unrecoverable" | "error";
  readonly errorMessage?: string;
}

export interface TrackBGenerationResult {
  readonly generation: number;
  readonly label: string;
  readonly committed: boolean;
  readonly removedMessages: number;
  readonly finishReason: string;
  readonly summaryChars: number;
  readonly summaryText: string;
  readonly usage?: TokenUsageSnapshot;
  readonly durationMs: number;
  readonly obsoletePresent: readonly string[];
  readonly obsoleteTotal: number;
  readonly anchorHits: readonly string[];
  readonly anchorTotal: number;
  readonly shrunkFromPrevious: boolean;
}

export interface TrackBFixtureResult {
  readonly fixtureId: string;
  readonly title: string;
  readonly maxOutputTokens: number;
  readonly contextWindow: number;
  readonly generations: readonly TrackBGenerationResult[];
  readonly stopCount: number;
  readonly committedCount: number;
  readonly totalGenerations: number;
  readonly peakSummaryChars: number;
  readonly finalSummaryChars: number;
  readonly shrinkCount: number;
  /** Undefined when final generation did not commit a valid checkpoint. */
  readonly finalObsoleteDropRate?: number;
  /** Undefined when final generation did not commit a valid checkpoint. */
  readonly finalAnchorHitRate?: number;
  readonly keptMessagesHash: string;
  readonly expectedKeptMessagesHash: string;
  readonly keptMessagesMatched: boolean;
}

export interface TrackCProbeRun {
  readonly runIndex: number;
  readonly isTempZeroAnchor: boolean;
  readonly temperature?: number;
  readonly finishReason: string;
  readonly text: string;
  readonly durationMs: number;
  readonly toolCalls: readonly string[];
  readonly toolOutputHits?: number;
  readonly totalSteps: number;
  readonly firstStepSdkInputEstimate?: number;
  readonly totalSdkInputEstimate?: number;
  readonly firstStepProviderInputTokens?: number;
  readonly totalProviderInputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningOutputTokens?: number;
  readonly hardPassed?: boolean;
  readonly autoHint?: boolean;
  readonly checkDetail: string;
}

export interface TrackCProbeSummary {
  readonly probeId: string;
  readonly fixtureId: string;
  readonly title: string;
  readonly category: ProbeCategory;
  readonly mode: ProbeMode;
  readonly evalKind: ProbeEvalKind;
  readonly status: "executed" | "skipped_compaction_failed" | "skipped_kept_mismatch";
  readonly skipReason?: string;
  readonly prompt: string;
  readonly auditChecklist: readonly string[];
  /** Default sampling runs (used for aggregate rates and token averages). */
  readonly defaultRuns: readonly TrackCProbeRun[];
  /** Optional deterministic temperature=0 anchor run, tracked separately from defaultRuns. */
  readonly temp0Anchor?: TrackCProbeRun;
  readonly stopCount: number;
  readonly validCostRunCount: number;
  readonly hardPassCount?: number;
  readonly autoHintCount?: number;
  readonly avgFirstStepSdkInputEstimate?: number;
  readonly avgTotalSdkInputEstimate?: number;
  readonly avgFirstStepProviderInputTokens?: number;
  readonly avgTotalProviderInputTokens?: number;
  readonly avgDurationMs: number;
}

export interface ComparabilityFingerprint {
  readonly profile: EvalProfile;
  readonly fixturesHash: string;
  readonly probesHash: string;
  readonly keptMessagesHashes: Readonly<Record<string, string>>;
  readonly privateThreadInputHash?: string;
}

export interface ComparabilityReport {
  readonly comparable: boolean;
  readonly mismatches: readonly string[];
}

export interface BenchmarkRunMetadata {
  readonly timestamp: string;
  readonly label: string;
  readonly provider: string;
  readonly model: string;
  readonly baseUrl?: string;
  readonly profile: EvalProfile;
  readonly tracks: readonly EvalTrack[];
  readonly runsPerProbe: number;
  readonly temperature?: number;
  readonly includeTempZeroAnchor: boolean;
  readonly maxOutputTokens: number;
  readonly contextWindow: number;
  readonly timeoutMs: number;
  readonly gitCommit?: string;
  readonly threadStressSource?: string;
  readonly comparability: ComparabilityFingerprint;
}

export interface BenchmarkRunOutput {
  readonly schemaVersion: 2;
  readonly metadata: BenchmarkRunMetadata;
  readonly trackA: readonly TrackACaseResult[];
  readonly trackB: readonly TrackBFixtureResult[];
  readonly trackC: readonly TrackCProbeSummary[];
}

export interface EvalRunnerOptions {
  readonly label: string;
  readonly provider: string;
  readonly modelId: string;
  readonly model: EvalModel;
  readonly baseUrl?: string;
  readonly profile: EvalProfile;
  readonly tracks: readonly EvalTrack[];
  readonly runsPerProbe: number;
  readonly temperature?: number;
  readonly includeTempZeroAnchor: boolean;
  readonly maxOutputTokens: number;
  readonly contextWindow: number;
  readonly timeoutMs: number;
  readonly outputDir: string;
  readonly comparePath?: string;
  readonly allowComparabilityMismatch?: boolean;
  readonly threadDir?: string;
  readonly threadId?: string;
  readonly gitCommit?: string;
}

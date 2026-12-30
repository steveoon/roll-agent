import type { ModelCatalogData } from "@roll-agent/runtime/model-catalog";
import type { EnvironmentDiagnostics } from "../../src/config/environment-diagnostic-schema.ts";
export type JsonObject = Record<string, unknown>;
export type ConfigPathSegment = string | number;
export type ConfigPath = readonly ConfigPathSegment[];

export type ConfigCatalogNodeKind =
  | "object"
  | "record"
  | "array"
  | "string"
  | "number"
  | "boolean"
  | "enum"
  | "unknown";

export type ConfigFieldWidget =
  | "text"
  | "password"
  | "url"
  | "path"
  | "textarea"
  | "number"
  | "duration"
  | "switch"
  | "select"
  | "string-list"
  | "record"
  | "object";

interface ConfigCatalogNodeBase {
  readonly kind: ConfigCatalogNodeKind;
  readonly path: readonly string[];
  readonly title: string;
  readonly description?: string;
  readonly defaultBehavior?: string;
  readonly example?: string;
  readonly setupCommand?: string;
  readonly effectiveRequired: boolean;
  readonly persistedRequired: boolean;
  readonly defaultValue?: unknown;
  readonly widget: ConfigFieldWidget;
  readonly secret: boolean;
  readonly readOnly: boolean;
}

export interface ConfigNumberConstraints {
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum: boolean;
  readonly exclusiveMaximum: boolean;
  readonly integer: boolean;
}

export interface ConfigObjectCatalogNode extends ConfigCatalogNodeBase {
  readonly kind: "object";
  readonly fields: Readonly<Record<string, ConfigCatalogNode>>;
}

export interface ConfigRecordKeyOption {
  readonly value: string;
  readonly label: string;
  readonly hint?: string;
}

export interface ConfigRecordCatalogNode extends ConfigCatalogNodeBase {
  readonly kind: "record";
  readonly value: ConfigCatalogNode;
  readonly keyOptions?: readonly ConfigRecordKeyOption[];
  readonly keySuggestions?: readonly ConfigRecordKeyOption[];
}

export interface ConfigArrayCatalogNode extends ConfigCatalogNodeBase {
  readonly kind: "array";
  readonly item: ConfigCatalogNode;
}

export const CONFIG_ENUM_OPTIONS_STATUSES = ["loading", "ready", "unavailable"] as const;
export type ConfigEnumOptionsStatus = (typeof CONFIG_ENUM_OPTIONS_STATUSES)[number];

export interface ConfigEnumCatalogNode extends ConfigCatalogNodeBase {
  readonly kind: "enum";
  readonly options: readonly string[];
  readonly optionLabels?: Readonly<Record<string, string>>;
  /** Client-only model-capability state, not authoritative schema validation. */
  readonly optionsStatus?: ConfigEnumOptionsStatus;
}

export interface ConfigLeafCatalogNode extends ConfigCatalogNodeBase {
  readonly kind: "string" | "boolean" | "unknown";
}

export interface ConfigNumberCatalogNode extends ConfigCatalogNodeBase {
  readonly kind: "number";
  readonly constraints: ConfigNumberConstraints;
}

export type ConfigCatalogNode =
  | ConfigObjectCatalogNode
  | ConfigRecordCatalogNode
  | ConfigArrayCatalogNode
  | ConfigEnumCatalogNode
  | ConfigNumberCatalogNode
  | ConfigLeafCatalogNode;

export interface AgentEnvCatalogField {
  readonly name: string;
  readonly title: string;
  readonly description?: string;
  readonly example?: string;
  readonly defaultValue?: string;
  readonly required: boolean;
  readonly type: "string" | "boolean" | "number" | "json" | "url";
  readonly widget: "text" | "password" | "url" | "number" | "switch" | "textarea";
  readonly secret: boolean;
  readonly configurable: boolean;
  readonly sourcePath?: readonly string[];
}

export type AgentOwnership = "on-demand" | "core-managed" | "external-managed";

export interface AgentConfigCatalog {
  readonly name: string;
  readonly description: string;
  readonly ownership: AgentOwnership;
  readonly fields: readonly AgentEnvCatalogField[];
}

export interface RollConfigCatalog {
  readonly schemaVersion: 1;
  readonly root: ConfigObjectCatalogNode;
  readonly agents: readonly AgentConfigCatalog[];
  readonly modelCatalog?: ModelCatalogData;
}

export interface ConfigApplicationSnapshot {
  readonly configPath: string;
  readonly existed: boolean;
  readonly revision: string;
  readonly persisted: JsonObject;
  readonly yaml: string;
  readonly configuredSecretPaths: readonly ConfigPath[];
  readonly repairMode?: boolean;
  readonly validationIssues?: readonly ConfigValidationIssue[];
}

export type ConfigActivationKind = "next-command" | "next-chat" | "restart-agent" | "manual";

export interface ConfigActivationEffect {
  readonly kind: ConfigActivationKind;
  readonly paths: readonly ConfigPath[];
  readonly title: string;
  readonly description: string;
  readonly agentName?: string;
  readonly requiresConfirmation: boolean;
}

export interface ConfigDiffLine {
  readonly kind: "context" | "add" | "remove";
  readonly text: string;
}

export interface ConfigApplicationPreview {
  readonly snapshot: ConfigApplicationSnapshot;
  readonly changed: boolean;
  readonly changedPaths: readonly ConfigPath[];
  readonly effects: readonly ConfigActivationEffect[];
  readonly diff: readonly ConfigDiffLine[];
  readonly backupPath?: string;
}

export interface ConfigValidationIssue {
  readonly path: string;
  readonly message: string;
}

export interface BootstrapInfo {
  readonly csrfToken: string;
  readonly version?: string;
  readonly startedAt?: string;
}

export interface AgentRuntimeStatus {
  readonly name: string;
  readonly description?: string;
  readonly ownership: AgentOwnership;
  readonly status: string;
  readonly healthy?: boolean;
  readonly pid?: number;
  readonly endpoint?: string;
  readonly detail?: string;
  readonly lastError?: string;
  readonly browserRunning?: boolean;
}

export interface AgentStatusResponse {
  readonly agents: readonly AgentRuntimeStatus[];
  readonly checkedAt?: string;
}

export type AgentActivationStatus =
  | "deferred"
  | "restarted"
  | "kept-stopped"
  | "next-invocation"
  | "manual"
  | "runtime-changed"
  | "failed";

export interface AgentActivationResultItem {
  readonly effect: ConfigActivationEffect;
  readonly status: AgentActivationStatus;
  readonly message: string;
  readonly pid?: number;
}

export interface AgentActivationResult {
  readonly success: boolean;
  readonly requiresManualAction: boolean;
  readonly restartedAgentNames: readonly string[];
  readonly items: readonly AgentActivationResultItem[];
}

export interface AgentApplyResult {
  readonly agents: readonly AgentRuntimeStatus[];
  readonly attempted: boolean;
  readonly applied: boolean;
  readonly message?: string;
  readonly result?: AgentActivationResult;
}

export const COMPANION_PHASES = [
  "stopped",
  "starting",
  "running",
  "recovering",
  "stopping",
] as const;

export type CompanionPhase = (typeof COMPANION_PHASES)[number];

export interface CompanionStatus {
  readonly environmentDiagnostics?: EnvironmentDiagnostics;
  readonly phase: CompanionPhase;
  readonly enabled: boolean;
  readonly enrolled: boolean;
  readonly runtimeOnline: boolean;
  readonly relayProfile: string;
  readonly deviceId?: string;
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly lastError?: string;
}

export interface CompanionDoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface CompanionDoctorResult {
  readonly environmentDiagnostics?: EnvironmentDiagnostics;
  readonly ok: boolean;
  readonly checks: readonly CompanionDoctorCheck[];
}

export interface ScheduleHostPermissions {
  readonly source: "live-socket" | "standalone-probe" | "unavailable";
  readonly platform: "darwin";
  readonly osMajorVersion?: number;
  readonly bundleId: string;
  readonly displayName: string;
  readonly appPath?: string;
  readonly executablePath?: string;
  readonly pid?: number;
  readonly signingMode?: "signed" | "adhoc" | "unsigned";
  readonly accessibility: "full" | "partial" | "denied";
  readonly accessibilityDetail?: string;
  readonly screenRecording: "granted" | "denied";
  readonly screenLocked: boolean;
  readonly checkedAt: string;
  readonly readyForDesktopAutomation: boolean;
  readonly error?: string;
}

export interface ScheduleStatusSummary {
  readonly dataDir: string;
  readonly logPath: string;
  readonly daemon: {
    readonly liveness: string;
    readonly pid?: number;
    readonly startedAt?: string;
    readonly schemaVersion?: number;
    readonly requiresRestart?: boolean;
  };
  readonly service: {
    readonly metadataStatus: string;
    readonly metadataPhase?: string;
    readonly installed: boolean;
    readonly running: boolean;
    readonly installedDataDir?: string;
    readonly binary?: { readonly status: string; readonly reason?: string };
    readonly hostPermissions?: ScheduleHostPermissions;
    readonly error?: string;
  };
  readonly unresolvedPlaceholders?: readonly string[];
  readonly schedules: {
    readonly total: number;
    readonly active: number;
    readonly paused: number;
    readonly completed: number;
  };
  readonly pendingApprovals?: number;
  readonly nextWakeAt?: string;
}

export type ScheduleNotifyOnCompleteMode = "inherit" | "on" | "off";

export interface ScheduleRow {
  readonly timeZone?: string;
  readonly nextRunAtDisplay?: string;
  readonly lastRunAtDisplay?: string;
  readonly rounds: { readonly max: number | null; readonly started: number };
  readonly roundsDisplay: string;
  readonly notifyOnComplete?: ScheduleNotifyOnCompleteMode;
  readonly notifyOnCompleteDisplay?: string;
  readonly toolGrantsDisplay?: string;
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly trigger: string;
  readonly cwd: string;
  readonly prompt: string;
  readonly nextRunAt?: string;
  readonly lastRunAt?: string;
  readonly lastError?: string;
  readonly maxRun?: string;
  readonly createdAt: string;
  readonly liveRun?: { readonly id: string; readonly status: string; readonly mode: string };
}

export interface ScheduleRunRow {
  readonly id: string;
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly mode: string;
  readonly status: string;
  readonly scheduledFor: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly error?: string;
  readonly outputExcerpt?: string;
  readonly pendingActions?: readonly string[];
  readonly startedAt?: string;
  readonly finishedAt?: string;
}

export interface ScheduleApprovalRow {
  readonly id: string;
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly invocationId: string;
  readonly attempt: number;
  readonly actionIndex: number;
  readonly threadId?: string;
  readonly cwd: string;
  readonly agentName: string;
  readonly toolName: string;
  readonly tool: string;
  readonly summary: string;
  readonly inputJson?: string;
  readonly inputHash: string;
  readonly reason?: string;
  readonly replayable: boolean;
  readonly nonReplayableReason?: string;
  readonly canRememberForSchedule?: boolean;
  readonly rememberGrantDescription?: string;
  readonly decision: string;
  readonly decidedAt?: string;
  readonly decisionNote?: string;
  readonly executionStatus: string;
  readonly executionStartedAt?: string;
  readonly executionFinishedAt?: string;
  readonly executionExitCode?: number;
  readonly executionOutputExcerpt?: string;
  readonly executionError?: string;
  readonly continuationStatus: string;
  readonly continuationThreadId?: string;
  readonly continuationOutputExcerpt?: string;
  readonly continuationError?: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly updatedAt: string;
}

export type EditorMode = "form" | "yaml";

export type NavigationTarget =
  | { readonly type: "roll"; readonly key: string }
  | { readonly type: "agent"; readonly name: string };

export interface SaveDraft {
  readonly mode: EditorMode;
  readonly expectedRevision: string;
  readonly persisted?: JsonObject;
  readonly yaml?: string;
}

export const SECRET_SENTINEL = "__ROLL_UI_KEEP_EXISTING_SECRET__";

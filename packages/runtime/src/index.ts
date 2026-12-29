export {
  DESKTOP_BROWSER_BRIDGE_ENV_PREFIX,
  DESKTOP_BROWSER_BRIDGE_TOKEN_ENV,
  DESKTOP_BROWSER_BRIDGE_URL_ENV,
  DESKTOP_BROWSER_TARGET_AGENT_NAME,
  ROLL_DESKTOP_BROWSER_META_KEY,
  captureDesktopBrowserBridgeConfigFromEnv,
  getDesktopBrowserBridgeConfig,
  isValidDesktopBrowserBridgeUrl,
  setDesktopBrowserBridgeConfigForTests,
  stripDesktopBrowserBridgeEnv,
  type DesktopBrowserBridgeCredentials,
  type DesktopBrowserToolMeta,
} from "./desktop-browser-bridge.ts";
export {
  ConversationEngine,
  buildSessionBashSettings,
  buildSessionExecSettings,
} from "./engine/conversation-engine.ts";
export { runtimeSettingsSchema } from "./host-contracts/runtime-settings.ts";
export type { RuntimeSettings } from "./host-contracts/runtime-settings.ts";
export type {
  AgentHost,
  AgentHostOperation,
  AgentHostSnapshot,
  AgentHostRefresh,
  AgentHostInstallResult,
} from "./host-contracts/agent-host.ts";
export { buildScheduleToolset, SCHEDULE_CREATE_TOOL_ID } from "./tool-bridge/schedule-tool.ts";
export { scheduleCreateInputSchema } from "./tool-bridge/schedule-create-input.ts";
export type { EngineModelSwitch } from "./engine/conversation-engine.ts";
export {
  ThreadModelEngine,
  ThreadModelError,
  isEffortAwareModelCatalog,
} from "./engine/thread-model-engine.ts";
export type {
  ThreadModelHost,
  ThreadModelHostCatalog,
  ThreadModelEngineStatus,
  PreparedThreadModel,
  PreparedThreadEffort,
  ThreadModelValidationInput,
  ValidatedThreadModelTarget,
  ThreadModelErrorReason,
} from "./engine/thread-model-engine.ts";
export type {
  AgentBootstrapIssue,
  ConversationEngineOptions,
  CreateSessionInput,
  ForkSessionInput,
  ScheduledContinuationTarget,
} from "./engine/conversation-engine.ts";
export { APPROVED_TOOL_EXECUTION_STATUSES, AgentSession } from "./engine/agent-session.ts";
export type {
  ApprovedToolExecutionResult,
  ApprovedToolExecutionStatus,
  ExecuteApprovedToolInput,
} from "./engine/agent-session.ts";
export type { ModelTurnRecovery } from "./engine/model-recovery.ts";
export type {
  RetainEmptyReasoningPartPolicy,
  SessionClientUiHandler,
  SessionClientUiRequestContext,
  SessionModelSwitch,
  SessionToolExclusion,
  ToolSchemaPolicy,
} from "./engine/agent-session.ts";
export type {
  AgentSessionOptions,
  SessionCompactionSettings,
  SessionSkillSummary,
} from "./engine/agent-session.ts";
export type { SessionAttachment, SessionSendInput } from "./engine/session-attachments.ts";
export {
  WORKSPACE_INSTRUCTION_FILE_NAMES,
  WORKSPACE_INSTRUCTIONS_MAX_CHARS,
  WORKSPACE_INSTRUCTIONS_MODES,
  createWorkspaceInstructionsSource,
  findWorkspaceInstructionsPath,
  parseWorkspaceInstructionsSetting,
} from "./engine/workspace-instructions.ts";
export type {
  WorkspaceInstructions,
  WorkspaceInstructionsSetting,
  WorkspaceInstructionsSource,
} from "./engine/workspace-instructions.ts";
export {
  resolveContextWindow,
  lookupContextWindow,
  resolveModelContextWindow,
  CONTEXT_WINDOW_SOURCES,
} from "./engine/context-window.ts";
export type {
  ContextWindowResolution,
  ContextWindowSource,
  ResolveModelContextWindowInput,
} from "./engine/context-window.ts";
export { createDefaultModelCatalog } from "./engine/model-catalog-default.ts";
export {
  ModelCatalog,
  defaultModelCatalogCachePath,
  lookupCatalogContextWindow,
  lookupCatalogModelEntry,
  trimModelCatalog,
  HOST_MODEL_WINDOW_KINDS,
  MODEL_CATALOG_REFRESH_RESULTS,
  MODEL_CATALOG_SCHEMA_VERSION,
  MODEL_CATALOG_SNAPSHOT,
} from "./engine/model-catalog.ts";
export type {
  HostModelWindowKind,
  HostModelWindowLookup,
  ModelCatalogData,
  ModelCatalogEntry,
  ModelCatalogLimit,
  ModelCatalogOptions,
  ModelCatalogReasoningOption,
  ModelCatalogRefreshResult,
} from "./engine/model-catalog.ts";
export {
  compactMessages,
  findTurnBoundaries,
  SUMMARY_PREFIX,
  SUMMARY_ACK,
} from "./engine/compactor.ts";
export type { CompactionInput, CompactionResult } from "./engine/compactor.ts";
export { ROLL_RESOURCE_HINTS_META_KEY, buildAgentToolset } from "./tool-bridge/build-tools.ts";
export type {
  AgentToolSource,
  SourceTool,
  ApprovalRequest,
  ToolBridgeContext,
  BuiltToolset,
} from "./tool-bridge/build-tools.ts";
export type { SessionBashSettings } from "./tool-bridge/bash-tool.ts";
export {
  type CommandClassifier,
  type CommandClassification,
  COMMAND_CLASSIFICATIONS,
  unknownCommandClassifier,
} from "./types/command-classification.ts";
export { ruleBasedClassifier } from "./bash/classifier/index.ts";
export {
  buildPowerShellEncodedCommand,
  resolveShellProfile,
  SHELL_PROFILE_IDS,
  SHELL_TOOL_NAMES,
} from "./bash/profile.ts";
export type {
  ShellProfile,
  ShellProfileId,
  ShellKillOptions,
  ShellProfileResolutionDeps,
  ShellProfileResolutionResult,
  ShellSpawnSpec,
  ShellToolName,
} from "./bash/profile.ts";
export {
  buildSessionExecToolset,
  EXEC_COMMAND_ID,
  EXEC_LIST_ID,
  EXEC_POLL_ID,
  type SessionExecSettings,
} from "./tool-bridge/session-exec-tool.ts";
export { ToolRegistry } from "./tool-bridge/naming.ts";
export type { ToolRoute } from "./tool-bridge/naming.ts";
export {
  TOOL_RESOURCE_ACCESS_MODES,
  TOOL_RESOURCE_HINT_KINDS,
} from "./tool-bridge/tool-execution-coordinator.ts";
export type {
  ToolResourceAccess,
  ToolResourceAccessMode,
  ToolResourceHint,
  ToolResourceHintKind,
} from "./tool-bridge/tool-execution-coordinator.ts";
export {
  TOOL_CANCELLATION_EXECUTION_STATES,
  TOOL_OUTCOME_KINDS,
  normalizeToolResult,
  readToolOutcome,
} from "./tool-bridge/normalize-result.ts";
export type {
  NormalizedToolResult,
  ToolCancellationExecutionState,
  ToolModelOutput,
  ToolOutcome,
  ToolOutcomeKind,
} from "./tool-bridge/normalize-result.ts";
export {
  DELETE_SCHEDULED_THREAD_OUTCOMES,
  ThreadStore,
  defaultThreadsDir,
  expandTilde,
} from "./store/thread-store.ts";
export { stripCancelledTurnRecoveryMessages } from "./engine/cancelled-turn-recovery.ts";
export type { AcceptedTurnInput, TurnInputSkillCheckpoint } from "./store/turn-input.ts";
export type { ThreadStoreOptions } from "./store/thread-store.ts";
export type {
  AppendMessagesOptions,
  CompactThreadLibraryOptions,
  CompactThreadLibraryResult,
  DeleteScheduledThreadOutcome,
  PruneOrphanScheduledThreadsInput,
  PruneOrphanScheduledThreadsResult,
  ReadTranscriptTurnContextOptions,
  ScheduledThreadMatch,
  ThreadRecord,
  CreateThreadInput,
  ListThreadsOptions,
  ThreadSnapshot,
  ForkThreadSnapshotInput,
  ToolExecutionTimestampEntry,
  TranscriptTurnBoundary,
  TranscriptTurnContext,
  TranscriptTurnContextNode,
} from "./store/thread-store.ts";
export {
  THREAD_ORIGIN_KINDS,
  threadOriginSchema,
  scheduledThreadOriginSchema,
  threadDerivedFromSchema,
} from "./store/thread-origin.ts";
export type {
  ThreadOrigin,
  ScheduledThreadOrigin,
  ThreadDerivedFrom,
} from "./store/thread-origin.ts";
export {
  SCHEDULE_LEDGER_READ_STATUSES,
  ScheduleStore,
  readScheduleLedger,
  readScheduleOccupancy,
} from "./scheduler/schedule-store.ts";
export type {
  ScheduleStoreOptions,
  ClaimDueInput,
  ScheduleLedgerReadResult,
  ScheduleLedgerReadStatus,
} from "./scheduler/schedule-store.ts";
export { SCHEDULER_LIMITS } from "./scheduler/limits.ts";
export { SCHEDULER_SCHEMA_VERSION } from "./scheduler/database-version.ts";
export {
  APPROVAL_PRECONDITION_KINDS,
  DEFAULT_APPROVAL_TTL_MS,
  MAX_APPROVAL_SUMMARY_CHARS,
  NON_REPLAYABLE_TOOL_KEYS,
  TOOL_REQUESTED_CONFIRMATION_REASON,
  canonicalizeApprovalInput,
  fileWriteApprovalPreconditionSchema,
  parseApprovalPreconditions,
  prepareScheduleApprovalActions,
  scheduleApprovalPreconditionsSchema,
  serializeApprovalPreconditions,
  summarizeApprovalAction,
} from "./scheduler/approval-utils.ts";
export type {
  CanonicalApprovalInputResult,
  FileWriteApprovalPrecondition,
  ParsedApprovalPreconditionsResult,
  PreparedScheduleApprovalAction,
  RawPendingApprovalAction,
  ScheduleApprovalPreconditions,
} from "./scheduler/approval-utils.ts";
export {
  TRIGGER_KINDS,
  ScheduleTriggerError,
  computeNextRunAtMs,
  computeFirstRunAtMs,
  createScheduleTrigger,
  scheduleTimingInputSchema,
  createIntervalTrigger,
  describeTrigger,
  formatDuration,
  formatInterval,
  parseIntervalText,
  parseMaxRunText,
  parseTriggerJson,
  triggerSpecSchema,
} from "./scheduler/trigger.ts";
export type { TriggerKind, TriggerSpec, ScheduleTimingInput } from "./scheduler/trigger.ts";
export {
  calendarScheduleSchema,
  calendarScheduleInputSchema,
  systemTimeZone,
} from "./scheduler/calendar.ts";
export type { CalendarSchedule, CalendarScheduleInput } from "./scheduler/calendar.ts";
export {
  BEGIN_APPROVAL_EXECUTION_OUTCOMES,
  CANCEL_INVOCATION_OUTCOMES,
  COMPLETE_INVOCATION_OUTCOMES,
  EXECUTOR_LIVENESS,
  INVOCATION_FAILURE_KINDS,
  INVOCATION_FAILURE_OUTCOMES,
  INVOCATION_LIVE_STATUSES,
  INVOCATION_MODES,
  INVOCATION_STATUSES,
  INVOCATION_TERMINAL_STATUSES,
  INVOCATION_TREE_LIVENESS,
  REJECT_APPROVAL_OUTCOMES,
  SCHEDULE_APPROVAL_CONTINUATION_STATUSES,
  SCHEDULE_APPROVAL_DECISIONS,
  SCHEDULE_APPROVAL_EXECUTION_STATUSES,
  SCHEDULE_COMPLETION_NOTIFICATION_MODES,
  TRACKED_LEADER_STATES,
  SCHEDULE_STATUSES,
  SCHEDULE_STORE_ERROR_CODES,
  ScheduleStoreError,
} from "./scheduler/types.ts";
export type {
  BeginApprovalExecutionOutcome,
  BeginApprovalExecutionResult,
  CancelInvocationOptions,
  CancelInvocationOutcome,
  ClaimedInvocation,
  CompleteInvocationInput,
  CompleteInvocationOutcome,
  CompleteInvocationStatus,
  CreateFollowUpApprovalsInput,
  CreateScheduleApprovalActionInput,
  CreateScheduleInput,
  EnqueueManualInvocationOptions,
  ExtendScheduleInput,
  FinishApprovalContinuationInput,
  FinishApprovalExecutionInput,
  ListScheduleApprovalsOptions,
  RejectApprovalOutcome,
  RejectApprovalResult,
  ScheduleApprovalContinuationStatus,
  ScheduleApprovalDecision,
  ScheduleApprovalExecutionStatus,
  ScheduleApprovalRecord,
  ScheduleExtensionRecord,
  ScheduleExtensionResult,
  ExecutorIdentity,
  ExecutorLiveness,
  ExecutorLivenessProbe,
  FailInvocationOptions,
  InvocationFailureKind,
  InvocationFailureOutcome,
  InvocationMode,
  InvocationRecord,
  InvocationStatus,
  InvocationTreeLiveness,
  InvocationTreeLivenessProbe,
  FinalizeCancellationInput,
  PersistedTrackedGroup,
  RecordInvocationTreeInput,
  RemoveScheduleOptions,
  ScheduleCompletionNotificationMode,
  ScheduleRecord,
  ScheduleStatus,
  ScheduleStoreErrorCode,
  TrackedLeaderState,
} from "./scheduler/types.ts";
export {
  SCHEDULE_TOOL_GRANT_LIMITS,
  SCHEDULE_TOOL_GRANT_MODES,
  derivePermanentGrantPatchFromApproval,
  describeScheduleToolGrants,
  matchesAllowedReadPath,
  matchesToolGrantPattern,
  mergeScheduleToolGrantPatch,
  normalizeScheduleToolGrants,
  parseScheduleToolGrantsJson,
  scheduleToolGrantPatternSchema,
  scheduleToolGrantsSchema,
  serializeScheduleToolGrants,
} from "./scheduler/tool-grants.ts";
export type {
  ApprovalPermanentGrantCandidate,
  PermanentGrantDerivation,
  ScheduleToolGrantMode,
  ScheduleToolGrantPatch,
  ScheduleToolGrants,
} from "./scheduler/tool-grants.ts";
export { DefaultToolPolicy } from "./policy/default-policy.ts";
export { ConfigurableToolPolicy } from "./policy/configurable-policy.ts";
export { ScheduleToolGrantPolicy } from "./policy/schedule-grant-policy.ts";
export type { ScheduleToolGrantPolicyOptions } from "./policy/schedule-grant-policy.ts";
export {
  UNATTENDED_CONFIRMATION_DENIED_REASON,
  UnattendedToolPolicy,
} from "./policy/unattended-policy.ts";
export type { UnattendedDeniedConfirmation } from "./policy/unattended-policy.ts";
export {
  CAPABILITY_HOST_MODES,
  CAPABILITY_TURN_ORIGIN_KINDS,
} from "./engine/capability-manifest.ts";
export type {
  CapabilityHostMode,
  CapabilityTurnOrigin,
  CapabilityExternalDynamicContext,
} from "./engine/capability-manifest.ts";
export type {
  ConfigurableToolPolicyOptions,
  ToolApprovalDefault,
  ToolApprovalOverrideAction,
} from "./policy/configurable-policy.ts";
export type {
  ToolPolicy,
  ToolPolicyContext,
  PolicyDecision,
  PolicyAction,
  ToolAnnotations,
} from "./types/policy.ts";
export { ApprovalGate } from "./approval/approval-gate.ts";
export type { ApprovalDecision } from "./approval/approval-gate.ts";
export { RuntimeServer } from "./server/runtime-server.ts";
export {
  DEFAULT_CLIENT_UI_REQUEST_TIMEOUT_MS,
  RuntimeClientRequestCancelledError,
  RuntimeClientRequestCoordinator,
  RuntimeClientRequestError,
  RuntimeClientRequestExpiredError,
  createRuntimeClientResponderId,
} from "./server/runtime-client-request-coordinator.ts";
export type {
  RuntimeClientRequest,
  RuntimeClientRequestCoordinatorOptions,
  RuntimeClientRequestOptions,
  RuntimeClientResponder,
  RuntimeClientResponderId,
} from "./server/runtime-client-request-coordinator.ts";
export { RuntimeService, RuntimeServiceError } from "./service/runtime-service.ts";
export { AttachmentStore } from "./service/attachment-store.ts";
export type { AttachmentStoreOptions, AttachmentStoreFailure } from "./service/attachment-store.ts";
export type {
  RuntimeClientUiRequester,
  RuntimeClientUiRequestInput,
  RuntimeServiceEngine,
  RuntimeServiceOptions,
  RuntimeServiceSession,
} from "./service/runtime-service.ts";
export { createStdioConnection } from "./server/transport/stdio.ts";
export { RpcMethod, EVENT_NOTIFICATION, isRequest } from "./server/protocol.ts";
export type {
  JsonRpcConnection,
  JsonRpcMessage,
  JsonRpcRequest,
  JsonRpcNotification,
  JsonRpcId,
} from "./server/protocol.ts";
export type {
  SessionEvent,
  SessionEventStage,
  SessionTokenUsage,
  ContextCompactionReason,
  ContextCompactionStrategy,
  ContextCompactionFailure,
} from "./types/events.ts";
export {
  createTurnCancellationMessage,
  readTurnCancellationReason,
  SESSION_CANCELLATION_REASONS,
  USER_CANCELLATION_ABORT_REASON,
} from "./types/cancellation.ts";
export type { SessionCancellationReason } from "./types/cancellation.ts";
export {
  APPROVAL_DIFF_PREVIEW_KEY,
  fileChangeDiffSchema,
  fileChangeDisplaySchema,
  getApprovalDiffPreview,
  getFileChangeDisplay,
} from "@roll-agent/protocol";
export type { FileChangeDiff, FileChangeDisplay, FileChangeKind } from "@roll-agent/protocol";

export { readScheduleHistory, readScheduleRun } from "./scheduler/schedule-store.ts";
export type {
  ReadScheduleHistoryOptions,
  ScheduleHistoryReadResult,
  ScheduleRunReadResult,
} from "./scheduler/schedule-store.ts";
export type {
  BackfillThreadReferenceInput,
  ListPrunableThreadReferencesOptions,
  RegisterThreadReferenceInput,
  ScheduleThreadReference,
  ScheduleThreadReferenceKey,
  ScheduleRunHistoryEntry,
  ScheduleHistoryTask,
} from "./scheduler/types.ts";
export {
  SESSION_OCCUPANCY_CAPABILITY,
  SessionOccupiedError,
  SessionClaims,
  canonicalSessionDatabasePath,
  type SessionClaim,
} from "./ownership/session-claims.ts";
export {
  inspectThreadLibrary,
  migrateThreadLibrary,
  ThreadLibraryMigrationRequiredError,
  THREAD_STORE_SCHEMA_VERSION,
  type ThreadLibraryPreflight,
} from "./store/thread-store.ts";

export { ModelConfigController } from "./service/model-config-controller.ts";
export type {
  ModelConfigControllerOptions,
  RuntimeModelConfigHost,
  RuntimeModelConfigReloadResult,
} from "./service/model-config-controller.ts";

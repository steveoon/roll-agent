import { readHistory, type TranscriptHistoryRequest } from "./transcript-history.ts";
import {
  SessionClaims,
  SessionOccupiedError,
  canonicalSessionDatabasePath,
  inspectSessionOccupancy,
  type SessionClaim,
} from "../ownership/session-claims.ts";
import type { SessionOwnershipHost } from "../host-contracts/session-ownership.ts";
import {
  SemanticLedger,
  SEMANTIC_LEDGER_SQL,
  contextRecoveryNoteSchema,
  type ContextRecoveryNote,
  type ContextRecoveryState,
  type SemanticLedgerRow,
} from "./semantic-ledger.ts";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  THREAD_LIBRARY_STATUSES,
  THREAD_STORE_BUSY_TIMEOUT_MS,
  THREAD_STORE_SCHEMA_VERSION,
  ThreadLibraryMigrationRequiredError,
  defaultThreadsDir,
  expandTilde,
  inspectThreadLibrary,
  type ThreadLibraryPreflight,
  type ThreadLibraryStatus,
} from "./thread-library-preflight.ts";
import { modelMessageSchema, type ModelMessage, type UserModelMessage } from "ai";
import {
  APP_OUTPUT_LIMITS,
  appOutputResultSchema,
  appOutputDescriptorSchema,
  describeAppOutput,
  type AppOutputResult,
  type AppOutputDescriptor,
  RUNTIME_V13_MAX_DURABLE_EVENT_RECORD_BYTES,
  RUNTIME_V13_MAX_DURABLE_EVENT_RECORDS,
  runtimeDurableEventV16Schema,
  runtimeEventCursorSchema,
  runtimeEventIdSchema,
  timestampSchema,
  type RuntimeDurableEventV13,
  type RuntimeDurableEventV16,
  type RuntimeEventCursor,
  type RuntimeEventId,
  type SessionOccupancy,
  threadWorkspaceSchema,
} from "@roll-agent/protocol";
import {
  parsePersistedToolExecutionRecord,
  prepareToolExecutionRecordForPersistence,
  prepareAppOutputForPersistence,
  redactSecretText,
  type ToolExecutionPersistenceMetadata,
  type ToolExecutionRecord,
  type ToolExecutionRecordId,
} from "../tool-bridge/tool-execution-record.ts";
import {
  TASK_SUMMARY_CHECKPOINT_VERSION,
  COMPACTION_TRANSCRIPT_COMPLETENESS,
  TRANSCRIPT_MESSAGE_PROVENANCES,
  UnsupportedCompactionCheckpointVersionError,
  archivedTranscriptMessageSchema,
  createSummaryCheckpoint,
  buildCompactionToolState,
  parseCompactionCheckpoint,
  type ArchivedTranscriptMessage,
  type CompactionCheckpoint,
  type CompactionCheckpointV3,
  type CompactionTranscript,
} from "../engine/compaction-checkpoint.ts";
import {
  listSemanticArchiveItems,
  semanticArchiveItemSchema,
  type SemanticArchiveItem,
} from "../engine/compaction-semantic-state.ts";
import {
  createLegacyCompactionTranscriptMessage,
  readCompactionSummaryPayload,
} from "../engine/compactor.ts";
import {
  ACTIVE_TOOL_PROTOCOL_REPAIR_STATUS,
  repairActiveToolProtocol,
} from "../engine/tool-protocol-repair.ts";
import { sanitizePersistedExplicitSkillCheckpoint } from "../engine/explicit-skill-context.ts";
import {
  threadOriginSchema,
  threadDerivedFromSchema,
  scheduledThreadOriginSchema,
  type ThreadOrigin,
  type ScheduledThreadOrigin,
  type ThreadDerivedFrom,
} from "./thread-origin.ts";

import {
  acceptedTurnInputSchema,
  turnInputIdSchema,
  turnInputSkillCheckpointSchema,
  type AcceptedTurnInput,
  type TurnInputSkillCheckpoint,
} from "./turn-input.ts";
import type { ExplicitSkillCheckpointV1 } from "../engine/explicit-skill-context.ts";

export {
  THREAD_LIBRARY_STATUSES,
  THREAD_STORE_SCHEMA_VERSION,
  ThreadLibraryMigrationRequiredError,
  defaultThreadsDir,
  expandTilde,
  inspectThreadLibrary,
  type ThreadLibraryPreflight,
  type ThreadLibraryStatus,
};
const SCHEMA_VERSION = THREAD_STORE_SCHEMA_VERSION;
const DEFAULT_TOOL_EXECUTION_LIMIT = 100;
const MAX_TOOL_EXECUTION_LIMIT = 500;
const DEFAULT_TRANSCRIPT_LIMIT = 50;
const MAX_TRANSCRIPT_LIST_LIMIT = 500;
const MAX_TRANSCRIPT_PAGE_LIMIT = 100;

export const TOOL_EXECUTION_RETENTION_POLICY = {
  maxBytesPerThread: 16 * 1_024 * 1_024,
  maxRecordsPerThread: 2_000,
  maxAgeMs: 30 * 24 * 60 * 60 * 1_000,
} as const;

export const RUNTIME_EVENT_RETENTION_POLICY = {
  maxBytesPerThread: RUNTIME_V13_MAX_DURABLE_EVENT_RECORD_BYTES,
  maxRecordsPerThread: RUNTIME_V13_MAX_DURABLE_EVENT_RECORDS,
  maxAgeMs: 30 * 24 * 60 * 60 * 1_000,
} as const;

export interface AppendRuntimeEventInput {
  readonly threadId: string;
  readonly turnId?: string;
  readonly timestamp: string;
  readonly event: RuntimeDurableEventV13 | RuntimeDurableEventV16;
}

export interface StoredRuntimeEvent {
  readonly eventId: RuntimeEventId;
  readonly cursor: RuntimeEventCursor;
  readonly threadSequence: number;
  readonly threadId: string;
  readonly turnId?: string;
  readonly timestamp: string;
  readonly event: RuntimeDurableEventV16;
}

export interface ResumeRuntimeEventsResult {
  readonly events: readonly StoredRuntimeEvent[];
  readonly throughCursor: RuntimeEventCursor | null;
  readonly replayedCount: number;
}

export class RuntimeEventCursorExpiredError extends Error {
  readonly cursor: RuntimeEventCursor | null;

  constructor(cursor: RuntimeEventCursor | null) {
    super("Runtime event cursor is older than the retained event prefix");
    this.name = "RuntimeEventCursorExpiredError";
    this.cursor = cursor;
  }
}

export class RuntimeEventCursorGapError extends Error {
  readonly cursor: RuntimeEventCursor;

  constructor(cursor: RuntimeEventCursor) {
    super("Runtime event cursor does not belong to the current Thread event log");
    this.name = "RuntimeEventCursorGapError";
    this.cursor = cursor;
  }
}

export const TRANSCRIPT_ENTRY_KINDS = ["message", "tool_execution", "legacy_context"] as const;
export type TranscriptEntryKind = (typeof TRANSCRIPT_ENTRY_KINDS)[number];
export type TranscriptCompleteness = (typeof COMPACTION_TRANSCRIPT_COMPLETENESS)[number];

export const TOOL_EXECUTION_CONTEXT_REPRESENTATIONS = {
  rawTranscript: "raw_transcript",
  recoveryEvidence: "recovery_evidence",
} as const;
const LEGACY_TOOL_EXECUTION_CONTEXT_REPRESENTATION = "legacy_assumed";
export type ToolExecutionContextRepresentation =
  (typeof TOOL_EXECUTION_CONTEXT_REPRESENTATIONS)[keyof typeof TOOL_EXECUTION_CONTEXT_REPRESENTATIONS];

export interface ToolExecutionContextCoverageInput {
  readonly executionIds: readonly ToolExecutionRecordId[];
  readonly representation: ToolExecutionContextRepresentation;
}

export interface AppendMessagesOptions {
  readonly toolExecutionCoverage?: ToolExecutionContextCoverageInput;
  readonly messageCreatedAt?: readonly string[];
}

export interface ThreadRecord {
  readonly id: string;
  readonly title: string | undefined;
  readonly model: string | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly origin: ThreadOrigin;
  readonly derivedFrom?: ThreadDerivedFrom;
  readonly workspace?: string;
}

export interface CreateThreadInput {
  readonly id?: string;
  readonly title?: string;
  readonly model?: string;
  readonly origin?: ThreadOrigin;
  readonly derivedFrom?: ThreadDerivedFrom;
  readonly workspace?: string;
}

export interface ListThreadsOptions {
  readonly origin?: ThreadOrigin["kind"];
  /** Undefined selects all workspaces; null selects unclassified history. */
  readonly workspace?: string | null;
}

export interface ForkThreadSnapshotInput {
  readonly id?: string;
  readonly title?: string;
  readonly model?: string;
  readonly workspace?: string;
}

export const DELETE_SCHEDULED_THREAD_OUTCOMES = {
  deleted: "deleted",
  missing: "missing",
  skipped: "skipped",
} as const;
export type DeleteScheduledThreadOutcome =
  (typeof DELETE_SCHEDULED_THREAD_OUTCOMES)[keyof typeof DELETE_SCHEDULED_THREAD_OUTCOMES];

export interface ScheduledThreadMatch {
  readonly scheduleId: string;
  readonly invocationId: string;
  readonly attempt: number;
  readonly ledgerDir?: string;
}

export interface PruneOrphanScheduledThreadsInput {
  readonly ledgerDir: string;
  readonly cutoffIso: string;
  readonly maxPerSchedule: number;
  readonly excludeThreadIds?: ReadonlySet<string>;
}

export interface PruneOrphanScheduledThreadsResult {
  readonly deletedIds: readonly string[];
  readonly skippedIds: readonly string[];
}

export interface CompactThreadLibraryOptions {
  readonly minFreelistBytes?: number;
  readonly minFreelistRatio?: number;
  readonly force?: boolean;
}

export interface CompactThreadLibraryResult {
  readonly compacted: boolean;
  readonly skippedBusy: boolean;
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly reclaimedBytes: number;
  readonly freelistBytes: number;
}

export interface ThreadSnapshot {
  readonly semanticLedger?: readonly SemanticLedgerRow[];
  readonly contextRecovery?: ContextRecoveryState;
  readonly contextRecoveryNotes?: readonly ContextRecoveryNote[];
  readonly turnInputs?: readonly AcceptedTurnInput[];
  readonly appOutputs?: readonly {
    readonly operationId: string;
    readonly result: AppOutputResult;
    readonly expiresAt: string;
  }[];
  readonly thread: ThreadRecord;
  readonly capturedAt: string;
  readonly messages: readonly ModelMessage[];
  readonly transcript: readonly ArchivedTranscriptMessage[];
  readonly toolExecutions: readonly SequencedToolExecutionRecord[];
  readonly checkpoints: readonly CompactionCheckpoint[];
  readonly transcriptCompleteness: TranscriptCompleteness;
  readonly nextToolExecutionSequence: number;
  readonly toolExecutionCoverage: readonly {
    readonly executionId: string;
    readonly representation: ToolExecutionContextRepresentation | "legacy_assumed";
    readonly transcriptSequence: number | null;
    readonly createdAt: string;
  }[];
}

interface ThreadRow {
  readonly id: string;
  readonly title: string | null;
  readonly model: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly origin_json?: string | null;
  readonly derived_from_json?: string | null;
  readonly workspace?: string | null;
}

interface ForeignKeyRow {
  readonly table: string;
  readonly from: string;
  readonly to: string;
  readonly on_delete: string;
}

interface ToolExecutionRow {
  readonly sequence: number;
  readonly record_json: string;
}

interface ToolExecutionTimestampRow {
  readonly sequence: number;
  readonly tool_call_id: string;
  readonly created_at: string;
  readonly transcript_sequence: number | null;
}

interface TranscriptTurnBoundaryRow {
  readonly sequence: number;
  readonly created_at: string;
}

interface TranscriptTurnContextNodeRow {
  readonly sequence: number;
  readonly role: string;
  readonly created_at: string;
  readonly tool_call_ids_json: string | null;
}

interface StoredToolExecutionMigrationRow {
  readonly storage_rowid: number;
  readonly record_json: string;
}

interface StoredMessageMigrationRow {
  readonly storage_rowid: number;
  readonly message_json: string;
}

interface ToolExecutionRetentionRow {
  readonly sequence: number;
}

interface ToolExecutionSequenceStateRow {
  readonly next_sequence: number;
}

interface TranscriptMessageRow {
  readonly sequence: number;
  readonly provenance: string;
  readonly created_at: string;
  readonly message_json: string;
}

function parseTranscriptMessageRow(row: TranscriptMessageRow): ArchivedTranscriptMessage {
  return archivedTranscriptMessageSchema.parse({
    sequence: row.sequence,
    provenance: row.provenance,
    createdAt: row.created_at,
    message: JSON.parse(row.message_json),
  });
}

interface CompactionCheckpointRow {
  readonly schema_version: number;
  readonly checkpoint_json: string;
}

interface TranscriptCompletenessRow {
  readonly completeness: string;
}

interface RuntimeEventStateRow {
  readonly event_log_id: string;
  readonly next_sequence: number;
  readonly retained_from_sequence: number;
  readonly retained_predecessor_event_id: string | null;
  readonly latest_event_id: string | null;
  readonly retained_count: number;
  readonly retained_bytes: number;
}

interface RuntimeEventRow {
  readonly thread_sequence: number;
  readonly event_id: string;
  readonly turn_id: string | null;
  readonly event_timestamp: string;
  readonly event_json: string;
  readonly app_output_json?: string | null;
}

interface RuntimeEventSequenceRow {
  readonly thread_sequence: number;
  readonly event_id: string;
}

interface RuntimeEventRetentionAggregateRow {
  readonly removed_count: number;
  readonly removed_bytes: number | null;
}

interface RuntimeEventRetentionBoundaryRow {
  readonly keep_from: number | null;
}

interface ParsedRuntimeEventCursor {
  readonly eventLogId: string;
  readonly threadSequence: number;
  readonly eventId: RuntimeEventId;
}

export type SequencedToolExecutionRecord = ToolExecutionRecord & {
  readonly sequence: number;
  /** Present for records loaded from the bounded durable ledger; absent for in-memory fallbacks. */
  readonly persistence?: ToolExecutionPersistenceMetadata;
};

export interface ListToolExecutionsOptions {
  readonly afterSequence?: number;
  readonly throughSequence?: number;
  readonly limit?: number;
  readonly toolCallId?: string;
}

export interface ListTranscriptMessagesOptions {
  readonly afterSequence?: number;
  readonly throughSequence?: number;
  readonly limit?: number;
}

export interface ListRecentEntriesOptions {
  readonly beforeSequence?: number;
  readonly limit?: number;
}

export interface RecentTranscriptMessagePage {
  readonly entries: readonly ArchivedTranscriptMessage[];
  readonly nextBeforeSequence: number | undefined;
}

export interface RecentToolExecutionPage {
  readonly entries: readonly SequencedToolExecutionRecord[];
  readonly nextBeforeSequence: number | undefined;
}

export interface ToolExecutionTimestampEntry {
  readonly sequence: number;
  readonly toolCallId: string;
  readonly createdAt: string;
  readonly coverageTranscriptSequence: number | null;
}

export interface TranscriptTurnBoundary {
  readonly sequence: number;
  readonly createdAt: string;
}

export interface TranscriptTurnContextNode {
  readonly sequence: number;
  readonly role: string;
  readonly createdAt: string;
  readonly toolCallIds: readonly string[];
}

export interface ReadTranscriptTurnContextOptions {
  readonly includeLeadingTurn?: boolean;
  readonly includeTrailingTurn?: boolean;
}

export interface TranscriptTurnContext {
  readonly leadingTurnNodes: readonly TranscriptTurnContextNode[];
  readonly trailingTurnNodes: readonly TranscriptTurnContextNode[];
  readonly nextUserAfterWindow: TranscriptTurnBoundary | undefined;
}

export interface CompactionEvidenceWatermarks {
  /** Highest append-only transcript sequence that was visible while building the draft. */
  readonly transcriptMessagesThroughSequence: number;
  /** Highest append-only Tool execution sequence that was visible while building the draft. */
  readonly toolExecutionsThroughSequence: number;
}

export interface CommitCompactionInput {
  readonly messages: readonly ModelMessage[];
  readonly expectedActiveMessages: readonly ModelMessage[];
  readonly expectedLatestCheckpointId: string | undefined;
  readonly summary: string;
  /** Synchronously validate the final model projection inside the CAS transaction. Must not mutate the store. */
  readonly validateCheckpoint?: (checkpoint: CompactionCheckpointV3) => void;
}

export interface ThreadSessionState {
  readonly messages: readonly ModelMessage[];
  readonly checkpoint: CompactionCheckpoint | undefined;
  readonly transcriptCompleteness: TranscriptCompleteness;
}

export type CheckpointTranscriptEntry =
  | {
      readonly kind: "message";
      readonly sequence: number;
      readonly provenance: ArchivedTranscriptMessage["provenance"];
      readonly createdAt: string;
      readonly message: ModelMessage;
    }
  | ({ readonly kind: "tool_execution" } & SequencedToolExecutionRecord)
  | {
      readonly kind: "legacy_context";
      /** 0 is checkpoint metadata; subsequent ordinals identify ledger items at that generation. */
      readonly sequence: number;
      readonly value:
        | {
            readonly checkpoint: CompactionCheckpoint;
            readonly memo?: string;
            readonly notes?: string;
          }
        | {
            readonly ledgerItem: SemanticArchiveItem;
            readonly generation: number;
            readonly status: string;
            readonly scope: string;
            readonly resolution: string | null;
          };
    };

export interface CheckpointTranscriptPage {
  readonly checkpointId: CompactionCheckpoint["id"];
  readonly kind: TranscriptEntryKind;
  readonly entries: readonly CheckpointTranscriptEntry[];
  readonly nextAfterSequence?: number;
  readonly previousCheckpointId?: CompactionCheckpoint["id"];
  readonly completeness: TranscriptCompleteness;
}

export interface ReadCheckpointTranscriptOptions {
  readonly checkpointId: string;
  readonly kind: TranscriptEntryKind;
  readonly afterSequence?: number;
  readonly limit?: number;
}

function messagesHaveThreadDeleteCascade(db: DatabaseSync): boolean {
  const foreignKeys = db
    .prepare("PRAGMA foreign_key_list(messages)")
    .all() as unknown as ForeignKeyRow[];
  return foreignKeys.some(
    (foreignKey) =>
      foreignKey.table === "threads" &&
      foreignKey.from === "thread_id" &&
      foreignKey.to === "id" &&
      foreignKey.on_delete.toUpperCase() === "CASCADE",
  );
}

function parseCompactionCheckpointRow(row: CompactionCheckpointRow): CompactionCheckpoint {
  if (
    Number.isInteger(row.schema_version) &&
    row.schema_version > TASK_SUMMARY_CHECKPOINT_VERSION
  ) {
    throw new UnsupportedCompactionCheckpointVersionError(row.schema_version);
  }
  if (!Number.isInteger(row.schema_version)) {
    throw new Error("Invalid persisted compaction checkpoint schema version");
  }
  const checkpoint = parseCompactionCheckpoint(JSON.parse(row.checkpoint_json));
  if (checkpoint.version !== row.schema_version) {
    throw new Error(
      `Compaction checkpoint schema version mismatch: row v${String(row.schema_version)}, payload v${String(checkpoint.version)}`,
    );
  }
  return checkpoint;
}

function normalizeDirectoryIdentity(dir: string): string {
  const resolved = resolve(expandTilde(dir));
  if (!existsSync(resolved)) return resolved;
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function readPragmaNumber(db: DatabaseSync, pragma: string): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get() as Readonly<Record<string, unknown>> | undefined;
  const value = row?.[pragma];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readSqlitePageStats(db: DatabaseSync): {
  readonly pageCount: number;
  readonly pageSize: number;
  readonly freelistCount: number;
} {
  return {
    pageCount: readPragmaNumber(db, "page_count"),
    pageSize: readPragmaNumber(db, "page_size"),
    freelistCount: readPragmaNumber(db, "freelist_count"),
  };
}

function toRecord(row: ThreadRow): ThreadRecord {
  return {
    id: row.id,
    title: row.title ?? undefined,
    model: row.model ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    origin: threadOriginSchema.parse(
      row.origin_json ? JSON.parse(row.origin_json) : { kind: "interactive" },
    ),
    ...(row.derived_from_json
      ? { derivedFrom: threadDerivedFromSchema.parse(JSON.parse(row.derived_from_json)) }
      : {}),
    ...(row.workspace == null ? {} : { workspace: threadWorkspaceSchema.parse(row.workspace) }),
  };
}

/** Only structured checkpoint references are rewritten; archived prose remains evidence. */
function remapSnapshotReferences(value: unknown, ids: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") return ids.get(value) ?? value;
  if (Array.isArray(value)) return value.map((item: unknown) => remapSnapshotReferences(item, ids));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, remapSnapshotReferences(item, ids)]),
    );
  }
  return value;
}

function createStoredRuntimeEventId(): RuntimeEventId {
  return runtimeEventIdSchema.parse(randomUUID());
}

function createStoredRuntimeEventCursor(
  eventLogId: string,
  threadSequence: number,
  eventId: RuntimeEventId,
): RuntimeEventCursor {
  return runtimeEventCursorSchema.parse(`rte1:${eventLogId}:${String(threadSequence)}:${eventId}`);
}

function parseStoredRuntimeEventCursor(cursor: string): ParsedRuntimeEventCursor | undefined {
  const parsed = runtimeEventCursorSchema.safeParse(cursor);
  if (!parsed.success) {
    return undefined;
  }
  const parts = parsed.data.split(":");
  const threadSequence = Number(parts[2]);
  const eventId = runtimeEventIdSchema.safeParse(parts[3]);
  if (
    parts[1] === undefined ||
    !Number.isSafeInteger(threadSequence) ||
    threadSequence < 0 ||
    !eventId.success
  ) {
    return undefined;
  }
  return {
    eventLogId: parts[1],
    threadSequence,
    eventId: eventId.data,
  };
}

function normalizeRuntimeEventTimestamp(timestamp: string): string {
  return new Date(Date.parse(timestampSchema.parse(timestamp))).toISOString();
}

function parseRuntimeEventRow(
  eventLogId: string,
  threadId: string,
  row: RuntimeEventRow,
): StoredRuntimeEvent {
  const eventId = runtimeEventIdSchema.parse(row.event_id);
  const event = runtimeDurableEventV16Schema.parse(JSON.parse(row.event_json));
  return {
    eventId,
    cursor: createStoredRuntimeEventCursor(eventLogId, row.thread_sequence, eventId),
    threadSequence: row.thread_sequence,
    threadId,
    ...(row.turn_id === null ? {} : { turnId: row.turn_id }),
    timestamp: row.event_timestamp,
    event:
      event.type === "tool.completed" && row.app_output_json != null
        ? { ...event, appOutput: appOutputDescriptorSchema.parse(JSON.parse(row.app_output_json)) }
        : event,
  };
}

export interface ThreadStoreOptions {
  readonly now?: () => Date;
  readonly readOnly?: boolean;
  /** Back up and migrate known older schemas on writable open; requires ownership. */
  readonly migrateOnOpen?: boolean;
  readonly ownership?: SessionOwnershipHost;
  /** Advisory liveness probe for read-only browsing; does not grant write ownership. */
  readonly ownershipProbe?: Pick<SessionOwnershipHost, "probe">;
}

export class ThreadStore {
  /** Verified pre-upgrade backup created by this open; null when no migration ran. */
  readonly migrationBackupPath: string | null = null;
  private readonly db: DatabaseSync;
  private readonly databasePath: string;
  private readonly ownershipProbe: Pick<SessionOwnershipHost, "probe">;
  private readonly now: () => Date;
  private readonly readOnly: boolean;
  private readonly claims: SessionClaims | undefined;
  private readonly sessionReservations = new Map<string, string>();
  private toolExecutionsTableExists: boolean | undefined;
  private toolExecutionCoverageTableExists: boolean | undefined;

  constructor(dir: string = defaultThreadsDir(), options: ThreadStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.readOnly = options.readOnly ?? false;
    const resolved = expandTilde(dir);
    this.databasePath = resolve(resolved, "threads.db");
    this.ownershipProbe = options.ownershipProbe ?? options.ownership ?? { probe: () => "unknown" };
    this.claims = undefined;
    if (options.readOnly) {
      this.db = new DatabaseSync(resolve(resolved, "threads.db"), { readOnly: true });
      try {
        this.db.exec(
          `PRAGMA busy_timeout = ${String(THREAD_STORE_BUSY_TIMEOUT_MS)}; PRAGMA query_only = ON;`,
        );
        const version = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
        if (version.user_version > SCHEMA_VERSION) {
          throw new Error(`Unsupported ThreadStore schema v${String(version.user_version)}`);
        }
      } catch (error) {
        this.db.close();
        throw error;
      }
      return;
    }
    if (options.migrateOnOpen === true && options.ownership === undefined) {
      throw new Error("Automatic history migration requires session ownership");
    }
    if (!existsSync(resolved)) {
      mkdirSync(resolved, { recursive: true, mode: 0o700 });
    }
    if (process.platform !== "win32") {
      // The bounded ledger still contains operational evidence. Keep both an existing configured
      // directory and newly created stores private instead of relying on the host umask.
      chmodSync(resolved, 0o700);
    }
    this.claims =
      options.ownership === undefined
        ? undefined
        : new SessionClaims(resolve(resolved, "threads.db"), options.ownership);
    const databasePath = this.claims?.databasePath ?? resolve(resolved, "threads.db");
    let opened: DatabaseSync | undefined;
    let stagedFreshPath: string | undefined;
    let releaseInitialization: ReturnType<SessionClaims["beginLibraryInitialization"]> | undefined;
    try {
      let createFreshLibrary = false;
      releaseInitialization = this.claims?.beginLibraryInitialization(() => {
        const inspection = inspectThreadLibrary(resolved);
        if (
          options.migrateOnOpen === true &&
          inspection.status === "needs_migration" &&
          inspection.schemaVersion !== null &&
          inspection.schemaVersion > 0
        ) {
          createFreshLibrary = false;
          return true;
        }
        if (inspection.status !== "current" && inspection.status !== "new") {
          throw new ThreadLibraryMigrationRequiredError(inspection);
        }
        createFreshLibrary = inspection.status === "new";
        return createFreshLibrary;
      });
      if (createFreshLibrary) {
        // Stage brand-new libraries in a private sibling file and publish atomically once
        // PRAGMA user_version = SCHEMA_VERSION is committed, so concurrent read-only
        // inspectThreadLibrary() probes never observe a transient 0-byte v0 threads.db.
        stagedFreshPath = `${databasePath}.init-${randomUUID()}.sqlite`;
        const reserved = openSync(stagedFreshPath, "wx", 0o600);
        closeSync(reserved);
        this.db = opened = new DatabaseSync(stagedFreshPath);
        if (process.platform !== "win32") chmodSync(stagedFreshPath, 0o600);
        this.init(true, options.migrateOnOpen === true);
        opened.close();
        opened = undefined;
        if (existsSync(databasePath)) {
          throw new Error(
            `ThreadStore library appeared unexpectedly during initialization: ${databasePath}`,
          );
        }
        renameSync(stagedFreshPath, databasePath);
        stagedFreshPath = undefined;
      }
      this.db = opened = new DatabaseSync(databasePath);
      if (process.platform !== "win32") chmodSync(databasePath, 0o600);
      this.migrationBackupPath = this.init(
        options.ownership !== undefined,
        options.migrateOnOpen === true,
      );
    } catch (error) {
      try {
        opened?.close();
      } catch {
        // Preserve initiating error.
      }
      if (stagedFreshPath !== undefined) {
        removeStagedFreshDatabase(stagedFreshPath);
      }
      releaseInitialization?.();
      this.claims?.close();
      throw error;
    } finally {
      releaseInitialization?.();
    }
  }

  private init(coordinated = false, migrateOnOpen = false): string | null {
    // v4 rewrites and prunes legacy secret-bearing evidence. Secure deletion overwrites removed
    // cells instead of leaving recoverable payloads on SQLite freelist pages.
    this.db.exec(
      `PRAGMA busy_timeout = ${String(THREAD_STORE_BUSY_TIMEOUT_MS)};
       PRAGMA foreign_keys = ON;
       PRAGMA secure_delete = ON;`,
    );
    const initialVersion = this.db.prepare("PRAGMA user_version").get()?.user_version;
    if (typeof initialVersion !== "number") throw new Error("Invalid ThreadStore schema version");
    if (initialVersion > SCHEMA_VERSION) {
      throw new Error(
        `ThreadStore schema v${String(initialVersion)} 高于当前支持的 v${String(SCHEMA_VERSION)}`,
      );
    }

    // Current-schema initialization must not prune or repair other threads behind their owners.
    if (coordinated && initialVersion === SCHEMA_VERSION) return null;
    if (coordinated && initialVersion !== 0 && !migrateOnOpen) {
      throw new Error("Existing history requires explicit backed-up migration");
    }
    let backupPath: string | null = null;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Recheck after acquiring the primary write lock. Keep it until COMMIT so even a
      // SQLite writer outside the ownership protocol cannot write between backup and DDL.
      const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
      if (typeof version !== "number" || version > SCHEMA_VERSION) {
        throw new Error("Unsupported ThreadStore schema version");
      }
      if (coordinated && version === SCHEMA_VERSION) {
        this.db.exec("COMMIT");
        return null;
      }
      const versionRow = { user_version: version };
      backupPath =
        migrateOnOpen && version > 0 && version < SCHEMA_VERSION
          ? createThreadLibraryBackup(this.databasePath, version)
          : null;
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS threads (
         id TEXT PRIMARY KEY,
         title TEXT,
         model TEXT,
         created_at TEXT NOT NULL,
         updated_at TEXT NOT NULL
       );
       CREATE TABLE IF NOT EXISTS messages (
         thread_id TEXT NOT NULL,
         idx INTEGER NOT NULL,
         role TEXT NOT NULL,
         content_json TEXT NOT NULL,
         created_at TEXT NOT NULL,
         PRIMARY KEY (thread_id, idx),
         FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
      );`,
      );
      if (versionRow.user_version < 7) {
        const columns = this.db.prepare("PRAGMA table_info(threads)").all();
        for (const column of ["origin_json", "derived_from_json"] as const) {
          if (!columns.some((existing) => existing.name === column)) {
            this.db.exec(`ALTER TABLE threads ADD COLUMN ${column} TEXT`);
          }
        }
      }
      if (versionRow.user_version < 12) {
        const columns = this.db.prepare("PRAGMA table_info(threads)").all();
        if (!columns.some((column) => column.name === "workspace")) {
          this.db.exec("ALTER TABLE threads ADD COLUMN workspace TEXT");
        }
      }
      if (!messagesHaveThreadDeleteCascade(this.db)) {
        this.db.exec(
          `CREATE TABLE messages_with_thread_fk (
             thread_id TEXT NOT NULL,
             idx INTEGER NOT NULL,
             role TEXT NOT NULL,
             content_json TEXT NOT NULL,
             created_at TEXT NOT NULL,
             PRIMARY KEY (thread_id, idx),
             FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
           );
           INSERT INTO messages_with_thread_fk
             (thread_id, idx, role, content_json, created_at)
             SELECT messages.thread_id, messages.idx, messages.role,
                    messages.content_json, messages.created_at
               FROM messages
               INNER JOIN threads ON threads.id = messages.thread_id;
           DROP TABLE messages;
           ALTER TABLE messages_with_thread_fk RENAME TO messages;`,
        );
      }
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS tool_executions (
             thread_id TEXT NOT NULL,
             sequence INTEGER NOT NULL,
             id TEXT NOT NULL,
             tool_call_id TEXT NOT NULL,
             agent_name TEXT NOT NULL,
             tool_name TEXT NOT NULL,
             record_json TEXT NOT NULL,
             created_at TEXT NOT NULL,
             PRIMARY KEY (thread_id, id),
             UNIQUE (thread_id, sequence),
             FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
           );
           CREATE TABLE IF NOT EXISTS operation_app_outputs (
             thread_id TEXT NOT NULL,
             operation_id TEXT NOT NULL,
             result_json TEXT NOT NULL,
             descriptor_json TEXT NOT NULL,
             byte_length INTEGER NOT NULL,
             expires_at TEXT NOT NULL,
             PRIMARY KEY (thread_id, operation_id),
             FOREIGN KEY (thread_id, operation_id) REFERENCES tool_executions(thread_id, id) ON DELETE CASCADE
           );
           CREATE INDEX IF NOT EXISTS idx_tool_executions_thread_call
             ON tool_executions(thread_id, tool_call_id, sequence);
           CREATE TABLE IF NOT EXISTS thread_tool_execution_state (
             thread_id TEXT PRIMARY KEY,
             next_sequence INTEGER NOT NULL CHECK (next_sequence >= 0),
             FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
           );
           CREATE TABLE IF NOT EXISTS transcript_messages (
             thread_id TEXT NOT NULL,
             sequence INTEGER NOT NULL,
             role TEXT NOT NULL,
             message_json TEXT NOT NULL,
             provenance TEXT NOT NULL CHECK (provenance IN ('native', 'legacy_snapshot')),
             created_at TEXT NOT NULL,
             PRIMARY KEY (thread_id, sequence),
             FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
           );
           CREATE TABLE IF NOT EXISTS thread_turn_inputs (
             thread_id TEXT NOT NULL,
             input_id TEXT NOT NULL,
             transcript_sequence INTEGER NOT NULL,
             skill_checkpoint_json TEXT,
             created_at TEXT NOT NULL,
             PRIMARY KEY (thread_id, input_id),
             UNIQUE (thread_id, transcript_sequence),
             FOREIGN KEY (thread_id, transcript_sequence)
               REFERENCES transcript_messages(thread_id, sequence) ON DELETE CASCADE
           );
           CREATE TABLE IF NOT EXISTS thread_transcript_state (
             thread_id TEXT PRIMARY KEY,
             completeness TEXT NOT NULL CHECK (completeness IN ('complete', 'legacy_snapshot')),
             FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
           );
           CREATE TABLE IF NOT EXISTS tool_execution_context_coverage (
             thread_id TEXT NOT NULL,
             execution_id TEXT NOT NULL,
             representation TEXT NOT NULL
               CHECK (representation IN ('raw_transcript', 'recovery_evidence', 'legacy_assumed')),
             transcript_sequence INTEGER,
             created_at TEXT NOT NULL,
             PRIMARY KEY (thread_id, execution_id),
             CHECK (
               (representation = 'legacy_assumed' AND transcript_sequence IS NULL)
               OR (representation <> 'legacy_assumed' AND transcript_sequence IS NOT NULL)
             ),
             FOREIGN KEY (thread_id, execution_id)
               REFERENCES tool_executions(thread_id, id) ON DELETE CASCADE,
             FOREIGN KEY (thread_id, transcript_sequence)
               REFERENCES transcript_messages(thread_id, sequence) ON DELETE CASCADE
           );
           CREATE TABLE IF NOT EXISTS compaction_checkpoints (
             id TEXT PRIMARY KEY,
             thread_id TEXT NOT NULL,
             generation INTEGER NOT NULL,
             schema_version INTEGER NOT NULL,
             message_from_sequence INTEGER NOT NULL,
             message_through_sequence INTEGER NOT NULL,
             tool_from_sequence INTEGER NOT NULL,
             tool_through_sequence INTEGER NOT NULL,
             checkpoint_json TEXT NOT NULL,
             created_at TEXT NOT NULL,
             UNIQUE (thread_id, generation),
             FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
           );
           CREATE INDEX IF NOT EXISTS idx_compaction_checkpoints_thread_generation
             ON compaction_checkpoints(thread_id, generation DESC);
           CREATE TABLE IF NOT EXISTS thread_runtime_event_state (
             thread_id TEXT PRIMARY KEY,
             event_log_id TEXT NOT NULL UNIQUE,
             next_sequence INTEGER NOT NULL CHECK (next_sequence >= 0),
             retained_from_sequence INTEGER NOT NULL
               CHECK (retained_from_sequence >= 0 AND retained_from_sequence <= next_sequence),
             retained_predecessor_event_id TEXT,
             latest_event_id TEXT,
             retained_count INTEGER NOT NULL CHECK (retained_count >= 0),
             retained_bytes INTEGER NOT NULL CHECK (retained_bytes >= 0),
             CHECK (
               (next_sequence = 0
                 AND retained_from_sequence = 0
                 AND retained_predecessor_event_id IS NULL
                 AND latest_event_id IS NULL)
               OR (next_sequence > 0 AND latest_event_id IS NOT NULL)
             ),
             CHECK (
               (retained_from_sequence = 0 AND retained_predecessor_event_id IS NULL)
               OR (retained_from_sequence > 0 AND retained_predecessor_event_id IS NOT NULL)
             ),
             FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
           );
           CREATE TABLE IF NOT EXISTS runtime_events (
             thread_id TEXT NOT NULL,
             thread_sequence INTEGER NOT NULL CHECK (thread_sequence >= 0),
             event_id TEXT NOT NULL UNIQUE,
             turn_id TEXT,
             event_timestamp TEXT NOT NULL,
             event_json TEXT NOT NULL,
             size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
             created_at TEXT NOT NULL,
             PRIMARY KEY (thread_id, thread_sequence),
             FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
           );
           CREATE INDEX IF NOT EXISTS idx_runtime_events_thread_created
             ON runtime_events(thread_id, created_at, thread_sequence);`,
      );
      if (
        !this.db
          .prepare("PRAGMA table_info(runtime_events)")
          .all()
          .some((column) => column.name === "app_output_json")
      ) {
        this.db.exec("ALTER TABLE runtime_events ADD COLUMN app_output_json TEXT");
      }
      this.db.exec(
        `INSERT OR IGNORE INTO thread_tool_execution_state (thread_id, next_sequence)
           SELECT id, 0 FROM threads;
         UPDATE thread_tool_execution_state
            SET next_sequence = MAX(
              next_sequence,
              COALESCE((
                SELECT MAX(tool_executions.sequence) + 1
                  FROM tool_executions
                 WHERE tool_executions.thread_id = thread_tool_execution_state.thread_id
              ), 0)
            );`,
      );
      if (versionRow.user_version < 3) {
        this.db.exec(
          `INSERT OR IGNORE INTO thread_transcript_state (thread_id, completeness)
             SELECT id, 'legacy_snapshot' FROM threads;
           INSERT OR IGNORE INTO transcript_messages
             (thread_id, sequence, role, message_json, provenance, created_at)
             SELECT thread_id, idx, role, content_json, 'legacy_snapshot', created_at
               FROM messages;`,
        );
      }
      if (versionRow.user_version < 4) {
        this.migrateToolExecutionPersistenceInTransaction();
        this.migrateExplicitSkillCheckpointPersistenceInTransaction();
      }
      if (versionRow.user_version < 6) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO tool_execution_context_coverage
               (thread_id, execution_id, representation, transcript_sequence, created_at)
             SELECT thread_id, id, ?, NULL, created_at
               FROM tool_executions`,
          )
          .run(LEGACY_TOOL_EXECUTION_CONTEXT_REPRESENTATION);
      }
      this.db.exec(SEMANTIC_LEDGER_SQL);
      if (versionRow.user_version < 9) {
        const ledger = new SemanticLedger(this.db);
        const rows = this.db
          .prepare(
            "SELECT thread_id, schema_version, checkpoint_json FROM compaction_checkpoints ORDER BY generation",
          )
          .all();
        for (const row of rows) {
          if (typeof row.thread_id !== "string" || typeof row.checkpoint_json !== "string") {
            continue;
          }
          let checkpoint: CompactionCheckpoint;
          try {
            checkpoint = parseCompactionCheckpointRow({
              schema_version: Number(row.schema_version),
              checkpoint_json: row.checkpoint_json,
            });
          } catch (error) {
            if (error instanceof UnsupportedCompactionCheckpointVersionError) throw error;
            // A corrupt historical checkpoint must not prevent recovering valid rows.
            this.db
              .prepare(
                "UPDATE thread_transcript_state SET completeness = 'legacy_snapshot' WHERE thread_id = ?",
              )
              .run(row.thread_id);
            continue;
          }
          if (checkpoint.version !== 2) continue;
          const latest = this.getLatestCheckpoint(row.thread_id);
          ledger.append(
            row.thread_id,
            checkpoint.generation,
            checkpoint.version === 2
              ? (checkpoint.semanticState.scopeId ?? checkpoint.semanticState.goal?.id ?? "initial")
              : "legacy",
            checkpoint.transcript.toolExecutions.throughSequence,
            listSemanticArchiveItems(checkpoint.semanticState),
            latest?.id !== checkpoint.id,
          );
        }
      }
      this.initializeMissingRuntimeEventStatesInTransaction();
      if (!migrateOnOpen) {
        const retentionNow = this.now().toISOString();
        this.enforceAllToolExecutionRetentionInTransaction(retentionNow);
        this.enforceAllRuntimeEventRetentionInTransaction(retentionNow);
      }
      this.db.exec(`PRAGMA user_version = ${String(SCHEMA_VERSION)};`);
      this.db.exec("COMMIT");
      return backupPath;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `History migration failed and rollback could not be verified${backupPath === null ? "" : `; backup retained: ${backupPath}`}`,
          { cause: error },
        );
      }
      if (backupPath !== null) discardFailedThreadLibraryBackup(backupPath, error);
      throw error;
    }
  }

  private migrateToolExecutionPersistenceInTransaction(): void {
    const selectBatch = this.db.prepare(
      `SELECT rowid AS storage_rowid, record_json
         FROM tool_executions
        WHERE rowid > ?
        ORDER BY rowid ASC
        LIMIT 100`,
    );
    const update = this.db.prepare(
      `UPDATE tool_executions
          SET tool_call_id = ?, agent_name = ?, tool_name = ?, record_json = ?, created_at = ?
        WHERE rowid = ?`,
    );
    let afterRowId = 0;
    while (true) {
      const rows = selectBatch.all(afterRowId) as unknown as StoredToolExecutionMigrationRow[];
      if (rows.length === 0) {
        break;
      }
      for (const row of rows) {
        const persisted = parsePersistedToolExecutionRecord(JSON.parse(row.record_json));
        update.run(
          persisted.toolCallId,
          persisted.agentName,
          persisted.toolName,
          JSON.stringify(persisted),
          persisted.createdAt,
          row.storage_rowid,
        );
        afterRowId = row.storage_rowid;
      }
    }
  }

  private enforceAllToolExecutionRetentionInTransaction(now: string): void {
    const threadRows = this.db
      .prepare("SELECT DISTINCT thread_id AS id FROM tool_executions")
      .all() as unknown as ReadonlyArray<{ readonly id: string }>;
    for (const { id } of threadRows) {
      this.enforceAppOutputRetention(id);
      this.enforceToolExecutionRetentionInTransaction(id, now);
    }
  }

  private migrateExplicitSkillCheckpointPersistenceInTransaction(): void {
    const targets = [
      { table: "messages", column: "content_json" },
      { table: "transcript_messages", column: "message_json" },
    ] as const;
    for (const target of targets) {
      const rows = this.db
        .prepare(
          `SELECT rowid AS storage_rowid, ${target.column} AS message_json
             FROM ${target.table}
            WHERE ${target.column} LIKE '%"modelUserContent"%'`,
        )
        .all() as unknown as StoredMessageMigrationRow[];
      const update = this.db.prepare(
        `UPDATE ${target.table} SET ${target.column} = ? WHERE rowid = ?`,
      );
      for (const row of rows) {
        const message = modelMessageSchema.parse(JSON.parse(row.message_json));
        const sanitized = sanitizePersistedExplicitSkillCheckpoint(message);
        update.run(JSON.stringify(sanitized), row.storage_rowid);
      }
    }
  }

  private initializeMissingRuntimeEventStatesInTransaction(): void {
    const rows = this.db
      .prepare(
        `SELECT threads.id
           FROM threads
           LEFT JOIN thread_runtime_event_state
             ON thread_runtime_event_state.thread_id = threads.id
          WHERE thread_runtime_event_state.thread_id IS NULL`,
      )
      .all() as unknown as ReadonlyArray<{ readonly id: string }>;
    const insert = this.db.prepare(
      `INSERT INTO thread_runtime_event_state
         (thread_id, event_log_id, next_sequence, retained_from_sequence,
          retained_predecessor_event_id, latest_event_id, retained_count, retained_bytes)
       VALUES (?, ?, 0, 0, NULL, NULL, 0, 0)`,
    );
    for (const row of rows) {
      insert.run(row.id, randomUUID());
    }
  }

  private enforceAllRuntimeEventRetentionInTransaction(now: string): void {
    const rows = this.db
      .prepare("SELECT thread_id AS id FROM thread_runtime_event_state")
      .all() as unknown as ReadonlyArray<{ readonly id: string }>;
    for (const row of rows) {
      this.enforceRuntimeEventRetentionInTransaction(row.id, now);
    }
  }

  createThread(input: CreateThreadInput = {}): string {
    const id = input.id ?? randomUUID();
    return this.withThreadWrite(id, () => this.createThreadOwned({ ...input, id }));
  }

  private createThreadOwned(input: CreateThreadInput = {}): string {
    const id = input.id ?? randomUUID();
    if (this.readOnly) throw new Error("ThreadStore is read-only");

    const now = this.now().toISOString();
    const origin = threadOriginSchema.parse(input.origin ?? { kind: "interactive" });
    const derivedFrom =
      input.derivedFrom === undefined
        ? undefined
        : threadDerivedFromSchema.parse(input.derivedFrom);
    const workspace =
      input.workspace === undefined ? null : threadWorkspaceSchema.parse(input.workspace);
    this.db.exec("SAVEPOINT create_thread");
    try {
      this.db
        .prepare(
          "INSERT INTO threads (id, title, model, created_at, updated_at, origin_json, derived_from_json, workspace) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          input.title ?? null,
          input.model ?? null,
          now,
          now,
          JSON.stringify(origin),
          derivedFrom === undefined ? null : JSON.stringify(derivedFrom),
          workspace,
        );
      this.db
        .prepare("INSERT INTO thread_transcript_state (thread_id, completeness) VALUES (?, ?)")
        .run(id, COMPACTION_TRANSCRIPT_COMPLETENESS[0]);
      this.db
        .prepare("INSERT INTO thread_tool_execution_state (thread_id, next_sequence) VALUES (?, 0)")
        .run(id);
      this.db
        .prepare(
          `INSERT INTO thread_runtime_event_state
           (thread_id, event_log_id, next_sequence, retained_from_sequence,
            retained_predecessor_event_id, latest_event_id, retained_count, retained_bytes)
         VALUES (?, ?, 0, 0, NULL, NULL, 0, 0)`,
        )
        .run(id, randomUUID());
      this.db.exec("RELEASE create_thread");
      return id;
    } catch (error) {
      this.db.exec("ROLLBACK TO create_thread; RELEASE create_thread");
      throw error;
    }
  }

  hasThread(id: string): boolean {
    return this.db.prepare("SELECT 1 FROM threads WHERE id = ?").get(id) !== undefined;
  }

  getThread(id: string): ThreadRecord | undefined {
    const row = this.db.prepare("SELECT * FROM threads WHERE id = ?").get(id) as
      | ThreadRow
      | undefined;
    return row ? toRecord(row) : undefined;
  }

  /** Advisory status only; writable resume must still acquire its atomic session claim. */
  inspectSessionOccupancy(id: string): SessionOccupancy {
    return (
      this.claims?.inspect(id) ??
      inspectSessionOccupancy(this.databasePath, id, this.ownershipProbe)
    );
  }

  listThreads(options: ListThreadsOptions = {}): ThreadRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM threads ORDER BY updated_at DESC, rowid DESC")
      .all() as unknown as ThreadRow[];
    return rows
      .map(toRecord)
      .filter(
        (record) =>
          (options.origin === undefined || record.origin.kind === options.origin) &&
          (options.workspace === undefined || (record.workspace ?? null) === options.workspace),
      );
  }

  /** Backfill only legacy rows; an explicit source is immutable, including interactive. */
  backfillScheduledOrigin(threadId: string, origin: ScheduledThreadOrigin): boolean {
    if (this.readOnly) throw new Error("ThreadStore is read-only");
    if (
      this.db
        .prepare("SELECT 1 FROM threads WHERE id = ? AND origin_json IS NULL")
        .get(threadId) === undefined
    ) {
      return false;
    }
    return this.withThreadWrite(threadId, () =>
      this.backfillScheduledOriginOwned(threadId, origin),
    );
  }

  private backfillScheduledOriginOwned(threadId: string, origin: ScheduledThreadOrigin): boolean {
    if (this.readOnly) throw new Error("ThreadStore is read-only");
    const parsed = scheduledThreadOriginSchema.parse(origin);
    return (
      this.db
        .prepare("UPDATE threads SET origin_json = ? WHERE id = ? AND origin_json IS NULL")
        .run(JSON.stringify(parsed), threadId).changes > 0
    );
  }

  /** A single SQLite read transaction pins every part of the committed snapshot. */
  readSnapshot(threadId: string): ThreadSnapshot {
    this.db.exec("BEGIN");
    try {
      const thread = this.getThread(threadId);
      if (thread === undefined) throw new Error(`Thread "${threadId}" 不存在`);
      const capturedAt = this.now().toISOString();
      const messages = this.getMessages(threadId);
      const hasTable = (table: string): boolean =>
        this.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(table) !== undefined;
      const transcript = hasTable("transcript_messages")
        ? (
            this.db
              .prepare(
                "SELECT sequence, provenance, created_at, message_json FROM transcript_messages WHERE thread_id = ? ORDER BY sequence",
              )
              .all(threadId) as unknown as TranscriptMessageRow[]
          ).map((row) =>
            archivedTranscriptMessageSchema.parse({
              sequence: row.sequence,
              provenance: row.provenance,
              createdAt: row.created_at,
              message: JSON.parse(row.message_json),
            }),
          )
        : messages.map((message, sequence) =>
            archivedTranscriptMessageSchema.parse({
              sequence,
              message,
              provenance: "legacy_snapshot",
              createdAt: thread.createdAt,
            }),
          );
      const toolExecutions = hasTable("tool_executions")
        ? (
            this.db
              .prepare(
                "SELECT sequence, record_json FROM tool_executions WHERE thread_id = ? ORDER BY sequence",
              )
              .all(threadId) as unknown as ToolExecutionRow[]
          ).map((row) => ({
            ...parsePersistedToolExecutionRecord(JSON.parse(row.record_json)),
            sequence: row.sequence,
          }))
        : [];
      const checkpoints = hasTable("compaction_checkpoints")
        ? (
            this.db
              .prepare(
                "SELECT schema_version, checkpoint_json FROM compaction_checkpoints WHERE thread_id = ? ORDER BY generation",
              )
              .all(threadId) as unknown as CompactionCheckpointRow[]
          ).map(parseCompactionCheckpointRow)
        : [];
      const toolExecutionCoverage = hasTable("tool_execution_context_coverage")
        ? (this.db
            .prepare(
              "SELECT execution_id AS executionId, representation, transcript_sequence AS transcriptSequence, created_at AS createdAt FROM tool_execution_context_coverage WHERE thread_id = ?",
            )
            .all(threadId) as unknown as ThreadSnapshot["toolExecutionCoverage"])
        : toolExecutions.map((record) => ({
            executionId: record.id,
            representation: "legacy_assumed" as const,
            transcriptSequence: null,
            createdAt: capturedAt,
          }));
      const sequenceState = hasTable("thread_tool_execution_state")
        ? (this.db
            .prepare("SELECT next_sequence FROM thread_tool_execution_state WHERE thread_id = ?")
            .get(threadId) as ToolExecutionSequenceStateRow | undefined)
        : undefined;
      const recovery = hasTable("compaction_recovery")
        ? new SemanticLedger(this.db).recovery(threadId)
        : undefined;
      const snapshot: ThreadSnapshot = {
        ...(hasTable("compaction_semantic_items")
          ? { semanticLedger: new SemanticLedger(this.db).versions(threadId) }
          : {}),
        ...(recovery ? { contextRecovery: recovery } : {}),
        ...(hasTable("compaction_recovery_notes")
          ? { contextRecoveryNotes: new SemanticLedger(this.db).notes(threadId) }
          : {}),
        thread,
        capturedAt,
        appOutputs: hasTable("operation_app_outputs")
          ? (
              this.db
                .prepare(
                  "SELECT operation_id, result_json, expires_at FROM operation_app_outputs WHERE thread_id = ?",
                )
                .all(threadId) as unknown as {
                operation_id: string;
                result_json: string;
                expires_at: string;
              }[]
            ).map((row) => ({
              operationId: row.operation_id,
              result: this.readAppOutputRow(row.result_json, row.expires_at),
              expiresAt: row.expires_at,
            }))
          : [],
        messages,
        transcript,
        turnInputs: hasTable("thread_turn_inputs") ? this.listTurnInputs(threadId) : [],
        toolExecutions,
        checkpoints,
        toolExecutionCoverage,
        nextToolExecutionSequence:
          sequenceState?.next_sequence ?? (toolExecutions.at(-1)?.sequence ?? -1) + 1,
        transcriptCompleteness: hasTable("thread_transcript_state")
          ? this.getTranscriptCompleteness(threadId)
          : "legacy_snapshot",
      };
      this.db.exec("COMMIT");
      return snapshot;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Copies durable evidence atomically; Runtime events and live authority are never copied. */
  forkSnapshot(snapshot: ThreadSnapshot, input: ForkThreadSnapshotInput = {}): string {
    const id = input.id ?? randomUUID();
    return this.withThreadWrite(id, () => this.forkSnapshotOwned(snapshot, { ...input, id }));
  }

  private forkSnapshotOwned(snapshot: ThreadSnapshot, input: ForkThreadSnapshotInput = {}): string {
    const id = input.id ?? randomUUID();
    if (this.readOnly) throw new Error("ThreadStore is read-only");
    const ids = new Map<string, string>(
      snapshot.checkpoints.map((checkpoint) => [checkpoint.id, randomUUID()]),
    );
    const checkpoints = snapshot.checkpoints.map((checkpoint) => {
      const remapped = parseCompactionCheckpoint(remapSnapshotReferences(checkpoint, ids));
      if (remapped.version === TASK_SUMMARY_CHECKPOINT_VERSION) return remapped;
      return parseCompactionCheckpoint({
        ...remapped,
        runningWork: remapped.runningWork.map((work) => ({
          ...work,
          recoverability: "unavailable",
        })),
      });
    });
    const messages = snapshot.messages.map((message) =>
      modelMessageSchema.parse(remapSnapshotReferences(message, ids)),
    );
    const inheritedOrigin =
      snapshot.thread.origin.kind === "scheduled"
        ? snapshot.thread.origin
        : snapshot.thread.derivedFrom?.origin.kind === "scheduled"
          ? snapshot.thread.derivedFrom.origin
          : snapshot.thread.origin;
    const now = this.now().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.createThread({
        id,
        ...(input.title === undefined
          ? snapshot.thread.title === undefined
            ? {}
            : { title: snapshot.thread.title }
          : { title: input.title }),
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
        origin: { kind: "interactive" },
        derivedFrom: {
          threadId: snapshot.thread.id,
          origin: inheritedOrigin,
          capturedAt: snapshot.capturedAt,
        },
      });
      this.replaceMessagesInTransaction(id, repairActiveToolProtocol(messages).messages, now);
      const insertTranscript = this.db.prepare(
        "INSERT INTO transcript_messages (thread_id, sequence, role, message_json, provenance, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const entry of snapshot.transcript) {
        const parsed = archivedTranscriptMessageSchema.parse(entry);
        insertTranscript.run(
          id,
          parsed.sequence,
          parsed.message.role,
          JSON.stringify(parsed.message),
          parsed.provenance,
          parsed.createdAt,
        );
      }
      const insertInput = this.db.prepare(
        "INSERT INTO thread_turn_inputs (thread_id, input_id, transcript_sequence, skill_checkpoint_json, created_at) VALUES (?, ?, ?, ?, ?)",
      );
      for (const receipt of snapshot.turnInputs ?? []) {
        const parsed = acceptedTurnInputSchema.parse(receipt);
        // Fork carries historical metadata, never the original invocation/retry identity.
        insertInput.run(
          id,
          randomUUID(),
          parsed.transcriptSequence,
          parsed.skillCheckpoint === undefined ? null : JSON.stringify(parsed.skillCheckpoint),
          parsed.createdAt,
        );
      }
      this.db
        .prepare("UPDATE thread_transcript_state SET completeness = ? WHERE thread_id = ?")
        .run(snapshot.transcriptCompleteness, id);
      const insertTool = this.db.prepare(
        "INSERT INTO tool_executions (thread_id, sequence, id, tool_call_id, agent_name, tool_name, record_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const { sequence, ...record } of snapshot.toolExecutions) {
        const parsed = parsePersistedToolExecutionRecord(record);
        insertTool.run(
          id,
          sequence,
          parsed.id,
          parsed.toolCallId,
          parsed.agentName,
          parsed.toolName,
          JSON.stringify(parsed),
          parsed.createdAt,
        );
      }
      for (const result of snapshot.appOutputs ?? []) {
        this.insertAppOutput(id, result.operationId, result.result, result.expiresAt);
      }
      this.enforceAppOutputRetention(id);
      this.db
        .prepare("UPDATE thread_tool_execution_state SET next_sequence = ? WHERE thread_id = ?")
        .run(snapshot.nextToolExecutionSequence, id);
      const insertCoverage = this.db.prepare(
        "INSERT INTO tool_execution_context_coverage (thread_id, execution_id, representation, transcript_sequence, created_at) VALUES (?, ?, ?, ?, ?)",
      );
      for (const coverage of snapshot.toolExecutionCoverage) {
        insertCoverage.run(
          id,
          coverage.executionId,
          coverage.representation,
          coverage.transcriptSequence,
          coverage.createdAt,
        );
      }
      const insertCheckpoint = this.db.prepare(
        "INSERT INTO compaction_checkpoints (id, thread_id, generation, schema_version, message_from_sequence, message_through_sequence, tool_from_sequence, tool_through_sequence, checkpoint_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const checkpoint of checkpoints) {
        insertCheckpoint.run(
          checkpoint.id,
          id,
          checkpoint.generation,
          checkpoint.version,
          checkpoint.transcript.messages.fromSequenceExclusive,
          checkpoint.transcript.messages.throughSequence,
          checkpoint.transcript.toolExecutions.fromSequenceExclusive,
          checkpoint.transcript.toolExecutions.throughSequence,
          JSON.stringify(checkpoint),
          checkpoint.createdAt,
        );
      }
      const ledger = new SemanticLedger(this.db);
      if (snapshot.semanticLedger) ledger.restore(id, snapshot.semanticLedger);
      else {
        for (const checkpoint of checkpoints) {
          if (checkpoint.version === 2) {
            ledger.append(
              id,
              checkpoint.generation,
              checkpoint.version === 2
                ? (checkpoint.semanticState.scopeId ??
                    checkpoint.semanticState.goal?.id ??
                    "initial")
                : "legacy",
              checkpoint.transcript.toolExecutions.throughSequence,
              listSemanticArchiveItems(checkpoint.semanticState),
              checkpoint.id !== checkpoints.at(-1)?.id,
            );
          }
        }
      }
      if (snapshot.contextRecovery) {
        const checkpointId = ids.get(snapshot.contextRecovery.checkpointId);
        if (checkpointId) {
          this.db
            .prepare(
              `INSERT INTO compaction_recovery
          (thread_id,checkpoint_id,required,unextracted,memo) VALUES (?,?,1,?,?)`,
            )
            .run(
              id,
              checkpointId,
              Number(snapshot.contextRecovery.unextracted),
              snapshot.contextRecovery.memo,
            );
        }
        // A fork copies evidence, never a previous invocation's read authorization.
      }
      for (const inputNote of snapshot.contextRecoveryNotes ?? []) {
        const note = contextRecoveryNoteSchema.parse(inputNote);
        const checkpointId = ids.get(note.checkpointId);
        if (checkpointId) {
          this.db
            .prepare(
              "INSERT INTO compaction_recovery_notes (thread_id,checkpoint_id,notes) VALUES (?,?,?)",
            )
            .run(id, checkpointId, note.notes);
        }
      }
      this.db.exec("COMMIT");
      return id;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  countMessages(threadId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?")
      .get(threadId) as { readonly n: number };
    return row.n;
  }

  countTranscriptMessages(threadId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM transcript_messages WHERE thread_id = ?")
      .get(threadId) as { readonly n: number };
    return row.n;
  }

  updateTitle(threadId: string, title: string): void {
    return this.withThreadWrite(threadId, () => this.updateTitleOwned(threadId, title));
  }

  private updateTitleOwned(threadId: string, title: string): void {
    this.db.prepare("UPDATE threads SET title = ? WHERE id = ?").run(title, threadId);
  }

  /** Explicitly classify interactive history without changing its recency or contents. */
  assignThreadWorkspace(threadId: string, workspace: string): void {
    this.withThreadWrite(threadId, () => {
      const target = threadWorkspaceSchema.parse(workspace);
      const thread = this.getThread(threadId);
      if (thread === undefined) throw new Error(`Thread "${threadId}" 不存在`);
      if (thread.origin.kind !== "interactive") {
        throw new Error("定时执行会话不能修改项目归属");
      }
      if (thread.workspace === target) return;
      if (thread.workspace !== undefined) {
        throw new Error("会话已有项目归属，不能归入其他项目");
      }
      const result = this.db
        .prepare("UPDATE threads SET workspace = ? WHERE id = ? AND workspace IS NULL")
        .run(target, threadId);
      if (result.changes !== 1) {
        throw new Error("会话项目归属已变化，请刷新会话列表后重试");
      }
    });
  }

  updateModel(threadId: string, model: string): void {
    return this.withThreadWrite(threadId, () => this.updateModelOwned(threadId, model));
  }

  private updateModelOwned(threadId: string, model: string): void {
    this.db.prepare("UPDATE threads SET model = ? WHERE id = ?").run(model, threadId);
  }

  deleteThread(threadId: string, options: { readonly onlyIfEmpty?: boolean } = {}): void {
    return this.withThreadWrite(threadId, () => this.deleteThreadOwned(threadId, options));
  }

  private deleteThreadOwned(
    threadId: string,
    options: { readonly onlyIfEmpty?: boolean } = {},
  ): void {
    if (
      options.onlyIfEmpty &&
      (this.countMessages(threadId) > 0 || this.countTranscriptMessages(threadId) > 0)
    ) {
      return;
    }
    this.db.prepare("DELETE FROM threads WHERE id = ?").run(threadId);
  }

  /**
   * 仅删除 `origin.kind === "scheduled"`（且可选匹配调度三元组）的定时线程；
   * 遇到交互会话、占用中会话或来源不匹配时一律 fail-closed 跳过。
   */
  deleteScheduledThread(
    threadId: string,
    expected?: ScheduledThreadMatch,
  ): DeleteScheduledThreadOutcome {
    if (this.readOnly) throw new Error("ThreadStore is read-only");
    if (!this.hasThread(threadId)) {
      return DELETE_SCHEDULED_THREAD_OUTCOMES.missing;
    }
    if (this.sessionReservations.has(threadId)) {
      return DELETE_SCHEDULED_THREAD_OUTCOMES.skipped;
    }
    if (this.claims !== undefined && this.claims.inspect(threadId).status !== "available") {
      return DELETE_SCHEDULED_THREAD_OUTCOMES.skipped;
    }
    try {
      return this.withThreadWrite(threadId, () => {
        const thread = this.getThread(threadId);
        if (thread === undefined) {
          return DELETE_SCHEDULED_THREAD_OUTCOMES.missing;
        }
        if (thread.origin.kind !== "scheduled") {
          return DELETE_SCHEDULED_THREAD_OUTCOMES.skipped;
        }
        if (
          expected !== undefined &&
          (thread.origin.scheduleId !== expected.scheduleId ||
            thread.origin.invocationId !== expected.invocationId ||
            thread.origin.attempt !== expected.attempt ||
            (expected.ledgerDir !== undefined &&
              normalizeDirectoryIdentity(thread.origin.ledgerDir) !==
                normalizeDirectoryIdentity(expected.ledgerDir)))
        ) {
          return DELETE_SCHEDULED_THREAD_OUTCOMES.skipped;
        }
        this.db.prepare("DELETE FROM threads WHERE id = ?").run(threadId);
        return DELETE_SCHEDULED_THREAD_OUTCOMES.deleted;
      });
    } catch (error) {
      if (error instanceof SessionOccupiedError) {
        return DELETE_SCHEDULED_THREAD_OUTCOMES.skipped;
      }
      throw error;
    }
  }

  /**
   * 兜底清理归属指定调度账本目录、失去账本引用且已超期或超出单任务保留上限的孤儿 `scheduled` 线程。
   * 未迁移旧行（`origin_json IS NULL`）、普通 `interactive` 线程及其他账本目录的线程均不受影响。
   */
  pruneOrphanScheduledThreads(
    input: PruneOrphanScheduledThreadsInput,
  ): PruneOrphanScheduledThreadsResult {
    if (this.readOnly) throw new Error("ThreadStore is read-only");
    if (!Number.isSafeInteger(input.maxPerSchedule) || input.maxPerSchedule < 1) {
      throw new Error(`maxPerSchedule 必须是正整数（收到 ${String(input.maxPerSchedule)}）`);
    }
    const targetLedgerDir = normalizeDirectoryIdentity(input.ledgerDir);
    const rows = this.db
      .prepare(
        "SELECT * FROM threads WHERE origin_json IS NOT NULL ORDER BY updated_at DESC, rowid DESC",
      )
      .all() as unknown as readonly ThreadRow[];
    const countsBySchedule = new Map<string, number>();
    const deletedIds: string[] = [];
    const skippedIds: string[] = [];

    for (const row of rows) {
      const record = toRecord(row);
      if (record.origin.kind !== "scheduled") continue;
      if (normalizeDirectoryIdentity(record.origin.ledgerDir) !== targetLedgerDir) continue;
      const rank = (countsBySchedule.get(record.origin.scheduleId) ?? 0) + 1;
      countsBySchedule.set(record.origin.scheduleId, rank);
      if (input.excludeThreadIds?.has(record.id) === true) continue;
      if (record.updatedAt >= input.cutoffIso && rank <= input.maxPerSchedule) continue;
      const outcome = this.deleteScheduledThread(record.id, {
        scheduleId: record.origin.scheduleId,
        invocationId: record.origin.invocationId,
        attempt: record.origin.attempt,
      });
      if (outcome === DELETE_SCHEDULED_THREAD_OUTCOMES.deleted) {
        deletedIds.push(record.id);
      } else if (outcome === DELETE_SCHEDULED_THREAD_OUTCOMES.skipped) {
        skippedIds.push(record.id);
      }
    }
    return { deletedIds, skippedIds };
  }

  /**
   * 当空闲页达到阈值（或 `force: true`）且库当前无任何活跃会话占用时，
   * 通过 `SessionClaims.maintenance()` 获取库级独占门禁并执行 `VACUUM` 实际回收文件体积。
   */
  compactIfReclaimable(options: CompactThreadLibraryOptions = {}): CompactThreadLibraryResult {
    if (this.readOnly) throw new Error("ThreadStore is read-only");
    const minFreelistBytes = options.minFreelistBytes ?? 8_388_608;
    const minFreelistRatio = options.minFreelistRatio ?? 0.3;
    const before = readSqlitePageStats(this.db);
    const beforeBytes = before.pageCount * before.pageSize;
    const freelistBytes = before.freelistCount * before.pageSize;
    const ratio = beforeBytes > 0 ? freelistBytes / beforeBytes : 0;

    if (
      before.freelistCount === 0 ||
      (options.force !== true && (freelistBytes < minFreelistBytes || ratio < minFreelistRatio))
    ) {
      return {
        compacted: false,
        skippedBusy: false,
        beforeBytes,
        afterBytes: beforeBytes,
        reclaimedBytes: 0,
        freelistBytes,
      };
    }

    if (this.sessionReservations.size > 0) {
      return {
        compacted: false,
        skippedBusy: true,
        beforeBytes,
        afterBytes: beforeBytes,
        reclaimedBytes: 0,
        freelistBytes,
      };
    }

    let gate: SessionClaim | undefined;
    try {
      gate = this.claims?.maintenance();
    } catch (error) {
      if (error instanceof SessionOccupiedError) {
        return {
          compacted: false,
          skippedBusy: true,
          beforeBytes,
          afterBytes: beforeBytes,
          reclaimedBytes: 0,
          freelistBytes,
        };
      }
      throw error;
    }

    try {
      gate?.assert();
      this.db.exec("VACUUM");
    } finally {
      gate?.release();
    }

    const after = readSqlitePageStats(this.db);
    const afterBytes = after.pageCount * after.pageSize;
    return {
      compacted: true,
      skippedBusy: false,
      beforeBytes,
      afterBytes,
      reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
      freelistBytes,
    };
  }

  appendRuntimeEvent(input: AppendRuntimeEventInput): StoredRuntimeEvent {
    return this.withThreadWrite(input.threadId, () => this.appendRuntimeEventOwned(input));
  }

  private appendRuntimeEventOwned(input: AppendRuntimeEventInput): StoredRuntimeEvent {
    const event = runtimeDurableEventV16Schema.parse(input.event);
    // Keep the on-disk event shape readable by older runtimes after rollback.
    const persistedEvent =
      event.type === "tool.completed"
        ? (({ appOutput: _appOutput, ...legacy }) => legacy)(event)
        : event;
    const eventJson = JSON.stringify(persistedEvent);
    const timestamp = normalizeRuntimeEventTimestamp(input.timestamp);
    const sizeBytes =
      Buffer.byteLength(JSON.stringify(event), "utf8") +
      Buffer.byteLength(timestamp, "utf8") +
      Buffer.byteLength(input.turnId ?? "", "utf8");
    if (sizeBytes > RUNTIME_EVENT_RETENTION_POLICY.maxBytesPerThread) {
      throw new Error("Runtime event exceeds the per-Thread retained byte limit");
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const state = this.db
        .prepare(
          `SELECT event_log_id, next_sequence, retained_from_sequence,
                retained_predecessor_event_id, latest_event_id,
                retained_count, retained_bytes
           FROM thread_runtime_event_state
          WHERE thread_id = ?`,
        )
        .get(input.threadId) as RuntimeEventStateRow | undefined;
      if (state === undefined) {
        throw new Error(`Thread "${input.threadId}" 不存在或缺少 Runtime event state`);
      }
      const eventId = createStoredRuntimeEventId();
      const threadSequence = state.next_sequence;
      this.db
        .prepare(
          `INSERT INTO runtime_events
           (thread_id, thread_sequence, event_id, turn_id, event_timestamp,
            event_json, size_bytes, created_at, app_output_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.threadId,
          threadSequence,
          eventId,
          input.turnId ?? null,
          timestamp,
          eventJson,
          sizeBytes,
          timestamp,
          event.type === "tool.completed" ? JSON.stringify(event.appOutput) : null,
        );
      this.db
        .prepare(
          `UPDATE thread_runtime_event_state
            SET next_sequence = ?, latest_event_id = ?,
                retained_count = retained_count + 1,
                retained_bytes = retained_bytes + ?
          WHERE thread_id = ?`,
        )
        .run(threadSequence + 1, eventId, sizeBytes, input.threadId);
      this.enforceRuntimeEventRetentionInTransaction(input.threadId, timestamp);
      this.db.exec("COMMIT");
      return {
        eventId,
        cursor: createStoredRuntimeEventCursor(state.event_log_id, threadSequence, eventId),
        threadSequence,
        threadId: input.threadId,
        ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
        timestamp,
        event,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getRuntimeEventCursor(threadId: string): RuntimeEventCursor | null {
    const state = this.db
      .prepare(
        `SELECT event_log_id, next_sequence, retained_from_sequence,
                retained_predecessor_event_id, latest_event_id,
                retained_count, retained_bytes
           FROM thread_runtime_event_state
          WHERE thread_id = ?`,
      )
      .get(threadId) as RuntimeEventStateRow | undefined;
    if (state === undefined) {
      throw new Error(`Thread "${threadId}" 不存在或缺少 Runtime event state`);
    }
    if (state.next_sequence === 0 || state.latest_event_id === null) {
      return null;
    }
    return createStoredRuntimeEventCursor(
      state.event_log_id,
      state.next_sequence - 1,
      runtimeEventIdSchema.parse(state.latest_event_id),
    );
  }

  resumeRuntimeEvents(
    threadId: string,
    afterCursor: RuntimeEventCursor | null,
  ): ResumeRuntimeEventsResult {
    const parsedCursor =
      afterCursor === null ? undefined : parseStoredRuntimeEventCursor(afterCursor);
    if (afterCursor !== null && parsedCursor === undefined) {
      throw new RuntimeEventCursorGapError(afterCursor);
    }

    const prune = !this.readOnly && this.claims === undefined;
    this.db.exec(prune ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      if (prune) this.enforceRuntimeEventRetentionInTransaction(threadId, this.now().toISOString());
      const state = this.db
        .prepare(
          `SELECT event_log_id, next_sequence, retained_from_sequence,
                  retained_predecessor_event_id, latest_event_id,
                  retained_count, retained_bytes
             FROM thread_runtime_event_state
            WHERE thread_id = ?`,
        )
        .get(threadId) as RuntimeEventStateRow | undefined;
      if (state === undefined) {
        throw new Error(`Thread "${threadId}" 不存在或缺少 Runtime event state`);
      }
      if (afterCursor === null && state.retained_from_sequence > 0) {
        throw new RuntimeEventCursorExpiredError(afterCursor);
      }
      if (afterCursor !== null && parsedCursor !== undefined) {
        this.validateRuntimeEventCursor(state, afterCursor, parsedCursor, threadId);
      }
      if (state.next_sequence === 0 || state.latest_event_id === null) {
        this.db.exec("COMMIT");
        return { events: [], throughCursor: null, replayedCount: 0 };
      }
      const throughSequence = state.next_sequence - 1;
      const afterSequence = parsedCursor?.threadSequence ?? -1;
      const rows = this.db
        .prepare(
          `SELECT *
             FROM runtime_events
            WHERE thread_id = ?
              AND thread_sequence > ?
              AND thread_sequence <= ?
            ORDER BY thread_sequence ASC`,
        )
        .all(threadId, afterSequence, throughSequence) as unknown as RuntimeEventRow[];
      // Keep the same continuous-prefix retention rule as the writer, even if event
      // timestamps move backwards. Never silently drop a hole from the middle of replay.
      if (!prune) {
        const cutoff = new Date(
          this.now().getTime() - RUNTIME_EVENT_RETENTION_POLICY.maxAgeMs,
        ).toISOString();
        const ageBoundary = this.db
          .prepare(
            "SELECT MIN(thread_sequence) AS keep_from FROM runtime_events WHERE thread_id = ? AND created_at >= ?",
          )
          .get(threadId, cutoff) as unknown as RuntimeEventRetentionBoundaryRow;
        const keepFrom = Math.max(
          state.retained_from_sequence,
          ageBoundary.keep_from ?? state.next_sequence,
        );
        if (afterSequence < keepFrom - 1) throw new RuntimeEventCursorExpiredError(afterCursor);
      }
      const events = rows.map((row) => parseRuntimeEventRow(state.event_log_id, threadId, row));
      const throughCursor = createStoredRuntimeEventCursor(
        state.event_log_id,
        throughSequence,
        runtimeEventIdSchema.parse(state.latest_event_id),
      );
      this.db.exec("COMMIT");
      return {
        events,
        throughCursor,
        replayedCount: events.length,
      };
    } catch (error) {
      if (
        error instanceof RuntimeEventCursorExpiredError ||
        error instanceof RuntimeEventCursorGapError
      ) {
        this.db.exec("COMMIT");
      } else {
        this.db.exec("ROLLBACK");
      }
      throw error;
    }
  }

  countRuntimeEvents(threadId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE thread_id = ?")
      .get(threadId) as { readonly count: number };
    return row.count;
  }

  private validateRuntimeEventCursor(
    state: RuntimeEventStateRow,
    cursor: RuntimeEventCursor,
    parsedCursor: ParsedRuntimeEventCursor,
    threadId: string,
  ): void {
    if (
      parsedCursor.eventLogId !== state.event_log_id ||
      parsedCursor.threadSequence >= state.next_sequence
    ) {
      throw new RuntimeEventCursorGapError(cursor);
    }
    const retainedPredecessorSequence = state.retained_from_sequence - 1;
    if (parsedCursor.threadSequence < retainedPredecessorSequence) {
      throw new RuntimeEventCursorExpiredError(cursor);
    }
    if (parsedCursor.threadSequence === retainedPredecessorSequence) {
      if (parsedCursor.eventId !== state.retained_predecessor_event_id) {
        throw new RuntimeEventCursorGapError(cursor);
      }
      return;
    }
    const row = this.db
      .prepare(
        `SELECT thread_sequence, event_id
           FROM runtime_events
          WHERE thread_id = ? AND thread_sequence = ?`,
      )
      .get(threadId, parsedCursor.threadSequence) as RuntimeEventSequenceRow | undefined;
    if (row === undefined || row.event_id !== parsedCursor.eventId) {
      throw new RuntimeEventCursorGapError(cursor);
    }
  }

  private enforceRuntimeEventRetentionInTransaction(threadId: string, now: string): void {
    const state = this.db
      .prepare(
        `SELECT event_log_id, next_sequence, retained_from_sequence,
                retained_predecessor_event_id, latest_event_id,
                retained_count, retained_bytes
           FROM thread_runtime_event_state
          WHERE thread_id = ?`,
      )
      .get(threadId) as RuntimeEventStateRow | undefined;
    if (state === undefined || state.retained_count === 0) {
      return;
    }

    let keepFrom = state.retained_from_sequence;
    if (state.retained_count > RUNTIME_EVENT_RETENTION_POLICY.maxRecordsPerThread) {
      const countBoundary = this.db
        .prepare(
          `SELECT thread_sequence AS keep_from
             FROM runtime_events
            WHERE thread_id = ?
            ORDER BY thread_sequence DESC
            LIMIT 1 OFFSET ?`,
        )
        .get(threadId, RUNTIME_EVENT_RETENTION_POLICY.maxRecordsPerThread - 1) as unknown as
        | RuntimeEventRetentionBoundaryRow
        | undefined;
      keepFrom = Math.max(keepFrom, countBoundary?.keep_from ?? state.next_sequence);
    }

    if (state.retained_bytes > RUNTIME_EVENT_RETENTION_POLICY.maxBytesPerThread) {
      const byteBoundary = this.db
        .prepare(
          `SELECT MIN(thread_sequence) AS keep_from
             FROM (
               SELECT thread_sequence,
                      SUM(size_bytes) OVER (
                        ORDER BY thread_sequence DESC
                        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                      ) AS retained_bytes
                 FROM runtime_events
                WHERE thread_id = ?
             )
            WHERE retained_bytes <= ?`,
        )
        .get(
          threadId,
          RUNTIME_EVENT_RETENTION_POLICY.maxBytesPerThread,
        ) as unknown as RuntimeEventRetentionBoundaryRow;
      keepFrom = Math.max(keepFrom, byteBoundary.keep_from ?? state.next_sequence);
    }

    const cutoff = new Date(
      Date.parse(now) - RUNTIME_EVENT_RETENTION_POLICY.maxAgeMs,
    ).toISOString();
    const ageBoundary = this.db
      .prepare(
        `SELECT MIN(thread_sequence) AS keep_from
           FROM runtime_events
          WHERE thread_id = ? AND created_at >= ?`,
      )
      .get(threadId, cutoff) as unknown as RuntimeEventRetentionBoundaryRow;
    keepFrom = Math.max(keepFrom, ageBoundary.keep_from ?? state.next_sequence);

    if (keepFrom <= state.retained_from_sequence) {
      return;
    }
    const predecessor = this.db
      .prepare(
        `SELECT thread_sequence, event_id
           FROM runtime_events
          WHERE thread_id = ? AND thread_sequence = ?`,
      )
      .get(threadId, keepFrom - 1) as RuntimeEventSequenceRow | undefined;
    if (predecessor === undefined) {
      throw new Error("Runtime event retention boundary is not a continuous retained prefix");
    }
    const removed = this.db
      .prepare(
        `SELECT COUNT(*) AS removed_count, SUM(size_bytes) AS removed_bytes
           FROM runtime_events
          WHERE thread_id = ? AND thread_sequence < ?`,
      )
      .get(threadId, keepFrom) as unknown as RuntimeEventRetentionAggregateRow;
    this.db
      .prepare("DELETE FROM runtime_events WHERE thread_id = ? AND thread_sequence < ?")
      .run(threadId, keepFrom);
    this.db
      .prepare(
        `UPDATE thread_runtime_event_state
            SET retained_from_sequence = ?, retained_predecessor_event_id = ?,
                retained_count = retained_count - ?,
                retained_bytes = retained_bytes - ?
          WHERE thread_id = ?`,
      )
      .run(
        keepFrom,
        predecessor.event_id,
        removed.removed_count,
        removed.removed_bytes ?? 0,
        threadId,
      );
  }

  /** Internal acceptance boundary; the same receipt cannot reinsert compacted active history. */
  acceptTurnInput(threadId: string, inputId: string, message: UserModelMessage): AcceptedTurnInput {
    return this.withThreadWrite(threadId, () =>
      this.acceptTurnInputOwned(threadId, inputId, message),
    );
  }

  private acceptTurnInputOwned(
    threadId: string,
    inputId: string,
    message: UserModelMessage,
  ): AcceptedTurnInput {
    if (this.readOnly) throw new Error("ThreadStore is read-only");
    const id = turnInputIdSchema.parse(inputId);
    const parsed = sanitizePersistedExplicitSkillCheckpoint(modelMessageSchema.parse(message));
    if (parsed.role !== "user") throw new Error("Accepted turn input must be a user message");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.hasThread(threadId)) throw new Error(`Thread "${threadId}" 不存在`);
      const previous = this.getTurnInput(threadId, id);
      if (previous !== undefined) {
        const raw = this.db
          .prepare(
            "SELECT message_json FROM transcript_messages WHERE thread_id = ? AND sequence = ?",
          )
          .get(threadId, previous.transcriptSequence);
        if (raw?.message_json !== JSON.stringify(parsed)) {
          throw new Error("Turn input identity conflict");
        }
        this.db.exec("COMMIT");
        return previous;
      }
      const now = this.now().toISOString();
      this.appendMessagesInTransaction(threadId, [parsed], now, undefined);
      const row = this.db
        .prepare("SELECT MAX(sequence) AS sequence FROM transcript_messages WHERE thread_id = ?")
        .get(threadId);
      const receipt = acceptedTurnInputSchema.parse({
        inputId: id,
        transcriptSequence: row?.sequence,
        createdAt: now,
      });
      this.db
        .prepare(
          "INSERT INTO thread_turn_inputs (thread_id, input_id, transcript_sequence, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(threadId, id, receipt.transcriptSequence, now);
      this.db.exec("COMMIT");
      return receipt;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getTurnInput(threadId: string, inputId: string): AcceptedTurnInput | undefined {
    const row = this.db
      .prepare(
        "SELECT input_id, transcript_sequence, skill_checkpoint_json, created_at FROM thread_turn_inputs WHERE thread_id = ? AND input_id = ?",
      )
      .get(threadId, turnInputIdSchema.parse(inputId));
    return row === undefined
      ? undefined
      : acceptedTurnInputSchema.parse({
          inputId: row.input_id,
          transcriptSequence: row.transcript_sequence,
          createdAt: row.created_at,
          ...(typeof row.skill_checkpoint_json === "string"
            ? { skillCheckpoint: JSON.parse(row.skill_checkpoint_json) }
            : {}),
        });
  }

  listTurnInputs(threadId: string): readonly AcceptedTurnInput[] {
    return this.db
      .prepare(
        "SELECT input_id FROM thread_turn_inputs WHERE thread_id = ? ORDER BY transcript_sequence",
      )
      .all(threadId)
      .map((row) => {
        const receipt = this.getTurnInput(threadId, String(row.input_id));
        if (receipt === undefined) throw new Error("Turn input receipt disappeared");
        return receipt;
      });
  }

  getTurnInputSkillCheckpoint(
    threadId: string,
    sequence: number,
  ): TurnInputSkillCheckpoint | undefined {
    const row = this.db
      .prepare(
        "SELECT skill_checkpoint_json FROM thread_turn_inputs WHERE thread_id = ? AND transcript_sequence = ?",
      )
      .get(threadId, sequence);
    return typeof row?.skill_checkpoint_json === "string"
      ? turnInputSkillCheckpointSchema.parse(JSON.parse(row.skill_checkpoint_json))
      : undefined;
  }

  recordTurnSkillCheckpoint(
    threadId: string,
    inputId: string,
    checkpoint: ExplicitSkillCheckpointV1,
  ): void {
    return this.withThreadWrite(threadId, () =>
      this.recordTurnSkillCheckpointOwned(threadId, inputId, checkpoint),
    );
  }

  private recordTurnSkillCheckpointOwned(
    threadId: string,
    inputId: string,
    checkpoint: ExplicitSkillCheckpointV1,
  ): void {
    if (this.readOnly) throw new Error("ThreadStore is read-only");
    const parsed = turnInputSkillCheckpointSchema.parse(checkpoint);
    const serialized = JSON.stringify(parsed);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const receipt = this.getTurnInput(threadId, inputId);
      if (receipt === undefined) throw new Error("Turn input receipt not found");
      if (
        receipt.skillCheckpoint !== undefined &&
        JSON.stringify(receipt.skillCheckpoint) !== serialized
      ) {
        throw new Error("Turn input Skill snapshot conflict");
      }
      this.db
        .prepare(
          "UPDATE thread_turn_inputs SET skill_checkpoint_json = ? WHERE thread_id = ? AND input_id = ?",
        )
        .run(serialized, threadId, inputId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  appendMessages(
    threadId: string,
    messages: readonly ModelMessage[],
    options: AppendMessagesOptions = {},
  ): void {
    return this.withThreadWrite(threadId, () =>
      this.appendMessagesOwned(threadId, messages, options),
    );
  }

  private appendMessagesOwned(
    threadId: string,
    messages: readonly ModelMessage[],
    options: AppendMessagesOptions = {},
  ): void {
    const coverage = options.toolExecutionCoverage;
    const rawMessageCreatedAt = options.messageCreatedAt;
    if (messages.length === 0) {
      if (coverage !== undefined && coverage.executionIds.length > 0) {
        throw new Error("Tool execution coverage 必须与至少一条 transcript message 原子写入");
      }
      if (rawMessageCreatedAt !== undefined && rawMessageCreatedAt.length > 0) {
        throw new Error("messageCreatedAt 长度必须与 messages 一致");
      }
      return;
    }
    if (rawMessageCreatedAt !== undefined && rawMessageCreatedAt.length !== messages.length) {
      throw new Error("messageCreatedAt 长度必须与 messages 一致");
    }
    if (!this.hasThread(threadId)) {
      throw new Error(`Thread "${threadId}" 不存在`);
    }
    if (
      coverage !== undefined &&
      coverage.representation !== TOOL_EXECUTION_CONTEXT_REPRESENTATIONS.rawTranscript &&
      coverage.representation !== TOOL_EXECUTION_CONTEXT_REPRESENTATIONS.recoveryEvidence
    ) {
      throw new Error("Tool execution coverage representation 无效");
    }
    const coverageIds = coverage?.executionIds ?? [];
    const uniqueCoverageIds = new Set<string>();
    for (const executionId of coverageIds) {
      if (typeof executionId !== "string" || executionId.length === 0) {
        throw new Error("Tool execution coverage execution id 无效");
      }
      if (uniqueCoverageIds.has(executionId)) {
        throw new Error(`Tool execution coverage execution id 重复: ${executionId}`);
      }
      uniqueCoverageIds.add(executionId);
    }
    const normalizedMessageCreatedAt = rawMessageCreatedAt?.map((value) => {
      const parsed = timestampSchema.parse(value);
      const epochMs = Date.parse(parsed);
      if (!Number.isFinite(epochMs)) {
        throw new Error(`messageCreatedAt 时间戳无效: ${value}`);
      }
      return new Date(epochMs).toISOString();
    });
    const parsedMessages = messages.map((message) =>
      sanitizePersistedExplicitSkillCheckpoint(modelMessageSchema.parse(message)),
    );
    const now = new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.appendMessagesInTransaction(
        threadId,
        parsedMessages,
        now,
        coverage,
        normalizedMessageCreatedAt,
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  recoverUncoveredToolExecutions(
    threadId: string,
    createMessage: (records: readonly SequencedToolExecutionRecord[]) => ModelMessage,
  ): ModelMessage | undefined {
    return this.withThreadWrite(threadId, () =>
      this.recoverUncoveredToolExecutionsOwned(threadId, createMessage),
    );
  }

  private recoverUncoveredToolExecutionsOwned(
    threadId: string,
    createMessage: (records: readonly SequencedToolExecutionRecord[]) => ModelMessage,
  ): ModelMessage | undefined {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.hasThread(threadId)) {
        throw new Error(`Thread "${threadId}" 不存在`);
      }
      const records = this.uncoveredToolExecutionRecords(threadId, {
        afterSequence: -1,
        throughSequence: Number.MAX_SAFE_INTEGER,
        toolCallId: undefined,
        limit: Number.MAX_SAFE_INTEGER,
      });
      if (records.length === 0) {
        this.db.exec("COMMIT");
        return undefined;
      }
      const message = sanitizePersistedExplicitSkillCheckpoint(
        modelMessageSchema.parse(createMessage(records)),
      );
      const coverage: ToolExecutionContextCoverageInput = {
        executionIds: records.map((record) => record.id),
        representation: TOOL_EXECUTION_CONTEXT_REPRESENTATIONS.recoveryEvidence,
      };
      const now = new Date().toISOString();
      const latestRecordMs = records.reduce(
        (maxMs, record) => Math.max(maxMs, Date.parse(record.createdAt)),
        Number.NEGATIVE_INFINITY,
      );
      const recoveryCreatedAt =
        Number.isFinite(latestRecordMs) && Date.parse(now) <= latestRecordMs
          ? new Date(latestRecordMs + 1).toISOString()
          : now;
      this.appendMessagesInTransaction(threadId, [message], now, coverage, [recoveryCreatedAt]);
      this.db.exec("COMMIT");
      return message;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private appendMessagesInTransaction(
    threadId: string,
    messages: readonly ModelMessage[],
    now: string,
    coverage: ToolExecutionContextCoverageInput | undefined,
    messageCreatedAt?: readonly string[],
  ): void {
    const insertActive = this.db.prepare(
      "INSERT INTO messages (thread_id, idx, role, content_json, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    const insertTranscript = this.db.prepare(
      `INSERT INTO transcript_messages
         (thread_id, sequence, role, message_json, provenance, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertCoverage = this.db.prepare(
      `INSERT INTO tool_execution_context_coverage
         (thread_id, execution_id, representation, transcript_sequence, created_at)
       SELECT thread_id, id, ?, ?, ?
         FROM tool_executions
        WHERE thread_id = ?
          AND id = ?
          AND NOT EXISTS (
            SELECT 1
              FROM tool_execution_context_coverage
             WHERE thread_id = ? AND execution_id = ?
          )`,
    );
    const activeStartRow = this.db
      .prepare("SELECT COALESCE(MAX(idx), -1) AS maxIdx FROM messages WHERE thread_id = ?")
      .get(threadId) as { readonly maxIdx: number };
    const transcriptStartRow = this.db
      .prepare(
        "SELECT COALESCE(MAX(sequence), -1) AS maxSequence FROM transcript_messages WHERE thread_id = ?",
      )
      .get(threadId) as { readonly maxSequence: number };
    let idx = activeStartRow.maxIdx + 1;
    let sequence = transcriptStartRow.maxSequence + 1;
    let updatedAt = now;
    let updatedAtMs = Date.parse(now);
    for (const [index, message] of messages.entries()) {
      const createdAt = messageCreatedAt?.[index] ?? now;
      const createdAtMs = Date.parse(createdAt);
      if (createdAtMs > updatedAtMs) {
        updatedAtMs = createdAtMs;
        updatedAt = createdAt;
      }
      const serialized = JSON.stringify(message);
      insertActive.run(threadId, idx, message.role, serialized, createdAt);
      insertTranscript.run(
        threadId,
        sequence,
        message.role,
        serialized,
        TRANSCRIPT_MESSAGE_PROVENANCES[0],
        createdAt,
      );
      idx += 1;
      sequence += 1;
    }
    const transcriptSequence = sequence - 1;
    if (coverage !== undefined) {
      for (const executionId of coverage.executionIds) {
        const inserted = insertCoverage.run(
          coverage.representation,
          transcriptSequence,
          now,
          threadId,
          executionId,
          threadId,
          executionId,
        );
        if (Number(inserted.changes) !== 1) {
          throw new Error(
            `Tool execution "${executionId}" 不属于 Thread "${threadId}" 或已被 transcript 覆盖`,
          );
        }
      }
      this.enforceToolExecutionRetentionInTransaction(threadId, now);
    }
    this.db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(updatedAt, threadId);
  }

  replaceMessages(threadId: string, messages: readonly ModelMessage[]): void {
    return this.withThreadWrite(threadId, () => this.replaceMessagesOwned(threadId, messages));
  }

  private replaceMessagesOwned(threadId: string, messages: readonly ModelMessage[]): void {
    if (!this.hasThread(threadId)) {
      throw new Error(`Thread "${threadId}" 不存在`);
    }
    const parsedMessages = messages.map((message) => modelMessageSchema.parse(message));
    const now = new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.replaceMessagesInTransaction(threadId, parsedMessages, now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getMessages(threadId: string): ModelMessage[] {
    const rows = this.db
      .prepare("SELECT content_json FROM messages WHERE thread_id = ? ORDER BY idx ASC")
      .all(threadId) as unknown as ReadonlyArray<{ readonly content_json: string }>;
    return rows.map((row) => modelMessageSchema.parse(JSON.parse(row.content_json)));
  }

  private replaceMessagesInTransaction(
    threadId: string,
    messages: readonly ModelMessage[],
    now: string,
  ): void {
    const insert = this.db.prepare(
      "INSERT INTO messages (thread_id, idx, role, content_json, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    this.db.prepare("DELETE FROM messages WHERE thread_id = ?").run(threadId);
    messages.forEach((message, idx) => {
      const persistedMessage = sanitizePersistedExplicitSkillCheckpoint(message);
      insert.run(threadId, idx, persistedMessage.role, JSON.stringify(persistedMessage), now);
    });
    this.db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId);
  }

  appendToolExecution(threadId: string, record: ToolExecutionRecord): number {
    return this.withThreadWrite(threadId, () => this.appendToolExecutionOwned(threadId, record));
  }

  private appendToolExecutionOwned(threadId: string, record: ToolExecutionRecord): number {
    if (!this.hasThread(threadId)) {
      throw new Error(`Thread "${threadId}" 不存在`);
    }
    const persisted = prepareToolExecutionRecordForPersistence(record);
    const recordJson = JSON.stringify(persisted);
    const now = this.now().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const sequenceState = this.db
        .prepare("SELECT next_sequence FROM thread_tool_execution_state WHERE thread_id = ?")
        .get(threadId) as ToolExecutionSequenceStateRow | undefined;
      if (sequenceState === undefined) {
        throw new Error(`Thread "${threadId}" 缺少 Tool execution sequence state`);
      }
      const sequence = sequenceState.next_sequence;
      this.db
        .prepare(
          `INSERT INTO tool_executions
           (thread_id, sequence, id, tool_call_id, agent_name, tool_name, record_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          threadId,
          sequence,
          persisted.id,
          persisted.toolCallId,
          persisted.agentName,
          persisted.toolName,
          recordJson,
          persisted.createdAt,
        );
      this.db
        .prepare("UPDATE thread_tool_execution_state SET next_sequence = ? WHERE thread_id = ?")
        .run(sequence + 1, threadId);
      if (record.appOutput !== undefined) {
        this.insertAppOutput(
          threadId,
          record.id,
          record.appOutput,
          new Date(Date.parse(now) + APP_OUTPUT_LIMITS.maxAgeMs).toISOString(),
        );
      }
      this.enforceAppOutputRetention(threadId);
      this.enforceToolExecutionRetentionInTransaction(threadId, now);
      this.db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId);
      this.db.exec("COMMIT");
      return sequence;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private readAppOutputRow(json: string, expiresAt: string): AppOutputResult {
    const result = appOutputResultSchema.parse(JSON.parse(json));
    return result.status === "available" && Date.parse(expiresAt) <= this.now().getTime()
      ? { status: "expired" }
      : result;
  }

  private insertAppOutput(
    threadId: string,
    operationId: string,
    value: AppOutputResult,
    expiresAt: string,
  ): void {
    const result =
      value.status === "available" && Date.parse(expiresAt) <= this.now().getTime()
        ? { status: "expired" as const }
        : prepareAppOutputForPersistence(value);
    const json = JSON.stringify(result);
    this.db
      .prepare(
        `INSERT INTO operation_app_outputs
      (thread_id, operation_id, result_json, descriptor_json, byte_length, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        threadId,
        operationId,
        json,
        JSON.stringify(describeAppOutput(result)),
        result.status === "available" ? Buffer.byteLength(json, "utf8") : 0,
        expiresAt,
      );
  }

  private enforceAppOutputRetention(threadId: string): void {
    const expired = JSON.stringify({ status: "expired" });
    this.db
      .prepare(
        `UPDATE operation_app_outputs SET result_json = ?, descriptor_json = ?, byte_length = 0
      WHERE thread_id = ? AND byte_length > 0 AND expires_at <= ?`,
      )
      .run(expired, expired, threadId, this.now().toISOString());
    this.db
      .prepare(
        `UPDATE operation_app_outputs SET result_json = ?, descriptor_json = ?, byte_length = 0
      WHERE thread_id = ? AND operation_id IN (
        SELECT operation_id FROM (
          SELECT o.operation_id,
            ROW_NUMBER() OVER (ORDER BY e.sequence DESC) AS rank,
            SUM(o.byte_length) OVER (ORDER BY e.sequence DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS bytes
          FROM operation_app_outputs o JOIN tool_executions e ON e.thread_id = o.thread_id AND e.id = o.operation_id
          WHERE o.thread_id = ? AND o.byte_length > 0
        ) WHERE rank > ? OR bytes > ?
      )`,
      )
      .run(
        expired,
        expired,
        threadId,
        threadId,
        APP_OUTPUT_LIMITS.threadRecords,
        APP_OUTPUT_LIMITS.threadBytes,
      );
  }

  /** Reads only a small descriptor; snapshots never materialize application bodies. */
  getAppOutputDescriptor(threadId: string, operationId: string): AppOutputDescriptor | undefined {
    if (
      this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'operation_app_outputs'",
        )
        .get() === undefined
    ) {
      return this.db
        .prepare("SELECT 1 FROM tool_executions WHERE thread_id = ? AND id = ?")
        .get(threadId, operationId) === undefined
        ? undefined
        : { status: "not_provided" };
    }
    const row = this.db
      .prepare(
        `SELECT o.descriptor_json, o.expires_at FROM tool_executions e
      LEFT JOIN operation_app_outputs o ON o.thread_id = e.thread_id AND o.operation_id = e.id
      WHERE e.thread_id = ? AND e.id = ?`,
      )
      .get(threadId, operationId) as
      | { descriptor_json: string | null; expires_at: string | null }
      | undefined;
    if (row === undefined) return undefined;
    if (row.descriptor_json === null) return { status: "not_provided" };
    const result = appOutputDescriptorSchema.parse(JSON.parse(row.descriptor_json));
    return result.status === "available" &&
      row.expires_at !== null &&
      Date.parse(row.expires_at) <= this.now().getTime()
      ? { status: "expired" }
      : result;
  }

  getAppOutput(threadId: string, operationId: string): AppOutputResult | undefined {
    const descriptor = this.getAppOutputDescriptor(threadId, operationId);
    if (descriptor === undefined || descriptor.status !== "available") return descriptor;
    const row = this.db
      .prepare(
        "SELECT result_json FROM operation_app_outputs WHERE thread_id = ? AND operation_id = ?",
      )
      .get(threadId, operationId) as { result_json: string } | undefined;
    return row === undefined
      ? { status: "not_provided" }
      : appOutputResultSchema.parse(JSON.parse(row.result_json));
  }

  private enforceToolExecutionRetentionInTransaction(threadId: string, now: string): void {
    const cutoff = new Date(
      Date.parse(now) - TOOL_EXECUTION_RETENTION_POLICY.maxAgeMs,
    ).toISOString();
    let pruned = false;
    const expired = this.db
      .prepare(
        `DELETE FROM tool_executions
          WHERE thread_id = ?
            AND created_at < ?
            AND EXISTS (
              SELECT 1
                FROM tool_execution_context_coverage
               WHERE tool_execution_context_coverage.thread_id = tool_executions.thread_id
                 AND tool_execution_context_coverage.execution_id = tool_executions.id
            )`,
      )
      .run(threadId, cutoff);
    pruned = Number(expired.changes) > 0;

    const overflowRows = this.db
      .prepare(
        `SELECT sequence
           FROM (
             SELECT sequence,
                    ROW_NUMBER() OVER (ORDER BY sequence DESC) AS retained_rank,
                    SUM(length(CAST(record_json AS BLOB))) OVER (
                      ORDER BY sequence DESC
                      ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                    ) AS retained_bytes
               FROM tool_executions
              WHERE thread_id = ?
           )
          WHERE retained_rank > ? OR retained_bytes > ?`,
      )
      .all(
        threadId,
        TOOL_EXECUTION_RETENTION_POLICY.maxRecordsPerThread,
        TOOL_EXECUTION_RETENTION_POLICY.maxBytesPerThread,
      ) as unknown as ToolExecutionRetentionRow[];
    if (overflowRows.length > 0) {
      const remove = this.db.prepare(
        `DELETE FROM tool_executions
          WHERE thread_id = ?
            AND sequence = ?
            AND EXISTS (
              SELECT 1
                FROM tool_execution_context_coverage
               WHERE tool_execution_context_coverage.thread_id = tool_executions.thread_id
                 AND tool_execution_context_coverage.execution_id = tool_executions.id
            )`,
      );
      for (const row of overflowRows) {
        const removed = remove.run(threadId, row.sequence);
        pruned = Number(removed.changes) > 0 || pruned;
      }
    }

    if (pruned) {
      // Checkpoint readers must not mistake a retained suffix for a complete execution transcript.
      this.db
        .prepare(
          `INSERT INTO thread_transcript_state (thread_id, completeness)
           VALUES (?, 'legacy_snapshot')
           ON CONFLICT(thread_id) DO UPDATE SET completeness = 'legacy_snapshot'`,
        )
        .run(threadId);
    }
  }

  listToolExecutions(
    threadId: string,
    options: ListToolExecutionsOptions = {},
  ): SequencedToolExecutionRecord[] {
    const { afterSequence, throughSequence, limit } = this.resolveToolExecutionListRange(options);
    if (throughSequence <= afterSequence) {
      return [];
    }
    const rows = this.db
      .prepare(
        `SELECT sequence, record_json
           FROM tool_executions
          WHERE thread_id = ?
            AND sequence > ?
            AND sequence <= ?
            AND (? IS NULL OR tool_call_id = ?)
          ORDER BY sequence ASC
          LIMIT ?`,
      )
      .all(
        threadId,
        afterSequence,
        throughSequence,
        options.toolCallId ?? null,
        options.toolCallId ?? null,
        limit,
      ) as unknown as ToolExecutionRow[];
    return rows.map((row) => ({
      ...parsePersistedToolExecutionRecord(JSON.parse(row.record_json)),
      sequence: row.sequence,
    }));
  }

  listUncoveredToolExecutions(
    threadId: string,
    options: ListToolExecutionsOptions = {},
  ): SequencedToolExecutionRecord[] {
    const { afterSequence, throughSequence, limit } = this.resolveToolExecutionListRange(options);
    if (throughSequence <= afterSequence) {
      return [];
    }
    return this.uncoveredToolExecutionRecords(threadId, {
      afterSequence,
      throughSequence,
      toolCallId: options.toolCallId,
      limit,
    });
  }

  private resolveToolExecutionListRange(options: ListToolExecutionsOptions): {
    readonly afterSequence: number;
    readonly throughSequence: number;
    readonly limit: number;
  } {
    const afterSequence = options.afterSequence ?? -1;
    const throughSequence = options.throughSequence ?? Number.MAX_SAFE_INTEGER;
    const limit = options.limit ?? DEFAULT_TOOL_EXECUTION_LIMIT;
    if (!Number.isInteger(afterSequence) || afterSequence < -1) {
      throw new Error("afterSequence 必须是大于等于 -1 的整数");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TOOL_EXECUTION_LIMIT) {
      throw new Error(`limit 必须是 1-${String(MAX_TOOL_EXECUTION_LIMIT)} 之间的整数`);
    }
    if (!Number.isInteger(throughSequence) || throughSequence < -1) {
      throw new Error("throughSequence 必须是大于等于 -1 的整数");
    }
    return { afterSequence, throughSequence, limit };
  }

  private uncoveredToolExecutionRecords(
    threadId: string,
    query: {
      readonly afterSequence: number;
      readonly throughSequence: number;
      readonly toolCallId: string | undefined;
      readonly limit: number;
    },
  ): SequencedToolExecutionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT tool_executions.sequence, tool_executions.record_json
           FROM tool_executions
           LEFT JOIN tool_execution_context_coverage
             ON tool_execution_context_coverage.thread_id = tool_executions.thread_id
            AND tool_execution_context_coverage.execution_id = tool_executions.id
          WHERE tool_executions.thread_id = ?
            AND tool_executions.sequence > ?
            AND tool_executions.sequence <= ?
            AND (? IS NULL OR tool_executions.tool_call_id = ?)
            AND tool_execution_context_coverage.execution_id IS NULL
          ORDER BY tool_executions.sequence ASC
          LIMIT ?`,
      )
      .all(
        threadId,
        query.afterSequence,
        query.throughSequence,
        query.toolCallId ?? null,
        query.toolCallId ?? null,
        query.limit,
      ) as unknown as ToolExecutionRow[];
    return rows.map((row) => ({
      ...parsePersistedToolExecutionRecord(JSON.parse(row.record_json)),
      sequence: row.sequence,
    }));
  }

  listRecentToolExecutions(
    threadId: string,
    options: ListRecentEntriesOptions = {},
  ): RecentToolExecutionPage {
    const beforeSequence = options.beforeSequence ?? Number.MAX_SAFE_INTEGER;
    const limit = options.limit ?? DEFAULT_TOOL_EXECUTION_LIMIT;
    this.validateRecentPage(beforeSequence, limit, MAX_TOOL_EXECUTION_LIMIT);
    const rows = this.db
      .prepare(
        `SELECT sequence, record_json
           FROM tool_executions
          WHERE thread_id = ?
            AND sequence < ?
          ORDER BY sequence DESC
          LIMIT ?`,
      )
      .all(threadId, beforeSequence, limit + 1) as unknown as ToolExecutionRow[];
    const hasMore = rows.length > limit;
    const entries = rows
      .slice(0, limit)
      .map((row) => ({
        ...parsePersistedToolExecutionRecord(JSON.parse(row.record_json)),
        sequence: row.sequence,
      }))
      .reverse();
    return {
      entries,
      nextBeforeSequence: hasMore ? entries[0]?.sequence : undefined,
    };
  }

  hasAnyToolExecutions(threadId: string): boolean {
    if (!this.hasToolExecutionsTable()) {
      return false;
    }
    return (
      this.db.prepare("SELECT 1 FROM tool_executions WHERE thread_id = ? LIMIT 1").get(threadId) !==
      undefined
    );
  }

  listToolExecutionTimestampsByCallIds(
    threadId: string,
    toolCallIds: readonly string[],
  ): ToolExecutionTimestampEntry[] {
    const uniqueCallIds = [
      ...new Set(toolCallIds.filter((callId) => typeof callId === "string" && callId.length > 0)),
    ];
    if (uniqueCallIds.length === 0 || !this.hasToolExecutionsTable()) {
      return [];
    }
    const withCoverage = this.hasToolExecutionCoverageTable();
    const chunkSize = 200;
    const collected: ToolExecutionTimestampEntry[] = [];
    for (let offset = 0; offset < uniqueCallIds.length; offset += chunkSize) {
      const chunk = uniqueCallIds.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const sql = withCoverage
        ? `SELECT
             tool_executions.sequence AS sequence,
             tool_executions.tool_call_id AS tool_call_id,
             tool_executions.created_at AS created_at,
             tool_execution_context_coverage.transcript_sequence AS transcript_sequence
           FROM tool_executions
           LEFT JOIN tool_execution_context_coverage
             ON tool_execution_context_coverage.thread_id = tool_executions.thread_id
            AND tool_execution_context_coverage.execution_id = tool_executions.id
           WHERE tool_executions.thread_id = ?
             AND tool_executions.tool_call_id IN (${placeholders})
           ORDER BY tool_executions.sequence ASC`
        : `SELECT
             sequence,
             tool_call_id,
             created_at,
             NULL AS transcript_sequence
           FROM tool_executions
           WHERE thread_id = ?
             AND tool_call_id IN (${placeholders})
           ORDER BY sequence ASC`;
      const rows = this.db.prepare(sql).all(threadId, ...chunk);
      for (const row of rows) {
        if (!isToolExecutionTimestampRow(row)) {
          continue;
        }
        collected.push({
          sequence: row.sequence,
          toolCallId: row.tool_call_id,
          createdAt: row.created_at,
          coverageTranscriptSequence: row.transcript_sequence,
        });
      }
    }
    if (uniqueCallIds.length > chunkSize) {
      collected.sort((left, right) => left.sequence - right.sequence);
    }
    return collected;
  }

  private hasToolExecutionsTable(): boolean {
    if (!this.readOnly) {
      return true;
    }
    if (this.toolExecutionsTableExists === undefined) {
      this.toolExecutionsTableExists =
        this.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tool_executions'")
          .get() !== undefined;
    }
    return this.toolExecutionsTableExists;
  }

  private hasToolExecutionCoverageTable(): boolean {
    if (!this.readOnly) {
      return true;
    }
    if (this.toolExecutionCoverageTableExists === undefined) {
      this.toolExecutionCoverageTableExists =
        this.db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tool_execution_context_coverage'",
          )
          .get() !== undefined;
    }
    return this.toolExecutionCoverageTableExists;
  }

  getToolExecution(
    threadId: string,
    executionId: string,
  ): SequencedToolExecutionRecord | undefined {
    const row = this.db
      .prepare("SELECT sequence, record_json FROM tool_executions WHERE thread_id = ? AND id = ?")
      .get(threadId, executionId) as ToolExecutionRow | undefined;
    if (!row) {
      return undefined;
    }
    return {
      ...parsePersistedToolExecutionRecord(JSON.parse(row.record_json)),
      sequence: row.sequence,
    };
  }

  getTranscriptCompleteness(threadId: string): TranscriptCompleteness {
    const row = this.db
      .prepare("SELECT completeness FROM thread_transcript_state WHERE thread_id = ?")
      .get(threadId) as TranscriptCompletenessRow | undefined;
    if (row?.completeness === COMPACTION_TRANSCRIPT_COMPLETENESS[0]) {
      return COMPACTION_TRANSCRIPT_COMPLETENESS[0];
    }
    return COMPACTION_TRANSCRIPT_COMPLETENESS[1];
  }

  listTranscriptMessages(
    threadId: string,
    options: ListTranscriptMessagesOptions = {},
  ): ArchivedTranscriptMessage[] {
    return this.transcriptMessageRows(threadId, options).map(parseTranscriptMessageRow);
  }

  private transcriptMessageRows(
    threadId: string,
    options: ListTranscriptMessagesOptions,
  ): TranscriptMessageRow[] {
    const afterSequence = options.afterSequence ?? -1;
    const throughSequence = options.throughSequence ?? Number.MAX_SAFE_INTEGER;
    const limit = options.limit ?? DEFAULT_TRANSCRIPT_LIMIT;
    this.validateTranscriptRange(afterSequence, throughSequence, limit, MAX_TRANSCRIPT_LIST_LIMIT);
    if (throughSequence <= afterSequence) {
      return [];
    }
    return this.db
      .prepare(
        `SELECT sequence, provenance, created_at, message_json
           FROM transcript_messages
          WHERE thread_id = ?
            AND sequence > ?
            AND sequence <= ?
          ORDER BY sequence ASC
          LIMIT ?`,
      )
      .all(threadId, afterSequence, throughSequence, limit) as unknown as TranscriptMessageRow[];
  }

  listRecentTranscriptMessages(
    threadId: string,
    options: ListRecentEntriesOptions = {},
  ): RecentTranscriptMessagePage {
    const beforeSequence = options.beforeSequence ?? Number.MAX_SAFE_INTEGER;
    const limit = options.limit ?? DEFAULT_TRANSCRIPT_LIMIT;
    this.validateRecentPage(beforeSequence, limit, MAX_TRANSCRIPT_LIST_LIMIT);
    const rows = this.db
      .prepare(
        `SELECT sequence, provenance, created_at, message_json
           FROM transcript_messages
          WHERE thread_id = ?
            AND sequence < ?
          ORDER BY sequence DESC
          LIMIT ?`,
      )
      .all(threadId, beforeSequence, limit + 1) as unknown as TranscriptMessageRow[];
    const hasMore = rows.length > limit;
    const entries = rows.slice(0, limit).map(parseTranscriptMessageRow).reverse();
    return {
      entries,
      nextBeforeSequence: hasMore ? entries[0]?.sequence : undefined,
    };
  }

  readTranscriptTurnContext(
    threadId: string,
    firstSequence: number,
    lastSequence: number,
    options: ReadTranscriptTurnContextOptions = {},
  ): TranscriptTurnContext {
    if (
      !Number.isInteger(firstSequence) ||
      !Number.isInteger(lastSequence) ||
      firstSequence < 0 ||
      lastSequence < firstSequence
    ) {
      throw new Error(
        `Invalid transcript turn context range [${String(firstSequence)}, ${String(lastSequence)}]`,
      );
    }
    const includeLeadingTurn = options.includeLeadingTurn ?? true;
    const includeTrailingTurn = options.includeTrailingTurn ?? true;

    let leadingTurnNodes: readonly TranscriptTurnContextNode[] = [];
    if (includeLeadingTurn && firstSequence > 0) {
      const priorUserRow = this.db
        .prepare(
          `SELECT sequence, created_at
             FROM transcript_messages
            WHERE thread_id = ?
              AND sequence < ?
              AND role = 'user'
            ORDER BY sequence DESC
            LIMIT 1`,
        )
        .get(threadId, firstSequence);
      const turnStartSequence = isTranscriptTurnBoundaryRow(priorUserRow)
        ? priorUserRow.sequence
        : 0;
      leadingTurnNodes = this.readTranscriptTurnNodesInRange(
        threadId,
        turnStartSequence,
        firstSequence,
      );
    }

    let nextUserAfterWindow: TranscriptTurnBoundary | undefined;
    let trailingTurnNodes: readonly TranscriptTurnContextNode[] = [];
    if (includeTrailingTurn) {
      const nextUserRow = this.db
        .prepare(
          `SELECT sequence, created_at
             FROM transcript_messages
            WHERE thread_id = ?
              AND sequence > ?
              AND role = 'user'
            ORDER BY sequence ASC
            LIMIT 1`,
        )
        .get(threadId, lastSequence);
      if (isTranscriptTurnBoundaryRow(nextUserRow)) {
        nextUserAfterWindow = {
          sequence: nextUserRow.sequence,
          createdAt: nextUserRow.created_at,
        };
      }
      trailingTurnNodes = this.readTranscriptTurnNodesInRange(
        threadId,
        lastSequence + 1,
        nextUserAfterWindow?.sequence,
      );
    }

    return {
      leadingTurnNodes,
      trailingTurnNodes,
      nextUserAfterWindow,
    };
  }

  private readTranscriptTurnNodesInRange(
    threadId: string,
    fromInclusive: number,
    toExclusive: number | undefined,
  ): TranscriptTurnContextNode[] {
    if (toExclusive !== undefined && fromInclusive >= toExclusive) {
      return [];
    }
    const baseSelectSql = `SELECT
      tm.sequence AS sequence,
      tm.role AS role,
      tm.created_at AS created_at,
      CASE
        WHEN tm.role = 'assistant'
         AND instr(tm.message_json, '"tool-call"') > 0
         AND json_valid(tm.message_json)
         AND json_type(tm.message_json, '$.content') = 'array'
        THEN (
          SELECT json_group_array(json_extract(part.value, '$.toolCallId'))
            FROM json_each(tm.message_json, '$.content') AS part
           WHERE json_type(part.value) = 'object'
              AND json_extract(part.value, '$.type') = 'tool-call'
              AND json_type(part.value, '$.toolCallId') = 'text'
              AND length(json_extract(part.value, '$.toolCallId')) > 0
        )
        WHEN tm.role = 'tool'
         AND instr(tm.message_json, '"tool-result"') > 0
         AND json_valid(tm.message_json)
         AND json_type(tm.message_json, '$.content') = 'array'
        THEN (
          SELECT json_group_array(json_extract(part.value, '$.toolCallId'))
            FROM json_each(tm.message_json, '$.content') AS part
           WHERE json_type(part.value) = 'object'
              AND json_extract(part.value, '$.type') = 'tool-result'
              AND json_type(part.value, '$.toolCallId') = 'text'
              AND length(json_extract(part.value, '$.toolCallId')) > 0
        )
        ELSE NULL
      END AS tool_call_ids_json
    FROM transcript_messages AS tm`;
    const rows =
      toExclusive === undefined
        ? this.db
            .prepare(
              `${baseSelectSql}
               WHERE tm.thread_id = ?
                 AND tm.sequence >= ?
               ORDER BY tm.sequence ASC`,
            )
            .all(threadId, fromInclusive)
        : this.db
            .prepare(
              `${baseSelectSql}
               WHERE tm.thread_id = ?
                 AND tm.sequence >= ?
                 AND tm.sequence < ?
               ORDER BY tm.sequence ASC`,
            )
            .all(threadId, fromInclusive, toExclusive);
    const nodes: TranscriptTurnContextNode[] = [];
    for (const row of rows) {
      if (!isTranscriptTurnContextNodeRow(row)) {
        continue;
      }
      nodes.push({
        sequence: row.sequence,
        role: row.role,
        createdAt: row.created_at,
        toolCallIds: parseToolCallIdsJson(row.tool_call_ids_json),
      });
    }
    return nodes;
  }

  getLatestCheckpoint(threadId: string): CompactionCheckpoint | undefined {
    const rows = this.db
      .prepare(
        `SELECT schema_version, checkpoint_json
           FROM compaction_checkpoints
          WHERE thread_id = ?
          ORDER BY generation DESC`,
      )
      .all(threadId) as unknown as CompactionCheckpointRow[];
    for (const row of rows) {
      try {
        return this.withCurrentTranscriptCompleteness(threadId, parseCompactionCheckpointRow(row));
      } catch (error) {
        if (error instanceof UnsupportedCompactionCheckpointVersionError) {
          throw error;
        }
        // A corrupt row must not hide the previous valid checkpoint.
      }
    }
    return undefined;
  }

  getLatestSummaryCheckpoint(threadId: string): CompactionCheckpoint | undefined {
    const rows = this.db
      .prepare(
        `SELECT schema_version, checkpoint_json
           FROM compaction_checkpoints
          WHERE thread_id = ?
          ORDER BY generation DESC`,
      )
      .all(threadId) as unknown as CompactionCheckpointRow[];
    for (const row of rows) {
      try {
        const checkpoint = parseCompactionCheckpointRow(row);
        if (
          checkpoint.version === TASK_SUMMARY_CHECKPOINT_VERSION ||
          checkpoint.summary.status === "valid"
        ) {
          return this.withCurrentTranscriptCompleteness(threadId, checkpoint);
        }
      } catch (error) {
        if (error instanceof UnsupportedCompactionCheckpointVersionError) {
          throw error;
        }
        // Invalid rows are never eligible as the semantic-summary recovery point.
      }
    }
    return undefined;
  }

  getCheckpoint(threadId: string, checkpointId: string): CompactionCheckpoint | undefined {
    const row = this.db
      .prepare(
        `SELECT schema_version, checkpoint_json
           FROM compaction_checkpoints
          WHERE thread_id = ? AND id = ?`,
      )
      .get(threadId, checkpointId) as CompactionCheckpointRow | undefined;
    if (row === undefined) {
      return undefined;
    }
    try {
      return this.withCurrentTranscriptCompleteness(threadId, parseCompactionCheckpointRow(row));
    } catch (error) {
      if (error instanceof UnsupportedCompactionCheckpointVersionError) {
        throw error;
      }
      return undefined;
    }
  }

  loadSessionState(threadId: string): ThreadSessionState {
    if (!this.hasThread(threadId)) {
      throw new Error(`Thread "${threadId}" 不存在`);
    }
    const activeProjection = repairActiveToolProtocol(this.getMessages(threadId));
    return {
      messages: activeProjection.messages,
      checkpoint: this.getLatestCheckpoint(threadId),
      transcriptCompleteness: this.getTranscriptCompleteness(threadId),
    };
  }

  commitCompaction(threadId: string, input: CommitCompactionInput): CompactionCheckpointV3 {
    return this.withThreadWrite(threadId, () => this.commitCompactionOwned(threadId, input));
  }

  private commitCompactionOwned(
    threadId: string,
    input: CommitCompactionInput,
  ): CompactionCheckpointV3 {
    if (!this.hasThread(threadId)) throw new Error(`Thread "${threadId}" 不存在`);
    const messages = input.messages.map((message) => modelMessageSchema.parse(message));
    const expectedActiveMessages = input.expectedActiveMessages.map((message) =>
      modelMessageSchema.parse(message),
    );
    const activeProjection = repairActiveToolProtocol(messages);
    if (activeProjection.status !== ACTIVE_TOOL_PROTOCOL_REPAIR_STATUS.valid) {
      const malformedIds = [
        ...new Set([
          ...activeProjection.removedToolCallIds,
          ...activeProjection.removedToolResultIds,
        ]),
      ].sort();
      throw new Error(
        `Compaction active projection contains malformed Tool protocol: ${malformedIds.join(", ")}`,
      );
    }
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const currentActiveMessages = repairActiveToolProtocol(this.getMessages(threadId)).messages;
      if (JSON.stringify(currentActiveMessages) !== JSON.stringify(expectedActiveMessages)) {
        throw new Error(
          "Compaction active projection changed after the draft snapshot was captured",
        );
      }
      const previous = this.getLatestCheckpoint(threadId);
      if (previous?.id !== input.expectedLatestCheckpointId) {
        throw new Error(
          "Compaction checkpoint ancestry changed after the draft snapshot was captured",
        );
      }
      const legacyArchiveMessages = this.legacySummaryFragmentsToArchive(
        threadId,
        currentActiveMessages,
        messages,
      );
      const currentMessageHighWatermark = this.maxTranscriptMessageSequence(threadId);
      const generationRow = this.db
        .prepare(
          "SELECT COALESCE(MAX(generation), 0) AS maxGeneration FROM compaction_checkpoints WHERE thread_id = ?",
        )
        .get(threadId) as { readonly maxGeneration: number };
      const transcript: CompactionTranscript = {
        messages: {
          fromSequenceExclusive: previous?.transcript.messages.throughSequence ?? -1,
          throughSequence: currentMessageHighWatermark + legacyArchiveMessages.length,
        },
        toolExecutions: {
          fromSequenceExclusive: previous?.transcript.toolExecutions.throughSequence ?? -1,
          throughSequence: this.maxToolExecutionSequence(threadId),
        },
        completeness: this.getTranscriptCompleteness(threadId),
      };
      // Metadata describes the retained active evidence. The durable execution ledger,
      // not this bounded checkpoint projection, remains the execution fact source.
      const activeToolCallIds = new Set(
        expectedActiveMessages.flatMap((message) =>
          Array.isArray(message.content)
            ? message.content.flatMap((part) =>
                part.type === "tool-call" ? [part.toolCallId] : [],
              )
            : [],
        ),
      );
      const records = this.listRecentToolExecutions(threadId, {
        limit: MAX_TOOL_EXECUTION_LIMIT,
      }).entries.filter((record) => activeToolCallIds.has(record.toolCallId));
      const checkpoint = createSummaryCheckpoint({
        summary: input.summary,
        generation: generationRow.maxGeneration + 1,
        transcript,
        ...(previous === undefined ? {} : { previousCheckpointId: previous.id }),
        toolState: buildCompactionToolState(
          expectedActiveMessages,
          records,
          32,
          transcript.completeness,
        ),
        createdAt: now,
      });
      input.validateCheckpoint?.(checkpoint);
      for (const [index, legacyArchiveMessage] of legacyArchiveMessages.entries()) {
        // Only old summary fragments absent from the transcript need a durable copy.
        // Existing checkpoints, ledger items and originals remain in their own tables.
        this.db
          .prepare(
            `INSERT INTO transcript_messages
        (thread_id,sequence,role,message_json,provenance,created_at) VALUES (?,?,?,?,?,?)`,
          )
          .run(
            threadId,
            currentMessageHighWatermark + index + 1,
            legacyArchiveMessage.role,
            JSON.stringify(legacyArchiveMessage),
            TRANSCRIPT_MESSAGE_PROVENANCES[1],
            now,
          );
      }
      this.db
        .prepare(
          `INSERT INTO compaction_checkpoints
      (id, thread_id, generation, schema_version, message_from_sequence, message_through_sequence,
       tool_from_sequence, tool_through_sequence, checkpoint_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          checkpoint.id,
          threadId,
          checkpoint.generation,
          checkpoint.version,
          transcript.messages.fromSequenceExclusive,
          transcript.messages.throughSequence,
          transcript.toolExecutions.fromSequenceExclusive,
          transcript.toolExecutions.throughSequence,
          JSON.stringify(checkpoint),
          checkpoint.createdAt,
        );
      this.replaceMessagesInTransaction(threadId, messages, now);
      // Legacy recovery metadata is historical data; V3 never uses it as an execution gate.
      this.db.exec("COMMIT");
      return checkpoint;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private legacySummaryFragmentsToArchive(
    threadId: string,
    previousMessages: readonly ModelMessage[],
    retainedMessages: readonly ModelMessage[],
  ): ModelMessage[] {
    const payload = (message: ModelMessage) =>
      typeof message.content === "string"
        ? readCompactionSummaryPayload(message.content)
        : undefined;
    const retained = new Set(retainedMessages.map(payload));
    const fragments = new Map<string, ModelMessage>();
    const archived = this.db.prepare(
      "SELECT 1 FROM transcript_messages WHERE thread_id=? AND json_extract(message_json, '$.content') IN (?, ?) LIMIT 1",
    );
    for (const message of previousMessages) {
      const fragment = payload(message);
      if (fragment === undefined || fragment.length === 0 || retained.has(fragment)) continue;
      const safeFragment = redactSecretText(fragment);
      const archivedMessage = createLegacyCompactionTranscriptMessage(safeFragment);
      if (!archived.get(threadId, String(message.content), String(archivedMessage.content))) {
        fragments.set(safeFragment, archivedMessage);
      }
    }
    return [...fragments.values()];
  }

  getContextRecovery(threadId: string): ContextRecoveryState | undefined {
    if (this.getLatestCheckpoint(threadId)?.version === TASK_SUMMARY_CHECKPOINT_VERSION) {
      return undefined;
    }
    const ledger = new SemanticLedger(this.db);
    const recovery = ledger.recovery(threadId);
    if (!recovery) return undefined;
    const checkpoint = this.getCheckpoint(threadId, recovery.checkpointId);
    if (!checkpoint) throw new Error("Recovery checkpoint is missing");
    const goalId = checkpoint.version === 2 ? checkpoint.semanticState.goal?.id : undefined;
    return {
      ...recovery,
      // Recovery replaces the normal semantic prompt, so all live constraints and
      // the current goal must be read, including those pruned from its projection.
      requiredItems: ledger
        .rows(threadId, checkpoint.generation)
        .flatMap((row) =>
          row.status === "active" &&
          (row.category === "constraint" || (row.category === "goal" && row.item_id === goalId))
            ? [{ itemId: row.item_id, version: row.generation, category: row.category }]
            : [],
        ),
    };
  }

  /** Historical ledger access; new task summaries do not add semantic facts. */
  getSemanticLedgerRows(threadId: string) {
    return new SemanticLedger(this.db).rows(
      threadId,
      this.getLatestCheckpoint(threadId)?.generation ?? 0,
    );
  }

  readTranscriptHistory(threadId: string, headId: string, request: TranscriptHistoryRequest) {
    return readHistory(this.db, this, threadId, headId, request);
  }

  readCheckpointTranscript(
    threadId: string,
    options: ReadCheckpointTranscriptOptions,
  ): CheckpointTranscriptPage {
    if (!TRANSCRIPT_ENTRY_KINDS.includes(options.kind)) {
      throw new Error("kind 必须是 message、tool_execution 或 legacy_context");
    }
    const checkpoint = this.getCheckpoint(threadId, options.checkpointId);
    if (checkpoint === undefined) {
      throw new Error("checkpoint 不存在、已损坏或不属于当前 thread");
    }
    const limit = options.limit ?? DEFAULT_TRANSCRIPT_LIMIT;
    const range =
      options.kind === "legacy_context"
        ? { fromSequenceExclusive: -1, throughSequence: Number.MAX_SAFE_INTEGER }
        : options.kind === "message"
          ? checkpoint.transcript.messages
          : checkpoint.transcript.toolExecutions;
    const afterSequence = Math.max(
      options.afterSequence ?? range.fromSequenceExclusive,
      range.fromSequenceExclusive,
    );
    this.validateTranscriptRange(
      afterSequence,
      range.throughSequence,
      limit,
      MAX_TRANSCRIPT_PAGE_LIMIT,
    );

    const candidates =
      options.kind === "legacy_context"
        ? this.listLegacyContextEntries(threadId, checkpoint, afterSequence, limit + 1)
        : options.kind === "message"
          ? this.transcriptMessageRows(threadId, {
              afterSequence,
              throughSequence: range.throughSequence,
              limit: limit + 1,
            })
          : this.listToolExecutions(threadId, {
              afterSequence,
              throughSequence: range.throughSequence,
              limit: Math.min(limit + 1, MAX_TOOL_EXECUTION_LIMIT),
            }).map((entry) => ({ kind: "tool_execution" as const, ...entry }));
    const hasMore = candidates.length > limit;
    // A malformed lookahead row must not break an otherwise valid page or exact read.
    const entries: CheckpointTranscriptEntry[] = candidates
      .slice(0, limit)
      .map((entry) =>
        "message_json" in entry ? { kind: "message", ...parseTranscriptMessageRow(entry) } : entry,
      );
    const lastSequence = entries.at(-1)?.sequence;
    return {
      checkpointId: checkpoint.id,
      kind: options.kind,
      entries,
      ...(hasMore && lastSequence !== undefined ? { nextAfterSequence: lastSequence } : {}),
      ...(checkpoint.previousCheckpointId !== undefined
        ? { previousCheckpointId: checkpoint.previousCheckpointId }
        : {}),
      completeness: checkpoint.transcript.completeness,
    };
  }

  private listLegacyContextEntries(
    threadId: string,
    checkpoint: CompactionCheckpoint,
    afterSequence: number,
    limit: number,
  ): CheckpointTranscriptEntry[] {
    // A V3 page still returns ancestry, so callers can follow it to the legacy checkpoint.
    if (checkpoint.version === TASK_SUMMARY_CHECKPOINT_VERSION) return [];
    const ledger = new SemanticLedger(this.db);
    const entries: CheckpointTranscriptEntry[] = [];
    if (afterSequence < 0) {
      const recovery = ledger.recovery(threadId);
      const note = this.db
        .prepare(
          "SELECT notes FROM compaction_recovery_notes WHERE thread_id=? AND checkpoint_id=?",
        )
        .get(threadId, checkpoint.id);
      entries.push({
        kind: "legacy_context",
        sequence: 0,
        value: {
          checkpoint,
          ...(recovery?.checkpointId === checkpoint.id ? { memo: recovery.memo } : {}),
          ...(typeof note?.notes === "string" ? { notes: note.notes } : {}),
        },
      });
    }
    for (const row of ledger.page(
      threadId,
      checkpoint.generation,
      afterSequence,
      limit - entries.length,
    )) {
      entries.push({
        kind: "legacy_context",
        sequence: row.sequence,
        value: {
          ledgerItem: semanticArchiveItemSchema.parse({
            category: row.category,
            item: JSON.parse(row.item_json),
          }),
          generation: row.generation,
          status: row.status,
          scope: row.scope,
          resolution: row.resolution_json ?? null,
        },
      });
    }
    return entries;
  }

  private maxTranscriptMessageSequence(threadId: string): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(MAX(sequence), -1) AS maxSequence FROM transcript_messages WHERE thread_id = ?",
      )
      .get(threadId) as { readonly maxSequence: number };
    return row.maxSequence;
  }

  private maxToolExecutionSequence(threadId: string): number {
    const row = this.db
      .prepare("SELECT next_sequence FROM thread_tool_execution_state WHERE thread_id = ?")
      .get(threadId) as ToolExecutionSequenceStateRow | undefined;
    return (row?.next_sequence ?? 0) - 1;
  }

  private withCurrentTranscriptCompleteness(
    threadId: string,
    checkpoint: CompactionCheckpoint,
  ): CompactionCheckpoint {
    const legacy = COMPACTION_TRANSCRIPT_COMPLETENESS[1];
    const completeness =
      checkpoint.transcript.completeness === legacy ||
      this.getTranscriptCompleteness(threadId) === legacy
        ? legacy
        : COMPACTION_TRANSCRIPT_COMPLETENESS[0];
    const toolState =
      completeness === legacy && checkpoint.toolState.integrityStatus === "valid"
        ? { ...checkpoint.toolState, integrityStatus: "sanitized" as const }
        : checkpoint.toolState;
    if (checkpoint.transcript.completeness === completeness && checkpoint.toolState === toolState) {
      return checkpoint;
    }
    return {
      ...checkpoint,
      toolState,
      transcript: {
        ...checkpoint.transcript,
        completeness,
      },
    };
  }

  private validateTranscriptRange(
    afterSequence: number,
    throughSequence: number,
    limit: number,
    maxLimit: number,
  ): void {
    if (!Number.isInteger(afterSequence) || afterSequence < -1) {
      throw new Error("afterSequence 必须是大于等于 -1 的整数");
    }
    if (!Number.isInteger(throughSequence) || throughSequence < -1) {
      throw new Error("throughSequence 必须是大于等于 -1 的整数");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
      throw new Error(`limit 必须是 1-${String(maxLimit)} 之间的整数`);
    }
  }

  private validateRecentPage(beforeSequence: number, limit: number, maxLimit: number): void {
    if (
      !Number.isSafeInteger(beforeSequence) ||
      beforeSequence < 0 ||
      beforeSequence > Number.MAX_SAFE_INTEGER
    ) {
      throw new Error("beforeSequence 必须是非负安全整数");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
      throw new Error(`limit 必须是 1-${String(maxLimit)} 之间的整数`);
    }
  }

  /** A retained claim spans idle gaps. Its exact token must fence delayed callbacks. */
  retainSession(threadId: string): SessionClaim | undefined {
    if (this.claims === undefined) return undefined;
    if (this.sessionReservations.has(threadId)) throw new SessionOccupiedError(threadId);
    const claim = this.claims.acquire(threadId);
    try {
      if (this.hasThread(threadId)) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          const now = this.now().toISOString();
          this.enforceAppOutputRetention(threadId);
          this.enforceToolExecutionRetentionInTransaction(threadId, now);
          this.enforceRuntimeEventRetentionInTransaction(threadId, now);
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      }
    } catch (error) {
      claim.release();
      throw error;
    }
    this.sessionReservations.set(threadId, claim.token);
    let released = false;
    let releaseFailure: { readonly cause: unknown } | undefined;
    return {
      ...claim,
      release: () => {
        if (releaseFailure !== undefined) throw releaseFailure.cause;
        if (released) return;
        try {
          claim.release();
        } catch (cause) {
          // Underlying release may already be non-retryable; retain the reservation on failure.
          releaseFailure = { cause };
          throw cause;
        }
        released = true;
        if (this.sessionReservations.get(threadId) === claim.token) {
          this.sessionReservations.delete(threadId);
        }
      },
    };
  }

  retainThread(threadId: string): SessionClaim | undefined {
    if (this.readOnly) throw new Error("ThreadStore is read-only");
    return this.claims?.acquire(threadId);
  }

  private withThreadWrite<T>(threadId: string, operation: () => T): T {
    if (this.readOnly) throw new Error("ThreadStore is read-only");
    const claim = this.retainThread(threadId);
    try {
      claim?.assert();
      return operation();
    } finally {
      claim?.release();
    }
  }

  close(): void {
    this.claims?.close();
    this.db.close();
  }
}

/** Call only after explicit user choice and stopping old clients (which do not honor claims). */
export function migrateThreadLibrary(input: {
  readonly dir: string;
  readonly ownership: SessionOwnershipHost;
  readonly confirmStoppedLegacyClients: true;
}): { readonly backupPath: string; readonly preflight: ThreadLibraryPreflight } {
  if (input.confirmStoppedLegacyClients !== true) {
    throw new Error("Migration requires explicit confirmation that legacy clients are stopped");
  }
  const before = inspectThreadLibrary(input.dir);
  if (before.status !== "needs_migration") throw new ThreadLibraryMigrationRequiredError(before);
  const claims = new SessionClaims(before.databasePath, input.ownership);
  let gate: SessionClaim | undefined;
  try {
    gate = claims.maintenance();
    gate.assert();
    const current = inspectThreadLibrary(input.dir);
    if (current.status !== "needs_migration") {
      throw new ThreadLibraryMigrationRequiredError(current);
    }
    const sourcePath = canonicalSessionDatabasePath(current.databasePath);
    const backupPath = createThreadLibraryBackup(sourcePath, current.schemaVersion);
    gate.assert();
    const upgraded = new ThreadStore(input.dir);
    upgraded.close();
    return { backupPath, preflight: inspectThreadLibrary(input.dir) };
  } finally {
    gate?.release();
    claims.close();
  }
}

/** A consistent verified snapshot; automatic migration holds the primary write lock throughout. */
function createThreadLibraryBackup(databasePath: string, schemaVersion: number | null): string {
  const sourcePath = canonicalSessionDatabasePath(databasePath);
  const backupPath = `${sourcePath}.backup-${randomUUID()}.sqlite`;
  // Reserve an empty private file. VACUUM INTO accepts it, and cleanup owns only this file.
  const file = openSync(backupPath, "wx", 0o600);
  try {
    closeSync(file);
    const source = new DatabaseSync(sourcePath, { readOnly: true });
    try {
      source.exec(`PRAGMA busy_timeout = ${String(THREAD_STORE_BUSY_TIMEOUT_MS)};`);
      source.prepare("VACUUM INTO ?").run(backupPath);
    } finally {
      source.close();
    }
    if (process.platform !== "win32") chmodSync(backupPath, 0o600);
    const backup = new DatabaseSync(backupPath, { readOnly: true });
    try {
      const check = backup.prepare("PRAGMA quick_check").all();
      if (
        check.length !== 1 ||
        check[0]?.quick_check !== "ok" ||
        backup.prepare("PRAGMA user_version").get()?.user_version !== schemaVersion
      ) {
        throw new Error("SQLite backup verification failed; original history was not migrated");
      }
    } finally {
      backup.close();
    }
    return backupPath;
  } catch (error) {
    discardFailedThreadLibraryBackup(backupPath, error);
  }
}

/** Discard only this attempt's unusable/unneeded backup, without hiding the initiating error. */
function discardFailedThreadLibraryBackup(backupPath: string, error: unknown): never {
  try {
    rmSync(backupPath, { force: true });
  } catch (cleanupError) {
    throw new AggregateError(
      [error, cleanupError],
      `Failed to remove unsuccessful history backup: ${backupPath}`,
      { cause: error },
    );
  }
  throw error;
}

function removeStagedFreshDatabase(stagedPath: string): void {
  for (const suffix of ["", "-journal", "-wal", "-shm"] as const) {
    try {
      rmSync(`${stagedPath}${suffix}`, { force: true });
    } catch {
      // Best-effort cleanup of failed temporary staging artifacts.
    }
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isToolExecutionTimestampRow(value: unknown): value is ToolExecutionTimestampRow {
  return (
    isObjectRecord(value) &&
    typeof value.sequence === "number" &&
    typeof value.tool_call_id === "string" &&
    typeof value.created_at === "string" &&
    (value.transcript_sequence === null || typeof value.transcript_sequence === "number")
  );
}

function isTranscriptTurnBoundaryRow(value: unknown): value is TranscriptTurnBoundaryRow {
  return (
    isObjectRecord(value) &&
    typeof value.sequence === "number" &&
    typeof value.created_at === "string"
  );
}

function isTranscriptTurnContextNodeRow(value: unknown): value is TranscriptTurnContextNodeRow {
  return (
    isObjectRecord(value) &&
    typeof value.sequence === "number" &&
    typeof value.role === "string" &&
    typeof value.created_at === "string" &&
    (value.tool_call_ids_json === null || typeof value.tool_call_ids_json === "string")
  );
}

function parseToolCallIdsJson(raw: string | null): readonly string[] {
  if (raw === null || raw.length === 0) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item === "string" && item.length > 0) {
        seen.add(item);
      }
    }
    return [...seen];
  } catch {
    return [];
  }
}

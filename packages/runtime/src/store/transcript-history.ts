import { modelMessageSchema } from "ai";
import type { DatabaseSync } from "node:sqlite";
import {
  compactionCheckpointIdSchema,
  TASK_SUMMARY_CHECKPOINT_VERSION,
  UnsupportedCompactionCheckpointVersionError,
} from "../engine/compaction-checkpoint.ts";
import { readCompactionSummaryPayload } from "../engine/compactor.ts";
import type { ThreadStore } from "./thread-store.ts";

export type TranscriptHistoryRequest =
  | {
      readonly checkpointId: string;
      readonly kind: "message" | "tool_execution";
      readonly sequence: number;
    }
  | {
      readonly checkpointId: string;
      readonly kind: "users";
      readonly through?: number;
    };

export interface TranscriptOwner {
  readonly checkpointId: string;
  readonly generation: number;
}

interface UserCandidate extends TranscriptOwner {
  readonly sequence: number;
  readonly textParts: readonly string[];
}

export interface TranscriptUserWindow {
  readonly checkpointId: string;
  readonly candidates: readonly UserCandidate[];
  readonly nextThrough?: number;
  readonly skipped: number;
  readonly skippedInvalid: number;
  readonly completeness: ReturnType<ThreadStore["getTranscriptCompleteness"]>;
}
export type TranscriptHistoryResult = TranscriptOwner | TranscriptUserWindow;
export type TranscriptHistoryReader = (
  request: TranscriptHistoryRequest,
) => TranscriptHistoryResult;

const unavailable = "指定记录不在可见的 checkpoint 链中或已不可用";
type Segment = TranscriptOwner & { from: number; through: number };

// Follow real parent links, not generation numbers. A fork remaps IDs and recovery
// can skip damaged rows. Project routing metadata only; never load all summaries.
function* segments(
  db: DatabaseSync,
  threadId: string,
  headId: string,
  anchor: string,
  kind: "message" | "tool_execution",
): Generator<Segment> {
  const message = kind === "message";
  const read = db.prepare(`SELECT generation, schema_version,
   message_from_sequence AS mf, message_through_sequence AS mt,
   tool_from_sequence AS tf, tool_through_sequence AS tt,
   CASE WHEN json_valid(checkpoint_json) THEN json_extract(checkpoint_json,
    '$.id', '$.generation', '$.version', '$.previousCheckpointId',
    '$.transcript.messages.fromSequenceExclusive', '$.transcript.messages.throughSequence',
    '$.transcript.toolExecutions.fromSequenceExclusive', '$.transcript.toolExecutions.throughSequence') END AS metadata
   FROM compaction_checkpoints WHERE thread_id=? AND id=?`);
  let id: string = headId;
  let generation = Infinity;
  let ceiling = Infinity;
  let visible = false;
  while (true) {
    const row = read.get(threadId, id);
    if (
      !row ||
      typeof row.metadata !== "string" ||
      typeof row.generation !== "number" ||
      row.generation >= generation ||
      row.generation < 1 ||
      typeof row.schema_version !== "number"
    ) {
      throw new Error(unavailable);
    }
    if (row.schema_version > TASK_SUMMARY_CHECKPOINT_VERSION) {
      throw new UnsupportedCompactionCheckpointVersionError(row.schema_version);
    }
    const [actual, g, v, parent, mf, mt, tf, tt] = JSON.parse(row.metadata) as unknown[];
    const from = message ? mf : tf;
    const through = message ? mt : tt;
    if (
      actual !== id ||
      g !== row.generation ||
      v !== row.schema_version ||
      row.schema_version < 1 ||
      mf !== row.mf ||
      mt !== row.mt ||
      tf !== row.tf ||
      tt !== row.tt ||
      typeof from !== "number" ||
      typeof through !== "number" ||
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(through) ||
      from < -1 ||
      from > through ||
      through > ceiling
    ) {
      throw new Error(unavailable);
    }
    generation = row.generation;
    ceiling = from;
    if (id === anchor) visible = true;
    if (visible) yield { checkpointId: id, generation, from, through };
    if (parent === null) {
      if (!visible) throw new Error(unavailable);
      return;
    }
    const link = compactionCheckpointIdSchema.safeParse(parent);
    if (!link.success) throw new Error(unavailable);
    id = link.data;
  }
}

export function readHistory(
  db: DatabaseSync,
  store: ThreadStore,
  threadId: string,
  headId: string,
  request: TranscriptHistoryRequest,
): TranscriptHistoryResult {
  if (request.kind === "users") {
    return scanUsers(db, store, threadId, headId, request.checkpointId, request.through);
  }
  if (
    !Number.isSafeInteger(request.sequence) ||
    request.sequence < 0 ||
    !["message", "tool_execution"].includes(request.kind)
  ) {
    throw new Error(unavailable);
  }
  for (const segment of segments(db, threadId, headId, request.checkpointId, request.kind)) {
    if (request.sequence > segment.through) break;
    if (request.sequence > segment.from) {
      const owner = store.getCheckpoint(threadId, segment.checkpointId);
      if (!owner || owner.id !== segment.checkpointId || owner.generation !== segment.generation) {
        throw new Error(unavailable);
      }
      return { checkpointId: owner.id, generation: owner.generation };
    }
  }
  throw new Error(unavailable);
}

const MAX_USER_SCAN_ROWS = 500;
const MAX_USER_SCAN_BYTES = 2 * 1024 * 1024;

// Only request text leaves the store. Never substring the serialized JSON before
// redaction. An oversized individual row is skipped with an explicit signal.
function scanUsers(
  db: DatabaseSync,
  store: ThreadStore,
  threadId: string,
  headId: string,
  anchor: string,
  through?: number,
): TranscriptUserWindow {
  if (through !== undefined && (!Number.isSafeInteger(through) || through < 0)) {
    throw new Error(unavailable);
  }
  const candidates: UserCandidate[] = [];
  let remainingRows = MAX_USER_SCAN_ROWS;
  let remainingBytes = MAX_USER_SCAN_BYTES;
  let skipped = 0;
  let skippedInvalid = 0;
  let completeness = store.getTranscriptCompleteness(threadId);
  const window = (nextThrough?: number): TranscriptUserWindow => ({
    checkpointId: anchor,
    candidates,
    skipped,
    skippedInvalid,
    completeness,
    ...(nextThrough === undefined ? {} : { nextThrough }),
  });
  const rows = db.prepare(`SELECT sequence, length(CAST(message_json AS BLOB)) AS bytes
 FROM transcript_messages WHERE thread_id=? AND role='user' AND sequence>? AND sequence<=?
 ORDER BY sequence DESC LIMIT ?`);
  const fetchMessage = db.prepare(
    "SELECT message_json FROM transcript_messages WHERE thread_id=? AND sequence=? AND role='user'",
  );
  let first = true;
  for (const segment of segments(db, threadId, headId, anchor, "message")) {
    if (first && through !== undefined && through > segment.through) throw new Error(unavailable);
    first = false;
    const end = Math.min(through ?? segment.through, segment.through);
    if (end <= segment.from) continue;
    let validated = false;
    for (const row of rows.iterate(threadId, segment.from, end, remainingRows + 1)) {
      const { sequence, bytes } = row;
      if (typeof sequence !== "number" || typeof bytes !== "number") throw new Error(unavailable);
      if (remainingRows === 0 || (bytes > remainingBytes && bytes <= MAX_USER_SCAN_BYTES)) {
        return window(sequence);
      }
      remainingRows--;
      if (bytes > MAX_USER_SCAN_BYTES) {
        skipped++;
        continue;
      }
      if (!validated) {
        const owner = store.getCheckpoint(threadId, segment.checkpointId);
        if (
          !owner ||
          owner.id !== segment.checkpointId ||
          owner.generation !== segment.generation
        ) {
          throw new Error(unavailable);
        }
        if (owner.transcript.completeness === "legacy_snapshot") completeness = "legacy_snapshot";
        validated = true;
      }
      remainingBytes -= bytes;
      const value = fetchMessage.get(threadId, sequence)?.message_json;
      if (typeof value !== "string") throw new Error(unavailable);
      // Only skip unreadable messages. Checkpoint and database failures must propagate.
      let raw: unknown;
      try {
        raw = JSON.parse(value);
      } catch {
        skippedInvalid++;
        continue;
      }
      const parsed = modelMessageSchema.safeParse(raw);
      if (!parsed.success || parsed.data.role !== "user") {
        skippedInvalid++;
        continue;
      }
      const content = parsed.data.content;
      const textParts =
        typeof content === "string"
          ? [content]
          : content.filter((p) => p.type === "text").map((p) => p.text);
      if (
        !textParts.some((part) => part.trim()) ||
        readCompactionSummaryPayload(textParts[0] ?? "") !== undefined
      ) {
        continue;
      }
      candidates.push({
        checkpointId: segment.checkpointId,
        generation: segment.generation,
        sequence,
        textParts,
      });
    }
  }
  return window();
}

import type { DatabaseSync } from "node:sqlite";
import {
  compactionCheckpointIdSchema,
  TASK_SUMMARY_CHECKPOINT_VERSION,
  UnsupportedCompactionCheckpointVersionError,
} from "../engine/compaction-checkpoint.ts";
import type { ThreadStore } from "./thread-store.ts";

export type TranscriptHistoryRequest = {
  readonly checkpointId: string;
  readonly kind: "message" | "tool_execution";
  readonly sequence: number;
};

export interface TranscriptOwner {
  readonly checkpointId: string;
  readonly generation: number;
}

export type TranscriptHistoryReader = (request: TranscriptHistoryRequest) => TranscriptOwner;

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
): TranscriptOwner {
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

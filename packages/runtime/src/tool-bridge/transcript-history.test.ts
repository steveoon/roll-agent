import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ThreadStore } from "../store/thread-store.ts";
import { executeTranscriptTool, type TranscriptToolInput } from "./transcript-tool.ts";
import type { ModelMessage } from "ai";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "roll-history-"));
  const store = new ThreadStore(dir);
  const id = store.createThread();
  const db = new DatabaseSync(join(dir, "threads.db"));
  const commit = (messages: ModelMessage[]) => {
    if (messages.length) store.appendMessages(id, messages);
    return store.commitCompaction(id, {
      expectedActiveMessages: messages,
      expectedLatestCheckpointId: store.getLatestCheckpoint(id)?.id,
      messages: [],
      summary: "fixture",
    });
  };
  const read = (head: string, input: TranscriptToolInput, threadId = id) =>
    executeTranscriptTool(
      (q) => store.readCheckpointTranscript(threadId, q),
      input,
      (q) => store.readTranscriptHistory(threadId, head, q),
    );
  return {
    store,
    db,
    id,
    commit,
    read,
    close() {
      db.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
function user(content: string): ModelMessage {
  return { role: "user", content };
}

test("explicit ancestry finds owners across empty generations, enforces both bounds and redacts before chunking", () => {
  const f = fixture();
  try {
    const first = f.commit([
      user("password=private-marker\n" + "x".repeat(8200) + "tail"),
      user("second"),
    ]);
    f.commit([]);
    const head = f.commit([user("third")]);
    const future = f.commit([user("not-visible")]);
    const input = { checkpointId: head.id, scope: "ancestry", sequence: 0 } as const;
    const result = f.read(head.id, input);
    assert.equal(result.outcome.kind, "success");
    assert.match(JSON.stringify(result.raw), new RegExp(first.id, "u"));
    assert.doesNotMatch(JSON.stringify(result), /private-marker/u);
    assert.match(JSON.stringify(f.read(head.id, { ...input, offset: 8000 }).raw), /tail/u);
    assert.match(JSON.stringify(f.read(head.id, { ...input, sequence: 1 }).raw), /second/u);
    assert.match(JSON.stringify(f.read(head.id, { ...input, sequence: 2 }).raw), /third/u);
    for (const bad of [
      { ...input, sequence: 3 },
      { ...input, checkpointId: future.id },
      { ...input, checkpointId: first.id, sequence: 2 },
      { ...input, kind: "legacy_context" as const },
      { ...input, afterSequence: 0 },
      { ...input, offset: 99999 },
      { checkpointId: head.id, sequence: 0 },
    ]) {
      const rejected = f.read(head.id, bad);
      assert.equal(rejected.outcome.kind, "invalid_input");
      assert.doesNotMatch(JSON.stringify(rejected), /not-visible/u);
    }
    const fork = f.store.forkSnapshot(f.store.readSnapshot(f.id));
    const forkHead = f.store.getLatestCheckpoint(fork)!.id;
    assert.equal(f.read(forkHead, input, fork).outcome.kind, "invalid_input");
    assert.equal(
      f.read(forkHead, { ...input, checkpointId: forkHead }, fork).outcome.kind,
      "success",
    );
    f.db.prepare("DELETE FROM transcript_messages WHERE thread_id=? AND sequence=0").run(f.id);
    assert.equal(f.read(head.id, input).outcome.kind, "invalid_input");
  } finally {
    f.close();
  }
});

test("a missing or corrupt parent does not silently redirect a lookup", () => {
  const f = fixture();
  try {
    f.commit([user("old")]);
    const middle = f.commit([user("middle")]);
    const head = f.commit([user("latest")]);
    const lookup = () => f.read(head.id, { checkpointId: head.id, scope: "ancestry", sequence: 0 });
    f.db
      .prepare(
        "UPDATE compaction_checkpoints SET checkpoint_json = json_set(checkpoint_json,'$.previousCheckpointId',?) WHERE id=?",
      )
      .run(head.id, middle.id);
    assert.equal(lookup().outcome.kind, "invalid_input");
    f.db
      .prepare("UPDATE compaction_checkpoints SET checkpoint_json = 'broken' WHERE id=?")
      .run(middle.id);
    assert.equal(lookup().outcome.kind, "invalid_input");
    f.db.prepare("DELETE FROM compaction_checkpoints WHERE id=?").run(middle.id);
    assert.equal(lookup().outcome.kind, "invalid_input");
  } finally {
    f.close();
  }
});

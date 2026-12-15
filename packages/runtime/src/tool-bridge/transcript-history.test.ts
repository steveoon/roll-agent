import { createLegacyCompactionTranscriptMessage } from "../engine/compactor.ts";
import { z } from "zod";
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
    const assertRejected = () => {
      for (const input of [{ sequence: 0 }, { query: "latest" }]) {
        assert.equal(
          f.read(head.id, { checkpointId: head.id, scope: "ancestry", ...input }).outcome.kind,
          "invalid_input",
        );
      }
    };
    f.db
      .prepare(
        "UPDATE compaction_checkpoints SET checkpoint_json = json_set(checkpoint_json,'$.previousCheckpointId',?) WHERE id=?",
      )
      .run(head.id, middle.id);
    assertRejected();
    f.db
      .prepare("UPDATE compaction_checkpoints SET checkpoint_json = 'broken' WHERE id=?")
      .run(middle.id);
    assertRejected();
    f.db.prepare("DELETE FROM compaction_checkpoints WHERE id=?").run(middle.id);
    assertRejected();
  } finally {
    f.close();
  }
});

const searchPage = z.object({
  entries: z.array(
    z.object({
      checkpointId: z.string(),
      generation: z.number(),
      sequence: z.number(),
      snippet: z.string().max(200),
    }),
  ),
  skippedOversize: z.number(),
  nextCursor: z.string().optional(),
});

test("only original user text participates in redacted ranking and bounded browsing", () => {
  const f = fixture();
  try {
    const first = f.commit([
      user("x".repeat(300) + "Roll 地图 password=private-marker"),
      user("地图和 roll"),
      { role: "assistant", content: "ROLL 地图 secret-assistant" },
    ]);
    const head = f.commit([
      createLegacyCompactionTranscriptMessage("roll 地图 derived"),
      {
        role: "user",
        content: [
          { type: "text", text: "地图撤销" },
          { type: "image", image: "iVBORw0KGgo=" },
        ],
        providerOptions: { test: { raw: "hidden-provider" } },
      },
      user("Roll 地图 新版 data:image/png;base64,iVBORw0KGgo="),
    ]);
    const future = f.commit([user("Roll 地图 future")]);
    const options = {
      checkpointId: head.id,
      scope: "ancestry",
      query: "rOLL 地图",
      limit: 2,
    } as const;
    const search = (args: TranscriptToolInput) => {
      const result = f.read(head.id, args);
      assert.equal(result.outcome.kind, "success");
      assert.doesNotMatch(
        JSON.stringify(result),
        /derived|secret-assistant|future|private-marker|iVBOR|hidden-provider/u,
      );
      return searchPage.parse(result.raw);
    };
    const page = search(options);
    assert.deepEqual(
      page.entries.map((e) => e.sequence),
      [5, 0],
    );
    assert.equal(page.entries[1]?.checkpointId, first.id);
    assert.match(page.entries[1]!.snippet, /Roll 地图/u);
    assert.ok(page.nextCursor);
    const next = search({ ...options, cursor: page.nextCursor });
    assert.deepEqual(
      next.entries.map((e) => e.sequence),
      [1, 4],
    );
    assert.equal(next.nextCursor, undefined);
    assert.deepEqual(
      search({ checkpointId: head.id, scope: "ancestry", role: "user" }).entries.map(
        (e) => e.sequence,
      ),
      [5, 4, 1, 0],
    );
    for (const query of [
      "private-marker",
      "derived",
      "secret-assistant",
      "iVBOR",
      "hidden-provider",
      "future",
    ]) {
      assert.deepEqual(search({ ...options, query }).entries, []);
    }
    assert.deepEqual(
      search({ ...options, checkpointId: first.id }).entries.map((e) => e.sequence),
      [0, 1],
    );
    for (const invalid of [
      { checkpointId: future.id },
      { cursor: "6:0" },
      { cursor: "start:9" },
      { cursor: "bad" },
      { query: "  " },
      { query: " , " },
      { query: "a b c d e f g h i j k l m" },
    ]) {
      assert.equal(f.read(head.id, { ...options, ...invalid }).outcome.kind, "invalid_input");
    }
    const fork = f.store.forkSnapshot(f.store.readSnapshot(f.id));
    const forkHead = f.store.getLatestCheckpoint(fork)!.id;
    assert.equal(f.read(forkHead, options, fork).outcome.kind, "invalid_input");
    const copied = searchPage.parse(
      f.read(forkHead, { ...options, checkpointId: forkHead }, fork).raw,
    );
    assert.equal(copied.entries.length, 2);
    assert.ok(
      copied.entries.every((e) => e.checkpointId !== head.id && e.checkpointId !== future.id),
    );
    assert.equal(
      executeTranscriptTool(() => assert.fail("legacy reader must not be invoked"), options).outcome
        .kind,
      "invalid_input",
    );
  } finally {
    f.close();
  }
});

test("damaged user messages are skipped within the same window, exact reads stay strict", () => {
  const f = fixture();
  try {
    f.commit([user("healthy-old"), user("bad-json"), user("bad-role")]);
    const head = f.commit([user("healthy-new")]);
    const update = f.db.prepare(
      "UPDATE transcript_messages SET message_json=? WHERE thread_id=? AND sequence=?",
    );
    update.run("private-marker", f.id, 1);
    update.run(JSON.stringify({ role: "assistant", content: "private-marker" }), f.id, 2);
    const base = { checkpointId: head.id, scope: "ancestry" } as const;
    for (const request of [{ role: "user" as const }, { query: "healthy" }]) {
      const result = f.read(head.id, { ...base, ...request });
      assert.equal(result.outcome.kind, "success");
      const page = searchPage.extend({ skippedInvalid: z.number() }).parse(result.raw);
      assert.equal(page.skippedInvalid, 2);
      assert.deepEqual(
        page.entries.map((e) => e.sequence),
        [3, 0],
      );
      assert.doesNotMatch(JSON.stringify(result), /private-marker/u);
    }
    assert.match(JSON.stringify(f.read(head.id, { ...base, sequence: 0 }).raw), /healthy-old/u);
    const failed = f.read(head.id, { ...base, sequence: 1 });
    assert.equal(failed.outcome.kind, "invalid_input");
    assert.doesNotMatch(JSON.stringify(failed), /private-marker/u);
  } finally {
    f.close();
  }
});

test("Unicode case changes do not displace literal query snippets", () => {
  const f = fixture();
  try {
    const head = f.commit([user("İ".repeat(88) + "地图 Roll.[x]")]);
    for (const query of ["地图", "ROLL.[X]"]) {
      const page = searchPage.parse(
        f.read(head.id, { checkpointId: head.id, scope: "ancestry", query }).raw,
      );
      assert.match(page.entries[0]!.snippet, /地图 Roll/u);
    }
  } finally {
    f.close();
  }
});

test("bounded search continues after empty results at row and byte limits and signals oversized rows", () => {
  const f = fixture();
  try {
    const head = f.commit([
      user("old-target"),
      ...Array.from({ length: 500 }, () => user("noise")),
    ]);
    const options = { scope: "ancestry", checkpointId: head.id, query: "target" } as const;
    const first = searchPage.parse(f.read(head.id, options).raw);
    assert.deepEqual(first.entries, []);
    assert.equal(first.nextCursor, "0:0");
    const last = searchPage.parse(f.read(head.id, { ...options, cursor: first.nextCursor }).raw);
    assert.deepEqual(
      last.entries.map((e) => e.sequence),
      [0],
    );
    assert.equal(last.nextCursor, undefined);
    const large = "字".repeat(370000);
    const sizeHead = f.commit([
      user("target-old" + large),
      user("target-new" + large),
      user("target-too-large" + large + large),
    ]);
    const q = { ...options, checkpointId: sizeHead.id };
    const part = searchPage.parse(f.read(sizeHead.id, q).raw);
    assert.equal(part.skippedOversize, 1);
    assert.deepEqual(
      part.entries.map((e) => e.sequence),
      [502],
    );
    assert.equal(part.nextCursor, "501:0");
    const rest = searchPage.parse(f.read(sizeHead.id, { ...q, cursor: part.nextCursor }).raw);
    assert.deepEqual(
      rest.entries.map((e) => e.sequence),
      [501],
    );
    const direct = f.read(sizeHead.id, {
      scope: "ancestry",
      checkpointId: sizeHead.id,
      sequence: 503,
      maxChars: 200,
    });
    assert.match(JSON.stringify(direct.raw), /target-too-large/u);
  } finally {
    f.close();
  }
});

test("Chinese partial candidates rank below whole terms and do not match hidden content", () => {
  const f = fixture();
  try {
    const head = f.commit([
      user("离线地图配色"),
      user("行程地图册"),
      user("password=隐藏秘密"),
      user("网络恢复后再同步未发送的草稿"),
      ...Array.from({ length: 11 }, (_, i) => user("核对表格 " + String(i))),
    ]);
    const search = (query: string, limit?: number) =>
      f.read(head.id, { checkpointId: head.id, scope: "ancestry", query, limit });
    const map = search("离线地图");
    assert.deepEqual(
      searchPage.parse(map.raw).entries.map((e) => e.sequence),
      [0, 1],
    );
    assert.match(JSON.stringify(map.raw), /"partial":true/u);
    assert.deepEqual(
      searchPage.parse(search("重新联网 上传 未发出 文稿").raw).entries.map((e) => e.sequence),
      [3],
    );
    assert.deepEqual(searchPage.parse(search("隐藏秘").raw).entries, []);
    assert.equal(searchPage.parse(search("表格").raw).entries.length, 5);
    assert.equal(searchPage.parse(search("表格", 10).raw).entries.length, 10);
    assert.equal(search("表格", 11).outcome.kind, "invalid_input");
  } finally {
    f.close();
  }
});

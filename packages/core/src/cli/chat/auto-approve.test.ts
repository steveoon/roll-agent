import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import {
  ConversationEngine,
  ThreadStore,
  type ScheduledThreadOrigin,
  type ThreadDerivedFrom,
} from "@roll-agent/runtime";
import { DEFAULT_CONFIG } from "../../config/defaults.ts";
import { hasScheduledThreadLineage, resolveSessionAutoApprove } from "./auto-approve.ts";

const SCHEDULED_ORIGIN: ScheduledThreadOrigin = {
  kind: "scheduled",
  scheduleId: "sched-1",
  invocationId: "inv-1",
  attempt: 1,
  name: "每日检查",
  cwd: "/tmp/project",
  scheduledFor: "2026-12-02T08:00:00.000Z",
  ledgerDir: "/tmp/schedules",
};

const SCHEDULED_DERIVED: ThreadDerivedFrom = {
  threadId: "scheduled-thread-1",
  origin: SCHEDULED_ORIGIN,
  capturedAt: "2026-12-02T08:05:00.000Z",
};

const INTERACTIVE_DERIVED: ThreadDerivedFrom = {
  threadId: "interactive-thread-1",
  origin: { kind: "interactive" },
  capturedAt: "2026-12-02T08:05:00.000Z",
};

test("resolveSessionAutoApprove 对原 scheduled 线程与 derivedFrom=scheduled 讨论均保持关闭", () => {
  assert.equal(resolveSessionAutoApprove(false, { id: "plain" }), false);
  assert.equal(resolveSessionAutoApprove(true, { id: "plain" }), true);
  assert.equal(
    resolveSessionAutoApprove(true, {
      id: "sched",
      getOrigin: () => SCHEDULED_ORIGIN,
    }),
    false,
  );
  assert.equal(
    resolveSessionAutoApprove(true, {
      id: "forked-sched",
      getOrigin: () => ({ kind: "interactive" }),
      getDerivedFrom: () => SCHEDULED_DERIVED,
    }),
    false,
  );
  assert.equal(
    resolveSessionAutoApprove(true, {
      id: "forked-interactive",
      getOrigin: () => ({ kind: "interactive" }),
      getDerivedFrom: () => INTERACTIVE_DERIVED,
    }),
    true,
  );
});

test("resolveSessionAutoApprove 可在无 session getter 时从 ThreadStore 回查来源血统", () => {
  const store = {
    getThread(threadId: string) {
      if (threadId === "sched-raw") return { origin: SCHEDULED_ORIGIN };
      if (threadId === "sched-fork") {
        return { origin: { kind: "interactive" as const }, derivedFrom: SCHEDULED_DERIVED };
      }
      return { origin: { kind: "interactive" as const } };
    },
  };
  assert.equal(hasScheduledThreadLineage({ id: "sched-raw" }, store), true);
  assert.equal(hasScheduledThreadLineage({ id: "sched-fork" }, store), true);
  assert.equal(hasScheduledThreadLineage({ id: "normal" }, store), false);
  assert.equal(resolveSessionAutoApprove(true, { id: "sched-raw" }, store), false);
  assert.equal(resolveSessionAutoApprove(true, { id: "sched-fork" }, store), false);
  assert.equal(resolveSessionAutoApprove(true, { id: "normal" }, store), true);
});

test("ConversationEngine 持久化并恢复 scheduled 派生讨论的 derivedFrom，重开后仍不自动批准", async (context) => {
  const dir = mkdtempSync(join(tmpdir(), "roll-auto-approve-lineage-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new ThreadStore(dir);
  const engine = new ConversationEngine({
    settings: { ...DEFAULT_CONFIG.runtime, instructions: "off" },
    provider: "anthropic",
    modelName: "claude-sonnet-4-6",
    model: new MockLanguageModelV4(),
    store,
    sources: [],
    skillLibrary: null,
    fileToolsEnabled: false,
  });
  try {
    const normal = await engine.createSession({ title: "普通会话" });
    assert.equal(resolveSessionAutoApprove(true, normal, store), true);
    await normal.close();

    const scheduled = await engine.createSession({
      title: "[定时] 巡检",
      origin: SCHEDULED_ORIGIN,
    });
    assert.equal(scheduled.getOrigin()?.kind, "scheduled");
    assert.equal(resolveSessionAutoApprove(true, scheduled, store), false);
    await scheduled.close();

    const snapshot = store.readSnapshot(scheduled.id);
    const discussion = await engine.forkSession(snapshot, { title: "讨论：巡检" });
    assert.equal(discussion.getOrigin()?.kind, "interactive");
    assert.equal(discussion.getDerivedFrom()?.origin.kind, "scheduled");
    assert.equal(resolveSessionAutoApprove(true, discussion, store), false);
    await discussion.close();

    // Reopening the forked discussion via --session / --last / /resume keeps derivedFrom=scheduled
    const reopened = await engine.resumeSession(discussion.id);
    assert.equal(reopened.getDerivedFrom()?.origin.kind, "scheduled");
    assert.equal(resolveSessionAutoApprove(true, reopened, store), false);
    await reopened.close();

    // Forking a second generation from the scheduled-derived discussion preserves scheduled lineage
    const secondFork = await engine.forkSession(store.readSnapshot(discussion.id), {
      title: "续跑：巡检（第二次）",
    });
    assert.equal(secondFork.getOrigin()?.kind, "interactive");
    assert.equal(secondFork.getDerivedFrom()?.threadId, discussion.id);
    assert.equal(secondFork.getDerivedFrom()?.origin.kind, "scheduled");
    assert.equal(resolveSessionAutoApprove(true, secondFork, store), false);
    await secondFork.close();

    const reopenedSecond = await engine.resumeSession(secondFork.id);
    assert.equal(reopenedSecond.getDerivedFrom()?.origin.kind, "scheduled");
    assert.equal(resolveSessionAutoApprove(true, reopenedSecond, store), false);
    await reopenedSecond.close();
  } finally {
    await engine.dispose();
    store.close();
  }
});

test("hasScheduledThreadLineage 兼容旧版多代派生链（沿 derivedFrom.threadId 追溯祖先且防环）", () => {
  const store = {
    getThread(threadId: string) {
      if (threadId === "legacy-gen2") {
        return {
          origin: { kind: "interactive" as const },
          derivedFrom: {
            threadId: "legacy-gen1",
            origin: { kind: "interactive" as const },
            capturedAt: "2026-12-02T08:10:00.000Z",
          },
        };
      }
      if (threadId === "legacy-gen1") {
        return {
          origin: { kind: "interactive" as const },
          derivedFrom: SCHEDULED_DERIVED,
        };
      }
      if (threadId === "cycle-a") {
        return {
          origin: { kind: "interactive" as const },
          derivedFrom: {
            threadId: "cycle-b",
            origin: { kind: "interactive" as const },
            capturedAt: "2026-12-02T08:10:00.000Z",
          },
        };
      }
      if (threadId === "cycle-b") {
        return {
          origin: { kind: "interactive" as const },
          derivedFrom: {
            threadId: "cycle-a",
            origin: { kind: "interactive" as const },
            capturedAt: "2026-12-02T08:10:00.000Z",
          },
        };
      }
      return undefined;
    },
  };
  assert.equal(hasScheduledThreadLineage({ id: "legacy-gen2" }, store), true);
  assert.equal(resolveSessionAutoApprove(true, { id: "legacy-gen2" }, store), false);
  assert.equal(hasScheduledThreadLineage({ id: "cycle-a" }, store), false);
});

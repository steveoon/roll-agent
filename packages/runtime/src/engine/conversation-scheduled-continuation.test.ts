import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { runtimeSettingsSchema } from "../host-contracts/runtime-settings.ts";
import { ThreadStore } from "../store/thread-store.ts";
import { scheduledThreadOriginSchema } from "../store/thread-origin.ts";
import { ConversationEngine } from "./conversation-engine.ts";

const SCHEDULED_ORIGIN = scheduledThreadOriginSchema.parse({
  kind: "scheduled",
  scheduleId: "sched-1",
  invocationId: "inv-1",
  attempt: 1,
  name: "每日巡检",
  cwd: "/workspace/demo",
  scheduledFor: "2026-10-01T09:00:00.000Z",
  ledgerDir: "/ledger/demo",
});

function createEngine(store: ThreadStore): ConversationEngine {
  return new ConversationEngine({
    provider: "mock",
    modelName: "mock-model",
    settings: runtimeSettingsSchema.parse({ shell: { enabled: false }, instructions: "off" }),
    model: new MockLanguageModelV4(),
    sources: [],
    store,
    skillLibrary: null,
    workspaceInstructions: null,
    sessionExecEnabled: false,
    fileToolsEnabled: false,
  });
}

test("resumeScheduledContinuationSession 仅允许原地续写匹配的 scheduled 或升级遗留派生线程，且保持 resumeSession 只读保护", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-engine-sched-cont-"));
  const store = new ThreadStore(dir);
  const engine = createEngine(store);
  try {
    const scheduledId = randomUUID();
    const initial = await engine.createSession({
      id: scheduledId,
      title: "[定时] 每日巡检",
      origin: SCHEDULED_ORIGIN,
    });
    store.appendMessages(scheduledId, [{ role: "user", content: "初始定时任务输入" }]);
    await initial.close();

    // 对外 resumeSession 依然严格拦截 scheduled 线程
    await assert.rejects(engine.resumeSession(scheduledId), /只读记录/u);

    // 精确匹配三元组时允许原地续写
    const resumed = await engine.resumeScheduledContinuationSession(scheduledId, {
      scheduleId: "sched-1",
      invocationId: "inv-1",
      attempt: 1,
    });
    assert.equal(resumed.id, scheduledId);
    assert.equal(resumed.getOrigin()?.kind, "scheduled");
    assert.equal(store.listThreads({ origin: "interactive" }).length, 0);
    await resumed.close();

    // 三元组任意字段不匹配时 fail-closed 拒绝
    await assert.rejects(
      engine.resumeScheduledContinuationSession(scheduledId, {
        scheduleId: "sched-other",
        invocationId: "inv-1",
        attempt: 1,
      }),
      /不属于该次定时任务运行/u,
    );
    await assert.rejects(
      engine.resumeScheduledContinuationSession(scheduledId, {
        scheduleId: "sched-1",
        invocationId: "inv-1",
        attempt: 2,
      }),
      /不属于该次定时任务运行/u,
    );

    // 普通交互会话必须被拒绝
    const interactive = await engine.createSession({ title: "普通聊天" });
    await interactive.close();
    await assert.rejects(
      engine.resumeScheduledContinuationSession(interactive.id, {
        scheduleId: "sched-1",
        invocationId: "inv-1",
        attempt: 1,
      }),
      /不属于该次定时任务运行/u,
    );

    // 升级过渡期遗留的旧版 fork 续跑线程（origin=interactive + derivedFrom.origin=scheduled）允许匹配续写
    const legacyForkId = store.forkSnapshot(store.readSnapshot(scheduledId), {
      title: "续跑：每日巡检",
    });
    const resumedLegacy = await engine.resumeScheduledContinuationSession(legacyForkId, {
      scheduleId: "sched-1",
      invocationId: "inv-1",
      attempt: 1,
    });
    assert.equal(resumedLegacy.id, legacyForkId);
    assert.equal(resumedLegacy.getDerivedFrom()?.origin.kind, "scheduled");
    await resumedLegacy.close();

    // 升级遗留线程若三元组不匹配，依然拒绝
    await assert.rejects(
      engine.resumeScheduledContinuationSession(legacyForkId, {
        scheduleId: "sched-1",
        invocationId: "inv-other",
        attempt: 1,
      }),
      /不属于该次定时任务运行/u,
    );

    // 同一 Engine 已经持有打开的 live 会话时，调用 resumeScheduledContinuationSession 仍必须先校验目标归属
    const liveInteractive = await engine.resumeSession(interactive.id);
    try {
      await assert.rejects(
        engine.resumeScheduledContinuationSession(liveInteractive.id, {
          scheduleId: "sched-1",
          invocationId: "inv-1",
          attempt: 1,
        }),
        /不属于该次定时任务运行/u,
      );
    } finally {
      await liveInteractive.close();
    }

    const liveScheduled = await engine.resumeScheduledContinuationSession(scheduledId, {
      scheduleId: "sched-1",
      invocationId: "inv-1",
      attempt: 1,
    });
    try {
      await assert.rejects(
        engine.resumeScheduledContinuationSession(scheduledId, {
          scheduleId: "sched-1",
          invocationId: "inv-other",
          attempt: 1,
        }),
        /不属于该次定时任务运行/u,
      );
    } finally {
      await liveScheduled.close();
    }
  } finally {
    await engine.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

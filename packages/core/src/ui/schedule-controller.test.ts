import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ScheduleStore, createIntervalTrigger } from "@roll-agent/runtime";
import {
  RollUiScheduleBusyError,
  RollUiScheduleRequestError,
  createRollUiScheduleController,
  type ScheduleHostPort,
  type ScheduleHostStatus,
} from "./schedule-controller.ts";

const NOW = Date.parse("2026-08-31T09:00:00.000Z");
const DUE = NOW + 1_800_000;

const HOST_STATUS: ScheduleHostStatus = {
  dataDir: "/tmp/roll-sched",
  logPath: "/tmp/roll-sched/scheduler.log",
  daemon: { liveness: "stopped" },
  service: { metadataStatus: "missing", installed: false, running: false },
  unresolvedPlaceholders: [],
};

interface FakeHost extends ScheduleHostPort {
  readonly calls: string[];
  release(): void;
}

function createFakeHost(): FakeHost {
  let pending: (() => void) | undefined;
  const calls: string[] = [];
  const gated = (name: string) => async () => {
    calls.push(name);
    await new Promise<void>((resolve) => {
      pending = resolve;
    });
    return { ok: true as const };
  };
  return {
    calls,
    inspect: async () => {
      calls.push("inspect");
      return HOST_STATUS;
    },
    installService: gated("install"),
    restartService: gated("restart"),
    uninstallService: gated("uninstall"),
    release: () => {
      pending?.();
      pending = undefined;
    },
  };
}

function createHarness(dir: string, host: ScheduleHostPort = createFakeHost()) {
  const store = new ScheduleStore(dir, { executorLiveness: () => "dead" });
  const controller = createRollUiScheduleController({
    ledger: {
      openReader: async () => new ScheduleStore(dir, { readOnly: true }),
      open: async () => new ScheduleStore(dir, { executorLiveness: () => "dead" }),
    },
    host,
    authorityDigestFor: () => "digest-b",
  });
  return { store, controller, close: () => store.close() };
}

function sampleSchedule(store: ScheduleStore, name: string) {
  return store.createSchedule(
    { name, prompt: "检查未读消息", cwd: "/workspace/demo", trigger: createIntervalTrigger("30m") },
    NOW,
  );
}

test("schedule-controller getStatus 合并 host 探测与账本统计", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "roll-schedule-controller-"));
  const harness = createHarness(dir);
  try {
    sampleSchedule(harness.store, "任务甲");
    const paused = sampleSchedule(harness.store, "任务乙");
    harness.store.setScheduleStatus(paused.id, "paused", NOW);
    const status = (await harness.controller.getStatus()) as {
      dataDir: string;
      schedules: { total: number; active: number; paused: number; completed: number };
      service: { installed: boolean };
      nextWakeAt: string | undefined;
    };
    assert.equal(status.dataDir, HOST_STATUS.dataDir);
    assert.deepEqual(status.schedules, { total: 2, active: 1, paused: 1, completed: 0 });
    assert.equal(status.service.installed, false);
    assert.equal(status.nextWakeAt, new Date(DUE).toISOString());
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedule-controller listSchedules 输出序列化行与 live run 标记", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "roll-schedule-controller-"));
  const harness = createHarness(dir);
  try {
    const schedule = sampleSchedule(harness.store, "任务甲");
    const rows = (await harness.controller.listSchedules()) as Array<{
      id: string;
      name: string;
      status: string;
      trigger: string;
      liveRun: { id: string; status: string } | undefined;
    }>;
    assert.equal(rows.length, 1);
    assert.ok(rows[0]);
    assert.equal(rows[0].id, schedule.id);
    assert.equal(rows[0].name, "任务甲");
    assert.equal(rows[0].liveRun, undefined);

    const [claim] = harness.store.claimDue({ workerId: "w1", nowMs: DUE, limit: 1 });
    assert.ok(claim);
    const claimedRows = (await harness.controller.listSchedules()) as Array<{
      liveRun: { id: string; status: string } | undefined;
    }>;
    assert.deepEqual(claimedRows[0]?.liveRun, {
      id: claim.invocation.id,
      status: "claimed",
      mode: "scheduled",
    });
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedule-controller listRuns 跨任务合并并附任务名", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "roll-schedule-controller-"));
  const harness = createHarness(dir);
  try {
    const first = sampleSchedule(harness.store, "任务甲");
    const claims = harness.store.claimDue({ workerId: "w1", nowMs: DUE, limit: 5 });
    assert.equal(claims.length, 1);
    const runs = (await harness.controller.listRuns({})) as Array<{
      id: string;
      scheduleId: string;
      scheduleName: string;
      status: string;
    }>;
    assert.equal(runs.length, 1);
    assert.ok(runs[0]);
    assert.equal(runs[0].scheduleId, first.id);
    assert.equal(runs[0].scheduleName, "任务甲");
    assert.equal(runs[0].status, "claimed");

    const scoped = (await harness.controller.listRuns({
      scheduleId: first.id,
      limit: 5,
    })) as unknown[];
    assert.equal(scoped.length, 1);

    await assert.rejects(
      () => Promise.resolve(harness.controller.listRuns({ limit: 0 })),
      RollUiScheduleRequestError,
    );
    await assert.rejects(
      () => Promise.resolve(harness.controller.listRuns({ scheduleId: 42 })),
      RollUiScheduleRequestError,
    );
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedule-controller pause/resume 切换状态并在 resume 时重新授权", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "roll-schedule-controller-"));
  const harness = createHarness(dir);
  try {
    const schedule = sampleSchedule(harness.store, "任务甲");
    const pauseResult = (await harness.controller.pauseSchedule({ id: schedule.id })) as {
      ok: boolean;
    };
    assert.equal(pauseResult.ok, true);
    assert.equal(harness.store.getSchedule(schedule.id)?.status, "paused");

    const resumeResult = (await harness.controller.resumeSchedule({ id: schedule.id })) as {
      ok: boolean;
      authorityChanged: boolean;
    };
    assert.equal(resumeResult.ok, true);
    assert.equal(resumeResult.authorityChanged, true);
    const resumed = harness.store.getSchedule(schedule.id);
    assert.equal(resumed?.status, "active");
    assert.equal(resumed?.authorityDigest, "digest-b");

    await assert.rejects(
      () => Promise.resolve(harness.controller.pauseSchedule({ id: "missing" })),
      /不存在/u,
    );
    await assert.rejects(
      () => Promise.resolve(harness.controller.pauseSchedule({})),
      RollUiScheduleRequestError,
    );
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedule-controller resume 在任务被并发删除时报错而非假成功", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "roll-schedule-controller-"));
  const store = new ScheduleStore(dir, { executorLiveness: () => "dead" });
  const controller = createRollUiScheduleController({
    ledger: {
      openReader: async () => new ScheduleStore(dir, { readOnly: true }),
      open: async () => {
        const real = new ScheduleStore(dir, { executorLiveness: () => "dead" });
        return new Proxy(real, {
          get(target, property, receiver) {
            if (property === "resumeSchedule") {
              return () => false;
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    },
    host: createFakeHost(),
    authorityDigestFor: () => "digest-b",
  });
  const harness = { store, controller, close: () => store.close() };
  try {
    const schedule = sampleSchedule(harness.store, "任务甲");
    harness.store.setScheduleStatus(schedule.id, "paused", NOW);
    await assert.rejects(
      () => Promise.resolve(harness.controller.resumeSchedule({ id: schedule.id })),
      /不存在|已被删除/u,
    );
    assert.equal(harness.store.getSchedule(schedule.id)?.status, "paused");
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedule-controller cancelInvocation 走共享取消逻辑", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "roll-schedule-controller-"));
  const harness = createHarness(dir);
  try {
    sampleSchedule(harness.store, "任务甲");
    const [claim] = harness.store.claimDue({ workerId: "w1", nowMs: DUE, limit: 1 });
    assert.ok(claim);
    const result = (await harness.controller.cancelInvocation({ id: claim.invocation.id })) as {
      ok: boolean;
      killed: boolean;
      previousStatus: string;
    };
    assert.equal(result.ok, true);
    assert.equal(result.killed, false);
    assert.equal(result.previousStatus, "claimed");
    assert.equal(harness.store.getInvocation(claim.invocation.id)?.status, "failed");

    await assert.rejects(
      () => Promise.resolve(harness.controller.cancelInvocation({ id: 42 })),
      RollUiScheduleRequestError,
    );
    await assert.rejects(
      () =>
        Promise.resolve(
          harness.controller.cancelInvocation({ id: claim.invocation.id, kill: "yes" }),
        ),
      RollUiScheduleRequestError,
    );
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedule-controller 写操作互斥且非法请求不占用互斥槽", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "roll-schedule-controller-"));
  const host = createFakeHost();
  const harness = createHarness(dir, host);
  try {
    const schedule = sampleSchedule(harness.store, "任务甲");
    const install = harness.controller.installService();
    await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(
      () => Promise.resolve(harness.controller.restartService()),
      RollUiScheduleBusyError,
    );
    await assert.rejects(
      () => Promise.resolve(harness.controller.pauseSchedule({ id: schedule.id })),
      RollUiScheduleBusyError,
    );
    await assert.rejects(
      () => Promise.resolve(harness.controller.pauseSchedule({})),
      RollUiScheduleRequestError,
    );
    host.release();
    await install;
    const pauseResult = (await harness.controller.pauseSchedule({ id: schedule.id })) as {
      ok: boolean;
    };
    assert.equal(pauseResult.ok, true);
    assert.deepEqual(host.calls, ["install"]);
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedule-controller reports exhausted automatic retries separately from manual runs and blocks completed resume", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "roll-schedule-controller-rounds-"));
  const harness = createHarness(dir);
  try {
    const schedule = harness.store.createSchedule(
      {
        name: "有限巡检",
        prompt: "检查",
        cwd: "/workspace/demo",
        trigger: createIntervalTrigger("30m"),
        maxRounds: 1,
      },
      NOW,
    );
    const [claim] = harness.store.claimDue({ workerId: "worker", nowMs: DUE, limit: 1 });
    assert.ok(claim);
    harness.store.failInvocation(claim.invocation.id, claim.ownershipToken, "temporary", DUE + 1);
    harness.store.enqueueManualInvocation(schedule.id, DUE + 2);
    const rows = (await harness.controller.listSchedules()) as Array<{
      status: string;
      rounds: { max: number | null; started: number };
      roundsDisplay: string;
    }>;
    assert.deepEqual(rows[0]?.rounds, { max: 1, started: 1 });
    assert.match(rows[0]?.roundsDisplay ?? "", /最后一轮等待重试/u);
    assert.equal(rows[0]?.status, "active");

    // Pausing abandons the settled automatic retry; a newer manual run must not keep it open.
    await harness.controller.pauseSchedule({ id: schedule.id });
    assert.equal(harness.store.getSchedule(schedule.id)?.status, "completed");
    await harness.controller.pauseSchedule({ id: schedule.id });
    assert.equal(harness.store.getSchedule(schedule.id)?.status, "completed");
    await assert.rejects(
      async () => harness.controller.resumeSchedule({ id: schedule.id }),
      /结束|上限/u,
    );
    const status = (await harness.controller.getStatus()) as {
      schedules: { completed: number; paused: number };
    };
    assert.equal(status.schedules.completed, 1);
    assert.equal(status.schedules.paused, 0);
    const completed = (await harness.controller.listSchedules()) as Array<{
      roundsDisplay: string;
    }>;
    assert.match(completed[0]?.roundsDisplay ?? "", /已结束.*1\/1/u);
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedule-controller validates extension requests and replays one request without double counting", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "roll-schedule-controller-extend-"));
  const harness = createHarness(dir);
  try {
    const schedule = harness.store.createSchedule(
      {
        name: "追加巡检",
        prompt: "检查",
        cwd: "/workspace/demo",
        trigger: createIntervalTrigger("30m"),
        maxRounds: 1,
        authorityDigest: "digest-a",
      },
      NOW,
    );
    const claim = harness.store.claimDue({ workerId: "worker", nowMs: DUE, limit: 1 })[0];
    assert.ok(claim);
    harness.store.failInvocation(claim.invocation.id, claim.ownershipToken, "final", DUE + 1, {
      terminal: true,
    });
    const request = { id: schedule.id, rounds: 30, expectedMaxRounds: 1, requestId: "request-1" };
    for (const invalid of [
      null,
      { ...request, rounds: "30" },
      { ...request, rounds: 0 },
      { ...request, rounds: 1.5 },
      { ...request, expectedMaxRounds: null },
      { ...request, requestId: "" },
      { ...request, requestId: "a".repeat(129) },
      { ...request, rounds: Number.MAX_SAFE_INTEGER },
    ]) {
      await assert.rejects(
        async () => harness.controller.extendSchedule(invalid),
        RollUiScheduleRequestError,
      );
    }
    const before = Date.now();
    const first = (await harness.controller.extendSchedule(request)) as {
      extended: boolean;
      authorityChanged: boolean;
    };
    assert.equal(first.extended, true);
    assert.equal(first.authorityChanged, true);
    const saved = harness.store.getSchedule(schedule.id);
    assert.equal(saved?.maxRounds, 31);
    assert.equal(saved?.roundsStarted, 1);
    assert.equal(saved?.authorityDigest, "digest-b");
    assert.ok(saved?.nextRunAtMs !== undefined && saved.nextRunAtMs >= before + 1_800_000);
    const replay = (await harness.controller.extendSchedule(request)) as { extended: boolean };
    assert.equal(replay.extended, false);
    assert.deepEqual(harness.store.getSchedule(schedule.id), saved);
    await assert.rejects(async () => harness.controller.extendSchedule({ ...request, rounds: 31 }));
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedule-controller reauthorization receives the persisted schedule binding", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-ui-host-context-"));
  const store = new ScheduleStore(dir);
  try {
    const { scheduleHostContextSchema } = await import("@roll-agent/runtime/host-contracts");
    const context = scheduleHostContextSchema.parse("opaque-host-fixture");
    const schedule = store.createSchedule({
      name: "bound",
      prompt: "fixture",
      cwd: dir,
      trigger: createIntervalTrigger("1h"),
      hostContext: context,
    });
    store.setScheduleStatus(schedule.id, "paused");
    const controller = createRollUiScheduleController({
      ledger: {
        openReader: async () => new ScheduleStore(dir, { readOnly: true }),
        open: async () => new ScheduleStore(dir),
      },
      host: createFakeHost(),
      authorityDigestFor: (_cwd, captured) => {
        assert.equal(captured?.hostContext, context);
        return "bound-authority";
      },
    });
    await controller.resumeSchedule({ id: schedule.id });
    assert.equal(store.getSchedule(schedule.id)?.authorityDigest, "bound-authority");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedule-controller 暴露 pendingApprovals、listApprovals、approveApproval 与 rejectApproval", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "roll-ui-approvals-"));
  const store = new ScheduleStore(dir);
  try {
    const now = Date.now();
    const { prepareScheduleApprovalActions } = await import("@roll-agent/runtime");
    const schedule = sampleSchedule(store, "清理构建产物");
    const invocation = store.enqueueManualInvocation(schedule.id, now);
    const [claim] = store.claimDue({ workerId: "w1", nowMs: now + 1, limit: 1 });
    assert.ok(claim);
    store.beginInvocation(claim.invocation.id, claim.ownershipToken, now + 2, {
      pid: process.pid,
      startToken: "tok",
    });
    store.completeInvocation({
      id: claim.invocation.id,
      ownershipToken: claim.ownershipToken,
      status: "needs_confirmation",
      nowMs: now + 10,
      threadId: "t-ui-1",
      threadsDir: dir,
      pendingActions: ["roll.bash"],
      pendingApprovalActions: prepareScheduleApprovalActions([
        {
          agentName: "roll",
          toolName: "bash",
          input: { command: "rm -rf ./dist-old", workdir: dir },
          reason: "破坏性操作",
        },
      ]),
    });
    const [approval] = store.listApprovalsByInvocation(invocation.id, claim.invocation.attempt);
    assert.ok(approval);

    const approveCalls: Array<{ readonly id: string; readonly skipContinuation?: boolean }> = [];
    const controller = createRollUiScheduleController({
      ledger: {
        openReader: async () => new ScheduleStore(dir, { readOnly: true }),
        open: async () => new ScheduleStore(dir),
      },
      host: createFakeHost(),
      authorityDigestFor: () => "digest-b",
      approve: async (input) => {
        approveCalls.push(input);
        return { outcome: "completed", approval };
      },
      testNotification: async () => ({
        ok: true,
        webhookFormat: "feishu",
        desktop: { attempted: true, ok: true },
        webhook: { attempted: true, ok: true },
      }),
    });

    const tested = (await controller.testNotification()) as { ok: boolean; webhookFormat: string };
    assert.equal(tested.ok, true);
    assert.equal(tested.webhookFormat, "feishu");

    const status = (await controller.getStatus()) as { pendingApprovals: number };
    assert.equal(status.pendingApprovals, 1);

    const listed = (await controller.listApprovals({})) as Array<{ id: string; summary: string }>;
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, approval.id);
    assert.match(listed[0]?.summary ?? "", /rm -rf \.\/dist-old/u);

    const approved = (await controller.approveApproval({ id: approval.id })) as {
      ok: boolean;
      outcome: string;
    };
    assert.equal(approved.ok, true);
    assert.equal(approved.outcome, "completed");
    assert.deepEqual(approveCalls, [{ id: approval.id, skipContinuation: false }]);

    await controller.approveApproval({ id: approval.id, rememberForSchedule: true });
    assert.deepEqual(approveCalls[1], {
      id: approval.id,
      skipContinuation: false,
      rememberForSchedule: true,
    });

    const rejected = (await controller.rejectApproval({
      id: approval.id,
      reason: "不需要",
    })) as { ok: boolean; outcome: string };
    assert.equal(rejected.ok, true);
    assert.equal(rejected.outcome, "rejected");

    const afterStatus = (await controller.getStatus()) as { pendingApprovals: number };
    assert.equal(afterStatus.pendingApprovals, 0);

    // 切换任务级完成通知策略并校验非法值拒绝
    const updatedNotify = (await controller.setNotifyOnComplete({
      id: schedule.id,
      notifyOnComplete: "on",
    })) as { ok: boolean; schedule: { notifyOnComplete: string; notifyOnCompleteDisplay: string } };
    assert.equal(updatedNotify.ok, true);
    assert.equal(updatedNotify.schedule.notifyOnComplete, "on");
    assert.equal(updatedNotify.schedule.notifyOnCompleteDisplay, "开启");
    await assert.rejects(
      async () =>
        await controller.setNotifyOnComplete({ id: schedule.id, notifyOnComplete: "bogus" }),
      /inherit\/on\/off/u,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedule-controller forwards revealHostApp and rejects when unsupported", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "roll-schedule-controller-reveal-"));
  const unsupportedHarness = createHarness(dir);
  const revealedHarness = createHarness(dir, {
    ...createFakeHost(),
    revealHostApp: async () => ({
      revealed: true,
      appPath: "/Users/demo/Library/Application Support/Roll/Roll Server.app",
    }),
  });
  try {
    await assert.rejects(
      async () => await unsupportedHarness.controller.revealHostApp?.(),
      /访达/u,
    );
    const result = (await revealedHarness.controller.revealHostApp?.()) as {
      ok: boolean;
      revealed: boolean;
      appPath: string;
    };
    assert.deepEqual(result, {
      ok: true,
      revealed: true,
      appPath: "/Users/demo/Library/Application Support/Roll/Roll Server.app",
    });
  } finally {
    unsupportedHarness.close();
    revealedHarness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

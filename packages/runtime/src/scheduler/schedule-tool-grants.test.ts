import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SCHEDULER_SCHEMA_VERSION } from "./database-version.ts";
import { ScheduleStore, readScheduleLedger } from "./schedule-store.ts";
import { SCHEDULE_TOOL_GRANT_MODES } from "./tool-grants.ts";
import { createIntervalTrigger } from "./trigger.ts";
import { INVOCATION_FAILURE_KINDS, INVOCATION_FAILURE_OUTCOMES } from "./types.ts";

function createV12Ledger(dir: string): void {
  const db = new DatabaseSync(join(dir, "schedules.db"));
  try {
    db.exec(`
      CREATE TABLE schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        cwd TEXT NOT NULL,
        trigger_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed')),
        authority_digest TEXT,
        max_run_ms INTEGER,
        max_rounds INTEGER,
        rounds_started INTEGER NOT NULL DEFAULT 0,
        notify_on_complete TEXT NOT NULL DEFAULT 'inherit',
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        host_context TEXT
      );
      CREATE TABLE invocations (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        scheduled_for INTEGER NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        executor_pid INTEGER,
        executor_start_token TEXT,
        executor_probed_at INTEGER,
        claimed_by TEXT,
        ownership_token TEXT,
        lease_until INTEGER,
        retry_at INTEGER,
        thread_id TEXT,
        output_excerpt TEXT,
        error TEXT,
        pending_actions_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        tree_tracked_pgids TEXT,
        tree_unsettled INTEGER NOT NULL DEFAULT 0,
        tree_survivor_pids TEXT,
        completion_notified_attempt INTEGER,
        round_number INTEGER,
        UNIQUE (schedule_id, mode, scheduled_for)
      );
      CREATE TABLE schedule_thread_refs (
        invocation_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        schedule_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        threads_dir TEXT NOT NULL,
        name TEXT NOT NULL,
        cwd TEXT NOT NULL,
        scheduled_for INTEGER NOT NULL,
        mode TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (invocation_id, attempt)
      );
      CREATE TABLE schedule_extensions (
        request_id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        expected_max_rounds INTEGER NOT NULL,
        additional_rounds INTEGER NOT NULL,
        authority_digest TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (schedule_id, expected_max_rounds)
      );
      CREATE TABLE schedule_approvals (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        schedule_name TEXT NOT NULL,
        invocation_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        action_index INTEGER NOT NULL,
        thread_id TEXT,
        threads_dir TEXT,
        cwd TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        summary TEXT NOT NULL,
        input_json TEXT,
        input_hash TEXT NOT NULL,
        reason TEXT,
        preconditions_json TEXT,
        replayable INTEGER NOT NULL,
        non_replayable_reason TEXT,
        decision TEXT NOT NULL,
        decided_at INTEGER,
        decision_note TEXT,
        execution_status TEXT NOT NULL,
        executor_pid INTEGER,
        executor_start_token TEXT,
        execution_started_at INTEGER,
        execution_finished_at INTEGER,
        execution_exit_code INTEGER,
        execution_output_excerpt TEXT,
        execution_error TEXT,
        continuation_status TEXT NOT NULL,
        continuation_thread_id TEXT,
        continuation_output_excerpt TEXT,
        continuation_error TEXT,
        notified_at INTEGER,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (invocation_id, attempt, action_index)
      );
      INSERT INTO schedules (
        id, name, prompt, cwd, trigger_json, status, authority_digest,
        max_run_ms, max_rounds, rounds_started, notify_on_complete,
        next_run_at, last_run_at, last_error, created_at, updated_at
      ) VALUES (
        'legacy-v12', '旧任务', '巡检', '/tmp', '{"kind":"interval","everyMs":600000}',
        'active', 'v1:old', NULL, NULL, 0, 'inherit', 2000, NULL, NULL, 1000, 1000
      );
      PRAGMA user_version = 12;
    `);
  } finally {
    db.close();
  }
}

test("schedules.db v12 兼容只读且写入口无损自动迁移至 v13", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "roll-v12-migrate-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  createV12Ledger(dir);

  // 只读模式可读 v12 且不升级 schema 版本
  const ledger = readScheduleLedger(dir);
  assert.equal(ledger.status, "ok");
  assert.equal(ledger.schedules.length, 1);
  assert.equal(ledger.schedules[0]?.id, "legacy-v12");
  assert.equal(ledger.schedules[0]?.toolGrants, undefined);

  const roReader = new ScheduleStore(dir, { readOnly: true });
  try {
    assert.equal(roReader.getSchedule("legacy-v12")?.toolGrants, undefined);
  } finally {
    roReader.close();
  }
  const verifyStillV12 = new DatabaseSync(join(dir, "schedules.db"), { readOnly: true });
  try {
    const version = verifyStillV12.prepare("PRAGMA user_version").get() as { user_version: number };
    assert.equal(version.user_version, 12);
  } finally {
    verifyStillV12.close();
  }

  // 写入口自动迁移到 v13 并可追加 toolGrants
  const store = new ScheduleStore(dir);
  try {
    const migrated = store.getSchedule("legacy-v12");
    assert.ok(migrated);
    assert.equal(migrated.toolGrants, undefined);

    const updated = store.appendScheduleToolGrant(
      "legacy-v12",
      { allowTools: ["ruyi-agent.*"], allowSafeShell: true },
      3_000,
    );
    assert.deepEqual(updated?.toolGrants, {
      mode: SCHEDULE_TOOL_GRANT_MODES.grants,
      allowTools: ["ruyi-agent.*"],
      allowSafeShell: true,
    });
  } finally {
    store.close();
  }

  const verifyV13 = new DatabaseSync(join(dir, "schedules.db"), { readOnly: true });
  try {
    const version = verifyV13.prepare("PRAGMA user_version").get() as { user_version: number };
    assert.equal(version.user_version, SCHEDULER_SCHEMA_VERSION);
  } finally {
    verifyV13.close();
  }
});

test("ScheduleStore 支持 toolGrants 持久化、幂等区分、追加合并与 failureKind 落盘", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "roll-grants-store-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new ScheduleStore(dir);
  try {
    const trigger = createIntervalTrigger("10m");
    const first = store.createScheduleIdempotent(
      {
        name: "桌面巡检",
        prompt: "检查微信挂号",
        cwd: dir,
        trigger,
        authorityDigest: "v1:a",
        toolGrants: {
          mode: SCHEDULE_TOOL_GRANT_MODES.grants,
          allowTools: ["ruyi-agent.*", "ruyi-agent.*"],
          allowSafeShell: true,
        },
      },
      1_000,
    );
    assert.equal(first.created, true);
    assert.deepEqual(first.schedule.toolGrants, {
      mode: SCHEDULE_TOOL_GRANT_MODES.grants,
      allowTools: ["ruyi-agent.*"],
      allowSafeShell: true,
    });

    // 相同定义与 toolGrants 保持幂等
    const duplicate = store.createScheduleIdempotent(
      {
        name: "桌面巡检",
        prompt: "检查微信挂号",
        cwd: dir,
        trigger,
        authorityDigest: "v1:a",
        toolGrants: {
          mode: SCHEDULE_TOOL_GRANT_MODES.grants,
          allowTools: ["ruyi-agent.*"],
          allowSafeShell: true,
        },
      },
      1_500,
    );
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.schedule.id, first.schedule.id);

    // 追加外部只读路径并去重
    const patched = store.appendScheduleToolGrant(
      first.schedule.id,
      {
        allowTools: ["browser-use-agent.zhipin_say_hello", "ruyi-agent.*"],
        allowReadPaths: [dir],
      },
      2_000,
    );
    assert.deepEqual(patched?.toolGrants, {
      mode: SCHEDULE_TOOL_GRANT_MODES.grants,
      allowTools: ["browser-use-agent.zhipin_say_hello", "ruyi-agent.*"],
      allowReadPaths: [dir],
      allowSafeShell: true,
    });

    // failureKind 随 terminal 失败落盘且暂停 scheduled 任务
    const claimed = store.claimDue({ workerId: "w1", nowMs: 700_000, limit: 1 });
    assert.equal(claimed.length, 1);
    const claim = claimed[0];
    assert.ok(claim);
    const outcome = store.failInvocation(
      claim.invocation.id,
      claim.ownershipToken,
      "perm_denied",
      701_000,
      { terminal: true, failureKind: INVOCATION_FAILURE_KINDS.permissionDenied },
    );
    assert.equal(outcome, INVOCATION_FAILURE_OUTCOMES.terminalPaused);
    const inv = store.getInvocation(claim.invocation.id);
    assert.equal(inv?.failureKind, INVOCATION_FAILURE_KINDS.permissionDenied);
    assert.equal(store.getSchedule(first.schedule.id)?.status, "paused");
  } finally {
    store.close();
  }
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ScheduleStore, createIntervalTrigger } from "@roll-agent/runtime";
import { loadConfig, validateConfigText } from "../../config/loader.ts";
import { SchedulerDaemon } from "../../scheduler-host/daemon.ts";
import {
  createDaemonRetentionResolver,
  parseMaxConcurrentRuns,
  parseRetentionMaxAgeDays,
  parseRetentionMaxThreadsPerSchedule,
} from "./schedule-daemon.ts";

const DAY_MS = 86_400_000;

test("schedule-daemon 启动参数解析严格校验整数范围", () => {
  assert.equal(parseMaxConcurrentRuns(undefined), undefined);
  assert.equal(parseMaxConcurrentRuns("3"), 3);
  assert.throws(() => parseMaxConcurrentRuns("0"), /--max-concurrent-runs/u);
  assert.throws(() => parseMaxConcurrentRuns("2.5"), /--max-concurrent-runs/u);

  assert.equal(parseRetentionMaxAgeDays(undefined), undefined);
  assert.equal(parseRetentionMaxAgeDays("90"), 90);
  assert.throws(() => parseRetentionMaxAgeDays("0"), /--retention-max-age-days/u);
  assert.throws(() => parseRetentionMaxAgeDays("4000"), /--retention-max-age-days/u);
  assert.throws(() => parseRetentionMaxAgeDays("30days"), /--retention-max-age-days/u);

  assert.equal(parseRetentionMaxThreadsPerSchedule(undefined), undefined);
  assert.equal(parseRetentionMaxThreadsPerSchedule("250"), 250);
  assert.throws(
    () => parseRetentionMaxThreadsPerSchedule("0"),
    /--retention-max-threads-per-schedule/u,
  );
  assert.throws(
    () => parseRetentionMaxThreadsPerSchedule("10001"),
    /--retention-max-threads-per-schedule/u,
  );
});

test("服务模式固化 90 天 retention 后在项目外运行不读取默认 30 天配置，保护 45 天数据并仅清理 95 天数据", () => {
  const root = mkdtempSync(join(tmpdir(), "roll-daemon-pinned-retention-"));
  const store = new ScheduleStore(root);
  try {
    const t0 = Date.parse("2026-06-01T00:00:00.000Z");
    const nowMs = t0 + 100 * DAY_MS;
    const sched = store.createSchedule(
      {
        name: "项目级90天保留任务",
        prompt: "巡检",
        cwd: root,
        trigger: createIntervalTrigger("24h"),
        fireImmediately: false,
      },
      nowMs,
    );

    const recordCompletedAt = (atMs: number, threadId: string) => {
      const inv = store.enqueueManualInvocation(sched.id, atMs);
      const claim = store.claimPendingInvocation(inv.id, "daemon-test", atMs);
      assert.ok(claim);
      store.beginInvocation(inv.id, claim.ownershipToken, atMs + 10);
      store.completeInvocation({
        id: inv.id,
        ownershipToken: claim.ownershipToken,
        status: "completed",
        threadId,
        threadsDir: join(root, "threads"),
        nowMs: atMs + 20,
      });
      return inv.id;
    };

    // 95 天前（超出 90 天，应清理）与 45 天前（未满 90 天，必须保留！）
    const aged95dId = recordCompletedAt(nowMs - 95 * DAY_MS, "thr-95d");
    const kept45dId = recordCompletedAt(nowMs - 45 * DAY_MS, "thr-45d");

    let readConfigCalls = 0;
    const errors: string[] = [];
    const resolveRetentionConfig = createDaemonRetentionResolver({
      explicitMaxAgeDays: 90,
      explicitMaxThreadsPerSchedule: 250,
      serviceManaged: true,
      defaultThreadsDir: join(root, "default-threads"),
      // 模拟系统服务在项目外（如 /）启动时 loadConfig 只能读到内置默认 30 天
      readConfig: () => {
        readConfigCalls += 1;
        return validateConfigText("{}", join(root, "roll.config.yaml"));
      },
      onError: (msg) => errors.push(msg),
    });

    let observedThreadPrunePolicy: { maxAgeMs: number; maxPerSchedule: number } | undefined;
    const daemon = new SchedulerDaemon({
      store,
      workerId: "daemon-1",
      maxConcurrentRuns: 2,
      now: () => nowMs,
      spawnInvocation: () => {
        throw new Error("should not spawn");
      },
      resolveRetention: () => {
        const resolved = resolveRetentionConfig();
        return resolved === undefined
          ? undefined
          : { maxAgeMs: resolved.maxAgeMs, maxPerSchedule: resolved.maxPerSchedule };
      },
      pruneScheduledThreads: (_now, retention) => {
        observedThreadPrunePolicy = retention;
        return undefined;
      },
      logger: { info: () => undefined, error: (msg) => errors.push(msg) },
    });

    daemon.tick();

    assert.equal(readConfigCalls, 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(observedThreadPrunePolicy, {
      maxAgeMs: 90 * DAY_MS,
      maxPerSchedule: 250,
    });
    assert.equal(store.getInvocation(aged95dId), undefined);
    assert.ok(store.getInvocation(kept45dId));
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("旧版未固化 retention 的用户服务启动时跳过自动保留清理并仅告警一次，绝不回退默认 30 天误删数据", () => {
  const root = mkdtempSync(join(tmpdir(), "roll-daemon-legacy-service-"));
  const store = new ScheduleStore(root);
  try {
    const t0 = Date.parse("2026-06-01T00:00:00.000Z");
    const nowMs = t0 + 45 * DAY_MS;
    const sched = store.createSchedule(
      {
        name: "旧服务保护任务",
        prompt: "巡检",
        cwd: root,
        trigger: createIntervalTrigger("24h"),
        fireImmediately: false,
      },
      t0,
    );
    const inv = store.enqueueManualInvocation(sched.id, t0);
    const claim = store.claimPendingInvocation(inv.id, "daemon-legacy", t0);
    assert.ok(claim);
    store.beginInvocation(inv.id, claim.ownershipToken, t0 + 10);
    store.completeInvocation({
      id: inv.id,
      ownershipToken: claim.ownershipToken,
      status: "completed",
      nowMs: t0 + 20,
    });

    const errors: string[] = [];
    let threadPruneCalls = 0;
    let spawnedInvocations = 0;
    const resolveRetentionConfig = createDaemonRetentionResolver({
      serviceManaged: true,
      defaultThreadsDir: join(root, "default-threads"),
      readConfig: () => validateConfigText("{}", join(root, "roll.config.yaml")),
      onError: (msg) => errors.push(msg),
    });

    const daemon = new SchedulerDaemon({
      store,
      workerId: "daemon-legacy",
      maxConcurrentRuns: 2,
      now: () => nowMs,
      spawnInvocation: () => {
        spawnedInvocations += 1;
        return {
          pid: 99999,
          exited: new Promise<number | null>(() => undefined),
          kill: () => undefined,
        };
      },
      resolveRetention: () => {
        const resolved = resolveRetentionConfig();
        return resolved === undefined
          ? undefined
          : { maxAgeMs: resolved.maxAgeMs, maxPerSchedule: resolved.maxPerSchedule };
      },
      pruneScheduledThreads: () => {
        threadPruneCalls += 1;
        return undefined;
      },
      logger: { info: () => undefined, error: (msg) => errors.push(msg) },
    });

    daemon.tick();
    daemon.tick();

    assert.equal(errors.length, 1);
    assert.match(errors[0] ?? "", /未固化 scheduler\.retention 配置/u);
    assert.equal(threadPruneCalls, 0);
    // 跳过自动清理的同时，到期任务的正常调度不受影响
    assert.equal(spawnedInvocations, 1);
    assert.ok(store.getInvocation(inv.id));
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("前台非服务模式复用启动时加载的配置快照：启动后项目配置文件被改名移除也不回退默认 30 天误删 45 天记录", () => {
  const root = mkdtempSync(join(tmpdir(), "roll-daemon-foreground-snapshot-"));
  const isolatedHome = join(root, "home");
  const projectDir = join(root, "project");
  const ledgerDir = join(projectDir, "scheduler");
  mkdirSync(isolatedHome, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  const configPath = join(projectDir, "roll.config.yaml");
  writeFileSync(
    configPath,
    [
      "scheduler:",
      `  data-dir: ${JSON.stringify(ledgerDir)}`,
      "  retention:",
      "    max-age-days: 90",
      "    max-threads-per-schedule: 150",
      "",
    ].join("\n"),
    "utf-8",
  );

  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = isolatedHome;
  process.env.USERPROFILE = isolatedHome;
  const store = new ScheduleStore(ledgerDir);
  try {
    const t0 = Date.parse("2026-06-01T00:00:00.000Z");
    const nowMs = t0 + 100 * DAY_MS;
    const sched = store.createSchedule(
      {
        name: "前台快照保护任务",
        prompt: "巡检",
        cwd: projectDir,
        trigger: createIntervalTrigger("24h"),
        fireImmediately: false,
      },
      nowMs,
    );
    const recordCompletedAt = (atMs: number) => {
      const inv = store.enqueueManualInvocation(sched.id, atMs);
      const claim = store.claimPendingInvocation(inv.id, "daemon-fg", atMs);
      assert.ok(claim);
      store.beginInvocation(inv.id, claim.ownershipToken, atMs + 10);
      store.completeInvocation({
        id: inv.id,
        ownershipToken: claim.ownershipToken,
        status: "completed",
        nowMs: atMs + 20,
      });
      return inv.id;
    };
    const aged95dId = recordCompletedAt(nowMs - 95 * DAY_MS);
    const kept45dId = recordCompletedAt(nowMs - 45 * DAY_MS);

    // 模拟普通前台 roll schedule daemon --foreground 启动时已加载配置快照
    const initialConfig = loadConfig({ cwd: projectDir }).config;
    assert.equal(initialConfig.scheduler.retention.maxAgeDays, 90);

    const errors: string[] = [];
    const resolveRetentionConfig = createDaemonRetentionResolver({
      serviceManaged: false,
      initialConfig,
      defaultThreadsDir: join(isolatedHome, ".roll-agent", "threads"),
      readConfig: () => loadConfig({ cwd: projectDir }).config,
      onError: (msg) => errors.push(msg),
    });

    // 启动后将项目配置文件改名移除；此时裸调 loadConfig 已回退默认 30 天
    renameSync(configPath, `${configPath}.bak`);
    assert.equal(loadConfig({ cwd: projectDir }).config.scheduler.retention.maxAgeDays, 30);

    const daemon = new SchedulerDaemon({
      store,
      workerId: "daemon-fg",
      maxConcurrentRuns: 2,
      now: () => nowMs,
      spawnInvocation: () => {
        throw new Error("should not spawn");
      },
      resolveRetention: () => {
        const resolved = resolveRetentionConfig();
        return resolved === undefined
          ? undefined
          : { maxAgeMs: resolved.maxAgeMs, maxPerSchedule: resolved.maxPerSchedule };
      },
      logger: { info: () => undefined, error: (msg) => errors.push(msg) },
    });

    daemon.tick();

    assert.deepEqual(errors, []);
    assert.equal(store.getInvocation(aged95dId), undefined);
    assert.ok(store.getInvocation(kept45dId));
  } finally {
    store.close();
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    if (previousUserProfile === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = previousUserProfile;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("前台显式传入 --data-dir 与 --max-concurrent-runs 时：首次读取成功后锁定快照，初始配置损坏则跳过清理", () => {
  const errors: string[] = [];
  let shouldThrow = true;
  let currentMaxAgeDays = 90;
  const resolveRetentionConfig = createDaemonRetentionResolver({
    serviceManaged: false,
    defaultThreadsDir: "/default-threads",
    readConfig: () => {
      if (shouldThrow) {
        throw new Error("YAML syntax error");
      }
      return validateConfigText(
        `scheduler:\n  retention:\n    max-age-days: ${String(currentMaxAgeDays)}\n    max-threads-per-schedule: 150\n`,
        "/workspace/roll.config.yaml",
      );
    },
    onError: (msg) => errors.push(msg),
  });

  // 初始读取损坏时跳过清理且仅告警一次
  assert.equal(resolveRetentionConfig(), undefined);
  assert.equal(resolveRetentionConfig(), undefined);
  assert.equal(errors.length, 1);

  // 首次成功取得合法配置后即锁定快照，后续即使磁盘配置回退为 30 天也不改变已打开账本的保留期
  shouldThrow = false;
  const locked = resolveRetentionConfig();
  assert.equal(locked?.maxAgeMs, 90 * DAY_MS);
  assert.equal(locked?.maxPerSchedule, 150);

  currentMaxAgeDays = 30;
  assert.equal(resolveRetentionConfig()?.maxAgeMs, 90 * DAY_MS);
});

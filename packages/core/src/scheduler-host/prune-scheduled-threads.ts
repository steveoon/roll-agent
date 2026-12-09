import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DELETE_SCHEDULED_THREAD_OUTCOMES,
  SCHEDULER_LIMITS,
  type ScheduleStore,
  type ScheduleThreadReference,
  type ScheduleThreadReferenceKey,
} from "@roll-agent/runtime";
import { createOwnedThreadStore } from "../runtime-host/session-ownership.ts";
import type { RuntimeModule } from "../runtime-host/engine-factory.ts";

export const THREAD_COMPACTION_MODES = {
  skip: "skip",
  auto: "auto",
  force: "force",
} as const;
export type ThreadCompactionMode =
  (typeof THREAD_COMPACTION_MODES)[keyof typeof THREAD_COMPACTION_MODES];

export interface PruneScheduledThreadsOptions {
  readonly store: ScheduleStore;
  readonly runtime: RuntimeModule;
  readonly dataDir: string;
  /** 额外的候选 threadsDir（如默认配置目录或此前忙跳过的目录），用于孤儿扫描与空闲补压。 */
  readonly extraThreadsDirs?: readonly string[];
  readonly nowMs?: number;
  readonly maxAgeMs?: number;
  readonly maxPerSchedule?: number;
  /** 是否同时执行账本 `pruneInvocations`（手动清理为 true，daemon 已单独调用可传 false）。 */
  readonly pruneLedgerInvocations?: boolean;
  /**
   * 数据库空间压缩策略：
   * - `skip`：绝不执行 `VACUUM`；
   * - `auto`（默认）：空闲页达到阈值且无活跃会话占用时自动压缩；
   * - `force`：只要存在空闲页且无活跃会话占用即尝试压缩。
   */
  readonly compactMode?: ThreadCompactionMode;
  readonly minFreelistBytes?: number;
  readonly minFreelistRatio?: number;
  readonly warn?: (message: string) => void;
}

export interface PruneScheduledThreadsDirResult {
  readonly threadsDir: string;
  readonly deletedThreads: number;
  readonly deletedOrphans: number;
  readonly missingThreads: number;
  readonly skippedThreads: number;
  readonly compacted: boolean;
  readonly compactSkippedBusy: boolean;
  readonly reclaimedBytes: number;
  readonly error?: string;
}

export interface PruneScheduledThreadsResult {
  readonly prunedInvocations: number;
  readonly deletedThreads: number;
  readonly deletedOrphans: number;
  readonly removedReferences: number;
  readonly skippedThreads: number;
  readonly compactedLibraries: number;
  readonly compactSkippedBusyLibraries: number;
  readonly reclaimedBytes: number;
  readonly directories: readonly PruneScheduledThreadsDirResult[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function canonicalDirPath(runtime: RuntimeModule, dir: string): string {
  const resolved = resolve(runtime.expandTilde(dir));
  if (!existsSync(resolved)) {
    return resolved;
  }
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) {
    return `${String(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 跨 `schedules.db` 与各 `threads.db` 执行定时任务线程生命周期清理：
 * 1. 先根据保留期与单任务条数上限筛选不受活跃运行/未决审批保护的 `schedule_thread_refs`；
 * 2. 在目标 `threads.db` 逐条校验 `origin.kind === "scheduled"` 且未占用后级联删除；
 * 3. 仅对已确认删除或不存在的线程成对清除 `schedule_thread_refs`，避免遗留孤儿正文；
 * 4. 兜底扫描归属当前 `dataDir` 的孤儿 `scheduled` 线程；
 * 5. 在空闲页达标（或强制缩容）且库无人占用时通过维护锁执行 `VACUUM` 回收磁盘空间。
 */
export function pruneScheduledThreads(
  options: PruneScheduledThreadsOptions,
): PruneScheduledThreadsResult {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? SCHEDULER_LIMITS.threadRetentionMs;
  const maxPerSchedule = options.maxPerSchedule ?? SCHEDULER_LIMITS.threadRetentionPerSchedule;
  const minFreelistBytes =
    options.minFreelistBytes ?? SCHEDULER_LIMITS.threadCompactionMinFreelistBytes;
  const minFreelistRatio =
    options.minFreelistRatio ?? SCHEDULER_LIMITS.threadCompactionMinFreelistRatio;
  const compactMode = options.compactMode ?? THREAD_COMPACTION_MODES.auto;
  const warn = options.warn ?? (() => {});
  const ledgerDir = canonicalDirPath(options.runtime, options.dataDir);

  const prunedInvocations =
    options.pruneLedgerInvocations === true
      ? options.store.pruneInvocations(nowMs, { maxAgeMs, maxPerSchedule })
      : 0;

  const candidates = options.store.listPrunableThreadReferences({
    nowMs,
    maxAgeMs,
    maxPerSchedule,
  });

  const refsByDir = new Map<string, ScheduleThreadReference[]>();
  for (const ref of candidates) {
    const dir = canonicalDirPath(options.runtime, ref.threadsDir);
    const list = refsByDir.get(dir);
    if (list !== undefined) {
      list.push(ref);
    } else {
      refsByDir.set(dir, [ref]);
    }
  }
  for (const extra of [
    ...options.store.listKnownThreadsDirs(),
    ...(options.extraThreadsDirs ?? []),
  ]) {
    const dir = canonicalDirPath(options.runtime, extra);
    if (!refsByDir.has(dir)) {
      refsByDir.set(dir, []);
    }
  }

  const cutoffIso = new Date(nowMs - maxAgeMs).toISOString();
  const directories: PruneScheduledThreadsDirResult[] = [];
  let totalDeletedThreads = 0;
  let totalDeletedOrphans = 0;
  let totalRemovedReferences = 0;
  let totalSkippedThreads = 0;
  let compactedLibraries = 0;
  let compactSkippedBusyLibraries = 0;
  let totalReclaimedBytes = 0;

  for (const [threadsDir, refs] of refsByDir.entries()) {
    const dbPath = join(threadsDir, "threads.db");
    if (!existsSync(dbPath)) {
      if (refs.length === 0) {
        continue;
      }
      const missingKeys: ScheduleThreadReferenceKey[] = refs.map((ref) => ({
        invocationId: ref.invocationId,
        attempt: ref.attempt,
      }));
      const removed = options.store.removeThreadReferences(missingKeys, nowMs);
      totalRemovedReferences += removed;
      directories.push({
        threadsDir,
        deletedThreads: 0,
        deletedOrphans: 0,
        missingThreads: refs.length,
        skippedThreads: 0,
        compacted: false,
        compactSkippedBusy: false,
        reclaimedBytes: 0,
      });
      continue;
    }

    let threadStore: ReturnType<typeof createOwnedThreadStore> | undefined;
    try {
      threadStore = createOwnedThreadStore(options.runtime, threadsDir, "scheduler");
    } catch (error) {
      const reason = errorMessage(error);
      warn(`跳过清理会话库 ${threadsDir}：${reason}`);
      totalSkippedThreads += refs.length;
      directories.push({
        threadsDir,
        deletedThreads: 0,
        deletedOrphans: 0,
        missingThreads: 0,
        skippedThreads: refs.length,
        compacted: false,
        compactSkippedBusy: false,
        reclaimedBytes: 0,
        error: reason,
      });
      continue;
    }

    try {
      let deletedThreads = 0;
      let missingThreads = 0;
      let skippedThreads = 0;
      const removableKeys: ScheduleThreadReferenceKey[] = [];

      for (const ref of refs) {
        const outcome = threadStore.deleteScheduledThread(ref.threadId, {
          scheduleId: ref.scheduleId,
          invocationId: ref.invocationId,
          attempt: ref.attempt,
          ledgerDir,
        });
        if (outcome === DELETE_SCHEDULED_THREAD_OUTCOMES.deleted) {
          deletedThreads++;
          removableKeys.push({ invocationId: ref.invocationId, attempt: ref.attempt });
        } else if (outcome === DELETE_SCHEDULED_THREAD_OUTCOMES.missing) {
          missingThreads++;
          removableKeys.push({ invocationId: ref.invocationId, attempt: ref.attempt });
        } else {
          skippedThreads++;
        }
      }

      if (removableKeys.length > 0) {
        totalRemovedReferences += options.store.removeThreadReferences(removableKeys, nowMs);
      }

      const protectedThreadIds = options.store.listProtectedScheduledThreadIds(nowMs);
      const orphanResult = threadStore.pruneOrphanScheduledThreads({
        ledgerDir,
        cutoffIso,
        maxPerSchedule,
        excludeThreadIds: protectedThreadIds,
      });
      const deletedOrphans = orphanResult.deletedIds.length;
      skippedThreads += orphanResult.skippedIds.length;

      let compacted = false;
      let compactSkippedBusy = false;
      let reclaimedBytes = 0;
      if (compactMode !== THREAD_COMPACTION_MODES.skip) {
        const compactResult = threadStore.compactIfReclaimable({
          minFreelistBytes,
          minFreelistRatio,
          ...(compactMode === THREAD_COMPACTION_MODES.force ? { force: true } : {}),
        });
        compacted = compactResult.compacted;
        compactSkippedBusy = compactResult.skippedBusy;
        reclaimedBytes = compactResult.reclaimedBytes;
      }

      totalDeletedThreads += deletedThreads;
      totalDeletedOrphans += deletedOrphans;
      totalSkippedThreads += skippedThreads;
      if (compacted) compactedLibraries++;
      if (compactSkippedBusy) compactSkippedBusyLibraries++;
      totalReclaimedBytes += reclaimedBytes;

      if (
        refs.length > 0 ||
        deletedOrphans > 0 ||
        skippedThreads > 0 ||
        compacted ||
        compactSkippedBusy
      ) {
        directories.push({
          threadsDir,
          deletedThreads,
          deletedOrphans,
          missingThreads,
          skippedThreads,
          compacted,
          compactSkippedBusy,
          reclaimedBytes,
        });
      }
    } catch (error) {
      const reason = errorMessage(error);
      warn(`清理会话库 ${threadsDir} 失败：${reason}`);
      directories.push({
        threadsDir,
        deletedThreads: 0,
        deletedOrphans: 0,
        missingThreads: 0,
        skippedThreads: refs.length,
        compacted: false,
        compactSkippedBusy: false,
        reclaimedBytes: 0,
        error: reason,
      });
    } finally {
      threadStore.close();
    }
  }

  return {
    prunedInvocations,
    deletedThreads: totalDeletedThreads,
    deletedOrphans: totalDeletedOrphans,
    removedReferences: totalRemovedReferences,
    skippedThreads: totalSkippedThreads,
    compactedLibraries,
    compactSkippedBusyLibraries,
    reclaimedBytes: totalReclaimedBytes,
    directories,
  };
}

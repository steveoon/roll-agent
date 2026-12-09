import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineCommand } from "citty";
import { loadConfig } from "../../config/loader.ts";
import { schedulerRetentionConfigSchema } from "../../config/schema.ts";
import {
  THREAD_COMPACTION_MODES,
  formatBytesCompact,
  pruneScheduledThreads,
} from "../../scheduler-host/prune-scheduled-threads.ts";
import { log } from "../utils/output.ts";
import {
  loadRuntime,
  openScheduleStore,
  printJson,
  runScheduleCommand,
} from "./schedule-command-utils.ts";

function parsePositiveRetentionInt(
  raw: string | undefined,
  flagName: string,
  schema:
    | typeof schedulerRetentionConfigSchema.shape.maxAgeDays
    | typeof schedulerRetentionConfigSchema.shape.maxThreadsPerSchedule,
): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  const parsed = Number.parseInt(trimmed, 10);
  const checked = schema.safeParse(parsed);
  if (!checked.success || String(parsed) !== trimmed) {
    throw new Error(`${flagName} 超出有效范围（收到 ${raw}）`);
  }
  return checked.data;
}

export default defineCommand({
  meta: { description: "手动清理过期定时任务运行记录与定时会话并回收磁盘空间" },
  args: {
    config: {
      type: "string",
      description: "显式指定配置文件路径",
    },
    "max-age-days": {
      type: "string",
      description: "覆盖保留天数上限（1–3650，缺省使用配置值或 30 天）",
    },
    "max-per-schedule": {
      type: "string",
      description: "覆盖单任务保留定时会话条数上限（1–10000，缺省使用配置值或 100 条）",
    },
    "skip-compact": {
      type: "boolean",
      description: "仅删除过期记录与会话，跳过数据库 VACUUM 磁盘空间压缩",
      default: false,
    },
    json: {
      type: "boolean",
      description: "JSON 格式输出",
      default: false,
    },
  },
  async run({ args }) {
    await runScheduleCommand(async () => {
      const overrideMaxAgeDays = parsePositiveRetentionInt(
        args["max-age-days"],
        "--max-age-days",
        schedulerRetentionConfigSchema.shape.maxAgeDays,
      );
      const overrideMaxPerSchedule = parsePositiveRetentionInt(
        args["max-per-schedule"],
        "--max-per-schedule",
        schedulerRetentionConfigSchema.shape.maxThreadsPerSchedule,
      );
      const { config } = loadConfig({
        ...(args.config !== undefined ? { configPath: args.config } : {}),
      });
      const maxAgeDays = overrideMaxAgeDays ?? config.scheduler.retention.maxAgeDays;
      const maxPerSchedule =
        overrideMaxPerSchedule ?? config.scheduler.retention.maxThreadsPerSchedule;
      const runtime = await loadRuntime();
      const ledgerDbPath = join(
        resolve(runtime.expandTilde(config.scheduler.dataDir)),
        "schedules.db",
      );
      if (!existsSync(ledgerDbPath)) {
        const emptyResult = {
          prunedInvocations: 0,
          deletedThreads: 0,
          deletedOrphans: 0,
          removedReferences: 0,
          skippedThreads: 0,
          compactedLibraries: 0,
          compactSkippedBusyLibraries: 0,
          reclaimedBytes: 0,
          directories: [],
          retention: { maxAgeDays, maxPerSchedule },
        };
        if (args.json) {
          printJson(emptyResult);
        } else {
          console.log(
            `没有需要清理的过期定时任务记录或会话（当前策略：保留 ${String(maxAgeDays)} 天、每任务最多 ${String(maxPerSchedule)} 条）。`,
          );
        }
        return;
      }
      const store = openScheduleStore(config, runtime, { requireExistingDatabase: true });
      try {
        const result = pruneScheduledThreads({
          store,
          runtime,
          dataDir: config.scheduler.dataDir,
          extraThreadsDirs: [config.runtime.threadsDir, runtime.defaultThreadsDir()],
          maxAgeMs: maxAgeDays * 86_400_000,
          maxPerSchedule,
          pruneLedgerInvocations: true,
          compactMode:
            args["skip-compact"] === true
              ? THREAD_COMPACTION_MODES.skip
              : THREAD_COMPACTION_MODES.force,
          warn: (message) => log.warn(message),
        });
        if (args.json) {
          printJson({
            ...result,
            retention: {
              maxAgeDays,
              maxPerSchedule,
            },
          });
          return;
        }
        const totalThreadsDeleted = result.deletedThreads + result.deletedOrphans;
        const hasActivity =
          result.prunedInvocations > 0 ||
          totalThreadsDeleted > 0 ||
          result.removedReferences > 0 ||
          result.compactedLibraries > 0 ||
          result.reclaimedBytes > 0;
        if (
          !hasActivity &&
          result.skippedThreads === 0 &&
          result.compactSkippedBusyLibraries === 0
        ) {
          console.log(
            `没有需要清理的过期定时任务记录或会话（当前策略：保留 ${String(maxAgeDays)} 天、每任务最多 ${String(maxPerSchedule)} 条）。`,
          );
          return;
        }
        const lines: string[] = [
          `定时任务清理完成（策略：保留 ${String(maxAgeDays)} 天、每任务最多 ${String(maxPerSchedule)} 条）：`,
          `- 清理过期运行记录：${String(result.prunedInvocations)} 条`,
          `- 清理定时会话：${String(totalThreadsDeleted)} 条${result.deletedOrphans > 0 ? `（含 ${String(result.deletedOrphans)} 条孤儿会话）` : ""}`,
          `- 移除历史会话关联：${String(result.removedReferences)} 条`,
        ];
        if (result.skippedThreads > 0) {
          lines.push(`- 跳过受保护或占用中的会话：${String(result.skippedThreads)} 条`);
        }
        if (result.compactedLibraries > 0) {
          lines.push(
            `- 压缩会话库：${String(result.compactedLibraries)} 个，回收磁盘 ${formatBytesCompact(result.reclaimedBytes)}`,
          );
        } else if (result.compactSkippedBusyLibraries > 0) {
          lines.push(
            `- 跳过压缩 ${String(result.compactSkippedBusyLibraries)} 个会话库（当前有活跃对话占用，空闲后可再次运行 roll schedule prune 回收空间）`,
          );
        }
        console.log(lines.join("\n"));
      } finally {
        store.close();
      }
    });
  },
});

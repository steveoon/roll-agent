import { defineCommand } from "citty";
import { loadConfig } from "../../config/loader.ts";
import {
  formatApprovalBlock,
  loadRuntime,
  openScheduleReader,
  printJson,
  runScheduleCommand,
  serializeApproval,
} from "./schedule-command-utils.ts";

export default defineCommand({
  meta: { description: "查看定时任务待确认与历史审批记录" },
  args: {
    all: {
      type: "boolean",
      description: "显示所有状态（含已批准、已拒绝与已过期）",
      default: false,
    },
    "schedule-id": {
      type: "string",
      description: "仅查看指定定时任务 ID 的审批记录",
    },
    limit: {
      type: "string",
      description: "最多显示的记录数",
      default: "50",
    },
    json: {
      type: "boolean",
      description: "JSON 格式输出",
      default: false,
    },
  },
  async run({ args }) {
    await runScheduleCommand(async () => {
      const limit = Number.parseInt(args.limit, 10);
      if (!Number.isInteger(limit) || limit <= 0) {
        throw new Error(`--limit 必须是正整数（收到 ${args.limit}）`);
      }
      const { config } = loadConfig();
      const runtime = await loadRuntime();
      const reader = openScheduleReader(config, runtime);
      try {
        const records = reader.listApprovals({
          ...(args["schedule-id"] ? { scheduleId: args["schedule-id"] } : {}),
          limit,
        });
        const filtered = args.all
          ? records
          : records.filter(
              (item) =>
                item.decision === "pending" ||
                item.executionStatus === "running" ||
                item.executionStatus === "uncertain" ||
                item.continuationStatus === "running",
            );
        const serialized = filtered.map(serializeApproval);
        if (args.json) {
          printJson(serialized);
          return;
        }
        if (serialized.length === 0) {
          console.log(
            args.all
              ? "暂无定时任务审批记录。"
              : "当前没有待确认或待核实的定时任务操作。（加 --all 可查看历史记录）",
          );
          return;
        }
        console.log(
          serialized
            .map((row) => formatApprovalBlock(row, { includeInput: row.decision === "pending" }))
            .join("\n\n"),
        );
      } finally {
        reader.close();
      }
    });
  },
});

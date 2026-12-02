import { defineCommand } from "citty";
import { REJECT_APPROVAL_OUTCOMES } from "@roll-agent/runtime";
import { loadConfig } from "../../config/loader.ts";
import { log } from "../utils/output.ts";
import {
  formatApprovalBlock,
  loadRuntime,
  openScheduleStore,
  printJson,
  runScheduleCommand,
  serializeApproval,
} from "./schedule-command-utils.ts";

export default defineCommand({
  meta: { description: "拒绝一条定时任务待确认操作并消除待处理提醒" },
  args: {
    id: {
      type: "positional",
      description: "审批 ID",
      required: true,
    },
    reason: {
      type: "string",
      description: "可选拒绝备注",
    },
    json: {
      type: "boolean",
      description: "JSON 格式输出",
      default: false,
    },
  },
  async run({ args }) {
    await runScheduleCommand(async () => {
      const { config } = loadConfig();
      const runtime = await loadRuntime();
      const store = openScheduleStore(config, runtime);
      try {
        const result = store.rejectApproval({
          id: args.id,
          ...(args.reason !== undefined ? { note: args.reason } : {}),
        });
        if (result.outcome === REJECT_APPROVAL_OUTCOMES.notFound) {
          if (args.json) {
            printJson({ outcome: result.outcome, id: args.id });
          } else {
            log.error(`审批记录 ${args.id} 不存在；用 roll schedule approvals 查看`);
          }
          process.exitCode = 1;
          return;
        }
        const approval = serializeApproval(result.record);
        if (args.json) {
          printJson({ outcome: result.outcome, approval });
        } else {
          console.log(formatApprovalBlock(approval));
          if (result.outcome === REJECT_APPROVAL_OUTCOMES.rejected) {
            log.success(`已拒绝待确认操作 ${args.id}。`);
          } else {
            log.warn(`审批 ${args.id} 当前状态为 ${result.record.decision}，未重复修改。`);
          }
        }
        if (result.outcome !== REJECT_APPROVAL_OUTCOMES.rejected) {
          process.exitCode = 1;
        }
      } finally {
        store.close();
      }
    });
  },
});

import { loadScheduleConfig } from "../../scheduler-host/config-context.ts";
import { defineCommand } from "citty";
import { ensureRollCliAuthenticated, reportRollCliAuthDenied } from "../../auth/roll/cli-gate.ts";
import { loadConfig } from "../../config/loader.ts";
import { computeAuthorityDigest } from "../../scheduler-host/authority.ts";
import { log } from "../utils/output.ts";
import {
  loadRuntime,
  openScheduleStore,
  requireSchedule,
  runScheduleCommand,
} from "./schedule-command-utils.ts";

export default defineCommand({
  meta: { description: "恢复已暂停的定时任务，并以当前权限配置重新授权" },
  args: {
    id: { type: "positional", description: "定时任务 ID", required: true },
  },
  async run({ args }) {
    await runScheduleCommand(async () => {
      const authGate = await ensureRollCliAuthenticated({ commandName: "roll schedule resume" });
      if (!authGate.ok) {
        reportRollCliAuthDenied(authGate);
        process.exitCode = 1;
        return;
      }
      if (authGate.warning) {
        log.warn(authGate.warning);
      }

      const { config } = loadConfig();
      const runtime = await loadRuntime();
      const store = openScheduleStore(config, runtime);
      try {
        const schedule = requireSchedule(store, args.id);
        const authorityDigest = computeAuthorityDigest(loadScheduleConfig(schedule).config);
        if (!store.resumeSchedule(schedule.id, authorityDigest, Date.now())) {
          throw new Error(`定时任务 ${args.id} 已被删除；用 roll schedule list 查看`);
        }
        if (schedule.authorityDigest !== authorityDigest) {
          log.warn(
            `权限边界摘要已变化（${schedule.authorityDigest?.slice(0, 15) ?? "未记录"} → ${authorityDigest.slice(0, 15)}），已按任务绑定的当前 runtime.approval / runtime.shell 配置重新授权。`,
          );
        }
        log.success(`已恢复定时任务 ${args.id}`);
      } finally {
        store.close();
      }
    });
  },
});

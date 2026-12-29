import { confirm, isCancel, select } from "@clack/prompts";
import { defineCommand } from "citty";
import type { ScheduleApprovalRecord } from "@roll-agent/runtime";
import { loadConfig } from "../../config/loader.ts";
import {
  EXECUTE_APPROVAL_OUTCOMES,
  executeScheduledApproval,
} from "../../scheduler-host/execute-approval.ts";
import { installStopSignals } from "../../scheduler-host/stop-signals.ts";
import { log } from "../utils/output.ts";
import {
  formatApprovalBlock,
  loadRuntime,
  openScheduleStore,
  printJson,
  runScheduleCommand,
  serializeApproval,
} from "./schedule-command-utils.ts";

async function selectPendingApprovalInteractively(
  pending: readonly ScheduleApprovalRecord[],
): Promise<ScheduleApprovalRecord | undefined> {
  if (pending.length === 0) return undefined;
  if (pending.length === 1) return pending[0];
  const choice = await select({
    message: "选择要放行的定时任务待确认操作：",
    options: pending.map((item) => ({
      value: item.id,
      label: `${item.scheduleName} · ${item.summary}`,
      hint: `${item.id}${item.reason ? ` · ${item.reason}` : ""}${item.replayable ? "" : " · 不可直接重放"}`,
    })),
  });
  if (isCancel(choice)) return undefined;
  return pending.find((item) => item.id === choice);
}

export default defineCommand({
  meta: { description: "放行一条被拦截的定时任务操作并在原任务目录执行续跑" },
  args: {
    id: {
      type: "positional",
      description: "审批 ID（省略时在交互终端选择待确认项）",
      required: false,
    },
    yes: {
      type: "boolean",
      alias: "y",
      description: "跳过交互确认提示直接放行执行",
      default: false,
    },
    "skip-continuation": {
      type: "boolean",
      description: "仅确定性执行已批准的操作，不触发后续模型续跑收尾",
      default: false,
    },
    remember: {
      type: "boolean",
      description: "放行成功后将该非破坏性操作范围加入所属任务的永久白名单，后续运行不再询问",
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
      const { config } = loadConfig();
      const runtime = await loadRuntime();
      const store = openScheduleStore(config, runtime);
      const stop = installStopSignals(
        (signal) => {
          log.warn(`收到 ${signal}，正在中止审批执行…`);
          return new Error(`schedule approve received ${signal}`);
        },
        (signal) => log.warn(`再次收到 ${signal}`),
      );
      try {
        store.reconcileStaleRunningApprovals();
        let targetId = args.id;
        let previewRecord: ScheduleApprovalRecord | undefined;

        if (targetId === undefined) {
          const pending = store.listApprovals({ decision: "pending", limit: 50 });
          if (pending.length === 0) {
            if (args.json) {
              printJson({ outcome: "empty", message: "当前没有待放行的定时任务操作" });
            } else {
              console.log("当前没有待放行的定时任务操作。");
            }
            return;
          }
          if (args.json || !process.stdin.isTTY) {
            throw new Error(
              `非交互模式下请显式指定审批 ID（当前待确认：${pending.map((item) => item.id).join(", ")}）`,
            );
          }
          previewRecord = await selectPendingApprovalInteractively(pending);
          if (previewRecord === undefined) {
            log.warn("已取消放行。");
            return;
          }
          targetId = previewRecord.id;
        } else {
          previewRecord = store.getApproval(targetId);
        }

        if (
          !args.yes &&
          !args.json &&
          process.stdin.isTTY &&
          previewRecord !== undefined &&
          previewRecord.decision === "pending" &&
          previewRecord.replayable
        ) {
          const preview = serializeApproval(previewRecord);
          console.error(formatApprovalBlock(preview, { includeInput: true }));
          const rememberNote = !args.remember
            ? ""
            : preview.canRememberForSchedule
              ? "并加入本任务永久允许"
              : "（仅本次放行，此操作不支持永久允许）";
          const accepted = await confirm({
            message: args["skip-continuation"]
              ? `确认在原任务目录精确执行以上操作（不续跑后续步骤）${rememberNote}？`
              : `确认在原任务目录精确执行以上操作${rememberNote}并继续完成本轮任务？`,
            initialValue: true,
          });
          if (isCancel(accepted) || accepted !== true) {
            log.warn("已取消放行。");
            return;
          }
        }

        const result = await executeScheduledApproval({
          store,
          runtime,
          approvalId: targetId,
          skipContinuation: args["skip-continuation"],
          rememberForSchedule: args.remember,
          stopSignal: stop.controller.signal,
          warn: (message) => log.warn(message),
        });

        if (result.outcome === EXECUTE_APPROVAL_OUTCOMES.notFound) {
          if (args.json) {
            printJson(result);
          } else {
            log.error(`审批记录 ${targetId} 不存在；用 roll schedule approvals 查看`);
          }
          process.exitCode = 1;
          return;
        }

        const serialized = {
          outcome: result.outcome,
          approval: serializeApproval(result.approval),
          ...(result.followUpApprovals !== undefined
            ? { followUpApprovals: result.followUpApprovals.map(serializeApproval) }
            : {}),
          ...(result.rememberedGrant !== undefined
            ? { rememberedGrant: result.rememberedGrant }
            : {}),
          ...(result.error !== undefined ? { error: result.error } : {}),
        };

        if (args.json) {
          printJson(serialized);
        } else {
          console.log(formatApprovalBlock(serialized.approval));
          if (result.rememberedGrant?.applied === true) {
            log.success(
              `已加入本任务永久允许：${result.rememberedGrant.description ?? result.approval.toolName}`,
            );
          } else if (result.rememberedGrant?.skippedReason !== undefined) {
            log.warn(`未加入本任务永久允许：${result.rememberedGrant.skippedReason}`);
          }
          if (result.outcome === EXECUTE_APPROVAL_OUTCOMES.completed) {
            log.success("已批准操作执行完成。");
          } else if (result.outcome === EXECUTE_APPROVAL_OUTCOMES.needsConfirmation) {
            log.warn(
              `已批准操作已成功执行，续跑时又遇到 ${String(result.followUpApprovals?.length ?? 0)} 项新的待确认操作：`,
            );
            for (const next of serialized.followUpApprovals ?? []) {
              console.log(`\n${formatApprovalBlock(next)}`);
            }
          } else if (result.outcome === EXECUTE_APPROVAL_OUTCOMES.continuationFailed) {
            log.warn(`已批准操作已成功执行，但模型续跑收尾失败：${result.error ?? "未知错误"}`);
          } else {
            log.error(
              result.error ??
                (result.outcome === EXECUTE_APPROVAL_OUTCOMES.notReplayable
                  ? (result.approval.nonReplayableReason ?? "该操作不支持一键重放")
                  : `无法执行审批（状态：${result.outcome}）`),
            );
          }
        }

        if (
          result.outcome !== EXECUTE_APPROVAL_OUTCOMES.completed &&
          result.outcome !== EXECUTE_APPROVAL_OUTCOMES.needsConfirmation
        ) {
          process.exitCode = 1;
        }
      } finally {
        stop.release();
        store.close();
      }
    });
  },
});

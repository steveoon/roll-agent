import { defineCommand } from "citty";
import { loadConfig } from "../../config/loader.ts";
import {
  sendTestApprovalNotification,
  type NotificationChannelTestResult,
} from "../../scheduler-host/notifications.ts";
import { log } from "../utils/output.ts";
import { printJson, runScheduleCommand } from "./schedule-command-utils.ts";

function formatChannelStatus(label: string, result: NotificationChannelTestResult): string {
  if (!result.attempted) {
    return `${label}：已跳过（${result.skippedReason ?? "未启用"}）`;
  }
  if (result.ok) {
    return `${label}：发送成功`;
  }
  return `${label}：发送失败（${result.error ?? "未知错误"}）`;
}

export default defineCommand({
  meta: { description: "发送一条定时任务待确认测试通知，验证本机桌面与 Webhook（如飞书）连通性" },
  args: {
    config: {
      type: "string",
      description: "配置文件路径（默认按当前工作目录向上发现）",
      required: false,
    },
    json: {
      type: "boolean",
      description: "JSON 格式输出",
      default: false,
    },
  },
  async run({ args }) {
    await runScheduleCommand(async () => {
      const { config } = loadConfig(args.config !== undefined ? { configPath: args.config } : {});
      const result = await sendTestApprovalNotification({
        config: config.scheduler.notifications,
      });
      if (args.json) {
        printJson(result);
        if (!result.ok) {
          process.exitCode = 1;
        }
        return;
      }
      log.info(formatChannelStatus("本机桌面通知", result.desktop));
      log.info(formatChannelStatus(`外部 Webhook (${result.webhookFormat})`, result.webhook));
      if (!result.desktop.attempted && !result.webhook.attempted) {
        log.warn(
          "当前未启用任何通知通道：请开启 scheduler.notifications.desktop 或配置 scheduler.notifications.webhook-url。",
        );
        process.exitCode = 1;
        return;
      }
      if (result.ok) {
        log.success("测试通知发送成功。");
      } else {
        log.warn("测试通知未全部成功，请根据上方通道提示检查配置。");
        process.exitCode = 1;
      }
    });
  },
});

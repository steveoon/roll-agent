import chalk from "chalk";
import { defineCommand } from "citty";
import { getRollAccountService } from "../../auth/roll/service.ts";
import { log } from "../utils/output.ts";

export default defineCommand({
  meta: { description: "查看当前 Roll 账号登录状态" },
  args: {
    json: {
      type: "boolean",
      description: "JSON 格式输出",
      default: false,
    },
    offline: {
      type: "boolean",
      description: "仅读取本机缓存状态，不请求远端认证服务",
      default: false,
    },
  },
  async run({ args }) {
    const status = await getRollAccountService().whoami({
      verifyRemote: !args.offline,
    });

    if (args.json) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }

    if (!status.signedIn || !status.user) {
      if (status.warning) {
        log.warn(status.warning);
      }
      console.log(`${chalk.dim("○")} 尚未登录 Roll 账号`);
      console.log(`  ${chalk.dim(`运行 ${chalk.cyan("roll login")} 完成浏览器授权`)}`);
      return;
    }

    const identity = status.user.maskedPhone ?? status.user.maskedEmail ?? status.user.id;
    const roleTag = chalk.cyan(`[${status.user.role}]`);
    console.log(
      `${chalk.green("✓")} ${chalk.bold(status.user.displayName)}  ${chalk.dim(identity)}  ${roleTag}`,
    );
    console.log(`  ${chalk.dim("认证服务")}  ${status.issuer}`);
    console.log(`  ${chalk.dim("用户 ID ")}  ${chalk.dim(status.user.id)}`);
    if (status.offline) {
      log.warn(status.warning ?? "当前处于离线模式，已展示本机缓存账号信息。");
    }
  },
});

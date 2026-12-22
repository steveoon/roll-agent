import { defineCommand } from "citty";
import { getRollAccountService } from "../../auth/roll/service.ts";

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
        console.error(status.warning);
      }
      console.log("尚未登录 Roll 账号。运行 roll login 完成登录（本地功能仍可免登使用）。");
      return;
    }

    const identity = status.user.maskedPhone ?? status.user.maskedEmail ?? status.user.id;
    console.log(`账号: ${status.user.displayName} (${identity})`);
    console.log(`用户 ID: ${status.user.id}`);
    console.log(`角色: ${status.user.role}`);
    console.log(`认证服务: ${status.issuer}`);
    if (status.offline) {
      console.error(status.warning ?? "当前处于离线模式，已展示本机缓存账号信息。");
    }
  },
});

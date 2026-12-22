import { defineCommand } from "citty";
import { getRollAccountService } from "../../auth/roll/service.ts";

export default defineCommand({
  meta: { description: "退出当前设备的 Roll 账号登录" },
  args: {
    json: {
      type: "boolean",
      description: "JSON 格式输出结果",
      default: false,
    },
  },
  async run({ args }) {
    const result = await getRollAccountService().logout();
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (!result.hadSession) {
      console.log("当前设备尚未登录 Roll 账号。");
      return;
    }

    console.log("已退出当前设备的 Roll 账号登录（不影响其他设备及本地对话历史）。");
    if (!result.revocationConfirmed) {
      console.error("提示：未能确认远端会话已撤销，本机凭证已清除；联网后会话会自动失效。");
    }
  },
});

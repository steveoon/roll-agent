import { defineCommand } from "citty";
import {
  formatRollAccountIdentity,
  runInteractiveRollBrowserLogin,
} from "../../auth/roll/cli-gate.ts";
import { getRollAccountService } from "../../auth/roll/service.ts";

export default defineCommand({
  meta: { description: "通过浏览器登录 Roll 统一账号" },
  args: {
    json: {
      type: "boolean",
      description: "JSON 格式输出结果",
      default: false,
    },
  },
  async run({ args }) {
    const service = getRollAccountService();
    const completed = await runInteractiveRollBrowserLogin(service);

    if (args.json) {
      console.log(
        JSON.stringify(
          {
            signedIn: true,
            issuer: service.getIssuer(),
            user: completed.user,
          },
          null,
          2,
        ),
      );
      return;
    }

    console.error(completed.message ?? "Roll 账号登录成功。");
    console.log(formatRollAccountIdentity(completed.user));
  },
});

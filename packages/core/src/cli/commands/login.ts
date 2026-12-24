import { defineCommand } from "citty";
import {
  formatRollAccountIdentity,
  runInteractiveRollBrowserLogin,
} from "../../auth/roll/cli-gate.ts";
import { getRollAccountService } from "../../auth/roll/service.ts";
import { isDebugLogEnabled, log } from "../utils/output.ts";

export default defineCommand({
  meta: { description: "通过浏览器登录 Roll 统一账号" },
  args: {
    json: {
      type: "boolean",
      description: "JSON 格式输出结果",
      default: false,
    },
    verbose: {
      type: "boolean",
      alias: "v",
      description: "显示完整授权链接与调试信息",
      default: false,
    },
  },
  async run({ args }) {
    const service = getRollAccountService();
    const useRichUi = !args.json && process.stderr.isTTY === true;

    try {
      const completed = await runInteractiveRollBrowserLogin(service, {
        interactive: useRichUi,
        showUrl: args.verbose || isDebugLogEnabled(),
      });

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

      if (!useRichUi) {
        console.error(completed.message ?? "Roll 账号登录成功。");
        console.log(formatRollAccountIdentity(completed.user));
      }
    } catch (error) {
      if (!useRichUi) {
        log.error(error instanceof Error ? error.message : String(error));
      }
      process.exitCode = 1;
    }
  },
});

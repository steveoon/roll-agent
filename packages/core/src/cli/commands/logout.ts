import chalk from "chalk";
import { defineCommand } from "citty";
import { getRollAccountService } from "../../auth/roll/service.ts";
import type { CompanionUnenrollResult } from "../../companion-host/enrollment.ts";
import { log } from "../utils/output.ts";
import { createCompanionCliApplication } from "./companion-command-utils.ts";
import { UNCONFIRMED_REVOCATION, unenrollCompanion } from "./companion-unenroll.ts";

export default defineCommand({
  meta: { description: "退出当前设备的 Roll 账号登录" },
  args: {
    json: {
      type: "boolean",
      description: "JSON 格式输出结果",
      default: false,
    },
    "unenroll-companion": {
      type: "boolean",
      description: "退出账号前同步停止并解除本机 Companion 设备绑定",
      default: false,
    },
  },
  async run({ args }) {
    const accountService = getRollAccountService();
    let workspaceId: string | undefined;
    let removal: CompanionUnenrollResult | undefined;
    let companionUnenrollError: string | undefined;
    if (process.platform === "darwin" || process.platform === "win32") {
      try {
        const app = createCompanionCliApplication();
        workspaceId = (await app.getEnrolledConfig())?.workspaceId;
        if (args.unenrollCompanion && workspaceId) {
          removal = await unenrollCompanion(app);
          if (!removal.remoteRevocationConfirmed) companionUnenrollError = UNCONFIRMED_REVOCATION;
        }
      } catch (error: unknown) {
        // Optional device status must never prevent account logout.
        if (args.unenrollCompanion) {
          companionUnenrollError =
            error instanceof Error ? error.message : "解除本机 Companion 绑定失败";
        }
      }
    }

    const result = await accountService.logout();
    const companionStillEnrolled = workspaceId !== undefined && !removal;
    if (companionUnenrollError !== undefined) process.exitCode = 1;

    if (args.json) {
      console.log(
        JSON.stringify(
          {
            ...result,
            companionUnenrolled: removal?.removed ?? false,
            companionStillEnrolled,
            companionRemoteRevocationConfirmed: removal?.remoteRevocationConfirmed,
            companionUnenrollError,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (companionUnenrollError !== undefined) {
      log.warn(companionUnenrollError);
    } else if (removal?.removed) {
      log.success("已同步停止并解除本机 Roll Companion 绑定");
    }

    if (!result.hadSession) {
      log.info("当前设备尚未登录 Roll 账号");
    } else {
      log.success("已退出当前设备的 Roll 账号登录");
      console.error(`  ${chalk.dim("不影响其他设备及本地对话历史")}`);
      if (!result.revocationConfirmed) {
        log.warn("未能确认远端会话已撤销，本机凭证已清除；联网后会话会自动失效");
      }
    }

    if (workspaceId && !args.unenrollCompanion) {
      log.info(`本机仍绑定了 Roll Companion ${chalk.dim(`(Workspace: ${workspaceId})`)}`);
      console.error(
        `  ${chalk.dim(`如需一并解绑，请运行 ${chalk.cyan("roll companion unenroll")} 或下次使用 ${chalk.cyan("roll logout --unenroll-companion")}`)}`,
      );
    }
  },
});

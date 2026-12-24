import chalk from "chalk";
import { defineCommand } from "citty";
import { getRollAccountService } from "../../auth/roll/service.ts";
import { RollCompanionControlPlaneClient } from "../../companion-host/roll-control-plane.ts";
import { log } from "../utils/output.ts";
import { createCompanionCliApplication } from "./companion-command-utils.ts";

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
    const companionApp = createCompanionCliApplication();
    const enrolledBefore = await companionApp.getEnrolledConfig().catch(() => null);

    let companionUnenrolled = false;
    let companionUnenrollError: string | undefined;

    if (args.unenrollCompanion === true && enrolledBefore !== null) {
      try {
        // Stop local service and revoke via Relay device credential first so stop failures fail closed
        // without prematurely revoking control-plane ownership.
        const unenrollResult = await companionApp.unenroll();
        companionUnenrolled = unenrollResult.removed;

        if (companionUnenrolled && unenrollResult.workspaceId !== undefined) {
          try {
            const accountStatus = await accountService.whoami({ verifyRemote: false });
            if (accountStatus.signedIn) {
              await new RollCompanionControlPlaneClient({ auth: accountService }).revokeWorkspace(
                unenrollResult.workspaceId,
              );
            }
          } catch {
            // Control-plane revocation is best-effort; Relay revocation or later sync remains authoritative.
          }
        }
      } catch (error: unknown) {
        companionUnenrollError =
          error instanceof Error ? error.message : "解除本机 Companion 绑定失败";
      }
    }

    const result = await accountService.logout();
    const companionStillEnrolled = enrolledBefore !== null && !companionUnenrolled;

    if (args.json) {
      console.log(
        JSON.stringify(
          {
            ...result,
            companionUnenrolled,
            companionStillEnrolled,
            ...(companionUnenrollError === undefined ? {} : { companionUnenrollError }),
          },
          null,
          2,
        ),
      );
      if (companionUnenrollError !== undefined) {
        process.exitCode = 1;
      }
      return;
    }

    if (companionUnenrolled) {
      log.success("已同步停止并解除本机 Roll Companion 绑定");
    } else if (companionUnenrollError !== undefined) {
      log.warn(`未能解除本机 Companion 绑定：${companionUnenrollError}`);
      process.exitCode = 1;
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

    if (companionStillEnrolled && companionUnenrollError === undefined) {
      log.info(
        `本机仍绑定了 Roll Companion ${chalk.dim(`(Workspace: ${enrolledBefore.workspaceId})`)}`,
      );
      console.error(
        `  ${chalk.dim(`如需一并解绑，请运行 ${chalk.cyan("roll companion unenroll")} 或下次使用 ${chalk.cyan("roll logout --unenroll-companion")}`)}`,
      );
    }
  },
});

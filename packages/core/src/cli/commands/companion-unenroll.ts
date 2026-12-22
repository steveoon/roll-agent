import { defineCommand } from "citty";
import { getRollAccountService } from "../../auth/roll/service.ts";
import { RollCompanionControlPlaneClient } from "../../companion-host/roll-control-plane.ts";
import { log } from "../utils/output.ts";
import { createCompanionCliApplication, runCompanionCommand } from "./companion-command-utils.ts";

export default defineCommand({
  meta: { description: "停止 Companion、吊销远端设备凭据并删除本机设备绑定" },
  async run() {
    await runCompanionCommand(async () => {
      const result = await createCompanionCliApplication().unenroll();
      if (!result.removed) {
        log.success("Roll Companion 尚未绑定。");
        return;
      }

      let controlPlaneRevoked = false;
      if (result.workspaceId !== undefined) {
        try {
          const accountStatus = await getRollAccountService().whoami({ verifyRemote: false });
          if (accountStatus.signedIn) {
            controlPlaneRevoked = await new RollCompanionControlPlaneClient().revokeWorkspace(
              result.workspaceId,
            );
          }
        } catch {
          // Best-effort sync with Roll control plane; Relay revocation or later sync remains authoritative.
        }
      }

      if (!result.remoteRevocationConfirmed && !controlPlaneRevoked) {
        log.warn(
          "提示：本机绑定和凭据已清除，但未能确认云端 Relay 已撤销该设备凭据；如需立即失效请在 Web 控制台解除绑定。",
        );
      }

      log.success("Roll Companion 已解除绑定。");
    });
  },
});

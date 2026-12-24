import { defineCommand } from "citty";
import type { CompanionApplication } from "../../companion-host/application.ts";
import type { CompanionUnenrollResult } from "../../companion-host/enrollment.ts";
import { RollCompanionControlPlaneClient } from "../../companion-host/roll-control-plane.ts";
import { log } from "../utils/output.ts";
import { createCompanionCliApplication, runCompanionCommand } from "./companion-command-utils.ts";

export const UNCONFIRMED_REVOCATION =
  "本机绑定和凭据已清除，但未能确认云端 Relay 已撤销该设备凭据，请在 Web 控制台确认解绑。";

export async function unenrollCompanion(
  app: CompanionApplication,
): Promise<CompanionUnenrollResult> {
  // Stop and remove the local device before notifying the account control plane.
  const result = await app.unenroll();
  if (!result.removed || result.workspaceId === undefined) return result;
  try {
    const revoked = await new RollCompanionControlPlaneClient().revokeWorkspace(result.workspaceId);
    return { ...result, remoteRevocationConfirmed: result.remoteRevocationConfirmed || revoked };
  } catch {
    // Signed-out devices can still confirm revocation directly with the Relay.
    return result;
  }
}

export default defineCommand({
  meta: { description: "停止 Companion、吊销远端设备凭据并删除本机设备绑定" },
  async run() {
    await runCompanionCommand(async () => {
      const result = await unenrollCompanion(createCompanionCliApplication());
      if (!result.removed) {
        log.success("Roll Companion 尚未绑定。");
      } else if (!result.remoteRevocationConfirmed) {
        log.warn(UNCONFIRMED_REVOCATION);
      } else {
        log.success("Roll Companion 已解除绑定。");
      }
    });
  },
});

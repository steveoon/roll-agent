import { hostname } from "node:os";
import { defineCommand } from "citty";
import { RollAccountError } from "../../auth/roll/errors.ts";
import { RELAY_HOST_OVERRIDE_ENV, resolveRelayEndpoint } from "../../companion-host/constants.ts";
import { readPairingCodeFromStdin } from "../../companion-host/enrollment.ts";
import {
  RollCompanionControlPlaneClient,
  detectCompanionControlPlanePlatform,
} from "../../companion-host/roll-control-plane.ts";
import { canonicalizeCompanionWorkspace } from "../../companion-host/workspace.ts";
import { log } from "../utils/output.ts";
import {
  createCompanionCliApplication,
  parseCliCompanionRelayProtocolVersion,
  runCompanionCommand,
} from "./companion-command-utils.ts";

export default defineCommand({
  meta: {
    description:
      "绑定 Roll Companion 到官方 Relay 与本机 Workspace（已登录账号时免配对码一键绑定）",
  },
  args: {
    "code-stdin": {
      type: "boolean",
      description:
        "从标准输入读取一次性配对码绑定（兼容无账号配对场景；不会进入 argv、日志或配置）",
      default: false,
    },
    workspace: {
      type: "string",
      description: "本机 Workspace 的绝对路径",
      required: true,
    },
    name: {
      type: "string",
      description: "可选设备显示名称（默认使用本机主机名，仅在账号一键绑定时生效）",
    },
    "relay-protocol-version": {
      type: "string",
      description: "可选 Relay Wire 协议版本（1.2、1.3 或 1.4）",
    },
  },
  async run({ args }) {
    await runCompanionCommand(async () => {
      const relayProtocolVersion = parseCliCompanionRelayProtocolVersion(args.relayProtocolVersion);
      const endpoint = resolveRelayEndpoint();
      const app = createCompanionCliApplication();

      if (args.codeStdin === true) {
        if (process.stdin.isTTY) {
          throw new Error(
            "Pipe the one-time pairing code to stdin; interactive echo is not allowed",
          );
        }
        if (endpoint.source === "override") {
          log.warn(`配对码将发送到 ${RELAY_HOST_OVERRIDE_ENV} 覆盖端点：${endpoint.enrollmentUrl}`);
        } else {
          log.info(`配对码将发送到官方 Relay：${endpoint.host}`);
        }
        const pairingCode = await readPairingCodeFromStdin(process.stdin);
        await app.enroll({
          pairingCode,
          workspace: args.workspace,
          ...(relayProtocolVersion === undefined ? {} : { relayProtocolVersion }),
        });
        log.success("Roll Companion 已完成设备绑定；配对码未写入配置或日志。");
        return;
      }

      if ((await app.getEnrolledConfig()) !== null) {
        throw new Error("This Roll Companion is already enrolled; unenroll it first");
      }

      const canonicalWorkspace = await canonicalizeCompanionWorkspace(args.workspace);
      const deviceName = resolveDeviceName(args.name);
      const platform = detectCompanionControlPlanePlatform();
      const controlPlane = new RollCompanionControlPlaneClient();

      if (endpoint.source === "override") {
        log.warn(`将使用 ${RELAY_HOST_OVERRIDE_ENV} 覆盖端点：${endpoint.enrollmentUrl}`);
      } else {
        log.info(
          `正在通过 Roll 账号（${controlPlane.getIssuer()}）向官方 Relay（${endpoint.host}）申请绑定...`,
        );
      }

      let issued;
      try {
        issued = await controlPlane.requestEnrollment({
          deviceName,
          workspacePath: canonicalWorkspace,
          ...(platform === undefined ? {} : { platform }),
        });
      } catch (error: unknown) {
        if (error instanceof RollAccountError && error.code === "login_required") {
          throw new Error(
            "尚未登录 Roll 账号。请先运行 roll login，或使用 --code-stdin 通过一次性配对码绑定。",
          );
        }
        throw error;
      }

      if (
        endpoint.source === "official" &&
        issued.relayHost.toLowerCase() !== endpoint.host.toLowerCase()
      ) {
        throw new Error(
          `控制面返回的 Relay 主机（${issued.relayHost}）与当前官方 Relay（${endpoint.host}）不一致，已中止绑定。`,
        );
      }

      const enrolled = await app.enroll({
        pairingCode: issued.code,
        workspace: canonicalWorkspace,
        ...(relayProtocolVersion === undefined ? {} : { relayProtocolVersion }),
      });

      try {
        await controlPlane.confirmWorkspace({
          workspaceId: enrolled.workspaceId,
          deviceId: enrolled.deviceId,
          deviceName,
          workspacePath: enrolled.cwd,
          ...(platform === undefined ? {} : { platform }),
        });
      } catch {
        log.warn(
          "提示：本机绑定已完成，但暂时未能同步设备详情到控制台，稍后打开控制台时会自动同步。",
        );
      }

      log.success(`Roll Companion 已完成一键绑定（Workspace ID: ${enrolled.workspaceId}）。`);
      log.info(`可在 ${controlPlane.getIssuer()}/operator/devices 查看在线状态或管理设备。`);
    });
  },
});

function resolveDeviceName(explicit: string | undefined): string {
  const trimmed = explicit?.trim();
  if (trimmed !== undefined && trimmed.length > 0) {
    return trimmed.slice(0, 128);
  }
  return hostname().slice(0, 128);
}

import * as p from "@clack/prompts";
import { defineCommand } from "citty";
import { loadConfig } from "../../config/loader.ts";
import {
  MACOS_ACCESSIBILITY_STATES,
  MACOS_HOST_PERMISSION_SOURCES,
  MACOS_REQUESTABLE_PERMISSIONS,
  MACOS_SCREEN_RECORDING_STATES,
  probeMacOsHostPermissions,
  requestMacOsHostPermission,
  resolveInstalledRollServerApp,
  resolveRollServerAppDir,
  revealRollServerInFinder,
  syncInstalledRollServerApp,
  type MacOsHostPermissions,
  type MacOsRequestablePermission,
} from "../../scheduler-host/macos-server-host.ts";
import { createSchedulerPaths, installedRollServerAppPath } from "../../scheduler-host/paths.ts";
import { SCHEDULER_SERVICE_BINARY_STATUSES } from "../../scheduler-host/service-binary.ts";
import { SCHEDULER_SERVICE_RESTART_ACTIONS } from "../../scheduler-host/service-plan.ts";
import {
  SCHEDULER_SERVICE_STATE_PHASES,
  inspectSchedulerServiceState,
  schedulerServiceStatePath,
} from "../../scheduler-host/service-state.ts";
import { withSchedulerServiceManagementLock } from "../../scheduler-host/service.ts";
import { log } from "../utils/output.ts";
import { printJson, runScheduleCommand } from "./schedule-command-utils.ts";
import {
  assertNodeSqliteAvailable,
  describeInstalledSchedulerServiceBinary,
  describeSchedulerServiceRestartRefusal,
  installSchedulerServiceUnlocked,
  probeSchedulerService,
  restartInstalledSchedulerServiceUnlocked,
} from "./schedule-service-utils.ts";
import { describeWindowsSchedulerHost, logWindowsSchedulerHost } from "./schedule-windows-host.ts";

// 权限刷新和宿主升级只重启已有服务，不能用当前目录的配置替换账本或保留策略。
function restartInstalledRollServer() {
  return withSchedulerServiceManagementLock(() =>
    restartInstalledSchedulerServiceUnlocked({ force: false }),
  );
}

function formatAccessibilityLabel(perms: MacOsHostPermissions): string {
  if (perms.accessibility === MACOS_ACCESSIBILITY_STATES.full) {
    return "已授权（完整）";
  }
  if (perms.accessibility === MACOS_ACCESSIBILITY_STATES.partial) {
    return "部分授权（仅限单个 App，需改为允许控制整台 Mac 和所有 App）";
  }
  return "未授权";
}

function formatScreenRecordingLabel(perms: MacOsHostPermissions): string {
  return perms.screenRecording === MACOS_SCREEN_RECORDING_STATES.granted ? "已授权" : "未授权";
}

export function formatMacOsManualAddHint(options: {
  readonly permission: MacOsRequestablePermission;
  readonly appPath: string;
  readonly osMajorVersion?: number;
}): string {
  const isMacOs27Plus = (options.osMajorVersion ?? 0) >= 27;
  if (options.permission === MACOS_REQUESTABLE_PERMISSIONS.accessibility) {
    if (isMacOs27Plus) {
      return [
        "macOS 27「系统与 App 保护覆盖」主列表仅展示已授权的 App（不会提前显示开关），请按以下 3 步操作：",
        "  1. 点击设置页左下角的「+」按钮；",
        "  2. 在弹出的快捷菜单中直接点「Roll Server」（系统已自动加入，无需手动找路径）；",
        "  3. 范围选择「控制整台 Mac 和所有 App」并用触控 ID / 密码确认。",
      ].join("\n");
    }
    return [
      "请在系统设置「辅助功能」列表中找到「Roll Server」并开启开关。",
      "若列表未自动出现（点左下角「+」默认打开 /Applications，看不到隐藏的资源库目录）：",
      "  · 方式 1（最简单）：选下方「在访达中定位它」，直接把高亮的 Roll Server 拖进系统设置列表；",
      `  · 方式 2：点左下角「+」后按 ⌘⇧G，粘贴路径：${options.appPath}`,
    ].join("\n");
  }

  return [
    "请在「录屏与系统录音」列表中开启「Roll Server」。",
    isMacOs27Plus
      ? "若列表未自动出现（点左下角「+」不会自动定位到资源库目录）："
      : "若列表未自动出现（macOS 26 及以下点左下角「+」默认打开 /Applications，看不到隐藏的资源库目录）：",
    "  · 方式 1（最简单）：选下方「在访达中定位它」，直接把高亮的 Roll Server 拖进系统设置列表；",
    `  · 方式 2：点左下角「+」后按 ⌘⇧G，粘贴路径：${options.appPath}`,
    "说明：macOS 录屏权限开启后需重启一次后台 Roll Server 才会生效。",
  ].join("\n");
}

function logPermissionSummary(perms: MacOsHostPermissions): void {
  log.info(`宿主身份: ${perms.displayName}（${perms.bundleId}，探测来源：${perms.source}）`);
  if (perms.source === MACOS_HOST_PERMISSION_SOURCES.unavailable) {
    log.warn(perms.error ?? "无法探测 Roll Server 系统权限");
    return;
  }
  if (!perms.readyForDesktopAutomation && perms.appPath !== undefined) {
    log.info(`应用位置: ${perms.appPath}`);
  }
  if (perms.source === MACOS_HOST_PERMISSION_SOURCES.standaloneProbe) {
    log.warn(
      "未连接到后台 Roll Server。独立探针结果可能受当前终端权限影响，请用 roll schedule service status 检查后台服务。",
    );
  }
  if (perms.accessibility === MACOS_ACCESSIBILITY_STATES.full) {
    log.success(`辅助功能: ${formatAccessibilityLabel(perms)}`);
  } else {
    log.warn(`辅助功能: ${formatAccessibilityLabel(perms)}`);
    if (perms.accessibilityDetail) {
      log.info(`  说明: ${perms.accessibilityDetail}`);
    }
  }
  if (perms.screenRecording === MACOS_SCREEN_RECORDING_STATES.granted) {
    log.success(`录屏与系统录音: ${formatScreenRecordingLabel(perms)}`);
  } else {
    log.warn(`录屏与系统录音: ${formatScreenRecordingLabel(perms)}`);
  }
  if (perms.error) {
    log.warn(`探针诊断: ${perms.error}`);
  }
}

async function waitForPermissionReady(options: {
  readonly permission: MacOsRequestablePermission;
  readonly controlSocketPath: string;
  readonly installedAppExecutablePath?: string;
  readonly maxWaitMs?: number;
}): Promise<MacOsHostPermissions | undefined> {
  const deadline = Date.now() + (options.maxWaitMs ?? 45_000);
  while (Date.now() < deadline) {
    const snapshot = await probeMacOsHostPermissions({
      controlSocketPath: options.controlSocketPath,
      ...(options.installedAppExecutablePath !== undefined
        ? { installedAppExecutablePath: options.installedAppExecutablePath }
        : {}),
    });
    if (snapshot !== undefined) {
      const ready =
        options.permission === MACOS_REQUESTABLE_PERMISSIONS.accessibility
          ? snapshot.accessibility === MACOS_ACCESSIBILITY_STATES.full
          : snapshot.screenRecording === MACOS_SCREEN_RECORDING_STATES.granted;
      if (ready) {
        return snapshot;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
  return probeMacOsHostPermissions({
    controlSocketPath: options.controlSocketPath,
    ...(options.installedAppExecutablePath !== undefined
      ? { installedAppExecutablePath: options.installedAppExecutablePath }
      : {}),
  });
}

export async function runMacOsSchedulerPermissionGuide(options: {
  readonly interactive: boolean;
  readonly dataDir: string;
}): Promise<MacOsHostPermissions | undefined> {
  if (process.platform !== "darwin") {
    return undefined;
  }
  const serviceState = inspectSchedulerServiceState(schedulerServiceStatePath());
  const paths = createSchedulerPaths(
    serviceState.status === "valid" ? serviceState.state.dataDir : options.dataDir,
  );
  const installedExecutable =
    serviceState.status === "valid" ? serviceState.state.binary?.hostAppPath : undefined;

  const probe = () =>
    probeMacOsHostPermissions({
      controlSocketPath: paths.controlSocketPath,
      ...(installedExecutable !== undefined
        ? { installedAppExecutablePath: installedExecutable }
        : {}),
    });

  let current = await probe();
  if (current === undefined) {
    return undefined;
  }

  logPermissionSummary(current);
  if (current.source === MACOS_HOST_PERMISSION_SOURCES.unavailable) {
    return current;
  }
  if (current.readyForDesktopAutomation) {
    if (current.source === MACOS_HOST_PERMISSION_SOURCES.liveSocket) {
      log.success("后台 Roll Server 系统权限已全部就绪。");
    }
    return current;
  }

  if (!options.interactive) {
    log.info(
      "请运行 roll schedule setup（在交互终端中）或打开 roll ui「定时任务管理」完成一次 Roll Server 权限引导。",
    );
    return current;
  }

  const resolvedAppPath = (): string =>
    current?.appPath ??
    resolveRollServerAppDir(installedExecutable) ??
    resolveInstalledRollServerApp()?.appDir ??
    installedRollServerAppPath();

  const ensureAndRevealApp = async (): Promise<void> => {
    const appPath =
      current?.appPath ??
      resolveRollServerAppDir(installedExecutable) ??
      resolveInstalledRollServerApp()?.appDir ??
      syncInstalledRollServerApp()?.appDir ??
      installedRollServerAppPath();
    const revealed = await revealRollServerInFinder(appPath);
    if (revealed) {
      log.info(
        `已在访达中高亮 Roll Server.app，直接拖入系统设置列表，或在「+」弹窗按 ⌘⇧G 粘贴路径：${appPath}`,
      );
    } else {
      log.warn(`未找到 ${appPath}，请先运行 roll schedule service install 安装后台宿主。`);
    }
  };

  if (current.accessibility !== MACOS_ACCESSIBILITY_STATES.full) {
    const isMacOs27Plus = (current.osMajorVersion ?? 0) >= 27;
    const promptMessage =
      current.accessibility === MACOS_ACCESSIBILITY_STATES.partial
        ? "检测到 Roll Server 目前仅授权了部分 App（跨窗口/小程序会报错），是否打开系统设置切换为完整权限？"
        : isMacOs27Plus
          ? "是否立即注册 Roll Server 并打开 macOS「系统与 App 保护覆盖」页面？"
          : "是否立即将 Roll Server 注册到 macOS「辅助功能」列表并打开系统设置？";
    const shouldRequestAx = await p.confirm({
      message: promptMessage,
      initialValue: true,
    });
    if (!p.isCancel(shouldRequestAx) && shouldRequestAx) {
      await requestMacOsHostPermission({
        permission: MACOS_REQUESTABLE_PERMISSIONS.accessibility,
        openSettings: true,
        controlSocketPath: paths.controlSocketPath,
        ...(installedExecutable !== undefined
          ? { installedAppExecutablePath: installedExecutable }
          : {}),
      });
      log.info(
        formatMacOsManualAddHint({
          permission: MACOS_REQUESTABLE_PERMISSIONS.accessibility,
          appPath: resolvedAppPath(),
          ...(current.osMajorVersion !== undefined
            ? { osMajorVersion: current.osMajorVersion }
            : {}),
        }),
      );

      while (current.accessibility !== MACOS_ACCESSIBILITY_STATES.full) {
        const nextAction = await p.select({
          message: "完成上述操作后请选择：",
          options: [
            { value: "verify", label: "我已完成授权，立即验证（推荐）" },
            {
              value: "reveal",
              label: "列表/菜单里没看到 Roll Server → 在访达中定位它（可直接拖进设置页）",
            },
            { value: "reopen", label: "重新打开系统设置页面" },
            { value: "skip", label: "稍后处理，继续下一步" },
          ],
        });
        if (p.isCancel(nextAction) || nextAction === "skip") {
          break;
        }
        if (nextAction === "reveal") {
          await ensureAndRevealApp();
          continue;
        }
        if (nextAction === "reopen") {
          await requestMacOsHostPermission({
            permission: MACOS_REQUESTABLE_PERMISSIONS.accessibility,
            openSettings: true,
            controlSocketPath: paths.controlSocketPath,
            ...(installedExecutable !== undefined
              ? { installedAppExecutablePath: installedExecutable }
              : {}),
          });
          continue;
        }
        current =
          (await waitForPermissionReady({
            permission: MACOS_REQUESTABLE_PERMISSIONS.accessibility,
            controlSocketPath: paths.controlSocketPath,
            ...(installedExecutable !== undefined
              ? { installedAppExecutablePath: installedExecutable }
              : {}),
            maxWaitMs: 3_000,
          })) ?? current;

        let restartBlockedByActiveRuns = false;
        if (current.accessibility !== MACOS_ACCESSIBILITY_STATES.full) {
          // On macOS 27+, System & App Protection Override grants may require restarting
          // the long-lived Roll Server process to refresh its TCC trust cache.
          try {
            const restartResult = await restartInstalledRollServer();
            if (restartResult.action === SCHEDULER_SERVICE_RESTART_ACTIONS.restart) {
              current = (await probe()) ?? current;
            } else if (restartResult.action === SCHEDULER_SERVICE_RESTART_ACTIONS.refuseLiveRuns) {
              restartBlockedByActiveRuns = true;
            }
          } catch {
            // Fall through to report current probe state.
          }
        }

        if (
          current.source === MACOS_HOST_PERMISSION_SOURCES.liveSocket &&
          current.accessibility === MACOS_ACCESSIBILITY_STATES.full
        ) {
          log.success("后台 Roll Server 辅助功能（完整权限）已生效！");
        } else if (restartBlockedByActiveRuns) {
          log.warn(
            "当前有定时任务正在运行，暂未重启 Roll Server 刷新系统权限缓存；待任务结束后运行 roll schedule service restart --installed-settings 即可生效。",
          );
        } else if (current.accessibility === MACOS_ACCESSIBILITY_STATES.partial) {
          log.warn(
            "当前检测到仅授权了部分 App，请点 Roll Server 右侧 (i) 改为「控制整台 Mac 和所有 App」后再验证。",
          );
        } else {
          log.warn(
            "尚未检测到辅助功能生效，请确认已点左下角「+」添加 Roll Server 并完成指纹/密码确认。",
          );
        }
      }
    }
  }

  if (current.screenRecording !== MACOS_SCREEN_RECORDING_STATES.granted) {
    const shouldRequestScreen = await p.confirm({
      message: "是否立即将 Roll Server 注册到 macOS「录屏与系统录音」列表并打开系统设置？",
      initialValue: true,
    });
    if (!p.isCancel(shouldRequestScreen) && shouldRequestScreen) {
      await requestMacOsHostPermission({
        permission: MACOS_REQUESTABLE_PERMISSIONS.screenRecording,
        openSettings: true,
        controlSocketPath: paths.controlSocketPath,
        ...(installedExecutable !== undefined
          ? { installedAppExecutablePath: installedExecutable }
          : {}),
      });
      log.info(
        formatMacOsManualAddHint({
          permission: MACOS_REQUESTABLE_PERMISSIONS.screenRecording,
          appPath: resolvedAppPath(),
          ...(current.osMajorVersion !== undefined
            ? { osMajorVersion: current.osMajorVersion }
            : {}),
        }),
      );
      while (current.screenRecording !== MACOS_SCREEN_RECORDING_STATES.granted) {
        const action = await p.select({
          message: "勾选完成后，请选择下一步：",
          options: [
            { value: "restart-and-check", label: "我已授权，自动重启 Roll Server 并验证（推荐）" },
            {
              value: "reveal",
              label: "列表里没看到 Roll Server → 在访达中定位它（可直接拖进设置页）",
            },
            { value: "reopen", label: "重新打开系统设置页面" },
            { value: "skip", label: "稍后手动处理" },
          ],
        });
        if (p.isCancel(action) || action === "skip") {
          break;
        }
        if (action === "reveal") {
          await ensureAndRevealApp();
          continue;
        }
        if (action === "reopen") {
          await requestMacOsHostPermission({
            permission: MACOS_REQUESTABLE_PERMISSIONS.screenRecording,
            openSettings: true,
            controlSocketPath: paths.controlSocketPath,
            ...(installedExecutable !== undefined
              ? { installedAppExecutablePath: installedExecutable }
              : {}),
          });
          continue;
        }
        const restartResult = await restartInstalledRollServer();
        if (restartResult.action === SCHEDULER_SERVICE_RESTART_ACTIONS.restart) {
          log.success("已重启 Roll Server 后台服务，正在复检权限…");
        } else {
          log.warn("未能自动重启服务（可能有任务在运行或尚未安装），将直接复检当前权限。");
        }
        current = (await probe()) ?? current;
        if (
          current.source === MACOS_HOST_PERMISSION_SOURCES.liveSocket &&
          current.screenRecording === MACOS_SCREEN_RECORDING_STATES.granted
        ) {
          log.success("后台 Roll Server 录屏与系统录音权限已生效！");
        } else {
          log.warn("尚未检测到录屏权限生效，请确认已在「录屏与系统录音」中勾选 Roll Server。");
        }
      }
    }
  }

  logPermissionSummary(current);
  if (
    current.source === MACOS_HOST_PERMISSION_SOURCES.liveSocket &&
    current.readyForDesktopAutomation
  ) {
    log.success("首次配置完成！Roll Server 后台权限全部就绪。");
  }
  return current;
}

export default defineCommand({
  meta: {
    description: "配置 macOS 后台权限或检查 Windows 定时任务宿主（Roll Server）",
  },
  args: {
    check: {
      type: "boolean",
      default: false,
      description: "仅检查后台服务和权限状态，不启动交互引导",
    },
    json: {
      type: "boolean",
      default: false,
      description: "以 JSON 格式输出检测结果",
    },
  },
  async run({ args }) {
    await runScheduleCommand(async () => {
      await assertNodeSqliteAvailable();
      if (process.platform !== "darwin") {
        const service = await probeSchedulerService();
        const windowsHost =
          process.platform === "win32"
            ? describeWindowsSchedulerHost(service.installed, service.binary, service.error)
            : undefined;
        if (args.json) {
          printJson({
            platform: process.platform,
            service,
            permissionsRequired: false,
            windowsHost,
          });
          return;
        }
        if (windowsHost !== undefined) {
          if (service.error !== undefined) {
            log.warn(service.error);
          } else if (service.installed) {
            log.info(`Windows 计划任务已安装，${service.running ? "正在运行" : "当前未运行"}。`);
          }
          if (service.binary?.reason !== undefined) {
            log.warn(service.binary.reason);
          }
          logWindowsSchedulerHost(windowsHost);
          return;
        }
        log.info(`当前平台 ${process.platform} 无需 macOS TCC 系统权限引导。`);
        if (!service.installed || !service.running) {
          log.info("如尚未启用定时任务后台服务，请运行 roll schedule service install。");
        }
        return;
      }

      const interactive =
        !args.check && !args.json && Boolean(process.stdin.isTTY && process.stdout.isTTY);
      const state = inspectSchedulerServiceState(schedulerServiceStatePath());
      const dataDir =
        state.status === "valid"
          ? state.state.dataDir
          : createSchedulerPaths(loadConfig().config.scheduler.dataDir).dataDir;
      const binaryReport =
        state.status === "valid" ? describeInstalledSchedulerServiceBinary(state.state) : undefined;
      const needsServiceInstall =
        state.status !== "valid" || state.state.phase !== SCHEDULER_SERVICE_STATE_PHASES.installed;
      const needsHostUpgrade =
        binaryReport !== undefined &&
        binaryReport.status !== SCHEDULER_SERVICE_BINARY_STATUSES.current &&
        binaryReport.recorded?.hostAppPath === undefined;

      if (interactive && (needsServiceInstall || needsHostUpgrade)) {
        const confirmInstall = await p.confirm({
          message: needsServiceInstall
            ? "尚未安装 Roll Server 定时任务后台服务，是否现在安装并启动？"
            : "当前调度服务仍运行在裸 node 下，是否立即重启升级为 Roll Server 托管？",
          initialValue: true,
        });
        if (!p.isCancel(confirmInstall) && confirmInstall) {
          if (state.status === "valid") {
            const restart = await restartInstalledRollServer();
            if (restart.action !== SCHEDULER_SERVICE_RESTART_ACTIONS.restart) {
              throw new Error(describeSchedulerServiceRestartRefusal(restart));
            }
          } else {
            await withSchedulerServiceManagementLock(() =>
              installSchedulerServiceUnlocked(loadConfig().config),
            );
          }
          log.success("Roll Server 后台服务已就绪。");
        }
      }

      if (args.json) {
        const service = await probeSchedulerService();
        printJson({
          platform: process.platform,
          dataDir: service.installedDataDir ?? dataDir,
          service,
        });
        return;
      }

      await runMacOsSchedulerPermissionGuide({
        interactive,
        dataDir,
      });
    });
  },
});

import { defineCommand } from "citty";
import { formatRollAccountIdentity } from "../../auth/roll/cli-gate.ts";
import { getRollAccountService } from "../../auth/roll/service.ts";
import { getExecutionEnvironment } from "../../execution-environment/index.ts";
import { resolveSelfUpdateTarget } from "../../execution-environment/self-update.ts";
import { existsSync, mkdirSync } from "node:fs";
import { ConfigApplicationService } from "../../config/application-service.ts";
import { createConfigRevision } from "../../config/document-store.ts";
import {
  getAgentEnv,
  getAgentEnvFromAgentsConfig,
  inspectAgentEnvRequirements,
} from "../../config/helpers.ts";
import { collectBrowserConfigWarnings } from "../../config/browser-inspection.ts";
import {
  inspectConfigFile,
  loadAgentsConfig,
  loadConfig,
  parseConfigDocument,
  type ConfigInspectionNeedsMigration,
} from "../../config/loader.ts";
import { decodeFromYaml } from "../../config/key-codec.ts";
import {
  auditScheduledServicePlaceholders,
  buildScheduledServiceBaselineEnv,
} from "../../config/placeholder-audit.ts";
import {
  auditScheduledAgentCommands,
  type ScheduledCommandAuditItem,
} from "../../scheduler-host/command-audit.ts";
import {
  defaultSecretsEnvPath,
  inspectSecretsFilePermission,
  readSecretsEnvVariables,
} from "../../config/secrets-env.ts";
import { applyKnownConfigMigrations } from "../../config/migration.ts";
import {
  inspectAgentRuntimeEnvRequirements,
  summarizeAgentRuntimeEnvReport,
  type AgentRuntimeEnvInspection,
  type BrowserInstanceStatusDiagnostic,
  type BrowserSecurityDiagnostic,
  type BrowserUsePolicyWarningDiagnostic,
  type BrowserUseToolPolicyDiagnostic,
} from "../../config/runtime-env.ts";
import { inspectAgentRuntimeEnv } from "../../mcp/agent-diagnostics.ts";
import {
  AGENT_USAGE_STOP_RECOVERY_STATUSES,
  inspectAgentUsageStopRecovery,
  type AgentUsageStopRecoveryInspection,
} from "../../registry/agent-usage-lease.ts";
import {
  cleanupOrphanAgentRuntimeMetadata,
  inspectManagedAgentRuntime,
} from "../../registry/process-manager.ts";
import { withCurrentReplyEnv } from "../../registry/discovery.ts";
import { AgentStore } from "../../registry/store.ts";
import type { BrowserConfig } from "../../config/schema.ts";
import {
  SCHEDULER_SERVICE_BINARY_STATUSES,
  SCHEDULER_SERVICE_RESTART_COMMAND,
  type SchedulerServiceBinaryReport,
} from "../../scheduler-host/service-binary.ts";
import type {
  SchedulerServiceStateInspection,
  SchedulerServiceStatePhase,
} from "../../scheduler-host/service-state.ts";

export interface CheckResult {
  readonly name: string;
  readonly status: "ok" | "warn" | "fail";
  readonly message: string;
  readonly fix?: string;
  readonly details?: unknown;
}

export interface DoctorFixResult {
  readonly name: string;
  readonly status: "applied" | "skipped" | "failed";
  readonly message: string;
}

const STATUS_ICONS: Record<CheckResult["status"], string> = {
  ok: "✓",
  warn: "⚠",
  fail: "✗",
};

const FIX_STATUS_ICONS: Record<DoctorFixResult["status"], string> = {
  applied: "✓",
  skipped: "•",
  failed: "✗",
};

const MIN_NODE_VERSION = { major: 22, minor: 6, patch: 0 } as const;

function formatBrowserSecurityCheck(inspection: AgentRuntimeEnvInspection): CheckResult {
  const name = "Browser security (browser-use-agent)";

  if (inspection.status === "unverified") {
    return {
      name,
      status: "warn",
      message: `未校验: ${inspection.message}`,
      fix: "启动 browser-use-agent 后重新运行 `roll doctor`",
    };
  }

  const security = inspection.payload.security;
  if (security === undefined) {
    return {
      name,
      status: "warn",
      message: "browser_status.security 未返回，无法确认浏览器安全策略",
      fix: "升级并重启 browser-use-agent",
    };
  }

  const policyWarnings = inspection.payload.policyWarnings ?? [];
  return {
    name,
    status: policyWarnings.length > 0 ? "warn" : "ok",
    message: formatBrowserPolicySummary(security, inspection.payload.toolPolicy, policyWarnings),
    ...(policyWarnings.length > 0
      ? {
          fix: "检查 BROWSER_SECURITY_JSON 与 BROWSER_USE_POLICY_JSON 的组合；Boss 日常编排建议 browser actionPolicy=log",
        }
      : {}),
  };
}

function formatBrowserConfigDeclarationCheck(
  browserConfig: BrowserConfig,
  agentEnv: Readonly<Record<string, string>> | undefined,
): CheckResult | undefined {
  const warnings = collectBrowserConfigWarnings(browserConfig, agentEnv);
  if (warnings.length === 0) {
    return undefined;
  }

  return {
    name: "Browser config (browser.instances)",
    status: "warn",
    message: warnings.join("；"),
    fix: "在 roll.config.yaml 中配置 browser.default-instance，并移除 agents.env.browser-use-agent 下已废弃的 BROWSER_CDP_* / BROWSER_USER_DATA_DIR 等实例身份 env",
    details: {
      type: "browser-config",
      warnings,
    },
  };
}

function formatBrowserRuntimeCheck(
  browserConfig: BrowserConfig,
  inspection: AgentRuntimeEnvInspection,
): CheckResult {
  const name = "Browser runtime (browser-use-agent)";
  const declaredIds = Object.keys(browserConfig.instances);

  if (declaredIds.length === 0) {
    return {
      name,
      status: "ok",
      message: "跳过（未配置 browser.instances，使用 legacy 单实例运行时）",
    };
  }

  if (inspection.status === "unverified") {
    return {
      name,
      status: "warn",
      message: `未校验: ${inspection.message}`,
      fix: "启动 browser-use-agent 后重新运行 `roll doctor`",
    };
  }

  const runtimeInstances = inspection.payload.instances ?? [];
  if (runtimeInstances.length === 0) {
    return {
      name,
      status: "warn",
      message: "browser_status.instances 未返回，无法确认浏览器实例运行态",
      fix: "升级并重启 browser-use-agent",
    };
  }

  const runtimeIds = new Set(runtimeInstances.map((instance) => instance.id));
  const missingIds = declaredIds.filter((id) => !runtimeIds.has(id));
  const unhealthy = runtimeInstances.filter(isBrowserInstanceUnhealthy);
  const missingTracking = runtimeInstances.filter(
    (instance) => instance.tracking.source === "missing",
  );
  const details = {
    type: "browser-runtime",
    declaredInstanceIds: declaredIds,
    ...(browserConfig.defaultInstance !== undefined
      ? { defaultInstanceId: browserConfig.defaultInstance }
      : {}),
    runtimeInstances,
    missingInstanceIds: missingIds,
    unhealthyInstanceIds: unhealthy.map((instance) => instance.id),
    missingTrackingInstanceIds: missingTracking.map((instance) => instance.id),
  };

  const status =
    missingIds.length > 0 || unhealthy.length > 0 || missingTracking.length > 0 ? "warn" : "ok";
  return {
    name,
    status,
    details,
    message: [
      `declared=${declaredIds.join(",")}`,
      `runtime=${runtimeInstances.map(formatBrowserInstanceRuntimeSummary).join(";")}`,
      ...(missingIds.length > 0 ? [`missing=${missingIds.join(",")}`] : []),
      ...(missingTracking.length > 0
        ? [`trackingMissing=${missingTracking.map((instance) => instance.id).join(",")}`]
        : []),
    ].join(" "),
    ...(status === "warn"
      ? {
          fix: "检查 browser.instances、BROWSER_INSTANCES_JSON、CDP 端口和 profile 目录；必要时重启 browser-use-agent",
        }
      : {}),
  };
}

function isBrowserInstanceUnhealthy(instance: BrowserInstanceStatusDiagnostic): boolean {
  return (
    !instance.cdp.versionReachable ||
    !instance.cdp.listReachable ||
    !instance.profile.exists ||
    !instance.profile.writable
  );
}

function formatBrowserInstanceRuntimeSummary(instance: BrowserInstanceStatusDiagnostic): string {
  return (
    `${instance.id}:` +
    `cdp=${instance.cdp.versionReachable && instance.cdp.listReachable ? "ok" : "warn"},` +
    `profile=${instance.profile.exists && instance.profile.writable ? "ok" : "warn"},` +
    `tracking=${instance.tracking.source}`
  );
}

function formatBrowserPolicySummary(
  security: BrowserSecurityDiagnostic,
  toolPolicy: BrowserUseToolPolicyDiagnostic | undefined,
  policyWarnings: readonly BrowserUsePolicyWarningDiagnostic[],
): string {
  const allowlist =
    security.domainAllowlist.length > 0 ? security.domainAllowlist.join(", ") : "none";
  const toolPolicySummary = formatBrowserUseToolPolicySummary(toolPolicy);
  const warningSummary =
    policyWarnings.length > 0
      ? `; warnings=${policyWarnings.map((warning) => warning.code).join(", ")}`
      : "";
  return (
    `actionPolicy=${security.actionPolicy}; ` +
    `foregroundPolicy=${security.foregroundPolicy}; ` +
    `domainAllowlist=${allowlist}; ` +
    `maxPageContentBytes=${String(security.maxPageContentBytes)}; ` +
    `maxSnapshotNodes=${String(security.maxSnapshotNodes)}; ` +
    `toolPolicy=${toolPolicySummary}` +
    warningSummary
  );
}

function formatBrowserUseToolPolicySummary(
  toolPolicy: BrowserUseToolPolicyDiagnostic | undefined,
): string {
  if (toolPolicy === undefined) {
    return "unavailable";
  }

  const configuredTools = Object.entries(toolPolicy.tools);
  const toolSummary =
    configuredTools.length > 0
      ? configuredTools.map(([tool, entry]) => `${tool}:${entry.policy}`).join(",")
      : "none";
  return `approvalTtlMs=${String(toolPolicy.approvalTtlMs)},tools=${toolSummary}`;
}

export function isNodeVersionSupported(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);

  if (major > MIN_NODE_VERSION.major) return true;
  if (major < MIN_NODE_VERSION.major) return false;

  if (minor > MIN_NODE_VERSION.minor) return true;
  if (minor < MIN_NODE_VERSION.minor) return false;

  return patch >= MIN_NODE_VERSION.patch;
}

export default defineCommand({
  meta: { description: "诊断 Roll 配置、Agent 注册表和运行时状态" },
  args: {
    json: { type: "boolean", description: "JSON 格式输出", default: false },
    "fix-plan": {
      type: "boolean",
      description: "输出可执行修复建议（不自动修改）",
      default: false,
    },
    fix: {
      type: "boolean",
      description: "执行安全自动修复：配置自动迁移、创建 dataDir、清理孤儿 runtime 元数据",
      default: false,
    },
  },
  async run({ args }) {
    const checks: CheckResult[] = [];
    const fixResults: DoctorFixResult[] = [];
    const shouldFix = args.fix === true;
    let effectiveConfig: ReturnType<typeof loadConfig>["config"] | undefined;

    try {
      const environment = getExecutionEnvironment();
      const installation = await resolveSelfUpdateTarget(environment);
      checks.push({
        name: "Roll 安装与执行环境",
        status: environment.npmCliPath ? "ok" : "warn",
        message: `${installation.channel} / ${environment.mode} / Node: ${environment.nodePath}`,
        details: {
          channel: installation.channel,
          mode: environment.mode,
          packageRoot: environment.installation.packageRoot,
          version: environment.installation.version,
          nodePath: environment.nodePath,
          npmCliPath: environment.npmCliPath,
          ...(installation.channel === "unmanaged" ? { reason: installation.reason } : {}),
        },
        ...(!environment.npmCliPath
          ? { fix: "宿主 Node 缺少 npm；请补齐宿主 npm，或通过独立安装器安装 Roll" }
          : {}),
      });
    } catch (error) {
      checks.push({
        name: "Roll 安装与执行环境",
        status: "fail",
        message: error instanceof Error ? error.message : String(error),
        fix: "独立安装元数据或私有运行时损坏，请使用安装器重新安装",
      });
    }

    // 1. Node.js 版本
    const nodeVersion = process.versions.node;
    checks.push(
      isNodeVersionSupported(nodeVersion)
        ? { name: "Node.js 版本", status: "ok", message: `v${nodeVersion}` }
        : {
            name: "Node.js 版本",
            status: "fail",
            message: `v${nodeVersion} (需要 ≥22.6.0)`,
            fix: "升级 Node.js 到 22.6.0 或更高版本",
          },
    );

    // 1.5 Roll 统一账号登录状态（只读本地缓存，不触发网络请求）
    try {
      const rollStatus = await getRollAccountService().whoami({ verifyRemote: false });
      checks.push(
        rollStatus.signedIn && rollStatus.user !== undefined
          ? {
              name: "Roll 账号",
              status: "ok",
              message: `已登录：${formatRollAccountIdentity(rollStatus.user)}`,
            }
          : {
              name: "Roll 账号",
              status: "warn",
              message: "未登录（使用 chat/ask/run 等核心命令前需登录）",
              fix: "运行 `roll login` 登录 Roll 账号",
            },
      );
    } catch (error) {
      checks.push({
        name: "Roll 账号",
        status: "warn",
        message: `无法读取本地登录态：${error instanceof Error ? error.message : String(error)}`,
        fix: "运行 `roll login` 重新登录 Roll 账号",
      });
    }

    // 2. 配置文件（只加载一次，后续复用）
    let configInspection = inspectConfigFile();
    let fullConfig: ReturnType<typeof loadAgentsConfig>["agentsConfig"] | undefined;

    if (configInspection.status === "needs-migration" && shouldFix) {
      const fixResult = applyConfigMigrationFix(configInspection);
      fixResults.push(fixResult);
      if (fixResult.status === "applied") {
        configInspection = inspectConfigFile();
      }
    }

    switch (configInspection.status) {
      case "not-found":
        checks.push({
          name: "配置文件",
          status: "warn",
          message: "未找到，使用默认配置",
          fix: "运行 `roll config init` 生成显式配置文件",
        });
        effectiveConfig = loadConfig().config;
        break;
      case "valid":
        checks.push({ name: "配置文件", status: "ok", message: configInspection.configPath });
        effectiveConfig = configInspection.config;
        break;
      case "needs-migration":
        checks.push({
          name: "配置文件",
          status: "warn",
          message: `${configInspection.configPath} (需要迁移，运行 roll config migrate)`,
          fix: "运行 `roll config migrate`，确认备份文件后提交配置变更",
        });
        break;
      case "invalid":
        checks.push({
          name: "配置文件",
          status: "fail",
          message: configInspection.error.message,
          fix: "修正配置文件语法或运行 `roll config migrate` 处理 breaking schema change",
        });
        break;
    }

    try {
      fullConfig = loadAgentsConfig().agentsConfig;
    } catch (err) {
      checks.push({
        name: "Agent 配置",
        status: "fail",
        message: err instanceof Error ? err.message : String(err),
        fix: "检查 `roll.config.yaml` 的 `agents` 段；如配置版本过旧，运行 `roll config migrate`",
      });
    }

    // 3. LLM Provider 配置
    if (effectiveConfig) {
      const providers = Object.keys(effectiveConfig.llm.providers);
      if (providers.length > 0) {
        // 检查 API key 是否像是未解析的环境变量
        const unresolved = providers.filter((p) => {
          const key = effectiveConfig.llm.providers[p]?.apiKey ?? "";
          return key.startsWith("${") || key.length === 0;
        });
        if (unresolved.length > 0) {
          checks.push({
            name: "LLM Providers",
            status: "warn",
            message: `${providers.join(", ")} (${unresolved.join(", ")} API key 未设置)`,
            fix: `配置 ${unresolved.map((provider) => `llm.providers.${provider}.apiKey`).join(", ")} 或对应环境变量`,
          });
        } else {
          checks.push({
            name: "LLM Providers",
            status: "ok",
            message: providers.join(", "),
          });
        }
      } else {
        checks.push({
          name: "LLM Providers",
          status: "warn",
          message: "未配置任何 provider",
          fix: "运行 `roll config init` 或手动配置 `llm.providers`",
        });
      }
    } else if (configInspection.status === "needs-migration") {
      checks.push({
        name: "LLM Providers",
        status: "warn",
        message: "配置需要迁移，跳过完整 LLM 配置校验",
        fix: "先运行 `roll config migrate`，再重新执行 `roll doctor`",
      });
    }

    if (fullConfig) {
      // 4. Agent 数据目录
      const dataDir = fullConfig.dataDir;
      let dataDirExists = existsSync(dataDir);
      if (!dataDirExists && shouldFix) {
        const fixResult = createDataDirFix(dataDir);
        fixResults.push(fixResult);
        dataDirExists = existsSync(dataDir);
      }

      checks.push(
        dataDirExists
          ? { name: "Agent 数据目录", status: "ok", message: dataDir }
          : {
              name: "Agent 数据目录",
              status: "warn",
              message: `${dataDir} (不存在，首次 add 时创建)`,
              fix: "运行 `roll doctor --fix` 创建目录，或手动创建该目录",
            },
      );

      // 5. 已注册 Agent
      const store = new AgentStore(fullConfig.dataDir);
      const agents = store.list().map(withCurrentReplyEnv);
      checks.push({
        name: "已注册 Agent",
        status: agents.length > 0 ? "ok" : "warn",
        message:
          agents.length > 0
            ? `${String(agents.length)} 个 (${agents.map((a) => a.skill.name).join(", ")})`
            : "无",
        ...(agents.length === 0 ? { fix: "运行 `roll agent add <path|git-url>` 注册 Agent" } : {}),
      });

      if (
        effectiveConfig &&
        Object.keys(effectiveConfig.browser.instances).length > 0 &&
        !agents.some((agent) => agent.skill.name === "browser-use-agent")
      ) {
        checks.push({
          name: "Browser runtime (browser-use-agent)",
          status: "fail",
          message: "已配置 browser.instances，但 browser-use-agent 未注册",
          fix: "运行 `roll agent add agents/browser-use` 或安装并注册 browser-use-agent",
          details: {
            type: "browser-runtime",
            declaredInstanceIds: Object.keys(effectiveConfig.browser.instances),
            missingAgent: "browser-use-agent",
          },
        });
      }

      if (effectiveConfig && Object.keys(effectiveConfig.browser.instances).length > 0) {
        const browserConfigCheck = formatBrowserConfigDeclarationCheck(
          effectiveConfig.browser,
          getAgentEnv(effectiveConfig, "browser-use-agent"),
        );
        if (browserConfigCheck) {
          checks.push(browserConfigCheck);
        }
      }

      for (const agent of agents) {
        let runtimeInspection: AgentRuntimeEnvInspection | undefined;
        const getRuntimeInspection = async (): Promise<AgentRuntimeEnvInspection> => {
          if (!effectiveConfig) {
            return {
              status: "unverified",
              reason: "connection-failed",
              message: "无法校验运行态: 配置未加载",
            };
          }
          runtimeInspection ??= await inspectAgentRuntimeEnv(agent, { config: effectiveConfig });
          return runtimeInspection;
        };

        if (agent.runtime.ownership === "core-managed") {
          let managedRuntime = inspectManagedAgentRuntime(agent, fullConfig.dataDir);
          if (shouldFix && managedRuntime.issues.some((issue) => issue.code === "orphan-sidecar")) {
            const fixResult = cleanupOrphanRuntimeMetadataFix(fullConfig.dataDir, agent.skill.name);
            fixResults.push(fixResult);
            if (fixResult.status === "applied") {
              managedRuntime = inspectManagedAgentRuntime(agent, fullConfig.dataDir);
            }
          }

          if (managedRuntime.pid !== undefined || managedRuntime.issues.length > 0) {
            checks.push({
              name: `Agent runtime (${agent.skill.name})`,
              status: managedRuntime.issues.length > 0 ? "warn" : "ok",
              message:
                managedRuntime.issues.length > 0
                  ? managedRuntime.issues.map((issue) => issue.message).join("；")
                  : `PID ${String(managedRuntime.pid)}，runtime sidecar 与当前配置一致`,
              ...(managedRuntime.issues.length > 0
                ? { fix: uniqueFixes(managedRuntime.issues.map((issue) => issue.fix)).join("；") }
                : {}),
            });
          }

          try {
            const recoveryInspection = await inspectAgentUsageStopRecovery(
              agent,
              fullConfig.dataDir,
            );
            const recoveryCheck = formatAgentUsageRecoveryCheck(recoveryInspection);
            if (recoveryCheck !== undefined) checks.push(recoveryCheck);
          } catch (error) {
            checks.push({
              name: `Agent usage lease (${agent.skill.name})`,
              status: "warn",
              message: `无法检查使用租约：${error instanceof Error ? error.message : String(error)}`,
            });
          }
        }

        const envReport = inspectAgentEnvRequirements(
          agent.skill.name,
          agent.skill.env,
          fullConfig.env,
        );
        if (!envReport) {
          if (agent.skill.name === "browser-use-agent") {
            runtimeInspection = await getRuntimeInspection();
            if (effectiveConfig) {
              checks.push(formatBrowserRuntimeCheck(effectiveConfig.browser, runtimeInspection));
            }
            checks.push(formatBrowserSecurityCheck(runtimeInspection));
          }
          continue;
        }

        runtimeInspection = await getRuntimeInspection();
        const comparableAgentEnv =
          runtimeInspection.status === "verified" && runtimeInspection.expectedEnv !== undefined
            ? runtimeInspection.expectedEnv
            : effectiveConfig !== undefined
              ? getAgentEnv(effectiveConfig, agent.skill.name)
              : getAgentEnvFromAgentsConfig(fullConfig, agent.skill.name);
        const runtimeReport = inspectAgentRuntimeEnvRequirements(
          envReport,
          comparableAgentEnv,
          runtimeInspection,
        );
        const summary = summarizeAgentRuntimeEnvReport(runtimeReport);
        checks.push({
          name: `Agent 环境变量 (${agent.skill.name})`,
          status: summary.status,
          message: summary.message,
          ...(summary.status === "ok"
            ? {}
            : {
                fix:
                  runtimeInspection.status === "unverified" &&
                  runtimeInspection.reason === "reply-authority-unavailable"
                    ? "检查 Roll 登录状态、回复授权权限及网络连接后重试"
                    : `在 \`roll.config.yaml\` 的 \`agents.env.${agent.skill.name}\` 或 shell 环境中配置缺失变量`,
              }),
        });

        if (agent.skill.name === "browser-use-agent") {
          if (effectiveConfig) {
            checks.push(formatBrowserRuntimeCheck(effectiveConfig.browser, runtimeInspection));
          }
          checks.push(formatBrowserSecurityCheck(runtimeInspection));
        }
      }
    }

    // 6.5 Secrets 文件与占位符解析（覆盖"chat 好的、定时任务坏的"场景）
    checks.push(buildSecretsAndPlaceholderCheck());

    // 6.6 Agent 启动命令在调度服务环境下的可达性
    checks.push(buildScheduledCommandCheck());

    // 7. Scheduler service
    checks.push(formatSchedulerServiceCheck(await probeSchedulerServiceForDoctor()));

    const hasFailure = checks.some((c) => c.status === "fail");
    const hasFailedFix = fixResults.some((fix) => fix.status === "failed");
    const hasWarning = checks.some((c) => c.status === "warn");
    const shouldPrintFixPlan = args["fix-plan"] === true || shouldFix;

    // 输出
    if (args.json) {
      const payload = shouldFix
        ? formatDoctorJsonOutput(checks, {
            fixPlan: shouldPrintFixPlan,
            fixes: fixResults,
          })
        : formatDoctorChecksForJsonOutput(checks, { fixPlan: shouldPrintFixPlan });
      console.log(JSON.stringify(payload, null, 2));
      if (hasFailure || hasFailedFix) {
        process.exitCode = 1;
      }
      return;
    }

    console.log("Roll Agent 系统诊断\n");
    for (const check of checks) {
      for (const line of formatDoctorCheckLines(check, { fixPlan: shouldPrintFixPlan })) {
        console.log(line);
      }
    }

    if (shouldFix) {
      console.log("\nFix 执行结果\n");
      if (fixResults.length === 0) {
        console.log("  ✓ 无可自动修复项");
      } else {
        for (const fix of fixResults) {
          for (const line of formatDoctorFixLines(fix)) {
            console.log(line);
          }
        }
      }
    }

    console.log(
      hasFailure || hasFailedFix
        ? "\n存在问题，请修复后重试。"
        : hasWarning
          ? "\n存在警告，可按 fix plan 处理。"
          : "\n系统状态正常。",
    );

    if (hasFailure || hasFailedFix) {
      process.exitCode = 1;
    }
  },
});

export function formatDoctorCheckLines(
  check: CheckResult,
  options: { readonly fixPlan: boolean },
): string[] {
  const icon = STATUS_ICONS[check.status];
  const lines = [`  ${icon} ${check.name}: ${check.message}`];
  if (options.fixPlan && check.fix) {
    lines.push(`      fix: ${check.fix}`);
  }
  return lines;
}

export function formatDoctorChecksForJsonOutput(
  checks: readonly CheckResult[],
  options: { readonly fixPlan: boolean },
): readonly CheckResult[] {
  if (options.fixPlan) {
    return checks;
  }

  return checks.map(({ fix: _fix, ...check }) => check);
}

export function formatDoctorJsonOutput(
  checks: readonly CheckResult[],
  options: {
    readonly fixPlan: boolean;
    readonly fixes: readonly DoctorFixResult[];
  },
): { readonly checks: readonly CheckResult[]; readonly fixes: readonly DoctorFixResult[] } {
  return {
    checks: formatDoctorChecksForJsonOutput(checks, { fixPlan: options.fixPlan }),
    fixes: options.fixes,
  };
}

export function formatDoctorFixLines(fix: DoctorFixResult): string[] {
  const icon = FIX_STATUS_ICONS[fix.status];
  return [`  ${icon} ${fix.name}: ${fix.message}`];
}

export function formatAgentUsageRecoveryCheck(
  inspection: AgentUsageStopRecoveryInspection,
): CheckResult | undefined {
  if (inspection.status === AGENT_USAGE_STOP_RECOVERY_STATUSES.NOT_NEEDED) return undefined;
  if (inspection.status === AGENT_USAGE_STOP_RECOVERY_STATUSES.RECOVERABLE) {
    const command = `roll agent stop ${inspection.agentName}`;
    return {
      name: `Agent usage lease (${inspection.agentName})`,
      status: "warn",
      message:
        `检测到 ${String(inspection.releases.length)} 个上次停止中断留下的租约；` +
        `可通过 \`${command}\` 交互确认恢复。`,
      fix: `运行 \`${command}\` 并确认恢复；` + `非交互环境运行 \`${command} --recover\`。`,
      details: {
        type: "agent-usage-stop-recovery",
        status: inspection.status,
        runtimePid: inspection.runtimePid,
        releases: inspection.releases,
        command,
      },
    };
  }
  return {
    name: `Agent usage lease (${inspection.agentName})`,
    status: "warn",
    message: `使用租约状态异常，无法安全自动恢复：${inspection.reason}`,
    fix: "关闭相关 Roll 进程后重新运行 `roll doctor --fix-plan`；不要手工强删无法验证的租约。",
    details: {
      type: "agent-usage-stop-recovery",
      status: inspection.status,
      releases: inspection.releases,
      reason: inspection.reason,
    },
  };
}

function applyConfigMigrationFix(inspection: ConfigInspectionNeedsMigration): DoctorFixResult {
  if (!inspection.report.canAutoMigrate) {
    return {
      name: "配置迁移",
      status: "skipped",
      message: "检测到需要人工处理的配置迁移项，未自动修改",
    };
  }

  try {
    const document = parseConfigDocument(inspection.raw, inspection.configPath);
    const migrationResult = applyKnownConfigMigrations(document);
    if (!migrationResult.ok) {
      return {
        name: "配置迁移",
        status: "skipped",
        message: `无法自动迁移：${formatMigrationIssues(migrationResult.issues)}`,
      };
    }

    if (!migrationResult.changed) {
      return {
        name: "配置迁移",
        status: "skipped",
        message: "配置文件已是最新格式",
      };
    }

    const saveResult = new ConfigApplicationService({
      configPath: inspection.configPath,
    }).saveStructured(
      decodeFromYaml(migrationResult.document),
      createConfigRevision(inspection.raw),
    );

    return {
      name: "配置迁移",
      status: "applied",
      message:
        saveResult.backupPath === undefined
          ? `已迁移 ${inspection.configPath}`
          : `已迁移 ${inspection.configPath}，备份 ${saveResult.backupPath}`,
    };
  } catch (err) {
    return {
      name: "配置迁移",
      status: "failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function createDataDirFix(dataDir: string): DoctorFixResult {
  try {
    mkdirSync(dataDir, { recursive: true });
    return {
      name: "Agent 数据目录",
      status: "applied",
      message: `已创建 ${dataDir}`,
    };
  } catch (err) {
    return {
      name: "Agent 数据目录",
      status: "failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function cleanupOrphanRuntimeMetadataFix(dataDir: string, agentName: string): DoctorFixResult {
  try {
    const cleaned = cleanupOrphanAgentRuntimeMetadata(dataDir, agentName);
    if (!cleaned) {
      return {
        name: `Agent runtime (${agentName})`,
        status: "skipped",
        message: "检测到活动 PID，跳过 runtime 元数据清理",
      };
    }

    return {
      name: `Agent runtime (${agentName})`,
      status: "applied",
      message: "已清理孤儿 runtime 元数据",
    };
  } catch (err) {
    return {
      name: `Agent runtime (${agentName})`,
      status: "failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function formatMigrationIssues(issues: readonly { readonly message: string }[]): string {
  return issues.map((issue) => issue.message).join("；");
}

function uniqueFixes(fixes: readonly string[]): string[] {
  return [...new Set(fixes)];
}

export interface SchedulerServiceCheckInput {
  readonly metadataStatus: SchedulerServiceStateInspection["status"];
  readonly metadataPhase?: SchedulerServiceStatePhase;
  readonly installed: boolean;
  readonly running: boolean;
  readonly binary?: SchedulerServiceBinaryReport;
  readonly error?: string;
}

const commandExtension = import.meta.url.endsWith(".ts") ? "ts" : "js";

async function probeSchedulerServiceForDoctor(): Promise<SchedulerServiceCheckInput> {
  try {
    const specifier = new URL(`./schedule-service-utils.${commandExtension}`, import.meta.url).href;
    const utils: typeof import("./schedule-service-utils.ts") = await import(specifier);
    return await utils.probeSchedulerService();
  } catch (error) {
    return {
      metadataStatus: "missing",
      installed: false,
      running: false,
      error: `无法加载 scheduler 模块：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function buildSecretsAndPlaceholderCheck(): CheckResult {
  const secretsPath = defaultSecretsEnvPath();
  const permission = inspectSecretsFilePermission(secretsPath);
  const secrets = readSecretsEnvVariables(secretsPath);
  // 配置不可用（audit 返回 undefined）时由"配置文件"检查项负责报告，这里只报 secrets 状态。
  const audit = auditScheduledServicePlaceholders({ secretsPath });
  return formatSecretsAndPlaceholderCheck({
    secretsPath,
    secretsExists: permission.exists,
    secretsIsPrivate: permission.isPrivate,
    ...(permission.error === undefined ? {} : { secretsPermissionError: permission.error }),
    secretsReadable: secrets.readable,
    secretsVariableCount: Object.keys(secrets.variables).length,
    unresolved: audit?.unresolved ?? [],
    placeholderTotal: audit?.placeholderTotal ?? 0,
  });
}

export interface SecretsPlaceholderCheckInput {
  readonly secretsPath: string;
  readonly secretsExists: boolean;
  readonly secretsIsPrivate: boolean | undefined;
  readonly secretsPermissionError?: string;
  readonly secretsReadable: boolean;
  readonly secretsVariableCount: number;
  readonly unresolved: ReadonlyArray<{ readonly name: string; readonly paths: readonly string[] }>;
  readonly placeholderTotal: number;
}

export function formatSecretsAndPlaceholderCheck(input: SecretsPlaceholderCheckInput): CheckResult {
  const name = "Secrets 与占位符解析";
  const problems: string[] = [];
  const fixes: string[] = [];

  if (input.secretsPermissionError !== undefined) {
    problems.push(`无法检查 ${input.secretsPath} 的文件权限：${input.secretsPermissionError}`);
    fixes.push(`确认父目录可访问且文件属主正确后重新运行 roll doctor`);
  }

  if (input.unresolved.length > 0) {
    const list = input.unresolved.map((item) => `\${${item.name}}`).join("、");
    problems.push(
      `${input.unresolved.length} 个占位符在调度服务（launchd/schtasks）环境下无法解析：${list}（调度服务不会加载你的 .zshrc）`,
    );
    fixes.push(
      `把对应值写入 \`${input.secretsPath}\`（chmod 600，每行 KEY=VALUE）；运行 \`roll doctor\` 可复查`,
    );
  }

  if (input.secretsExists && !input.secretsReadable) {
    problems.push(`${input.secretsPath} 存在但无法读取，其中的值不会参与占位符解析`);
    fixes.push(`确认文件属主与权限（chmod 600 ${input.secretsPath}）后重新运行 roll doctor`);
  }

  if (input.secretsExists && input.secretsIsPrivate === false) {
    problems.push(`${input.secretsPath} 权限过宽（非 600），其他用户可能读取密钥`);
    fixes.push(`运行 \`chmod 600 ${input.secretsPath}\` 收紧权限`);
  }

  if (problems.length > 0) {
    return {
      name,
      status: "warn",
      message: problems.join("；"),
      fix: fixes.join("；"),
      details: {
        type: "secrets-placeholder",
        unresolved: input.unresolved.map((item) => item.name),
        secretsExists: input.secretsExists,
        secretsIsPrivate: input.secretsIsPrivate,
      },
    };
  }

  if (input.placeholderTotal === 0) {
    return { name, status: "ok", message: "配置中未检测到环境变量占位符" };
  }
  return {
    name,
    status: "ok",
    message: `${input.placeholderTotal} 个占位符均可解析（secrets.env 提供 ${input.secretsVariableCount} 个值）`,
    details: { type: "secrets-placeholder", placeholderTotal: input.placeholderTotal },
  };
}

function buildScheduledCommandCheck(): CheckResult {
  try {
    const { config } = loadConfig();
    const store = new AgentStore(config.agents.dataDir);
    const stdioAgents = store
      .list()
      .flatMap((agent) =>
        agent.transport.type === "stdio"
          ? [{ name: agent.skill.name, command: agent.transport.command }]
          : [],
      );
    const baseline = buildScheduledServiceBaselineEnv();
    const environment = getExecutionEnvironment();
    const items = auditScheduledAgentCommands({
      agents: stdioAgents.map((agent) => ({
        ...agent,
        command: environment.resolveCommand(agent.command, [], baseline).command,
      })),
      baselinePath: baseline["PATH"] ?? "",
      execPath: environment.nodePath,
      schedulerEnv: config.scheduler.env,
      platform: process.platform,
    });
    return formatScheduledCommandCheck({ items });
  } catch {
    return {
      name: "定时任务 Agent 命令可达性",
      status: "ok",
      message: "跳过（配置或 Agent 注册表不可用，由对应检查项负责报告）",
    };
  }
}

export interface ScheduledCommandCheckInput {
  readonly items: readonly ScheduledCommandAuditItem[];
}

export function formatScheduledCommandCheck(input: ScheduledCommandCheckInput): CheckResult {
  const name = "定时任务 Agent 命令可达性";
  if (input.items.length === 0) {
    return { name, status: "ok", message: "无已注册的 stdio Agent，跳过检查" };
  }
  const unreachable = input.items.filter((item) => !item.reachable);
  if (unreachable.length === 0) {
    return {
      name,
      status: "ok",
      message: `${String(input.items.length)} 个 Agent 的启动命令在调度服务环境下均可找到`,
    };
  }
  const list = unreachable.map((item) => `${item.agentName}（${item.command}）`).join("、");
  return {
    name,
    status: "warn",
    message: `${String(unreachable.length)} 个 Agent 的启动命令在调度服务（launchd/schtasks）环境下找不到：${list}；定时任务运行时这些 Agent 将无法启动`,
    fix: "在 roll.config.yaml 的 scheduler.env 里声明 PATH 补上命令所在目录（调度服务不会加载交互 shell 的环境变量）",
    details: {
      type: "scheduled-command",
      unreachable: unreachable.map((item) => ({ agent: item.agentName, command: item.command })),
    },
  };
}

export function formatSchedulerServiceCheck(input: SchedulerServiceCheckInput): CheckResult {
  const name = "Scheduler service";
  if (input.metadataStatus === "invalid") {
    return {
      name,
      status: "fail",
      message: `service metadata 无法解析：${input.error ?? "unknown"}；修复前所有 scheduler 领取都会被阻塞（fail-closed）`,
      fix: "确认没有 scheduler daemon / exec 存活后运行 `roll schedule service uninstall` 清除无效 metadata，再 `roll schedule service install`",
      details: { type: "scheduler-service", metadata: "invalid" },
    };
  }
  if (input.error !== undefined) {
    return {
      name,
      status: "warn",
      message: `检查失败：${input.error}`,
      fix: "运行 `roll schedule service status` 查看详情",
    };
  }
  if (input.metadataPhase === "installing") {
    return {
      name,
      status: "warn",
      message: "service metadata 仍为 installing，安装或替换尚未完成，新触发会保持阻塞",
      fix: `处理 service status 报告的原因后运行 \`${SCHEDULER_SERVICE_RESTART_COMMAND}\` 继续恢复`,
      details: { type: "scheduler-service", phase: input.metadataPhase },
    };
  }
  if (!input.installed) {
    return input.metadataStatus === "missing"
      ? {
          name,
          status: "ok",
          message: "未安装（定时任务需要 `roll schedule service install` 才会随登录启动）",
        }
      : {
          name,
          status: "warn",
          message: `service metadata 为 ${input.metadataStatus}，但服务管理器里没有该服务`,
          fix: "运行 `roll schedule service install` 重装",
        };
  }
  const binary = input.binary;
  const details = {
    type: "scheduler-service",
    binary: binary?.status ?? SCHEDULER_SERVICE_BINARY_STATUSES.unknown,
    running: input.running,
  };
  if (binary?.status === SCHEDULER_SERVICE_BINARY_STATUSES.broken) {
    return {
      name,
      status: "fail",
      message: binary.reason ?? "服务定义指向的 node / roll 入口已不存在",
      fix: `运行 \`${SCHEDULER_SERVICE_RESTART_COMMAND}\` 用当前 node / roll 重装`,
      details,
    };
  }
  if (binary?.status === SCHEDULER_SERVICE_BINARY_STATUSES.outdated) {
    return {
      name,
      status: "warn",
      message: binary.reason ?? "服务定义与当前 roll 不一致",
      fix: `运行 \`${SCHEDULER_SERVICE_RESTART_COMMAND}\`（有定时任务运行时会拒绝，可等待或加 --force）`,
      details,
    };
  }
  if (binary === undefined || binary.status === SCHEDULER_SERVICE_BINARY_STATUSES.unknown) {
    return {
      name,
      status: "warn",
      message: binary?.reason ?? "service metadata 未记录安装时的 node / roll 入口",
      fix: `运行 \`${SCHEDULER_SERVICE_RESTART_COMMAND}\` 重装以记录并检测二进制`,
      details,
    };
  }
  if (!input.running) {
    return {
      name,
      status: "warn",
      message: `已安装（roll v${binary.current.rollVersion}）但 daemon 未运行`,
      fix: "运行 `roll schedule service status` 查看服务状态与日志",
      details,
    };
  }
  return {
    name,
    status: "ok",
    message: `已安装并运行（roll v${binary.recorded?.rollVersion ?? binary.current.rollVersion}）`,
    details,
  };
}

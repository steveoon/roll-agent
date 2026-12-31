import { defineCommand } from "citty";
import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  inspectConfigFile,
  loadAgentsConfig,
  loadConfig,
  loadInstallConfig,
  type ConfigInspectionResult,
} from "../../config/loader.ts";
import { DEFAULT_CONFIG } from "../../config/defaults.ts";
import { getAgentEnv } from "../../config/helpers.ts";
import {
  MANAGED_AGENT_RUNTIME_RETENTIONS,
  getAgentPid,
  readVerifiedManagedAgentRuntime,
  startAgent,
  stopAgentGracefully,
  waitForAgentReady,
  type AgentLifecycleLock,
  type ManagedAgentRuntimeRetention,
} from "../../registry/process-manager.ts";
import {
  acquireAgentUsageMaintenanceGuard,
  type AgentUsageMaintenanceGuard,
} from "../../registry/agent-usage-lease.ts";
import { resolveTransportWithDevSpawnSpec } from "../../registry/dev-spawn.ts";
import { AgentStore, readAgentStoreEntryCount } from "../../registry/store.ts";
import {
  acquireAgentRegistryLockAsync,
  type AgentRegistryLock,
} from "../../registry/agent-registry-lock.ts";
import { getInstallDirectoryBackupPath } from "../../registry/install-directory-backup.ts";
import {
  INSTALLED_PACKAGE_REPLACEMENT_COMMIT_KINDS,
  INSTALLED_PACKAGE_REPLACEMENT_FAILURE_STEPS,
  INSTALLED_PACKAGE_REPLACEMENT_RUNTIME_RECOVERY_KINDS,
} from "../../registry/installed-package-replacement.ts";
import {
  AgentUpdateNameChangedError,
  INSTALLED_PACKAGE_UPDATE_PHASES,
  discoverUpdatedAgent,
  updateInstalledPackage,
  type InstalledPackageUpdateEvent,
} from "../../registry/installed-package-update.ts";
import {
  inferAgentSourceType,
  readInstalledPackageManifest,
  resolveInstalledPackageRoot,
} from "../../registry/source.ts";
import { McpClientManager } from "../../mcp/client-manager.ts";
import { log } from "../utils/output.ts";
import { CliPipelineProgress, type PipelineStepSpec } from "../utils/cli-pipeline-progress.ts";
import { DISTRIBUTION_UPDATE_PHASES } from "../../execution-environment/distribution-progress.ts";
import {
  checkForUpdate,
  checkPublishedPackageUpdate,
  fetchCoreNodeMinimum,
  getCurrentVersion,
  isNewerVersion,
  isPinnedPublishedPackageSpec,
  type PublishedPackageUpdateInfo,
  type PublishedPackageUpdateStatus,
} from "../utils/update-checker.ts";
import {
  buildNpmRetryPolicy,
  detectInstallCommand,
  formatPackageManagerError,
  npmInstallNetworkArgs,
  runPackageManager,
  runPackageManagerWithRetry,
  type PackageManagerRunSpec,
} from "../utils/package-manager.ts";
import type { AgentSourceType, RegisteredAgent } from "../../types/agent.ts";
import type { RollConfig } from "../../config/schema.ts";
import { createBundledRollInvocation } from "../../companion-host/invocation.ts";
import {
  getExecutionEnvironment,
  withExecutionEnvironment,
  type ExecutionEnvironment,
} from "../../execution-environment/index.ts";
import {
  resolveSelfUpdateTarget,
  type SelfUpdateTarget,
} from "../../execution-environment/self-update.ts";
import {
  DistributionDownloadTimeoutError,
  DistributionDownloadNetworkError,
  DistributionUpdateInterruptedError,
  fetchDistributionManifest,
  prepareDistributionUpdate,
  type PreparedDistribution,
} from "../../execution-environment/distribution.ts";
import {
  formatDistributionDownloadProgress,
  formatDistributionDownloadTimeout,
  formatDistributionDownloadNetworkError,
} from "../utils/distribution-update-progress.ts";
import { acquireSchedulerAdmissionLockWithRetry } from "../../scheduler-host/scheduler-admission.ts";
import { DAEMON_LIVENESS, inspectDaemon } from "../../scheduler-host/daemon-record.ts";
import { createSchedulerPaths } from "../../scheduler-host/paths.ts";
import {
  inspectSchedulerServiceState,
  schedulerServiceStatePath,
  SCHEDULER_SERVICE_STATE_PHASES,
} from "../../scheduler-host/service-state.ts";
import {
  SCHEDULER_UPDATE_RECONCILE_OUTCOMES,
  reconcileSchedulerServiceAfterUpdate,
  type SchedulerServiceRestartRun,
} from "./update-scheduler-service.ts";

type InstallConfig = RollConfig["install"];

/** install 配置 → npm install 网络韧性参数。 */
function buildInstallNetworkArgs(install: InstallConfig): string[] {
  return npmInstallNetworkArgs({
    ...(install.registry ? { registry: install.registry } : {}),
    fetchRetries: install.fetchRetries,
    preferOffline: install.preferOffline,
  });
}

/** install 配置 → 版本检查（npm view）的查询选项。 */
function buildVersionQueryOptions(install: InstallConfig): {
  forceRefresh: true;
  fetchRetries: number;
  registry?: string;
} {
  return {
    forceRefresh: true,
    fetchRetries: install.fetchRetries,
    ...(install.registry ? { registry: install.registry } : {}),
  };
}

function isUnreadableConfigInspection(inspection: ConfigInspectionResult): boolean {
  if (inspection.status !== "invalid") {
    return false;
  }
  return (
    inspection.error.message.startsWith("Invalid YAML syntax") ||
    inspection.error.message.includes("(expected YAML object)")
  );
}

function loadStrictAgentStore(
  dataDir: string,
  registryLock?: AgentRegistryLock,
): { readonly store: AgentStore; readonly agents: readonly RegisteredAgent[] } {
  const store = new AgentStore(dataDir, {
    ...(registryLock ? { registryLock } : {}),
  });
  const agents = store.list();
  const storedEntryCount = readAgentStoreEntryCount(dataDir);
  if (agents.length !== storedEntryCount) {
    throw new Error(
      `Agent 注册表包含 ${String(storedEntryCount - agents.length)} 条无法解析的记录`,
    );
  }
  return { store, agents };
}

const execFileAsync = promisify(execFile);

export { inferAgentSourceType as inferSourceType } from "../../registry/source.ts";
export { detectInstallCommand } from "../utils/package-manager.ts";
export { discoverUpdatedAgent } from "../../registry/installed-package-update.ts";

function logConfigInspectionNotice(
  inspection: ConfigInspectionResult,
  mode: "check" | "pre-update" | "post-update",
): void {
  switch (inspection.status) {
    case "needs-migration": {
      const title = mode === "post-update" ? "升级后需要迁移本地配置" : "检测到本地配置需要迁移";
      log.warn(`${title}: ${inspection.configPath}`);
      for (const issue of inspection.report.issues) {
        log.warn(`  - ${issue.message}`);
      }
      if (inspection.report.canAutoMigrate) {
        log.info("建议命令: roll config migrate");
      }
      break;
    }
    case "invalid": {
      log.warn(`本地配置存在问题: ${inspection.configPath ?? "(unknown path)"}`);
      log.warn(`  - ${inspection.error.message}`);
      if (mode === "post-update") {
        log.info("请修复配置文件后再继续使用相关命令。");
      }
      break;
    }
    default:
      break;
  }
}

interface AgentCheckSummary {
  readonly name: string;
  readonly sourceType: AgentSourceType;
  readonly icon: string;
  readonly action: string;
}

function getInstalledPackageCheckIcon(status: PublishedPackageUpdateStatus): string {
  switch (status) {
    case "up-to-date":
      return "✅";
    case "update-available":
      return "⬆";
    case "pinned-behind":
      return "📌";
    case "unsupported-spec":
      return "?";
    case "unknown":
      return "?";
  }
}

function formatInstalledPackageCheckAction(
  info: PublishedPackageUpdateInfo,
  packageSpec: string,
): string {
  switch (info.status) {
    case "up-to-date":
      return info.currentVersion ? `已是最新版本 (v${info.currentVersion})` : "已是最新版本";
    case "update-available":
      if (info.currentVersion && info.latestVersion) {
        return `可更新 v${info.currentVersion} → v${info.latestVersion}`;
      }
      return "检测到可用更新";
    case "pinned-behind":
      if (info.currentVersion && info.latestVersion) {
        return `固定版本 v${info.currentVersion}；latest=v${info.latestVersion}`;
      }
      return "固定版本，需手动调整 package spec";
    case "unsupported-spec":
      return `不支持检查此 package spec: ${packageSpec}`;
    case "unknown":
      if (info.currentVersion) {
        return `无法检查最新版本 (current=v${info.currentVersion})`;
      }
      return "无法检查最新版本";
  }
}

function hydrateInstalledPackageAgent(agent: RegisteredAgent, store?: AgentStore): RegisteredAgent {
  if (agent.source?.type !== "installed-package") {
    return agent;
  }

  const packageRoot = resolveInstalledPackageRoot(
    agent.source.installDir,
    agent.source.packageName,
  );
  const manifest = readInstalledPackageManifest(packageRoot);
  if (!manifest) {
    return agent;
  }

  const nextSource = {
    ...agent.source,
    ...(manifest.name ? { packageName: manifest.name } : {}),
    ...(manifest.version ? { installedVersion: manifest.version } : {}),
  };
  const sourceChanged =
    nextSource.packageName !== agent.source.packageName ||
    nextSource.installedVersion !== agent.source.installedVersion;
  const installPathChanged = packageRoot !== agent.installPath;

  if (!sourceChanged && !installPathChanged) {
    return agent;
  }

  const nextAgent: RegisteredAgent = {
    ...agent,
    installPath: packageRoot,
    source: nextSource,
  };
  if (store) {
    store.replace(agent.skill.name, nextAgent);
  }
  return nextAgent;
}

function getInstalledPackageUpdateSpec(agent: RegisteredAgent): string | undefined {
  if (agent.source?.type !== "installed-package") {
    return undefined;
  }

  const { packageName, packageSpec } = agent.source;

  // Floating npm specs can reuse an old saved dependency range inside --prefix, e.g. ^0.15.0.
  // The update checker compares floating registry specs against latest, so install latest explicitly.
  if (
    packageSpec === packageName ||
    (packageSpec.startsWith(`${packageName}@`) &&
      !isPinnedPublishedPackageSpec(packageName, packageSpec))
  ) {
    return `${packageName}@latest`;
  }

  return packageSpec;
}

const DISTRIBUTION_PHASE_LABELS = {
  [DISTRIBUTION_UPDATE_PHASES.verify]: "校验发行包",
  [DISTRIBUTION_UPDATE_PHASES.extract]: "解压发行包",
  [DISTRIBUTION_UPDATE_PHASES.check]: "验证启动",
} as const;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        const current = nextIndex;
        nextIndex += 1;
        if (current >= items.length) break;
        results[current] = await worker(items[current]!, current);
      }
    }),
  );
  return results;
}

/** 更新 roll-core 自身 */
async function updateSelf(
  latest: string,
  dryRun: boolean,
  install: InstallConfig,
  target: Extract<SelfUpdateTarget, { channel: "npm" }>,
  onProgress?: (detail: string) => void,
): Promise<{ readonly updated: boolean; readonly error?: string }> {
  const current = getCurrentVersion();
  if (current === latest) {
    return { updated: false };
  }

  if (dryRun) {
    onProgress?.("[dry-run] 跳过实际更新");
    return { updated: true };
  }

  onProgress?.(`npm install @roll-agent/core@${latest}…`);
  const installSpec: PackageManagerRunSpec = {
    command: "npm",
    args: [
      "install",
      "-g",
      "--prefix",
      target.prefix,
      `@roll-agent/core@${latest}`,
      ...buildInstallNetworkArgs(install),
    ],
  };
  try {
    await runPackageManagerWithRetry(
      installSpec,
      { timeout: install.networkTimeoutMs },
      {
        ...buildNpmRetryPolicy(install.fetchRetries),
        onRetry: ({ attempt, delayMs }) => {
          onProgress?.(
            `遇到网络问题，${String(Math.round(delayMs / 1000))}s 后重试（第 ${String(attempt + 1)} 次）…`,
          );
        },
      },
    );
    return { updated: true };
  } catch (err) {
    return { updated: false, error: formatPackageManagerError(installSpec, err) };
  }
}

/** 更新 git 来源的 Agent */
async function updateGitAgent(
  agent: RegisteredAgent,
  onProgress?: (detail: string) => void,
  onWarn?: (message: string) => void,
): Promise<{ readonly ok: boolean; readonly error?: string }> {
  onProgress?.("git pull…");
  try {
    await execFileAsync("git", ["pull"], { cwd: agent.installPath, timeout: 30_000 });

    // 重新安装依赖
    const packageJsonPath = resolve(agent.installPath, "package.json");
    if (existsSync(packageJsonPath)) {
      const installCommand = detectInstallCommand(agent.installPath);
      if (!installCommand) {
        onWarn?.(`${agent.skill.name} 未检测到 packageManager 或 lockfile，跳过依赖安装。`);
      } else {
        onProgress?.(`安装依赖 (${installCommand.command} ${installCommand.args.join(" ")})…`);
        try {
          await runPackageManager(installCommand, {
            cwd: agent.installPath,
            timeout: 60_000,
          });
        } catch (err) {
          return { ok: false, error: formatPackageManagerError(installCommand, err) };
        }
      }
    }

    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 刷新远程 Agent 的 MCP 元数据 */
async function refreshRemoteAgent(
  agent: RegisteredAgent,
  onProgress?: (detail: string) => void,
): Promise<{ readonly ok: boolean; readonly toolCount?: number; readonly error?: string }> {
  onProgress?.("刷新 MCP tools/list…");
  const manager = new McpClientManager();
  try {
    const transport = resolveTransportWithDevSpawnSpec(agent);
    const client = await manager.connect(agent.skill.name, transport, agent.installPath);
    const { tools } = await client.listTools();
    return { ok: true, toolCount: tools.length };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    await manager.disconnectAll();
  }
}

interface UpdateManagedRuntimeBaseline {
  readonly agent: RegisteredAgent;
  readonly guard: AgentUsageMaintenanceGuard;
  readonly retention: ManagedAgentRuntimeRetention;
}

async function acquireUpdateMaintenanceGuards(
  agents: readonly RegisteredAgent[],
  dataDir: string,
): Promise<readonly AgentUsageMaintenanceGuard[]> {
  const guards: AgentUsageMaintenanceGuard[] = [];
  try {
    for (const agent of [...agents].sort((left, right) =>
      left.skill.name.localeCompare(right.skill.name),
    )) {
      const guard = await acquireAgentUsageMaintenanceGuard(agent, dataDir);
      if (guard !== undefined) guards.push(guard);
    }
    return guards;
  } catch (error) {
    for (const guard of guards.reverse()) guard.release();
    throw error;
  }
}

async function stopManagedAgentsForUpdate(
  agents: readonly RegisteredAgent[],
  guards: readonly AgentUsageMaintenanceGuard[],
  dataDir: string,
  onProgress?: (agentName: string) => void,
): Promise<ReadonlyMap<string, UpdateManagedRuntimeBaseline>> {
  const agentByName = new Map(agents.map((agent) => [agent.skill.name, agent]));
  const baselines = new Map<string, UpdateManagedRuntimeBaseline>();
  try {
    for (const guard of guards) {
      const runtime = guard.runtime;
      if (runtime === undefined) continue;
      const agent = agentByName.get(guard.agentName);
      if (agent === undefined) continue;

      onProgress?.(guard.agentName);
      baselines.set(guard.agentName, {
        agent,
        guard,
        retention: runtime.retention,
      });
      const stopped = await stopAgentGracefully(dataDir, guard.agentName, {
        expectedIdentity: runtime.identity,
        lifecycleLock: guard.lifecycleLock,
      });
      if (!stopped) {
        throw new Error(`Agent "${guard.agentName}" 在更新前已发生运行时变化，拒绝继续更新。`);
      }
    }
  } catch (error) {
    const recoveryErrors: unknown[] = [];
    for (const baseline of baselines.values()) {
      if (baseline.retention !== MANAGED_AGENT_RUNTIME_RETENTIONS.persistent) continue;
      try {
        if (readVerifiedManagedAgentRuntime(dataDir, baseline.agent.skill.name) !== undefined) {
          continue;
        }
        await startManagedAgentAndWait(baseline.agent, dataDir, baseline.guard);
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError);
      }
    }
    if (recoveryErrors.length > 0) {
      throw new AggregateError(
        [error, ...recoveryErrors],
        "更新前停止 Agent 失败，且部分 persistent Agent 未能恢复。",
      );
    }
    throw error;
  }
  return baselines;
}

function releaseUpdateMaintenanceGuards(guards: readonly AgentUsageMaintenanceGuard[]): void {
  for (const guard of [...guards].reverse()) guard.release();
}

async function restorePersistentManagedAgents(
  baselines: ReadonlyMap<string, UpdateManagedRuntimeBaseline>,
  store: AgentStore,
  dataDir: string,
  warn: (message: string) => void = log.warn,
  onProgress?: (agentName: string) => void,
): Promise<number> {
  let failures = 0;
  for (const baseline of baselines.values()) {
    if (baseline.retention !== MANAGED_AGENT_RUNTIME_RETENTIONS.persistent) {
      continue;
    }
    onProgress?.(baseline.agent.skill.name);
    try {
      if (readVerifiedManagedAgentRuntime(dataDir, baseline.agent.skill.name) !== undefined) {
        store.updateStatus(baseline.agent.skill.name, "online");
        continue;
      }
    } catch (error) {
      warn(
        `${baseline.agent.skill.name} 恢复前发现不可验证 runtime：${error instanceof Error ? error.message : String(error)}`,
      );
      failures += 1;
      continue;
    }

    const currentAgent = store.findByName(baseline.agent.skill.name) ?? baseline.agent;
    if (currentAgent.runtime.ownership !== "core-managed") {
      warn(`${baseline.agent.skill.name} 更新后不再是 core-managed，未恢复旧常驻进程。`);
      continue;
    }
    try {
      await startManagedAgentAndWait(currentAgent, dataDir, baseline.guard);
      store.updateStatus(currentAgent.skill.name, "online");
    } catch (error) {
      store.updateStatus(currentAgent.skill.name, "error");
      warn(
        `${currentAgent.skill.name} 更新失败后的常驻恢复也失败：${error instanceof Error ? error.message : String(error)}`,
      );
      failures += 1;
    }
  }
  return failures;
}

/** Called under scheduler admission: existing work must settle before any Agent is stopped. */
async function assertInstallerSchedulerIdle(config: RollConfig): Promise<void> {
  const inspection = inspectSchedulerServiceState(schedulerServiceStatePath());
  if (inspection.status === "invalid") {
    throw new Error(`无法验证 scheduler service metadata，拒绝激活：${inspection.error}`);
  }
  if (
    inspection.status === "valid" &&
    inspection.state.phase !== SCHEDULER_SERVICE_STATE_PHASES.installed
  ) {
    throw new Error("scheduler service 正在安装或恢复，拒绝激活 Roll 新版本。");
  }
  const installedDataDir = inspection.status === "valid" ? inspection.state.dataDir : undefined;
  const dataDirs = new Set([
    resolve(config.scheduler.dataDir),
    ...(installedDataDir === undefined ? [] : [resolve(installedDataDir)]),
  ]);
  for (const dataDir of dataDirs) {
    const paths = createSchedulerPaths(dataDir);
    const daemon = inspectDaemon(paths.daemonRecordPath);
    if (
      (existsSync(paths.daemonRecordPath) && daemon.record === undefined) ||
      daemon.liveness === DAEMON_LIVENESS.unverifiable
    ) {
      throw new Error("无法验证 scheduler daemon 身份，拒绝激活 Roll 新版本。");
    }
    if (!existsSync(resolve(dataDir, "schedules.db"))) {
      if (dataDir === installedDataDir || daemon.liveness === DAEMON_LIVENESS.running) {
        throw new Error("scheduler service/daemon 的任务账本缺失，拒绝激活 Roll 新版本。");
      }
      continue;
    }
    const runtime = await import("@roll-agent/runtime");
    if (runtime.readScheduleLedger(dataDir).status === "migration-required") {
      throw new Error("scheduler 任务账本需要迁移，安装器不会迁移用户数据库，拒绝激活。");
    }
    const utils = await loadScheduleServiceUtils();
    const blockers = await utils.listSchedulerServiceBlockerIds(dataDir);
    if (blockers.length > 0) {
      throw new Error(
        `scheduler 仍有 ${blockers.length} 个活跃或尚未确认结束的任务，拒绝激活：${utils.describeSchedulerServiceBlockers(blockers)}`,
      );
    }
  }
}

/**
 * Activate an already verified installer payload without updating any Agent package. The caller
 * owns the distribution lock and disposal; this boundary owns runtime admission and recovery.
 */
export async function activateInstallerDistribution(
  current: ExecutionEnvironment,
  prepared: PreparedDistribution,
): Promise<{ readonly environment: ExecutionEnvironment; readonly warnings: readonly string[] }> {
  const warnings: string[] = [];
  const warn = (message: string): void => {
    warnings.push(message);
  };
  let environment = current;
  await withExecutionEnvironment(current, async () => {
    // Unlike the interactive updater's explicit skip mode, an installer must never activate
    // while an unreadable configuration could conceal an Agent data directory or ownership.
    const { config } = loadConfig();
    const { agentsConfig } = loadAgentsConfig();
    let admission: AgentLifecycleLock | undefined;
    let registry: AgentRegistryLock | undefined;
    let guards: readonly AgentUsageMaintenanceGuard[] = [];
    let baselines: ReadonlyMap<string, UpdateManagedRuntimeBaseline> = new Map();
    let failure: unknown;
    let failed = false;
    const releaseErrors: unknown[] = [];
    try {
      admission = await acquireSchedulerAdmissionLockWithRetry();
      await assertInstallerSchedulerIdle(config);
      registry = await acquireAgentRegistryLockAsync(agentsConfig.dataDir);
      const loaded = loadStrictAgentStore(agentsConfig.dataDir, registry);
      const store = loaded.store;
      const agents = loaded.agents.map((agent) =>
        inferAgentSourceType(agent) === "installed-package"
          ? hydrateInstalledPackageAgent(agent)
          : agent,
      );
      guards = await acquireUpdateMaintenanceGuards(agents, agentsConfig.dataDir);
      baselines = await stopManagedAgentsForUpdate(agents, guards, agentsConfig.dataDir);
      try {
        environment = await prepared.activate();
      } catch (error) {
        const failures = await restorePersistentManagedAgents(
          baselines,
          store,
          agentsConfig.dataDir,
          warn,
        );
        if (failures > 0) {
          throw new AggregateError(
            [error],
            `激活失败，且 ${failures} 个常驻 Agent 未能恢复：${warnings.join("；")}`,
          );
        }
        throw error;
      }
      // The old process.execPath must not choose the interpreter for restored runtimes.
      await withExecutionEnvironment(environment, async () => {
        try {
          const failures = await restorePersistentManagedAgents(
            baselines,
            store,
            agentsConfig.dataDir,
            warn,
          );
          if (failures > 0) warn(`${failures} 个常驻 Agent 恢复失败；Roll 新版本已激活。`);
        } catch (error) {
          warn(
            `Roll 新版本已激活，但常驻 Agent 恢复失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      });
    } catch (error) {
      failed = true;
      failure = error;
    } finally {
      for (const lock of [...guards].reverse()) {
        try {
          lock.release();
        } catch (error) {
          releaseErrors.push(error);
        }
      }
      for (const lock of [registry, admission]) {
        try {
          lock?.release();
        } catch (error) {
          releaseErrors.push(error);
        }
      }
    }
    if (failed) {
      if (releaseErrors.length > 0) {
        throw new AggregateError([failure, ...releaseErrors], "安装失败，且部分维护锁未能释放");
      }
      throw failure;
    }
    if (releaseErrors.length > 0) {
      warn("Roll 新版本已激活，但部分维护锁未能释放；请检查 Agent 和 scheduler 状态。");
    }
  });
  try {
    await withExecutionEnvironment(environment, async () => {
      if (process.platform !== "darwin" && process.platform !== "win32") return;
      const result = await reconcileSchedulerServiceAfterUpdate(
        runSchedulerServiceRestartInFreshProcess,
      );
      if (result.outcome === SCHEDULER_UPDATE_RECONCILE_OUTCOMES.deferred) {
        warn(`roll schedule daemon 用户服务仍在运行旧版本：${result.reason}`);
      } else if (result.outcome === SCHEDULER_UPDATE_RECONCILE_OUTCOMES.failed) {
        warn(`roll schedule daemon 用户服务自动重启失败：${result.error}`);
      }
      await reportCompanionServiceAfterUpdate(warn);
    });
  } catch (error) {
    warn(
      `Roll 新版本已激活，但后台服务协调失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { environment, warnings };
}

export default defineCommand({
  meta: { description: "检查并更新 roll 及已注册 Agent" },
  args: {
    check: {
      type: "boolean",
      description: "仅检查 roll/Agent 可用更新，不执行安装或刷新",
      default: false,
    },
    "skip-browser-setup": {
      type: "boolean",
      description: "跳过 Playwright 浏览器运行时安装/校验",
      default: false,
    },
  },
  async run({ args }) {
    const isCheckOnly = args.check;
    let executionEnvironment = getExecutionEnvironment();
    const selfUpdateTarget = await resolveSelfUpdateTarget(executionEnvironment);
    const configInspection = inspectConfigFile();

    let installConfig: InstallConfig;
    try {
      installConfig = loadInstallConfig().installConfig;
    } catch (error) {
      if (isUnreadableConfigInspection(configInspection)) {
        installConfig = DEFAULT_CONFIG.install;
        log.warn(
          `无法读取 install 配置，使用默认值：${error instanceof Error ? error.message : String(error)}`,
        );
      } else {
        log.error(
          `install 配置无效，已停止更新：${error instanceof Error ? error.message : String(error)}`,
        );
        process.exitCode = 1;
        return;
      }
    }
    if (installConfig.registry) {
      log.info(`使用 npm registry: ${installConfig.registry}（roll.config.yaml install.registry）`);
    }
    const versionQuery = buildVersionQueryOptions(installConfig);

    // === 1 & 2. 检查 roll-core 与已注册 Agent（带可视化进度看板） ===
    let agentsConfig: ReturnType<typeof loadAgentsConfig>["agentsConfig"] | undefined;
    let store: AgentStore | undefined;
    let agents: readonly RegisteredAgent[] = [];
    let agentsConfigError: string | undefined;

    try {
      agentsConfig = loadAgentsConfig().agentsConfig;
      ({ store, agents } = loadStrictAgentStore(agentsConfig.dataDir));
    } catch (err) {
      agentsConfig = undefined;
      store = undefined;
      agents = [];
      agentsConfigError = err instanceof Error ? err.message : String(err);
    }

    agents = agents.map((agent) =>
      inferAgentSourceType(agent) === "installed-package"
        ? hydrateInstalledPackageAgent(agent)
        : agent,
    );

    const checkSteps: PipelineStepSpec[] = [{ id: "check-core", label: "检查 roll 本体版本" }];
    if (agents.length > 0) {
      checkSteps.push({ id: "check-agents", label: `检查已注册 Agent (${String(agents.length)})` });
    }
    const checkPipeline = new CliPipelineProgress(
      { title: isCheckOnly ? "Roll 更新检查" : "Roll 更新准备" },
      checkSteps,
    );
    checkPipeline.start();

    let info: Awaited<ReturnType<typeof checkForUpdate>>;
    let nodeWarning: string | undefined;
    let agentSummary: AgentCheckSummary[] = [];
    try {
      checkPipeline.startStep("check-core", {
        detail: `当前 v${getCurrentVersion()}`,
        logLine: "检查 roll 更新...",
      });
      info = await checkForUpdate(versionQuery);
      if (selfUpdateTarget.channel === "npm" && info.hasUpdate) {
        const minimum = await fetchCoreNodeMinimum(info.latest, versionQuery);
        if (!minimum) {
          nodeWarning = `无法确认 Roll v${info.latest} 的 Node.js 版本要求，请稍后重试。`;
        } else if (isNewerVersion(minimum, process.versions.node)) {
          const installer =
            process.platform === "win32"
              ? "irm https://roll.duliday.com/install.ps1 | iex"
              : "curl -fsSL https://roll.duliday.com/install.sh | sh";
          nodeWarning = [
            "当前 Node.js 版本不满足升级要求。",
            `  当前版本  ${process.version}`,
            `  最低要求  v${minimum}`,
            "",
            "  推荐使用官方独立发行包（无需预装 Node.js）：",
            `  ${installer}`,
            `  或将 Node.js 升级至 v${minimum} 或更高版本后重试。`,
          ].join("\n");
        }
      }

      if (selfUpdateTarget.channel === "unmanaged") {
        checkPipeline.skipStep("check-core", selfUpdateTarget.reason, selfUpdateTarget.reason);
      } else if (info.unavailable) {
        checkPipeline.skipStep(
          "check-core",
          "暂时无法检查，本体更新已跳过",
          "暂时无法检查 roll 更新，本体更新已跳过；当前版本继续可用。",
        );
      } else if (nodeWarning) {
        const versions = `v${info.current} → v${info.latest}`;
        checkPipeline.skipStep("check-core", versions, `发现新版本 ${versions}`);
      } else if (info.hasUpdate) {
        checkPipeline.succeedStep(
          "check-core",
          `v${info.current} → v${info.latest}`,
          `roll 有新版本: v${info.current} → v${info.latest}`,
        );
      } else {
        checkPipeline.succeedStep(
          "check-core",
          `已是最新 (v${info.current})`,
          `roll 已是最新版本 (v${info.current})`,
        );
      }

      if (agents.length > 0) {
        checkPipeline.startStep("check-agents", {
          ratio: 0,
          detail: `0/${String(agents.length)}`,
        });
        let checkedCount = 0;
        agentSummary = await mapWithConcurrency(agents, 4, async (agent) => {
          const sourceType = inferAgentSourceType(agent);
          let summary: AgentCheckSummary;
          switch (sourceType) {
            case "git":
              summary = {
                name: agent.skill.name,
                sourceType,
                icon: "~",
                action: "可执行 git pull + 重新安装依赖",
              };
              break;
            case "installed-package": {
              if (agent.source?.type !== "installed-package") {
                summary = {
                  name: agent.skill.name,
                  sourceType,
                  icon: "?",
                  action: "无法检查已安装包版本",
                };
                break;
              }
              const pkgInfo = await checkPublishedPackageUpdate(
                {
                  packageName: agent.source.packageName,
                  packageSpec: agent.source.packageSpec,
                  ...(agent.source.installedVersion
                    ? { currentVersion: agent.source.installedVersion }
                    : {}),
                },
                versionQuery,
              );
              summary = {
                name: agent.skill.name,
                sourceType,
                icon: getInstalledPackageCheckIcon(pkgInfo.status),
                action: formatInstalledPackageCheckAction(pkgInfo, agent.source.packageSpec),
              };
              break;
            }
            case "remote-manifest":
              summary = {
                name: agent.skill.name,
                sourceType,
                icon: "~",
                action: "可刷新本地 manifest + MCP 元数据",
              };
              break;
            case "local-path":
              summary = {
                name: agent.skill.name,
                sourceType,
                icon: "⏭",
                action: "刷新本地 SKILL/manifest",
              };
              break;
          }
          checkedCount += 1;
          checkPipeline.updateStep("check-agents", {
            ratio: checkedCount / agents.length,
            detail: `${String(checkedCount)}/${String(agents.length)} · ${agent.skill.name}`,
          });
          return summary;
        });
        checkPipeline.succeedStep("check-agents", `${String(agents.length)} 个已检查`, "");
      }
    } finally {
      checkPipeline.finish();
    }

    if (nodeWarning) {
      log.warn(nodeWarning);
      if (!isCheckOnly) log.info("已跳过 Roll 本体升级，当前版本仍可正常使用。");
    }
    if (agentsConfigError !== undefined) {
      log.warn(`无法读取 Agent 配置，跳过已注册 Agent 检查：${agentsConfigError}`);
    }
    if (isCheckOnly) {
      await reportSchedulerServiceBinaryDrift();
    }

    if (agents.length > 0) {
      console.error("");
      log.info(`已注册 Agent (${agents.length}):`);
      for (const s of agentSummary) {
        log.info(`  ${s.icon} ${s.name} [${s.sourceType}] — ${s.action}`);
      }
    } else if (agentsConfig) {
      log.info("无已注册 Agent");
    }

    if (configInspection.status === "needs-migration" || configInspection.status === "invalid") {
      log.info("");
      logConfigInspectionNotice(configInspection, isCheckOnly ? "check" : "pre-update");
    }

    // Nothing to maintain when the only pending operation was a blocked self-update.
    if (isCheckOnly || (nodeWarning && agents.length === 0)) return;

    // === 3. 执行更新（分步看板，消除所有静默等待） ===
    log.info("");
    const needsStandaloneDownload = selfUpdateTarget.channel === "standalone" && info.hasUpdate;
    const needsCoreUpdate =
      info.hasUpdate && !nodeWarning && selfUpdateTarget.channel !== "unmanaged";
    const mayReconcileScheduler =
      needsCoreUpdate && (process.platform === "darwin" || process.platform === "win32");

    const updateSteps: PipelineStepSpec[] = [];
    if (needsStandaloneDownload) {
      updateSteps.push({
        id: "download-dist",
        label: `下载并验证 Roll v${info.latest}`,
      });
    }
    updateSteps.push({ id: "maintenance", label: "准备维护并停止运行中 Agent" });
    if (needsCoreUpdate) {
      updateSteps.push({ id: "update-core", label: `更新 roll 本体 → v${info.latest}` });
    }
    for (let i = 0; i < agents.length; i += 1) {
      const agent = agents[i]!;
      updateSteps.push({
        id: `agent:${agent.skill.name}`,
        label: `[${String(i + 1)}/${String(agents.length)}] 更新 ${agent.skill.name}`,
      });
    }
    if (agents.length > 0) {
      updateSteps.push({ id: "restore-agents", label: "恢复常驻 Agent" });
    }
    if (mayReconcileScheduler) {
      updateSteps.push({ id: "reconcile-scheduler", label: "协调并重启后台调度服务" });
    }

    const updatePipeline = new CliPipelineProgress({ title: "Roll 更新执行" }, updateSteps);
    updatePipeline.start();

    let preparedDistribution: PreparedDistribution | undefined;
    if (needsStandaloneDownload) {
      updatePipeline.startStep("download-dist", {
        detail: `获取 Roll v${info.latest} 发行信息…`,
        logLine: `获取 Roll v${info.latest} 发行信息...`,
      });
      try {
        const manifest = await fetchDistributionManifest({
          version: info.latest,
        });
        preparedDistribution = await prepareDistributionUpdate(executionEnvironment, manifest, {
          timeoutMs: installConfig.distributionDownloadTimeoutMs,
          onEvent: (event) => {
            if (event.phase === DISTRIBUTION_UPDATE_PHASES.download) {
              const { downloadedBytes, totalBytes } = event.progress;
              const ratio = totalBytes > 0 ? Math.min(1, downloadedBytes / totalBytes) : 0;
              const formatted = formatDistributionDownloadProgress(info.latest, event.progress);
              const compactDetail = formatted.replace(`下载 Roll v${info.latest}：`, "");
              updatePipeline.updateStep("download-dist", {
                ratio,
                detail: compactDetail,
                logLine: formatted,
              });
            } else {
              const phaseText = `${DISTRIBUTION_PHASE_LABELS[event.phase]} Roll v${info.latest}...`;
              updatePipeline.updateStep("download-dist", {
                ratio: undefined,
                detail: phaseText,
                logLine: phaseText,
              });
            }
          },
        });
        updatePipeline.succeedStep(
          "download-dist",
          `Roll v${info.latest} 已验证`,
          `Roll v${info.latest} 已验证，准备进入更新维护阶段`,
        );
      } catch (error) {
        updatePipeline.failStep(
          "download-dist",
          "独立发行包下载或验证失败",
          "独立发行包下载或验证失败，当前版本与 Agent 保持原状",
        );
        updatePipeline.finish();
        log.error(
          error instanceof DistributionDownloadTimeoutError
            ? formatDistributionDownloadTimeout(error)
            : error instanceof DistributionDownloadNetworkError
              ? formatDistributionDownloadNetworkError(error)
              : error instanceof Error
                ? error.message
                : String(error),
        );
        process.exitCode = error instanceof DistributionUpdateInterruptedError ? error.exitCode : 1;
        return;
      }
    }

    let registryLock: AgentRegistryLock | undefined;
    let maintenanceGuards: readonly AgentUsageMaintenanceGuard[] = [];
    let managedRuntimeBaselines = new Map<string, UpdateManagedRuntimeBaseline>();
    let schedulerAdmissionLock: AgentLifecycleLock | undefined;
    updatePipeline.startStep("maintenance", {
      detail: "暂停 scheduler 领取新任务…",
      logLine: "准备更新维护（暂停 scheduler 并检查运行中 Agent）...",
    });
    try {
      schedulerAdmissionLock = await acquireSchedulerAdmissionLockWithRetry();
    } catch (error) {
      await preparedDistribution?.dispose();
      updatePipeline.failStep("maintenance", "无法暂停 scheduler 领取新任务");
      updatePipeline.finish();
      log.error(
        `更新前无法暂停 scheduler 领取新任务，尚未修改软件包：${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = 1;
      return;
    }
    if (agentsConfig !== undefined && store !== undefined) {
      try {
        updatePipeline.updateStep("maintenance", { detail: "获取 Agent 注册表与使用状态锁…" });
        registryLock = await acquireAgentRegistryLockAsync(agentsConfig.dataDir);
        ({ store, agents } = loadStrictAgentStore(agentsConfig.dataDir, registryLock));
        agents = agents.map((agent) =>
          inferAgentSourceType(agent) === "installed-package"
            ? hydrateInstalledPackageAgent(agent)
            : agent,
        );
        maintenanceGuards = await acquireUpdateMaintenanceGuards(agents, agentsConfig.dataDir);
        managedRuntimeBaselines = new Map(
          await stopManagedAgentsForUpdate(
            agents,
            maintenanceGuards,
            agentsConfig.dataDir,
            (agentName) => {
              updatePipeline.updateStep("maintenance", { detail: `优雅停止 ${agentName}…` });
            },
          ),
        );
      } catch (error) {
        await preparedDistribution?.dispose();
        releaseUpdateMaintenanceGuards(maintenanceGuards);
        registryLock?.release();
        schedulerAdmissionLock?.release();
        schedulerAdmissionLock = undefined;
        updatePipeline.failStep("maintenance", "Agent 使用状态检查失败");
        updatePipeline.finish();
        log.error(
          `更新前 Agent 使用状态检查失败，尚未修改软件包或注册数据：${error instanceof Error ? error.message : String(error)}`,
        );
        process.exitCode = 1;
        return;
      }
    }
    updatePipeline.succeedStep(
      "maintenance",
      managedRuntimeBaselines.size > 0
        ? `已暂停 ${String(managedRuntimeBaselines.size)} 个常驻 Agent`
        : "就绪",
      "",
    );

    let selfUpdated = false;
    try {
      // 3a. 更新 roll-core
      let selfUpdateFailed = false;
      if (needsCoreUpdate) {
        updatePipeline.startStep("update-core", {
          detail: preparedDistribution ? "正在激活新发行包…" : "正在更新 @roll-agent/core…",
          logLine: preparedDistribution
            ? `正在激活 Roll v${info.latest}...`
            : `正在更新 @roll-agent/core@${info.latest}...`,
        });
        if (preparedDistribution) {
          executionEnvironment = await preparedDistribution.activate();
          selfUpdated = true;
          updatePipeline.succeedStep(
            "update-core",
            `v${info.latest}`,
            `roll 已更新到 v${info.latest}`,
          );
        } else if (selfUpdateTarget.channel === "npm") {
          const selfResult = await updateSelf(
            info.latest,
            false,
            installConfig,
            selfUpdateTarget,
            (detail) => {
              updatePipeline.updateStep("update-core", { detail });
            },
          );
          selfUpdated = selfResult.updated;
          if (selfUpdated) {
            updatePipeline.succeedStep(
              "update-core",
              `v${info.latest}`,
              `roll 已更新到 v${info.latest}`,
            );
          } else {
            selfUpdateFailed = true;
            updatePipeline.failStep("update-core", "更新失败");
            if (selfResult.error) {
              updatePipeline.printNotice("error", selfResult.error);
            }
          }
        }
      }

      await withExecutionEnvironment(executionEnvironment, async () => {
        if (
          selfUpdated &&
          (configInspection.status === "needs-migration" || configInspection.status === "invalid")
        ) {
          updatePipeline.suspend(() => {
            log.info("");
            logConfigInspectionNotice(configInspection, "post-update");
          });
        }
        if (agentsConfig === undefined || store === undefined) {
          updatePipeline.printNotice(
            "warn",
            "无法可靠读取 Agent 注册表，已跳过已注册 Agent 更新。",
          );
        }

        // 3b. 更新 Agent
        let updatedCount = 0;
        let failedCount = 0;

        for (const agent of agents) {
          if (!store || !agentsConfig) {
            break;
          }
          const stepId = `agent:${agent.skill.name}`;
          const sourceType = inferAgentSourceType(agent);
          const managedBaseline = managedRuntimeBaselines.get(agent.skill.name);
          const wasRunning =
            managedBaseline !== undefined ||
            (agent.runtime.ownership === "core-managed" &&
              getAgentPid(agentsConfig.dataDir, agent.skill.name) !== undefined);
          const shouldRestart =
            managedBaseline === undefined
              ? wasRunning
              : managedBaseline.retention === MANAGED_AGENT_RUNTIME_RETENTIONS.persistent;

          updatePipeline.startStep(stepId, { detail: `来源 ${sourceType}…` });

          switch (sourceType) {
            case "git": {
              const gitResult = await updateGitAgent(
                agent,
                (detail) => {
                  updatePipeline.updateStep(stepId, { detail });
                },
                (warnMsg) => {
                  updatePipeline.printNotice("warn", warnMsg);
                },
              );
              if (gitResult.ok) {
                try {
                  updatePipeline.updateStep(stepId, { detail: "刷新元数据与重启检查…" });
                  const discovered = discoverUpdatedAgent(agent, agent.installPath);
                  const updated: RegisteredAgent = {
                    ...agent,
                    skill: discovered.skill,
                    transport: discovered.transport,
                    runtime: discovered.runtime,
                    ...(discovered.skillBody.length > 0 ? { skillBody: discovered.skillBody } : {}),
                  };
                  const replaced = store.replace(agent.skill.name, updated);
                  if (!replaced) {
                    updatePipeline.failStep(stepId, "已从注册表中移除");
                    updatePipeline.printNotice(
                      "warn",
                      `${agent.skill.name} 已从注册表中移除，跳过元数据刷新`,
                    );
                    failedCount++;
                  } else {
                    if (shouldRestart) {
                      updatePipeline.updateStep(stepId, { detail: "重启并等待健康就绪…" });
                    }
                    await maybeRestartManagedAgent(
                      updated,
                      wasRunning,
                      shouldRestart,
                      agentsConfig.dataDir,
                      managedBaseline?.guard,
                    );
                    updatePipeline.succeedStep(
                      stepId,
                      "代码与依赖已更新",
                      `${agent.skill.name} 代码已更新`,
                    );
                    updatedCount++;
                  }
                } catch (err) {
                  managedRuntimeBaselines.delete(agent.skill.name);
                  store.updateStatus(agent.skill.name, "error");
                  updatePipeline.failStep(stepId, "metadata 刷新或重启失败");
                  updatePipeline.printNotice(
                    "warn",
                    `${agent.skill.name} metadata 刷新或重启失败，未自动恢复常驻进程: ${err instanceof Error ? err.message : String(err)}`,
                  );
                  failedCount++;
                }
              } else {
                managedRuntimeBaselines.delete(agent.skill.name);
                store.updateStatus(agent.skill.name, "error");
                updatePipeline.failStep(stepId, "更新失败");
                if (gitResult.error) {
                  updatePipeline.printNotice("error", gitResult.error);
                }
                updatePipeline.printNotice(
                  "warn",
                  `${agent.skill.name} 的 Git 工作目录可能已部分更新，已保持停止状态；请检查目录后手动执行 \`roll agent start ${agent.skill.name}\`。`,
                );
                failedCount++;
              }
              break;
            }
            case "installed-package": {
              if (wasRunning && managedBaseline === undefined) {
                try {
                  updatePipeline.updateStep(stepId, { detail: "停止旧进程…" });
                  await stopAgentGracefully(agentsConfig.dataDir, agent.skill.name);
                } catch (err) {
                  store.updateStatus(agent.skill.name, "error");
                  updatePipeline.failStep(stepId, "停止失败");
                  updatePipeline.printNotice(
                    "warn",
                    `${agent.skill.name} 停止失败，无法继续升级: ${err instanceof Error ? err.message : String(err)}`,
                  );
                  failedCount++;
                  break;
                }
              }

              const reportInstalledPackageUpdate = (event: InstalledPackageUpdateEvent): void => {
                switch (event.type) {
                  case "install-start":
                    updatePipeline.updateStep(stepId, {
                      detail: "npm install…",
                      logLine: `更新 ${event.agentName} (npm install)...`,
                    });
                    break;
                  case "install-retry":
                    updatePipeline.updateStep(stepId, {
                      detail: `遇到网络问题，${String(Math.round(event.delayMs / 1000))}s 后重试（第 ${String(event.attempt + 1)} 次）…`,
                    });
                    break;
                  case "install-succeeded":
                    updatePipeline.updateStep(stepId, {
                      detail: "npm 包已安装，准备刷新配置…",
                      logLine: `${event.agentName} 已重新安装`,
                    });
                    break;
                  case "install-failed":
                    updatePipeline.failStep(stepId, "npm 安装失败", `${event.agentName} 更新失败`);
                    break;
                  case "setup-start":
                    updatePipeline.updateStep(stepId, {
                      detail: "执行运行时 setup（含浏览器校验/安装）…",
                      logLine: `${event.agentName} 正在执行运行时 setup...`,
                    });
                    break;
                  case "setup-succeeded":
                    if (!event.skipped) {
                      updatePipeline.updateStep(stepId, {
                        detail: event.message,
                        logLine: `${event.agentName} ${event.message}`,
                      });
                    }
                    break;
                  case "restart-start":
                    updatePipeline.updateStep(stepId, {
                      detail: "重启并等待健康就绪…",
                      logLine: `${event.agentName} 正在重启并等待健康就绪...`,
                    });
                    break;
                  case "restart-succeeded":
                    updatePipeline.updateStep(stepId, { detail: "已恢复在线" });
                    break;
                }
              };
              const stoppedPersistentAgent =
                managedBaseline?.retention === MANAGED_AGENT_RUNTIME_RETENTIONS.persistent
                  ? managedBaseline.agent
                  : undefined;
              const updateResult = await updateInstalledPackage({
                agent,
                install: installConfig,
                store,
                shouldRestart,
                resolvePackageSpec: getInstalledPackageUpdateSpec,
                ...(args["skip-browser-setup"] !== undefined
                  ? { skipBrowserSetup: args["skip-browser-setup"] }
                  : {}),
                ...(stoppedPersistentAgent !== undefined ? { stoppedPersistentAgent } : {}),
                ...(shouldRestart
                  ? {
                      restartUpdatedAgent: (updated) =>
                        startManagedAgentAndWait(
                          updated,
                          agentsConfig.dataDir,
                          managedBaseline?.guard,
                        ),
                    }
                  : {}),
                report: reportInstalledPackageUpdate,
              });
              if (updateResult.ok) {
                const ver =
                  updateResult.agent.source?.type === "installed-package" &&
                  updateResult.agent.source.installedVersion
                    ? `v${updateResult.agent.source.installedVersion}`
                    : "已更新";
                updatePipeline.succeedStep(
                  stepId,
                  `${ver}${shouldRestart ? " · 已就绪" : ""}`,
                  `${updateResult.agent.skill.name} 已重新安装`,
                );
                if (
                  updateResult.commit.kind ===
                  INSTALLED_PACKAGE_REPLACEMENT_COMMIT_KINDS.cleanupFailed
                ) {
                  const backupPath = getInstallDirectoryBackupPath(updateResult.commit.backup);
                  updatePipeline.printNotice(
                    "warn",
                    `${updateResult.agent.skill.name} 已更新，但旧安装目录副本清理失败：` +
                      `${updateResult.commit.error instanceof Error ? updateResult.commit.error.message : String(updateResult.commit.error)}` +
                      `；请检查 ${backupPath ?? updateResult.commit.backup.installDir}`,
                  );
                }
                updatedCount++;
              } else {
                updatePipeline.failStep(stepId, "更新失败");
                if (updateResult.retryCommand !== undefined) {
                  updatePipeline.printNotice("info", `重试命令: ${updateResult.retryCommand}`);
                }
                for (const failure of updateResult.rollback.kind === "partial"
                  ? updateResult.rollback.failures
                  : []) {
                  if (failure.step === INSTALLED_PACKAGE_REPLACEMENT_FAILURE_STEPS.registration) {
                    updatePipeline.printNotice(
                      "warn",
                      `${agent.skill.name} 注册表回滚失败：${
                        failure.error instanceof Error
                          ? failure.error.message
                          : String(failure.error)
                      }`,
                    );
                    continue;
                  }
                  const backupPath = getInstallDirectoryBackupPath(failure.backup);
                  const message =
                    `${agent.skill.name} 安装目录回滚失败：${
                      failure.error instanceof Error ? failure.error.message : String(failure.error)
                    }` +
                    (backupPath === undefined
                      ? `；请检查未清理的新安装目录 ${failure.backup.installDir}`
                      : `；回滚副本保留在 ${backupPath}`);
                  if (updateResult.phase === INSTALLED_PACKAGE_UPDATE_PHASES.install) {
                    updatePipeline.printNotice("error", message);
                  } else {
                    updatePipeline.printNotice("warn", message);
                  }
                }
                const runtimeRecoveryBlocked =
                  updateResult.rollback.runtimeRecovery.kind ===
                  INSTALLED_PACKAGE_REPLACEMENT_RUNTIME_RECOVERY_KINDS.blocked;
                if (runtimeRecoveryBlocked) {
                  managedRuntimeBaselines.delete(agent.skill.name);
                }
                store.updateStatus(agent.skill.name, "error");
                if (updateResult.phase === INSTALLED_PACKAGE_UPDATE_PHASES.install) {
                  updatePipeline.printNotice("error", updateResult.message);
                } else {
                  updatePipeline.printNotice(
                    "warn",
                    `${agent.skill.name} metadata 刷新、setup 或重启失败${
                      runtimeRecoveryBlocked ? "，未自动恢复常驻进程" : "，已恢复更新前安装目录状态"
                    }: ${updateResult.message}`,
                  );
                }
                failedCount++;
              }
              break;
            }
            case "remote-manifest": {
              try {
                updatePipeline.updateStep(stepId, { detail: "刷新本地 manifest…" });
                const discovered = discoverUpdatedAgent(agent, agent.installPath);
                const updated: RegisteredAgent = {
                  ...agent,
                  skill: discovered.skill,
                  transport: discovered.transport,
                  runtime: discovered.runtime,
                  ...(discovered.skillBody.length > 0 ? { skillBody: discovered.skillBody } : {}),
                };
                const replaced = store.replace(agent.skill.name, updated);
                if (!replaced) {
                  updatePipeline.failStep(stepId, "已从注册表中移除");
                  updatePipeline.printNotice(
                    "warn",
                    `${agent.skill.name} 已从注册表中移除，跳过元数据刷新`,
                  );
                  failedCount++;
                  break;
                }
                const remoteResult = await refreshRemoteAgent(updated, (detail) => {
                  updatePipeline.updateStep(stepId, { detail });
                });
                if (remoteResult.ok) {
                  const countText = `${String(remoteResult.toolCount ?? 0)} 个 tool`;
                  updatePipeline.succeedStep(
                    stepId,
                    `元数据已刷新 (${countText})`,
                    `${agent.skill.name} 元数据已刷新（${countText}）`,
                  );
                  updatedCount++;
                } else {
                  updatePipeline.failStep(stepId, "MCP 刷新失败");
                  if (remoteResult.error) {
                    updatePipeline.printNotice("error", remoteResult.error);
                  }
                  failedCount++;
                }
              } catch (err) {
                const nameChanged = err instanceof AgentUpdateNameChangedError;
                if (nameChanged) {
                  managedRuntimeBaselines.delete(agent.skill.name);
                }
                updatePipeline.failStep(stepId, "manifest 刷新失败");
                updatePipeline.printNotice(
                  "warn",
                  `${agent.skill.name} manifest 刷新失败${
                    nameChanged ? "，未自动恢复常驻进程" : ""
                  }: ${err instanceof Error ? err.message : String(err)}`,
                );
                failedCount++;
              }
              break;
            }
            case "local-path": {
              try {
                updatePipeline.updateStep(stepId, { detail: "刷新本地 SKILL/manifest…" });
                const discovered = discoverUpdatedAgent(agent, agent.installPath);
                const updated: RegisteredAgent = {
                  ...agent,
                  skill: discovered.skill,
                  transport: discovered.transport,
                  runtime: discovered.runtime,
                  ...(discovered.skillBody.length > 0 ? { skillBody: discovered.skillBody } : {}),
                };
                const replaced = store.replace(agent.skill.name, updated);
                if (!replaced) {
                  updatePipeline.failStep(stepId, "已从注册表中移除");
                  updatePipeline.printNotice(
                    "warn",
                    `${agent.skill.name} 已从注册表中移除，跳过元数据刷新`,
                  );
                  failedCount++;
                } else {
                  if (shouldRestart) {
                    updatePipeline.updateStep(stepId, { detail: "重启并等待健康就绪…" });
                  }
                  await maybeRestartManagedAgent(
                    updated,
                    wasRunning,
                    shouldRestart,
                    agentsConfig.dataDir,
                    managedBaseline?.guard,
                  );
                  updatePipeline.succeedStep(stepId, "本地元数据已刷新", "");
                  updatedCount++;
                }
              } catch (err) {
                const nameChanged = err instanceof AgentUpdateNameChangedError;
                if (nameChanged) {
                  managedRuntimeBaselines.delete(agent.skill.name);
                }
                store.updateStatus(agent.skill.name, "error");
                updatePipeline.failStep(stepId, "本地刷新或重启失败");
                updatePipeline.printNotice(
                  "warn",
                  `${agent.skill.name} 本地 metadata 刷新或重启失败${
                    nameChanged ? "，未自动恢复常驻进程" : ""
                  }: ${err instanceof Error ? err.message : String(err)}`,
                );
                failedCount++;
              }
              break;
            }
          }
        }

        if (agents.length > 0) {
          if (
            store !== undefined &&
            agentsConfig !== undefined &&
            managedRuntimeBaselines.size > 0
          ) {
            updatePipeline.startStep("restore-agents", { detail: "检查常驻进程状态…" });
            const restoreFailures = await restorePersistentManagedAgents(
              managedRuntimeBaselines,
              store,
              agentsConfig.dataDir,
              (msg) => updatePipeline.printNotice("warn", msg),
              (agentName) => {
                updatePipeline.updateStep("restore-agents", { detail: `恢复 ${agentName}…` });
              },
            );
            failedCount += restoreFailures;
            if (restoreFailures > 0) {
              updatePipeline.failStep("restore-agents", `${String(restoreFailures)} 个恢复失败`);
            } else {
              updatePipeline.succeedStep("restore-agents", "常驻 Agent 已恢复", "");
            }
          } else {
            updatePipeline.skipStep("restore-agents", "无需恢复", "");
          }
        }

        releaseUpdateMaintenanceGuards(maintenanceGuards);
        maintenanceGuards = [];
        registryLock?.release();
        registryLock = undefined;
        schedulerAdmissionLock?.release();
        schedulerAdmissionLock = undefined;

        let schedulerReconcileFailed = false;
        if (mayReconcileScheduler) {
          if (selfUpdated) {
            updatePipeline.startStep("reconcile-scheduler", {
              detail: "检查并重启 scheduler daemon…",
              logLine: "正在协调并重启后台调度服务...",
            });
            const schedulerResult = await reconcileSchedulerServiceAfterUpdate(
              runSchedulerServiceRestartInFreshProcess,
            );
            switch (schedulerResult.outcome) {
              case SCHEDULER_UPDATE_RECONCILE_OUTCOMES.restarted:
                updatePipeline.succeedStep(
                  "reconcile-scheduler",
                  "已按新版本重装并重启",
                  "roll schedule daemon 用户服务已按新版本重装并重启。",
                );
                break;
              case SCHEDULER_UPDATE_RECONCILE_OUTCOMES.deferred:
                updatePipeline.skipStep("reconcile-scheduler", "暂保留旧版本");
                updatePipeline.printNotice(
                  "warn",
                  `roll schedule daemon 用户服务仍在运行旧版本：${schedulerResult.reason}`,
                );
                break;
              case SCHEDULER_UPDATE_RECONCILE_OUTCOMES.failed:
                schedulerReconcileFailed = true;
                updatePipeline.failStep("reconcile-scheduler", "自动重启失败");
                updatePipeline.printNotice(
                  "warn",
                  `roll schedule daemon 用户服务自动重启失败：${schedulerResult.error}`,
                );
                break;
              case SCHEDULER_UPDATE_RECONCILE_OUTCOMES.notInstalled:
                updatePipeline.skipStep("reconcile-scheduler", "未安装用户服务", "");
                break;
            }
            await reportCompanionServiceAfterUpdate((msg) =>
              updatePipeline.printNotice("warn", msg),
            );
          } else {
            updatePipeline.skipStep("reconcile-scheduler", "本体未更新，跳过", "");
          }
        }

        updatePipeline.finish();

        // === 4. 总结 ===
        log.info("");
        const totalFailed =
          failedCount + (selfUpdateFailed ? 1 : 0) + (schedulerReconcileFailed ? 1 : 0);
        const rollStatus = selfUpdateFailed
          ? "roll 更新失败"
          : selfUpdated
            ? "roll ✓"
            : nodeWarning
              ? "Roll 本体升级已跳过（Node.js 版本预检未通过）"
              : info.unavailable
                ? "roll 本体更新已跳过（版本检查不可用）"
                : "roll 无更新";
        if (totalFailed > 0) {
          process.exitCode = 1;
          log.warn(
            `更新完成但有失败：${rollStatus}${
              failedCount > 0 ? `，${failedCount} 个 Agent 更新失败` : ""
            }${schedulerReconcileFailed ? "，scheduler service 重启失败" : ""}${updatedCount > 0 ? `，${updatedCount} 个 Agent 已更新` : ""}`,
          );
          return;
        }

        if (selfUpdated || updatedCount > 0) {
          log.success(
            `更新完成：${rollStatus}${updatedCount > 0 ? `，${updatedCount} 个 Agent 已更新` : ""}`,
          );
        } else if (info.unavailable || nodeWarning) {
          log.info(`${rollStatus}；Agent 更新检查已完成`);
        } else if (agentsConfig === undefined || store === undefined) {
          log.success("roll 已是最新版本；Agent 更新已跳过");
        } else {
          log.success("一切都已是最新版本");
        }
      });
    } catch (error) {
      updatePipeline.finish();
      if (store !== undefined && agentsConfig !== undefined) {
        await withExecutionEnvironment(executionEnvironment, () =>
          restorePersistentManagedAgents(managedRuntimeBaselines, store!, agentsConfig!.dataDir),
        ).catch(() => {});
      }
      log.error(`更新流程异常中止：${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    } finally {
      updatePipeline.stop();
      releaseUpdateMaintenanceGuards(maintenanceGuards);
      registryLock?.release();
      schedulerAdmissionLock?.release();
      await preparedDistribution?.dispose();
    }
  },
});

async function maybeRestartManagedAgent(
  agent: RegisteredAgent,
  wasRunning: boolean,
  shouldRestart: boolean,
  dataDir: string,
  maintenanceGuard?: AgentUsageMaintenanceGuard,
): Promise<void> {
  if (!wasRunning || agent.runtime.ownership !== "core-managed") {
    return;
  }

  if (maintenanceGuard === undefined) {
    await stopAgentGracefully(dataDir, agent.skill.name);
  }
  if (shouldRestart) {
    await startManagedAgentAndWait(agent, dataDir, maintenanceGuard);
  }
}

async function startManagedAgentAndWait(
  agent: RegisteredAgent,
  dataDir: string,
  maintenanceGuard?: AgentUsageMaintenanceGuard,
): Promise<void> {
  let started = false;
  try {
    startAgent(agent, dataDir, getAgentEnv(loadConfig().config, agent.skill.name), {
      ...(maintenanceGuard ? { lifecycleLock: maintenanceGuard.lifecycleLock } : {}),
      retention: MANAGED_AGENT_RUNTIME_RETENTIONS.persistent,
    });
    started = true;
    await waitForAgentReady(agent, { startupTimeoutMs: 15_000, probeTimeoutMs: 2_000 });
  } catch (err) {
    if (started) {
      await stopAgentGracefully(dataDir, agent.skill.name, {
        ...(maintenanceGuard ? { lifecycleLock: maintenanceGuard.lifecycleLock } : {}),
      }).catch(() => {});
    }
    throw err;
  }
}

const commandExtension = import.meta.url.endsWith(".ts") ? "ts" : "js";

async function reportCompanionServiceAfterUpdate(
  warn: (message: string) => void = log.warn,
): Promise<void> {
  try {
    const serviceModule = (await import(
      new URL(`../../companion-host/service.${commandExtension}`, import.meta.url).href
    )) as typeof import("../../companion-host/service.ts");
    const pathsModule = (await import(
      new URL(`../../companion-host/paths.${commandExtension}`, import.meta.url).href
    )) as typeof import("../../companion-host/paths.ts");
    const service = serviceModule.createPlatformServiceController({
      identity: serviceModule.companionServiceIdentity(
        pathsModule.createCompanionPaths(),
        createBundledRollInvocation(),
      ),
    });
    const status = await service.status();
    if (status.installed) {
      // Companion currently has no atomic admission/idle handshake. A status snapshot cannot
      // authorize stopping remote sessions, so keep its old immutable distribution available.
      warn(
        "Companion 服务暂保留原版本（无法原子确认会话空闲）；会话结束后运行 roll companion service install 切换到新版本。",
      );
    }
  } catch (error) {
    warn(
      `无法确认 Companion 服务状态，未重启服务：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function loadScheduleServiceUtils(): Promise<typeof import("./schedule-service-utils.ts")> {
  const specifier = new URL(`./schedule-service-utils.${commandExtension}`, import.meta.url).href;
  const utils: typeof import("./schedule-service-utils.ts") = await import(specifier);
  return utils;
}

function runSchedulerServiceRestartInFreshProcess(): Promise<SchedulerServiceRestartRun> {
  const invocation = createBundledRollInvocation();
  return new Promise((resolve, reject) => {
    execFile(
      invocation.command,
      [
        ...invocation.execArgv,
        invocation.cliEntrypoint,
        "schedule",
        "service",
        "restart",
        "--installed-settings",
        "--json",
      ],
      { timeout: 180_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ exitCode: 0, stdout, stderr });
          return;
        }
        if (typeof error.code === "number") {
          resolve({ exitCode: error.code, stdout, stderr });
          return;
        }
        if (error.killed === true) {
          resolve({ exitCode: null, stdout, stderr: `${stderr}\n子进程超时被终止` });
          return;
        }
        reject(error);
      },
    );
  });
}

async function reportSchedulerServiceBinaryDrift(): Promise<void> {
  try {
    const utils = await loadScheduleServiceUtils();
    const probe = await utils.probeSchedulerService();
    if (probe.error !== undefined) {
      log.warn(`无法检查 scheduler service 二进制状态：${probe.error}`);
      return;
    }
    if (!probe.installed || probe.binary === undefined || probe.binary.reason === undefined) {
      return;
    }
    log.warn(`scheduler service: ${probe.binary.reason}`);
  } catch (error) {
    log.warn(
      `无法检查 scheduler service 二进制状态：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

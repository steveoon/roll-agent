import { defineCommand } from "citty";
import { getAgentEnv } from "../../config/helpers.ts";
import { loadAgentsConfig, loadConfig, loadInstallConfig } from "../../config/loader.ts";
import { catalogPackageSpec, findCatalogEntry } from "../../registry/catalog.ts";
import { resolveAgentCatalog } from "../../registry/catalog-discovery.ts";
import { INSTALL_AGENT_STEPS, installAgent } from "../../registry/install.ts";
import { CliPipelineProgress } from "../utils/cli-pipeline-progress.ts";
import { log } from "../utils/output.ts";
import { reportAgentEnvGuidance } from "./agent-env-guidance.ts";
import type {
  InstallAgentEvent,
  InstallAgentFailure,
  InstallAgentStep,
} from "../../registry/install.ts";
import type { RollConfig } from "../../config/schema.ts";

const INSTALL_STEP_LABELS: Record<InstallAgentStep, string> = {
  resolve: "校验包名与安装目录",
  download: "下载并安装 npm 包",
  discover: "解析 SKILL 与传输配置",
  setup: "准备运行时环境",
  register: "注册到本地 Agent 列表",
  start: "启动并等待健康就绪",
};

function renderInstallAgentFailure(failure: InstallAgentFailure): void {
  if (failure.step === "setup") {
    log.warn(`Agent setup 失败：${failure.message}`);
    if (failure.retryCommand) {
      log.info(`重试命令: ${failure.retryCommand}`);
    }
    return;
  }
  log.error(failure.message);
}

export default defineCommand({
  meta: { description: "安装已发布的 Agent npm 包并注册到本地" },
  args: {
    package: {
      type: "positional",
      description:
        "官方 Agent 短名（roll agent list --available 查看）、npm 包名、版本范围或 .tgz 路径（源码目录请用 roll agent add）",
      required: true,
    },
    "skip-browser-setup": {
      type: "boolean",
      description: "跳过 Playwright 浏览器运行时安装/校验",
      default: false,
    },
    start: {
      type: "boolean",
      description: "安装后自动启动 core-managed Agent（可用 --no-start 跳过）",
      default: true,
    },
    force: {
      type: "boolean",
      description: "确认风险并替换同名的非 npm 来源 Agent",
      default: false,
    },
  },
  async run({ args }) {
    const { agentsConfig } = loadAgentsConfig();
    let installConfig: RollConfig["install"];
    try {
      installConfig = loadInstallConfig().installConfig;
    } catch (error) {
      log.error(
        `install 配置无效，已停止安装：${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = 1;
      return;
    }

    const pipeline = new CliPipelineProgress({ title: `安装 Agent · ${args.package}` }, [
      { id: "catalog", label: "查询官方 Agent 目录" },
      ...INSTALL_AGENT_STEPS.map((step) => ({
        id: step,
        label: INSTALL_STEP_LABELS[step],
      })),
    ]);
    pipeline.start();

    let activeStep: InstallAgentStep | undefined;
    const completedSteps = new Set<InstallAgentStep>();

    const finishActiveStep = (detail?: string): void => {
      if (activeStep !== undefined && !completedSteps.has(activeStep)) {
        pipeline.succeedStep(activeStep, detail, "");
        completedSteps.add(activeStep);
      }
    };

    try {
      pipeline.startStep("catalog", { detail: "解析短名与版本…" });
      const catalog = await resolveAgentCatalog(undefined, {
        ...(installConfig.registry ? { registry: installConfig.registry } : {}),
      });
      const catalogMatch = findCatalogEntry(catalog, args.package);
      const packageSpec = catalogMatch
        ? catalogPackageSpec(catalogMatch.entry, catalogMatch.versionSpec)
        : args.package;
      pipeline.succeedStep(
        "catalog",
        catalogMatch && packageSpec !== args.package
          ? `${args.package} → ${packageSpec}`
          : "直接包规格",
        catalogMatch && packageSpec !== args.package
          ? `已识别官方 Agent 短名：${args.package} → ${packageSpec}`
          : "",
      );

      const report = (event: InstallAgentEvent): void => {
        switch (event.type) {
          case "step":
            if (activeStep !== undefined && activeStep !== event.step) {
              finishActiveStep();
            }
            activeStep = event.step;
            pipeline.startStep(event.step, {
              detail: event.message,
              logLine: event.message,
            });
            break;
          case "retry": {
            const retryMsg = `安装遇到网络问题，${String(Math.round(event.delayMs / 1000))}s 后重试（第 ${String(event.attempt + 1)} 次）...`;
            if (activeStep !== undefined) {
              pipeline.updateStep(activeStep, { detail: retryMsg });
            }
            pipeline.printNotice("warn", retryMsg);
            break;
          }
          case "info":
            if (activeStep !== undefined) {
              pipeline.updateStep(activeStep, { detail: event.message, logLine: event.message });
            } else {
              pipeline.printNotice("info", event.message);
            }
            break;
          case "warn":
            pipeline.printNotice("warn", event.message);
            break;
          case "success":
            if (activeStep !== undefined) {
              pipeline.succeedStep(activeStep, event.message, event.message);
              completedSteps.add(activeStep);
              activeStep = undefined;
            } else {
              pipeline.printNotice("success", event.message);
            }
            break;
        }
      };

      const result = await installAgent(
        {
          packageSpec,
          skipBrowserSetup: args["skip-browser-setup"],
          autoStart: args.start,
          replaceExisting: args.force,
          ...(catalogMatch ? { expectedSkillName: catalogMatch.entry.skillName } : {}),
        },
        {
          agentsConfig,
          installConfig,
          getStartEnv: (agentName) => getAgentEnv(loadConfig().config, agentName),
          report,
        },
      );

      if (!result.ok) {
        pipeline.failStep(result.step, "失败", "");
        pipeline.finish();
        renderInstallAgentFailure(result);
        process.exitCode = 1;
        return;
      }

      finishActiveStep();
      for (const step of INSTALL_AGENT_STEPS) {
        if (!completedSteps.has(step)) {
          pipeline.skipStep(
            step,
            step === "start" && !args.start ? "已跳过 (--no-start)" : "跳过",
            "",
          );
        }
      }
      pipeline.finish();

      log.success(`Agent "${result.agent.skill.name}" 安装并注册成功`);
      reportAgentEnvGuidance(result.agent.skill.name, result.envReport);
    } finally {
      pipeline.stop();
    }
  },
});

import { defineCommand } from "citty";
import { ensureRollCliAuthenticated, reportRollCliAuthDenied } from "../../auth/roll/cli-gate.ts";
import { loadConfig } from "../../config/loader.ts";
import {
  getAgentRuntimeIssues,
  resolveAgentRuntimeEnv,
  wrapClientWithToolCallPrep,
} from "../../mcp/agent-runtime-env.ts";
import { shouldSkipRuntimeReadinessForTool } from "../../config/runtime-env.ts";
import { resolveLLMCall, toSamplingConnectOptions } from "../../llm/providers.ts";
import { apiSamplingThinkingLevel } from "../../llm/thinking-levels.ts";
import { ManagedAgentConnectionScope } from "../../mcp/managed-agent-connection.ts";
import { AgentStore } from "../../registry/store.ts";
import { routeWithLLM } from "../../router/llm-router.ts";
import { extractToolInput } from "../../tool-runtime/argument-extractor.ts";
import { formatValidationIssuesMessage } from "../../tool-runtime/messages.ts";
import { preflightToolCall } from "../../tool-runtime/preflight.ts";
import type {
  AskCommandResult,
  AskFailedResult,
  AskNeedsConfirmationResult,
  AskNeedsInputResult,
  AskSuccessResult,
} from "../../types/ask.ts";
import {
  formatMissingToolMessage,
  formatToolSchemaIssue,
  formatAppOutputDiscoveryIssue,
  normalizeListedTools,
  callListedAgentTool,
} from "../utils/agent-tools.ts";
import { log, redactToolArgsForLog } from "../utils/output.ts";
import {
  extractTextContent,
  isToolErrorResult,
  getCompletedAppOutputStatus,
} from "../utils/tool-results.ts";

/** 默认确认阈值：低于此值时跳过执行 */
const DEFAULT_CONFIRM_THRESHOLD = 0.5;

function printAskJson(result: AskCommandResult): void {
  console.log(JSON.stringify(result, null, 2));
}

function printSuccessText(result: AskSuccessResult): void {
  const texts = extractTextContent(
    typeof result.result === "object" && result.result !== null && "content" in result.result
      ? result.result.content
      : undefined,
  );
  for (const text of texts) {
    console.log(text);
  }
}

export default defineCommand({
  meta: { description: "用 LLM 从自然语言中选择 Agent 和 MCP tool" },
  args: {
    message: { type: "positional", description: "自然语言消息", required: true },
    json: { type: "boolean", description: "JSON 格式输出", default: false },
    verbose: { type: "boolean", alias: "v", description: "输出调试日志", default: false },
  },
  async run({ args }) {
    const authGate = await ensureRollCliAuthenticated({ commandName: "roll ask" });
    if (!authGate.ok) {
      reportRollCliAuthDenied(authGate);
      if (args.json) {
        printAskJson({ status: "failed", stage: "auth", message: authGate.message });
      }
      process.exitCode = 1;
      return;
    }
    if (authGate.warning) {
      log.warn(authGate.warning);
    }

    const { config } = loadConfig();
    if (config.llm.defaultProvider === "chatgpt") {
      log.error("roll ask 暂不支持 ChatGPT 订阅。请为 llm.defaultProvider 选择 API Key provider。");
      process.exitCode = 1;
      return;
    }
    const store = new AgentStore(config.agents.dataDir);
    const agents = store.list();

    if (agents.length === 0) {
      log.error(
        "暂无已注册的 Agent。可使用 `roll agent add <path>`、`roll agent install <package>` 或 `roll agent add --remote <endpoint>`。",
      );
      process.exitCode = 1;
      return;
    }

    const outputResult = (result: AskCommandResult): void => {
      if (args.json) {
        printAskJson(result);
        return;
      }

      switch (result.status) {
        case "success":
          printSuccessText(result);
          break;
        case "needs_input":
        case "needs_confirmation":
        case "failed":
          break;
      }
    };

    const routerProvider = config.llm.defaultProvider;
    const routerModelName = config.ask.llmModel ?? config.llm.defaultModel;
    const providerConfig = config.llm.providers[routerProvider];

    if (!providerConfig) {
      log.error(`LLM provider "${routerProvider}" 未配置。请检查 roll.config.yaml`);
      process.exitCode = 1;
      return;
    }
    if (
      routerProvider === "lmstudio" &&
      (config.llm.defaultModel === "auto" || routerModelName === "auto")
    ) {
      log.error(
        'roll ask 需要具体的 LM Studio 实例 ID（不支持 "auto"）。请在 llm.default-model（或 ask.llm-model）填写已加载实例 ID，或将本地 "auto" 仅配置在 runtime.provider / runtime.model。',
      );
      process.exitCode = 1;
      return;
    }

    let routingCall;
    let samplingCall;
    let decision;
    try {
      samplingCall = resolveLLMCall(
        routerProvider,
        config.llm.defaultModel,
        providerConfig.apiKey,
        "sampling",
        providerConfig.baseUrl,
        apiSamplingThinkingLevel(
          config.runtime,
          routerProvider,
          (message) => log.warn(message),
          config.llm.defaultModel,
        ),
      );
      routingCall = resolveLLMCall(
        routerProvider,
        routerModelName,
        providerConfig.apiKey,
        "structured-output",
        providerConfig.baseUrl,
      );
      log.info(`分析意图: "${args.message}"`);
      decision = await routeWithLLM(
        args.message,
        agents,
        routingCall.model,
        routingCall.providerOptions,
      );
    } catch (err) {
      const result: AskFailedResult = {
        status: "failed",
        stage: "route",
        message: `LLM 路由失败: ${err instanceof Error ? err.message : String(err)}`,
      };
      log.error(result.message);
      outputResult(result);
      process.exitCode = 1;
      return;
    }

    log.info(
      `路由决策: ${decision.agentName}.${decision.toolName} (置信度: ${String(decision.confidence)})`,
    );

    const threshold = config.ask.confirmThreshold ?? DEFAULT_CONFIRM_THRESHOLD;
    if (decision.confidence < threshold) {
      const result: AskNeedsConfirmationResult = {
        status: "needs_confirmation",
        decision,
        message:
          `置信度 ${String(decision.confidence)} 低于阈值 ${String(threshold)}，跳过执行。` +
          ` 可使用 \`roll run ${decision.agentName} ${decision.toolName}\` 手动调用。`,
      };
      log.warn(result.message);
      outputResult(result);
      process.exitCode = 1;
      return;
    }

    const agent = agents.find((item) => item.skill.name === decision.agentName);
    if (!agent) {
      const result: AskFailedResult = {
        status: "failed",
        stage: "route",
        decision,
        message: `Agent "${decision.agentName}" 未找到（LLM 返回了无效的 Agent 名称）`,
      };
      log.error(result.message);
      outputResult(result);
      process.exitCode = 1;
      return;
    }

    const connectionScope = new ManagedAgentConnectionScope(config.agents.dataDir, "ask");
    let failureStage: "connect" | "execute" = "connect";
    try {
      log.info(`连接 Agent "${agent.skill.name}"...`);
      const resolvedEnv = await resolveAgentRuntimeEnv(agent, {
        config,
        toolName: decision.toolName,
      });
      const agentEnv = resolvedEnv.env;
      const client = await connectionScope.connect(agent, {
        ...toSamplingConnectOptions(samplingCall),
        ...(agentEnv ? { env: agentEnv } : {}),
        ...(resolvedEnv.authScope !== undefined
          ? { expectedAuthScope: resolvedEnv.authScope }
          : {}),
      });
      const tools = normalizeListedTools((await client.listTools()).tools, {
        onSchemaIssue: (issue) => log.warn(formatToolSchemaIssue(agent.skill.name, issue)),
        onAppOutputIssue: (issue) =>
          log.warn(formatAppOutputDiscoveryIssue(agent.skill.name, issue)),
      });
      const targetTool = tools.find((tool) => tool.name === decision.toolName);

      if (!targetTool) {
        const result: AskFailedResult = {
          status: "failed",
          stage: "route",
          decision,
          message: formatMissingToolMessage(agent.skill.name, decision.toolName, tools),
        };
        log.error(result.message);
        outputResult(result);
        process.exitCode = 1;
        return;
      }

      failureStage = "execute";
      const extractedInput = await extractToolInput(
        args.message,
        targetTool,
        routingCall.model,
        routingCall.providerOptions,
      );
      const finalDecision = { ...decision, input: extractedInput };

      const runtimeIssues = shouldSkipRuntimeReadinessForTool(targetTool.name)
        ? []
        : getAgentRuntimeIssues(agent, resolvedEnv);
      const preflightResult = preflightToolCall(targetTool, finalDecision.input, {
        runtimeIssues,
      });
      if (!preflightResult.ok) {
        const result: AskNeedsInputResult = {
          status: "needs_input",
          decision: finalDecision,
          validationIssues: preflightResult.issues,
          runtimeIssues: preflightResult.runtimeIssues,
          message: formatValidationIssuesMessage(
            agent.skill.name,
            decision.toolName,
            preflightResult.issues,
            preflightResult.runtimeIssues,
          ),
        };
        log.warn(result.message);
        outputResult(result);
        process.exitCode = 1;
        return;
      }

      log.info(`调用 ${agent.skill.name}.${decision.toolName}`);
      log.debug(`调用参数: ${JSON.stringify(redactToolArgsForLog(finalDecision.input))}`);
      const toolResult = await callListedAgentTool(
        wrapClientWithToolCallPrep(agent, client, resolvedEnv),
        targetTool,
        finalDecision.input,
      );

      if (isToolErrorResult(toolResult, targetTool.appOutput)) {
        const message = extractTextContent(toolResult.content).join("\n") || "Tool 调用失败";
        const result: AskFailedResult = {
          status: "failed",
          stage: "execute",
          decision: finalDecision,
          message,
        };
        log.error(result.message);
        outputResult(result);
        process.exitCode = 1;
        return;
      }

      const appOutputStatus =
        targetTool.appOutput === undefined ? undefined : getCompletedAppOutputStatus(toolResult);
      if (appOutputStatus !== undefined) {
        log.warn(
          `Tool execution completed; App output ${appOutputStatus}. Do not repeat the operation.`,
        );
      }
      const result: AskSuccessResult = {
        status: "success",
        ...(appOutputStatus === undefined ? {} : { appOutputStatus }),
        decision: finalDecision,
        result: toolResult,
      };
      outputResult(result);
      log.success("调用完成");
    } catch (err) {
      const result: AskFailedResult = {
        status: "failed",
        stage: failureStage,
        decision,
        message: err instanceof Error ? err.message : String(err),
      };
      log.error(result.message);
      outputResult(result);
      process.exitCode = 1;
    } finally {
      await connectionScope.disconnectAll();
    }
  },
});

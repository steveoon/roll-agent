import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getAgentEnv,
  getAgentEnvFromAgentsConfig,
  getMissingAgentEnvRuntimeIssues,
  inspectAgentEnvRequirements,
  hasUnresolvedEnvPlaceholder,
} from "../config/helpers.ts";
import { shouldSkipRuntimeReadinessForTool } from "../config/runtime-env.ts";
import type { RollConfig } from "../config/schema.ts";
import { resolveTransportWithDevSpawnSpec } from "../registry/dev-spawn.ts";
import { loadMcpClientManager } from "./load-client-manager.ts";
import type { AskRuntimeIssue } from "../types/ask.ts";
import type { RegisteredAgent } from "../types/agent.ts";
import {
  getRollReplyAuthorityTokenProvider,
  type RollReplyAuthorityTokenProvider,
} from "../auth/roll/reply-authority-token.ts";
import { getRollAccountService, type RollAccountService } from "../auth/roll/service.ts";

const REPLY_AUTHORITY_BEARER_ENV = "REPLY_AUTHORITY_BEARER_TOKEN";
const REPLY_AUTHORITY_TOKEN_FILE_ENV = "REPLY_AUTHORITY_TOKEN_FILE";
const REPLY_AUTHORITY_URL_ENV = "REPLY_AUTHORITY_URL";

export interface ResolvedAgentRuntimeEnv {
  readonly env: Readonly<Record<string, string>> | undefined;
  /** Only legacy stdio agents need a fresh process when their startup token changes. */
  readonly prepareToolCall?: (
    signal?: AbortSignal,
  ) => Promise<Readonly<Record<string, string>> | undefined>;
}

export interface ResolveAgentRuntimeEnvOptions {
  readonly config?: RollConfig;
  readonly agentsConfig?: RollConfig["agents"];
  readonly processEnv?: NodeJS.ProcessEnv;
  readonly accountService?: Pick<RollAccountService, "whoami">;
  readonly tokenProvider?: Pick<
    RollReplyAuthorityTokenProvider,
    "ensureToken" | "getTokenFilePath"
  >;
  readonly signal?: AbortSignal;
  /** Discovery has no target tool yet. CLI calls know the first tool in advance. */
  readonly toolName?: string;
  readonly probe?: boolean;
  readonly onIssue?: (message: string) => void;
}

export function agentRequiresReplyAuthorityToken(agent: RegisteredAgent): boolean {
  if (agent.skill.name === "smart-reply-agent") {
    return true;
  }
  const required = agent.skill.env?.required ?? [];
  return required.some((entry) => entry.name === REPLY_AUTHORITY_BEARER_ENV);
}

function hasConfiguredValue(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && !hasUnresolvedEnvPlaceholder(trimmed);
}

export async function resolveAgentRuntimeEnv(
  agent: RegisteredAgent,
  options: ResolveAgentRuntimeEnvOptions,
): Promise<ResolvedAgentRuntimeEnv> {
  const baseEnv =
    options.config !== undefined
      ? getAgentEnv(options.config, agent.skill.name)
      : options.agentsConfig !== undefined
        ? getAgentEnvFromAgentsConfig(options.agentsConfig, agent.skill.name)
        : undefined;

  if (!agentRequiresReplyAuthorityToken(agent)) {
    return { env: baseEnv };
  }

  const processEnv = options.processEnv ?? process.env;
  const hasStaticToken =
    hasConfiguredValue(baseEnv?.[REPLY_AUTHORITY_BEARER_ENV]) ||
    hasConfiguredValue(baseEnv?.[REPLY_AUTHORITY_TOKEN_FILE_ENV]) ||
    hasConfiguredValue(processEnv[REPLY_AUTHORITY_BEARER_ENV]) ||
    hasConfiguredValue(processEnv[REPLY_AUTHORITY_TOKEN_FILE_ENV]);

  if (hasStaticToken) {
    return { env: baseEnv };
  }

  const accountService = options.accountService ?? getRollAccountService();
  let signedIn = false;
  try {
    const status = await accountService.whoami({
      verifyRemote: false,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    signedIn = status.signedIn;
  } catch {
    signedIn = false;
  }

  if (!signedIn) {
    return { env: baseEnv };
  }

  const tokenProvider = options.tokenProvider ?? getRollReplyAuthorityTokenProvider();
  const smartReply = agent.skill.name === "smart-reply-agent" && agent.transport.type === "stdio";
  const readsFile = agent.skill.env?.optional?.some(
    (entry) => entry.name === REPLY_AUTHORITY_TOKEN_FILE_ENV,
  );
  const hasStaticUrl =
    hasConfiguredValue(baseEnv?.[REPLY_AUTHORITY_URL_ENV]) ||
    hasConfiguredValue(processEnv[REPLY_AUTHORITY_URL_ENV]);

  const env = { ...baseEnv, [REPLY_AUTHORITY_TOKEN_FILE_ENV]: tokenProvider.getTokenFilePath() };
  async function exchange(signal?: AbortSignal) {
    const token = await tokenProvider.ensureToken(signal ? { signal } : undefined);
    return {
      ...env,
      ...(hasStaticUrl ? {} : { [REPLY_AUTHORITY_URL_ENV]: token.baseUrl }),
      [REPLY_AUTHORITY_BEARER_ENV]: token.accessToken,
    };
  }

  // Only an env-only CLI child needs an initial bearer before the first business call.
  // Doctor explicitly probes the populated environment, including legacy declarations.
  const defer =
    smartReply &&
    !options.probe &&
    (readsFile ||
      options.toolName === undefined ||
      shouldSkipRuntimeReadinessForTool(options.toolName));
  try {
    const startupEnv: Readonly<Record<string, string>> = defer
      ? env
      : await exchange(options.signal);
    return {
      env: startupEnv,
      async prepareToolCall(signal) {
        const current = await exchange(signal);
        if (
          smartReply &&
          !readsFile &&
          startupEnv[REPLY_AUTHORITY_BEARER_ENV] !== current[REPLY_AUTHORITY_BEARER_ENV]
        ) {
          return current;
        }
        return undefined;
      },
    };
  } catch (error) {
    if (!options.probe && !options.onIssue) throw error;
    options.onIssue?.(error instanceof Error ? error.message : String(error));
    return { env: baseEnv };
  }
}

export function getAgentRuntimeIssues(
  agent: RegisteredAgent,
  resolved: ResolvedAgentRuntimeEnv,
): readonly AskRuntimeIssue[] {
  const name = agent.skill.name;
  const report = inspectAgentEnvRequirements(name, agent.skill.env, { [name]: resolved.env ?? {} });
  const missing = getMissingAgentEnvRuntimeIssues(report);
  // These two values are supplied together by the account provider at call time.
  return resolved.prepareToolCall
    ? missing.filter(
        (issue) =>
          issue.name !== REPLY_AUTHORITY_URL_ENV && issue.name !== REPLY_AUTHORITY_BEARER_ENV,
      )
    : missing;
}

export function wrapClientWithToolCallPrep(
  agent: RegisteredAgent,
  client: Pick<Client, "callTool">,
  { prepareToolCall }: ResolvedAgentRuntimeEnv,
): Pick<Client, "callTool"> {
  if (!prepareToolCall) return client;
  return {
    async callTool(params, resultSchema, requestOptions) {
      const signal = requestOptions?.signal;
      const env = shouldSkipRuntimeReadinessForTool(params.name)
        ? undefined
        : await prepareToolCall(signal);
      if (!env) return client.callTool(params, resultSchema, requestOptions);

      // An old smart-reply process only reads its startup environment. Do not replace
      // the shared connection while other tool calls are using it.
      const { McpClientManager } = await loadMcpClientManager();
      const manager = new McpClientManager();
      try {
        const fresh = await manager.connect(
          agent.skill.name,
          resolveTransportWithDevSpawnSpec(agent),
          agent.installPath,
          {
            env,
            ...(signal ? { signal } : {}),
          },
        );
        return await fresh.callTool(params, resultSchema, requestOptions);
      } finally {
        await manager.disconnectAll();
      }
    },
  };
}

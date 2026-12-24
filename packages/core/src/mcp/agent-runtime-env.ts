import { resolve } from "node:path";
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
  CLI_ANONYMOUS_AUTH_SCOPE,
  STATIC_AUTH_SCOPE,
  deriveFallbackOutboxDbPath,
  formatCliUserAuthScope,
} from "../auth/roll/auth-scope.ts";
import { RollAccountError } from "../auth/roll/errors.ts";
import {
  createCapturedHostAuthBridgeClient,
  hasHostAuthBridgeConfig,
  type HostAuthBridgeClient,
} from "../auth/roll/host-bridge.ts";
import {
  getRollReplyAuthorityTokenProvider,
  type RollReplyAuthorityTokenProvider,
} from "../auth/roll/reply-authority-token.ts";
import { getRollAccountService, type RollAccountService } from "../auth/roll/service.ts";

const REPLY_AUTHORITY_BEARER_ENV = "REPLY_AUTHORITY_BEARER_TOKEN";
const REPLY_AUTHORITY_TOKEN_FILE_ENV = "REPLY_AUTHORITY_TOKEN_FILE";
const REPLY_AUTHORITY_URL_ENV = "REPLY_AUTHORITY_URL";
const REPLY_AUTHORITY_KEYS_URL_ENV = "REPLY_AUTHORITY_KEYS_URL";
const REPLY_FEEDBACK_OUTBOX_DB_PATH_ENV = "REPLY_FEEDBACK_OUTBOX_DB_PATH";
const BROWSER_USE_AGENT_NAME = "browser-use-agent";

const BROWSER_USE_REQUIRED_REPLY_AUTHORITY_TOOLS = new Set<string>([
  "zhipin_generate_reply_preview",
  "zhipin_judge_prepared_reply",
  "zhipin_send_prepared_reply",
]);
const BROWSER_USE_KEYS_ONLY_REPLY_AUTHORITY_TOOLS = new Set<string>(["zhipin_send_reply"]);
const BROWSER_USE_BEST_EFFORT_REPLY_AUTHORITY_TOOLS = new Set<string>([
  "zhipin_get_candidate_info",
]);

type OptionalReplyAuthorityToolMode = "skip" | "best-effort" | "required";

export interface ResolvedAgentRuntimeEnv {
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly authScope?: string;
  readonly staticAuthIssue?: AskRuntimeIssue;
  /** Only legacy stdio agents need a fresh process when their startup token changes. */
  readonly prepareToolCall?: (
    signal?: AbortSignal,
    toolName?: string,
  ) => Promise<Readonly<Record<string, string>> | undefined>;
}

export type HostReplyAuthorityBridge = Pick<HostAuthBridgeClient, "getStatus" | "ensureToken">;

export interface ResolveAgentRuntimeEnvOptions {
  readonly config?: RollConfig;
  readonly agentsConfig?: RollConfig["agents"];
  readonly processEnv?: NodeJS.ProcessEnv;
  readonly accountService?: Pick<RollAccountService, "whoami">;
  readonly tokenProvider?: Pick<
    RollReplyAuthorityTokenProvider,
    "ensureToken" | "getTokenFilePath"
  >;
  readonly hostBridge?: HostReplyAuthorityBridge;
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

export function agentSupportsOptionalReplyAuthorityToken(agent: RegisteredAgent): boolean {
  if (agentRequiresReplyAuthorityToken(agent)) {
    return false;
  }
  if (agent.skill.name === BROWSER_USE_AGENT_NAME) {
    return true;
  }
  const optional = agent.skill.env?.optional ?? [];
  return optional.some((entry) => entry.name === REPLY_AUTHORITY_TOKEN_FILE_ENV);
}

function getOptionalReplyAuthorityToolMode(
  agent: RegisteredAgent,
  toolName: string | undefined,
  hasStaticKeysSource: boolean,
): OptionalReplyAuthorityToolMode {
  if (agent.skill.name !== BROWSER_USE_AGENT_NAME) {
    return "best-effort";
  }
  if (!toolName) {
    return "skip";
  }
  if (BROWSER_USE_REQUIRED_REPLY_AUTHORITY_TOOLS.has(toolName)) {
    return "required";
  }
  if (BROWSER_USE_KEYS_ONLY_REPLY_AUTHORITY_TOOLS.has(toolName)) {
    return hasStaticKeysSource ? "skip" : "required";
  }
  if (BROWSER_USE_BEST_EFFORT_REPLY_AUTHORITY_TOOLS.has(toolName)) {
    return "best-effort";
  }
  return "skip";
}

interface LocalAccountSnapshot {
  readonly signedIn: boolean;
  readonly authScope: string;
}

async function readLocalAccountSnapshot(
  accountService: Pick<RollAccountService, "whoami">,
  signal?: AbortSignal,
): Promise<LocalAccountSnapshot> {
  try {
    const status = await accountService.whoami({
      verifyRemote: false,
      ...(signal ? { signal } : {}),
    });
    if (!status.signedIn) {
      return { signedIn: false, authScope: CLI_ANONYMOUS_AUTH_SCOPE };
    }
    const subject = status.user?.id ?? "signed-in";
    return {
      signedIn: true,
      authScope: formatCliUserAuthScope(status.issuer, subject),
    };
  } catch {
    return { signedIn: false, authScope: CLI_ANONYMOUS_AUTH_SCOPE };
  }
}

function hasConfiguredValue(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && !hasUnresolvedEnvPlaceholder(trimmed);
}

async function resolveHostBridgeAgentRuntimeEnv(
  agent: RegisteredAgent,
  baseEnv: Readonly<Record<string, string>> | undefined,
  processEnv: NodeJS.ProcessEnv,
  supportsOptionalToken: boolean,
  hostBridge: HostReplyAuthorityBridge,
  options: ResolveAgentRuntimeEnvOptions,
): Promise<ResolvedAgentRuntimeEnv> {
  const hasStaticKeysSource =
    hasConfiguredValue(baseEnv?.[REPLY_AUTHORITY_KEYS_URL_ENV]) ||
    hasConfiguredValue(processEnv[REPLY_AUTHORITY_KEYS_URL_ENV]) ||
    hasConfiguredValue(baseEnv?.[REPLY_AUTHORITY_URL_ENV]) ||
    hasConfiguredValue(processEnv[REPLY_AUTHORITY_URL_ENV]);
  const hasStaticOutboxDbPath =
    hasConfiguredValue(baseEnv?.[REPLY_FEEDBACK_OUTBOX_DB_PATH_ENV]) ||
    hasConfiguredValue(processEnv[REPLY_FEEDBACK_OUTBOX_DB_PATH_ENV]);

  if (supportsOptionalToken) {
    const status = await hostBridge.getStatus(options.signal);
    const outboxDbPath =
      status.signedIn && !hasStaticOutboxDbPath
        ? (status.outboxDbPath ??
          deriveFallbackOutboxDbPath(status.tokenFilePath, status.authScope))
        : undefined;
    const env: Readonly<Record<string, string>> = {
      ...baseEnv,
      [REPLY_AUTHORITY_TOKEN_FILE_ENV]: status.tokenFilePath,
      ...(outboxDbPath !== undefined ? { [REPLY_FEEDBACK_OUTBOX_DB_PATH_ENV]: outboxDbPath } : {}),
    };
    const connectedAuthScope = status.authScope;
    const connectedTokenFilePath = resolve(status.tokenFilePath);

    return {
      env,
      authScope: connectedAuthScope,
      async prepareToolCall(signal, toolName) {
        const mode = getOptionalReplyAuthorityToolMode(agent, toolName, hasStaticKeysSource);
        if (mode === "skip") {
          return undefined;
        }
        if (mode === "best-effort") {
          try {
            const latestStatus = await hostBridge.getStatus(signal);
            if (
              !latestStatus.signedIn ||
              latestStatus.authScope !== connectedAuthScope ||
              resolve(latestStatus.tokenFilePath) !== connectedTokenFilePath
            ) {
              return undefined;
            }
            await hostBridge.ensureToken(signal ? { signal } : undefined);
          } catch {
            // Optional pre-warm calls must not block generic or candidate-reading tools.
          }
          return undefined;
        }
        const token = await hostBridge.ensureToken(signal ? { signal } : undefined);
        if (
          token.authScope !== connectedAuthScope ||
          resolve(token.tokenFilePath) !== connectedTokenFilePath
        ) {
          throw new RollAccountError(
            "session_changed",
            "Roll 登录会话已变更，请重新打开会话后重试。",
            409,
          );
        }
        return undefined;
      },
    };
  }

  const status = await hostBridge.getStatus(options.signal);
  const smartReply = agent.skill.name === "smart-reply-agent" && agent.transport.type === "stdio";
  const readsFile = agent.skill.env?.optional?.some(
    (entry) => entry.name === REPLY_AUTHORITY_TOKEN_FILE_ENV,
  );
  const hasStaticUrl =
    hasConfiguredValue(baseEnv?.[REPLY_AUTHORITY_URL_ENV]) ||
    hasConfiguredValue(processEnv[REPLY_AUTHORITY_URL_ENV]);

  const baseHostEnv: Readonly<Record<string, string>> = {
    ...baseEnv,
    [REPLY_AUTHORITY_TOKEN_FILE_ENV]: status.tokenFilePath,
  };
  async function exchange(signal?: AbortSignal) {
    const token = await hostBridge.ensureToken(signal ? { signal } : undefined);
    return {
      token,
      env: {
        ...baseEnv,
        [REPLY_AUTHORITY_TOKEN_FILE_ENV]: token.tokenFilePath,
        ...(hasStaticUrl ? {} : { [REPLY_AUTHORITY_URL_ENV]: token.baseUrl }),
        [REPLY_AUTHORITY_BEARER_ENV]: token.accessToken,
      } satisfies Readonly<Record<string, string>>,
    };
  }

  const defer =
    smartReply &&
    !options.probe &&
    (readsFile ||
      options.toolName === undefined ||
      shouldSkipRuntimeReadinessForTool(options.toolName));
  try {
    const startupEnv: Readonly<Record<string, string>> = defer
      ? baseHostEnv
      : (await exchange(options.signal)).env;
    const startupTokenFile = resolve(
      startupEnv[REPLY_AUTHORITY_TOKEN_FILE_ENV] ?? status.tokenFilePath,
    );
    const connectedAuthScope = status.signedIn ? status.authScope : undefined;
    return {
      env: startupEnv,
      authScope: status.authScope,
      async prepareToolCall(signal) {
        const current = await exchange(signal);
        if (connectedAuthScope !== undefined && current.token.authScope !== connectedAuthScope) {
          throw new RollAccountError(
            "session_changed",
            "Roll 登录会话已变更，请重新打开会话后重试。",
            409,
          );
        }
        if (smartReply && readsFile) {
          if (resolve(current.token.tokenFilePath) !== startupTokenFile) {
            return current.env;
          }
          return undefined;
        }
        if (
          smartReply &&
          !readsFile &&
          startupEnv[REPLY_AUTHORITY_BEARER_ENV] !== current.env[REPLY_AUTHORITY_BEARER_ENV]
        ) {
          return current.env;
        }
        return undefined;
      },
    };
  } catch (error) {
    if (!options.probe && !options.onIssue) throw error;
    options.onIssue?.(error instanceof Error ? error.message : String(error));
    return { env: baseEnv, authScope: status.authScope };
  }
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

  const requiresToken = agentRequiresReplyAuthorityToken(agent);
  const supportsOptionalToken = agentSupportsOptionalReplyAuthorityToken(agent);
  if (!requiresToken && !supportsOptionalToken) {
    return { env: baseEnv };
  }

  const processEnv = options.processEnv ?? process.env;
  const hasStaticBearer =
    hasConfiguredValue(baseEnv?.[REPLY_AUTHORITY_BEARER_ENV]) ||
    hasConfiguredValue(processEnv[REPLY_AUTHORITY_BEARER_ENV]);
  const hasStaticFile =
    hasConfiguredValue(baseEnv?.[REPLY_AUTHORITY_TOKEN_FILE_ENV]) ||
    hasConfiguredValue(processEnv[REPLY_AUTHORITY_TOKEN_FILE_ENV]);

  if (hasStaticBearer || hasStaticFile) {
    const resolved = { env: baseEnv, authScope: STATIC_AUTH_SCOPE };
    // A ticket file can provide its own base URL. A standalone bearer cannot.
    if (
      agent.skill.name === "smart-reply-agent" &&
      !hasStaticFile &&
      !hasConfiguredValue(baseEnv?.[REPLY_AUTHORITY_URL_ENV] ?? processEnv[REPLY_AUTHORITY_URL_ENV])
    ) {
      return {
        ...resolved,
        staticAuthIssue: {
          category: "env",
          code: "missing_required_env",
          name: REPLY_AUTHORITY_URL_ENV,
          message: "使用静态 Bearer 授权时必须配置 REPLY_AUTHORITY_URL。",
        },
      };
    }
    return resolved;
  }

  if (options.hostBridge !== undefined || hasHostAuthBridgeConfig()) {
    const hostBridge = options.hostBridge ?? createCapturedHostAuthBridgeClient();
    if (hostBridge === undefined) {
      throw new RollAccountError(
        "host_auth_bridge_invalid",
        "宿主认证桥接不可用，已拒绝回退至 CLI 登录态。",
      );
    }
    return resolveHostBridgeAgentRuntimeEnv(
      agent,
      baseEnv,
      processEnv,
      supportsOptionalToken,
      hostBridge,
      options,
    );
  }

  const accountService = options.accountService ?? getRollAccountService();
  const tokenProvider = options.tokenProvider ?? getRollReplyAuthorityTokenProvider();

  if (supportsOptionalToken) {
    const hasStaticKeysSource =
      hasConfiguredValue(baseEnv?.[REPLY_AUTHORITY_KEYS_URL_ENV]) ||
      hasConfiguredValue(processEnv[REPLY_AUTHORITY_KEYS_URL_ENV]) ||
      hasConfiguredValue(baseEnv?.[REPLY_AUTHORITY_URL_ENV]) ||
      hasConfiguredValue(processEnv[REPLY_AUTHORITY_URL_ENV]);
    const initialAccount = await readLocalAccountSnapshot(accountService, options.signal);
    const connectedAuthScope = initialAccount.authScope;
    const env = { ...baseEnv, [REPLY_AUTHORITY_TOKEN_FILE_ENV]: tokenProvider.getTokenFilePath() };
    return {
      env,
      authScope: connectedAuthScope,
      async prepareToolCall(signal, toolName) {
        const mode = getOptionalReplyAuthorityToolMode(agent, toolName, hasStaticKeysSource);
        if (mode === "skip") {
          return undefined;
        }
        const currentAccount = await readLocalAccountSnapshot(accountService, signal);
        if (
          connectedAuthScope !== CLI_ANONYMOUS_AUTH_SCOPE &&
          currentAccount.authScope !== connectedAuthScope
        ) {
          if (mode === "best-effort") {
            return undefined;
          }
          throw new RollAccountError(
            "session_changed",
            "Roll 登录会话已变更，请重新打开会话后重试。",
            409,
          );
        }
        if (!currentAccount.signedIn) {
          return undefined;
        }
        if (mode === "best-effort") {
          try {
            await tokenProvider.ensureToken(signal ? { signal } : undefined);
          } catch {
            // Optional pre-warm calls must not block generic or candidate-reading tools.
          }
          return undefined;
        }
        await tokenProvider.ensureToken(signal ? { signal } : undefined);
        return undefined;
      },
    };
  }

  const account = await readLocalAccountSnapshot(accountService, options.signal);
  if (!account.signedIn) {
    return { env: baseEnv, authScope: account.authScope };
  }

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
      authScope: account.authScope,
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
    return { env: baseEnv, authScope: account.authScope };
  }
}

export function getAgentRuntimeIssues(
  agent: RegisteredAgent,
  resolved: ResolvedAgentRuntimeEnv,
): readonly AskRuntimeIssue[] {
  const name = agent.skill.name;
  const report = inspectAgentEnvRequirements(name, agent.skill.env, { [name]: resolved.env ?? {} });
  const missing = getMissingAgentEnvRuntimeIssues(report);
  const issue = resolved.staticAuthIssue;
  if (issue && !missing.some((item) => item.name === issue.name)) {
    return [...missing, issue];
  }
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
  { prepareToolCall, staticAuthIssue }: ResolvedAgentRuntimeEnv,
): Pick<Client, "callTool"> {
  if (!prepareToolCall && !staticAuthIssue) return client;
  return {
    async callTool(params, resultSchema, requestOptions) {
      if (shouldSkipRuntimeReadinessForTool(params.name)) {
        return client.callTool(params, resultSchema, requestOptions);
      }
      if (staticAuthIssue) throw new Error(staticAuthIssue.message);
      const signal = requestOptions?.signal;
      const env = await prepareToolCall?.(signal, params.name);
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

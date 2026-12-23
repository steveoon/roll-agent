import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getAgentEnv,
  getAgentEnvFromAgentsConfig,
  hasUnresolvedEnvPlaceholder,
} from "../config/helpers.ts";
import type { RollConfig } from "../config/schema.ts";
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
  readonly usedRollAccountToken: boolean;
  readonly refreshBeforeToolCall?: (signal?: AbortSignal) => Promise<void>;
}

export interface ResolveAgentRuntimeEnvOptions {
  readonly config?: RollConfig;
  readonly agentsConfig?: RollConfig["agents"];
  readonly processEnv?: NodeJS.ProcessEnv;
  readonly accountService?: Pick<RollAccountService, "whoami">;
  readonly tokenProvider?: Pick<RollReplyAuthorityTokenProvider, "ensureToken">;
  readonly signal?: AbortSignal;
  /**
   * When true, transient/permission errors during dynamic token exchange are swallowed
   * and reported via onIssue instead of throwing (useful for diagnostics or best-effort bootstrap).
   */
  readonly softFail?: boolean;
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
    return { env: baseEnv, usedRollAccountToken: false };
  }

  const processEnv = options.processEnv ?? process.env;
  const hasStaticToken =
    hasConfiguredValue(baseEnv?.[REPLY_AUTHORITY_BEARER_ENV]) ||
    hasConfiguredValue(baseEnv?.[REPLY_AUTHORITY_TOKEN_FILE_ENV]) ||
    hasConfiguredValue(processEnv[REPLY_AUTHORITY_BEARER_ENV]) ||
    hasConfiguredValue(processEnv[REPLY_AUTHORITY_TOKEN_FILE_ENV]);

  if (hasStaticToken) {
    return { env: baseEnv, usedRollAccountToken: false };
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
    return { env: baseEnv, usedRollAccountToken: false };
  }

  const tokenProvider = options.tokenProvider ?? getRollReplyAuthorityTokenProvider();
  try {
    const token = await tokenProvider.ensureToken(
      options.signal ? { signal: options.signal } : undefined,
    );
    const hasStaticUrl =
      hasConfiguredValue(baseEnv?.[REPLY_AUTHORITY_URL_ENV]) ||
      hasConfiguredValue(processEnv[REPLY_AUTHORITY_URL_ENV]);

    const mergedEnv: Record<string, string> = {
      ...(baseEnv ?? {}),
      ...(hasStaticUrl ? {} : { [REPLY_AUTHORITY_URL_ENV]: token.baseUrl }),
      [REPLY_AUTHORITY_TOKEN_FILE_ENV]: token.tokenFilePath,
      // Also populate REPLY_AUTHORITY_BEARER_TOKEN for backwards compatibility with older
      // installed smart-reply-agent packages that predate REPLY_AUTHORITY_TOKEN_FILE.
      [REPLY_AUTHORITY_BEARER_ENV]: token.accessToken,
    };

    return {
      env: mergedEnv,
      usedRollAccountToken: true,
      refreshBeforeToolCall: async (signal?: AbortSignal) => {
        await tokenProvider.ensureToken(signal ? { signal } : undefined);
      },
    };
  } catch (error) {
    if (options.softFail) {
      const message = error instanceof Error ? error.message : String(error);
      options.onIssue?.(message);
      return { env: baseEnv, usedRollAccountToken: false };
    }
    throw error;
  }
}

export function wrapClientWithToolCallPrep(
  client: Pick<Client, "callTool">,
  prepare: (signal?: AbortSignal) => Promise<void>,
): Pick<Client, "callTool"> {
  return {
    async callTool(params, resultSchema, requestOptions) {
      await prepare(requestOptions?.signal);
      return client.callTool(params, resultSchema, requestOptions);
    },
  };
}

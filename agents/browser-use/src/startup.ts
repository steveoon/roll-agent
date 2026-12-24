import { resolveReplyAuthorityKeysUrl } from "@roll-agent/reply-authority-client";
import type { AgentLogger } from "@roll-agent/sdk";
import { preloadReplyAuthorityKeys } from "./reply-authority/key-store.ts";
import { initializeReplyFeedbackOutbox } from "./reply-authority/reply-feedback-outbox.ts";
import { loadBrowserInstancesConfigFromEnv, loadRuntimeConfigFromEnv } from "./runtime-config.ts";
import { initializeBrowserWorkflows } from "./tools/browser-workflows.ts";
import { initRuntime, setReplyAuthorityKeysLoaded } from "./runtime-holder.ts";
import { loadBrowserUsePolicyFromEnv, setBrowserUsePolicy } from "./browser-use-policy.ts";

export interface BrowserUseStartupDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly logger: AgentLogger;
  readonly initializeOutbox?: typeof initializeReplyFeedbackOutbox;
  readonly initBrowserRuntime?: typeof initRuntime;
  readonly preloadKeys?: typeof preloadReplyAuthorityKeys;
  readonly setKeysLoaded?: typeof setReplyAuthorityKeysLoaded;
  readonly setPolicy?: typeof setBrowserUsePolicy;
}

export interface BrowserUseStartupResult {
  readonly outboxInitialized: boolean;
  readonly replyAuthorityKeysLoaded: boolean;
}

function hasNonEmptyEnv(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name]?.trim();
  return value !== undefined && value.length > 0;
}

/**
 * 仅当启用了 Reply Authority 相关配置（含已落盘服务地址的短期票据文件）时才在启动阶段预热双稿 feedback SQLite outbox；
 * 零招聘配置的通用网页浏览模式不启动后台 outbox 定时器，真正使用招聘回传能力时仍会按需懒初始化。
 */
export function shouldInitializeReplyFeedbackOutbox(env: NodeJS.ProcessEnv): boolean {
  return (
    hasNonEmptyEnv(env, "REPLY_AUTHORITY_URL") ||
    hasNonEmptyEnv(env, "REPLY_AUTHORITY_BEARER_TOKEN") ||
    hasNonEmptyEnv(env, "REPLY_FEEDBACK_OUTBOX_DB_PATH") ||
    resolveReplyAuthorityKeysUrl(env) !== undefined
  );
}

/**
 * 仅当能解析到 Reply Authority 公钥端点（显式 `REPLY_AUTHORITY_KEYS_URL`、`REPLY_AUTHORITY_URL`
 * 或含有效 `baseUrl` 的 `REPLY_AUTHORITY_TOKEN_FILE`）时才在启动阶段预热招聘回复验签公钥；
 * 零招聘配置或尚未换取过短期票据时跳过预热且不报 ERROR，确保通用网页浏览独立可用。
 */
export function shouldPreloadReplyAuthorityKeys(env: NodeJS.ProcessEnv): boolean {
  return resolveReplyAuthorityKeysUrl(env) !== undefined;
}

export async function bootstrapBrowserUseAgent(
  deps: BrowserUseStartupDeps,
): Promise<BrowserUseStartupResult> {
  const env = deps.env ?? process.env;
  const initializeOutbox = deps.initializeOutbox ?? initializeReplyFeedbackOutbox;
  const initBrowserRuntime = deps.initBrowserRuntime ?? initRuntime;
  const preloadKeys = deps.preloadKeys ?? preloadReplyAuthorityKeys;
  const setKeysLoaded = deps.setKeysLoaded ?? setReplyAuthorityKeysLoaded;
  const setPolicy = deps.setPolicy ?? setBrowserUsePolicy;

  await initializeBrowserWorkflows(env);
  setPolicy(loadBrowserUsePolicyFromEnv(env));

  let outboxInitialized = false;
  if (shouldInitializeReplyFeedbackOutbox(env)) {
    initializeOutbox({ logger: deps.logger });
    outboxInitialized = true;
  }

  await initBrowserRuntime(loadRuntimeConfigFromEnv(env), loadBrowserInstancesConfigFromEnv(env));

  let replyAuthorityKeysLoaded = false;
  if (shouldPreloadReplyAuthorityKeys(env)) {
    try {
      await preloadKeys();
      replyAuthorityKeysLoaded = true;
      setKeysLoaded(true);
    } catch (error) {
      replyAuthorityKeysLoaded = false;
      setKeysLoaded(false);
      deps.logger.error(
        `Failed to preload Reply Authority keys during startup; ` +
          `browser_status.replyAuthorityKeysLoaded=false. ` +
          `${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
    }
  } else {
    setKeysLoaded(false);
    deps.logger.info(
      "REPLY_AUTHORITY_KEYS_URL not configured; skipping Reply Authority key preload (generic browser tools remain available).",
    );
  }

  return {
    outboxInitialized,
    replyAuthorityKeysLoaded,
  };
}

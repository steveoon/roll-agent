import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { AgentContext, AgentLogger } from "@roll-agent/sdk";
import {
  bootstrapBrowserUseAgent,
  shouldInitializeReplyFeedbackOutbox,
  shouldPreloadReplyAuthorityKeys,
} from "./startup.ts";
import { getReplyAuthorityKeysLoaded, shutdownRuntime } from "./runtime-holder.ts";
import { browserStatus } from "./tools/browser-status.ts";
import { zhipinSendReply } from "./tools/zhipin-send-reply.ts";

function createTestLogger(): {
  readonly logger: AgentLogger;
  readonly infos: string[];
  readonly warnings: string[];
  readonly errors: string[];
} {
  const infos: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  return {
    logger: {
      debug: () => {},
      info: (msg) => infos.push(msg),
      warn: (msg) => warnings.push(msg),
      error: (msg) => errors.push(msg),
    },
    infos,
    warnings,
    errors,
  };
}

describe("browser-use-agent startup without recruitment configuration", () => {
  afterEach(async () => {
    await shutdownRuntime();
  });

  it("starts cleanly with zero recruitment env vars, skips outbox/key preload, and keeps generic tools usable", async () => {
    const emptyEnv: NodeJS.ProcessEnv = {};
    assert.equal(shouldInitializeReplyFeedbackOutbox(emptyEnv), false);
    assert.equal(shouldPreloadReplyAuthorityKeys(emptyEnv), false);

    const { logger, errors, infos } = createTestLogger();
    let outboxCalls = 0;
    let preloadCalls = 0;

    const result = await bootstrapBrowserUseAgent({
      env: emptyEnv,
      logger,
      initializeOutbox: () => {
        outboxCalls += 1;
      },
      preloadKeys: async () => {
        preloadCalls += 1;
      },
    });

    assert.equal(result.outboxInitialized, false);
    assert.equal(result.replyAuthorityKeysLoaded, false);
    assert.equal(outboxCalls, 0);
    assert.equal(preloadCalls, 0);
    assert.equal(errors.length, 0);
    assert.equal(getReplyAuthorityKeysLoaded(), false);
    assert.ok(infos.some((msg) => msg.includes("REPLY_AUTHORITY_KEYS_URL")));

    const ctx: AgentContext = {
      logger,
      llm: {
        generateText: async () => "",
      },
    };

    // 通用工具（如 browser_status）在零招聘配置启动后可直接工作
    const status = await browserStatus.execute({}, ctx);
    assert.equal(status.replyAuthorityKeysLoaded, false);
    assert.equal(status.playwrightAttached, false);

    // 招聘专用签名发送工具在未配置 REPLY_AUTHORITY_KEYS_URL 时才给出明确提示
    const sendResult = await zhipinSendReply.execute({ signedEnvelope: "dummy-envelope" }, ctx);
    assert.equal(sendResult.success, false);
    assert.match(sendResult.error ?? "", /REPLY_AUTHORITY_KEYS_URL/);
  });

  it("initializes outbox and preloads keys when recruitment envs are explicitly configured", async () => {
    const configuredEnv: NodeJS.ProcessEnv = {
      REPLY_AUTHORITY_URL: "https://reply-authority.example.com",
      REPLY_AUTHORITY_BEARER_TOKEN: "token-1",
      REPLY_AUTHORITY_KEYS_URL: "https://reply-authority.example.com/.well-known/keys",
    };
    assert.equal(shouldInitializeReplyFeedbackOutbox(configuredEnv), true);
    assert.equal(shouldPreloadReplyAuthorityKeys(configuredEnv), true);

    const { logger, errors } = createTestLogger();
    let outboxCalls = 0;
    let preloadCalls = 0;

    const result = await bootstrapBrowserUseAgent({
      env: configuredEnv,
      logger,
      initializeOutbox: () => {
        outboxCalls += 1;
      },
      preloadKeys: async () => {
        preloadCalls += 1;
      },
    });

    assert.equal(result.outboxInitialized, true);
    assert.equal(result.replyAuthorityKeysLoaded, true);
    assert.equal(outboxCalls, 1);
    assert.equal(preloadCalls, 1);
    assert.equal(errors.length, 0);
    assert.equal(getReplyAuthorityKeysLoaded(), true);
  });
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { AgentContext, AgentLogger } from "@roll-agent/sdk";
import {
  bootstrapBrowserUseAgent,
  shouldInitializeReplyFeedbackOutbox,
  shouldPreloadReplyAuthorityKeys,
} from "./startup.ts";
import { getReplyAuthorityKeysLoaded, shutdownRuntime } from "./runtime-holder.ts";
import { resetReplyAuthorityKeyStoreForTests } from "./reply-authority/key-store.ts";
import { browserStatus } from "./tools/browser-status.ts";
import { zhipinSendReply } from "./tools/zhipin-send-reply.ts";

const ORIGINAL_REPLY_AUTHORITY_ENV = {
  REPLY_AUTHORITY_URL: process.env.REPLY_AUTHORITY_URL,
  REPLY_AUTHORITY_BEARER_TOKEN: process.env.REPLY_AUTHORITY_BEARER_TOKEN,
  REPLY_AUTHORITY_KEYS_URL: process.env.REPLY_AUTHORITY_KEYS_URL,
  REPLY_AUTHORITY_TOKEN_FILE: process.env.REPLY_AUTHORITY_TOKEN_FILE,
};

function clearReplyAuthorityProcessEnv(): void {
  delete process.env.REPLY_AUTHORITY_URL;
  delete process.env.REPLY_AUTHORITY_BEARER_TOKEN;
  delete process.env.REPLY_AUTHORITY_KEYS_URL;
  delete process.env.REPLY_AUTHORITY_TOKEN_FILE;
}

function restoreReplyAuthorityProcessEnv(): void {
  for (const [key, value] of Object.entries(ORIGINAL_REPLY_AUTHORITY_ENV)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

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
    restoreReplyAuthorityProcessEnv();
    resetReplyAuthorityKeyStoreForTests();
    await shutdownRuntime();
  });

  it("starts cleanly with zero recruitment env vars, skips outbox/key preload, and keeps generic tools usable", async () => {
    clearReplyAuthorityProcessEnv();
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

  it("defers preload when REPLY_AUTHORITY_TOKEN_FILE does not exist yet and preloads once populated", async () => {
    const dir = mkdtempSync(join(tmpdir(), "browser-use-startup-token-"));
    try {
      const tokenPath = join(dir, "reply-authority-token.json");
      const tokenFileEnv: NodeJS.ProcessEnv = {
        REPLY_AUTHORITY_TOKEN_FILE: tokenPath,
      };
      assert.equal(shouldInitializeReplyFeedbackOutbox(tokenFileEnv), false);
      assert.equal(shouldPreloadReplyAuthorityKeys(tokenFileEnv), false);

      writeFileSync(
        tokenPath,
        JSON.stringify({
          accessToken: "short-jwt",
          baseUrl: "https://reply-authority.example.com",
          expiresAt: Date.now() - 10_000,
        }),
      );
      assert.equal(shouldInitializeReplyFeedbackOutbox(tokenFileEnv), true);
      assert.equal(shouldPreloadReplyAuthorityKeys(tokenFileEnv), true);

      const { logger, errors } = createTestLogger();
      let outboxCalls = 0;
      let preloadCalls = 0;

      const result = await bootstrapBrowserUseAgent({
        env: tokenFileEnv,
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
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

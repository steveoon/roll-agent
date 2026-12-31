import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentSession, SessionEvent } from "@roll-agent/runtime";
import { CHAT_PHASES } from "./state.ts";
import { ChatSessionRunner } from "./session-runner.ts";

function waitForState(
  runner: ChatSessionRunner,
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error("Timed out waiting for ChatSessionRunner state"));
    }, timeoutMs);
    const unsubscribe = runner.subscribe(() => {
      if (predicate()) {
        clearTimeout(timer);
        unsubscribe();
        resolve();
      }
    });
  });
}

describe("ChatSessionRunner", () => {
  it("streams assistant deltas and commits final message without React", async () => {
    let userInputAvailable: boolean | undefined;
    const session = {
      id: "sess-1",
      setUserInputAvailable(available: boolean) {
        userInputAvailable = available;
      },
      async *send(): AsyncIterable<SessionEvent> {
        yield { type: "message-start", messageId: "m-1" };
        yield { type: "text-delta", delta: "你好，" };
        yield { type: "text-delta", delta: "世界！" };
        yield {
          type: "message-finish",
          text: "你好，世界！",
          totalUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
      cancel: () => false,
      approve: () => true,
      reject: () => true,
    } as unknown as AgentSession;

    const runner = new ChatSessionRunner(session, {
      model: "gpt-5",
      contextWindow: 128_000,
      streamFlushMs: 0,
    });
    runner.start();
    assert.equal(userInputAvailable, true);

    runner.submit("打个招呼");
    await waitForState(
      runner,
      () => runner.getState().phase === CHAT_PHASES.idle && !runner.isBusy(),
    );

    const history = runner.getState().history;
    assert.equal(history.length, 2);
    assert.deepEqual(
      history.map((item) => item.kind),
      ["user", "assistant"],
    );
    assert.equal(history[1]?.kind === "assistant" ? history[1].text : "", "你好，世界！");

    runner.dispose();
    assert.equal(userInputAvailable, false);
  });

  it("bridges tool confirmation approval and auto-rejects on deadline expiry", async () => {
    const decisions: string[] = [];

    const session = {
      id: "sess-confirm",
      async *send(): AsyncIterable<SessionEvent> {
        yield { type: "message-start", messageId: "m-2" };
        yield {
          type: "confirmation-required",
          approvalId: "ap-1",
          agentName: "shell",
          toolName: "exec",
          input: { command: "ls" },
          reason: "测试确认",
          expiresAt: new Date(Date.now() + 5000).toISOString(),
        };
        yield {
          type: "confirmation-required",
          approvalId: "ap-2",
          agentName: "shell",
          toolName: "exec",
          input: { command: "pwd" },
          reason: "测试超时",
          expiresAt: new Date(Date.now() + 40).toISOString(),
        };
        yield { type: "message-finish", text: "完成" };
      },
      approve(approvalId: string, scope?: "session") {
        decisions.push(`approve:${approvalId}:${scope ?? "once"}`);
        return true;
      },
      reject(approvalId: string, reason?: string) {
        decisions.push(`reject:${approvalId}:${reason ?? ""}`);
        return true;
      },
      cancel: () => false,
    } as unknown as AgentSession;

    const runner = new ChatSessionRunner(session, {
      model: "gpt-5",
      contextWindow: 128_000,
      streamFlushMs: 0,
    });
    runner.start();
    runner.submit("执行两个工具");

    await waitForState(runner, () => runner.getState().pendingConfirm?.approvalId === "ap-1");
    assert.equal(runner.getState().phase, CHAT_PHASES.confirm);
    runner.resolveConfirm({ approved: true, scope: "session" });

    await waitForState(
      runner,
      () => runner.getState().phase === CHAT_PHASES.idle && !runner.isBusy(),
    );

    assert.deepEqual(decisions, ["approve:ap-1:session", "reject:ap-2:审批请求已超时"]);
    runner.dispose();
  });

  it("cancels in-flight preparation and notifies the submitting editor", async () => {
    let preparationCancelled = false;
    const session = {
      id: "sess-cancel",
      async *send(): AsyncIterable<SessionEvent> {
        throw new Error("should not reach session.send when preparation aborted");
      },
      cancel: () => false,
      approve: () => true,
      reject: () => true,
    } as unknown as AgentSession;

    const runner = new ChatSessionRunner(session, {
      model: "gpt-5",
      contextWindow: undefined,
      beforeSend: async (signal) => {
        await delay(500, undefined, { signal });
      },
    });
    runner.start();
    runner.submit("需要恢复的草稿", undefined, () => {
      preparationCancelled = true;
    });
    await delay(15);
    runner.cancel();

    await waitForState(
      runner,
      () => !runner.isBusy() && runner.getState().phase === CHAT_PHASES.idle,
    );
    assert.equal(preparationCancelled, true);
    runner.dispose();
  });
});

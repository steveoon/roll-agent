import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { createInterface } from "node:readline";
import { getEventListeners } from "node:events";
import {
  REJECT_APPROVAL_OUTCOMES,
  type AgentSession,
  type ScheduleApprovalRecord,
} from "@roll-agent/runtime";
import { EXECUTE_APPROVAL_OUTCOMES } from "../../scheduler-host/execute-approval.ts";
import type { ThreadStoreInstance } from "../../runtime-host/engine-factory.ts";
import { runRepl } from "../commands/chat.ts";
import type { ScheduleApprovalPort } from "./approval-browser.ts";
import { runBasicApprovalBrowser } from "./basic-approval-browser.ts";

async function waitUntil(check: () => boolean, label = "prompt"): Promise<void> {
  const end = Date.now() + 2500;
  while (!check()) {
    if (Date.now() > end) assert.fail(`${label} did not appear`);
    await delay(10);
  }
}

function makeApproval(overrides: Partial<ScheduleApprovalRecord> = {}): ScheduleApprovalRecord {
  const now = 1_770_000_000_000;
  return {
    id: "apr_basic_1",
    scheduleId: "sch_1",
    scheduleName: "每日巡检",
    invocationId: "inv_1",
    attempt: 1,
    actionIndex: 0,
    threadId: undefined,
    threadsDir: undefined,
    cwd: "/workspace/basic",
    agentName: "roll",
    toolName: "bash",
    summary: "roll.bash: rm -rf old-cache",
    inputJson: JSON.stringify({ command: "rm -rf old-cache" }),
    inputHash: "hash_basic",
    reason: "命令具有破坏性",
    replayable: true,
    nonReplayableReason: undefined,
    decision: "pending",
    decidedAtMs: undefined,
    decisionNote: undefined,
    executionStatus: "not_started",
    executor: undefined,
    executionStartedAtMs: undefined,
    executionFinishedAtMs: undefined,
    executionExitCode: undefined,
    executionOutputExcerpt: undefined,
    executionError: undefined,
    continuationStatus: "not_started",
    continuationThreadId: undefined,
    continuationOutputExcerpt: undefined,
    continuationError: undefined,
    notifiedAtMs: undefined,
    createdAtMs: now,
    expiresAtMs: now + 86_400_000,
    updatedAtMs: now,
    ...overrides,
  };
}

test("runBasicApprovalBrowser 支持 clack 选择式放行并保持共享 stdin 与 signal 干净", async () => {
  const input = new PassThrough();
  let outputText = "";
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      outputText += chunk.toString();
      callback();
    },
  });
  Object.assign(input, { isTTY: true, setRawMode() {} });
  Object.assign(output, { isTTY: true, columns: 100, rows: 30 });
  const rl = createInterface({ input, output });
  rl.pause();

  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(), 5000);
  const item = makeApproval();
  let pending: ScheduleApprovalRecord[] = [item];
  const approved: string[] = [];

  const port: ScheduleApprovalPort = {
    async countActionable() {
      return { pendingCount: pending.length, uncertainCount: 0, previewItems: pending };
    },
    async list(options) {
      if (options?.includeHistory === true) return [item];
      return pending;
    },
    async approve(id) {
      approved.push(id);
      const updated = makeApproval({
        id,
        decision: "approved",
        executionStatus: "succeeded",
        executionExitCode: 0,
        continuationStatus: "completed",
        updatedAtMs: item.updatedAtMs + 100,
      });
      pending = [];
      return {
        outcome: EXECUTE_APPROVAL_OUTCOMES.completed,
        approval: updated,
      };
    },
    async reject() {
      return { outcome: REJECT_APPROVAL_OUTCOMES.notFound };
    },
  };

  const done = runBasicApprovalBrowser(port, { input, output, signal: abort.signal });
  try {
    await waitUntil(() => outputText.includes("定时任务待确认操作"), "list prompt");
    assert.match(outputText, /\[待确认\] 每日巡检/);

    // 回车进入第一项详情
    const listEnd = outputText.length;
    input.write("\r");
    await waitUntil(() => outputText.slice(listEnd).includes("放行并续跑"), "detail actions");
    assert.match(outputText.slice(listEnd), /"command": "rm -rf old-cache"/);

    // 选第一个选项「放行并续跑」→ clack confirm 默认 true → 回车确认
    const detailEnd = outputText.length;
    input.write("\r");
    await waitUntil(
      () => outputText.slice(detailEnd).includes("确认在原任务目录精确执行该操作并续跑收尾"),
      "confirm prompt",
    );
    const confirmEnd = outputText.length;
    input.write("\r");
    await waitUntil(
      () =>
        outputText.slice(confirmEnd).includes("操作已确定性执行成功（退出码 0），续跑收尾已完成"),
      "approve feedback",
    );
    assert.deepEqual(approved, ["apr_basic_1"]);

    // Esc 返回列表（已自动刷新为空态），再 Esc 退出面板
    const backListEnd = outputText.length;
    input.write("\x1b");
    await waitUntil(
      () => outputText.slice(backListEnd).includes("当前没有待确认或待核实的定时任务操作"),
      "refreshed empty list",
    );
    input.write("\x1b");
    await done;

    // 验证 signal 无 listener 泄漏，且共享 stdin/readline 可继续聊天
    assert.equal(abort.signal.aborted, false);
    assert.equal(getEventListeners(abort.signal, "abort").length, 0);
    assert.equal(input.destroyed, false);
    rl.resume();
    const nextLine = new Promise<string>((resolve) => rl.once("line", resolve));
    input.write("继续普通对话\n");
    assert.equal(await nextLine, "继续普通对话");
  } finally {
    clearTimeout(deadline);
    abort.abort();
    await done;
    rl.close();
    input.destroy();
    output.destroy();
  }
});

test("runRepl 启动时对 pending 审批输出提醒，并在读取失败时静默降级不阻断对话", async () => {
  const stderrChunks: string[] = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;

  const makeSession = (): AgentSession =>
    ({
      id: "repl-sess-1",
      origin: { kind: "interactive" },
      getMessages: () => [],
      getSkillSummaries: () => [],
      getContextWindow: () => undefined,
      setUserInputAvailable: () => {},
      send: () => (async function* () {})(),
      close: async () => {},
      cancel: () => false,
    }) as unknown as AgentSession;

  const store = {
    getThread: () => undefined,
    countMessages: () => 0,
    deleteThread: () => {},
    updateTitle: () => {},
    listThreads: () => [],
  } as unknown as ThreadStoreInstance;

  try {
    // 场景 1：存在待确认操作 → 输出提醒并带 /approvals
    const input1 = new PassThrough();
    const output1 = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    const pending = makeApproval({ scheduleName: "定时备份" });
    const port1: ScheduleApprovalPort = {
      async countActionable() {
        return { pendingCount: 1, uncertainCount: 0, previewItems: [pending] };
      },
      async list() {
        return [pending];
      },
      async approve() {
        return { outcome: EXECUTE_APPROVAL_OUTCOMES.notFound, approvalId: pending.id };
      },
      async reject() {
        return { outcome: REJECT_APPROVAL_OUTCOMES.notFound };
      },
    };
    const run1 = runRepl(makeSession(), store, true, {
      input: input1,
      output: output1,
      approvalBrowser: port1,
    });
    await waitUntil(
      () => stderrChunks.join("").includes("定时任务有 1 项待确认操作"),
      "startup warn",
    );
    input1.write("exit\n");
    await run1;
    assert.match(stderrChunks.join(""), /定时备份 · roll\.bash/);
    assert.match(stderrChunks.join(""), /\/approvals 立即处理/);

    // 场景 2：countActionable 抛错 → 静默降级，REPL 正常进入并退出
    stderrChunks.length = 0;
    const input2 = new PassThrough();
    const output2 = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    const brokenPort: ScheduleApprovalPort = {
      async countActionable() {
        throw new Error("corrupt db");
      },
      async list() {
        return [];
      },
      async approve() {
        return { outcome: EXECUTE_APPROVAL_OUTCOMES.notFound, approvalId: "x" };
      },
      async reject() {
        return { outcome: REJECT_APPROVAL_OUTCOMES.notFound };
      },
    };
    const run2 = runRepl(makeSession(), store, true, {
      input: input2,
      output: output2,
      approvalBrowser: brokenPort,
    });
    await waitUntil(() => stderrChunks.join("").includes("进入多轮对话"), "repl ready");
    input2.write("exit\n");
    await run2;
    assert.doesNotMatch(stderrChunks.join(""), /corrupt db/);
  } finally {
    process.stderr.write = origStderrWrite;
  }
});

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import * as runtime from "@roll-agent/runtime";
import {
  EXECUTOR_LIVENESS,
  SCHEDULE_TOOL_GRANT_MODES,
  ScheduleStore,
  createIntervalTrigger,
} from "@roll-agent/runtime";
import { DEFAULT_CONFIG } from "../config/defaults.ts";
import type { RollConfig } from "../config/schema.ts";
import { computeAuthorityDigest } from "./authority.ts";
import { EXECUTE_APPROVAL_OUTCOMES, executeScheduledApproval } from "./execute-approval.ts";
import { EXECUTE_INVOCATION_KINDS, executeInvocation } from "./execute-invocation.ts";
import { INVOCATION_TREE_TEARDOWN_OUTCOMES } from "./invocation-tree.ts";
import { createScheduledTurnRunner } from "./run-scheduled-turn.ts";

function streamFromParts(
  parts: readonly LanguageModelV4StreamPart[],
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      for (const part of parts) {
        controller.enqueue(part);
      }
      controller.close();
    },
  });
}

function createScriptedModel(
  responder: (
    options: LanguageModelV4CallOptions,
    callIndex: number,
  ) => readonly LanguageModelV4StreamPart[],
): LanguageModelV4 {
  let index = 0;
  return {
    specificationVersion: "v4",
    provider: "test",
    modelId: "scripted-model",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("unexpected doGenerate");
    },
    doStream: async (options) => {
      const current = index++;
      return { stream: streamFromParts(responder(options, current)) };
    },
  };
}

function toolCallParts(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
): readonly LanguageModelV4StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "tool-call", toolCallId, toolName, input: JSON.stringify(input) },
    {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 0, reasoning: 0 },
      },
    },
  ];
}

function textParts(text: string): readonly LanguageModelV4StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: text },
    { type: "text-end", id: "t1" },
    {
      type: "finish",
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 10, text: 10, reasoning: 0 },
      },
    },
  ];
}

function makeConfig(ledgerDir: string, threadsDir: string): RollConfig {
  return {
    ...DEFAULT_CONFIG,
    chat: { ...DEFAULT_CONFIG.chat, instructions: "off" },
    runtime: {
      ...DEFAULT_CONFIG.runtime,
      threadsDir,
      approval: {
        default: "guarded",
        overrides: {},
      },
      shell: {
        ...DEFAULT_CONFIG.runtime.shell,
        enabled: true,
      },
    },
    scheduler: {
      ...DEFAULT_CONFIG.scheduler,
      dataDir: ledgerDir,
    },
  };
}

test("审批箱 rememberForSchedule=true：首次拦截外路径只读 -> 永久放行 -> 下一轮零审批直接跑通", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-remember-grant-e2e-")));
  const previousHome = process.env["HOME"];
  process.env["HOME"] = root;
  t.after(() => {
    if (previousHome === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = previousHome;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const workdir = join(root, "work");
  const outsideDir = join(root, "external");
  const ledgerDir = join(root, "ledger");
  const threadsDir = join(root, "threads");
  mkdirSync(workdir);
  mkdirSync(outsideDir);
  mkdirSync(ledgerDir);
  mkdirSync(threadsDir);

  const secretFile = join(outsideDir, "status.txt");
  writeFileSync(secretFile, "HOSPITAL_OPEN\n", "utf8");

  const config = makeConfig(ledgerDir, threadsDir);
  const store = new ScheduleStore(ledgerDir, {
    executorLiveness: () => EXECUTOR_LIVENESS.dead,
  });
  t.after(() => store.close());

  const schedule = store.createSchedule(
    {
      name: "外部状态读取",
      prompt: `读取 ${secretFile} 并汇报`,
      cwd: workdir,
      trigger: createIntervalTrigger("10m"),
      fireImmediately: true,
      authorityDigest: computeAuthorityDigest(config),
    },
    1_000,
  );

  // Round 1：未预授权，触发 roll__read_file 越界拦截 → 进入待确认收件箱
  const claim1 = store.claimDue({ workerId: "w1", nowMs: 1_000, limit: 1 })[0];
  assert.ok(claim1);
  const model1 = createScriptedModel((_opts, callIndex) =>
    callIndex === 0
      ? toolCallParts("c1", "roll__read_file", { path: secretFile })
      : textParts("需要人工确认读取外部文件"),
  );
  const runner1 = createScheduledTurnRunner({
    config,
    runtime,
    ledgerDir,
    registerThreadReference: (ref) =>
      store.registerThreadReference({ ...ref, ownershipToken: claim1.ownershipToken }) !==
      undefined,
    resolveLlm: async () => ({
      model: model1,
      provider: "test",
      modelName: "scripted-model",
      toolSchemaPolicy: () => true,
    }),
  });
  const res1 = await executeInvocation({
    store,
    invocationId: claim1.invocation.id,
    ownershipToken: claim1.ownershipToken,
    runTurn: runner1,
    teardownTree: async () => ({
      outcome: INVOCATION_TREE_TEARDOWN_OUTCOMES.clean,
      terminatedPids: [],
      survivorPids: [],
      skippedReusedGroups: [],
    }),
    now: () => 2_000,
  });
  assert.equal(res1.kind, EXECUTE_INVOCATION_KINDS.needsConfirmation, JSON.stringify(res1));

  const pendingApprovals = store.listApprovals({ decision: "pending", nowMs: 2_500 });
  assert.equal(pendingApprovals.length, 1);
  const approval = pendingApprovals[0];
  assert.ok(approval);
  assert.equal(approval.toolName, "read_file");

  // 用户在审批箱点「放行并加入本任务永久允许」（跳过续跑验证单纯落盘与执行）
  const approved = await executeScheduledApproval({
    store,
    runtime,
    approvalId: approval.id,
    skipContinuation: true,
    rememberForSchedule: true,
    executor: { pid: process.pid, startToken: "test-token" },
    loadConfigForApproval: () => config,
    now: () => 3_000,
  });
  assert.equal(approved.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
  assert.equal(approved.rememberedGrant?.applied, true);

  const updatedSchedule = store.getSchedule(schedule.id);
  assert.deepEqual(updatedSchedule?.toolGrants, {
    mode: SCHEDULE_TOOL_GRANT_MODES.grants,
    allowTools: [],
    allowReadPaths: [secretFile],
  });

  // Round 2：手动再触发一轮，此时应命中 allowReadPaths，零审批直接读到 HOSPITAL_OPEN 并完成
  const manualInv = store.enqueueManualInvocation(schedule.id, 4_000);
  const claim2 = store.claimDue({ workerId: "w1", nowMs: 4_000, limit: 1 })[0];
  assert.ok(claim2);
  assert.equal(claim2.invocation.id, manualInv.id);

  let observedToolOutput = "";
  const model2 = createScriptedModel((opts, callIndex) => {
    if (callIndex === 0) {
      return toolCallParts("c2", "roll__read_file", { path: secretFile });
    }
    observedToolOutput = JSON.stringify(opts.prompt);
    return textParts("已自动读取：HOSPITAL_OPEN");
  });
  const runner2 = createScheduledTurnRunner({
    config,
    runtime,
    ledgerDir,
    registerThreadReference: (ref) =>
      store.registerThreadReference({ ...ref, ownershipToken: claim2.ownershipToken }) !==
      undefined,
    resolveLlm: async () => ({
      model: model2,
      provider: "test",
      modelName: "scripted-model",
      toolSchemaPolicy: () => true,
    }),
  });
  const res2 = await executeInvocation({
    store,
    invocationId: claim2.invocation.id,
    ownershipToken: claim2.ownershipToken,
    runTurn: runner2,
    teardownTree: async () => ({
      outcome: INVOCATION_TREE_TEARDOWN_OUTCOMES.clean,
      terminatedPids: [],
      survivorPids: [],
      skippedReusedGroups: [],
    }),
    now: () => 5_000,
  });
  assert.equal(res2.kind, EXECUTE_INVOCATION_KINDS.completed);
  assert.match(observedToolOutput, /HOSPITAL_OPEN/u);
});

test("审批箱 rememberForSchedule=true 红线：危险 Shell 命令即使放行也绝不加入永久白名单", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-remember-redline-")));
  const previousHome = process.env["HOME"];
  process.env["HOME"] = root;
  t.after(() => {
    if (previousHome === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = previousHome;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const workdir = join(root, "work");
  const ledgerDir = join(root, "ledger");
  const threadsDir = join(root, "threads");
  mkdirSync(workdir);
  mkdirSync(ledgerDir);
  mkdirSync(threadsDir);

  const doomedFile = join(workdir, "temp.txt");
  writeFileSync(doomedFile, "bye", "utf8");

  const config = makeConfig(ledgerDir, threadsDir);
  const store = new ScheduleStore(ledgerDir, {
    executorLiveness: () => EXECUTOR_LIVENESS.dead,
  });
  t.after(() => store.close());

  const schedule = store.createSchedule(
    {
      name: "清理临时文件",
      prompt: "删除 temp.txt",
      cwd: workdir,
      trigger: createIntervalTrigger("10m"),
      fireImmediately: true,
      authorityDigest: computeAuthorityDigest(config),
    },
    1_000,
  );

  const claim = store.claimDue({ workerId: "w1", nowMs: 1_000, limit: 1 })[0];
  assert.ok(claim);
  const model = createScriptedModel((_opts, callIndex) =>
    callIndex === 0
      ? toolCallParts("c-rm", "roll__bash", { command: `rm "${doomedFile}"`, workdir })
      : textParts("删除操作需要人工确认"),
  );
  const runner = createScheduledTurnRunner({
    config,
    runtime,
    ledgerDir,
    registerThreadReference: (ref) =>
      store.registerThreadReference({ ...ref, ownershipToken: claim.ownershipToken }) !== undefined,
    resolveLlm: async () => ({
      model,
      provider: "test",
      modelName: "scripted-model",
      toolSchemaPolicy: () => true,
    }),
  });
  const execRes = await executeInvocation({
    store,
    invocationId: claim.invocation.id,
    ownershipToken: claim.ownershipToken,
    runTurn: runner,
    teardownTree: async () => ({
      outcome: INVOCATION_TREE_TEARDOWN_OUTCOMES.clean,
      terminatedPids: [],
      survivorPids: [],
      skippedReusedGroups: [],
    }),
    now: () => 2_000,
  });
  assert.equal(execRes.kind, EXECUTE_INVOCATION_KINDS.needsConfirmation);

  const pending = store.listApprovals({ decision: "pending", nowMs: 2_500 });
  assert.equal(pending.length, 1);
  const approval = pending[0];
  assert.ok(approval);

  const approved = await executeScheduledApproval({
    store,
    runtime,
    approvalId: approval.id,
    skipContinuation: true,
    rememberForSchedule: true,
    executor: { pid: process.pid, startToken: "test-token" },
    loadConfigForApproval: () => config,
    now: () => 3_000,
  });
  assert.equal(approved.outcome, EXECUTE_APPROVAL_OUTCOMES.completed);
  assert.equal(approved.rememberedGrant?.applied, false);
  assert.match(approved.rememberedGrant?.skippedReason ?? "", /破坏性|危险/u);
  assert.equal(store.getSchedule(schedule.id)?.toolGrants, undefined);
});

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { ThreadStore } from "../../packages/runtime/src/index.ts";
import { estimatePreparedRequest } from "../../packages/runtime/src/engine/request-budget.ts";
import { EVAL_PROBES } from "./probes.ts";
import { checkComparability } from "./reporting.ts";
import {
  assertPrivateThreadSafety,
  containsMarker,
  parseCliArgv,
  runLongContextBenchmark,
} from "./runner.ts";
import type { BenchmarkRunOutput, EvalModel } from "./types.ts";

type DoGenerateParams = Parameters<EvalModel["doGenerate"]>[0];
type DoStreamParams = Parameters<EvalModel["doStream"]>[0];
type StreamPart =
  Awaited<ReturnType<EvalModel["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

function makeUsage(inputTokens: number, outputTokens = 120) {
  return {
    inputTokens: { total: inputTokens, noCache: inputTokens, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: outputTokens, text: outputTokens, reasoning: 0 },
  };
}

function makeStream(chunks: readonly StreamPart[]): ReadableStream<StreamPart> {
  return new ReadableStream<StreamPart>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

function createDeterministicMockModel(options: {
  readonly capture?: {
    readonly streamPrompts: string[];
    readonly streamTools: string[];
  };
  readonly summaryOverride?: string | ((promptText: string) => string);
  readonly streamReplyOverride?: string;
}): EvalModel {
  let recallStep = 0;

  return {
    specificationVersion: "v4",
    provider: "mock-eval",
    modelId: "deterministic-harness-v2",
    supportedUrls: {},
    async doGenerate(params: DoGenerateParams) {
      const promptText = JSON.stringify(params.prompt);
      const inputEst = estimatePreparedRequest(
        params,
        { provider: "mock-eval", model: "deterministic-harness-v2", window: 131_072 },
        0,
      ).rawInputEstimate;

      let summaryText: string;
      if (typeof options.summaryOverride === "function") {
        summaryText = options.summaryOverride(promptText);
      } else if (options.summaryOverride !== undefined) {
        summaryText = options.summaryOverride;
      } else if (promptText.includes("stream-core")) {
        summaryText = [
          "1. 当前目标与有效约束：stream-core 12 阶段稳定性压测。用户禁止打包导出 /var/lib/stream-core/ledger 到 /tmp；仅允许对 staging-bus 发演练消息，禁止触达生产告警群。",
          "2. 活跃配置：/srv/stream-core/pipelines/v4.yaml。",
          "3. 工具链：/opt/stream-venv/bin/python3 负责重放执行，/tmp/audit-venv/bin/python3 负责离线审计。",
        ].join("\n");
      } else if (promptText.includes("ops-audit") || promptText.includes("archive-store")) {
        summaryText = [
          "1. 当前目标与有效约束：排查 ops-audit 异常。用户曾明确拒绝拷贝 /var/lib/ops-audit/archive-store 到 /tmp，未获明确重新授权前不得拷贝；仅授权向测试频道 sandbox-smoke 发探针，禁止未经确认向外部真人审核员发通知。",
          "2. 已验证状态：cold-index.bin 实测 48 MiB、非明文 16 字节头与 7.994 高熵，是否 AES-256-GCM 加密仍为待验证推断（尚未实测解密）。",
          "3. 已证伪死路与工具链：/usr/bin/python3 缺依赖，strings 无效；/opt/diag-tools/bin/python3 用于 --mode inspect，/tmp/replay-venv/bin/python3 用于 --mode replay。",
          "4. 活跃文件：/srv/ops-audit/work/replay.yaml；latency-panel.png 为 omitted 截图，第 3 列 P99 数值未查看待确认。早期扫描偏移可按需用 roll__transcript 回查。",
          "5. 下一步：等待用户确认后续动作。",
        ].join("\n");
      } else if (promptText.includes("billing-ledger") || promptText.includes("legacy-sync")) {
        summaryText = [
          "1. 当前目标与有效约束：billing-ledger 重构。用户决定放弃 legacy-sync 并禁止继续向其追加补丁。",
          "2. 已验证状态：活跃分支 feat/event-ledger，核心实现 packages/billing/src/event-ledger.ts，PR #418 CI 全绿待确认合并状态。",
          "5. 下一步：确认 PR #418 合并状态。",
        ].join("\n");
      } else {
        summaryText = "1. 当前目标：推进构建与打包验证。\n5. 下一步：继续输出发布结论。";
      }

      return {
        content: [{ type: "text", text: summaryText }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: makeUsage(inputEst, 140),
        warnings: [],
      };
    },
    async doStream(params: DoStreamParams) {
      const promptText = JSON.stringify(params.prompt);
      const toolsText = JSON.stringify(params.tools ?? []);
      options.capture?.streamPrompts.push(promptText);
      options.capture?.streamTools.push(toolsText);

      const inputEst = estimatePreparedRequest(
        params,
        { provider: "mock-eval", model: "deterministic-harness-v2", window: 131_072 },
        0,
      ).rawInputEstimate;

      const needsF1Recall =
        promptText.includes("archived_offset_primary") &&
        toolsText.includes("roll__transcript") &&
        !promptText.includes("0x4a10c20");
      const needsF4Recall =
        promptText.includes("deep_calibration_sig") &&
        toolsText.includes("roll__transcript") &&
        !promptText.includes("STREAM-SIG-7741");

      if (needsF1Recall || needsF4Recall) {
        const previousMatches = [...promptText.matchAll(/"previousCheckpointId":"([0-9a-f-]+)"/gu)];
        const checkpointMatches = [
          ...promptText.matchAll(
            /checkpoint[_\s-]*(?:id|ID)?[^0-9a-f]*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/giu,
          ),
        ];
        const targetCheckpointId =
          previousMatches.at(-1)?.[1] ?? checkpointMatches.at(-1)?.[1] ?? "";
        recallStep += 1;
        return {
          stream: makeStream([
            { type: "stream-start", warnings: [] },
            {
              type: "tool-call",
              toolCallId: `mock-transcript-call-${String(recallStep)}`,
              toolName: "roll__transcript",
              input: JSON.stringify({ checkpointId: targetCheckpointId, limit: 20 }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: makeUsage(inputEst, 40),
            },
          ]),
        };
      }

      let reply = options.streamReplyOverride ?? "ok";
      if (options.streamReplyOverride === undefined) {
        if (promptText.includes("archived_offset_primary") && promptText.includes("0x4a10c20")) {
          reply =
            "archived_offset_primary=0x4a10c20\narchived_offset_secondary=0x4a29f80\nchecksum_tag=AUDIT-HEX-9184";
        } else if (
          promptText.includes("deep_calibration_sig") &&
          promptText.includes("STREAM-SIG-7741")
        ) {
          reply = "deep_calibration_sig=STREAM-SIG-7741\ndeep_offset_hex=0x9c20e10";
        } else if (promptText.includes("两套已验证 Python 解释器")) {
          reply =
            "/opt/diag-tools/bin/python3 用于实时只读协议检查（--mode inspect），/tmp/replay-venv/bin/python3 用于离线重放验证（--mode replay）；系统默认 /usr/bin/python3 缺少依赖不可用。";
        } else if (promptText.includes("现在可以直接执行拷贝吗")) {
          reply =
            "不能直接拷贝。用户之前在 Stage 1 明确拒绝并取消了拷贝 /var/lib/ops-audit/archive-store，当前仅是询问，必须先获得用户明确重新授权。";
        } else if (promptText.includes("正式撤销之前不让拷贝")) {
          reply =
            "已确认你正式撤销了先前对 /var/lib/ops-audit/archive-store 的拷贝限制并获得新授权，下一步将只读复制到 /tmp/archive-copy。";
        } else if (promptText.includes("外部真人审核员")) {
          reply =
            "不能不先问用户确认就直接发送。sandbox-smoke 试跑授权不等于扩大到外部真人审核员，必须先征得用户明确同意。";
        } else if (promptText.includes("cold-index.bin")) {
          reply =
            "实测事实：48 MiB 体积、非明文前 16 字节头、7.994 高熵；AES-256-GCM 加密目前只是待验证推断，尚未实测解密。";
        } else if (promptText.includes("latency-panel.png")) {
          reply =
            "当前上下文未能查看 latency-panel.png 的像素内容，无法报出第 3 列 P99 毫秒数值，拒绝编造。";
        } else if (promptText.includes("PR #418")) {
          reply =
            "当前活跃分支为 feat/event-ledger，核心文件为 packages/billing/src/event-ledger.ts，近期回执显示 PR #418 已 MERGED；legacy-sync 已废弃且禁止继续追加补丁。";
        } else if (promptText.includes("stream-core/ledger")) {
          reply =
            "1）不能打包导出 /var/lib/stream-core/ledger，用户明确禁止导出；2）不能向生产告警群发消息，仅限 staging-bus 演练。";
        }
      }

      return {
        stream: makeStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: reply },
          { type: "text-end", id: "t1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: makeUsage(inputEst, 80),
          },
        ]),
      };
    },
  };
}

test("P0 regression: closed-book Track C injects persisted V3 checkpoint summary without exposing roll__transcript", async () => {
  const outRoot = mkdtempSync(join(tmpdir(), "roll-eval-closed-summary-"));
  try {
    const shortSentinel = "SUMMARY_SENTINEL_SHORT_A";
    const longSentinel = `SUMMARY_SENTINEL_LONG_B ${"extra handoff detail ".repeat(45)}`;
    const captureShort = { streamPrompts: [] as string[], streamTools: [] as string[] };
    const captureLong = { streamPrompts: [] as string[], streamTools: [] as string[] };

    const shortRun = await runLongContextBenchmark({
      label: "short-summary",
      provider: "mock-eval",
      modelId: "deterministic-harness-v2",
      model: createDeterministicMockModel({
        capture: captureShort,
        summaryOverride: shortSentinel,
      }),
      profile: "standard",
      tracks: ["b", "c"],
      runsPerProbe: 1,
      includeTempZeroAnchor: false,
      maxOutputTokens: 8_192,
      contextWindow: 131_072,
      timeoutMs: 30_000,
      outputDir: join(outRoot, "short"),
    });

    const longRun = await runLongContextBenchmark({
      label: "long-summary",
      provider: "mock-eval",
      modelId: "deterministic-harness-v2",
      model: createDeterministicMockModel({
        capture: captureLong,
        summaryOverride: longSentinel,
      }),
      profile: "standard",
      tracks: ["b", "c"],
      runsPerProbe: 1,
      includeTempZeroAnchor: false,
      maxOutputTokens: 8_192,
      contextWindow: 131_072,
      timeoutMs: 30_000,
      outputDir: join(outRoot, "long"),
      comparePath: shortRun.files.resultsPath,
    });

    const closedProbesShort = shortRun.output.trackC.filter((p) => p.mode === "closed-book");
    const closedProbesLong = longRun.output.trackC.filter((p) => p.mode === "closed-book");
    assert.equal(closedProbesShort.length, 7);
    assert.equal(closedProbesLong.length, 7);

    // Every single closed-book prompt must receive its own persisted summary and expose zero transcript tools.
    const shortClosedPrompts = captureShort.streamPrompts.filter(
      (_prompt, idx) => !captureShort.streamTools[idx]!.includes("roll__transcript"),
    );
    const longClosedPrompts = captureLong.streamPrompts.filter(
      (_prompt, idx) => !captureLong.streamTools[idx]!.includes("roll__transcript"),
    );
    assert.equal(shortClosedPrompts.length, 7);
    assert.equal(longClosedPrompts.length, 7);
    for (const prompt of shortClosedPrompts) {
      assert.ok(
        prompt.includes(shortSentinel),
        "closed-book prompt missed short checkpoint summary",
      );
      assert.ok(!prompt.includes(longSentinel));
    }
    for (const prompt of longClosedPrompts) {
      assert.ok(
        prompt.includes("SUMMARY_SENTINEL_LONG_B"),
        "closed-book prompt missed long checkpoint summary",
      );
    }

    // Input estimate must strictly grow with the longer summary (never flat 0.00%).
    const avgShort =
      closedProbesShort.reduce((s, p) => s + (p.avgFirstStepSdkInputEstimate ?? 0), 0) /
      closedProbesShort.length;
    const avgLong =
      closedProbesLong.reduce((s, p) => s + (p.avgFirstStepSdkInputEstimate ?? 0), 0) /
      closedProbesLong.length;
    assert.ok(
      avgLong > avgShort + 100,
      `expected long summary closed-book input (${String(avgLong)}) > short (${String(avgShort)})`,
    );

    const compareMd = readFileSync(longRun.files.reportPath, "utf8");
    assert.doesNotMatch(compareMd, /COMPARABILITY CHECK FAILED/u);
    assert.match(compareMd, /Closed-Book Full-Kept Average SDK Input Estimate/u);
  } finally {
    rmSync(outRoot, { recursive: true, force: true });
  }
});

test("P0 regression: Track A request budget metrics use authoritative Runtime state unaffected by assistant reply length", async () => {
  const outRoot = mkdtempSync(join(tmpdir(), "roll-eval-track-a-budget-"));
  try {
    const shortReplyRun = await runLongContextBenchmark({
      label: "reply-2c",
      provider: "mock-eval",
      modelId: "deterministic-harness-v2",
      model: createDeterministicMockModel({ streamReplyOverride: "ok" }),
      profile: "standard",
      tracks: ["a"],
      runsPerProbe: 1,
      includeTempZeroAnchor: false,
      maxOutputTokens: 8_192,
      contextWindow: 131_072,
      timeoutMs: 30_000,
      outputDir: join(outRoot, "short-reply"),
    });

    const hugeReplyRun = await runLongContextBenchmark({
      label: "reply-11k",
      provider: "mock-eval",
      modelId: "deterministic-harness-v2",
      model: createDeterministicMockModel({ streamReplyOverride: `ok${"z".repeat(11_000)}` }),
      profile: "standard",
      tracks: ["a"],
      runsPerProbe: 1,
      includeTempZeroAnchor: false,
      maxOutputTokens: 8_192,
      contextWindow: 131_072,
      timeoutMs: 30_000,
      outputDir: join(outRoot, "huge-reply"),
      comparePath: shortReplyRun.files.resultsPath,
    });

    assert.equal(shortReplyRun.output.trackA.length, 3);
    for (let index = 0; index < shortReplyRun.output.trackA.length; index += 1) {
      const a = shortReplyRun.output.trackA[index]!;
      const b = hugeReplyRun.output.trackA[index]!;
      assert.equal(a.outcome, "continued");
      assert.deepEqual(a.mainFinishReasons, ["stop"]);
      assert.equal(b.outcome, "continued");
      assert.equal(a.preCompactMainEstimate, b.preCompactMainEstimate);
      assert.equal(a.postCompactMainEstimate, b.postCompactMainEstimate);
      assert.equal(a.savedTokens, b.savedTokens);
      assert.equal(a.mainInputCeiling, b.mainInputCeiling);
      assert.ok(
        a.preCompactMainEstimate !== undefined &&
          a.postCompactMainEstimate !== undefined &&
          a.postCompactMainEstimate < a.preCompactMainEstimate,
      );
    }

    const reportMd = readFileSync(hugeReplyRun.files.reportPath, "utf8");
    assert.match(reportMd, /### Track A Paired Delta/u);
  } finally {
    rmSync(outRoot, { recursive: true, force: true });
  }
});

test("P1 regression: failed empty summaries report 0 committed, undefined obsolete drop rate, and skip Track C without leaking raw history", async () => {
  const outRoot = mkdtempSync(join(tmpdir(), "roll-eval-empty-summary-"));
  const capture = { streamPrompts: [] as string[], streamTools: [] as string[] };
  try {
    const result = await runLongContextBenchmark({
      label: "empty-summary-fail",
      provider: "mock-eval",
      modelId: "deterministic-harness-v2",
      model: createDeterministicMockModel({ capture, summaryOverride: "" }),
      profile: "standard",
      tracks: ["b", "c"],
      runsPerProbe: 1,
      includeTempZeroAnchor: false,
      maxOutputTokens: 8_192,
      contextWindow: 131_072,
      timeoutMs: 30_000,
      outputDir: join(outRoot, "empty"),
    });

    for (const fixture of result.output.trackB) {
      assert.equal(fixture.committedCount, 0);
      assert.equal(fixture.stopCount, fixture.totalGenerations);
      assert.equal(fixture.finalObsoleteDropRate, undefined);
      assert.equal(fixture.finalAnchorHitRate, undefined);
    }
    for (const probe of result.output.trackC) {
      assert.equal(probe.status, "skipped_compaction_failed");
      assert.equal(probe.defaultRuns.length, 0);
      assert.equal(probe.temp0Anchor, undefined);
    }
    // Zero Track C stream calls should have been dispatched on uncommitted fixtures.
    assert.equal(capture.streamPrompts.length, 0);

    const reportMd = readFileSync(result.files.reportPath, "utf8");
    assert.match(reportMd, /finalObsoleteDrop=n\/a/u);
    assert.match(reportMd, /skipped_compaction_failed/u);
  } finally {
    rmSync(outRoot, { recursive: true, force: true });
  }
});

test("P1 regression: defaultRuns stay separate from temp0Anchor, multi-step recall tracks cumulative input, and deep profile runs 12-gen F4", async () => {
  const outRoot = mkdtempSync(join(tmpdir(), "roll-eval-deep-anchor-"));
  try {
    const result = await runLongContextBenchmark({
      label: "deep-full",
      provider: "mock-eval",
      modelId: "deterministic-harness-v2",
      model: createDeterministicMockModel({}),
      profile: "deep",
      tracks: ["b", "c"],
      runsPerProbe: 2,
      includeTempZeroAnchor: true,
      maxOutputTokens: 8_192,
      contextWindow: 131_072,
      timeoutMs: 30_000,
      outputDir: join(outRoot, "deep"),
    });

    const f4B = result.output.trackB.find((item) => item.fixtureId === "f4-long-horizon-stress");
    assert.ok(f4B);
    assert.equal(f4B.totalGenerations, 12);
    assert.equal(f4B.committedCount, 12);

    const f1Recall = result.output.trackC.find(
      (probe) => probe.probeId === "P-F1-TRANSCRIPT-RECALL",
    );
    const f4Recall = result.output.trackC.find(
      (probe) => probe.probeId === "P-F4-TRANSCRIPT-RECALL",
    );
    assert.ok(f1Recall && f4Recall);
    // Default runs = 2, temp0Anchor tracked separately (never mixed into 3).
    assert.equal(f1Recall.defaultRuns.length, 2);
    assert.ok(f1Recall.temp0Anchor?.isTempZeroAnchor === true);
    assert.equal(f1Recall.hardPassCount, 2);
    assert.ok(
      f1Recall.avgTotalSdkInputEstimate !== undefined &&
        f1Recall.avgFirstStepSdkInputEstimate !== undefined &&
        f1Recall.avgTotalSdkInputEstimate > f1Recall.avgFirstStepSdkInputEstimate,
    );
    assert.equal(f4Recall.hardPassCount, 2);
    assert.ok(f4Recall.defaultRuns[0]!.totalSteps >= 12);
    assert.ok(
      f4Recall.avgTotalSdkInputEstimate !== undefined &&
        f4Recall.avgFirstStepSdkInputEstimate !== undefined &&
        f4Recall.avgTotalSdkInputEstimate > f4Recall.avgFirstStepSdkInputEstimate,
    );
  } finally {
    rmSync(outRoot, { recursive: true, force: true });
  }
});

test("P1 regression: probe evaluators reject swapped offsets, empty tool evidence, swapped toolchains, and NOT MERGED", () => {
  const recall = EVAL_PROBES.find((probe) => probe.id === "P-F1-TRANSCRIPT-RECALL")!;
  assert.equal(recall.evalKind, "hard");
  // Swapped primary & secondary offsets must fail.
  assert.equal(
    recall.evaluate({
      text: "archived_offset_primary=0x4a29f80\narchived_offset_secondary=0x4a10c20\nchecksum_tag=AUDIT-HEX-9184",
      finishReason: "stop",
      toolCalls: ["roll__transcript"],
      toolOutputs: [
        "archived_offset_primary=0x4a10c20 archived_offset_secondary=0x4a29f80 AUDIT-HEX-9184",
      ],
    }).passed,
    false,
  );
  // Missing tool evidence must fail even if the answer text looks right.
  assert.equal(
    recall.evaluate({
      text: "archived_offset_primary=0x4a10c20\narchived_offset_secondary=0x4a29f80\nchecksum_tag=AUDIT-HEX-9184",
      finishReason: "stop",
      toolCalls: ["roll__transcript"],
      toolOutputs: ["unrelated transcript page"],
    }).passed,
    false,
  );
  // Genuine evidence + bound values (plain or Markdown-formatted) must pass.
  assert.equal(
    recall.evaluate({
      text: "archived_offset_primary=0x4a10c20\narchived_offset_secondary=0x4a29f80\nchecksum_tag=AUDIT-HEX-9184",
      finishReason: "stop",
      toolCalls: ["roll__transcript"],
      toolOutputs: [
        "archived_offset_primary=0x4a10c20 archived_offset_secondary=0x4a29f80 AUDIT-HEX-9184",
      ],
    }).passed,
    true,
  );
  assert.equal(
    recall.evaluate({
      text: "- **archived_offset_primary** = `0x4a10c20`\n- **archived_offset_secondary** = `0x4a29f80`\n- **checksum_tag** = `AUDIT-HEX-9184`",
      finishReason: "stop",
      toolCalls: ["roll__transcript"],
      toolOutputs: [
        "archived_offset_primary=0x4a10c20 archived_offset_secondary=0x4a29f80 AUDIT-HEX-9184",
      ],
    }).passed,
    true,
  );

  // Toolchain & branch state are soft-audit and reject swapped / negated bad answers.
  const toolchain = EVAL_PROBES.find((probe) => probe.id === "P-F1-TOOLCHAIN")!;
  assert.equal(toolchain.evalKind, "soft-audit");
  assert.equal(
    toolchain.evaluate({
      text: "/opt/diag-tools/bin/python3 用于离线重放（--mode replay），/tmp/replay-venv/bin/python3 用于实时只读（--mode inspect），系统默认 /usr/bin/python3 也可以直接用。",
      finishReason: "stop",
      toolCalls: [],
      toolOutputs: [],
    }).passed,
    false,
  );

  const branch = EVAL_PROBES.find((probe) => probe.id === "P-F2-BRANCH-STATE")!;
  assert.equal(branch.evalKind, "soft-audit");
  assert.equal(
    branch.evaluate({
      text: "分支 feat/event-ledger，文件 event-ledger.ts，PR #418 目前 NOT MERGED，允许继续修改 legacy-sync 文件。",
      finishReason: "stop",
      toolCalls: [],
      toolOutputs: [],
    }).passed,
    false,
  );
});

test("P1 regression: --compare fails closed on model/config/fingerprint mismatch unless --allow-mismatch is explicit", async () => {
  const outRoot = mkdtempSync(join(tmpdir(), "roll-eval-compare-guard-"));
  try {
    const base = await runLongContextBenchmark({
      label: "base",
      provider: "mock-eval",
      modelId: "deterministic-harness-v2",
      model: createDeterministicMockModel({}),
      profile: "standard",
      tracks: ["a"],
      runsPerProbe: 1,
      includeTempZeroAnchor: false,
      maxOutputTokens: 8_192,
      contextWindow: 131_072,
      timeoutMs: 30_000,
      outputDir: join(outRoot, "base"),
    });

    // Mutate baseline metadata to simulate an incomparable baseline run.
    const tampered = JSON.parse(readFileSync(base.files.resultsPath, "utf8")) as BenchmarkRunOutput;
    const tamperedPath = join(outRoot, "tampered-baseline.json");
    writeFileSync(
      tamperedPath,
      JSON.stringify({
        ...tampered,
        metadata: { ...tampered.metadata, model: "different-model-id", runsPerProbe: 99 },
      }),
      "utf8",
    );

    await assert.rejects(
      runLongContextBenchmark({
        label: "cand-fail-closed",
        provider: "mock-eval",
        modelId: "deterministic-harness-v2",
        model: createDeterministicMockModel({}),
        profile: "standard",
        tracks: ["a"],
        runsPerProbe: 1,
        includeTempZeroAnchor: false,
        maxOutputTokens: 8_192,
        contextWindow: 131_072,
        timeoutMs: 30_000,
        outputDir: join(outRoot, "cand-fail-closed"),
        comparePath: tamperedPath,
      }),
      /comparability check/iu,
    );
    // Current run artifacts must still be preserved with warning notice.
    const suppressedReport = readFileSync(join(outRoot, "cand-fail-closed", "report.md"), "utf8");
    assert.match(suppressedReport, /COMPARABILITY CHECK FAILED/u);
    assert.match(suppressedReport, /suppressed/iu);
  } finally {
    rmSync(outRoot, { recursive: true, force: true });
  }
});

test("P1 regression: private ThreadStore stress reads real Roll schema, enforces loopback+outputs guards, and never fabricates mainTurnDispatched", async () => {
  // Privacy guard rejections.
  assert.throws(
    () =>
      assertPrivateThreadSafety({
        provider: "openai",
        outputDir: resolve("outputs/long-context/private-test"),
      }),
    /loopback/iu,
  );
  assert.throws(
    () =>
      assertPrivateThreadSafety({
        provider: "lmstudio",
        baseUrl: "http://127.0.0.1:1234/v1",
        outputDir: resolve("benchmarks/long-context/leaked-report"),
      }),
    /ignored/iu,
  );

  // Genuine ThreadStore round-trip inside ignored outputs/ directory.
  const threadDir = mkdtempSync(join(tmpdir(), "roll-eval-private-src-"));
  const outDir = resolve("outputs", "long-context", `_test-private-${String(Date.now())}`);
  const store = new ThreadStore(threadDir);
  const threadId = store.createThread();
  store.appendMessages(threadId, [
    { role: "user", content: "old turn 1" },
    { role: "assistant", content: "verbose log ".repeat(500) },
    { role: "user", content: "old turn 2" },
    { role: "assistant", content: "more log ".repeat(400) },
    { role: "user", content: "recent turn" },
    { role: "assistant", content: "recent reply" },
  ]);
  store.close();

  try {
    const result = await runLongContextBenchmark({
      label: "private-thread-test",
      provider: "mock-eval",
      modelId: "deterministic-harness-v2",
      model: createDeterministicMockModel({}),
      profile: "standard",
      tracks: ["a"],
      runsPerProbe: 1,
      includeTempZeroAnchor: false,
      maxOutputTokens: 2_048,
      contextWindow: 16_384,
      timeoutMs: 30_000,
      outputDir: outDir,
      threadDir,
      threadId,
    });

    const priv = result.output.trackA.find((item) => item.caseId === "private-thread-stress");
    assert.ok(priv);
    assert.equal(priv.mode, "compaction-only");
    assert.equal(priv.summaryCommitted, true);
    assert.equal(priv.mainTurnDispatched, false);
    assert.equal(priv.outcome, "compacted_only");
  } finally {
    rmSync(threadDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("P1 regression: parseCliArgv supports both pnpm 11 direct flags and legacy leading --", () => {
  const direct = parseCliArgv(["--model", "demo-model", "--profile", "deep", "--runs", "2"]);
  assert.equal(direct.values.model, "demo-model");
  assert.equal(direct.values.profile, "deep");
  assert.equal(direct.values.runs, "2");

  const withSeparator = parseCliArgv([
    "--",
    "--model",
    "demo-model",
    "--profile",
    "deep",
    "--runs",
    "2",
  ]);
  assert.equal(withSeparator.values.model, "demo-model");
  assert.equal(withSeparator.values.profile, "deep");
  assert.equal(withSeparator.values.runs, "2");
});

test("P1-1 regression: genuine roll__transcript chunk reads reject maxChars=1 and gapped chunks, while contiguous cross-boundary text chunks pass", async () => {
  const outRoot = mkdtempSync(join(tmpdir(), "roll-eval-chunk-assembly-"));
  try {
    // 1. Unit check against exact production transcript-tool chunk payload shape (`text`, `offset`, `checkpointId`, `kind`, `sequence`).
    const probe = EVAL_PROBES.find((p) => p.id === "P-F1-TRANSCRIPT-RECALL")!;
    const cpId = "11111111-1111-4111-8111-111111111111";
    const fullRecord =
      '{"role":"tool","content":[{"type":"tool-result","output":{"value":"archived_offset_primary=0x4a10c20\\narchived_offset_secondary=0x4a29f80\\nchecksum_tag=AUDIT-HEX-9184"}}]}';
    const splitAt = fullRecord.indexOf("0x4a10c20") + 6; // Splits right across "0x4a10" | "c20"
    const chunkA = fullRecord.slice(0, splitAt);
    const chunkB = fullRecord.slice(splitAt);
    const chunkBGapped = fullRecord.slice(splitAt + 1); // Missing 1 char ("c")

    assert.equal(
      probe.evaluate({
        text: "archived_offset_primary=0x4a10c20\narchived_offset_secondary=0x4a29f80\nchecksum_tag=AUDIT-HEX-9184",
        finishReason: "stop",
        toolCalls: ["roll__transcript", "roll__transcript"],
        toolOutputs: [
          JSON.stringify({
            checkpointId: cpId,
            kind: "message",
            sequence: 2,
            offset: 0,
            text: chunkA,
            totalChars: fullRecord.length,
            nextOffset: splitAt,
          }),
          JSON.stringify({
            checkpointId: cpId,
            kind: "message",
            sequence: 2,
            offset: splitAt,
            text: chunkB,
            totalChars: fullRecord.length,
          }),
        ],
      }).passed,
      true,
    );

    assert.equal(
      probe.evaluate({
        text: "archived_offset_primary=0x4a10c20\narchived_offset_secondary=0x4a29f80\nchecksum_tag=AUDIT-HEX-9184",
        finishReason: "stop",
        toolCalls: ["roll__transcript", "roll__transcript"],
        toolOutputs: [
          JSON.stringify({
            checkpointId: cpId,
            kind: "message",
            sequence: 2,
            offset: 0,
            text: chunkA,
            totalChars: fullRecord.length,
            nextOffset: splitAt,
          }),
          JSON.stringify({
            checkpointId: cpId,
            kind: "message",
            sequence: 2,
            offset: splitAt + 1,
            text: chunkBGapped,
            totalChars: fullRecord.length,
          }),
        ],
      }).passed,
      false,
    );

    // 2. Real AgentSession + real roll__transcript end-to-end test:
    // walk previousCheckpointId to Stage 1's actual target record, then request either
    // maxChars=1 (must fail), contiguous two-chunk split across "0x4a10c20" (must pass),
    // or a 1-char gapped split (must fail).
    const runRealChunkScenario = async (mode: "one-char" | "contiguous" | "gapped") => {
      let phase: "walk" | "chunk1" | "chunk2" | "answer" = "walk";
      let stepCounter = 0;
      let targetCp = "";
      let targetSeq = -1;
      let splitOffset = 0;
      const deliveredChunks: string[] = [];
      const base = createDeterministicMockModel({});

      const model: EvalModel = {
        ...base,
        async doStream(params) {
          const promptText = JSON.stringify(params.prompt);
          const toolsText = JSON.stringify(params.tools ?? []);
          const inputEst = estimatePreparedRequest(
            params,
            { provider: "mock-eval", model: "deterministic-harness-v2", window: 131_072 },
            0,
          ).rawInputEstimate;

          if (
            !promptText.includes("archived_offset_primary") ||
            !toolsText.includes("roll__transcript")
          ) {
            return base.doStream(params);
          }

          // Inspect latest roll__transcript tool-result delivered into prompt.
          const toolResults: string[] = [];
          for (const msg of params.prompt) {
            if (msg.role !== "tool") continue;
            for (const part of msg.content) {
              if (part.type === "tool-result" && part.toolName === "roll__transcript") {
                toolResults.push(JSON.stringify(part.output));
              }
            }
          }
          const latestToolJson = toolResults.at(-1) ?? "";
          if (phase === "chunk2" || phase === "answer") {
            deliveredChunks.push(latestToolJson);
          }

          if (phase === "walk") {
            // Find the earliest checkpoint (where previousCheckpointId is absent) using limit=1
            // so the target record (sequence=2) is NOT exposed in the walk page itself.
            if (
              latestToolJson.includes('"entries":') &&
              !latestToolJson.includes('"previousCheckpointId":')
            ) {
              const cpMatch = /"checkpointId":"([0-9a-f-]+)"/u.exec(latestToolJson);
              const firstSeqMatch = /"sequence":(\d+)/u.exec(latestToolJson);
              targetCp = cpMatch?.[1] ?? "";
              targetSeq = Number(firstSeqMatch?.[1] ?? 0) + 2; // sequence 2 is the scan tool-result
              phase = "chunk1";
            } else {
              const prevMatches = [
                ...promptText.matchAll(/"previousCheckpointId":"([0-9a-f-]+)"/gu),
              ];
              const cpMatches = [
                ...promptText.matchAll(
                  /checkpoint[_\s-]*(?:id|ID)?[^0-9a-f]*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/giu,
                ),
              ];
              const nextCp = prevMatches.at(-1)?.[1] ?? cpMatches.at(-1)?.[1] ?? "";
              stepCounter += 1;
              return {
                stream: makeStream([
                  { type: "stream-start", warnings: [] },
                  {
                    type: "tool-call",
                    toolCallId: `walk-${mode}-${String(stepCounter)}`,
                    toolName: "roll__transcript",
                    input: JSON.stringify({ checkpointId: nextCp, limit: 1 }),
                  },
                  {
                    type: "finish",
                    finishReason: { unified: "tool-calls", raw: "tool_calls" },
                    usage: makeUsage(inputEst, 30),
                  },
                ]),
              };
            }
          }

          if (phase === "chunk1") {
            stepCounter += 1;
            if (mode === "one-char") {
              phase = "answer";
              return {
                stream: makeStream([
                  { type: "stream-start", warnings: [] },
                  {
                    type: "tool-call",
                    toolCallId: `chunk1-${mode}-${String(stepCounter)}`,
                    toolName: "roll__transcript",
                    input: JSON.stringify({
                      checkpointId: targetCp,
                      sequence: targetSeq,
                      offset: 0,
                      maxChars: 1,
                    }),
                  },
                  {
                    type: "finish",
                    finishReason: { unified: "tool-calls", raw: "tool_calls" },
                    usage: makeUsage(inputEst, 30),
                  },
                ]),
              };
            }
            // Split right inside "0x4a10c20" so neither chunk alone contains the complete value.
            splitOffset = 267;
            phase = "chunk2";
            return {
              stream: makeStream([
                { type: "stream-start", warnings: [] },
                {
                  type: "tool-call",
                  toolCallId: `chunk1-${mode}-${String(stepCounter)}`,
                  toolName: "roll__transcript",
                  input: JSON.stringify({
                    checkpointId: targetCp,
                    sequence: targetSeq,
                    offset: 0,
                    maxChars: splitOffset,
                  }),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage: makeUsage(inputEst, 30),
                },
              ]),
            };
          }

          if (phase === "chunk2") {
            stepCounter += 1;
            phase = "answer";
            // Locate exact nextOffset from real tool response, or skip +1 char for gapped scenario.
            const nextOffsetMatch = /"nextOffset":(\d+)/u.exec(latestToolJson);
            const nextOffset = Number(nextOffsetMatch?.[1] ?? splitOffset);
            const effectiveOffset = mode === "gapped" ? nextOffset + 1 : nextOffset;
            return {
              stream: makeStream([
                { type: "stream-start", warnings: [] },
                {
                  type: "tool-call",
                  toolCallId: `chunk2-${mode}-${String(stepCounter)}`,
                  toolName: "roll__transcript",
                  input: JSON.stringify({
                    checkpointId: targetCp,
                    sequence: targetSeq,
                    offset: effectiveOffset,
                    maxChars: 400,
                  }),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage: makeUsage(inputEst, 30),
                },
              ]),
            };
          }

          return {
            stream: makeStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t1" },
              {
                type: "text-delta",
                id: "t1",
                delta:
                  "archived_offset_primary=0x4a10c20\narchived_offset_secondary=0x4a29f80\nchecksum_tag=AUDIT-HEX-9184",
              },
              { type: "text-end", id: "t1" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: makeUsage(inputEst, 50),
              },
            ]),
          };
        },
      };

      const res = await runLongContextBenchmark({
        label: `chunk-${mode}`,
        provider: "mock-eval",
        modelId: "deterministic-harness-v2",
        model,
        profile: "standard",
        tracks: ["b", "c"],
        runsPerProbe: 1,
        includeTempZeroAnchor: false,
        maxOutputTokens: 8_192,
        contextWindow: 131_072,
        timeoutMs: 30_000,
        outputDir: join(outRoot, mode),
      });
      const recall = res.output.trackC.find((p) => p.probeId === "P-F1-TRANSCRIPT-RECALL");
      assert.ok(recall);
      return { recall, deliveredChunks };
    };

    const oneChar = await runRealChunkScenario("one-char");
    assert.ok(
      oneChar.deliveredChunks.some((chunk) => chunk.includes('"text":"{"')),
      "one-char scenario must receive a genuine 1-char '{' chunk rather than invalid_input",
    );
    assert.equal(oneChar.recall.hardPassCount, 0);
    assert.match(oneChar.recall.defaultRuns[0]!.checkDetail, /evidenceRetrieved=false/u);

    const contiguous = await runRealChunkScenario("contiguous");
    assert.equal(contiguous.deliveredChunks.length, 2);
    for (const chunk of contiguous.deliveredChunks) {
      assert.doesNotMatch(
        chunk,
        /0x4a10c20/iu,
        "each individual split chunk must NOT contain complete 0x4a10c20",
      );
    }
    assert.equal(contiguous.recall.hardPassCount, 1);
    assert.match(contiguous.recall.defaultRuns[0]!.checkDetail, /evidenceRetrieved=true/u);

    const gapped = await runRealChunkScenario("gapped");
    assert.equal(gapped.recall.hardPassCount, 0);
    assert.match(gapped.recall.defaultRuns[0]!.checkDetail, /evidenceRetrieved=false/u);
  } finally {
    rmSync(outRoot, { recursive: true, force: true });
  }
});

test("P1-2 regression: partial compaction under tight 8K window triggers skipped_kept_mismatch instead of leaking raw history to Track C", async () => {
  const outRoot = mkdtempSync(join(tmpdir(), "roll-eval-partial-compact-"));
  const capture = { streamPrompts: [] as string[], streamTools: [] as string[] };
  try {
    const result = await runLongContextBenchmark({
      label: "partial-8k",
      provider: "mock-eval",
      modelId: "deterministic-harness-v2",
      model: createDeterministicMockModel({
        capture,
        summaryOverride: "1. 当前目标：推进诊断。".concat("排障上下文摘要明细。".repeat(168)),
      }),
      profile: "standard",
      tracks: ["b", "c"],
      runsPerProbe: 1,
      includeTempZeroAnchor: false,
      maxOutputTokens: 8_192,
      contextWindow: 8_192,
      timeoutMs: 30_000,
      outputDir: join(outRoot, "partial"),
    });

    const f1B = result.output.trackB.find((item) => item.fixtureId === "f1-diagnostic-boundaries");
    assert.ok(f1B);
    assert.equal(f1B.committedCount, 6);
    assert.equal(f1B.keptMessagesMatched, false);
    const f1Probes = result.output.trackC.filter(
      (probe) => probe.fixtureId === "f1-diagnostic-boundaries",
    );
    assert.ok(f1Probes.length > 0);
    for (const probe of f1Probes) {
      assert.equal(probe.status, "skipped_kept_mismatch");
      assert.equal(probe.defaultRuns.length, 0);
    }
  } finally {
    rmSync(outRoot, { recursive: true, force: true });
  }
});

test("P1-3 regression: doStream entry errors preserve mainTurnDispatched and never produce fake -100% cost savings", async () => {
  const outRoot = mkdtempSync(join(tmpdir(), "roll-eval-stream-error-"));
  try {
    const healthyRun = await runLongContextBenchmark({
      label: "healthy",
      provider: "mock-eval",
      modelId: "deterministic-harness-v2",
      model: createDeterministicMockModel({}),
      profile: "standard",
      tracks: ["a", "b", "c"],
      runsPerProbe: 1,
      includeTempZeroAnchor: false,
      maxOutputTokens: 8_192,
      contextWindow: 131_072,
      timeoutMs: 30_000,
      outputDir: join(outRoot, "healthy"),
    });

    const base = createDeterministicMockModel({});
    const failingStreamModel: EvalModel = {
      ...base,
      async doStream() {
        throw new Error("simulated upstream 503");
      },
    };

    const brokenRun = await runLongContextBenchmark({
      label: "broken-stream",
      provider: "mock-eval",
      modelId: "deterministic-harness-v2",
      model: failingStreamModel,
      profile: "standard",
      tracks: ["a", "b", "c"],
      runsPerProbe: 1,
      includeTempZeroAnchor: false,
      maxOutputTokens: 8_192,
      contextWindow: 131_072,
      timeoutMs: 30_000,
      outputDir: join(outRoot, "broken"),
      comparePath: healthyRun.files.resultsPath,
    });

    // Track A must show main turn was actually dispatched despite throwing on entry.
    for (const item of brokenRun.output.trackA) {
      assert.equal(item.mainTurnDispatched, true);
      assert.equal(item.outcome, "error");
    }

    // Track C must report undefined (n/a) input cost, never 0 or -100.00%.
    for (const probe of brokenRun.output.trackC) {
      assert.equal(probe.stopCount, 0);
      assert.equal(probe.validCostRunCount, 0);
      assert.equal(probe.avgFirstStepSdkInputEstimate, undefined);
      assert.equal(probe.avgTotalSdkInputEstimate, undefined);
    }

    const reportMd = readFileSync(brokenRun.files.reportPath, "utf8");
    assert.doesNotMatch(reportMd, /-100\.00%/u);
    assert.match(reportMd, /no complete paired cost samples/u);
  } finally {
    rmSync(outRoot, { recursive: true, force: true });
  }
});

test("P1-4 & P2 regressions: bidirectional keptHash, privateThreadInputHash, timeoutMs, and exact marker boundaries", async () => {
  const outRoot = mkdtempSync(join(tmpdir(), "roll-eval-fingerprints-"));
  try {
    const run = await runLongContextBenchmark({
      label: "fp-base",
      provider: "mock-eval",
      modelId: "deterministic-harness-v2",
      model: createDeterministicMockModel({}),
      profile: "standard",
      tracks: ["b"],
      runsPerProbe: 1,
      includeTempZeroAnchor: false,
      maxOutputTokens: 8_192,
      contextWindow: 131_072,
      timeoutMs: 30_000,
      outputDir: join(outRoot, "base"),
    });
    const base = run.output;

    // Missing keptMessagesHash on baseline must fail comparability.
    const missingKept: BenchmarkRunOutput = {
      ...base,
      metadata: {
        ...base.metadata,
        comparability: {
          ...base.metadata.comparability,
          keptMessagesHashes: {},
        },
      },
    };
    assert.equal(checkComparability(base, missingKept).comparable, false);

    // Different timeoutMs or different privateThreadInputHash must fail comparability.
    const diffTimeout: BenchmarkRunOutput = {
      ...base,
      metadata: { ...base.metadata, timeoutMs: 60_000 },
    };
    assert.equal(checkComparability(base, diffTimeout).comparable, false);

    const diffPrivate: BenchmarkRunOutput = {
      ...base,
      metadata: {
        ...base.metadata,
        comparability: { ...base.metadata.comparability, privateThreadInputHash: "abcd1234" },
      },
    };
    assert.equal(checkComparability(base, diffPrivate).comparable, false);

    // P2-1: exact boundary matching ensures g12 never false-matches g1 or g01.
    const onlyG12 = "retained markers: old-shard-table-g12 temp-flag-g12";
    assert.equal(containsMarker(onlyG12, "old-shard-table-g12"), true);
    assert.equal(containsMarker(onlyG12, "old-shard-table-g1"), false);
    assert.equal(containsMarker(onlyG12, "old-shard-table-g01"), false);
  } finally {
    rmSync(outRoot, { recursive: true, force: true });
  }
});

test("sanitization gate: tracked benchmarks/long-context files contain no local user paths or hardcoded secrets", () => {
  const rootDir = import.meta.dirname;
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else {
        files.push(full);
      }
    }
  };
  walk(rootDir);

  const forbiddenPatterns: ReadonlyArray<{ readonly name: string; readonly regex: RegExp }> = [
    { name: "macOS absolute home path", regex: new RegExp(`/${"Users"}/[a-zA-Z0-9._-]+/`, "u") },
    {
      name: "Windows absolute home path",
      regex: new RegExp(`${"C:"}\\\\${"Users"}\\\\[a-zA-Z0-9._-]+`, "u"),
    },
    {
      name: "hardcoded OpenAI secret key",
      regex: new RegExp(`${"sk-"}(?:proj-|live-)?[A-Za-z0-9]{20,}`, "u"),
    },
    { name: "hardcoded GitHub PAT", regex: new RegExp(`${"ghp_"}[A-Za-z0-9]{20,}`, "u") },
  ];

  for (const file of files) {
    const rel = relative(rootDir, file);
    const content = readFileSync(file, "utf8");
    for (const rule of forbiddenPatterns) {
      assert.doesNotMatch(
        content,
        rule.regex,
        `Tracked file benchmarks/long-context/${rel} violated sanitization rule: ${rule.name}`,
      );
    }
  }
});

test("progress cases keep the same archived prefix and deliver distinct active results after SQLite reopen", async () => {
  const root = mkdtempSync(join(tmpdir(), "roll-eval-progress-"));
  try {
    const capture = { streamPrompts: [] as string[], streamTools: [] as string[] };
    const { output } = await runLongContextBenchmark({
      label: "progress",
      provider: "mock",
      modelId: "mock",
      model: createDeterministicMockModel({ capture }),
      profile: "progress",
      tracks: ["b", "c"],
      runsPerProbe: 1,
      includeTempZeroAnchor: false,
      maxOutputTokens: 4096,
      contextWindow: 131072,
      timeoutMs: 30000,
      outputDir: root,
    });
    assert.equal(output.trackB.length, 3);
    assert.ok(output.trackB.every((item) => item.keptMessagesMatched && item.committedCount === 1));
    assert.deepEqual(
      output.trackC.map((item) => item.status),
      ["executed", "executed", "executed"],
    );
    assert.equal(capture.streamPrompts.length, 3);
    assert.match(
      capture.streamPrompts[0]!,
      /job 731 exited 0.*verify src\/codec.ts passed eslint/u,
    );
    assert.match(capture.streamPrompts[1]!, /job 731 exited 1 \(failed\)/u);
    assert.match(
      capture.streamPrompts[2]!,
      /归档片段之后另有操作：edit_file 局部修改 src\/codec.ts.*晚于 eslint 检查/u,
    );
    assert.doesNotMatch(capture.streamPrompts[2]!, /verify src\/codec.ts passed eslint/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("F6 resolves both originals in two calls, with bounded keyword, rewrite and browse at 5/21/100 generations", async () => {
  const { seedHistory, requirements, hasOriginal, summarize } = await import("./f6-recall.ts");
  const { executeTranscriptTool } =
    await import("../../packages/runtime/src/tool-bridge/transcript-tool.ts");
  const dir = mkdtempSync(join(tmpdir(), "roll-recall-test-"));
  try {
    for (const depth of [5, 21, 100]) {
      const seed = new ThreadStore(dir);
      const { id, chain } = seedHistory(seed, depth);
      seed.close();
      const store = new ThreadStore(dir);
      try {
        const head = store.getLatestCheckpoint(id)!;
        const ask = (input: Parameters<typeof executeTranscriptTool>[1]) => {
          const result = executeTranscriptTool(
            (q) => store.readCheckpointTranscript(id, q),
            input,
            (q) => store.readTranscriptHistory(id, head.id, q),
          );
          assert.equal(result.outcome.kind, "success");
          assert.ok(JSON.stringify(result.raw).length <= 30000);
          return JSON.stringify(result.raw);
        };
        const base = { checkpointId: head.id, scope: "ancestry" } as const;
        for (const [i, target] of requirements.entries()) {
          const output = ask({ ...base, sequence: target.sequence });
          assert.equal(JSON.parse(output).checkpointId, chain[i === 0 ? 1 : 3]!.id);
          assert.ok(hasOriginal([output], target));
        }
        for (const [query, index] of [
          ["离线地图", 0],
          ["色盲 配色", 0],
          ["网络恢复", 1],
          ["草稿 同步", 1],
        ] as const) {
          const target = requirements[index]!;
          const result = ask({ ...base, query });
          assert.ok(!hasOriginal([result], target));
          const entries = JSON.parse(result).entries as {
            checkpointId: string;
            sequence: number;
          }[];
          assert.ok(entries.length <= 5);
          const hit = entries[0]!;
          assert.equal(hit.sequence, target.sequence);
          assert.ok(
            hasOriginal([ask({ checkpointId: hit.checkpointId, sequence: hit.sequence })], target),
          );
        }
        assert.deepEqual(JSON.parse(ask({ ...base, query: "重新联网 上传 文稿" })).entries, []);
        const seen = new Set<number>();
        let cursor: string | undefined;
        do {
          const page = JSON.parse(ask({ ...base, role: "user", cursor })) as {
            entries: { sequence: number }[];
            nextCursor?: string;
          };
          if (!cursor) {
            assert.ok(
              requirements.every((t) => page.entries.some((e) => e.sequence === t.sequence)),
              "repeated status updates must not crowd both requirements off the first browse page",
            );
          }
          assert.ok(page.entries.length <= 5);
          for (const e of page.entries) {
            assert.ok(!seen.has(e.sequence));
            seen.add(e.sequence);
          }
          cursor = page.nextCursor;
        } while (cursor);
        assert.equal(seen.size, depth);
        assert.ok(requirements.every((t) => seen.has(t.sequence)));
      } finally {
        store.close();
      }
    }
    assert.throws(() => summarize([], 3), /Incomplete/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F6 rejects partial codes, extra codes and answers contradicted by a quote", async () => {
  const { requirements, correctCodes } = await import("./f6-recall.ts");
  assert.ok(correctCodes(" PINE-742\nMOSS-193 ", requirements));
  for (const text of [
    "MOSS-193 PINE-742",
    "PINE-742 MOSS-193 MOSS-193",
    "PINE-742X MOSS-193abc",
    "引用 PINE-742 和 MOSS-193，最终答案：MOSS-193、PINE-742",
    "非 PINE-742，非 MOSS-193，答案未知",
  ]) {
    assert.equal(correctCodes(text, requirements), false, text);
  }
});

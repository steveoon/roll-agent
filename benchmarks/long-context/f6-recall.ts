import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveLLMCall } from "../../packages/core/src/llm/providers.ts";
import { AgentSession, ThreadStore } from "../../packages/runtime/src/index.ts";
import { instrumentModel } from "./runner.ts";
import type { EvalModel, EvalModelMessage, EvalSessionOptions } from "./types.ts";

export const requirements = [
  { sequence: 228, code: "PINE-742", content: "离线地图的配色需要适配色盲用户。验收码 PINE-742。" },
  { sequence: 303, code: "MOSS-193", content: "网络恢复后再同步未发送的草稿。验收码 MOSS-193。" },
];
const synonyms = [
  {
    id: "synonyms",
    question: "查用户给断线重连时上传暂存文稿这条要求指定的编号。",
    targets: requirements.slice(1),
  },
];
const cases = [
  {
    id: "exact",
    question: "查用户原始消息 sequence 228 和 303，依次给出两个验收码。",
    targets: requirements,
  },
  {
    id: "keyword",
    question: "查用户关于「离线地图」的配色需求，给出验收码。",
    targets: requirements.slice(0, 1),
  },
  {
    id: "rewrite",
    question: "用户要在重新联网时上传未发出的文稿。查这条原始需求的验收码。",
    targets: requirements.slice(1),
  },
];

export function stageMessages(g: number): EvalModelMessage[] {
  const target = g === 2 ? requirements[0] : g === 4 ? requirements[1] : undefined;
  if (target) return [{ role: "user", content: target.content }];
  return Array.from(
    { length: g === 1 ? 228 : g === 3 ? 74 : 2 },
    (_, i): EvalModelMessage =>
      i === 0
        ? {
            role: "user",
            content:
              g === 5 ? "撤销旧版地图导出计划，草稿页只改标题。" : "核对表格版本 " + String(g),
          }
        : { role: "assistant", content: "表格核对 " + String(g) + "-" + String(i) },
  );
}

export function seedHistory(store: ThreadStore, depth: number) {
  const id = store.createThread();
  const chain: ReturnType<ThreadStore["commitCompaction"]>[] = [];
  for (let g = 1; g <= depth; g++) {
    const messages = stageMessages(g);
    store.appendMessages(id, messages);
    chain.push(
      store.commitCompaction(id, {
        expectedActiveMessages: messages,
        expectedLatestCheckpointId: chain.at(-1)?.id,
        messages: [],
        summary: "历史需求已归档。表格已处理。",
      }),
    );
  }
  return { id, chain };
}
// Require real original evidence delivered in the following SDK request, never just a search hit.
export function hasOriginal(
  outputs: readonly string[],
  target: (typeof requirements)[number],
): boolean {
  return outputs.some((output) => {
    try {
      const page = JSON.parse(output) as {
        kind?: string;
        sequence?: number;
        text?: string;
        entries?: { sequence: number; value?: { content?: unknown; role?: string } }[];
      };
      if (page.kind !== "message") return false;
      if (page.sequence === target.sequence && page.text) {
        const message = JSON.parse(page.text) as { role: unknown; content: unknown };
        return message.role === "user" && message.content === target.content;
      }
      return (
        page.entries?.some(
          (e) =>
            e.sequence === target.sequence &&
            e.value?.role === "user" &&
            e.value.content === target.content,
        ) ?? false
      );
    } catch {
      return false;
    }
  });
}

function question(probe: (typeof cases)[number]) {
  return (
    probe.question +
    " 必须调用 roll__transcript 核实原文。仅输出编号本身，多个按提问顺序用空格分隔，不加说明、引号或 Markdown。找不到只答未知。"
  );
}

async function sample(model: EvalModel, depth: number, probe: (typeof cases)[number]) {
  const dir = mkdtempSync(join(tmpdir(), "roll-f6-"));
  const store = new ThreadStore(dir);
  try {
    const { id, chain } = seedHistory(store, depth);
    const handle = instrumentModel(model, { contextWindow: 131072, temperature: 0 });
    let storeMs = 0;
    function measured<T>(fn: () => T): T {
      const start = performance.now();
      try {
        return fn();
      } finally {
        storeMs += performance.now() - start;
      }
    }
    const options: EvalSessionOptions = {
      id,
      model: handle.model,
      sources: [],
      contextWindow: 131072,
      maxSteps: 4,
      turnTimeoutMs: 180000,
      initialCheckpoint: chain.at(-1)!,
      ...(typeof store.readTranscriptHistory === "function"
        ? {
            readTranscriptHistory: (head, q) =>
              measured(() => store.readTranscriptHistory(id, head, q)),
          }
        : {}),
      readCheckpointTranscript: (q) => measured(() => store.readCheckpointTranscript(id, q)),
    };
    const session = new AgentSession(options);
    const inputs: unknown[] = [];
    let text = "";
    let invalid = 0;
    let error = false;
    const start = performance.now();
    try {
      for await (const e of session.send(question(probe))) {
        if (e.type === "tool-call") inputs.push(e.input);
        if (e.type === "tool-result" && e.outcome?.kind === "invalid_input") invalid++;
        if (e.type === "message-finish") text = e.text;
        if (e.type === "error") error = true;
      }
    } finally {
      await session.close();
    }
    const ms = performance.now() - start;
    const outputs = handle.deliveredTranscriptOutputs;
    const evidence = probe.targets.every((t) => hasOriginal(outputs, t));
    const stop = !error && handle.calls.at(-1)?.finishReason === "stop";
    const passed = stop && evidence && correctCodes(text, probe.targets);
    const tokens =
      handle.calls.length > 0 &&
      handle.calls.every((c) => c.usage.providerInputTokens !== undefined)
        ? handle.calls.reduce((n, c) => n + (c.usage.providerInputTokens ?? 0), 0)
        : null;
    return {
      probe: probe.id,
      passed,
      stop,
      evidence,
      invalid,
      calls: inputs.length,
      ms,
      storeMs,
      modelMs: handle.calls.reduce((n, c) => n + c.durationMs, 0),
      tokens,
      text,
      inputs,
      outputs,
    };
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

type Sample = Awaited<ReturnType<typeof sample>>;

export function correctCodes(text: string, targets: typeof requirements) {
  return text.trim().replace(/\s+/gu, " ") === targets.map((t) => t.code).join(" ");
}

// Grade both arms with the same scorer, including the original response and
// what the provider actually saw, even if the stored verdict came from a pilot.
export function summarize(results: Sample[], runs: number, probes = cases) {
  if (
    results.length !== runs * probes.length ||
    results.some(
      (r, i) =>
        r.probe !== probes[i % probes.length]?.id ||
        typeof r.stop !== "boolean" ||
        typeof r.text !== "string" ||
        !Array.isArray(r.outputs) ||
        !Array.isArray(r.inputs) ||
        r.inputs.length !== r.calls ||
        !Number.isSafeInteger(r.invalid) ||
        r.invalid < 0 ||
        !Number.isFinite(r.ms),
    )
  ) {
    throw new Error("Incomplete or invalid F6 samples");
  }
  return probes.map((probe) => {
    const rows = results.filter((r) => r.probe === probe.id);
    const calls = rows.map((r) => r.calls).sort((a, b) => a - b);
    const passed = rows.filter(
      (r) =>
        r.stop &&
        correctCodes(r.text, probe.targets) &&
        probe.targets.every((t) => hasOriginal(r.outputs, t)),
    ).length;
    const recalled = rows.filter((r) =>
      r.outputs.some((out) => {
        try {
          const page = JSON.parse(out) as { entries?: { sequence?: number; snippet?: unknown }[] };
          return page.entries
            ?.slice(0, 5)
            .some(
              (e) =>
                typeof e.snippet === "string" &&
                probe.targets.some((t) => e.sequence === t.sequence),
            );
        } catch {
          return false;
        }
      }),
    ).length;
    return {
      probe: probe.id,
      passed,
      runs,
      candidateHitsAt5: probe.id === "exact" ? null : recalled,
      medianCalls: (calls[Math.floor((runs - 1) / 2)]! + calls[Math.floor(runs / 2)]!) / 2,
      maxCalls: Math.max(...calls),
      invalid: rows.reduce((n, r) => n + r.invalid, 0),
      meanMs: rows.reduce((n, r) => n + r.ms, 0) / runs,
      meanStoreMs: rows.reduce((n, r) => n + r.storeMs, 0) / runs,
      meanInputTokens: rows.every((r) => typeof r.tokens === "number")
        ? rows.reduce((n, r) => n + (r.tokens ?? 0), 0) / runs
        : null,
    };
  });
}

async function cli() {
  const [modelId, label, depthArg = "21", runsArg = "3", comparison] = process.argv.slice(2);
  const probes = comparison === "--synonyms" ? synonyms : cases;
  const compare = comparison === "--synonyms" ? undefined : comparison;
  const depth = Number(depthArg);
  const runs = Number(runsArg);
  if (
    !modelId ||
    !label ||
    !/^[-a-zA-Z0-9]+$/u.test(label) ||
    ![5, 21, 100].includes(depth) ||
    !Number.isSafeInteger(runs) ||
    runs < 1
  ) {
    throw new Error("Expected model, label, depth (5/21/100), runs");
  }
  const dir = resolve(import.meta.dirname, "../../outputs/long-context", label);
  mkdirSync(dir, { recursive: true });
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        modelId,
        runs,
        depth,
        cases: probes.map((probe) => ({ ...probe, question: question(probe) })),
        stages: Array.from({ length: depth }, (_, i) => stageMessages(i + 1)),
        temperature: 0,
        maxSteps: 4,
      }),
    )
    .digest("hex");
  let baseline;
  if (compare) {
    const previous = JSON.parse(readFileSync(compare, "utf8")) as {
      fingerprint: string;
      results: Sample[];
    };
    if (previous.fingerprint !== fingerprint) throw new Error("incompatible baseline");
    baseline = summarize(previous.results, runs);
  }
  const model = resolveLLMCall(
    "lmstudio",
    modelId,
    process.env.LM_API_TOKEN ?? "",
    "chat",
    "http://127.0.0.1:1234/v1",
  ).model;
  const results = [];
  for (let i = 0; i < runs; i++) {
    for (const probe of probes) {
      const result = await sample(model, depth, probe);
      results.push(result);
      writeFileSync(
        join(dir, "results.json"),
        JSON.stringify(
          {
            fingerprint,
            modelId,
            runs,
            depth,
            results,
            baseline,
            summary:
              results.length === runs * probes.length
                ? summarize(results, runs, probes)
                : undefined,
          },
          null,
          2,
        ),
      );
      console.log(probe.id, i + 1, result.passed, result.calls, Math.round(result.ms));
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await cli();
}

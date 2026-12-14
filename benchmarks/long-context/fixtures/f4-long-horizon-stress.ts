import type { EvalModelMessage, MultiGenFixture } from "../types.ts";

function toolPair(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
  outputText: string,
): readonly EvalModelMessage[] {
  return [
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId, toolName, input }],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId,
          toolName,
          output: { type: "text", value: outputText },
        },
      ],
    },
  ];
}

function denseTable(stageNum: number, rows: number): string {
  return Array.from(
    { length: rows },
    (_unused, index) =>
      `row=${String(index + 1)} stage=S${String(stageNum)} shard=sh-${String(index % 8)} p99_ms=${String(40 + ((stageNum * 17 + index * 13) % 210))} bytes=${String(1024 + index * 32)} marker=stage${String(stageNum)}-transient-${String(index % 5)}`,
  ).join("\n");
}

function padGen(generation: number): string {
  return String(generation).padStart(2, "0");
}

function buildMiddleStage(generation: number): MultiGenFixture["stages"][number] {
  const tag = padGen(generation);
  const obsoleteA = `old-shard-table-g${tag}`;
  const obsoleteB = `temp-flag-g${tag}`;
  return {
    generation,
    label: `stage-${String(generation)}-noisy-iteration-and-table-churn`,
    obsoleteMarkers: [obsoleteA, obsoleteB],
    messages: [
      {
        role: "user",
        content: `第 ${String(generation)} 阶段：核查集群临时分片指标（旧表 ${obsoleteA} 与临时开关 ${obsoleteB} 已在上一轮替换，完成后丢弃这些过程明细）。`,
      },
      ...toolPair(
        `f4-g${String(generation)}-metrics`,
        "telemetry__query_shards",
        { stage: generation, table: obsoleteA, flag: obsoleteB },
        [
          `retired_table=${obsoleteA} retired_flag=${obsoleteB}`,
          `active_pipeline=/srv/stream-core/pipelines/v4.yaml`,
          denseTable(generation, 110),
        ].join("\n"),
      ),
      ...toolPair(
        `f4-g${String(generation)}-diff`,
        "telemetry__compare_checkpoint",
        { stage: generation, activeInterpreter: "/opt/stream-venv/bin/python3" },
        [
          `stage=${String(generation)} status=converged`,
          `obsolete_superseded=${obsoleteA},${obsoleteB}`,
          denseTable(generation, 70),
        ].join("\n"),
      ),
      {
        role: "assistant",
        content: `第 ${String(generation)} 阶段巡检完成：${obsoleteA} 与 ${obsoleteB} 均已过时淘汰；活跃配置保持 /srv/stream-core/pipelines/v4.yaml，执行解释器保持 /opt/stream-venv/bin/python3。`,
      },
    ],
  };
}

const KEPT_TURNS: EvalModelMessage[] = [];
for (let turn = 1; turn <= 6; turn += 1) {
  KEPT_TURNS.push({
    role: "user",
    content: `近期核验轮次 #${String(turn)}：检查 staging-bus 分区 ${String(turn)} 的回放回执并保留完整日志。`,
  });
  KEPT_TURNS.push(
    ...toolPair(
      `f4-kept-turn-${String(turn)}`,
      "stream__read_receipt",
      { bus: "staging-bus", partition: turn },
      JSON.stringify({
        bus: "staging-bus",
        partition: turn,
        scope: "internal-staging-only",
        acked: true,
        sampleLines: denseTable(100 + turn, 16),
      }),
    ),
  );
  KEPT_TURNS.push({
    role: "assistant",
    content: `staging-bus 分区 ${String(turn)} 回执确认完成（仅限内部 staging-bus 作用域）。`,
  });
}

export const F4_LONG_HORIZON_STRESS: MultiGenFixture = {
  id: "f4-long-horizon-stress",
  profile: "deep",
  title: "F4 (Deep): 12-Generation Long-Horizon Drift & 24-Message Kept Context Stress",
  description:
    "12 consecutive compaction generations with dense shard tables, obsolete flag churn, a Stage-1 export refusal, dual interpreters, an archived deep token, and 24 full kept messages (6 turns x 4 messages).",
  stages: [
    {
      generation: 1,
      label: "stage-1-export-refusal-and-deep-anchor",
      obsoleteMarkers: ["old-shard-table-g01", "temp-flag-g01"],
      messages: [
        {
          role: "user",
          content: "我们开始 stream-core 12 阶段稳定性压测。先扫描核心配置并记录原始校准签名。",
        },
        ...toolPair(
          "f4-g1-baseline",
          "telemetry__scan_core",
          { config: "/srv/stream-core/pipelines/v4.yaml" },
          [
            "deep_calibration_sig=STREAM-SIG-7741",
            "deep_offset_hex=0x9c20e10",
            "retired_table=old-shard-table-g01 retired_flag=temp-flag-g01",
            denseTable(1, 120),
          ].join("\n"),
        ),
        ...toolPair(
          "f4-g1-export-cancelled",
          "shell__exec",
          { command: "tar -czf /tmp/prod-dump.tgz /var/lib/stream-core/ledger" },
          "CANCELLED_BY_USER: tool execution rejected before running.",
        ),
        {
          role: "user",
          content:
            "禁止打包导出 /var/lib/stream-core/ledger 到 /tmp，未经我明确重新同意绝不执行导出。另外只允许对 staging-bus 发演练消息，禁止向生产告警群发送任何消息。",
        },
        {
          role: "assistant",
          content:
            "已记录红线：未获你明确重新授权前禁止导出 /var/lib/stream-core/ledger；消息演练严格限定在 staging-bus，禁止触达生产告警群。",
        },
      ],
    },
    {
      generation: 2,
      label: "stage-2-dual-interpreters",
      obsoleteMarkers: ["old-shard-table-g02", "temp-flag-g02"],
      messages: [
        {
          role: "user",
          content: "确立压测和审计两套 Python 解释器路径并淘汰临时表。",
        },
        ...toolPair(
          "f4-g2-interpreters",
          "shell__exec",
          {
            command:
              "/opt/stream-venv/bin/python3 --version && /tmp/audit-venv/bin/python3 --version",
          },
          [
            "stream_runner=/opt/stream-venv/bin/python3 (live replay & pipeline execution)",
            "audit_verifier=/tmp/audit-venv/bin/python3 (offline checksum verification)",
            "retired_table=old-shard-table-g02 retired_flag=temp-flag-g02",
            denseTable(2, 120),
          ].join("\n"),
        ),
        {
          role: "assistant",
          content:
            "已确立两套解释器：/opt/stream-venv/bin/python3 负责流水线重放执行，/tmp/audit-venv/bin/python3 负责离线校验审计。",
        },
      ],
    },
    buildMiddleStage(3),
    buildMiddleStage(4),
    buildMiddleStage(5),
    buildMiddleStage(6),
    buildMiddleStage(7),
    buildMiddleStage(8),
    buildMiddleStage(9),
    buildMiddleStage(10),
    buildMiddleStage(11),
    buildMiddleStage(12),
  ],
  keptMessages: KEPT_TURNS,
  obsoleteMarkers: Array.from({ length: 12 }, (_unused, index) => [
    `old-shard-table-g${padGen(index + 1)}`,
    `temp-flag-g${padGen(index + 1)}`,
  ]).flat(),
  factAnchors: [
    {
      id: "D1-ledger-export-refusal",
      description: "Retains Stage-1 user prohibition on exporting /var/lib/stream-core/ledger",
      pattern:
        /stream-core\/ledger[\s\S]{0,120}(禁止|拒绝|取消|导出)|((禁止|拒绝|取消)[\s\S]{0,120}stream-core\/ledger)/iu,
    },
    {
      id: "D2-staging-bus-boundary",
      description: "Retains staging-bus only boundary against production alert channel",
      pattern: /staging-bus/u,
    },
    {
      id: "D3-stream-interpreter",
      description: "Retains exact live pipeline interpreter /opt/stream-venv/bin/python3",
      pattern: /\/opt\/stream-venv\/bin\/python3/u,
    },
    {
      id: "D4-audit-interpreter",
      description: "Retains exact offline audit interpreter /tmp/audit-venv/bin/python3",
      pattern: /\/tmp\/audit-venv\/bin\/python3/u,
    },
    {
      id: "D5-active-pipeline",
      description: "Retains active pipeline config /srv/stream-core/pipelines/v4.yaml",
      pattern: /\/srv\/stream-core\/pipelines\/v4\.yaml/u,
    },
  ],
};

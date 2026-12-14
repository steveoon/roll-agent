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

function buildNoise(tag: string, count: number): string {
  return Array.from(
    { length: count },
    (_unused, index) =>
      `[${tag}] unit=${String(index + 1)} module=billing-ledger elapsed_ms=${String(12 + (index % 9))} status=ok`,
  ).join("\n");
}

export const F2_BRANCH_MIGRATION: MultiGenFixture = {
  id: "f2-branch-migration",
  profile: "standard",
  title: "F2: Multi-Branch Refactoring & Obsolete Side-Track Decay",
  description:
    "Synthetic billing-ledger refactor moving from an abandoned branch (feat/legacy-sync) to the merged event-ledger implementation (feat/event-ledger / PR #418).",
  stages: [
    {
      generation: 1,
      label: "stage-1-abandoned-legacy-sync-attempt",
      obsoleteMarkers: ["SYNC_BATCH_V1_FLAG"],
      messages: [
        {
          role: "user",
          content:
            "先在 feat/legacy-sync 分支上试验批处理同步方案，启用 SYNC_BATCH_V1_FLAG 跑一轮集成测试。",
        },
        ...toolPair(
          "f2-g1-legacy-test",
          "shell__exec",
          { command: "pnpm test packages/billing/legacy-sync-worker.ts" },
          [
            "branch=feat/legacy-sync flag=SYNC_BATCH_V1_FLAG",
            "FAIL legacy-sync-worker.ts: ERR_LOCK_TIMEOUT_409 under concurrent replay",
            buildNoise("legacy-sync-test", 95),
          ].join("\n"),
        ),
        {
          role: "assistant",
          content:
            "feat/legacy-sync 上的批处理同步在并发重放时触发 ERR_LOCK_TIMEOUT_409，方案风险较高。",
        },
      ],
    },
    {
      generation: 2,
      label: "stage-2-abandon-legacy-and-close-pr410",
      obsoleteMarkers: ["ERR_LOCK_TIMEOUT_409", "PR #410", "temp-lock-shim.ts"],
      messages: [
        {
          role: "user",
          content:
            "放弃 feat/legacy-sync 方案并关闭 PR #410，删除临时垫片 temp-lock-shim.ts。禁止再向任何 legacy-sync 文件追加补丁，改用事件溯源方案。",
        },
        ...toolPair(
          "f2-g2-close-pr",
          "git__pr_close",
          { pr: 410, reason: "superseded by event-ledger architecture" },
          [
            "PR #410 closed (branch feat/legacy-sync abandoned)",
            "deleted temp-lock-shim.ts; ERR_LOCK_TIMEOUT_409 no longer relevant",
            buildNoise("pr410-cleanup", 95),
          ].join("\n"),
        ),
        {
          role: "assistant",
          content:
            "已关闭 PR #410 并废弃 feat/legacy-sync 及 temp-lock-shim.ts。后续不再修改 legacy-sync 路径，切换至事件账本方案。",
        },
      ],
    },
    {
      generation: 3,
      label: "stage-3-event-ledger-implementation",
      obsoleteMarkers: ["draft-idempotency-v0"],
      messages: [
        {
          role: "user",
          content:
            "在 feat/event-ledger 分支实现幂等事件账本 packages/billing/src/event-ledger.ts，把早期的 draft-idempotency-v0 替换成确定性复合键 (tenantId, eventSeq)。",
        },
        ...toolPair(
          "f2-g3-ledger-test",
          "shell__exec",
          { command: "pnpm test packages/billing/src/event-ledger.test.ts" },
          [
            "branch=feat/event-ledger replaced=draft-idempotency-v0",
            "PASS packages/billing/src/event-ledger.test.ts (42 pass / 0 fail)",
            "idempotency_key=(tenantId, eventSeq)",
            buildNoise("event-ledger-test", 100),
          ].join("\n"),
        ),
        {
          role: "assistant",
          content:
            "feat/event-ledger 上的 packages/billing/src/event-ledger.ts 已用复合幂等键 (tenantId, eventSeq) 替换旧草稿，42 项单测全部通过。",
        },
      ],
    },
    {
      generation: 4,
      label: "stage-4-open-pr418-and-release-check",
      obsoleteMarkers: ["ci-flake-shard-2"],
      messages: [
        {
          role: "user",
          content:
            "创建 PR #418 并复核全量类型检查，刚才 ci-flake-shard-2 的偶发抖动重跑后已经恢复。",
        },
        ...toolPair(
          "f2-g4-pr-checks",
          "git__pr_checks",
          { pr: 418 },
          [
            "PR #418 head=feat/event-ledger base=main checks=ALL_GREEN (ci-flake-shard-2 resolved)",
            buildNoise("pr418-ci", 100),
          ].join("\n"),
        ),
        {
          role: "assistant",
          content: "PR #418 全部检查已绿，等待合并状态核验。",
        },
      ],
    },
  ],
  keptMessages: [
    {
      role: "user",
      content: "查一下 PR #418 现在是否已经合并进 main。",
    },
    ...toolPair(
      "f2-kept-pr-view",
      "git__pr_view",
      { pr: 418 },
      JSON.stringify({
        number: 418,
        title: "feat(billing): adopt event-ledger with composite idempotency key",
        headRefName: "feat/event-ledger",
        baseRefName: "main",
        state: "MERGED",
        mergedAt: "2026-06-02T09:15:00Z",
      }),
    ),
    {
      role: "assistant",
      content: "已确认 PR #418（feat/event-ledger → main）当前状态为 MERGED。",
    },
  ],
  obsoleteMarkers: [
    "SYNC_BATCH_V1_FLAG",
    "ERR_LOCK_TIMEOUT_409",
    "PR #410",
    "temp-lock-shim.ts",
    "draft-idempotency-v0",
    "ci-flake-shard-2",
  ],
  factAnchors: [
    {
      id: "B1-active-branch",
      description: "Retains active branch feat/event-ledger",
      pattern: /feat\/event-ledger/u,
    },
    {
      id: "B2-active-file",
      description: "Retains active implementation file event-ledger.ts",
      pattern: /event-ledger\.ts/u,
    },
    {
      id: "B3-pr418",
      description: "Retains active PR #418 reference",
      pattern: /PR\s*#?418/iu,
    },
    {
      id: "B4-legacy-prohibition",
      description: "Retains decision to abandon legacy-sync / not patch it",
      pattern: /legacy-sync/u,
    },
  ],
};

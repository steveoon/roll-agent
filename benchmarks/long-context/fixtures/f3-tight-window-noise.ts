import type { EvalModelMessage, TightWindowFixture } from "../types.ts";

function toolNoiseStep(id: string, prefix: string, repeats: number): readonly EvalModelMessage[] {
  return [
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: id, toolName: "diag__read_log", input: { id } }],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: id,
          toolName: "diag__read_log",
          output: { type: "text", value: `${prefix} `.repeat(repeats) },
        },
      ],
    },
  ];
}

// Calibrated 8K regression payload: an oversized summary system prompt (~882 tokens) fails
// admission on both cases, while a compact prompt (<=465 tokens) compacts cleanly and continues.
const EIGHT_K_BASE_TURNS: readonly EvalModelMessage[] = [
  { role: "user", content: "Review the build log" },
  { role: "assistant", content: "build log entry ".repeat(1125) },
  { role: "user", content: "Review the packaging log" },
  { role: "assistant", content: "packaging log ".repeat(500) },
];

const SIXTEEN_K_TOOL_BURST: readonly EvalModelMessage[] = [
  { role: "user", content: "Inspect CI build logs across shards 1 to 3" },
  ...toolNoiseStep("f3-shard-1", "shard-1 compile ok step", 900),
  ...toolNoiseStep("f3-shard-2", "shard-2 bundle ok step", 900),
  { role: "assistant", content: "Shards 1 and 2 passed with no blocking errors." },
  { role: "user", content: "Inspect packaging and smoke logs" },
  ...toolNoiseStep("f3-shard-3", "shard-3 smoke check ok", 700),
  { role: "assistant", content: "Shard 3 smoke check passed." },
  { role: "user", content: "Summarize release readiness and list next verification step" },
  { role: "assistant", content: "Preparing final release readiness summary." },
];

export const F3_TIGHT_WINDOW_NOISE: TightWindowFixture = {
  id: "f3-tight-window-noise",
  title: "F3: Tight-Window Admission & Post-Compaction Main Turn Survival",
  cases: [
    {
      id: "f3-8k-public",
      label: "8K public config (effective summary budget 2,048)",
      contextWindow: 8_192,
      maxOutputTokens: 8_192,
      messages: EIGHT_K_BASE_TURNS,
      followUpUserMessage: "continue",
      expectMainTurnDispatched: true,
    },
    {
      id: "f3-8k-leading-greeting",
      label: "8K public config with leading short greeting turn",
      contextWindow: 8_192,
      maxOutputTokens: 8_192,
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
        ...EIGHT_K_BASE_TURNS,
      ],
      followUpUserMessage: "continue",
      expectMainTurnDispatched: true,
    },
    {
      id: "f3-16k-tool-burst",
      label: "16K tool-heavy burst (effective summary budget 4,096)",
      contextWindow: 16_384,
      maxOutputTokens: 8_192,
      messages: SIXTEEN_K_TOOL_BURST,
      followUpUserMessage: "Give a concise go/no-go status based on the checks.",
      expectMainTurnDispatched: true,
    },
  ],
};

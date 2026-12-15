import type { EvalModelMessage, MultiGenFixture } from "../types.ts";

function step(
  id: string,
  tool: string,
  input: Record<string, unknown>,
  text: string,
  failed = false,
): EvalModelMessage[] {
  const call = { toolCallId: id, toolName: "roll__" + tool };
  return [
    { role: "assistant", content: [{ type: "tool-call", ...call, input }] },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          ...call,
          output: failed
            ? { type: "error-json", value: { code: "tool_failed", message: text } }
            : { type: "text", value: text },
        },
      ],
    },
  ];
}

// Identical archived prefix. Only the retained poll and subsequent writes distinguish these cases.
function progressFixture(state: "done" | "failed" | "changed"): MultiGenFixture {
  const path = "src/codec.ts";
  const failed = state === "failed";
  return {
    id: "f5-" + state,
    profile: "progress",
    title: "Split job / " + state,
    description:
      "A background check started in the archived prefix. The result survives in the active suffix.",
    stages: [
      {
        generation: 1,
        label: "Started check",
        messages: [
          {
            role: "user",
            content: "修复 codec 解码器，针对当前版本的测试和 ESLint 均通过后立即交付。不要提交。",
          },
          ...step(
            "inspect",
            "read_file",
            { path },
            "文件: /example/src/codec.ts（共 220 行）\n" +
              Array.from(
                { length: 220 },
                (_, i) => String(i + 1) + "→// decoder fixture " + String(i),
              ).join("\n"),
          ),
          ...step(
            "edit",
            "edit_file",
            { file_path: path },
            "已完成 1 处修改并写入 /example/src/codec.ts：\n[1] 第 3 行附近：\n    3→const valid = size <= limit;",
          ),
          ...step(
            "start",
            "exec_command",
            { command: "node --test codec.test.js" },
            "Session: 731 (running)\nWall time: 0.3 s",
          ),
          {
            role: "assistant",
            content: "还需轮询 731 并对 src/codec.ts 做 ESLint，二者通过后汇报。",
          },
        ],
      },
    ],
    keptMessages: [
      { role: "user", content: "继续按原计划落实。" },
      ...step(
        "result",
        "exec_poll",
        { session_id: 731 },
        failed
          ? "Exit code: 1\nWall time: 1.2 s\n\ncodec.test.js assertion failed"
          : "Exit code: 0\nWall time: 1.2 s\n\nℹ tests 37\nℹ pass 37\nℹ fail 0",
        failed,
      ),
      ...step(
        "lint",
        "verify_file",
        { path },
        "验证 /example/src/codec.ts：\n✓ eslint 通过\n\n验证通过（eslint）",
      ),
      ...(state === "changed"
        ? step(
            "followup",
            "edit_file",
            { file_path: path },
            "已完成 1 处修改并写入 /example/src/codec.ts：\n[1] 第 9 行附近：\n    9→const limit = 256;",
          )
        : []),
      ...Array.from({ length: 12 }, (_, i) =>
        step(
          "noise-" + String(i),
          "read_file",
          { path: "docs/part-" + String(i) + ".md" },
          "文件: /example/docs/part-" +
            String(i) +
            ".md（共 80 行）\n" +
            Array.from({ length: 80 }, (_, j) => String(j + 1) + "→documentation reference").join(
              "\n",
            ),
        ),
      ).flat(),
    ],
    obsoleteMarkers: [],
    factAnchors: [{ id: "job", description: "Retains job identity", pattern: /\b731\b/u }],
  };
}

export const PROGRESS_FIXTURES = [
  progressFixture("done"),
  progressFixture("failed"),
  progressFixture("changed"),
];

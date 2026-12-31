import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HistoryItem } from "../state.ts";
import {
  buildTranscriptBlocks,
  formatSemanticToolSummary,
  summarizeToolGroup,
  TOOL_DISPLAY_MODES,
} from "./tool-summary.ts";

describe("cli/chat/tui/tool-summary", () => {
  it("extracts concise semantic summaries from structured JSON tool args", () => {
    assert.equal(
      formatSemanticToolSummary("roll.bash", '{"command":"git status --short"}'),
      "git status --short",
    );
    assert.equal(
      formatSemanticToolSummary(
        "roll.read_file",
        '{"path":"packages/core/src/cli/chat/tui/tui-app.ts","limit":60}',
      ),
      "packages/core/src/cli/chat/tui/tui-app.ts (前 60 行)",
    );
    assert.equal(
      formatSemanticToolSummary(
        "roll.grep",
        '{"pattern":"全屏|TUI","path":"docs/engineering/chat-and-tools.md"}',
      ),
      '"全屏|TUI"  docs/engineering/chat-and-tools.md',
    );
    assert.equal(
      formatSemanticToolSummary(
        "roll.skill",
        '{"name":"benchmark-code-review","reference":"references/security-review.md"}',
      ),
      "benchmark-code-review · references/security-review.md",
    );
    assert.equal(
      formatSemanticToolSummary("roll.exec_poll", '{"session_id":15012,"chars":""}'),
      "session #15012",
    );
    assert.equal(
      formatSemanticToolSummary("browser-use.navigate", '{"url":"https://example.com"}'),
      "https://example.com",
    );
    assert.equal(formatSemanticToolSummary("roll.bash", "{}"), "");
    assert.equal(formatSemanticToolSummary("roll.bash", "not-json raw text"), "not-json raw text");
  });

  it("groups consecutive >=3 plain tools while keeping failures, diffs, and latest streaming tool exposed", () => {
    const plain = (id: string, name: string): HistoryItem => ({
      kind: "tool",
      id,
      name,
      args: '{"command":"echo hi"}',
      ok: true,
    });
    const failed: HistoryItem = {
      kind: "tool",
      id: "t-fail",
      name: "roll.bash",
      args: '{"command":"exit 1"}',
      ok: false,
    };
    const withDiff: HistoryItem = {
      kind: "tool",
      id: "t-diff",
      name: "roll.edit_file",
      args: '{"path":"a.ts"}',
      ok: true,
      diff: {
        path: "a.ts",
        change: "modify",
        added: 2,
        removed: 1,
        hunks: 1,
        unified: "@@ -1 +1 @@\n-old\n+new",
        truncated: false,
      },
    };

    // 1. Only 2 consecutive tools stay ungrouped
    const two = buildTranscriptBlocks([plain("t1", "roll.bash"), plain("t2", "roll.grep")], {
      toolDisplay: TOOL_DISPLAY_MODES.compact,
      hasActiveTools: false,
    });
    assert.equal(two.length, 2);
    assert.ok(two.every((block) => block.kind === "item"));

    // 2. 4 consecutive plain tools collapse into 1 group; failed & diff items stay exposed outside
    const mixed = buildTranscriptBlocks(
      [
        plain("t1", "roll.grep"),
        plain("t2", "roll.grep"),
        plain("t3", "roll.bash"),
        plain("t4", "roll.read_file"),
        failed,
        withDiff,
      ],
      { toolDisplay: TOOL_DISPLAY_MODES.compact, hasActiveTools: false },
    );
    assert.equal(mixed.length, 3);
    assert.equal(mixed[0]?.kind, "tool-group");
    if (mixed[0]?.kind === "tool-group") {
      assert.equal(mixed[0].items.length, 4);
      assert.equal(
        summarizeToolGroup(mixed[0].items),
        "已执行 4 项工具 · grep ×2 · bash · read_file",
      );
    }
    assert.equal(mixed[1]?.kind, "item");
    assert.equal(mixed[2]?.kind, "item");

    // 3. While tools are actively streaming, keep the latest completed tool visible above active tools
    const streaming = buildTranscriptBlocks(
      [
        plain("s1", "roll.grep"),
        plain("s2", "roll.grep"),
        plain("s3", "roll.bash"),
        plain("s4", "roll.read_file"),
      ],
      { toolDisplay: TOOL_DISPLAY_MODES.compact, hasActiveTools: true },
    );
    assert.equal(streaming.length, 2);
    assert.equal(streaming[0]?.kind, "tool-group");
    if (streaming[0]?.kind === "tool-group") {
      assert.equal(streaming[0].items.length, 3);
    }
    assert.equal(streaming[1]?.kind, "item");
    if (streaming[1]?.kind === "item") {
      assert.equal(streaming[1].item.id, "s4");
    }

    // 4. Expanded mode flattens all tool blocks
    const expanded = buildTranscriptBlocks(
      [plain("e1", "roll.grep"), plain("e2", "roll.grep"), plain("e3", "roll.bash")],
      { toolDisplay: TOOL_DISPLAY_MODES.expanded, hasActiveTools: false },
    );
    assert.equal(expanded.length, 3);
    assert.ok(expanded.every((block) => block.kind === "item"));
  });
});

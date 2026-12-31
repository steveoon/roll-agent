import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CliPipelineProgress,
  renderGlidingBar,
  renderHairlineBar,
} from "./cli-pipeline-progress.ts";

describe("cli/utils/cli-pipeline-progress", () => {
  it("renders half-cell precision hairline bars and gliding bars cleanly", () => {
    const empty = renderHairlineBar(0, 10, false);
    const half = renderHairlineBar(0.5, 10, false);
    const full = renderHairlineBar(1, 10, false);
    assert.equal(empty.length, 10);
    assert.equal(half.length, 10);
    assert.equal(full.length, 10);
    assert.notEqual(empty, half);
    assert.notEqual(half, full);

    const frame0 = renderGlidingBar(0, 8, false);
    const frame4 = renderGlidingBar(4, 8, false);
    assert.equal(frame0.length, 8);
    assert.equal(frame4.length, 8);
    assert.notEqual(frame0, frame4);
  });

  it("emits clean throttled zero-ANSI lines in non-TTY mode", () => {
    let clock = 0;
    const chunks: string[] = [];
    const pipeline = new CliPipelineProgress(
      {
        title: "Roll 更新执行",
        isTTY: false,
        now: () => clock,
        nonTtyProgressIntervalMs: 5_000,
        stream: {
          isTTY: false,
          write: (chunk) => {
            chunks.push(String(chunk));
            return true;
          },
        },
      },
      [
        { id: "download", label: "下载 Roll" },
        { id: "activate", label: "激活新版本" },
      ],
    );

    pipeline.start();
    pipeline.startStep("download", { logLine: "获取 Roll v5.0.0 发行信息..." });
    pipeline.updateStep("download", { ratio: 0.25, logLine: "下载 Roll v5.0.0：25%" });
    clock = 2_000;
    pipeline.updateStep("download", { ratio: 0.5, logLine: "下载 Roll v5.0.0：50%" });
    clock = 5_500;
    pipeline.updateStep("download", { ratio: 0.75, logLine: "下载 Roll v5.0.0：75%" });
    pipeline.updateStep("download", { ratio: 1, logLine: "下载 Roll v5.0.0：100%" });
    pipeline.succeedStep("download", "已验证", "Roll v5.0.0 已验证");
    pipeline.skipStep("activate", "跳过", "");
    pipeline.finish();

    const joined = chunks.join("");
    assert.ok(!joined.includes("\x1b["), "non-TTY mode must emit zero ANSI cursor escapes");
    assert.ok(joined.includes("获取 Roll v5.0.0 发行信息..."));
    assert.ok(joined.includes("25%"));
    assert.ok(
      !joined.includes("50%"),
      "intermediate update within throttle window should be skipped",
    );
    assert.ok(joined.includes("75%"));
    assert.ok(joined.includes("100%"));
    assert.ok(joined.includes("Roll v5.0.0 已验证"));
  });

  it("renders interactive TTY pipeline frames, injects notices cleanly, and restores cursor on finish", () => {
    let clock = 10_000;
    const chunks: string[] = [];
    const pipeline = new CliPipelineProgress(
      {
        title: "Roll 更新执行",
        isTTY: true,
        reducedMotion: false,
        now: () => clock,
        frameIntervalMs: 1_000,
        stream: {
          isTTY: true,
          columns: 96,
          write: (chunk) => {
            chunks.push(String(chunk));
            return true;
          },
        },
      },
      [
        { id: "s1", label: "检查版本" },
        { id: "s2", label: "安装更新" },
      ],
    );

    pipeline.start();
    pipeline.startStep("s1", { detail: "联网查询…" });
    clock += 1_200;
    pipeline.succeedStep("s1", "v5.0.0");
    pipeline.startStep("s2", { ratio: 0.5, detail: "10 / 20 MiB" });
    pipeline.printNotice("warn", "检测到配置可迁移");
    clock += 800;
    pipeline.succeedStep("s2", "完成");
    pipeline.finish();

    const output = chunks.join("");
    assert.ok(output.includes("\x1b[?25l"), "TTY mode hides cursor while animating");
    assert.ok(output.includes("\x1b[?25h"), "TTY mode must restore cursor on finish");
    assert.ok(output.includes("Roll 更新执行"));
    assert.ok(output.includes("检测到配置可迁移"));
    assert.ok(output.includes("100%"));
  });
});

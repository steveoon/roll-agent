import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectGitVcsContext, parseGitStatusSnapshot } from "./vcs-context.ts";

test("parseGitStatusSnapshot 只保留 branch/dirty/ahead/behind，不暴露文件名", () => {
  const snapshot = parseGitStatusSnapshot(
    "## feature/checkpoint...origin/feature/checkpoint [ahead 2, behind 1]\n M secret-name.txt\n?? token.env\n",
  );

  assert.deepEqual(snapshot, {
    branch: "feature/checkpoint",
    dirty: true,
    ahead: 2,
    behind: 1,
  });
  assert.doesNotMatch(JSON.stringify(snapshot), /secret-name|token\.env/u);
});

test("parseGitStatusSnapshot 支持 unborn/detached/clean", () => {
  assert.deepEqual(parseGitStatusSnapshot("## No commits yet on main\n"), {
    branch: "main",
    dirty: false,
  });
  assert.deepEqual(parseGitStatusSnapshot("## HEAD (no branch)\n"), {
    dirty: false,
  });
  assert.equal(parseGitStatusSnapshot(""), undefined);
});

test("inspectGitVcsContext 非仓库或探测失败时 fail open", async () => {
  assert.equal(await inspectGitVcsContext("/path/that/does/not/exist", 100), undefined);
});

test("inspectGitVcsContext 在无 .git 的普通目录快检跳过 git 进程", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-non-git-"));
  const prevTrace = process.env["ROLL_PERF_TRACE"];
  const prevGitDir = process.env["GIT_DIR"];
  const prevGitWorkTree = process.env["GIT_WORK_TREE"];
  delete process.env["GIT_DIR"];
  delete process.env["GIT_WORK_TREE"];
  process.env["ROLL_PERF_TRACE"] = "1";
  let stderr = "";
  const origStderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    const result = await inspectGitVcsContext(dir, 500);
    assert.equal(result, undefined);
    const events = stderr
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { phase?: string; meta?: { skipped?: boolean } });
    const vcsEvent = events.find((event) => event.phase === "turn.vcsContext");
    assert.equal(vcsEvent?.meta?.skipped, true);
  } finally {
    process.stderr.write = origStderr;
    if (prevTrace === undefined) delete process.env["ROLL_PERF_TRACE"];
    else process.env["ROLL_PERF_TRACE"] = prevTrace;
    if (prevGitDir !== undefined) process.env["GIT_DIR"] = prevGitDir;
    if (prevGitWorkTree !== undefined) process.env["GIT_WORK_TREE"] = prevGitWorkTree;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspectGitVcsContext 存在 .git 文件（如 worktree 形态）时不会误判为跳过", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-git-file-"));
  writeFileSync(join(dir, ".git"), "gitdir: /nonexistent/worktree\n", "utf8");
  const prevTrace = process.env["ROLL_PERF_TRACE"];
  process.env["ROLL_PERF_TRACE"] = "1";
  let stderr = "";
  const origStderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    const result = await inspectGitVcsContext(dir, 500);
    assert.equal(result, undefined);
    const events = stderr
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { phase?: string; meta?: { skipped?: boolean } });
    const vcsEvent = events.find((event) => event.phase === "turn.vcsContext");
    assert.equal(vcsEvent?.meta?.skipped, false);
  } finally {
    process.stderr.write = origStderr;
    if (prevTrace === undefined) delete process.env["ROLL_PERF_TRACE"];
    else process.env["ROLL_PERF_TRACE"] = prevTrace;
    rmSync(dir, { recursive: true, force: true });
  }
});

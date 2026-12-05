import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PERF_TRACE_ENV,
  PERF_TRACE_EVENT_TYPE,
  emitPerfTrace,
  isPerfTraceEnabled,
  startPerfSpan,
} from "./perf-trace.ts";
import {
  SESSION_OCCUPANCY_CAPABILITY as preflightOccupancyCapability,
  THREAD_STORE_SCHEMA_VERSION as preflightSchemaVersion,
  ThreadLibraryMigrationRequiredError as PreflightMigrationError,
  inspectThreadLibrary as preflightInspectThreadLibrary,
} from "./store/thread-library-preflight.ts";
import {
  SESSION_OCCUPANCY_CAPABILITY,
  THREAD_STORE_SCHEMA_VERSION,
  ThreadLibraryMigrationRequiredError,
  inspectThreadLibrary,
} from "./index.ts";

function captureStreams(run: () => void): { readonly stdout: string; readonly stderr: string } {
  let stdout = "";
  let stderr = "";
  const origStdout = process.stdout.write.bind(process.stdout);
  const origStderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    run();
  } finally {
    process.stdout.write = origStdout;
    process.stderr.write = origStderr;
  }
  return { stdout, stderr };
}

test("ROLL_PERF_TRACE 默认关闭时不向 stdout/stderr 输出任何内容", () => {
  const prev = process.env[PERF_TRACE_ENV];
  delete process.env[PERF_TRACE_ENV];
  try {
    assert.equal(isPerfTraceEnabled(), false);
    const out = captureStreams(() => {
      emitPerfTrace("test.disabled", { durationMs: 12, meta: { cached: false } });
      const span = startPerfSpan("test.span");
      span.end({ ok: true });
    });
    assert.equal(out.stdout, "");
    assert.equal(out.stderr, "");
  } finally {
    if (prev !== undefined) process.env[PERF_TRACE_ENV] = prev;
  }
});

test("ROLL_PERF_TRACE=1 仅向 stderr 写结构化 JSONL 且 span.end 幂等", () => {
  const prev = process.env[PERF_TRACE_ENV];
  process.env[PERF_TRACE_ENV] = "1";
  try {
    assert.equal(isPerfTraceEnabled(), true);
    const out = captureStreams(() => {
      emitPerfTrace("test.point", { meta: { label: "boot", omitted: undefined } });
      const span = startPerfSpan("test.span", { base: 1 });
      span.end({ done: true });
      span.end({ done: false });
    });
    assert.equal(out.stdout, "");
    const lines = out.stderr
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(lines.length, 2);
    assert.equal(lines[0]?.["type"], PERF_TRACE_EVENT_TYPE);
    assert.equal(lines[0]?.["phase"], "test.point");
    assert.deepEqual(lines[0]?.["meta"], { label: "boot" });
    assert.equal(lines[1]?.["phase"], "test.span");
    assert.equal(typeof lines[1]?.["durationMs"], "number");
    assert.deepEqual(lines[1]?.["meta"], { base: 1, done: true });
  } finally {
    if (prev === undefined) delete process.env[PERF_TRACE_ENV];
    else process.env[PERF_TRACE_ENV] = prev;
  }
});

test("轻量 preflight 模块与主入口导出保持完全一致引用和行为", () => {
  assert.strictEqual(preflightInspectThreadLibrary, inspectThreadLibrary);
  assert.strictEqual(preflightSchemaVersion, THREAD_STORE_SCHEMA_VERSION);
  assert.strictEqual(preflightOccupancyCapability, SESSION_OCCUPANCY_CAPABILITY);
  assert.strictEqual(PreflightMigrationError, ThreadLibraryMigrationRequiredError);

  const dir = mkdtempSync(join(tmpdir(), "roll-preflight-test-"));
  try {
    const preflight = preflightInspectThreadLibrary(dir);
    assert.equal(preflight.status, "new");
    assert.equal(preflight.schemaVersion, null);
    assert.equal(preflight.supportedSchemaVersion, THREAD_STORE_SCHEMA_VERSION);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

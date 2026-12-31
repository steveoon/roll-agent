import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { installFullscreenOutputGuard } from "./stderr-guard.ts";

describe("installFullscreenOutputGuard", () => {
  it("intercepts stderr and console writes during fullscreen and restores them cleanly", () => {
    const globalRecord = globalThis as Record<string, unknown>;
    const hadBefore = Object.prototype.hasOwnProperty.call(globalRecord, "AI_SDK_LOG_WARNINGS");
    const prevValue = globalRecord["AI_SDK_LOG_WARNINGS"];
    delete globalRecord["AI_SDK_LOG_WARNINGS"];

    const originalWrite = process.stderr.write;
    const rawWrites: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      rawWrites.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;

    const captured: Array<{ stream: "stdout" | "stderr"; line: string }> = [];
    try {
      const guard = installFullscreenOutputGuard({
        onCapturedLine: (stream, line) => {
          captured.push({ stream, line });
        },
      });

      assert.equal(globalRecord["AI_SDK_LOG_WARNINGS"], false);

      process.stderr.write("\u001b[33mWarning: schema compatibility\u001b[0m\n");
      console.warn("warn-from-console");
      console.log("log-from-console");

      assert.equal(rawWrites.length, 0, "stderr must not leak to terminal while guard is active");
      assert.deepEqual(captured, [
        { stream: "stderr", line: "Warning: schema compatibility" },
        { stream: "stderr", line: "warn-from-console" },
        { stream: "stdout", line: "log-from-console" },
      ]);

      guard.dispose();
      // Calling dispose twice is a safe no-op.
      guard.dispose();

      assert.equal(
        Object.prototype.hasOwnProperty.call(globalRecord, "AI_SDK_LOG_WARNINGS"),
        false,
      );

      process.stderr.write("after-dispose\n");
      assert.deepEqual(rawWrites, ["after-dispose\n"]);
    } finally {
      process.stderr.write = originalWrite;
      if (hadBefore) {
        globalRecord["AI_SDK_LOG_WARNINGS"] = prevValue;
      } else {
        delete globalRecord["AI_SDK_LOG_WARNINGS"];
      }
    }
  });

  it("preserves explicit user AI_SDK_LOG_WARNINGS logger", () => {
    const globalRecord = globalThis as Record<string, unknown>;
    const hadBefore = Object.prototype.hasOwnProperty.call(globalRecord, "AI_SDK_LOG_WARNINGS");
    const prevValue = globalRecord["AI_SDK_LOG_WARNINGS"];
    const customLogger = () => {};
    globalRecord["AI_SDK_LOG_WARNINGS"] = customLogger;

    try {
      const guard = installFullscreenOutputGuard();
      assert.equal(globalRecord["AI_SDK_LOG_WARNINGS"], customLogger);
      guard.dispose();
      assert.equal(globalRecord["AI_SDK_LOG_WARNINGS"], customLogger);
    } finally {
      if (hadBefore) {
        globalRecord["AI_SDK_LOG_WARNINGS"] = prevValue;
      } else {
        delete globalRecord["AI_SDK_LOG_WARNINGS"];
      }
    }
  });
});

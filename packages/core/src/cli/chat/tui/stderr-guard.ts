import { format } from "node:util";

const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex -- intentionally stripping ANSI escapes from captured stderr
  /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-?]*[ -/]*[@-~])/gu;

export interface FullscreenOutputGuardOptions {
  readonly onCapturedLine?: (stream: "stdout" | "stderr", line: string) => void;
  readonly suppressAiSdkWarnings?: boolean;
}

export interface FullscreenOutputGuard {
  dispose(): void;
}

type ConsoleMethodName = "log" | "info" | "warn" | "error" | "debug";
const CONSOLE_METHODS: readonly ConsoleMethodName[] = ["log", "info", "warn", "error", "debug"];

function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE_RE, "");
}

/**
 * Prevents external writes to `process.stderr` (such as Node `process.emitWarning`
 * from AI SDK schema warnings or third-party `console.*` calls) from writing
 * directly onto the alternate screen and corrupting the diff renderer's buffer.
 *
 * Restores all patched globals and streams synchronously on `dispose()`.
 */
export function installFullscreenOutputGuard(
  options: FullscreenOutputGuardOptions = {},
): FullscreenOutputGuard {
  const globalRecord = globalThis as Record<string, unknown>;
  const suppressAiSdkWarnings = options.suppressAiSdkWarnings !== false;
  const hadAiSdkKey = Object.prototype.hasOwnProperty.call(globalRecord, "AI_SDK_LOG_WARNINGS");
  const previousAiSdkWarnings = globalRecord["AI_SDK_LOG_WARNINGS"];
  let patchedAiSdkWarnings = false;

  if (suppressAiSdkWarnings && previousAiSdkWarnings === undefined) {
    globalRecord["AI_SDK_LOG_WARNINGS"] = false;
    patchedAiSdkWarnings = true;
  }

  const hadOwnStderrWrite = Object.prototype.hasOwnProperty.call(process.stderr, "write");
  const originalStderrWrite = process.stderr.write;
  let stderrRemainder = "";

  const emitLines = (stream: "stdout" | "stderr", rawText: string, flushRemainder: boolean) => {
    if (options.onCapturedLine === undefined) {
      return;
    }
    const combined = (stream === "stderr" ? stderrRemainder : "") + stripAnsi(rawText);
    const parts = combined.split(/\r?\n/u);
    const trailing = parts.pop() ?? "";
    if (stream === "stderr") {
      stderrRemainder = flushRemainder ? "" : trailing;
    }
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        options.onCapturedLine(stream, trimmed);
      }
    }
    if (flushRemainder) {
      const trimmed = trailing.trim();
      if (trimmed.length > 0) {
        options.onCapturedLine(stream, trimmed);
      }
    }
  };

  const interceptedStderrWrite: typeof process.stderr.write = (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean => {
    const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : "utf8";
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    const text =
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(encoding as BufferEncoding);
    emitLines("stderr", text, false);
    if (done !== undefined) {
      queueMicrotask(() => {
        done(null);
      });
    }
    return true;
  };

  process.stderr.write = interceptedStderrWrite;

  const consoleRecord = console as unknown as Record<
    ConsoleMethodName,
    (...args: unknown[]) => void
  >;
  const savedConsole = new Map<
    ConsoleMethodName,
    { readonly hadOwn: boolean; readonly fn: (...args: unknown[]) => void }
  >();

  for (const method of CONSOLE_METHODS) {
    savedConsole.set(method, {
      hadOwn: Object.prototype.hasOwnProperty.call(console, method),
      fn: consoleRecord[method],
    });
    const stream: "stdout" | "stderr" =
      method === "warn" || method === "error" ? "stderr" : "stdout";
    consoleRecord[method] = (...args: unknown[]) => {
      emitLines(stream, format(...args), true);
    };
  }

  let disposed = false;

  return {
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;

      if (stderrRemainder.trim().length > 0) {
        options.onCapturedLine?.("stderr", stderrRemainder.trim());
      }
      stderrRemainder = "";

      if (hadOwnStderrWrite) {
        process.stderr.write = originalStderrWrite;
      } else {
        delete (process.stderr as { write?: typeof process.stderr.write }).write;
      }

      for (const method of CONSOLE_METHODS) {
        const saved = savedConsole.get(method);
        if (!saved) continue;
        if (saved.hadOwn) {
          consoleRecord[method] = saved.fn;
        } else {
          delete (consoleRecord as Partial<Record<ConsoleMethodName, unknown>>)[method];
        }
      }

      if (patchedAiSdkWarnings) {
        if (hadAiSdkKey) {
          globalRecord["AI_SDK_LOG_WARNINGS"] = previousAiSdkWarnings;
        } else {
          delete globalRecord["AI_SDK_LOG_WARNINGS"];
        }
      }
    },
  };
}

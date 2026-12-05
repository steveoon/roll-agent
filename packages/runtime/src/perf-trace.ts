import { performance } from "node:perf_hooks";

export const PERF_TRACE_ENV = "ROLL_PERF_TRACE" as const;
export const PERF_TRACE_EVENT_TYPE = "roll.perf" as const;

export type PerfTraceMetaValue = string | number | boolean | null;
export type PerfTraceMeta = Readonly<Record<string, PerfTraceMetaValue | undefined>>;

export interface PerfTraceRecord {
  readonly type: typeof PERF_TRACE_EVENT_TYPE;
  readonly phase: string;
  readonly atMs: number;
  readonly pid: number;
  readonly durationMs?: number;
  readonly meta?: Readonly<Record<string, PerfTraceMetaValue>>;
}

export interface PerfTraceSpan {
  end(meta?: PerfTraceMeta): number;
}

const NOOP_SPAN: PerfTraceSpan = {
  end: () => 0,
};

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function sanitizeMeta(
  meta: PerfTraceMeta | undefined,
): Readonly<Record<string, PerfTraceMetaValue>> | undefined {
  if (meta === undefined) {
    return undefined;
  }
  const clean: Record<string, PerfTraceMetaValue> = {};
  let hasEntries = false;
  for (const [key, value] of Object.entries(meta)) {
    if (value !== undefined) {
      clean[key] = value;
      hasEntries = true;
    }
  }
  return hasEntries ? clean : undefined;
}

/**
 * Dynamic check so tests and CLI callers can toggle `ROLL_PERF_TRACE=1` without restart.
 * Zero allocations when disabled.
 */
export function isPerfTraceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[PERF_TRACE_ENV] === "1";
}

export function emitPerfTrace(
  phase: string,
  options: { readonly durationMs?: number; readonly meta?: PerfTraceMeta } = {},
): void {
  if (!isPerfTraceEnabled()) {
    return;
  }
  const cleanMeta = sanitizeMeta(options.meta);
  const record: PerfTraceRecord = {
    type: PERF_TRACE_EVENT_TYPE,
    phase,
    atMs: roundMs(performance.now()),
    pid: process.pid,
    ...(options.durationMs === undefined ? {} : { durationMs: roundMs(options.durationMs) }),
    ...(cleanMeta === undefined ? {} : { meta: cleanMeta }),
  };
  try {
    process.stderr.write(`${JSON.stringify(record)}\n`);
  } catch {
    // Diagnostic trace must never disrupt execution or JSON-RPC transport.
  }
}

export function startPerfSpan(phase: string, baseMeta?: PerfTraceMeta): PerfTraceSpan {
  if (!isPerfTraceEnabled()) {
    return NOOP_SPAN;
  }
  const startedAt = performance.now();
  let ended = false;
  return {
    end(meta?: PerfTraceMeta): number {
      if (ended) {
        return 0;
      }
      ended = true;
      const durationMs = performance.now() - startedAt;
      const mergedMeta =
        baseMeta === undefined && meta === undefined
          ? undefined
          : { ...(baseMeta ?? {}), ...(meta ?? {}) };
      emitPerfTrace(phase, {
        durationMs,
        ...(mergedMeta === undefined ? {} : { meta: mergedMeta }),
      });
      return durationMs;
    },
  };
}

const DEFAULT_REASONING_TAIL_LINES = 3;

export function formatReasoningDuration(durationMs: number): string {
  const seconds = Math.round(durationMs / 1000);
  return seconds < 1 ? "不到 1 秒" : `${String(seconds)} 秒`;
}

export function countReasoningChars(text: string): number {
  return text.replace(/\s/g, "").length;
}

export function formatReasoningSummary(text: string, durationMs?: number): string {
  const chars = countReasoningChars(text);
  const stats =
    durationMs === undefined
      ? `${String(chars)} 字`
      : `${formatReasoningDuration(durationMs)} · ${String(chars)} 字`;
  return `推理过程 · ${stats} · 已折叠`;
}

/** Keep only the last few non-empty lines for live reasoning preview. */
export function reasoningTail(text: string, maxLines = DEFAULT_REASONING_TAIL_LINES): string {
  const lines = text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  const tail = lines.slice(-maxLines);
  return lines.length > tail.length ? ["…", ...tail].join("\n") : tail.join("\n");
}

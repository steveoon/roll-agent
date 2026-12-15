import type { TranscriptHistoryReader } from "../store/transcript-history.ts";
import type { TranscriptToolInput } from "./transcript-tool.ts";

// Match literals on the original string so case conversion cannot move snippet offsets.
function literal(value: string) {
  return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "iu");
}

// Rank only the bounded, redacted window. A cursor identifies the same upper
// sequence and rank, then advances to older windows. Never store search state.
export function searchUserHistory(
  history: TranscriptHistoryReader,
  input: TranscriptToolInput,
  redact: (text: string) => string,
) {
  const [upper, rank] = input.cursor?.split(":") ?? ["start", "0"];
  const offset = Number(rank);
  const query = input.query;
  const words = query?.split(/[\s,，、|]+/u).filter(Boolean) ?? [];
  const terms = [...new Map(words.map((word) => [word.toLowerCase(), word])).values()];
  if (query && (!terms.length || terms.length > 12)) throw new Error("query 需要 1 至 12 个关键词");
  // Partial Chinese overlaps can suggest a rewrite, but never outrank a
  // literal hit. Bound the extra work independently of the query length.
  const pairs = [
    ...new Set(
      terms
        .filter((term) => term.length > 2)
        .flatMap((term) =>
          [...term.matchAll(/(?=(\p{Script=Han}{2}))/gu)].map((match) => match[1]!),
        ),
    ),
  ].slice(0, 24);
  const phrase = query ? literal(query) : undefined;
  const patterns = terms.map(literal);
  const page = history({
    kind: "users",
    checkpointId: input.checkpointId,
    ...(upper === "start" ? {} : { through: Number(upper) }),
  });
  if (!("candidates" in page) || page.checkpointId !== input.checkpointId) {
    throw new Error("历史查找范围不匹配");
  }
  const matches = [];
  // In browse mode, show one example of each recurring template first.
  // Defer repeats to later ranks without losing a sequence or its exact text.
  const seen = new Set<string>();
  for (const candidate of page.candidates) {
    // A dangling quote in one text part must not affect redaction of the next.
    const text = candidate.textParts.map(redact).join("\n");
    const exact = phrase ? text.search(phrase) : -1;
    const positions = patterns.map((pattern) => text.search(pattern)).filter((pos) => pos >= 0);
    const partial = Boolean(query && !positions.length);
    if (partial) {
      for (const pair of pairs) {
        const pos = text.indexOf(pair);
        if (pos >= 0) positions.push(pos);
      }
      if (!positions.length) continue;
    }
    const relevance = partial
      ? positions.length / (pairs.length + 1)
      : exact >= 0
        ? terms.length + 1
        : positions.length;
    let score = relevance;
    if (!query) {
      const template = text.toLowerCase().replace(/\d+/gu, "#").replace(/\s+/gu, " ").trim();
      if (seen.has(template)) score = -1;
      seen.add(template);
    }
    const position = exact >= 0 ? exact : Math.min(...positions);
    const start = query ? Math.max(0, position - 50) : 0;
    const snippet = text.slice(start, start + 200);
    const { checkpointId, generation, sequence } = candidate;
    matches.push({
      score,
      hit: { checkpointId, generation, sequence, snippet, ...(partial ? { partial: true } : {}) },
    });
  }
  matches.sort((a, b) => b.score - a.score || b.hit.sequence - a.hit.sequence);
  if (offset > 0 && offset >= matches.length) throw new Error("cursor 超出候选范围");
  const entries = matches.slice(offset, offset + (input.limit ?? 5)).map((m) => m.hit);
  const end = offset + entries.length;
  const nextCursor =
    end < matches.length
      ? `${upper}:${end}`
      : page.nextThrough === undefined
        ? undefined
        : `${page.nextThrough}:0`;
  return {
    checkpointId: page.checkpointId,
    entries,
    ...(nextCursor ? { nextCursor } : {}),
    completeness: page.completeness,
    skippedOversize: page.skipped,
    ...(page.skippedInvalid ? { skippedInvalid: page.skippedInvalid } : {}),
  };
}

import { sanitizeForDisplay } from "../../utils/tool-format.ts";
import type { HistoryItem } from "../state.ts";

export const TOOL_DISPLAY_MODES = {
  compact: "compact",
  expanded: "expanded",
} as const;

export type ToolDisplayMode = (typeof TOOL_DISPLAY_MODES)[keyof typeof TOOL_DISPLAY_MODES];

/** Minimum consecutive plain completed tool calls before auto-collapsing into a Tool Group. */
export const TOOL_GROUP_THRESHOLD = 3;

export type ToolHistoryItem = Extract<HistoryItem, { readonly kind: "tool" }>;

export type TranscriptBlock =
  | {
      readonly kind: "item";
      readonly id: string;
      readonly item: HistoryItem;
      readonly startItemIndex: number;
      readonly endItemIndex: number;
    }
  | {
      readonly kind: "tool-group";
      readonly id: string;
      readonly items: readonly ToolHistoryItem[];
      readonly startItemIndex: number;
      readonly endItemIndex: number;
    };

export function shortToolName(fullName: string): string {
  const dot = fullName.indexOf(".");
  return dot >= 0 && dot < fullName.length - 1 ? fullName.slice(dot + 1) : fullName;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = sanitizeForDisplay(value).replace(/\s+/g, " ").trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseJsonObject(rawArgs: string): Record<string, unknown> | undefined {
  const trimmed = rawArgs.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Malformed or truncated JSON falls back cleanly to raw preview
  }
  return undefined;
}

const GENERIC_SEMANTIC_KEYS = [
  "url",
  "app",
  "query",
  "path",
  "file_path",
  "filePath",
  "command",
  "cmd",
  "name",
  "title",
  "target",
  "action",
  "status",
  "id",
  "message",
  "explanation",
] as const;

/**
 * Extracts a concise human-readable argument summary from structured JSON tool arguments so
 * coding sessions stay legible without walls of `{ "pattern": "...", "path": "..." }` noise.
 * Falls back cleanly to the sanitized raw string for non-JSON or truncated payloads.
 */
export function formatSemanticToolSummary(toolName: string, rawArgs: string): string {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0 || trimmed === "{}") {
    return "";
  }
  const obj = parseJsonObject(trimmed);
  if (obj === undefined) {
    return sanitizeForDisplay(rawArgs);
  }

  const short = shortToolName(toolName).toLowerCase();

  if (short === "bash" || short === "exec_command" || short === "shell" || short === "run") {
    const cmd = asNonEmptyString(obj["command"] ?? obj["cmd"]);
    if (cmd !== undefined) return cmd;
  }

  if (short === "exec_poll" || short === "poll") {
    const sessionId = obj["session_id"] ?? obj["sessionId"];
    const chars = asNonEmptyString(obj["chars"]);
    const idLabel =
      typeof sessionId === "number" || typeof sessionId === "string"
        ? `#${String(sessionId)}`
        : undefined;
    if (idLabel !== undefined) {
      return chars !== undefined ? `${idLabel} · ${chars}` : `session ${idLabel}`;
    }
  }

  if (
    short === "read_file" ||
    short === "read" ||
    short === "view_file" ||
    short === "write_file" ||
    short === "edit_file" ||
    short === "patch_file" ||
    short === "list_dir" ||
    short === "ls"
  ) {
    const filePath = asNonEmptyString(obj["path"] ?? obj["file_path"] ?? obj["filePath"]);
    if (filePath !== undefined) {
      const startLine = asFiniteNumber(obj["start_line"] ?? obj["startLine"] ?? obj["offset"]);
      const endLine = asFiniteNumber(obj["end_line"] ?? obj["endLine"]);
      const limit = asFiniteNumber(obj["limit"]);
      if (startLine !== undefined && endLine !== undefined) {
        return `${filePath} (L${String(startLine)}–${String(endLine)})`;
      }
      if (startLine !== undefined && limit !== undefined) {
        return `${filePath} (L${String(startLine)}+${String(limit)})`;
      }
      if (limit !== undefined) {
        return `${filePath} (前 ${String(limit)} 行)`;
      }
      return filePath;
    }
  }

  if (
    short === "grep" ||
    short === "search" ||
    short === "ripgrep" ||
    short === "find_files" ||
    short === "glob"
  ) {
    const pattern = asNonEmptyString(obj["pattern"] ?? obj["query"] ?? obj["glob"]);
    const targetPath = asNonEmptyString(obj["path"] ?? obj["directory"] ?? obj["dir"]);
    if (pattern !== undefined && targetPath !== undefined) {
      return `"${pattern}"  ${targetPath}`;
    }
    if (pattern !== undefined) return `"${pattern}"`;
    if (targetPath !== undefined) return targetPath;
  }

  if (short === "skill") {
    const name = asNonEmptyString(obj["name"]);
    const ref = asNonEmptyString(obj["reference"]);
    if (name !== undefined) {
      return ref !== undefined ? `${name} · ${ref}` : name;
    }
  }

  // Generic semantic fallback for MCP / Agent tools
  const picked: string[] = [];
  for (const key of GENERIC_SEMANTIC_KEYS) {
    const val = asNonEmptyString(obj[key]);
    if (val !== undefined && !picked.includes(val)) {
      picked.push(val);
      if (picked.length >= 2) break;
    }
  }
  if (picked.length > 0) {
    return picked.join(" · ");
  }

  return sanitizeForDisplay(rawArgs);
}

/**
 * Formats a compact group heading such as:
 * `已执行 19 项工具 · grep ×10 · bash ×4 · read_file ×3 · skill ×2`
 */
export function summarizeToolGroup(items: readonly ToolHistoryItem[]): string {
  const counts = new Map<string, number>();
  for (const item of items) {
    const name = shortToolName(item.name);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const top = ranked
    .slice(0, 4)
    .map(([name, count]) => (count > 1 ? `${name} ×${String(count)}` : name));
  if (ranked.length > 4) {
    top.push(`等 ${String(ranked.length)} 类`);
  }
  const head = `已执行 ${String(items.length)} 项工具`;
  return top.length > 0 ? `${head} · ${top.join(" · ")}` : head;
}

function isCollapsiblePlainTool(item: HistoryItem): item is ToolHistoryItem {
  return item.kind === "tool" && item.ok !== false && item.diff === undefined;
}

/**
 * Groups consecutive plain completed tool calls into collapsible `tool-group` blocks while keeping:
 * - failed tools (`ok === false`) and file-change diff tools automatically exposed,
 * - the most recent completed tool exposed while another tool is actively streaming,
 * - all tools expanded when `toolDisplay === "expanded"`.
 */
export function buildTranscriptBlocks(
  items: readonly HistoryItem[],
  options: {
    readonly toolDisplay: ToolDisplayMode;
    readonly hasActiveTools: boolean;
  },
): readonly TranscriptBlock[] {
  if (options.toolDisplay === TOOL_DISPLAY_MODES.expanded) {
    return items.map((item, idx) => ({
      kind: "item",
      id: item.id,
      item,
      startItemIndex: idx,
      endItemIndex: idx + 1,
    }));
  }

  const blocks: TranscriptBlock[] = [];
  let i = 0;
  while (i < items.length) {
    const current = items[i]!;
    if (!isCollapsiblePlainTool(current)) {
      blocks.push({
        kind: "item",
        id: current.id,
        item: current,
        startItemIndex: i,
        endItemIndex: i + 1,
      });
      i += 1;
      continue;
    }

    const runStart = i;
    const run: ToolHistoryItem[] = [];
    while (i < items.length) {
      const candidate = items[i]!;
      if (!isCollapsiblePlainTool(candidate)) break;
      run.push(candidate);
      i += 1;
    }
    const runEnd = i;
    const isTrailingActiveRun = options.hasActiveTools && runEnd === items.length;

    if (run.length < TOOL_GROUP_THRESHOLD) {
      for (let j = 0; j < run.length; j += 1) {
        const item = run[j]!;
        blocks.push({
          kind: "item",
          id: item.id,
          item,
          startItemIndex: runStart + j,
          endItemIndex: runStart + j + 1,
        });
      }
      continue;
    }

    if (isTrailingActiveRun) {
      // Keep the latest completed tool visible right above active live tools; fold earlier items
      const grouped = run.slice(0, -1);
      const latest = run[run.length - 1]!;
      blocks.push({
        kind: "tool-group",
        id: `tool-group:${grouped[0]!.id}`,
        items: grouped,
        startItemIndex: runStart,
        endItemIndex: runEnd - 1,
      });
      blocks.push({
        kind: "item",
        id: latest.id,
        item: latest,
        startItemIndex: runEnd - 1,
        endItemIndex: runEnd,
      });
    } else {
      blocks.push({
        kind: "tool-group",
        id: `tool-group:${run[0]!.id}`,
        items: run,
        startItemIndex: runStart,
        endItemIndex: runEnd,
      });
    }
  }

  return blocks;
}

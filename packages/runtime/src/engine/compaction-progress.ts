import type { ModelMessage } from "ai";

// A lossy index into visible history, never an outcome ledger, cache or approval.
// Only project known Roll tool envelopes. Never copy command lines, file bodies,
// assistant prose, stderr or arbitrary tool fields into a reminder.
const MAX_ENTRIES = 16;
const MAX_INDEX_CHARS = 1024;

type Entry = {
  readonly key: string;
  readonly hint: string;
  readonly priority: 1 | 2 | 3;
  readonly checkNames?: string;
};

function field(input: unknown, key: string): unknown {
  return typeof input === "object" && input !== null && Object.hasOwn(input, key)
    ? (input as Record<string, unknown>)[key]
    : undefined;
}

function progressEntry(
  tool: string,
  input: unknown,
  text: string,
  failed: boolean,
): Entry | undefined {
  if (tool === "roll__exec_poll" || tool === "roll__exec_command" || tool === "roll__bash") {
    const exit = /^Exit code: (-?\d{1,10})(?:\n|$)/u.exec(text)?.[1];
    if (tool === "roll__exec_poll") {
      const id = field(input, "session_id");
      if (typeof id !== "number" || !Number.isSafeInteger(id)) return;
      if (exit !== undefined) {
        const separator = text.indexOf("\n\n");
        const body =
          separator >= 0 && text.slice(separator + 2).trim()
            ? "（输出在当前上下文的保留原文，无需回查归档）"
            : "";
        return {
          key: "job:" + String(id),
          hint: `job ${id} exited ${exit}${failed ? " (failed)" : ""}${body}`,
          priority: 3,
        };
      }
      // "Session: ... (running)" is a snapshot, never evidence of current liveness.
      return;
    }
    // An unlabelled exit could be mistaken for a different pending test. Only
    // label simple direct invocations, and never infer coverage or test counts.
    const command = field(input, "command");
    if (exit === undefined || typeof command !== "string") return;
    const check = /^(?:node_modules\/\.bin\/)?(eslint|tsc|node --test)(?: [\w./=-]+)*$/u.exec(
      command,
    )?.[1];
    if (!check) return;
    return {
      key: "command:" + check,
      hint: check + " exit " + exit + (failed ? " (failed)" : ""),
      priority: 1,
    };
  }

  const write = tool === "roll__edit_file" || tool === "roll__write_file";
  if (!write && tool !== "roll__verify_file") return;
  const rawPath = field(input, write ? "file_path" : "path");
  if (typeof rawPath !== "string" || !/^[\p{L}\p{N}_.@+/-]{1,140}$/u.test(rawPath)) return;
  const path = rawPath.replace(/^(?:\.\/)+/u, "");
  if (!path) return;
  if (write) {
    if (failed || !/^(?:已完成 \d+ 处修改并写入 |已写入 )/u.test(text)) return;
    const action = tool === "roll__edit_file" ? "edit_file 局部修改 " : "write_file 写入 ";
    return { key: "write:" + path, hint: action + path, priority: 2 };
  }
  if (!text.startsWith("验证 ")) return;
  const passed = /\n\n验证通过（([\w, -]{1,80})）$/u.exec(text)?.[1];
  const result = failed ? "failed" : passed ? "passed " + passed : "unconfirmed";
  return {
    key: "verify:" + path,
    hint: `verify ${path} ${result}`,
    priority: 2,
    ...(!failed && passed ? { checkNames: passed } : {}),
  };
}

/** Keep the most recent status for each key. Exit results outrank individual files.
 * Omit read-only noise; recent originals are already present in the main request.
 * Preserve chronological order, including writes after a successful check. */
export function retainedProgress(messages: readonly ModelMessage[]): string[] {
  const calls = new Map<string, { name: string; input: unknown }>();
  const entries = new Map<string, Entry>();
  for (const message of messages) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === "tool-call") {
          calls.set(part.toolCallId, { name: part.toolName, input: part.input });
        }
      }
    }
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type !== "tool-result") continue;
      const call = calls.get(part.toolCallId);
      calls.delete(part.toolCallId);
      if (!call || call.name !== part.toolName) continue;
      const { output } = part;
      const text =
        output.type === "text"
          ? output.value
          : output.type === "error-json" && field(output.value, "code") === "tool_failed"
            ? field(output.value, "message")
            : undefined;
      if (typeof text !== "string") continue;
      let entry = progressEntry(call.name, call.input, text, output.type !== "text");
      if (!entry) continue;
      if (entry.key.startsWith("write:")) {
        const path = entry.key.slice(6);
        // The archived edit and a later edit may share a path. Make their
        // relative order explicit even if the intervening check is evicted.
        const verification = entries.get("verify:" + path);
        entries.delete("verify:" + path);
        const checks = verification
          ? (verification.checkNames ?? "文件检查")
          : entries.get(entry.key)?.checkNames;
        if (checks) {
          entry = {
            ...entry,
            checkNames: checks,
            hint: `归档片段之后另有操作：${entry.hint}（晚于 ${checks} 检查，之前的测试与检查均不能证明新版本通过）`,
          };
        }
      }
      entries.delete(entry.key);
      entries.set(entry.key, entry);
    }
  }
  const recent = [...entries.values()].reverse();
  const selected = new Set<Entry>();
  let remaining = MAX_INDEX_CHARS - 1;
  for (const entry of recent.toSorted((a, b) => b.priority - a.priority)) {
    const size = entry.hint.length + 3;
    if (size > remaining) continue;
    selected.add(entry);
    remaining -= size;
    if (selected.size === MAX_ENTRIES) break;
  }
  return recent
    .reverse()
    .filter((entry) => selected.has(entry))
    .map((entry) => entry.hint);
}

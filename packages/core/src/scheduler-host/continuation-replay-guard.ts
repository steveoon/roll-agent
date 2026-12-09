import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  TOOL_OUTCOME_KINDS,
  canonicalizeApprovalInput,
  type PolicyDecision,
  type ThreadSnapshot,
  type ToolPolicy,
  type ToolPolicyContext,
} from "@roll-agent/runtime";

export const CONTINUATION_REPLAY_DENIED_REASON =
  "该操作在原任务或本轮放行阶段已成功执行完成，为防止重复产生副作用已自动阻止；请基于已有结果继续收尾，不要重复执行";

const POSIX_SHELL_TOOLS = new Set(["bash", "exec_command"]);
const SKIP_GUARD_TOOLS = new Set([
  "roll.read_file",
  "roll.grep",
  "roll.list_files",
  "roll.skill",
  "roll.transcript",
  "roll.exec_poll",
  "roll.exec_list",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalizeDir(baseCwd: string, rawDir: string): string {
  const resolved = resolve(baseCwd, rawDir);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function normalizePathField(baseCwd: string, rawPath: string): string {
  const resolved = resolve(baseCwd, rawPath);
  try {
    return realpathSync(resolved);
  } catch {
    try {
      return join(realpathSync(dirname(resolved)), basename(resolved));
    } catch {
      return resolved;
    }
  }
}

/**
 * Computes a deterministic identity fingerprint for a potentially side-effectful tool call.
 * Shell tools normalize by `(family, resolvedWorkdir, trimmedCommand)` so omitted defaults
 * (`workdir`, `timeout_ms`, `yield_time_ms`, `explanation`) do not evade replay detection.
 */
export function computeCompletedActionFingerprint(
  agentName: string,
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  baseCwd: string,
): string | undefined {
  const fullKey = `${agentName}.${toolName}`;
  if (SKIP_GUARD_TOOLS.has(fullKey)) {
    return undefined;
  }
  if (agentName === "roll" && (POSIX_SHELL_TOOLS.has(toolName) || toolName === "powershell")) {
    const command = typeof input.command === "string" ? input.command.trim() : "";
    if (command.length === 0) return undefined;
    const rawWorkdir = typeof input.workdir === "string" ? input.workdir : ".";
    const resolvedWorkdir = canonicalizeDir(baseCwd, rawWorkdir);
    const family = toolName === "powershell" ? "powershell" : "posix";
    return `shell:${family}:${resolvedWorkdir}:${command}`;
  }

  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === "explanation") continue;
    if ((key === "path" || key === "file_path") && typeof value === "string") {
      normalized[key] = normalizePathField(baseCwd, value);
    } else {
      normalized[key] = value;
    }
  }
  const canonical = canonicalizeApprovalInput(normalized);
  if (!canonical.ok) {
    return undefined;
  }
  return `tool:${fullKey}:${canonical.inputHash}`;
}

function extractMessageToolCallInputs(
  snapshot: ThreadSnapshot,
): ReadonlyMap<string, Readonly<Record<string, unknown>>> {
  const inputs = new Map<string, Readonly<Record<string, unknown>>>();
  const collectFromMessages = (
    messages: readonly { readonly role: string; readonly content: unknown }[],
  ) => {
    for (const message of messages) {
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (
          isPlainRecord(part) &&
          part.type === "tool-call" &&
          typeof part.toolCallId === "string" &&
          isPlainRecord(part.input)
        ) {
          inputs.set(part.toolCallId, part.input);
        }
      }
    }
  };
  collectFromMessages(snapshot.transcript.map((entry) => entry.message));
  collectFromMessages(snapshot.messages);
  return inputs;
}

export interface CompletedApprovedActionInput {
  readonly agentName: string;
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly baseCwd?: string;
}

export interface CollectCompletedActionsInput {
  readonly snapshot: ThreadSnapshot;
  readonly approvedAction?: CompletedApprovedActionInput;
  readonly approvedActions?: readonly CompletedApprovedActionInput[];
  readonly baseCwd: string;
}

/**
 * Collects fingerprints of all successfully completed tool executions in the source thread
 * snapshot plus all directly executed approved actions for this invocation attempt (e.g. prior
 * step B and just-executed step C) so continuation cannot replay them.
 */
export function collectCompletedActionFingerprints(
  input: CollectCompletedActionsInput,
): ReadonlySet<string> {
  const fingerprints = new Set<string>();
  const messageInputs = extractMessageToolCallInputs(input.snapshot);

  for (const execution of input.snapshot.toolExecutions) {
    if (execution.outcome.kind !== TOOL_OUTCOME_KINDS.success) {
      continue;
    }
    const messageInput = messageInputs.get(execution.toolCallId);
    const rawInput =
      messageInput ?? (isPlainRecord(execution.input.value) ? execution.input.value : undefined);
    if (rawInput === undefined) continue;
    const fp = computeCompletedActionFingerprint(
      execution.agentName,
      execution.toolName,
      rawInput,
      input.baseCwd,
    );
    if (fp !== undefined) {
      fingerprints.add(fp);
    }
  }

  const completedApproved: readonly CompletedApprovedActionInput[] = [
    ...(input.approvedAction !== undefined ? [input.approvedAction] : []),
    ...(input.approvedActions ?? []),
  ];
  for (const approved of completedApproved) {
    const approvedFp = computeCompletedActionFingerprint(
      approved.agentName,
      approved.toolName,
      approved.input,
      approved.baseCwd ?? input.baseCwd,
    );
    if (approvedFp !== undefined) {
      fingerprints.add(approvedFp);
    }
  }

  return fingerprints;
}

/**
 * Wraps the continuation turn's unattended policy to block exact replays of already-completed
 * non-read-only actions (such as prior step A or just-executed action B) without recording them
 * as new pending approvals.
 */
export class ContinuationReplayGuardPolicy implements ToolPolicy {
  private readonly inner: ToolPolicy;
  private completedFingerprints: ReadonlySet<string>;
  private readonly baseCwd: string;

  constructor(inner: ToolPolicy, completedFingerprints: ReadonlySet<string>, baseCwd: string) {
    this.inner = inner;
    this.completedFingerprints = completedFingerprints;
    this.baseCwd = baseCwd;
  }

  /** 在取得原会话独占锁后刷新防重放指纹，避免锁前读快照与并发续跑之间的 TOCTOU 竞态。 */
  replaceCompletedFingerprints(next: ReadonlySet<string>): void {
    this.completedFingerprints = next;
  }

  check(context: ToolPolicyContext): PolicyDecision {
    if (context.annotations?.readOnlyHint === true) {
      return this.inner.check(context);
    }
    const fp = computeCompletedActionFingerprint(
      context.agentName,
      context.toolName,
      context.input,
      this.baseCwd,
    );
    if (fp !== undefined && this.completedFingerprints.has(fp)) {
      return {
        action: "deny",
        reason: CONTINUATION_REPLAY_DENIED_REASON,
      };
    }
    return this.inner.check(context);
  }
}

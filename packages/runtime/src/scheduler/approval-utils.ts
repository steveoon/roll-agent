import { createHash } from "node:crypto";
import { z } from "zod";
import { TOOL_EXECUTION_PERSISTENCE_LIMITS } from "../tool-bridge/tool-execution-record.ts";

export const APPROVAL_PRECONDITION_KINDS = {
  fileWrite: "file_write",
} as const;

export const fileWriteApprovalPreconditionSchema = z
  .object({
    kind: z.literal(APPROVAL_PRECONDITION_KINDS.fileWrite),
    /** SHA-256 hex digest of raw file bytes at approval time; `null` means file did not exist. */
    baselineDigest: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .nullable(),
    admittedExternal: z.boolean(),
    admittedTarget: z.string().min(1).optional(),
  })
  .readonly();

export const scheduleApprovalPreconditionsSchema = fileWriteApprovalPreconditionSchema;
export type FileWriteApprovalPrecondition = z.infer<typeof fileWriteApprovalPreconditionSchema>;
export type ScheduleApprovalPreconditions = z.infer<typeof scheduleApprovalPreconditionsSchema>;

export type ParsedApprovalPreconditionsResult =
  | { readonly ok: true; readonly preconditions: ScheduleApprovalPreconditions | undefined }
  | { readonly ok: false; readonly reason: string };

export function serializeApprovalPreconditions(
  preconditions: ScheduleApprovalPreconditions,
): string {
  const parsed = scheduleApprovalPreconditionsSchema.parse(preconditions);
  return JSON.stringify({
    kind: parsed.kind,
    baselineDigest: parsed.baselineDigest,
    admittedExternal: parsed.admittedExternal,
    ...(parsed.admittedTarget !== undefined ? { admittedTarget: parsed.admittedTarget } : {}),
  });
}

export function parseApprovalPreconditions(
  json: string | undefined,
): ParsedApprovalPreconditionsResult {
  if (json === undefined) {
    return { ok: true, preconditions: undefined };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { ok: false, reason: "审批记录的前置基线 JSON 格式损坏，无法安全重放" };
  }
  const parsed = scheduleApprovalPreconditionsSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: "审批记录的前置基线校验失败，无法安全重放" };
  }
  return { ok: true, preconditions: parsed.data };
}

export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1_000;
export const MAX_APPROVAL_SUMMARY_CHARS = 240;

/**
 * Tools whose runtime behavior depends on an ephemeral interactive surface, in-memory process
 * session handle, or schedule-management guard cannot be deterministically replayed after an
 * unattended run exits.
 */
export const NON_REPLAYABLE_TOOL_KEYS = new Set<string>([
  "roll.ask_user_input",
  "roll.client_ui_inspect",
  "roll.client_ui_update",
  "roll.schedule_create",
  "roll.schedule_extend",
  "roll.exec_poll",
  "roll.exec_list",
]);

export const TOOL_REQUESTED_CONFIRMATION_REASON = "tool_requested_confirmation" as const;

export type CanonicalApprovalInputResult =
  | {
      readonly ok: true;
      readonly canonicalJson: string;
      readonly inputHash: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

function normalizeJsonValue(
  value: unknown,
  seen: Set<object>,
): { ok: true; value: unknown } | { ok: false; reason: string } {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return { ok: true, value };
  }
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? { ok: true, value }
      : { ok: false, reason: "参数包含非有限数字（NaN / Infinity），无法无损序列化重放" };
  }
  if (typeof value !== "object") {
    return { ok: false, reason: `参数包含不可序列化类型（${typeof value}），无法无损重放` };
  }
  if (seen.has(value)) {
    return { ok: false, reason: "参数包含循环引用，无法无损重放" };
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const normalized: unknown[] = [];
      for (const item of value) {
        if (item === undefined) {
          return { ok: false, reason: "数组参数包含 undefined 元素，无法无损重放" };
        }
        const entry = normalizeJsonValue(item, seen);
        if (!entry.ok) return entry;
        normalized.push(entry.value);
      }
      return { ok: true, value: normalized };
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return { ok: false, reason: "参数包含非普通对象，无法无损重放" };
    }
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item === undefined) continue;
      const entry = normalizeJsonValue(item, seen);
      if (!entry.ok) return entry;
      sorted[key] = entry.value;
    }
    return { ok: true, value: sorted };
  } finally {
    seen.delete(value);
  }
}

export function canonicalizeApprovalInput(
  input: Readonly<Record<string, unknown>>,
): CanonicalApprovalInputResult {
  const normalized = normalizeJsonValue(input, new Set<object>());
  if (!normalized.ok) {
    return normalized;
  }
  const canonicalJson = JSON.stringify(normalized.value);
  if (Buffer.byteLength(canonicalJson, "utf8") > TOOL_EXECUTION_PERSISTENCE_LIMITS.inputBytes) {
    return {
      ok: false,
      reason: `参数体积超过 ${String(TOOL_EXECUTION_PERSISTENCE_LIMITS.inputBytes)} 字节上限，无法自动持久化重放`,
    };
  }
  const inputHash = createHash("sha256").update(canonicalJson).digest("hex");
  return { ok: true, canonicalJson, inputHash };
}

function singleLineClip(text: string, maxChars: number = MAX_APPROVAL_SUMMARY_CHARS): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1)}…`;
}

export function summarizeApprovalAction(
  agentName: string,
  toolName: string,
  input: Readonly<Record<string, unknown>>,
): string {
  const qualified = `${agentName}.${toolName}`;
  if (
    agentName === "roll" &&
    (toolName === "bash" || toolName === "powershell" || toolName === "exec_command") &&
    typeof input.command === "string" &&
    input.command.trim().length > 0
  ) {
    return `${qualified}: ${singleLineClip(input.command)}`;
  }
  if (agentName === "roll") {
    const targetPath =
      typeof input.file_path === "string"
        ? input.file_path
        : typeof input.path === "string"
          ? input.path
          : undefined;
    if (targetPath !== undefined && targetPath.trim().length > 0) {
      return `${qualified}: ${singleLineClip(targetPath)}`;
    }
  }
  const keys = Object.keys(input).filter((key) => input[key] !== undefined);
  if (keys.length === 0) {
    return qualified;
  }
  return `${qualified} (${singleLineClip(keys.join(", "), 120)})`;
}

export interface RawPendingApprovalAction {
  readonly agentName: string;
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly reason?: string;
  readonly preconditions?: ScheduleApprovalPreconditions;
}

export interface PreparedScheduleApprovalAction {
  readonly agentName: string;
  readonly toolName: string;
  readonly summary: string;
  readonly inputJson?: string;
  readonly inputHash: string;
  readonly reason?: string;
  readonly preconditionsJson?: string;
  readonly replayable: boolean;
  readonly nonReplayableReason?: string;
}

export function prepareScheduleApprovalActions(
  items: readonly RawPendingApprovalAction[],
): readonly PreparedScheduleApprovalAction[] {
  const prepared: PreparedScheduleApprovalAction[] = [];
  const seenKeys = new Set<string>();
  for (const item of items) {
    const qualified = `${item.agentName}.${item.toolName}`;
    const canonical = canonicalizeApprovalInput(item.input);
    const inputHash = canonical.ok
      ? canonical.inputHash
      : createHash("sha256")
          .update(`${qualified}\u0000${item.reason ?? ""}\u0000${String(prepared.length)}`)
          .digest("hex");
    const dedupeKey = `${qualified}\u0000${inputHash}`;
    if (seenKeys.has(dedupeKey)) {
      continue;
    }
    seenKeys.add(dedupeKey);

    let replayable = true;
    let nonReplayableReason: string | undefined;
    if (item.reason === TOOL_REQUESTED_CONFIRMATION_REASON) {
      replayable = false;
      nonReplayableReason =
        "该操作依赖临时执行上下文或已过期的工具审批令牌，无法脱离原运行直接重放";
    } else if (NON_REPLAYABLE_TOOL_KEYS.has(qualified)) {
      replayable = false;
      nonReplayableReason = `工具 ${qualified} 依赖原始会话或交互上下文，不支持离线一键重放`;
    } else if (!canonical.ok) {
      replayable = false;
      nonReplayableReason = canonical.reason;
    }

    prepared.push({
      agentName: item.agentName,
      toolName: item.toolName,
      summary: summarizeApprovalAction(item.agentName, item.toolName, item.input),
      ...(canonical.ok ? { inputJson: canonical.canonicalJson } : {}),
      inputHash,
      ...(item.reason !== undefined ? { reason: item.reason } : {}),
      ...(item.preconditions !== undefined
        ? { preconditionsJson: serializeApprovalPreconditions(item.preconditions) }
        : {}),
      replayable,
      ...(nonReplayableReason !== undefined ? { nonReplayableReason } : {}),
    });
  }
  return prepared;
}

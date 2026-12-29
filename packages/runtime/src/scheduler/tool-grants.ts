import { statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { ruleBasedClassifier } from "../bash/classifier/index.ts";
import { isWithinWorkdirRoot } from "../bash/workdir.ts";
import { expandTilde } from "../store/thread-store.ts";
import { canonicalResourcePath, resolveFilePath } from "../tool-bridge/file-tools/file-io.ts";

export const SCHEDULE_TOOL_GRANT_MODES = {
  inherit: "inherit",
  grants: "grants",
} as const;
export type ScheduleToolGrantMode =
  (typeof SCHEDULE_TOOL_GRANT_MODES)[keyof typeof SCHEDULE_TOOL_GRANT_MODES];

export const SCHEDULE_TOOL_GRANT_LIMITS = {
  maxAllowTools: 64,
  maxAllowReadPaths: 32,
  maxPatternChars: 128,
  maxPathChars: 1024,
} as const;

const TOOL_GRANT_PATTERN_REGEX = /^[a-zA-Z0-9_-]+\.(?:\*|[a-zA-Z0-9_-]+)$/u;

export const scheduleToolGrantPatternSchema = z
  .string()
  .trim()
  .min(3)
  .max(SCHEDULE_TOOL_GRANT_LIMITS.maxPatternChars)
  .regex(TOOL_GRANT_PATTERN_REGEX, "工具授权模式必须为 <agent>.<tool> 或 <agent>.*（不允许全局 *）")
  .refine((value) => value !== "roll.*", {
    message:
      "不允许使用 roll.* 宽通配；内建工具请精确指定工具名或使用 allowSafeShell/allowReadPaths",
  });

export const scheduleToolGrantsSchema = z
  .object({
    mode: z.enum([SCHEDULE_TOOL_GRANT_MODES.inherit, SCHEDULE_TOOL_GRANT_MODES.grants]),
    allowTools: z
      .array(scheduleToolGrantPatternSchema)
      .max(SCHEDULE_TOOL_GRANT_LIMITS.maxAllowTools),
    allowReadPaths: z
      .array(z.string().trim().min(1).max(SCHEDULE_TOOL_GRANT_LIMITS.maxPathChars))
      .max(SCHEDULE_TOOL_GRANT_LIMITS.maxAllowReadPaths)
      .optional(),
    allowSafeShell: z.boolean().optional(),
  })
  .strict();

export type ScheduleToolGrants = z.output<typeof scheduleToolGrantsSchema>;

export interface ScheduleToolGrantPatch {
  readonly allowTools?: readonly string[];
  readonly allowReadPaths?: readonly string[];
  readonly allowSafeShell?: boolean;
}

export const BUILTIN_READ_ONLY_FILE_TOOL_NAMES = new Set<string>([
  "read_file",
  "list_dir",
  "glob",
  "grep",
  "verify_file",
]);

export const BUILTIN_SHELL_TOOL_NAMES = new Set<string>(["bash", "powershell", "exec_command"]);

export const NEVER_GRANTABLE_TOOL_KEYS = new Set<string>([
  "roll.schedule_create",
  "roll.schedule_extend",
  "roll.agent_install",
]);

const NON_PERMANENT_TOOL_KEYS = new Set<string>([
  ...NEVER_GRANTABLE_TOOL_KEYS,
  "roll.write_file",
  "roll.edit_file",
]);

function normalizeReadPath(raw: string): string {
  const expanded = expandTilde(raw.trim());
  if (!isAbsolute(expanded)) {
    throw new Error(`allowReadPaths 必须为绝对路径：${raw}`);
  }
  return resolve(expanded);
}

function dedupeSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

export function normalizeScheduleToolGrants(input: ScheduleToolGrants): ScheduleToolGrants {
  const parsed = scheduleToolGrantsSchema.parse(input);
  const allowTools = dedupeSorted(parsed.allowTools.map((pattern) => pattern.trim()));
  const allowReadPaths =
    parsed.allowReadPaths !== undefined && parsed.allowReadPaths.length > 0
      ? dedupeSorted(parsed.allowReadPaths.map(normalizeReadPath))
      : undefined;
  const allowSafeShell = parsed.allowSafeShell === true ? true : undefined;
  return {
    mode: parsed.mode,
    allowTools,
    ...(allowReadPaths !== undefined ? { allowReadPaths } : {}),
    ...(allowSafeShell !== undefined ? { allowSafeShell } : {}),
  };
}

export function parseScheduleToolGrantsJson(
  json: string | null | undefined,
): ScheduleToolGrants | undefined {
  if (json === null || json === undefined || json.trim().length === 0) {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(json) as unknown;
  } catch {
    throw new Error("schedule tool_grants_json 不是合法 JSON");
  }
  return normalizeScheduleToolGrants(scheduleToolGrantsSchema.parse(raw));
}

export function serializeScheduleToolGrants(grants: ScheduleToolGrants | undefined): string | null {
  if (grants === undefined) {
    return null;
  }
  return JSON.stringify(normalizeScheduleToolGrants(grants));
}

export function matchesToolGrantPattern(
  pattern: string,
  agentName: string,
  toolName: string,
): boolean {
  const trimmed = pattern.trim();
  if (!TOOL_GRANT_PATTERN_REGEX.test(trimmed)) {
    return false;
  }
  const dot = trimmed.indexOf(".");
  if (dot <= 0) {
    return false;
  }
  const patternAgent = trimmed.slice(0, dot);
  const patternTool = trimmed.slice(dot + 1);
  if (patternAgent !== agentName) {
    return false;
  }
  return patternTool === "*" || patternTool === toolName;
}

function isContainedPath(rootDir: string, targetPath: string): boolean {
  const rel = relative(rootDir, targetPath);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function matchesAllowedReadPath(
  allowedPaths: readonly string[] | undefined,
  workdir: string,
  requestedPath: string,
): boolean {
  if (allowedPaths === undefined || allowedPaths.length === 0) {
    return false;
  }
  const resolvedTarget = resolveFilePath(workdir, requestedPath);
  const canonicalTarget = canonicalResourcePath(resolvedTarget);
  for (const rawAllowed of allowedPaths) {
    const resolvedAllowed = resolve(expandTilde(rawAllowed));
    const canonicalAllowed = canonicalResourcePath(resolvedAllowed);
    if (isContainedPath(canonicalAllowed, canonicalTarget)) {
      return true;
    }
  }
  return false;
}

export function mergeScheduleToolGrantPatch(
  existing: ScheduleToolGrants | undefined,
  patch: ScheduleToolGrantPatch,
): ScheduleToolGrants {
  const baseTools = existing?.allowTools ?? [];
  const basePaths = existing?.allowReadPaths ?? [];
  const allowTools = dedupeSorted([
    ...baseTools,
    ...(patch.allowTools ?? []).map((item) => item.trim()),
  ]);
  const mergedPaths = dedupeSorted([
    ...basePaths,
    ...(patch.allowReadPaths ?? []).map(normalizeReadPath),
  ]);
  const allowSafeShell =
    patch.allowSafeShell === true || existing?.allowSafeShell === true ? true : undefined;
  return normalizeScheduleToolGrants({
    mode: SCHEDULE_TOOL_GRANT_MODES.grants,
    allowTools,
    ...(mergedPaths.length > 0 ? { allowReadPaths: mergedPaths } : {}),
    ...(allowSafeShell !== undefined ? { allowSafeShell } : {}),
  });
}

export function describeScheduleToolGrants(grants: ScheduleToolGrants | undefined): string {
  if (grants === undefined || grants.mode !== SCHEDULE_TOOL_GRANT_MODES.grants) {
    return "跟随全局审批策略";
  }
  const parts: string[] = [];
  if (grants.allowTools.length > 0) {
    parts.push(`工具：${grants.allowTools.join("、")}`);
  }
  if (grants.allowReadPaths !== undefined && grants.allowReadPaths.length > 0) {
    parts.push(`只读外路径：${grants.allowReadPaths.join("、")}`);
  }
  if (grants.allowSafeShell === true) {
    parts.push("允许工作区内安全 Shell");
  }
  return parts.length > 0 ? parts.join("；") : "仅跟随全局审批策略";
}

export type PermanentGrantDerivation =
  | {
      readonly eligible: true;
      readonly patch: ScheduleToolGrantPatch;
      readonly description: string;
    }
  | {
      readonly eligible: false;
      readonly reason: string;
    };

export interface ApprovalPermanentGrantCandidate {
  readonly agentName: string;
  readonly toolName: string;
  readonly cwd: string;
  readonly inputJson: string | undefined;
  readonly reason: string | undefined;
}

function parseInputObject(inputJson: string | undefined): Record<string, unknown> | undefined {
  if (inputJson === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(inputJson);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Determine whether an approved scheduled action can safely be promoted into the
 * schedule's permanent `toolGrants` allowlist. Destructive actions, workspace-escaping
 * shell commands, file writes, and schedule-mutation tools are never eligible.
 */
export function derivePermanentGrantPatchFromApproval(
  approval: ApprovalPermanentGrantCandidate,
): PermanentGrantDerivation {
  const key = `${approval.agentName}.${approval.toolName}`;
  if (approval.reason !== undefined && approval.reason.includes("破坏性")) {
    return { eligible: false, reason: "破坏性操作不可加入永久白名单" };
  }
  if (NON_PERMANENT_TOOL_KEYS.has(key)) {
    return { eligible: false, reason: `${key} 涉及文件写入或任务变更，不支持一键永久放行` };
  }

  const input = parseInputObject(approval.inputJson);

  if (approval.agentName === "roll" && BUILTIN_SHELL_TOOL_NAMES.has(approval.toolName)) {
    const command = typeof input?.["command"] === "string" ? input["command"] : undefined;
    if (command === undefined || command.trim().length === 0) {
      return { eligible: false, reason: "缺少可核查的命令内容，不支持永久放行" };
    }
    const requestedWorkdir =
      typeof input?.["workdir"] === "string"
        ? resolve(approval.cwd, input["workdir"])
        : approval.cwd;
    if (!isWithinWorkdirRoot(approval.cwd, requestedWorkdir)) {
      return { eligible: false, reason: "越出任务工作目录的 Shell 命令不支持永久放行" };
    }
    const classification = ruleBasedClassifier.classify(command, requestedWorkdir);
    if (classification === "dangerous") {
      return { eligible: false, reason: "危险 Shell 命令不可加入永久白名单" };
    }
    if (classification === "workspace-escape") {
      return { eligible: false, reason: "访问工作目录以外路径的 Shell 命令不支持永久放行" };
    }
    return {
      eligible: true,
      patch: { allowSafeShell: true },
      description: "允许本任务在工作区内执行安全/常规 Shell（危险与越界命令仍拦截）",
    };
  }

  if (approval.agentName === "roll" && BUILTIN_READ_ONLY_FILE_TOOL_NAMES.has(approval.toolName)) {
    const rawPath = typeof input?.["path"] === "string" ? input["path"] : undefined;
    if (rawPath !== undefined && rawPath.trim().length > 0) {
      const resolvedTarget = resolveFilePath(approval.cwd, rawPath);
      const canonicalTarget = canonicalResourcePath(resolvedTarget);
      if (!isWithinWorkdirRoot(approval.cwd, canonicalTarget)) {
        let label = canonicalTarget;
        try {
          if (statSync(canonicalTarget).isDirectory()) {
            label = `${canonicalTarget}/`;
          }
        } catch {
          // Keep canonical target path when stat is unavailable.
        }
        return {
          eligible: true,
          patch: { allowReadPaths: [canonicalTarget] },
          description: `允许本任务只读访问路径 ${label}`,
        };
      }
    }
  }

  if (!TOOL_GRANT_PATTERN_REGEX.test(key)) {
    return { eligible: false, reason: `工具标识 ${key} 不符合白名单格式` };
  }
  return {
    eligible: true,
    patch: { allowTools: [key] },
    description: `允许本任务自动调用 ${key}`,
  };
}

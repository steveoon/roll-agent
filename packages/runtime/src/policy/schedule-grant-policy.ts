import type { PolicyDecision, ToolPolicy, ToolPolicyContext } from "../types/policy.ts";
import {
  BUILTIN_READ_ONLY_FILE_TOOL_NAMES,
  BUILTIN_SHELL_TOOL_NAMES,
  NEVER_GRANTABLE_TOOL_KEYS,
  SCHEDULE_TOOL_GRANT_MODES,
  matchesAllowedReadPath,
  matchesToolGrantPattern,
  type ScheduleToolGrants,
} from "../scheduler/tool-grants.ts";

export interface ScheduleToolGrantPolicyOptions {
  readonly inner: ToolPolicy;
  readonly grants: ScheduleToolGrants | undefined;
  readonly workdir: string;
}

/**
 * Per-schedule tool grant wrapper placed between `ConfigurableToolPolicy` and
 * `UnattendedToolPolicy`.
 *
 * Security invariants:
 * - Explicit `deny` from `inner` (global `default: deny` or tool `overrides=deny`) is never bypassed.
 * - Destructive actions (`annotations.destructiveHint === true`) are never silently allowed.
 * - Workspace-escaping calls (`annotations.escapesWorkspaceHint === true`) are only allowed
 *   for built-in read-only file tools whose target path falls inside `grants.allowReadPaths`.
 * - Safe/ordinary in-workdir shell commands require `grants.allowSafeShell === true`
 *   (or explicit `allowTools` match) and still block `dangerous` and `workspace-escape`.
 */
export class ScheduleToolGrantPolicy implements ToolPolicy {
  private readonly inner: ToolPolicy;
  private readonly grants: ScheduleToolGrants | undefined;
  private readonly workdir: string;

  constructor(options: ScheduleToolGrantPolicyOptions) {
    this.inner = options.inner;
    this.grants = options.grants;
    this.workdir = options.workdir;
  }

  check(context: ToolPolicyContext): PolicyDecision {
    const baseDecision = this.inner.check(context);
    if (baseDecision.action !== "confirm") {
      return baseDecision;
    }
    const grants = this.grants;
    if (grants === undefined || grants.mode !== SCHEDULE_TOOL_GRANT_MODES.grants) {
      return baseDecision;
    }

    // Write/edit tools record workspace containment in the approval baseline.
    if (
      context.annotations?.destructiveHint === true ||
      context.fileWriteBaseline?.admittedExternal === true
    ) {
      return baseDecision;
    }

    const key = `${context.agentName}.${context.toolName}`;
    if (NEVER_GRANTABLE_TOOL_KEYS.has(key)) {
      return baseDecision;
    }

    // Workspace escape requires explicit read-only path grant; `allowTools` never opens arbitrary paths.
    if (context.annotations?.escapesWorkspaceHint === true) {
      if (
        context.annotations.readOnlyHint === true &&
        context.agentName === "roll" &&
        BUILTIN_READ_ONLY_FILE_TOOL_NAMES.has(context.toolName)
      ) {
        const rawPath = context.input["path"];
        if (
          typeof rawPath === "string" &&
          rawPath.trim().length > 0 &&
          matchesAllowedReadPath(grants.allowReadPaths, this.workdir, rawPath)
        ) {
          return { action: "allow" };
        }
      }
      return baseDecision;
    }

    // Built-in shell tools are governed solely by explicit `allowSafeShell`; dangerous &
    // workspace-escape calls were already rejected above.
    if (context.agentName === "roll" && BUILTIN_SHELL_TOOL_NAMES.has(context.toolName)) {
      return grants.allowSafeShell === true ? { action: "allow" } : baseDecision;
    }

    // Never allow `roll.*` wildcard even if loaded from a tampered or hand-edited ledger.
    if (
      grants.allowTools.some(
        (pattern) =>
          pattern !== "roll.*" &&
          matchesToolGrantPattern(pattern, context.agentName, context.toolName),
      )
    ) {
      return { action: "allow" };
    }

    return baseDecision;
  }
}

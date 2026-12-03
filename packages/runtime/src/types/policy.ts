export interface ToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly escapesWorkspaceHint?: boolean;
}

export type PolicyAction = "allow" | "confirm" | "deny";

export interface PolicyDecision {
  readonly action: PolicyAction;
  readonly reason?: string;
}

/**
 * Verified file-write baseline captured by built-in file tools right before requesting confirmation.
 * `baselineDigest === null` means the target file did not exist when confirmation was requested.
 */
export interface ToolPolicyFileWriteBaseline {
  readonly baselineDigest: string | null;
  readonly admittedExternal: boolean;
  readonly admittedTarget?: string;
}

export interface ToolPolicyContext {
  readonly agentName: string;
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly annotations?: ToolAnnotations;
  /**
   * True during pre-preview deny checks before reading files or validating approval preconditions.
   * Unattended wrappers must pass `confirm` through without recording a pending action.
   */
  readonly preflightOnly?: boolean;
  /** Verified file-write baseline captured immediately before requesting confirmation. */
  readonly fileWriteBaseline?: ToolPolicyFileWriteBaseline;
}

export interface ToolPolicy {
  check(context: ToolPolicyContext): PolicyDecision;
}

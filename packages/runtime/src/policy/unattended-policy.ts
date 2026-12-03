import type {
  PolicyDecision,
  ToolPolicy,
  ToolPolicyContext,
  ToolPolicyFileWriteBaseline,
} from "../types/policy.ts";

export const UNATTENDED_CONFIRMATION_DENIED_REASON = "无人值守运行不支持交互确认";

export interface UnattendedDeniedConfirmation {
  readonly agentName: string;
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly reason: string | undefined;
  readonly fileWriteBaseline?: ToolPolicyFileWriteBaseline;
}

function cloneDeniedInput(input: Record<string, unknown>): Readonly<Record<string, unknown>> {
  try {
    return structuredClone(input);
  } catch {
    return { ...input };
  }
}

export class UnattendedToolPolicy implements ToolPolicy {
  private readonly inner: ToolPolicy;
  private readonly denied: UnattendedDeniedConfirmation[] = [];

  constructor(inner: ToolPolicy) {
    this.inner = inner;
  }

  get innerPolicy(): ToolPolicy {
    return this.inner;
  }

  check(context: ToolPolicyContext): PolicyDecision {
    const decision = this.inner.check(context);
    if (decision.action !== "confirm") {
      return decision;
    }
    if (context.preflightOnly === true) {
      return decision;
    }
    this.denied.push({
      agentName: context.agentName,
      toolName: context.toolName,
      input: cloneDeniedInput(context.input),
      reason: decision.reason,
      ...(context.fileWriteBaseline !== undefined
        ? { fileWriteBaseline: { ...context.fileWriteBaseline } }
        : {}),
    });
    return { action: "deny", reason: UNATTENDED_CONFIRMATION_DENIED_REASON };
  }

  get deniedConfirmations(): readonly UnattendedDeniedConfirmation[] {
    return [...this.denied];
  }
}

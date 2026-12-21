import { StructuredToolError } from "@roll-agent/sdk";
import type { AgentContext } from "@roll-agent/sdk";
import {
  isBrowserActionPolicyError,
  preflightBrowserAction,
  type BrowserActionApproval,
  type BrowserActionPolicyOptions,
  type BrowserSecurityConfig,
  type NativeBrowserRuntimePort,
} from "@roll-agent/browser";
import { toStructuredDesktopBridgeError } from "./desktop-browser-session.ts";
import {
  type RefApprovalTarget,
  approveBrowserAction,
  createBrowserActionApprovalRequest,
} from "./browser-action-approval.ts";

export type BrowserActionGuardResult = {
  readonly approvedByConfirmation: boolean;
};

type BrowserActionPolicyOptionsInput = {
  readonly approval?: BrowserActionApproval | undefined;
  readonly approvedByConfirmation?: boolean;
  readonly logActions?: boolean;
};

function resolveSecurityForBrowserActionPolicyOptions(
  runtime: Pick<NativeBrowserRuntimePort, "getConfig">,
  input: BrowserActionPolicyOptionsInput,
): BrowserSecurityConfig {
  const security = runtime.getConfig().security;
  if (input.approvedByConfirmation === true && security.actionPolicy === "confirm") {
    return {
      ...security,
      actionPolicy: "log",
    };
  }
  return security;
}

export function createBrowserActionPolicyOptions(
  ctx: AgentContext,
  runtime: Pick<NativeBrowserRuntimePort, "getConfig">,
  input: BrowserActionPolicyOptionsInput = {},
): BrowserActionPolicyOptions {
  const security = resolveSecurityForBrowserActionPolicyOptions(runtime, input);
  return {
    security,
    approveAction: approveBrowserAction,
    ...(input.approval !== undefined ? { approval: input.approval } : {}),
    ...(input.logActions === false
      ? {}
      : {
          onActionLog: (message) => {
            ctx.logger.info(message);
          },
        }),
  };
}

export function assertBrowserActionAllowed(
  ctx: AgentContext,
  runtime: Pick<NativeBrowserRuntimePort, "getConfig">,
  input: {
    readonly refTarget?: RefApprovalTarget;
    /** Set only at a verified pre-effect boundary. Later failures cannot replay the tool. */
    readonly beforeExecution?: { readonly tool: string; readonly summary: string };
    readonly action: string;
    readonly target: string;
    readonly url?: string;
    readonly approval?: BrowserActionApproval;
  },
): BrowserActionGuardResult {
  const decision = preflightBrowserAction({
    security: runtime.getConfig().security,
    action: input.action,
    target: input.target,
    ...(input.url !== undefined ? { url: input.url } : {}),
  });

  if (decision.ok) {
    if (decision.log) {
      ctx.logger.info(decision.message);
    }
    return { approvedByConfirmation: false };
  }

  if (
    decision.code === "needs_confirmation" &&
    input.approval !== undefined &&
    approveBrowserAction({ approval: input.approval, details: decision.details }, input.refTarget)
  ) {
    ctx.logger.info(
      `Browser action approved by browserActionApproval: ${input.action} ${input.target}`,
    );
    return { approvedByConfirmation: true };
  }

  ctx.logger.warn(`${decision.message} ${JSON.stringify(decision.details)}`);
  throw new StructuredToolError({
    code: decision.code,
    message: decision.message,
    details: {
      ...decision.details,
      ...(decision.code === "needs_confirmation"
        ? {
            ...(input.beforeExecution ? { executionState: "not_executed" } : {}),
            approvalRequest: {
              ...createBrowserActionApprovalRequest(decision.details, Date.now(), input.refTarget),
              ...input.beforeExecution,
            },
          }
        : {}),
    },
  });
}

export function toStructuredBrowserActionError(error: unknown): StructuredToolError | undefined {
  const bridgeError = toStructuredDesktopBridgeError(error);
  if (bridgeError !== undefined) {
    return bridgeError;
  }
  if (!isBrowserActionPolicyError(error)) {
    return undefined;
  }

  return new StructuredToolError({
    code: error.payload.code,
    message: error.payload.message,
    details: {
      ...error.payload.details,
      ...(error.payload.code === "needs_confirmation"
        ? { approvalRequest: createBrowserActionApprovalRequest(error.payload.details) }
        : {}),
    },
  });
}

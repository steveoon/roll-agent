import type { AppOutputResult } from "@roll-agent/protocol";
import type { JSONValue } from "@ai-sdk/provider";

export const TOOL_OUTCOME_KINDS = {
  success: "success",
  userRejected: "user_rejected",
  policyDenied: "policy_denied",
  invalidInput: "invalid_input",
  cancelled: "cancelled",
  toolFailed: "tool_failed",
} as const;

export const TOOL_CANCELLATION_EXECUTION_STATES = {
  notExecuted: "not_executed",
  outcomeUnknown: "outcome_unknown",
} as const;

export type ToolOutcomeKind = (typeof TOOL_OUTCOME_KINDS)[keyof typeof TOOL_OUTCOME_KINDS];
export type ToolCancellationExecutionState =
  (typeof TOOL_CANCELLATION_EXECUTION_STATES)[keyof typeof TOOL_CANCELLATION_EXECUTION_STATES];

export type ToolOutcome =
  | { readonly kind: typeof TOOL_OUTCOME_KINDS.success }
  | {
      readonly kind:
        | typeof TOOL_OUTCOME_KINDS.userRejected
        | typeof TOOL_OUTCOME_KINDS.policyDenied
        | typeof TOOL_OUTCOME_KINDS.invalidInput
        | typeof TOOL_OUTCOME_KINDS.toolFailed;
      readonly reason?: string;
    }
  | {
      readonly kind: typeof TOOL_OUTCOME_KINDS.cancelled;
      readonly reason?: string;
      /**
       * Durable execution fact recorded when a Turn is interrupted.
       *
       * Missing means execution state was not captured, including legacy records and
       * cancellations outside interrupted-Turn persistence.
       */
      readonly executionState?: ToolCancellationExecutionState;
    };

export type ToolModelContentPart =
  | { type: "text"; text: string }
  | {
      type: "file";
      data: { type: "data"; data: string };
      mediaType: string;
      filename?: string;
    };

/** AI SDK compatible model-facing projection of a tool result. */
export type ToolModelOutput =
  | { type: "text"; value: string }
  | { type: "json"; value: JSONValue }
  | { type: "execution-denied"; reason?: string }
  | { type: "error-text"; value: string }
  | { type: "error-json"; value: JSONValue }
  | { type: "content"; value: ToolModelContentPart[] };

/**
 * One execution result, deliberately split for three consumers:
 * - `raw`: lossless Harness / automation value;
 * - `model`: bounded provider-facing value;
 * - `display`: concise terminal / UI value.
 *
 * `output` and `isError` are compatibility aliases for callers that have not migrated yet.
 */
export interface NormalizedToolResult {
  readonly appOutput?: AppOutputResult;
  readonly raw: unknown;
  readonly model: ToolModelOutput;
  readonly display: unknown;
  readonly outcome: ToolOutcome;
  readonly output: unknown;
  readonly isError: boolean;
}

export interface ToolResultOptions {
  readonly raw?: unknown;
  readonly model?: ToolModelOutput;
  readonly reason?: string;
}

export function isToolCancellationExecutionState(
  value: unknown,
): value is ToolCancellationExecutionState {
  return Object.values(TOOL_CANCELLATION_EXECUTION_STATES).some((state) => state === value);
}

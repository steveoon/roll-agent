import type { ToolBridgeContext } from "../build-tools.ts";
import {
  TOOL_OUTCOME_KINDS,
  failedToolResult,
  type NormalizedToolResult,
} from "../normalize-result.ts";
import { FILE_TOOLS_AGENT_NAME } from "./settings.ts";

const EXTERNAL_PATH_APPROVAL_REASON = "读取工作目录以外的文件";
const EXTERNAL_READ_ANNOTATIONS = {
  readOnlyHint: true,
  escapesWorkspaceHint: true,
} as const;

export async function gateExternalPath(
  ctx: ToolBridgeContext,
  toolName: string,
  input: Record<string, unknown>,
  toolId?: string,
): Promise<NormalizedToolResult | undefined> {
  if (ctx.policy !== undefined) {
    const decision = ctx.policy.check({
      agentName: FILE_TOOLS_AGENT_NAME,
      toolName,
      input,
      annotations: EXTERNAL_READ_ANNOTATIONS,
    });
    if (decision.action === "allow") {
      return undefined;
    }
    if (decision.action === "deny") {
      return failedToolResult(
        TOOL_OUTCOME_KINDS.policyDenied,
        `策略拒绝执行${decision.reason ? `: ${decision.reason}` : ""}`,
        decision.reason ? { reason: decision.reason } : {},
      );
    }
  }
  const memoryKey = `${toolName}:external`;
  if (ctx.approvalMemory?.isGranted(memoryKey)) {
    return undefined;
  }
  const labelName = toolId ?? toolName;
  const approval = await ctx.requestApproval({
    agentName: FILE_TOOLS_AGENT_NAME,
    toolName,
    input,
    reason: EXTERNAL_PATH_APPROVAL_REASON,
    sessionGrantLabel: `本会话内不再询问：${labelName} 访问工作目录外的任意路径`,
  });
  if (!approval.approved) {
    return failedToolResult(
      TOOL_OUTCOME_KINDS.userRejected,
      `已取消执行${approval.reason ? `: ${approval.reason}` : ""}`,
      approval.reason ? { reason: approval.reason } : {},
    );
  }
  if (approval.scope === "session") {
    ctx.approvalMemory?.grant(memoryKey);
  }
  return undefined;
}

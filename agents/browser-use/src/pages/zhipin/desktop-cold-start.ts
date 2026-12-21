import type { BrowserActionApproval } from "@roll-agent/browser";
import type { AgentContext } from "@roll-agent/sdk";
import {
  assertBrowserActionAllowed,
  createBrowserActionPolicyOptions,
} from "../../browser-security.ts";
import { getActiveDesktopBrowserRequest } from "../../desktop-browser-session.ts";
import {
  createBoundPrimaryTabClosedError,
  createBoundPrimaryTabRevokedError,
  createBoundPrimaryUnavailableError,
  inspectBoundPrimaryPage,
} from "../bound-primary-page.ts";
import { ZHIPIN_CHAT_URL } from "./chat-navigation.ts";

interface ZhipinNavigationInput {
  readonly browserActionApproval?: BrowserActionApproval;
  readonly forceReload?: boolean;
  readonly preparedReplyId?: string;
  readonly pageId?: string;
  readonly targetPageId?: string;
}

/** Called under the instance lock. A grant permits creation, never a replacement page. */
export async function ensureDesktopZhipinPage(
  ctx: AgentContext,
  input: ZhipinNavigationInput,
): Promise<void> {
  const active = getActiveDesktopBrowserRequest();
  const grant = active?.grant;
  if (
    !active ||
    grant?.kind !== "instance" ||
    grant.platform !== "zhipin" ||
    !grant.allowInitialNavigation ||
    grant.pageId !== undefined ||
    input.forceReload ||
    input.preparedReplyId !== undefined ||
    input.pageId !== undefined ||
    input.targetPageId !== undefined
  ) {
    return;
  }

  const { adapter } = active;
  const prior = adapter.getBoundPrimaryTabState();
  const pages = await adapter.listNativePages();
  const binding = inspectBoundPrimaryPage(adapter, pages);
  if (binding.kind === "closed" || binding.kind === "revoked") {
    throw createBoundPrimaryUnavailableError(binding);
  }
  if (pages.length > 0) return;
  const revoked = adapter.getBoundPrimaryTabState().revokedTabIds.values().next().value;
  if (revoked !== undefined) throw createBoundPrimaryTabRevokedError(revoked);
  if (prior.boundPrimaryTabId !== undefined || prior.missingPrimaryTab) {
    throw createBoundPrimaryTabClosedError(prior.boundPrimaryTabId);
  }

  const guard = assertBrowserActionAllowed(ctx, adapter, {
    beforeExecution: {
      tool: grant.tool,
      summary: `将在实例 ${grant.instanceId} 中首次打开 BOSS 沟通页 ${ZHIPIN_CHAT_URL}，然后继续本次工具调用。`,
    },
    action: "navigate",
    target: ZHIPIN_CHAT_URL,
    url: ZHIPIN_CHAT_URL,
    ...(input.browserActionApproval !== undefined ? { approval: input.browserActionApproval } : {}),
  });
  await adapter.openNativePage(
    ZHIPIN_CHAT_URL,
    createBrowserActionPolicyOptions(ctx, adapter, {
      approvedByConfirmation: guard.approvedByConfirmation,
      logActions: false,
    }),
  );
}

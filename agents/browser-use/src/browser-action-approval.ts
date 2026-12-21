import { createHash, randomUUID } from "node:crypto";
import { browserOperationKey } from "./browser-operation-key.ts";
import { getActiveDesktopBrowserRequest, isDesktopBrowserMode } from "./desktop-browser-session.ts";
import type {
  BrowserActionApproval,
  BrowserActionApprovalValidationInput,
  BrowserActionPreflightDetails,
} from "@roll-agent/browser";

const BROWSER_ACTION_APPROVAL_TTL_MS = 60_000;

type PendingBrowserActionApproval = {
  readonly tool: string | undefined;
  readonly refDigest: string | undefined;
  readonly id: string;
  readonly action: string;
  readonly target: string;
  readonly url?: string;
  readonly expiresAtMs: number;
};

export type BrowserActionApprovalRequest = {
  readonly id: string;
  readonly expiresAt: string;
  readonly action: string;
  readonly target: string;
  readonly url?: string;
  readonly retryInput: {
    readonly browserActionApproval: BrowserActionApproval;
  };
};

const pendingApprovals = new Map<string, PendingBrowserActionApproval>();

function pruneExpiredApprovals(nowMs = Date.now()): void {
  for (const [id, approval] of pendingApprovals) {
    if (approval.expiresAtMs <= nowMs) {
      pendingApprovals.delete(id);
    }
  }
}

function detailsMatchApproval(
  details: BrowserActionPreflightDetails,
  approval: PendingBrowserActionApproval,
): boolean {
  return (
    details.action === approval.action &&
    details.target === approval.target &&
    (details.url ?? undefined) === (approval.url ?? undefined)
  );
}

export type RefApprovalTarget = {
  readonly pageId: string;
  readonly snapshotId?: string | undefined;
  readonly text?: string;
  readonly clear?: boolean;
};

// Keep typed text and its digest out of the approval prompt, logs and retry payload.
function refDigest(target: RefApprovalTarget | undefined): string | undefined {
  if (!target || !isDesktopBrowserMode()) return undefined;
  return createHash("sha256")
    .update(JSON.stringify([target.pageId, target.snapshotId, target.text, target.clear]))
    .digest("hex");
}

export function createBrowserActionApprovalRequest(
  details: BrowserActionPreflightDetails,
  nowMs = Date.now(),
  refTarget?: RefApprovalTarget,
): BrowserActionApprovalRequest {
  pruneExpiredApprovals(nowMs);

  const id = randomUUID();
  const expiresAtMs = nowMs + BROWSER_ACTION_APPROVAL_TTL_MS;
  const pendingApproval: PendingBrowserActionApproval = {
    tool: getActiveDesktopBrowserRequest()?.grant?.tool,
    refDigest: refDigest(refTarget),
    id,
    action: details.action,
    target: details.target,
    ...(details.url !== undefined ? { url: details.url } : {}),
    expiresAtMs,
  };
  pendingApprovals.set(browserOperationKey(id), pendingApproval);

  return {
    id,
    expiresAt: new Date(expiresAtMs).toISOString(),
    action: details.action,
    target: details.target,
    ...(details.url !== undefined ? { url: details.url } : {}),
    retryInput: {
      browserActionApproval: { id },
    },
  };
}

export function approveBrowserAction(
  input: BrowserActionApprovalValidationInput,
  refTarget?: RefApprovalTarget,
): boolean {
  pruneExpiredApprovals();

  const key = browserOperationKey(input.approval.id);
  const pendingApproval = pendingApprovals.get(key);
  if (
    pendingApproval === undefined ||
    pendingApproval.tool !== getActiveDesktopBrowserRequest()?.grant?.tool ||
    pendingApproval.refDigest !== refDigest(refTarget)
  ) {
    return false;
  }

  if (!detailsMatchApproval(input.details, pendingApproval)) {
    return false;
  }

  pendingApprovals.delete(key);
  return true;
}

export function resetBrowserActionApprovalsForTests(): void {
  pendingApprovals.clear();
}

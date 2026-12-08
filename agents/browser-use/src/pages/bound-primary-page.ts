import {
  DESKTOP_BRIDGE_ERROR_CODES,
  type BrowserInspectablePage,
  type NativeBrowserRuntimePort,
} from "@roll-agent/browser";
import { StructuredToolError } from "@roll-agent/sdk";

export type BoundPrimaryPageResolution =
  | { readonly kind: "present"; readonly page: BrowserInspectablePage }
  | { readonly kind: "revoked"; readonly boundPrimaryTabId: string }
  | { readonly kind: "closed"; readonly boundPrimaryTabId?: string }
  | { readonly kind: "none" };

/**
 * 统一解析当前对话是否由受信任宿主绑定了主目标原页 A。
 *
 * 契约规则：
 * - 若宿主声明了主目标原页 A 且 A 存活：严格锁定在 A，绝不静默切换到同对话获准的其他页签 B；
 * - 若 A 已被用户接管或撤销授权（在 `revokedTabIds` 中）：优先返回 `revoked` 并抛出 `TAB_REVOKED`；
 * - 若 A 已关闭或不再在授权列表中：明确返回 `closed`，要求用户重新选择目标页签，绝不静默切到 B。
 */
export function inspectBoundPrimaryPage(
  runtime: Pick<NativeBrowserRuntimePort, "getBoundPrimaryTabState"> | undefined,
  pages: ReadonlyArray<BrowserInspectablePage>,
): BoundPrimaryPageResolution {
  const state = runtime?.getBoundPrimaryTabState?.();
  const explicitPrimary =
    pages.find(
      (page) =>
        page.boundPrimary === true &&
        (state?.boundPrimaryTabId === undefined || page.targetId === state.boundPrimaryTabId),
    ) ?? pages.find((page) => page.boundPrimary === true);

  if (explicitPrimary !== undefined) {
    return { kind: "present", page: explicitPrimary };
  }

  if (state?.boundPrimaryTabId !== undefined) {
    const matchedByState = pages.find((page) => page.targetId === state.boundPrimaryTabId);
    if (matchedByState !== undefined) {
      return { kind: "present", page: matchedByState };
    }
    if (state.revokedTabIds.has(state.boundPrimaryTabId)) {
      return { kind: "revoked", boundPrimaryTabId: state.boundPrimaryTabId };
    }
    return { kind: "closed", boundPrimaryTabId: state.boundPrimaryTabId };
  }

  if (state?.missingPrimaryTab === true) {
    return { kind: "closed" };
  }

  return { kind: "none" };
}

export function createBoundPrimaryTabRevokedError(boundPrimaryTabId: string): StructuredToolError {
  return new StructuredToolError({
    code: DESKTOP_BRIDGE_ERROR_CODES.tabRevoked,
    message: `用户已接管或撤销当前对话绑定的原目标页签授权 (${boundPrimaryTabId})，自动化操作已中断。`,
    details: { tabId: boundPrimaryTabId },
  });
}

export function createBoundPrimaryTabClosedError(boundPrimaryTabId?: string): StructuredToolError {
  const target = boundPrimaryTabId !== undefined ? `（${boundPrimaryTabId}）` : "";
  return new StructuredToolError({
    code: DESKTOP_BRIDGE_ERROR_CODES.boundPrimaryTabClosed,
    message:
      `当前对话绑定的原目标页签${target}已关闭或不可用，请重新选择目标页签后再继续；` +
      "为避免跨账号/跨页签误操作，不会自动切换到其他已授权页签。",
    ...(boundPrimaryTabId !== undefined ? { details: { tabId: boundPrimaryTabId } } : {}),
  });
}

export function createBoundPrimaryUnavailableError(
  resolution: Extract<BoundPrimaryPageResolution, { readonly kind: "revoked" | "closed" }>,
): StructuredToolError {
  if (resolution.kind === "revoked") {
    return createBoundPrimaryTabRevokedError(resolution.boundPrimaryTabId);
  }
  return createBoundPrimaryTabClosedError(resolution.boundPrimaryTabId);
}

export function assertExplicitTabAccessible(
  runtime: Pick<NativeBrowserRuntimePort, "getBoundPrimaryTabState"> | undefined,
  targetId: string,
): void {
  const state = runtime?.getBoundPrimaryTabState?.();
  if (state?.revokedTabIds.has(targetId) === true) {
    throw new StructuredToolError({
      code: DESKTOP_BRIDGE_ERROR_CODES.tabRevoked,
      message: `用户已接管或撤销页签授权 (${targetId})，自动化操作已中断。`,
      details: { tabId: targetId },
    });
  }
  if (state?.missingPrimaryTab === true && state.boundPrimaryTabId === targetId) {
    throw createBoundPrimaryTabClosedError(targetId);
  }
}

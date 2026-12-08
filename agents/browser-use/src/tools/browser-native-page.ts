import type {
  BrowserContextManager,
  BrowserInspectablePage,
  NativeBrowserRuntimePort,
} from "@roll-agent/browser";
import {
  assertExplicitTabAccessible,
  createBoundPrimaryUnavailableError,
  inspectBoundPrimaryPage,
} from "../pages/bound-primary-page.ts";

export async function resolveNativePageForBrowserTool(input: {
  readonly ctxManager: BrowserContextManager;
  readonly runtime: Pick<NativeBrowserRuntimePort, "listNativePages" | "getBoundPrimaryTabState">;
  readonly pageId?: string;
}): Promise<BrowserInspectablePage> {
  const pages = await input.runtime.listNativePages();

  if (input.pageId !== undefined) {
    const page = pages.find((candidate) => candidate.targetId === input.pageId);
    if (page === undefined) {
      assertExplicitTabAccessible(input.runtime, input.pageId);
      throw new Error(`Page "${input.pageId}" not found. Run list_pages to inspect pageId values.`);
    }
    return page;
  }

  const boundPrimary = inspectBoundPrimaryPage(input.runtime, pages);
  if (boundPrimary.kind === "revoked" || boundPrimary.kind === "closed") {
    throw createBoundPrimaryUnavailableError(boundPrimary);
  }
  if (boundPrimary.kind === "present") {
    return boundPrimary.page;
  }

  const selectedPages = pages.filter((page) =>
    input.ctxManager.isNativePageSelected(page.targetId),
  );
  if (selectedPages.length === 1 && selectedPages[0] !== undefined) {
    return selectedPages[0];
  }

  if (pages.length === 1 && pages[0] !== undefined) {
    return pages[0];
  }

  throw new Error(
    "browser_snapshot/click_ref/type_ref need pageId when multiple native pages are open. Run list_pages first.",
  );
}

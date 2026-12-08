import type {
  BrowserContextManager,
  BrowserInspectablePage,
  BrowserActionPolicyOptions,
  NativeBrowserRuntimePort,
  Page,
  Platform,
} from "@roll-agent/browser";
import { PLATFORM_HOME, matchesPlatformHost } from "../platforms.ts";
import {
  createBoundPrimaryUnavailableError,
  inspectBoundPrimaryPage,
} from "./bound-primary-page.ts";

export async function findTrackedPlatformPage(
  ctxManager: BrowserContextManager,
  platform: Platform,
): Promise<Page | undefined> {
  return ctxManager.useTrackedPage(platform, (page) => matchesPlatformHost(page.url(), platform));
}

export async function findOpenPlatformTarget(
  runtime: Pick<NativeBrowserRuntimePort, "listNativePages">,
  platform: Platform,
): Promise<BrowserInspectablePage | undefined> {
  const pages = await runtime.listNativePages();
  return pages.find((page) => matchesPlatformHost(page.url, platform));
}

function shouldActivateTabInBackgroundMode(
  runtime: Pick<NativeBrowserRuntimePort, "mode" | "getConfig">,
): boolean {
  if (runtime.mode !== "desktop-bridge") {
    return true;
  }
  return runtime.getConfig().security.foregroundPolicy === "always";
}

export async function openPlatformHomeTarget(
  runtime: NativeBrowserRuntimePort,
  platform: Platform,
  options: BrowserActionPolicyOptions = {},
): Promise<{ page: BrowserInspectablePage; reusedExistingPage: boolean }> {
  const pages = await runtime.listNativePages();
  const boundPrimary = inspectBoundPrimaryPage(runtime, pages);
  if (boundPrimary.kind === "revoked" || boundPrimary.kind === "closed") {
    throw createBoundPrimaryUnavailableError(boundPrimary);
  }
  if (boundPrimary.kind === "present") {
    if (matchesPlatformHost(boundPrimary.page.url, platform)) {
      if (shouldActivateTabInBackgroundMode(runtime)) {
        await runtime.activateNativePage(boundPrimary.page.targetId);
      }
      return {
        page: boundPrimary.page,
        reusedExistingPage: true,
      };
    }

    if (runtime.navigateNativePage !== undefined) {
      const navigated = await runtime.navigateNativePage(
        boundPrimary.page.targetId,
        PLATFORM_HOME[platform],
        options,
      );
      return {
        page: navigated,
        reusedExistingPage: true,
      };
    }

    const controller = await runtime.connectNativePage(boundPrimary.page, options);
    try {
      await controller.navigate(PLATFORM_HOME[platform]);
    } finally {
      controller.close();
    }
    return {
      page: { ...boundPrimary.page, url: PLATFORM_HOME[platform] },
      reusedExistingPage: true,
    };
  }

  const matchedPage = pages.find((page) => matchesPlatformHost(page.url, platform));
  if (matchedPage) {
    if (shouldActivateTabInBackgroundMode(runtime)) {
      await runtime.activateNativePage(matchedPage.targetId);
    }
    return {
      page: matchedPage,
      reusedExistingPage: true,
    };
  }

  const page = await runtime.openNativePage(PLATFORM_HOME[platform], options);
  return {
    page,
    reusedExistingPage: false,
  };
}

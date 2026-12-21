import { defineTool, StructuredToolError } from "@roll-agent/sdk";
import { z } from "zod";
import { BrowserSecurityConfigSchema, BrowserStatusSchema } from "@roll-agent/browser";
import type { BrowserInstanceStatus, BrowserSessionInfo } from "@roll-agent/browser";
import {
  BROWSER_USE_DECLARED_ENV_KEYS,
  collectEffectiveEnvSources,
  EffectiveEnvSourcesSchema,
} from "../diagnostics/effective-env.ts";
import {
  getActiveDesktopBrowserRequest,
  type DesktopBrowserRequestContext,
} from "../desktop-browser-session.ts";
import {
  getBrowserInstancePool,
  getReplyAuthorityKeysLoaded,
  runDesktopTool,
} from "../runtime-holder.ts";
import { isVisualCursorEnabled } from "../visual-cursor.ts";
import { isVisualActivityEnabled } from "../visual-activity.ts";
import {
  BrowserUsePolicyConfigSchema,
  BrowserUsePolicyWarningSchema,
  collectBrowserUsePolicyWarnings,
  getBrowserUsePolicy,
} from "../browser-use-policy.ts";

const BrowserUseStatusSchema = BrowserStatusSchema.extend({
  replyAuthorityKeysLoaded: z.boolean(),
  visualCursorEnabled: z.boolean(),
  visualActivityEnabled: z.boolean(),
  security: BrowserSecurityConfigSchema,
  toolPolicy: BrowserUsePolicyConfigSchema,
  policyWarnings: z.array(BrowserUsePolicyWarningSchema),
  effectiveEnvSources: EffectiveEnvSourcesSchema,
});

async function buildDesktopBridgeStatus(
  active: DesktopBrowserRequestContext,
): Promise<z.infer<typeof BrowserUseStatusSchema>> {
  const { grant } = active;
  if (grant.kind !== "status" || grant.tool !== "browser_status") {
    throw new StructuredToolError({ code: "FORBIDDEN", message: "缺少实例发现权限。" });
  }
  // Discovery is limited to the host-provided catalog. Never enumerate tabs or expose credentials.
  const { security } = active.adapter.getConfig();
  const toolPolicy = getBrowserUsePolicy();
  const port = active.adapter.getBridgePort();
  const instances: BrowserInstanceStatus[] = grant.instances.map((item) => ({
    ...item,
    mode: "desktop-bridge",
    cdp: {
      endpoint: active.adapter.getBridgeEndpoint(),
      ...(port !== undefined ? { port } : {}),
      versionReachable: false,
      listReachable: true,
    },
    endpointReachable: true,
    playwrightAttached: false,
    profile: { exists: false, writable: false },
    tracking: { source: "missing" },
  }));

  return {
    running: true,
    endpointReachable: true,
    availableTabsCount: instances.reduce((n, item) => n + (item.availableTabsCount ?? 0), 0),
    playwrightAttached: false,
    headless: false,
    mode: "desktop-bridge",
    activeSessions: [],
    defaultInstanceId: grant.defaultInstanceId,
    primaryInstanceId: grant.primaryInstanceId,
    instances,
    replyAuthorityKeysLoaded: false,
    visualCursorEnabled: isVisualCursorEnabled(),
    visualActivityEnabled: isVisualActivityEnabled(),
    security,
    toolPolicy,
    policyWarnings: collectBrowserUsePolicyWarnings({ browserSecurity: security, toolPolicy }),
    effectiveEnvSources: {},
  };
}

export const browserStatus = defineTool({
  name: "browser_status",
  description:
    "查询浏览器运行状态和可用实例。内嵌模式仅列出当前获准实例，以 instances[].id 作为 browserInstance。实例名不代表网站登录身份。",
  input: z.object({}),
  output: BrowserUseStatusSchema,
  execute: async (_input, ctx) => {
    ctx.logger.info("Querying browser status");

    const activeDesktop = getActiveDesktopBrowserRequest();
    if (activeDesktop !== undefined) {
      return await buildDesktopBridgeStatus(activeDesktop);
    }
    if (ctx.hostContext?.desktopBrowser !== undefined) {
      return await runDesktopTool(ctx, "observe", buildDesktopBridgeStatus);
    }

    const instancePool = getBrowserInstancePool();
    const bundles = instancePool.listBundles();
    const primaryInstanceId = instancePool.resolvePrimaryInstanceId();
    const primaryBundle = bundles.find((bundle) => bundle.id === primaryInstanceId) ?? bundles[0];
    if (primaryBundle === undefined) {
      throw new Error("BrowserInstancePool has no runtime bundles.");
    }
    const instances = await instancePool.getInstanceStatuses();
    const endpointReachable = instances.some(
      (instance) =>
        instance.endpointReachable === true ||
        instance.cdp.versionReachable ||
        instance.cdp.listReachable,
    );
    const playwrightAttached = bundles.some((bundle) => bundle.runtime.isPlaywrightConnected());
    const availableTabsCount = instances.reduce(
      (total, instance) => total + (instance.availableTabsCount ?? 0),
      0,
    );
    const running = bundles.some((bundle) => bundle.runtime.isRunning()) || endpointReachable;
    const { headless, mode, security } = primaryBundle.runtime.getConfig();
    const toolPolicy = getBrowserUsePolicy();

    const activeSessions: BrowserSessionInfo[] = [];

    for (const bundle of bundles) {
      const runtime = bundle.runtime;
      const ctxManager = bundle.contextManager;
      const store = bundle.sessionStore;
      const platforms = ctxManager.getActivePlatforms();

      for (const platform of platforms) {
        const pagesOpen = ctxManager.getPageCount(platform);
        const currentUrl = ctxManager.getCurrentUrl(platform);

        let hasLoginState: BrowserSessionInfo["hasLoginState"] = null;
        let loginStateSource: BrowserSessionInfo["loginStateSource"] = "unknown";

        if (runtime.shouldRestoreSessionSnapshot()) {
          const [cookies, localStorage] = await Promise.all([
            store.loadCookies(platform),
            store.loadLocalStorage(platform),
          ]);
          hasLoginState =
            (cookies !== undefined && cookies.length > 0) ||
            (localStorage !== undefined && Object.keys(localStorage).length > 0);
          loginStateSource = hasLoginState ? "snapshot" : "none";
        } else if (runtime.usesPersistentProfile()) {
          hasLoginState = null;
          loginStateSource = "profile";
        }

        activeSessions.push({
          browserInstance: bundle.id,
          platform,
          pagesOpen,
          currentUrl,
          hasLoginState,
          loginStateSource,
        });
      }
    }

    return {
      running,
      endpointReachable,
      availableTabsCount,
      playwrightAttached,
      headless,
      mode,
      activeSessions,
      defaultInstanceId: instancePool.getDefaultInstanceId(),
      primaryInstanceId,
      instances,
      replyAuthorityKeysLoaded: getReplyAuthorityKeysLoaded(),
      visualCursorEnabled: isVisualCursorEnabled(),
      visualActivityEnabled: isVisualActivityEnabled(),
      security,
      toolPolicy,
      policyWarnings: collectBrowserUsePolicyWarnings({ browserSecurity: security, toolPolicy }),
      effectiveEnvSources: collectEffectiveEnvSources(BROWSER_USE_DECLARED_ENV_KEYS),
    };
  },
});

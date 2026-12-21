import { z } from "zod";
import { StructuredToolError, type AgentContext, type AnyToolDefinition } from "@roll-agent/sdk";
import {
  BrowserActionApprovalSchema,
  DESKTOP_BRIDGE_ERROR_CODES,
  DESKTOP_BROWSER_CAPABILITY_META_KEY,
  type Platform,
} from "@roll-agent/browser";
import { browserToolRouting } from "./browser-tool-registration.ts";
import { runWithBrowserInstance } from "../browser-instance-pool.ts";
import { withBrowserInstanceLock } from "../browser-instance-lock.ts";
import { type DesktopBrowserRequestContext } from "../desktop-browser-session.ts";
import {
  ensureCurrentBundleStarted,
  getBrowserInstancePool,
  runDesktopTool,
} from "../runtime-holder.ts";
import { ensureDesktopZhipinPage } from "../pages/zhipin/desktop-cold-start.ts";
import { createBoundPrimaryTabClosedError } from "../pages/bound-primary-page.ts";
import {
  assertBrowserInstancePlatform,
  readPlatformFromToolInput,
} from "./browser-instance-platform.ts";

const BrowserInstanceInputSchema = {
  browserInstance: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("可选 browser instance id；多浏览器实例时用于选择目标 profile/CDP runtime。"),
};

type BrowserInstanceInput = {
  readonly browserInstance?: string;
};

interface BrowserInstanceToolOptions {
  readonly startRuntime?: boolean;
  readonly serializePageOps?: boolean;
}

export function withBrowserInstanceInput(
  tool: AnyToolDefinition,
  options: BrowserInstanceToolOptions = {},
): AnyToolDefinition {
  const routing = browserToolRouting(tool.name);
  const { descriptor, target, pageAccess, expectedPlatform } = routing;
  const _meta = { ...tool._meta, [DESKTOP_BROWSER_CAPABILITY_META_KEY]: descriptor };
  // The lifecycle tool already has its own single/multiple instance selectors.
  if (tool.name === "browser_stop") return { ...tool, _meta };

  const shouldStartRuntime = options.startRuntime ?? routing.startRuntime;
  const shouldSerializePageOps = options.serializePageOps ?? routing.serializePageOps;
  const coldStart = expectedPlatform === "zhipin" && shouldSerializePageOps;
  const inputSchema =
    target === "global" ? tool.input : extendBrowserInstanceInput(tool.input, coldStart);
  if (inputSchema === undefined) {
    throw new Error(`Browser tool ${tool.name} cannot accept instance routing`);
  }

  return {
    ...tool,
    _meta,
    input: inputSchema,
    ...(target === "status" || pageAccess === "inspect"
      ? { annotations: { ...tool.annotations, readOnlyHint: true } }
      : {}),
    ...(shouldSerializePageOps
      ? {
          resourceHints: [
            ...(tool.resourceHints ?? []),
            { field: "browserInstance", kind: "browser-session", mode: "write" },
          ],
        }
      : {}),
    execute: async (input: never, ctx: AgentContext): Promise<unknown> => {
      const desktopBrowser = ctx.hostContext?.desktopBrowser;
      // Routing is consumed here. Strict tool schemas must not receive wrapper-only properties.
      const run = () => tool.execute(withoutRouting(input) as never, ctx);
      if (desktopBrowser !== undefined) {
        const control =
          shouldSerializePageOps || (pageAccess === "diagnostic" && needsDiagnosticControl(input));
        return await runDesktopTool(ctx, control ? "control" : "observe", async (active) => {
          const { grant, instanceId } = active;
          assertDesktopTarget(tool.name, input, active, routing);
          if (!control) return await run();
          let waitedForLock = false;
          return await withBrowserInstanceLock(
            instanceId,
            async () => {
              await verifyDesktopContextAfterLock({
                input,
                active,
                waitedForLock,
                ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
              });
              if (coldStart && grant?.kind === "instance") {
                await ensureDesktopZhipinPage(ctx, input);
              }
              return await run();
            },
            {
              ...(grant?.kind === "instance"
                ? {
                    resourceKey: JSON.stringify([
                      "desktop",
                      desktopBrowser.bridgeUrl,
                      grant.resourceId,
                    ]),
                  }
                : {}),
              ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
              onWait: () => {
                waitedForLock = true;
              },
            },
          );
        });
      }
      if (pageAccess === "none" && target !== "status") return await run();
      const browserInput = input as BrowserInstanceInput;
      return await runWithBrowserInstance(browserInput.browserInstance, async () => {
        if (browserInput.browserInstance !== undefined) {
          getBrowserInstancePool().getBundle();
        }
        assertBrowserInstancePlatform(resolvePlatformConstraint(input, expectedPlatform));

        const runTool = async (): Promise<unknown> => {
          if (shouldStartRuntime) {
            await ensureCurrentBundleStarted();
          }
          return await run();
        };

        if (!shouldSerializePageOps) {
          return await runTool();
        }

        const instanceId = getBrowserInstancePool().getBundle().id;
        return await withBrowserInstanceLock(instanceId, runTool, {
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          onWait: (waitedMs) => {
            ctx.logger.info(
              `${tool.name} waited ${Math.round(waitedMs)}ms for an in-flight operation on ` +
                `browser instance "${instanceId}" (same-instance page operations are serialized)`,
            );
          },
        });
      });
    },
  };
}

function withoutRouting(value: unknown): unknown {
  if (!value || typeof value !== "object" || !("browserInstance" in value)) return value;
  const { browserInstance: _browserInstance, ...rest } = value;
  return rest;
}

function needsDiagnosticControl(input: unknown): boolean {
  return (
    !!input &&
    typeof input === "object" &&
    "phase" in input &&
    input.phase !== undefined &&
    input.phase !== "native" &&
    input.phase !== "native-watch"
  );
}

function assertDesktopTarget(
  name: string,
  input: BrowserInstanceInput & { snapshotId?: string; phase?: string },
  active: DesktopBrowserRequestContext,
  routing: ReturnType<typeof browserToolRouting>,
): void {
  const { grant } = active;
  const { expectedPlatform, target, pageAccess } = routing;
  const platform = resolvePlatformConstraint(input, expectedPlatform);
  if (platform === "yupao") {
    throw new StructuredToolError({
      code: DESKTOP_BRIDGE_ERROR_CODES.playwrightUnsupported,
      message: "内嵌模式不支持鱼泡，不能切换到外部浏览器。",
    });
  }
  if (!grant) {
    if (input.browserInstance !== undefined && input.browserInstance !== active.instanceId) {
      throw new StructuredToolError({
        code: "browser_instance_not_found",
        message: "当前 Desktop Bridge 仅支持原单实例，无法切换到指定目标。",
      });
    }
    return;
  }
  if (grant.tool !== name || grant.kind !== target) {
    throw new StructuredToolError({ code: "FORBIDDEN", message: "工具与宿主授权不匹配。" });
  }
  if (grant.kind !== "instance") return;
  const pageId = readPageIdFromToolInput(input);
  // list_pages filters the authorized pages locally. It never selects a recruiting instance.
  const requiredPlatform = pageAccess === "inspect" ? undefined : platform;
  if (
    grant.browserInstance !== input.browserInstance ||
    grant.pageId !== pageId ||
    (pageAccess === "diagnostic" && (grant.phase ?? "native") !== (input.phase ?? "native")) ||
    (requiredPlatform !== undefined
      ? grant.platform !== requiredPlatform
      : input.browserInstance === undefined && grant.platform !== undefined)
  ) {
    throw new StructuredToolError({
      code: "FORBIDDEN",
      message: "浏览器实例、平台或页面与本次授权不匹配。",
    });
  }
  if ((name === "click_ref" || name === "type_ref") && (!pageId || !input.snapshotId)) {
    throw new StructuredToolError({
      code: "needs_input",
      message: "请提供同一快照中的 pageId、snapshotId 和 ref。",
    });
  }
}

function readPageIdFromToolInput(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) {
    return undefined;
  }
  const record = input as Record<string, unknown>;
  const raw = record["pageId"] ?? record["targetPageId"];
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

/**
 * 拿到实际资源的互斥锁之后，在真正执行点击/输入/站内动作之前二次校验受控上下文仍然有效：
 * - 若排队期间请求已取消，直接中止；
 * - 若前序操作或宿主刚刚触发用户接管（TAB_REVOKED）或绑定原页关闭，先向本机桥接核验最新授权页签，
 *   仍无效时立刻抛出结构化中断错误，绝不向下发任何点击或输入 CDP 命令。
 */
async function verifyDesktopContextAfterLock(params: {
  readonly input: unknown;
  readonly active: DesktopBrowserRequestContext;
  readonly waitedForLock: boolean;
  readonly signal?: AbortSignal;
}): Promise<void> {
  if (params.signal?.aborted === true) {
    throw new StructuredToolError({
      code: "cancelled_while_queued",
      message:
        `Request was cancelled after acquiring lock on desktop browser "${params.active.instanceId}". ` +
        "The tool did not execute.",
      details: {
        browserInstance: params.active.instanceId,
      },
    });
  }

  const explicitPageId = readPageIdFromToolInput(params.input);
  const { adapter, threadState, grant } = params.active;
  if (params.waitedForLock && grant) {
    await adapter.resolveCallGrant();
  }
  const shouldVerifyTabs =
    params.waitedForLock ||
    threadState.revokedTabIds.size > 0 ||
    threadState.missingPrimaryTab ||
    explicitPageId !== undefined;
  if (!shouldVerifyTabs) {
    return;
  }

  const pages = await adapter.listNativePages();
  const visibleIds = new Set(pages.map((page) => page.targetId));

  if (explicitPageId !== undefined && !visibleIds.has(explicitPageId)) {
    if (threadState.revokedTabIds.has(explicitPageId)) {
      throw new StructuredToolError({
        code: DESKTOP_BRIDGE_ERROR_CODES.tabRevoked,
        message: `用户已接管或撤销页签授权 (${explicitPageId})，排队中的后续操作已中断。`,
        details: { tabId: explicitPageId },
      });
    }
    if (threadState.missingPrimaryTab && threadState.boundPrimaryTabId === explicitPageId) {
      throw createBoundPrimaryTabClosedError(explicitPageId);
    }
    if (grant) {
      throw new StructuredToolError({
        code: DESKTOP_BRIDGE_ERROR_CODES.tabNotFound,
        message: "指定页面已不可用。",
      });
    }
    return;
  }

  if (explicitPageId === undefined && threadState.revokedTabIds.size > 0) {
    const primaryTabId = threadState.boundPrimaryTabId;
    if (
      primaryTabId !== undefined &&
      !visibleIds.has(primaryTabId) &&
      threadState.revokedTabIds.has(primaryTabId)
    ) {
      throw new StructuredToolError({
        code: DESKTOP_BRIDGE_ERROR_CODES.tabRevoked,
        message: `用户已接管或撤销主目标页签授权 (${primaryTabId})，排队中的后续操作已中断。`,
        details: { tabId: primaryTabId },
      });
    }
    if (pages.length === 0) {
      const revokedTabId = threadState.revokedTabIds.values().next().value;
      throw new StructuredToolError({
        code: DESKTOP_BRIDGE_ERROR_CODES.tabRevoked,
        message: `用户已接管或撤销页签授权${revokedTabId ? ` (${revokedTabId})` : ""}，排队中的后续操作已中断。`,
        ...(revokedTabId !== undefined ? { details: { tabId: revokedTabId } } : {}),
      });
    }
  }
}

function resolvePlatformConstraint(
  input: unknown,
  expectedPlatform: Platform | undefined,
): Platform | undefined {
  const inputPlatform = readPlatformFromToolInput(input);
  return expectedPlatform ?? inputPlatform;
}

function extendBrowserInstanceInput(schema: z.ZodType, coldStart: boolean): z.ZodType | undefined {
  if (schema instanceof z.ZodObject) {
    return schema.safeExtend({
      ...BrowserInstanceInputSchema,
      ...(coldStart && !("browserActionApproval" in schema.shape)
        ? { browserActionApproval: BrowserActionApprovalSchema.optional() }
        : {}),
    });
  }

  if (schema instanceof z.ZodPipe) {
    const isPreprocess = schema.in instanceof z.ZodTransform;
    const inner = isPreprocess ? schema.out : schema.in;
    if (!(inner instanceof z.ZodType)) return undefined;
    const extendedInner = extendBrowserInstanceInput(inner, coldStart);
    if (extendedInner === undefined) {
      return undefined;
    }

    // Preserve preprocessing/transforms while extending the input object.
    return schema.clone({
      ...schema._zod.def,
      ...(isPreprocess ? { out: extendedInner } : { in: extendedInner }),
    });
  }

  return undefined;
}

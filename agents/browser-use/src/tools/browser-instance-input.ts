import { z } from "zod";
import { StructuredToolError, type AgentContext, type AnyToolDefinition } from "@roll-agent/sdk";
import { DESKTOP_BRIDGE_ERROR_CODES, type Platform } from "@roll-agent/browser";
import { runWithBrowserInstance } from "../browser-instance-pool.ts";
import { withBrowserInstanceLock } from "../browser-instance-lock.ts";
import {
  formatDesktopBrowserInstanceId,
  getActiveDesktopBrowserRequest,
  runWithDesktopBrowserContext,
  toStructuredDesktopBridgeError,
} from "../desktop-browser-session.ts";
import {
  ensureCurrentBundleStarted,
  getBrowserInstancePool,
  getDefaultBrowserSecurityConfig,
} from "../runtime-holder.ts";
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

export interface BrowserInstanceToolOptions {
  readonly startRuntime?: boolean;
  readonly expectedPlatform?: Platform;
  /**
   * 是否对同一 browserInstance 的执行做互斥串行（默认 true）。
   *
   * 页面操作工具共享同一实例的页面状态，并行调用会互相踩踏，必须排队；
   * page-free / 只读诊断工具（browser_status、list_pages 等）应显式传 false，
   * 保证"检查实例是否卡死"这类排障出口不被锁挡住。
   */
  readonly serializePageOps?: boolean;
}

export function inferExpectedPlatformFromToolName(toolName: string): Platform | undefined {
  if (toolName.startsWith("zhipin_")) {
    return "zhipin";
  }
  if (toolName.startsWith("yupao_")) {
    return "yupao";
  }
  return undefined;
}

export function withBrowserInstanceInput(
  tool: AnyToolDefinition,
  options: BrowserInstanceToolOptions = {},
): AnyToolDefinition {
  const inputSchema = extendBrowserInstanceInput(tool.input);
  if (inputSchema === undefined) {
    return tool;
  }

  const shouldStartRuntime = options.startRuntime ?? true;
  const shouldSerializePageOps = options.serializePageOps ?? true;
  const expectedPlatform = options.expectedPlatform ?? inferExpectedPlatformFromToolName(tool.name);

  return {
    ...tool,
    input: inputSchema,
    execute: async (input: never, ctx: AgentContext): Promise<unknown> => {
      const desktopBrowser = ctx.hostContext?.desktopBrowser;
      if (desktopBrowser !== undefined) {
        const instanceId = formatDesktopBrowserInstanceId(desktopBrowser.threadId);
        let waitedForLock = false;
        const security = getDefaultBrowserSecurityConfig();
        const runDesktopTool = async (): Promise<unknown> => {
          return await runWithDesktopBrowserContext(
            {
              desktopBrowser,
              ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
              ...(security !== undefined ? { security } : {}),
            },
            async () => {
              try {
                if (shouldSerializePageOps) {
                  await verifyDesktopContextAfterLock({
                    input,
                    instanceId,
                    waitedForLock,
                    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
                  });
                }
                return await tool.execute(input, ctx);
              } catch (error) {
                const structured = toStructuredDesktopBridgeError(error);
                if (structured !== undefined) {
                  throw structured;
                }
                throw error;
              }
            },
          );
        };

        if (!shouldSerializePageOps) {
          return await runDesktopTool();
        }

        return await withBrowserInstanceLock(instanceId, runDesktopTool, {
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          onWait: (waitedMs) => {
            waitedForLock = true;
            ctx.logger.info(
              `${tool.name} waited ${Math.round(waitedMs)}ms for an in-flight operation on ` +
                `desktop browser thread "${desktopBrowser.threadId}" (same-thread page operations are serialized)`,
            );
          },
        });
      }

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
          return await tool.execute(input, ctx);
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

function readPageIdFromToolInput(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) {
    return undefined;
  }
  const record = input as Record<string, unknown>;
  const raw = record["pageId"] ?? record["targetPageId"];
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

/**
 * 拿到 per-thread 互斥锁之后，在真正执行点击/输入/站内动作之前二次校验受控上下文仍然有效：
 * - 若排队期间请求已取消，直接中止；
 * - 若前序操作或宿主刚刚触发用户接管（TAB_REVOKED）或绑定原页关闭，先向本机桥接核验最新授权页签，
 *   仍无效时立刻抛出结构化中断错误，绝不向下发任何点击或输入 CDP 命令。
 */
async function verifyDesktopContextAfterLock(params: {
  readonly input: unknown;
  readonly instanceId: string;
  readonly waitedForLock: boolean;
  readonly signal?: AbortSignal;
}): Promise<void> {
  if (params.signal?.aborted === true) {
    throw new StructuredToolError({
      code: "cancelled_while_queued",
      message:
        `Request was cancelled after acquiring lock on desktop browser "${params.instanceId}". ` +
        "The tool did not execute.",
      details: {
        browserInstance: params.instanceId,
      },
    });
  }

  const active = getActiveDesktopBrowserRequest();
  if (active === undefined) {
    return;
  }

  const explicitPageId = readPageIdFromToolInput(params.input);
  const { adapter, threadState } = active;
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

function extendBrowserInstanceInput(schema: z.ZodType): z.ZodType | undefined {
  if (schema instanceof z.ZodObject) {
    return schema.safeExtend(BrowserInstanceInputSchema);
  }

  if (schema instanceof z.ZodPipe) {
    const isPreprocess = schema.in instanceof z.ZodTransform;
    const inner = isPreprocess ? schema.out : schema.in;
    if (!(inner instanceof z.ZodType)) return undefined;
    const extendedInner = extendBrowserInstanceInput(inner);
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

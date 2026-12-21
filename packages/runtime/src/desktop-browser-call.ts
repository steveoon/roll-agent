import { randomUUID } from "node:crypto";
import {
  DESKTOP_BROWSER_CALLS_PATH,
  desktopBrowserCallErrorSchema,
  type DesktopBrowserCallError,
  desktopBrowserCallRequestSchema,
  desktopBrowserCallResponseSchema,
  type DesktopBrowserCallResponse,
} from "@roll-agent/protocol";
import {
  snapshotDesktopBrowserBridgeCredentials,
  DEFAULT_DESKTOP_BROWSER_MODE_TIMEOUT_MS,
  type DesktopBrowserToolMeta,
} from "./desktop-browser-bridge.ts";

type ResolveContext = (options?: {
  readonly signal?: AbortSignal;
}) => DesktopBrowserToolMeta | undefined | Promise<DesktopBrowserToolMeta | undefined>;

function wireMeta(context: DesktopBrowserToolMeta, authToken: string): DesktopBrowserToolMeta {
  return {
    bridgeUrl: context.bridgeUrl,
    authToken,
    threadId: context.threadId,
    ...(context.turnId !== undefined ? { turnId: context.turnId } : {}),
  };
}

const refusalMessages = {
  needs_input: "请通过 browser_status 查询可用实例，并明确指定 browserInstance。",
  browser_instance_not_found: "指定实例不可用，请核对 browserInstance，不要自动切换实例。",
  PAGE_BUSY: "目标正被其他任务使用，请等待控制权释放。",
  TAB_REVOKED: "原页面授权已撤销，请停止操作并等待用户重新授权。",
  BOUND_PRIMARY_TAB_CLOSED: "原任务页面已关闭，请用户重新选择页面。",
  FORBIDDEN: "宿主未授权此操作。",
  DESKTOP_BRIDGE_UNAVAILABLE: "无法取得宿主授权，请检查内置浏览器连接。",
} satisfies Record<DesktopBrowserCallError["error"]["code"] | "DESKTOP_BRIDGE_UNAVAILABLE", string>;

function refused(code: keyof typeof refusalMessages) {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ code, message: refusalMessages[code] }) }],
  };
}

async function authorize(
  url: string,
  headers: Record<string, string>,
  tool: string,
  args: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<DesktopBrowserCallResponse | DesktopBrowserCallError | undefined> {
  const timeout = AbortSignal.timeout(DEFAULT_DESKTOP_BROWSER_MODE_TIMEOUT_MS);
  try {
    // Never forward tool payloads (scripts, form fields, approvals) to the host.
    const { browserInstance, platform, phase } = args;
    const pageId = args["pageId"] ?? args["targetPageId"];
    const body = desktopBrowserCallRequestSchema.parse({
      tool,
      browserInstance,
      pageId,
      platform,
      phase,
    });
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const payload: unknown = await response.json();
    if (response.status === 200) return desktopBrowserCallResponseSchema.parse(payload);
    return desktopBrowserCallErrorSchema.parse(payload);
  } catch {
    signal?.throwIfAborted();
    // Transport and decoder messages may contain credentials and host-private state.
    return undefined;
  }
}

/**
 * One closure per logical tool invocation. An approval continuation uses the same
 * call ID so the host can pin its target, but obtains a new, independently revoked grant.
 */
export function createDesktopBrowserCall(
  tool: string,
  resolve: ResolveContext,
  signal?: AbortSignal,
) {
  const callId = randomUUID();
  let first:
    | {
        context: DesktopBrowserToolMeta | undefined;
        mode: "external" | "embedded" | "legacy";
        token?: string;
      }
    | undefined;
  return async (
    args: Record<string, unknown>,
    send: (meta?: DesktopBrowserToolMeta) => Promise<unknown>,
  ): Promise<unknown> => {
    const resolved = await resolve(signal ? { signal } : undefined);
    signal?.throwIfAborted();
    const context =
      resolved === undefined
        ? undefined
        : {
            ...snapshotDesktopBrowserBridgeCredentials(resolved),
            threadId: resolved.threadId,
            ...(resolved.turnId === undefined ? {} : { turnId: resolved.turnId }),
          };
    if (
      first &&
      (first.context?.bridgeUrl !== context?.bridgeUrl ||
        first.context?.authToken !== context?.authToken ||
        first.context?.threadId !== context?.threadId ||
        first.context?.turnId !== context?.turnId ||
        first.context?.callAuthorization !== context?.callAuthorization)
    ) {
      throw new Error("Desktop Browser authorization changed during approval");
    }
    if (context?.callAuthorization === undefined) {
      first = { context, mode: "legacy" };
      return await send(context ? wireMeta(context, context.authToken) : undefined);
    }
    if (!context.turnId?.trim() || !context.threadId.trim()) {
      throw new Error("Invalid Desktop Browser authorization context");
    }
    const url = context.bridgeUrl.replace(/\/+$/, "") + DESKTOP_BROWSER_CALLS_PATH;
    const headers = {
      "X-Roll-Thread-Id": context.threadId,
      "X-Roll-Turn-Id": context.turnId,
      "X-Roll-Call-Id": callId,
    };
    const grant = await authorize(
      url,
      { ...headers, Authorization: "Bearer " + context.authToken },
      tool,
      args,
      signal,
    );
    if (!grant || "error" in grant) {
      signal?.throwIfAborted();
      return refused(grant?.error.code ?? "DESKTOP_BRIDGE_UNAVAILABLE");
    }
    const previous = first;
    if (!first) {
      first = {
        context,
        mode: grant.mode,
        ...(grant.mode === "embedded" ? { token: grant.authToken } : {}),
      };
    }
    if (grant.mode === "external") {
      signal?.throwIfAborted();
      if (first.mode !== "external") {
        throw new Error("Desktop Browser mode changed during approval");
      }
      return await send();
    }
    if (grant.authToken === context.authToken) return refused("DESKTOP_BRIDGE_UNAVAILABLE");
    let revoked: Promise<void> | undefined;
    const revoke = () => {
      // Use a fresh timeout even after cancellation. Host TTL/teardown covers transport loss.
      revoked ??= fetch(url, {
        method: "DELETE",
        redirect: "error",
        headers: { ...headers, Authorization: "Bearer " + grant.authToken },
        signal: AbortSignal.timeout(DEFAULT_DESKTOP_BROWSER_MODE_TIMEOUT_MS),
      })
        .then(async (response) => {
          await response.body?.cancel();
        })
        .catch(() => {});
      return revoked;
    };
    signal?.addEventListener("abort", revoke, { once: true });
    try {
      signal?.throwIfAborted();
      if (first.mode !== "embedded") {
        throw new Error("Desktop Browser mode changed during approval");
      }
      if (previous?.token === grant.authToken) return refused("DESKTOP_BRIDGE_UNAVAILABLE");
      return await send(wireMeta(context, grant.authToken));
    } finally {
      signal?.removeEventListener("abort", revoke);
      await revoke();
    }
  };
}

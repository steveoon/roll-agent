export const DESKTOP_BRIDGE_ERROR_CODES = {
  tabRevoked: "TAB_REVOKED",
  debuggerDetachedByUser: "DEBUGGER_DETACHED_BY_USER",
  tabNotFound: "TAB_NOT_FOUND",
  boundPrimaryTabClosed: "BOUND_PRIMARY_TAB_CLOSED",
  unauthorized: "UNAUTHORIZED",
  forbidden: "FORBIDDEN",
  playwrightUnsupported: "DESKTOP_BRIDGE_PLAYWRIGHT_UNSUPPORTED",
  bridgeUnavailable: "DESKTOP_BRIDGE_UNAVAILABLE",
} as const;

export type DesktopBridgeErrorCode =
  (typeof DESKTOP_BRIDGE_ERROR_CODES)[keyof typeof DESKTOP_BRIDGE_ERROR_CODES];

const DESKTOP_BRIDGE_ERROR_CODE_SET: ReadonlySet<string> = new Set(
  Object.values(DESKTOP_BRIDGE_ERROR_CODES),
);

export const DESKTOP_BRIDGE_TERMINAL_INTERRUPT_CODES: ReadonlySet<DesktopBridgeErrorCode> = new Set(
  [DESKTOP_BRIDGE_ERROR_CODES.tabRevoked, DESKTOP_BRIDGE_ERROR_CODES.debuggerDetachedByUser],
);

/**
 * 允许触发桥接中断的明确 CDP 事件白名单。
 * 严禁对任意其他普通 CDP 事件（如 `Page.javascriptDialogOpening`、`Log.entryAdded` 等）
 * 递归扫描 `params` 文本子串，防止网页文案包含 `TAB_REVOKED` 等字样误杀连接或污染 `revokedTabIds`。
 */
export const DESKTOP_BRIDGE_INTERRUPT_EVENT_METHODS = [
  "Inspector.detached",
  "DesktopBridge.interrupted",
  "DesktopBridge.error",
] as const;

const DESKTOP_BRIDGE_INTERRUPT_EVENT_METHOD_SET: ReadonlySet<string> = new Set(
  DESKTOP_BRIDGE_INTERRUPT_EVENT_METHODS,
);

export interface DesktopBridgeErrorOptions {
  readonly statusCode?: number;
  readonly tabId?: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

export class DesktopBridgeError extends Error {
  readonly code: DesktopBridgeErrorCode;
  readonly statusCode?: number;
  readonly tabId?: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: DesktopBridgeErrorCode,
    message: string,
    options: DesktopBridgeErrorOptions = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "DesktopBridgeError";
    this.code = code;
    if (options.statusCode !== undefined) {
      this.statusCode = options.statusCode;
    }
    if (options.tabId !== undefined) {
      this.tabId = options.tabId;
    }
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}

export function isDesktopBridgeError(error: unknown): error is DesktopBridgeError {
  return error instanceof DesktopBridgeError;
}

export function isDesktopBridgeErrorCode(value: unknown): value is DesktopBridgeErrorCode {
  return typeof value === "string" && DESKTOP_BRIDGE_ERROR_CODE_SET.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function matchCodeInText(text: string): DesktopBridgeErrorCode | undefined {
  if (text.includes(DESKTOP_BRIDGE_ERROR_CODES.tabRevoked)) {
    return DESKTOP_BRIDGE_ERROR_CODES.tabRevoked;
  }
  if (
    text.includes(DESKTOP_BRIDGE_ERROR_CODES.debuggerDetachedByUser) ||
    text.includes("canceled_by_user")
  ) {
    return DESKTOP_BRIDGE_ERROR_CODES.debuggerDetachedByUser;
  }
  if (text.includes(DESKTOP_BRIDGE_ERROR_CODES.boundPrimaryTabClosed)) {
    return DESKTOP_BRIDGE_ERROR_CODES.boundPrimaryTabClosed;
  }
  if (text.includes(DESKTOP_BRIDGE_ERROR_CODES.tabNotFound)) {
    return DESKTOP_BRIDGE_ERROR_CODES.tabNotFound;
  }
  return undefined;
}

function defaultMessageForCode(code: DesktopBridgeErrorCode, tabId?: string): string {
  const target = tabId !== undefined ? ` (${tabId})` : "";
  switch (code) {
    case DESKTOP_BRIDGE_ERROR_CODES.tabRevoked:
      return `用户已接管或撤销当前页签授权${target}，自动化操作已立即中断。`;
    case DESKTOP_BRIDGE_ERROR_CODES.debuggerDetachedByUser:
      return `用户已主动断开当前页签调试器${target}，自动化操作已立即中断。`;
    case DESKTOP_BRIDGE_ERROR_CODES.boundPrimaryTabClosed:
      return `当前对话绑定的原目标页签${target}已关闭或不可用，请重新选择目标页签后再继续。`;
    case DESKTOP_BRIDGE_ERROR_CODES.tabNotFound:
      return `未找到目标授权页签${target}。`;
    case DESKTOP_BRIDGE_ERROR_CODES.unauthorized:
      return "Desktop Browser Bridge 鉴权失败，请检查桥接凭据是否已失效或 Runtime 已换代。";
    case DESKTOP_BRIDGE_ERROR_CODES.forbidden:
      return `当前对话无权访问该页签${target}。`;
    case DESKTOP_BRIDGE_ERROR_CODES.playwrightUnsupported:
      return "Desktop 内置浏览器模式不暴露 Playwright 浏览器级连接；请使用原生 CDP 工具，禁止静默切换到外部 Chrome。";
    case DESKTOP_BRIDGE_ERROR_CODES.bridgeUnavailable:
      return "Desktop Browser Bridge 不可达或连接已断开。";
  }
}

export function parseDesktopBridgeErrorPayload(
  value: unknown,
  fallback: { readonly statusCode?: number; readonly tabId?: string } = {},
): DesktopBridgeError | undefined {
  if (isDesktopBridgeError(value)) {
    return value;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    if (trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        const structured = parseDesktopBridgeErrorPayload(parsed, fallback);
        if (structured !== undefined) {
          return structured;
        }
      } catch {
        // Fall back to plain-text code inspection.
      }
    }
    const matchedCode = matchCodeInText(trimmed);
    if (matchedCode !== undefined) {
      return new DesktopBridgeError(matchedCode, trimmed, fallback);
    }
    return undefined;
  }

  if (!isRecord(value)) {
    return undefined;
  }

  // Handle CDP event envelopes: ONLY recognize explicitly agreed interrupt methods.
  // Never scan arbitrary CDP events (e.g. Page.javascriptDialogOpening, Log.entryAdded)
  // to prevent webpage text from falsely terminating connections or poisoning revokedTabIds.
  const method = value["method"];
  if (typeof method === "string") {
    if (!DESKTOP_BRIDGE_INTERRUPT_EVENT_METHOD_SET.has(method)) {
      return undefined;
    }
    const params = value["params"];
    if (method === "Inspector.detached") {
      const reason =
        isRecord(params) && typeof params["reason"] === "string" ? params["reason"] : "";
      const code =
        matchCodeInText(reason) ??
        (reason === "target_closed"
          ? DESKTOP_BRIDGE_ERROR_CODES.tabNotFound
          : DESKTOP_BRIDGE_ERROR_CODES.debuggerDetachedByUser);
      const message =
        isRecord(params) && typeof params["message"] === "string" && params["message"].length > 0
          ? params["message"]
          : defaultMessageForCode(code, fallback.tabId);
      return new DesktopBridgeError(code, message, {
        ...fallback,
        details: { method, reason },
      });
    }
    if (isRecord(params)) {
      return parseDesktopBridgeErrorPayload(params, fallback);
    }
    return undefined;
  }

  // Handle nested { error: { code, message, data } }.
  if (isRecord(value["error"])) {
    const nested = parseDesktopBridgeErrorPayload(value["error"], fallback);
    if (nested !== undefined) {
      return nested;
    }
  }

  // Handle { data: { code, message } } inside JSON-RPC error objects.
  if (isRecord(value["data"])) {
    const nested = parseDesktopBridgeErrorPayload(value["data"], fallback);
    if (nested !== undefined) {
      const topMessage =
        typeof value["message"] === "string" && value["message"].length > 0
          ? value["message"]
          : nested.message;
      return new DesktopBridgeError(nested.code, topMessage, {
        ...fallback,
        ...(nested.details !== undefined ? { details: nested.details } : {}),
      });
    }
  }

  const rawCode = value["code"];
  const rawMessage = typeof value["message"] === "string" ? value["message"].trim() : "";
  const rawDetails = isRecord(value["details"]) ? value["details"] : undefined;

  if (isDesktopBridgeErrorCode(rawCode)) {
    return new DesktopBridgeError(
      rawCode,
      rawMessage.length > 0 ? rawMessage : defaultMessageForCode(rawCode, fallback.tabId),
      {
        ...fallback,
        ...(rawDetails !== undefined ? { details: rawDetails } : {}),
      },
    );
  }

  if (rawMessage.length > 0) {
    const matchedCode = matchCodeInText(rawMessage);
    if (matchedCode !== undefined) {
      return new DesktopBridgeError(matchedCode, rawMessage, {
        ...fallback,
        ...(rawDetails !== undefined ? { details: rawDetails } : {}),
      });
    }
  }

  return undefined;
}

export function createDesktopBridgeHttpError(input: {
  readonly redactHostErrors?: boolean;
  readonly statusCode: number;
  readonly statusText: string;
  readonly bodyText: string;
  readonly path: string;
  readonly tabId?: string;
}): DesktopBridgeError {
  const parsed = parseDesktopBridgeErrorPayload(input.bodyText, {
    statusCode: input.statusCode,
    ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
  });
  if (parsed && !input.redactHostErrors) return parsed;

  const code: DesktopBridgeErrorCode =
    parsed?.code ??
    (input.statusCode === 401
      ? DESKTOP_BRIDGE_ERROR_CODES.unauthorized
      : input.statusCode === 403
        ? DESKTOP_BRIDGE_ERROR_CODES.forbidden
        : input.statusCode === 404
          ? DESKTOP_BRIDGE_ERROR_CODES.tabNotFound
          : DESKTOP_BRIDGE_ERROR_CODES.bridgeUnavailable);
  if (input.redactHostErrors) {
    // HTTP and WebSocket handshake errors may contain host credentials or private target details.
    return new DesktopBridgeError(code, `Desktop Browser Bridge: ${code}`, {
      statusCode: input.statusCode,
      ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
    });
  }
  const suffix = input.bodyText.trim().length > 0 ? `: ${input.bodyText.trim()}` : "";
  return new DesktopBridgeError(
    code,
    `Desktop Browser Bridge ${input.path} failed with ${String(input.statusCode)} ${input.statusText}${suffix}`,
    {
      statusCode: input.statusCode,
      ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
    },
  );
}

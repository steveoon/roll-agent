import { isDeepStrictEqual } from "node:util";
import {
  DESKTOP_BROWSER_CALL_TOKEN_PREFIX,
  DESKTOP_BROWSER_GRANT_PATH,
  desktopBrowserGrantSchema,
  isValidDesktopBrowserBridgeUrl,
  type DesktopBrowserGrant,
} from "@roll-agent/protocol";
import type { Browser } from "playwright-core";
import {
  BrowserRuntimeConfigSchema,
  type BrowserRuntimeConfig,
  type BrowserSecurityConfig,
  type BrowserStatusMode,
} from "../types/index.ts";
import {
  createAuthenticatedWebSocket,
  type NativeCdpTransport,
} from "./authenticated-websocket.ts";
import {
  DESKTOP_BRIDGE_ERROR_CODES,
  DesktopBridgeError,
  createDesktopBridgeHttpError,
  isDesktopBridgeError,
} from "./desktop-bridge-error.ts";
import { NativeCdpController, type NativeCdpWindowState } from "./native-cdp-controller.ts";
import type { BrowserInspectablePage, NativeCdpPageClientPort } from "./native-cdp-page-client.ts";
import { assertBrowserActionPreflight, type BrowserActionPolicyOptions } from "./security.ts";

const DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS = 10_000;

export type FetchDesktopBridge = (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: Parameters<typeof globalThis.fetch>[1],
) => ReturnType<typeof globalThis.fetch>;

export type CreateDesktopBridgeWebSocket = (
  url: string,
  headers: Readonly<Record<string, string>>,
  options?: { readonly signal?: AbortSignal; readonly tabId?: string },
) => NativeCdpTransport;

export interface BrowserBoundPrimaryTabState {
  readonly boundPrimaryTabId?: string;
  readonly missingPrimaryTab: boolean;
  readonly revokedTabIds: ReadonlySet<string>;
}

/**
 * 进程内单 threadId 的跨轮次 Desktop Bridge 绑定状态。
 * 用于在多轮调用或并发排队间追踪：
 * 1) 宿主声明过的原绑定主目标页 A（当 A 关闭且响应仅剩 B 时可识别已关闭，禁止静默切 B）；
 * 2) 刚刚发生过用户接管 `TAB_REVOKED` 的页签 ID（若用户重新授权该页签重新出现在 /v1/tabs 中会自动清除）。
 */
export interface DesktopBridgeThreadState {
  boundPrimaryTabId: string | undefined;
  missingPrimaryTab: boolean;
  readonly revokedTabIds: Set<string>;
}

export function createDesktopBridgeThreadState(): DesktopBridgeThreadState {
  return {
    boundPrimaryTabId: undefined,
    missingPrimaryTab: false,
    revokedTabIds: new Set<string>(),
  };
}

export interface NativeBrowserRuntimeConnectOptions extends BrowserActionPolicyOptions {
  readonly commandTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly allowUnsafeRuntimeEnableForDiagnostics?: boolean;
  readonly signal?: AbortSignal;
}

/**
 * `BrowserRuntime` 与 `DesktopBridgeAdapter` 共同实现的浏览器运行时契约。
 *
 * 所有通用工具和 18 个 BOSS 原生 CDP 工具统一面向此端口编程，
 * Desktop 模式下通过 `DesktopBridgeAdapter` 透明走本机受控桥接，彻底隔离外部 Chrome 与 Playwright。
 */
export interface NativeBrowserRuntimePort {
  readonly mode: BrowserStatusMode;
  getConfig(): BrowserRuntimeConfig;
  start(): Promise<void>;
  stop(): Promise<void>;
  disconnect(): Promise<void>;
  isRunning(): boolean;
  isPlaywrightConnected(): boolean;
  getBrowser(): Promise<Browser>;
  listNativePages(): Promise<ReadonlyArray<BrowserInspectablePage>>;
  activateNativePage(targetId: string): Promise<void>;
  openNativePage(
    url: string,
    options?: BrowserActionPolicyOptions,
  ): Promise<BrowserInspectablePage>;
  navigateNativePage?(
    targetId: string,
    url: string,
    options?: BrowserActionPolicyOptions,
  ): Promise<BrowserInspectablePage>;
  closeNativePage?(targetId: string): Promise<void>;
  connectNativePage(
    pageOrTargetId: string | BrowserInspectablePage,
    options?: NativeBrowserRuntimeConnectOptions,
  ): Promise<NativeCdpController>;
  getNativePageWindowState(targetId: string): Promise<NativeCdpWindowState>;
  getBoundPrimaryTabState?(): BrowserBoundPrimaryTabState;
  usesPersistentProfile(): boolean;
  prefersExistingContext(): boolean;
  allowsNewContext(): boolean;
  shouldRestoreSessionSnapshot(): boolean;
}

export interface DesktopBridgeAdapterOptions {
  readonly bridgeUrl: string;
  readonly authToken: string;
  readonly threadId: string;
  readonly turnId?: string;
  readonly security?: BrowserSecurityConfig;
  readonly signal?: AbortSignal;
  readonly requestTimeoutMs?: number;
  readonly threadState?: DesktopBridgeThreadState;
  readonly fetch?: FetchDesktopBridge;
  readonly createWebSocket?: CreateDesktopBridgeWebSocket;
}

export interface DesktopBridgeHealthProbe {
  readonly reachable: boolean;
  readonly endpoint: string;
  readonly port?: number;
  readonly availableTabsCount: number;
  readonly tabs: ReadonlyArray<BrowserInspectablePage>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeLoopbackBridgeUrl(rawUrl: string): URL {
  if (!isValidDesktopBrowserBridgeUrl(rawUrl)) {
    throw new DesktopBridgeError(
      DESKTOP_BRIDGE_ERROR_CODES.bridgeUnavailable,
      "Desktop Browser Bridge URL must target a loopback HTTP(S) endpoint.",
    );
  }
  return new URL(rawUrl);
}

function toBridgeInspectablePage(
  value: unknown,
  wsBaseUrl: string,
  topLevelBoundPrimaryTabId?: string,
): BrowserInspectablePage | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const rawId = value["tabId"] ?? value["id"] ?? value["targetId"];
  const rawUrl = value["url"];
  const rawTitle = value["title"];
  if (typeof rawId !== "string" || rawId.length === 0 || typeof rawUrl !== "string") {
    return undefined;
  }

  const title = typeof rawTitle === "string" ? rawTitle : "";
  const explicitBoundPrimary =
    typeof value["boundPrimary"] === "boolean"
      ? value["boundPrimary"]
      : topLevelBoundPrimaryTabId !== undefined
        ? rawId === topLevelBoundPrimaryTabId
        : undefined;
  const active = typeof value["active"] === "boolean" ? value["active"] : undefined;

  return {
    targetId: rawId,
    type: "page",
    url: rawUrl,
    title,
    webSocketDebuggerUrl: `${wsBaseUrl}/v1/tabs/${encodeURIComponent(rawId)}/cdp`,
    ...(explicitBoundPrimary !== undefined ? { boundPrimary: explicitBoundPrimary } : {}),
    ...(active !== undefined ? { active } : {}),
  };
}

function readStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
}

function buildBridgeWebSocketBaseUrl(baseUrl: URL): string {
  const wsProtocol = baseUrl.protocol === "https:" ? "wss:" : "ws:";
  const basePath = baseUrl.pathname.replace(/\/+$/, "");
  return `${wsProtocol}//${baseUrl.host}${basePath}`;
}

function buildBridgeHttpUrl(baseUrl: URL, path: string): string {
  const basePath = baseUrl.pathname.replace(/\/+$/, "");
  return `${baseUrl.protocol}//${baseUrl.host}${basePath}${path}`;
}

/**
 * Desktop 内置浏览器受控桥接适配器。
 *
 * 契约边界：
 * - 所有请求强制携带 `Authorization: Bearer <authToken>`、`X-Roll-Thread-Id`（及可选 `X-Roll-Turn-Id`）；
 * - 仅访问单对话受控端点：`/v1/tabs`、`POST /v1/tabs`（仅传 `{ url }` 不传 `partition`）、
 *   `POST /v1/tabs/:tabId/activate`、`POST /v1/tabs/:tabId/navigate`、`DELETE /v1/tabs/:tabId`、
 *   `WS /v1/tabs/:tabId/cdp`；
 * - 绝不探测 `/json/version`、`/json/list` 或浏览器级 WebSocket；
 * - 绝不暴露浏览器级 Playwright `connectOverCDP` 入口；
 * - 完整识别并透传 `TAB_REVOKED`、`DEBUGGER_DETACHED_BY_USER`、`BOUND_PRIMARY_TAB_CLOSED` 等结构化中断错误。
 */
export class DesktopBridgeAdapter implements NativeBrowserRuntimePort, NativeCdpPageClientPort {
  readonly mode = "desktop-bridge" as const;

  private readonly baseUrl: URL;
  private readonly wsBaseUrl: string;
  private readonly authToken: string;
  private readonly scoped: boolean;
  private readonly threadId: string;
  private readonly turnId: string | undefined;
  private readonly config: BrowserRuntimeConfig;
  private readonly signal: AbortSignal | undefined;
  private readonly requestTimeoutMs: number;
  private state: DesktopBridgeThreadState | undefined;
  private grant: DesktopBrowserGrant | null | undefined;
  private readonly fetchImpl: FetchDesktopBridge;
  private readonly createWebSocketImpl: CreateDesktopBridgeWebSocket;
  private endpointVerified = false;

  constructor(options: DesktopBridgeAdapterOptions) {
    this.baseUrl = normalizeLoopbackBridgeUrl(options.bridgeUrl);
    this.wsBaseUrl = buildBridgeWebSocketBaseUrl(this.baseUrl);
    if (options.authToken.trim().length === 0) {
      throw new DesktopBridgeError(
        DESKTOP_BRIDGE_ERROR_CODES.unauthorized,
        "Desktop Browser Bridge authToken must not be empty.",
      );
    }
    if (options.threadId.trim().length === 0) {
      throw new DesktopBridgeError(
        DESKTOP_BRIDGE_ERROR_CODES.forbidden,
        "Desktop Browser Bridge threadId must not be empty.",
      );
    }
    this.authToken = options.authToken;
    this.scoped = options.authToken.startsWith(DESKTOP_BROWSER_CALL_TOKEN_PREFIX);
    this.threadId = options.threadId;
    this.turnId = options.turnId;
    this.signal = options.signal;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS;
    this.state = options.threadState;
    this.fetchImpl = options.fetch ?? ((...args) => globalThis.fetch(...args));
    this.createWebSocketImpl =
      options.createWebSocket ??
      ((url, headers, wsOptions) =>
        createAuthenticatedWebSocket(url, {
          headers,
          redactHostErrors: this.scoped,
          ...(wsOptions?.signal !== undefined ? { signal: wsOptions.signal } : {}),
          ...(wsOptions?.tabId !== undefined ? { tabId: wsOptions.tabId } : {}),
        }));
    this.config = BrowserRuntimeConfigSchema.parse({
      mode: "existing-session",
      cdpUrl: this.baseUrl.toString(),
      headless: false,
      ...(options.security !== undefined ? { security: options.security } : {}),
    });
  }

  getBridgeEndpoint(): string {
    return `${this.baseUrl.protocol}//${this.baseUrl.host}${this.baseUrl.pathname.replace(/\/+$/, "")}`;
  }

  getBridgePort(): number | undefined {
    if (this.baseUrl.port.length === 0) {
      return undefined;
    }
    const port = Number.parseInt(this.baseUrl.port, 10);
    return Number.isInteger(port) ? port : undefined;
  }

  getThreadId(): string {
    return this.threadId;
  }

  getTurnId(): string | undefined {
    return this.turnId;
  }

  getConfig(): BrowserRuntimeConfig {
    return this.config;
  }

  getBoundPrimaryTabState(): BrowserBoundPrimaryTabState {
    return {
      ...(this.threadState.boundPrimaryTabId !== undefined
        ? { boundPrimaryTabId: this.threadState.boundPrimaryTabId }
        : {}),
      missingPrimaryTab: this.threadState.missingPrimaryTab,
      revokedTabIds: new Set(this.threadState.revokedTabIds),
    };
  }

  recordTabRevoked(tabId: string | undefined): void {
    if (tabId !== undefined && tabId.length > 0) {
      this.threadState.revokedTabIds.add(tabId);
    }
  }

  async start(): Promise<void> {
    await this.listNativePages();
  }

  async stop(): Promise<void> {
    this.endpointVerified = false;
  }

  async disconnect(): Promise<void> {
    this.endpointVerified = false;
  }

  isRunning(): boolean {
    return this.endpointVerified;
  }

  isPlaywrightConnected(): boolean {
    return false;
  }

  async getBrowser(): Promise<Browser> {
    throw new DesktopBridgeError(
      DESKTOP_BRIDGE_ERROR_CODES.playwrightUnsupported,
      "Desktop 内置浏览器模式不暴露 Playwright 浏览器级连接；请使用原生 CDP 工具，禁止静默切换到外部 Chrome。",
    );
  }

  private get threadState(): DesktopBridgeThreadState {
    return (this.state ??= createDesktopBridgeThreadState());
  }

  /** Attach the session selected by the verified grant before the first tab operation. */
  bindThreadState(
    state: DesktopBridgeThreadState,
    access: "observe" | "control" = "control",
  ): DesktopBridgeThreadState {
    if (this.grant === undefined || this.state !== undefined) {
      throw new Error("Resolve the Desktop Browser grant before binding a session exactly once.");
    }
    // Observers run concurrently with control calls. Never let an old listing overwrite a new binding.
    this.state =
      access === "observe" || this.grant?.tool === "list_pages" ? structuredClone(state) : state;
    return this.state;
  }

  /** Legacy credentials address a single browser and never probe the new endpoint. */
  async resolveCallGrant(): Promise<DesktopBrowserGrant | undefined> {
    if (!this.scoped) {
      this.grant = null;
      return undefined;
    }
    const result = desktopBrowserGrantSchema.safeParse(
      await this.requestJson("GET", DESKTOP_BROWSER_GRANT_PATH),
    );
    if (!result.success) {
      throw new DesktopBridgeError(
        DESKTOP_BRIDGE_ERROR_CODES.forbidden,
        "Desktop 宿主未提供有效的本次调用授权。",
      );
    }
    if (this.grant && !isDeepStrictEqual(this.grant, result.data)) {
      throw new DesktopBridgeError(
        DESKTOP_BRIDGE_ERROR_CODES.tabRevoked,
        "排队期间宿主授权已变更。",
      );
    }
    this.grant = Object.freeze(result.data);
    return this.grant;
  }

  async probeHealth(): Promise<DesktopBridgeHealthProbe> {
    const endpoint = this.getBridgeEndpoint();
    const port = this.getBridgePort();
    try {
      const tabs = await this.listNativePages();
      return {
        reachable: true,
        endpoint,
        ...(port !== undefined ? { port } : {}),
        availableTabsCount: tabs.length,
        tabs,
      };
    } catch {
      return {
        reachable: false,
        endpoint,
        ...(port !== undefined ? { port } : {}),
        availableTabsCount: 0,
        tabs: [],
      };
    }
  }

  async listPages(): Promise<ReadonlyArray<BrowserInspectablePage>> {
    return await this.listNativePages();
  }

  async activatePage(targetId: string): Promise<void> {
    await this.activateNativePage(targetId);
  }

  async openPage(url: string): Promise<BrowserInspectablePage> {
    return await this.openNativePage(url);
  }

  async navigatePage(targetId: string, url: string): Promise<BrowserInspectablePage> {
    return await this.navigateNativePage(targetId, url);
  }

  async closePage(targetId: string): Promise<void> {
    await this.closeNativePage(targetId);
  }

  async listNativePages(): Promise<ReadonlyArray<BrowserInspectablePage>> {
    const state = this.threadState;
    const payload = await this.requestJson("GET", "/v1/tabs");
    this.endpointVerified = true;

    let rawTabs: readonly unknown[];
    let responseBoundPrimaryTabId: string | undefined;
    let responseBoundPrimaryCleared = false;
    let responseBoundPrimaryClosed = false;
    let responseRevokedTabIds: readonly string[] = [];

    if (Array.isArray(payload)) {
      rawTabs = payload;
    } else if (isRecord(payload) && Array.isArray(payload["tabs"])) {
      rawTabs = payload["tabs"];
      if (payload["boundPrimaryClosed"] === true) {
        responseBoundPrimaryClosed = true;
      }
      if (
        typeof payload["boundPrimaryTabId"] === "string" &&
        payload["boundPrimaryTabId"].length > 0
      ) {
        responseBoundPrimaryTabId = payload["boundPrimaryTabId"];
      } else if (payload["boundPrimaryTabId"] === null && !responseBoundPrimaryClosed) {
        responseBoundPrimaryCleared = true;
      }
      responseRevokedTabIds = readStringArray(payload["revokedTabIds"]);
    } else {
      throw new DesktopBridgeError(
        DESKTOP_BRIDGE_ERROR_CODES.bridgeUnavailable,
        "Desktop Browser Bridge GET /v1/tabs returned an unexpected response.",
      );
    }

    const pages = rawTabs
      .map((entry) => toBridgeInspectablePage(entry, this.wsBaseUrl, responseBoundPrimaryTabId))
      .filter((entry): entry is BrowserInspectablePage => entry !== undefined);

    const visibleTabIds = new Set(pages.map((page) => page.targetId));
    if (this.scoped && visibleTabIds.size !== rawTabs.length) {
      throw new DesktopBridgeError(
        DESKTOP_BRIDGE_ERROR_CODES.bridgeUnavailable,
        "宿主返回的页面列表存在无效或重复的页面标识。",
      );
    }
    if (this.scoped) {
      const revoked = responseRevokedTabIds.find((id) => visibleTabIds.has(id));
      if (revoked !== undefined) {
        state.revokedTabIds.add(revoked);
        throw new DesktopBridgeError(
          DESKTOP_BRIDGE_ERROR_CODES.tabRevoked,
          "宿主同时列出并撤销了同一页面，请重新确认授权。",
          { tabId: revoked },
        );
      }
    }
    for (const tabId of visibleTabIds) {
      state.revokedTabIds.delete(tabId);
    }
    for (const revokedId of responseRevokedTabIds) {
      if (!visibleTabIds.has(revokedId)) {
        state.revokedTabIds.add(revokedId);
      }
    }

    const boundPrimaryPage =
      pages.find((page) => page.boundPrimary === true) ??
      (responseBoundPrimaryTabId !== undefined
        ? pages.find((page) => page.targetId === responseBoundPrimaryTabId)
        : undefined);

    // A scoped grant's binding survives foreground changes. Only a different host-issued
    // bindingId can start another task; a null/replaced primary is not permission to retarget.
    if (this.scoped) {
      const previous = state.boundPrimaryTabId;
      const primary = previous ?? responseBoundPrimaryTabId ?? boundPrimaryPage?.targetId;
      // On a fresh worker a single visible tab is not evidence of a task binding.
      // The requested page must come from the verified grant, never foreground selection.
      if (
        primary === undefined &&
        pages.length > 0 &&
        this.grant?.tool !== "list_pages" &&
        !(this.grant?.kind === "instance" && this.grant.pageId !== undefined)
      ) {
        throw new DesktopBridgeError(
          DESKTOP_BRIDGE_ERROR_CODES.boundPrimaryTabClosed,
          "无法核实原任务页面，请重新选择目标。",
        );
      }
      if (primary && responseRevokedTabIds.includes(primary)) {
        throw new DesktopBridgeError(
          DESKTOP_BRIDGE_ERROR_CODES.tabRevoked,
          "宿主已撤销原页面权限。",
          { tabId: primary },
        );
      }
      if (
        responseBoundPrimaryClosed ||
        state.missingPrimaryTab ||
        (primary !== undefined &&
          (!visibleTabIds.has(primary) ||
            responseBoundPrimaryCleared ||
            (responseBoundPrimaryTabId !== undefined && responseBoundPrimaryTabId !== primary) ||
            pages.some((page) => page.boundPrimary && page.targetId !== primary)))
      ) {
        state.missingPrimaryTab = true;
        throw new DesktopBridgeError(
          DESKTOP_BRIDGE_ERROR_CODES.boundPrimaryTabClosed,
          "原任务页面已不可用，请重新选择目标。",
          primary ? { tabId: primary } : {},
        );
      }
    }

    if (boundPrimaryPage !== undefined) {
      state.boundPrimaryTabId = boundPrimaryPage.targetId;
      state.missingPrimaryTab = false;
    } else if (responseBoundPrimaryCleared) {
      state.boundPrimaryTabId = undefined;
      state.missingPrimaryTab = false;
    } else if (responseBoundPrimaryClosed) {
      if (responseBoundPrimaryTabId !== undefined) {
        state.boundPrimaryTabId = responseBoundPrimaryTabId;
      }
      state.missingPrimaryTab = true;
    } else if (
      responseBoundPrimaryTabId !== undefined &&
      !visibleTabIds.has(responseBoundPrimaryTabId)
    ) {
      state.boundPrimaryTabId = responseBoundPrimaryTabId;
      state.missingPrimaryTab = true;
    } else if (
      state.boundPrimaryTabId !== undefined &&
      !visibleTabIds.has(state.boundPrimaryTabId)
    ) {
      state.missingPrimaryTab = true;
    }

    return pages;
  }

  async activateNativePage(targetId: string): Promise<void> {
    await this.requestVoid(
      "POST",
      `/v1/tabs/${encodeURIComponent(targetId)}/activate`,
      undefined,
      targetId,
    );
  }

  async openNativePage(
    url: string,
    options: BrowserActionPolicyOptions = {},
  ): Promise<BrowserInspectablePage> {
    assertBrowserActionPreflight({
      action: "navigate",
      target: url,
      url,
      security: options.security ?? this.config.security,
      ...(options.approval !== undefined ? { approval: options.approval } : {}),
      ...(options.approveAction !== undefined ? { approveAction: options.approveAction } : {}),
      ...(options.onActionLog !== undefined ? { onActionLog: options.onActionLog } : {}),
    });

    // 严格仅传 { url }，绝不传 partition（由宿主按绑定账号决定）。
    const payload = await this.requestJson("POST", "/v1/tabs", { url });
    this.endpointVerified = true;

    const rawTab = isRecord(payload) && isRecord(payload["tab"]) ? payload["tab"] : payload;
    const page = toBridgeInspectablePage(rawTab, this.wsBaseUrl);
    if (this.scoped) {
      const previous = this.threadState.boundPrimaryTabId;
      if (!page || (previous === undefined && !page.boundPrimary)) {
        throw new DesktopBridgeError(
          DESKTOP_BRIDGE_ERROR_CODES.bridgeUnavailable,
          "宿主未返回有效的新页面绑定。",
        );
      }
      if (
        this.threadState.missingPrimaryTab ||
        (page.boundPrimary && previous !== undefined && previous !== page.targetId)
      ) {
        throw new DesktopBridgeError(
          DESKTOP_BRIDGE_ERROR_CODES.boundPrimaryTabClosed,
          "创建页面不能替换原任务页面。",
        );
      }
    }
    if (page !== undefined) {
      this.threadState.revokedTabIds.delete(page.targetId);
      if (page.boundPrimary === true) {
        this.threadState.boundPrimaryTabId = page.targetId;
        this.threadState.missingPrimaryTab = false;
      }
      return page;
    }

    const matchedPage = (await this.listNativePages()).find((candidate) => candidate.url === url);
    if (matchedPage !== undefined) {
      return matchedPage;
    }

    throw new DesktopBridgeError(
      DESKTOP_BRIDGE_ERROR_CODES.bridgeUnavailable,
      `Desktop Browser Bridge POST /v1/tabs did not return a valid tab for ${url}.`,
    );
  }

  async navigateNativePage(
    targetId: string,
    url: string,
    options: BrowserActionPolicyOptions = {},
  ): Promise<BrowserInspectablePage> {
    assertBrowserActionPreflight({
      action: "navigate",
      target: url,
      url,
      security: options.security ?? this.config.security,
      ...(options.approval !== undefined ? { approval: options.approval } : {}),
      ...(options.approveAction !== undefined ? { approveAction: options.approveAction } : {}),
      ...(options.onActionLog !== undefined ? { onActionLog: options.onActionLog } : {}),
    });

    const payload = await this.requestJson(
      "POST",
      `/v1/tabs/${encodeURIComponent(targetId)}/navigate`,
      { url },
      targetId,
    );
    const rawTab = isRecord(payload) && isRecord(payload["tab"]) ? payload["tab"] : payload;
    const page = toBridgeInspectablePage(rawTab, this.wsBaseUrl);
    if (this.scoped && page?.targetId !== targetId) {
      throw new DesktopBridgeError(
        DESKTOP_BRIDGE_ERROR_CODES.bridgeUnavailable,
        "宿主未返回与导航目标一致的页面。",
      );
    }
    if (page !== undefined) {
      return page;
    }

    const refreshed = (await this.listNativePages()).find(
      (candidate) => candidate.targetId === targetId,
    );
    if (refreshed !== undefined) {
      return refreshed;
    }

    return {
      targetId,
      type: "page",
      url,
      title: "",
      webSocketDebuggerUrl: `${this.wsBaseUrl}/v1/tabs/${encodeURIComponent(targetId)}/cdp`,
    };
  }

  async closeNativePage(targetId: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/tabs/${encodeURIComponent(targetId)}`,
      undefined,
      targetId,
    );
    if (this.threadState.boundPrimaryTabId === targetId) {
      this.threadState.missingPrimaryTab = true;
    }
  }

  async connectNativePage(
    pageOrTargetId: string | BrowserInspectablePage,
    options: NativeBrowserRuntimeConnectOptions = {},
  ): Promise<NativeCdpController> {
    const targetId = typeof pageOrTargetId === "string" ? pageOrTargetId : pageOrTargetId.targetId;
    if (typeof pageOrTargetId === "string") {
      const pages = await this.listNativePages();
      const matched = pages.find((candidate) => candidate.targetId === targetId);
      if (matched === undefined) {
        if (this.threadState.revokedTabIds.has(targetId)) {
          throw new DesktopBridgeError(
            DESKTOP_BRIDGE_ERROR_CODES.tabRevoked,
            `用户已接管或撤销页签授权 (${targetId})，自动化操作已中断。`,
            { tabId: targetId },
          );
        }
        throw new DesktopBridgeError(
          DESKTOP_BRIDGE_ERROR_CODES.tabNotFound,
          `Desktop Browser Bridge authorized tab "${targetId}" was not found.`,
          { tabId: targetId },
        );
      }
    }

    const effectiveSignal = options.signal ?? this.signal;
    const wsUrl = `${this.wsBaseUrl}/v1/tabs/${encodeURIComponent(targetId)}/cdp`;
    const headers = this.buildAuthHeaders();
    const transport = this.createWebSocketImpl(wsUrl, headers, {
      ...(effectiveSignal !== undefined ? { signal: effectiveSignal } : {}),
      tabId: targetId,
    });

    try {
      return await NativeCdpController.connect({
        transport,
        tabId: targetId,
        ...(effectiveSignal !== undefined ? { signal: effectiveSignal } : {}),
        onTerminalError: (error) => {
          if (isDesktopBridgeError(error) && error.code === DESKTOP_BRIDGE_ERROR_CODES.tabRevoked) {
            this.recordTabRevoked(targetId);
          }
        },
        ...(options.commandTimeoutMs !== undefined
          ? { commandTimeoutMs: options.commandTimeoutMs }
          : {}),
        ...(options.connectTimeoutMs !== undefined
          ? { connectTimeoutMs: options.connectTimeoutMs }
          : {}),
        ...(options.allowUnsafeRuntimeEnableForDiagnostics !== undefined
          ? {
              allowUnsafeRuntimeEnableForDiagnostics:
                options.allowUnsafeRuntimeEnableForDiagnostics,
            }
          : {}),
        security: options.security ?? this.config.security,
        ...(options.onActionLog !== undefined ? { onActionLog: options.onActionLog } : {}),
      });
    } catch (error) {
      if (isDesktopBridgeError(error) && error.code === DESKTOP_BRIDGE_ERROR_CODES.tabRevoked) {
        this.recordTabRevoked(targetId);
      }
      throw error;
    }
  }

  async getNativePageWindowState(_targetId: string): Promise<NativeCdpWindowState> {
    // Desktop 模式下绝不探测 /json/version 与浏览器级 WebSocket，默认不抢焦点。
    return "unknown";
  }

  usesPersistentProfile(): boolean {
    return true;
  }

  prefersExistingContext(): boolean {
    return true;
  }

  allowsNewContext(): boolean {
    return false;
  }

  shouldRestoreSessionSnapshot(): boolean {
    return false;
  }

  private buildAuthHeaders(hasJsonBody = false): Record<string, string> {
    return {
      Authorization: `Bearer ${this.authToken}`,
      "X-Roll-Thread-Id": this.threadId,
      ...(this.turnId !== undefined ? { "X-Roll-Turn-Id": this.turnId } : {}),
      ...(hasJsonBody ? { "Content-Type": "application/json" } : {}),
    };
  }

  private async sendRequest(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: Readonly<Record<string, unknown>>,
    tabId?: string,
  ): Promise<Response> {
    const hasBody = body !== undefined;
    const url = buildBridgeHttpUrl(this.baseUrl, path);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: this.buildAuthHeaders(hasBody),
        redirect: "error",
        ...(hasBody ? { body: JSON.stringify(body) } : {}),
        signal: combineSignals(this.signal, this.requestTimeoutMs),
      });
    } catch (error) {
      this.signal?.throwIfAborted();
      if (this.scoped) {
        throw new DesktopBridgeError(
          DESKTOP_BRIDGE_ERROR_CODES.bridgeUnavailable,
          "Desktop Browser Bridge request failed.",
        );
      }
      throw new DesktopBridgeError(
        DESKTOP_BRIDGE_ERROR_CODES.bridgeUnavailable,
        `Desktop Browser Bridge ${method} ${path} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        {
          ...(tabId !== undefined ? { tabId } : {}),
          cause: error,
        },
      );
    }

    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      const bridgeError = createDesktopBridgeHttpError({
        redactHostErrors: this.scoped,
        statusCode: response.status,
        statusText: response.statusText,
        bodyText,
        path,
        ...(tabId !== undefined ? { tabId } : {}),
      });
      if (bridgeError.code === DESKTOP_BRIDGE_ERROR_CODES.tabRevoked) {
        this.recordTabRevoked(bridgeError.tabId ?? tabId);
      }
      throw bridgeError;
    }

    return response;
  }

  private async requestJson(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: Readonly<Record<string, unknown>>,
    tabId?: string,
  ): Promise<unknown> {
    const response = await this.sendRequest(method, path, body, tabId);
    if (response.status === 204) {
      return undefined;
    }
    const text = await response.text().catch(() => "");
    if (text.trim().length === 0) {
      return undefined;
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  }

  private async requestVoid(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: Readonly<Record<string, unknown>>,
    tabId?: string,
  ): Promise<void> {
    await this.sendRequest(method, path, body, tabId);
  }
}

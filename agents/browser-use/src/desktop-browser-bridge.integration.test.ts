import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, it } from "node:test";
import {
  BrowserRuntimeConfigSchema,
  DesktopBridgeAdapter,
  DESKTOP_BRIDGE_ERROR_CODES,
} from "@roll-agent/browser";
import {
  StructuredToolError,
  defineTool,
  type AgentContext,
  type DesktopBrowserHostContext,
} from "@roll-agent/sdk";
import { z } from "zod";
import { resetDesktopBrowserSessionsForTests } from "./desktop-browser-session.ts";
import { browserElementRefStore } from "./element-ref-store.ts";
import { getRuntime, setRuntimeStateForTests } from "./runtime-holder.ts";
import { BrowserInstancePool } from "./browser-instance-pool.ts";
import { withBrowserInstanceInput } from "./tools/browser-instance-input.ts";
import { browserWorkflowList } from "./tools/browser-workflows.ts";
import { browserStatus } from "./tools/browser-status.ts";
import { browserStop } from "./tools/browser-stop.ts";
import { listPages } from "./tools/list-pages.ts";
import { browserSnapshot } from "./tools/browser-snapshot.ts";
import { clickRef } from "./tools/click-ref.ts";
import { navigateActiveTab } from "./tools/navigate-active-tab.ts";
import { openPlatform } from "./tools/open-platform.ts";
import { attachBrowserSession } from "./tools/attach-browser-session.ts";
import { yupaoReadMessages } from "./tools/yupao-read-messages.ts";
import { yupaoSendReply } from "./tools/yupao-send-reply.ts";
import { zhipinDiagnoseBrowserState } from "./tools/zhipin-diagnose-browser-state.ts";
import { zhipinReadMessages } from "./tools/zhipin-read-messages.ts";
import { zhipinOpenChatPage } from "./tools/zhipin-open-chat-page.ts";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

interface MockTabState {
  tabId: string;
  url: string;
  title: string;
  boundPrimary?: boolean;
  active?: boolean;
  candidates?: ReadonlyArray<{
    readonly conversationId: string;
    readonly candidateId: string;
    readonly name: string;
    readonly position: string;
    readonly hasUnread: boolean;
    readonly unreadCount: number;
    readonly lastMessageTime: string;
    readonly messagePreview: string;
  }>;
  buttonName?: string;
}

interface RecordedBridgeHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization?: string;
  readonly threadId?: string;
  readonly turnId?: string;
  readonly body?: unknown;
}

interface RecordedBridgeCdpCommand {
  readonly tabId: string;
  readonly threadId?: string;
  readonly turnId?: string;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

function encodeServerWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeTextFrame(text: string): Buffer {
  return encodeServerWsFrame(0x1, Buffer.from(text, "utf8"));
}

function attachWsReader(socket: Socket, onMessage: (text: string) => void): void {
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const byte0 = buffer[0] ?? 0;
      const byte1 = buffer[1] ?? 0;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let len = byte1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        len = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + len) return;
      const mask = masked ? buffer.subarray(offset, offset + 4) : undefined;
      offset += maskLen;
      const raw = buffer.subarray(offset, offset + len);
      buffer = buffer.subarray(offset + len);
      const decoded = Buffer.alloc(raw.length);
      for (let i = 0; i < raw.length; i += 1) {
        decoded[i] = mask ? (raw[i] ?? 0) ^ (mask[i % 4] ?? 0) : (raw[i] ?? 0);
      }
      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        socket.write(encodeServerWsFrame(0xa, decoded));
        continue;
      }
      if (opcode === 0x1) {
        onMessage(decoded.toString("utf8"));
      }
    }
  });
}

class LocalMockDesktopBrowserBridge {
  readonly httpRequests: RecordedBridgeHttpRequest[] = [];
  readonly cdpCommands: RecordedBridgeCdpCommand[] = [];
  readonly allHostTabs = new Map<string, MockTabState>();
  readonly authorizedTabIdsByThread = new Map<string, string[]>();
  readonly boundPrimaryTabIdByThread = new Map<string, string>();
  readonly tabsExtrasByThread = new Map<string, Record<string, unknown>>();
  readonly revokedTabIdsByThread = new Map<string, Set<string>>();
  readonly sockets = new Set<Socket>();
  private readonly grants = new Map<string, { threadId: string; turnId: string; grant: object }>();
  onCdpCommand?:
    | ((
        cmd: RecordedBridgeCdpCommand & { readonly id: number },
        socket: Socket,
      ) => Record<string, unknown> | "handled" | undefined)
    | undefined;

  private server: Server | undefined;
  private bridgeUrl = "";

  turn(threadId: string, turnId: string) {
    return (
      { name: tool }: { name: string },
      options: {
        browserInstance?: string;
        bindingId?: string;
        pageId?: string;
        phase?: string;
        signal?: AbortSignal;
      } = {},
    ): AgentContext => {
      const { browserInstance, pageId, phase, signal } = options;
      const instanceId = browserInstance ?? threadId;
      const common = { tool, scopeId: "host" };
      const grant =
        tool === "browser_status"
          ? {
              ...common,
              kind: "status",
              instances: [
                {
                  id: instanceId,
                  availableTabsCount: this.getThreadAuthorizedTabs(threadId).length,
                },
              ],
            }
          : tool === "browser_workflow_list"
            ? { ...common, kind: "global" }
            : {
                ...common,
                kind: "instance",
                instanceId,
                browserInstance,
                pageId,
                phase,
                resourceId: `partition-${instanceId}`,
                bindingId: options.bindingId ?? `task-${instanceId}`,
                ...(tool.startsWith("zhipin_") || tool === "open_platform"
                  ? { platform: "zhipin" }
                  : {}),
              };
      const authToken = `roll-call-v1.test-${this.grants.size}`;
      this.grants.set(`Bearer ${authToken}`, { threadId, turnId, grant });
      return createDesktopCtx({ bridgeUrl: this.url, authToken, threadId, turnId }, signal);
    };
  }

  get url(): string {
    return this.bridgeUrl;
  }

  registerHostTab(tab: MockTabState): void {
    this.allHostTabs.set(tab.tabId, tab);
  }

  authorizeThreadTabs(
    threadId: string,
    tabIds: readonly string[],
    boundPrimaryTabId?: string,
  ): void {
    this.authorizedTabIdsByThread.set(threadId, [...tabIds]);
    if (boundPrimaryTabId !== undefined) {
      this.boundPrimaryTabIdByThread.set(threadId, boundPrimaryTabId);
    }
  }

  revokeTabForThread(threadId: string, tabId: string): void {
    const current = this.authorizedTabIdsByThread.get(threadId) ?? [];
    this.authorizedTabIdsByThread.set(
      threadId,
      current.filter((id) => id !== tabId),
    );
    const revoked = this.revokedTabIdsByThread.get(threadId) ?? new Set<string>();
    revoked.add(tabId);
    this.revokedTabIdsByThread.set(threadId, revoked);
  }

  closeHostTab(tabId: string): void {
    this.allHostTabs.delete(tabId);
    for (const [threadId, tabIds] of this.authorizedTabIdsByThread.entries()) {
      this.authorizedTabIdsByThread.set(
        threadId,
        tabIds.filter((id) => id !== tabId),
      );
    }
  }

  async start(): Promise<void> {
    const server = createServer((req, res) => {
      this.handleHttp(req, res).catch(() => {});
    });
    server.on("upgrade", (req, socket) => {
      this.handleUpgrade(req, socket as Socket);
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, "127.0.0.1");
    });
    const port = (server.address() as AddressInfo).port;
    this.bridgeUrl = `http://127.0.0.1:${String(port)}`;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    const server = this.server;
    this.server = undefined;
    if (server?.listening) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private async readBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
    }
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    return raw.length > 0 ? (JSON.parse(raw) as unknown) : undefined;
  }

  private getThreadAuthorizedTabs(threadId: string): MockTabState[] {
    const allowedIds = this.authorizedTabIdsByThread.get(threadId) ?? [];
    const boundPrimaryId = this.boundPrimaryTabIdByThread.get(threadId);
    const result: MockTabState[] = [];
    for (const tabId of allowedIds) {
      const tab = this.allHostTabs.get(tabId);
      if (!tab) continue;
      result.push({
        ...tab,
        ...(boundPrimaryId !== undefined ? { boundPrimary: tab.tabId === boundPrimaryId } : {}),
      });
    }
    return result;
  }

  private async handleHttp(
    req: IncomingMessage,
    res: import("node:http").ServerResponse,
  ): Promise<void> {
    const method = req.method ?? "GET";
    const path = req.url ?? "/";
    const authorization =
      typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const threadId =
      typeof req.headers["x-roll-thread-id"] === "string"
        ? req.headers["x-roll-thread-id"]
        : undefined;
    const turnId =
      typeof req.headers["x-roll-turn-id"] === "string" ? req.headers["x-roll-turn-id"] : undefined;
    const body = method === "POST" ? await this.readBody(req) : undefined;

    this.httpRequests.push({
      method,
      path,
      ...(authorization !== undefined ? { authorization } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
      ...(body !== undefined ? { body } : {}),
    });

    const ticket = this.grants.get(authorization ?? "");
    if (!ticket || !threadId || ticket.threadId !== threadId || ticket.turnId !== turnId) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "UNAUTHORIZED", message: "Unauthorized bridge request" }));
      return;
    }

    if (method === "GET" && path === "/v1/browser-calls/current") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(ticket.grant));
      return;
    }

    const revoked = this.revokedTabIdsByThread.get(threadId) ?? new Set<string>();

    if (method === "GET" && path === "/v1/tabs") {
      const tabs = this.getThreadAuthorizedTabs(threadId);
      const extras = this.tabsExtrasByThread.get(threadId) ?? {};
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          tabs: tabs.map((tab) => ({
            tabId: tab.tabId,
            url: tab.url,
            title: tab.title,
            ...(tab.boundPrimary !== undefined ? { boundPrimary: tab.boundPrimary } : {}),
            ...(tab.active !== undefined ? { active: tab.active } : {}),
          })),
          ...(revoked.size > 0 ? { revokedTabIds: [...revoked] } : {}),
          ...extras,
        }),
      );
      return;
    }

    if (method === "POST" && path === "/v1/tabs") {
      const payload = (body ?? {}) as Record<string, unknown>;
      assert.equal(
        Object.hasOwn(payload, "partition"),
        false,
        "POST /v1/tabs must never pass partition",
      );
      const url = typeof payload["url"] === "string" ? payload["url"] : "about:blank";
      const newTabId = `tab-opened-${String(this.allHostTabs.size + 1)}`;
      const boundPrimary = !this.boundPrimaryTabIdByThread.has(threadId);
      if (boundPrimary) this.boundPrimaryTabIdByThread.set(threadId, newTabId);
      const created: MockTabState = {
        boundPrimary,
        tabId: newTabId,
        url,
        title: `Opened ${url}`,
        active: false,
      };
      this.allHostTabs.set(newTabId, created);
      const currentIds = this.authorizedTabIdsByThread.get(threadId) ?? [];
      this.authorizedTabIdsByThread.set(threadId, [...currentIds, newTabId]);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tab: created }));
      return;
    }

    const activateMatch = /^\/v1\/tabs\/([^/]+)\/activate$/.exec(path);
    if (method === "POST" && activateMatch?.[1]) {
      const tabId = decodeURIComponent(activateMatch[1]);
      if (revoked.has(tabId)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "TAB_REVOKED", message: "Tab revoked", tabId }));
        return;
      }
      const allowed = this.authorizedTabIdsByThread.get(threadId) ?? [];
      if (!allowed.includes(tabId) || !this.allHostTabs.has(tabId)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "TAB_NOT_FOUND", message: "Tab not authorized", tabId }));
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    const navigateMatch = /^\/v1\/tabs\/([^/]+)\/navigate$/.exec(path);
    if (method === "POST" && navigateMatch?.[1]) {
      const tabId = decodeURIComponent(navigateMatch[1]);
      if (revoked.has(tabId)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "TAB_REVOKED", message: "Tab revoked", tabId }));
        return;
      }
      const allowed = this.authorizedTabIdsByThread.get(threadId) ?? [];
      const tab = allowed.includes(tabId) ? this.allHostTabs.get(tabId) : undefined;
      if (!tab) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "TAB_NOT_FOUND", message: "Tab not authorized", tabId }));
        return;
      }
      const payload = (body ?? {}) as Record<string, unknown>;
      if (typeof payload["url"] === "string") {
        tab.url = payload["url"];
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tab }));
      return;
    }

    const deleteMatch = /^\/v1\/tabs\/([^/]+)$/.exec(path);
    if (method === "DELETE" && deleteMatch?.[1]) {
      const tabId = decodeURIComponent(deleteMatch[1]);
      this.closeHostTab(tabId);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "NOT_FOUND", message: `Unexpected path ${path}` }));
  }

  private handleUpgrade(req: IncomingMessage, socket: Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));

    const match = /^\/v1\/tabs\/([^/]+)\/cdp$/.exec(req.url ?? "");
    const authorization =
      typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const threadId =
      typeof req.headers["x-roll-thread-id"] === "string"
        ? req.headers["x-roll-thread-id"]
        : undefined;
    const turnId =
      typeof req.headers["x-roll-turn-id"] === "string" ? req.headers["x-roll-turn-id"] : undefined;

    const ticket = this.grants.get(authorization ?? "");
    if (
      !match?.[1] ||
      !threadId ||
      !ticket ||
      ticket.threadId !== threadId ||
      ticket.turnId !== turnId
    ) {
      const body = JSON.stringify({ code: "UNAUTHORIZED", message: "Unauthorized WS" });
      socket.write(
        `HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\nConnection: close\r\n\r\n${body}`,
      );
      socket.destroy();
      return;
    }

    const tabId = decodeURIComponent(match[1]);
    const revoked = this.revokedTabIdsByThread.get(threadId);
    if (revoked?.has(tabId)) {
      const body = JSON.stringify({ code: "TAB_REVOKED", message: "User took over tab", tabId });
      socket.write(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\nConnection: close\r\n\r\n${body}`,
      );
      socket.destroy();
      return;
    }

    const allowed = this.authorizedTabIdsByThread.get(threadId) ?? [];
    if (!allowed.includes(tabId) || !this.allHostTabs.has(tabId)) {
      const body = JSON.stringify({ code: "TAB_NOT_FOUND", message: "Tab not authorized", tabId });
      socket.write(
        `HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\nConnection: close\r\n\r\n${body}`,
      );
      socket.destroy();
      return;
    }

    const wsKey = req.headers["sec-websocket-key"];
    if (typeof wsKey !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(`${wsKey}${WS_MAGIC_GUID}`).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    attachWsReader(socket, (raw) => {
      const message = JSON.parse(raw) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
      };
      const record: RecordedBridgeCdpCommand = {
        tabId,
        ...(threadId !== undefined ? { threadId } : {}),
        ...(turnId !== undefined ? { turnId } : {}),
        method: message.method,
        ...(message.params !== undefined ? { params: message.params } : {}),
      };
      this.cdpCommands.push(record);

      const overrideResult = this.onCdpCommand?.({ ...record, id: message.id }, socket);
      if (overrideResult === "handled") {
        return;
      }
      if (overrideResult !== undefined) {
        socket.write(encodeTextFrame(JSON.stringify({ id: message.id, result: overrideResult })));
        return;
      }

      const tab = this.allHostTabs.get(tabId);
      const response = this.evaluateDefaultCdp(tab, message.method, message.params ?? {});
      socket.write(encodeTextFrame(JSON.stringify({ id: message.id, result: response })));
    });
  }

  private evaluateDefaultCdp(
    tab: MockTabState | undefined,
    method: string,
    params: Record<string, unknown>,
  ): Record<string, unknown> {
    if (method === "Page.getFrameTree") {
      return {
        frameTree: {
          frame: {
            id: "frame-main",
            loaderId: `loader-${tab?.tabId ?? "default"}`,
            url: tab?.url ?? "about:blank",
          },
          childFrames: [],
        },
      };
    }

    if (method === "DOM.getDocument") {
      return {
        root: {
          nodeId: 1,
          backendNodeId: 1,
          nodeType: 9,
          nodeName: "#document",
          documentURL: tab?.url ?? "about:blank",
        },
      };
    }

    if (method === "DOM.querySelectorAll") {
      return { nodeIds: [] };
    }

    if (method === "Accessibility.getFullAXTree") {
      return {
        nodes: [
          {
            nodeId: "ax-root",
            role: { type: "role", value: "RootWebArea" },
            name: { type: "computedString", value: tab?.title ?? "Page" },
            childIds: ["ax-btn-1"],
          },
          {
            nodeId: "ax-btn-1",
            role: { type: "role", value: "button" },
            name: { type: "computedString", value: tab?.buttonName ?? "Submit" },
            backendDOMNodeId: 101,
            childIds: [],
          },
        ],
      };
    }

    if (method === "DOM.resolveNode") {
      return { object: { objectId: "obj-btn-1" } };
    }

    if (method === "DOM.getBoxModel") {
      return {
        model: {
          content: [100, 100, 180, 100, 180, 140, 100, 140],
        },
      };
    }

    if (method === "Runtime.callFunctionOn") {
      return {
        result: {
          type: "object",
          value: {
            found: true,
            x: 140,
            y: 120,
            width: 80,
            height: 40,
            visible: true,
          },
        },
      };
    }

    if (method === "Runtime.evaluate") {
      const expr = String(params["expression"] ?? "");
      const value = this.evaluateMockExpression(tab, expr);
      return {
        result: {
          type: typeof value,
          value,
        },
      };
    }

    return {};
  }

  private evaluateMockExpression(tab: MockTabState | undefined, expr: string): unknown {
    if (!tab) return null;
    if (expr === "location.href") return tab.url;
    if (expr === "document.title") return tab.title;

    // navigate_active_tab readyState 检查
    if (expr.includes("readyState: document.readyState")) {
      return { url: tab.url, title: tab.title, readyState: "complete" };
    }

    // readBrowserDocumentIdentity
    if (expr.includes("documentIdentity") || expr.includes("__rollDocumentId")) {
      return `doc:${tab.tabId}:${tab.url}`;
    }

    // zhipin_open_chat_page: isChatSurfaceOpen / waitForChatSurface
    if (expr.includes('location.href.includes("/web/chat/index")')) {
      return tab.url.includes("/web/chat/index");
    }

    // zhipin_read_messages: waitForSelector
    if (expr.includes("document.querySelector(") && expr.includes("!== null")) {
      return tab.url.includes("/web/chat/index");
    }

    // zhipin_open_chat_page: clickSidebarSection
    if (expr.includes('["沟通","消息"]') && expr.includes("getBoundingClientRect")) {
      tab.url = "https://www.zhipin.com/web/chat/index";
      return { found: true, x: 40, y: 180 };
    }

    // zhipin_read_messages: readChatCandidates
    if (expr.includes("messagePreview") && expr.includes("unreadCount")) {
      return (tab.candidates ?? []).map((item, index) => ({ ...item, index }));
    }

    // zhipin_read_messages / dynamic-list-scroller
    if (expr.includes("containerFound") && expr.includes("scrollTop")) {
      return {
        containerFound: true,
        containerLabel: "chat-list",
        scrollTop: 0,
        scrollHeight: 200,
        clientHeight: 200,
        itemCount: tab.candidates?.length ?? 0,
        atStart: true,
        atEnd: true,
      };
    }

    // browser-observation DOM hints / enrichment
    if (expr.includes("domActionable") || expr.includes("candidates")) {
      return [];
    }

    return null;
  }
}

function createDesktopCtx(
  desktopBrowser: DesktopBrowserHostContext,
  signal?: AbortSignal,
): AgentContext {
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    llm: {
      generateText: async () => "",
    },
    ...(signal !== undefined ? { signal } : {}),
    hostContext: Object.freeze({
      desktopBrowser: Object.freeze({ ...desktopBrowser }),
    }),
  };
}

describe("Desktop Browser Bridge integration (a/c/d/e)", () => {
  let bridge: LocalMockDesktopBrowserBridge | undefined;

  afterEach(async () => {
    try {
      if (bridge) {
        await bridge.stop();
        bridge = undefined;
      }
    } finally {
      resetDesktopBrowserSessionsForTests();
      browserElementRefStore.clear();
      setRuntimeStateForTests({});
    }
  });

  it("(a) reports Desktop bridge_status clearly without probing /json/version or external Chrome", async () => {
    bridge = new LocalMockDesktopBrowserBridge();
    bridge.registerHostTab({
      tabId: "tab-a",
      url: "https://example.com/app",
      title: "App",
      active: true,
    });
    bridge.authorizeThreadTabs("thread-status", ["tab-a"], "tab-a");
    await bridge.start();

    // 注入一个一旦被碰就会抛错的外部 pool，确保 Desktop 模式绝对不访问它
    let externalPoolTouched = false;
    let guardArmed = false;
    setRuntimeStateForTests({
      instancePool: {
        getBundle: () => {
          if (guardArmed) {
            externalPoolTouched = true;
            throw new Error("External BrowserInstancePool must not be touched in Desktop mode");
          }
          return undefined;
        },
        listBundles: () => {
          if (guardArmed) {
            externalPoolTouched = true;
            throw new Error("External BrowserInstancePool must not be touched in Desktop mode");
          }
          return [];
        },
      } as unknown as BrowserInstancePool,
    });
    guardArmed = true;

    const wrappedStatus = withBrowserInstanceInput(browserStatus, {
      startRuntime: false,
      serializePageOps: false,
    });
    const ctx = bridge.turn("thread-status", "turn-1");

    const status = (await wrappedStatus.execute({} as never, ctx(wrappedStatus))) as Awaited<
      ReturnType<typeof browserStatus.execute>
    >;

    assert.equal(externalPoolTouched, false);
    assert.equal(status.mode, "desktop-bridge");
    assert.equal(status.running, true);
    assert.equal(status.endpointReachable, true);
    assert.equal(status.availableTabsCount, 1);
    assert.equal(status.playwrightAttached, false);
    assert.equal(status.instances[0]?.cdp.versionReachable, false);
    assert.equal(status.instances[0]?.cdp.listReachable, true);
    const global = withBrowserInstanceInput({
      ...browserWorkflowList,
      execute: async () => ({ workflows: [] }),
    });
    assert.deepEqual(await global.execute({ url: "https://example.org" } as never, ctx(global)), {
      workflows: [],
    });
    assert.deepEqual(
      bridge.httpRequests.map((r) => r.path),
      ["/v1/browser-calls/current", "/v1/browser-calls/current"],
    );
    assert.equal(new Set(bridge.httpRequests.map((r) => r.authorization)).size, 2);
  });

  it("rejects host credentials without contacting the bridge", async () => {
    bridge = new LocalMockDesktopBrowserBridge();
    await bridge.start();
    const ctx = createDesktopCtx({
      bridgeUrl: bridge.url,
      authToken: "legacy-host",
      threadId: "t",
      turnId: "turn",
    });
    await assert.rejects(
      withBrowserInstanceInput(browserStatus).execute({} as never, ctx),
      StructuredToolError,
    );
    assert.equal(bridge.httpRequests.length, 0);
  });

  it("(c) enforces single-tab authorization isolation between same-URL tabs A and B", async () => {
    bridge = new LocalMockDesktopBrowserBridge();
    bridge.registerHostTab({
      tabId: "tab-a",
      url: "https://www.zhipin.com/web/chat/index",
      title: "BOSS Account A",
      active: false,
      buttonName: "Button A",
      candidates: [
        {
          conversationId: "conv-a",
          candidateId: "cand-a",
          name: "候选人甲",
          position: "前端",
          hasUnread: true,
          unreadCount: 1,
          lastMessageTime: "10:00",
          messagePreview: "你好A",
        },
      ],
    });
    bridge.registerHostTab({
      tabId: "tab-b",
      url: "https://www.zhipin.com/web/chat/index",
      title: "BOSS Account B",
      active: true,
      buttonName: "Button B",
      candidates: [
        {
          conversationId: "conv-b",
          candidateId: "cand-b",
          name: "候选人乙",
          position: "后端",
          hasUnread: true,
          unreadCount: 2,
          lastMessageTime: "10:01",
          messagePreview: "你好B",
        },
      ],
    });
    // 同网址 A/B 均存在于宿主，但当前对话仅获准 A
    bridge.authorizeThreadTabs("thread-single", ["tab-a"], "tab-a");
    await bridge.start();

    const wrappedList = withBrowserInstanceInput(listPages, { serializePageOps: false });
    const wrappedSnapshot = withBrowserInstanceInput(browserSnapshot);
    const wrappedRead = withBrowserInstanceInput(zhipinReadMessages);

    const ctx = bridge.turn("thread-single", "turn-single-1");

    const listed = (await wrappedList.execute({} as never, ctx(wrappedList))) as Awaited<
      ReturnType<typeof listPages.execute>
    >;
    assert.deepEqual(
      listed.pages.map((p) => p.pageId),
      ["tab-a"],
    );
    assert.equal(listed.pages[0]?.boundPrimary, true);

    const readResult = (await wrappedRead.execute(
      { onlyUnread: false, autoScroll: false, maxScrolls: 0, sortBy: "time" } as never,
      ctx(wrappedRead),
    )) as Awaited<ReturnType<typeof zhipinReadMessages.execute>>;
    assert.equal(readResult.success, true);
    assert.deepEqual(
      readResult.candidates.map((c) => c.name),
      ["候选人甲"],
    );

    // 显式试图访问未授权页签 B 必须被拒绝
    await assert.rejects(
      () =>
        wrappedSnapshot.execute(
          { pageId: "tab-b", interactiveOnly: true } as never,
          ctx(wrappedSnapshot, { pageId: "tab-b" }),
        ),
      (error) =>
        error instanceof StructuredToolError &&
        error.payload.code === DESKTOP_BRIDGE_ERROR_CODES.tabNotFound,
    );

    // 未授权的 tab-b 从头到尾收到 0 次 CDP 命令
    assert.equal(bridge.cdpCommands.filter((c) => c.tabId === "tab-b").length, 0);
  });

  it("resume-canvas probes only the authorized explicit page, not the bound primary", async () => {
    const host = new LocalMockDesktopBrowserBridge();
    bridge = host;
    await host.start();
    const threadId = "diagnose";
    const turnId = "turn";
    for (const tabId of ["A", "B"]) {
      host.registerHostTab({ tabId, title: "Boss", url: "https://www.zhipin.com/web/chat/index" });
    }
    host.authorizeThreadTabs(threadId, ["A", "B"], "A");
    host.onCdpCommand = ({ method }) =>
      method === "Runtime.evaluate"
        ? {
            result: {
              type: "object",
              value: {
                dialogVisible: true,
                iframeFound: true,
                iframeVisible: true,
                canvasReady: true,
              },
            },
          }
        : undefined;
    const tool = withBrowserInstanceInput(zhipinDiagnoseBrowserState, { serializePageOps: false });
    const ctx = host.turn(threadId, turnId)(tool, {
      browserInstance: "boss",
      pageId: "B",
      phase: "resume-canvas",
    });
    const input = tool.input.parse({
      browserInstance: "boss",
      phase: "resume-canvas",
      targetPageId: "B",
    });
    const result = (await tool.execute(input as never, ctx)) as Awaited<
      ReturnType<typeof zhipinDiagnoseBrowserState.execute>
    >;
    assert.equal(result.success, true);
    assert.equal(result.targetPage?.pageId, "B");
    assert.ok(host.cdpCommands.some((c) => c.method === "Runtime.evaluate"));
    assert.deepEqual([...new Set(host.cdpCommands.map((c) => c.tabId))], ["B"]);
  });

  it("reports an empty browser without creating a page for browser_snapshot", async () => {
    bridge = new LocalMockDesktopBrowserBridge();
    await bridge.start();
    const snapshot = withBrowserInstanceInput(browserSnapshot);
    const ctx = bridge.turn("empty", "turn")(snapshot);
    await assert.rejects(snapshot.execute({} as never, ctx), /当前没有可用页面/);
    assert.deepEqual(
      bridge.httpRequests.map(({ method, path }) => `${method} ${path}`),
      ["GET /v1/browser-calls/current", "GET /v1/tabs"],
    );
    assert.equal(bridge.cdpCommands.length, 0);
  });

  it("consumes one navigation approval when opening a new ordinary tab with fresh per-call grants", async () => {
    const host = new LocalMockDesktopBrowserBridge();
    bridge = host;
    await host.start();
    const tool = withBrowserInstanceInput(navigateActiveTab);
    const issue = host.turn("new-tab", "turn");
    const ctx = issue(tool);
    setRuntimeStateForTests({
      runtime: new DesktopBridgeAdapter({
        ...ctx.hostContext!.desktopBrowser!,
        security: BrowserRuntimeConfigSchema.parse({ security: { actionPolicy: "confirm" } })
          .security,
      }),
    });
    const url = "https://example.org/";
    let id: string | undefined;
    await assert.rejects(tool.execute({ url } as never, ctx), (error) => {
      assert.ok(error instanceof StructuredToolError);
      assert.equal(error.payload.code, "needs_confirmation");
      const request = error.payload.details?.["approvalRequest"];
      assert.ok(
        request && typeof request === "object" && "id" in request && typeof request.id === "string",
      );
      id = request.id;
      return true;
    });
    assert.ok(id);
    assert.deepEqual(
      host.httpRequests.map((r) => r.path),
      ["/v1/browser-calls/current"],
    );
    const result = (await tool.execute(
      { url, browserActionApproval: { id } } as never,
      issue(tool),
    )) as Awaited<ReturnType<typeof navigateActiveTab.execute>>;
    assert.equal(result.success, true);
    const posts = host.httpRequests.filter((r) => r.method === "POST");
    assert.deepEqual(
      posts.map((r) => [r.path, r.body]),
      [["/v1/tabs", { url }]],
    );
  });

  it("resumes the original scoped target across A → B → A and stops when it closes", async () => {
    const host = new LocalMockDesktopBrowserBridge();
    bridge = host;
    await host.start();
    const threadId = "same-thread";
    const snapshot = withBrowserInstanceInput(browserSnapshot);
    for (const tabId of ["A1", "A2", "B1", "B2"]) {
      host.registerHostTab({
        tabId,
        title: "Same title",
        url: "https://example.org/",
        active: tabId === "A1",
      });
    }
    const read = async (instanceId: string, turnId: string) => {
      const ctx = host.turn(threadId, turnId)(snapshot, { browserInstance: instanceId });
      return (await snapshot.execute(
        { browserInstance: instanceId, interactiveOnly: true } as never,
        ctx,
      )) as Awaited<ReturnType<typeof browserSnapshot.execute>>;
    };
    host.authorizeThreadTabs(threadId, ["A1", "A2"], "A1");
    assert.equal((await read("A", "turn1")).page.pageId, "A1");
    host.authorizeThreadTabs(threadId, ["B1", "B2"], "B2");
    assert.equal((await read("B", "turn2")).page.pageId, "B2");

    // Return no primary hint. A2 is now first and in the foreground, so only
    // restored per-instance state can select the original task page A1.
    host.boundPrimaryTabIdByThread.delete(threadId);
    host.authorizeThreadTabs(threadId, ["A2", "A1"]);
    for (const tab of host.allHostTabs.values()) tab.active = tab.tabId === "A2";
    assert.equal((await read("A", "turn3")).page.pageId, "A1");
    for (const [turnId, tabId] of [
      ["turn1", "A1"],
      ["turn2", "B2"],
      ["turn3", "A1"],
    ]) {
      const commands = host.cdpCommands.filter((c) => c.turnId === turnId);
      assert.deepEqual([...new Set(commands.map((c) => c.tabId))], [tabId]);
      assert.ok(commands.every((c) => c.threadId === threadId && c.method !== "Page.bringToFront"));
    }

    const beforeClose = host.cdpCommands.length;
    host.closeHostTab("A1");
    await assert.rejects(read("A", "turn4"), (error) => {
      assert.ok(error instanceof StructuredToolError);
      assert.equal(error.payload.code, DESKTOP_BRIDGE_ERROR_CODES.boundPrimaryTabClosed);
      return true;
    });
    assert.equal(host.cdpCommands.length, beforeClose);
    assert.ok(host.httpRequests.every((r) => r.method === "GET"));
  });

  it("(d) locks bound primary tab A across turns even when tab B is on chat page, and prompts re-selection when A closes", async () => {
    bridge = new LocalMockDesktopBrowserBridge();
    bridge.registerHostTab({
      tabId: "tab-a",
      url: "https://www.zhipin.com/web/chat/recommend",
      title: "BOSS 推荐牛人 A",
      active: false,
      candidates: [
        {
          conversationId: "conv-a",
          candidateId: "cand-a",
          name: "原页A候选人",
          position: "产品",
          hasUnread: true,
          unreadCount: 1,
          lastMessageTime: "11:00",
          messagePreview: "来自原页A",
        },
      ],
    });
    bridge.registerHostTab({
      tabId: "tab-b",
      url: "https://www.zhipin.com/web/chat/index",
      title: "BOSS 沟通页 B",
      active: true,
      candidates: [
        {
          conversationId: "conv-b",
          candidateId: "cand-b",
          name: "别页B候选人",
          position: "运营",
          hasUnread: true,
          unreadCount: 3,
          lastMessageTime: "11:02",
          messagePreview: "来自别页B",
        },
      ],
    });
    // 双授权：A 与 B 均获准，但任务绑定原页 A（A 在推荐页，仅 B 在沟通页）
    bridge.authorizeThreadTabs("thread-dual", ["tab-a", "tab-b"], "tab-a");
    await bridge.start();

    const wrappedRead = withBrowserInstanceInput(zhipinReadMessages);
    const wrappedOpenChat = withBrowserInstanceInput(zhipinOpenChatPage);
    const wrappedSnapshot = withBrowserInstanceInput(browserSnapshot);
    const wrappedNavigate = withBrowserInstanceInput(navigateActiveTab);
    const wrappedOpenPlatform = withBrowserInstanceInput(openPlatform);

    const turn1Ctx = bridge.turn("thread-dual", "turn-1");

    // 1) 调用 zhipin_read_messages：绝不静默切到 B 误读 B，明确提示原页 A 不在沟通页
    await assert.rejects(
      () =>
        wrappedRead.execute(
          { onlyUnread: false, autoScroll: false, maxScrolls: 0, sortBy: "time" } as never,
          turn1Ctx(wrappedRead),
        ),
      (error: unknown) => {
        assert.ok(error instanceof StructuredToolError);
        assert.equal(error.payload.code, "bound_primary_not_on_chat_page");
        return true;
      },
    );
    assert.equal(
      bridge.cdpCommands.filter((c) => c.tabId === "tab-b").length,
      0,
      "must never send any CDP command to tab-b",
    );

    // 2) 调用 zhipin_open_chat_page：严格在原页 A 操作，绝不切到 B
    const openChatRes = (await wrappedOpenChat.execute(
      {} as never,
      turn1Ctx(wrappedOpenChat),
    )) as Awaited<ReturnType<typeof zhipinOpenChatPage.execute>>;
    assert.equal(openChatRes.success, true);
    assert.equal(openChatRes.page?.pageId, "tab-a");
    assert.equal(bridge.cdpCommands.filter((c) => c.tabId === "tab-b").length, 0);

    // 3) 跨轮次关闭原页 A（宿主仅剩处于沟通页的 B 且 boundPrimary=false）
    bridge.closeHostTab("tab-a");
    const turn2Ctx = bridge.turn("thread-dual", "turn-2");

    for (const invoke of [
      () =>
        wrappedRead.execute(
          { onlyUnread: false, autoScroll: false, maxScrolls: 0, sortBy: "time" } as never,
          turn2Ctx(wrappedRead),
        ),
      () => wrappedSnapshot.execute({ interactiveOnly: true } as never, turn2Ctx(wrappedSnapshot)),
      () =>
        wrappedNavigate.execute({ url: "https://example.com" } as never, turn2Ctx(wrappedNavigate)),
      () =>
        wrappedOpenPlatform.execute({ platform: "zhipin" } as never, turn2Ctx(wrappedOpenPlatform)),
    ]) {
      await assert.rejects(invoke, (error: unknown) => {
        assert.ok(error instanceof StructuredToolError);
        assert.equal(error.payload.code, DESKTOP_BRIDGE_ERROR_CODES.boundPrimaryTabClosed);
        return true;
      });
    }

    // 整个过程中 tab-b 依然 0 次 CDP 命令、0 次 activate
    assert.equal(bridge.cdpCommands.filter((c) => c.tabId === "tab-b").length, 0);
    assert.equal(bridge.httpRequests.filter((r) => r.path.includes("/activate")).length, 0);
  });

  it("(e) interrupts queued click_ref on TAB_REVOKED with zero mouse events, propagates DEBUGGER_DETACHED_BY_USER, blocks background focus stealing & yupao external fallback, and isolates concurrent threads + abort", async () => {
    bridge = new LocalMockDesktopBrowserBridge();
    bridge.registerHostTab({
      tabId: "tab-q",
      url: "https://example.com/form",
      title: "Form Page",
      active: false,
      buttonName: "Confirm",
    });
    bridge.registerHostTab({
      tabId: "tab-c1",
      url: "https://example.com/c1",
      title: "Thread 1 Page",
      active: false,
      buttonName: "Btn C1",
    });
    bridge.registerHostTab({
      tabId: "tab-c2",
      url: "https://example.com/c2",
      title: "Thread 2 Page",
      active: false,
      buttonName: "Btn C2",
    });
    bridge.authorizeThreadTabs("thread-queue", ["tab-q"], "tab-q");
    bridge.authorizeThreadTabs("thread-c1", ["tab-c1"], "tab-c1");
    bridge.authorizeThreadTabs("thread-c2", ["tab-c2"], "tab-c2");
    await bridge.start();

    const wrappedSnapshot = withBrowserInstanceInput(browserSnapshot);
    const wrappedClick = withBrowserInstanceInput(clickRef);
    const wrappedYupaoRead = withBrowserInstanceInput(yupaoReadMessages);
    const wrappedYupaoSend = withBrowserInstanceInput(yupaoSendReply);
    const wrappedAttach = withBrowserInstanceInput(attachBrowserSession, {
      serializePageOps: false,
    });

    const queueCtx = bridge.turn("thread-queue", "turn-q1");

    // 先在 tab-q 获取 @e1 快照（同时验证后台不抢焦点：0 次 bringToFront / activate / /json/version）
    const snap = (await wrappedSnapshot.execute(
      { pageId: "tab-q", interactiveOnly: true } as never,
      queueCtx(wrappedSnapshot, { pageId: "tab-q" }),
    )) as Awaited<ReturnType<typeof browserSnapshot.execute>>;
    assert.equal(snap.snapshot.refs[0]?.ref, "@e1");
    assert.equal(
      bridge.cdpCommands.some((c) => c.method === "Page.bringToFront"),
      false,
    );
    assert.equal(
      bridge.httpRequests.some(
        (r) => r.path.includes("/activate") || r.path.includes("/json/version"),
      ),
      false,
    );

    // 1) 模拟操作 1 持锁期间用户接管撤销 tab-q，排队中的 click_ref 拿到锁后二次校验立即以 TAB_REVOKED 中断且 0 次点击
    let releaseFirstOp!: () => void;
    let firstOpStarted!: () => void;
    const firstOpStartedPromise = new Promise<void>((resolve) => {
      firstOpStarted = resolve;
    });
    const slowLockedTool = withBrowserInstanceInput(
      defineTool({
        name: "test_slow_op",
        description: "slow op holding thread lock",
        input: z.object({ pageId: z.string() }),
        output: z.object({ ok: z.boolean() }),
        execute: async (input) => {
          firstOpStarted();
          await new Promise<void>((resolve) => {
            releaseFirstOp = resolve;
          });
          // 模拟操作 1 在恢复后尝试连接已被接管的页签 -> 收到 TAB_REVOKED
          await getRuntime().connectNativePage(input.pageId);
          return { ok: true };
        },
      }),
    );

    const op1Promise = slowLockedTool.execute(
      { pageId: "tab-q" } as never,
      queueCtx(slowLockedTool, { pageId: "tab-q" }),
    );
    await firstOpStartedPromise;

    // 排队中的下一次点击（此时 op1 持锁中，click_ref 进入等待队列）
    const queuedClickPromise = wrappedClick.execute(
      { ref: "@e1", pageId: "tab-q", snapshotId: snap.snapshot.snapshotId } as never,
      queueCtx(wrappedClick, { pageId: "tab-q" }),
    );

    // 排队同时再入队一个带 AbortController 的请求验证取消联动
    const abortController = new AbortController();
    const cancelledCtx = bridge.turn("thread-queue", "turn-q2")(wrappedClick, {
      pageId: "tab-q",
      signal: abortController.signal,
    });
    const queuedCancelledPromise = wrappedClick.execute(
      { ref: "@e1", pageId: "tab-q", snapshotId: snap.snapshot.snapshotId } as never,
      cancelledCtx,
    );
    // Wait for admission after /current so cancellation exercises the lock queue.
    const deadline = performance.now() + 2_000;
    while (!getEventListeners(abortController.signal, "abort").length) {
      assert.ok(performance.now() < deadline, "click_ref did not join the queue");
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    abortController.abort();

    // 排队中的请求立刻触发 cancelled_while_queued
    await assert.rejects(queuedCancelledPromise, (error: unknown) => {
      assert.ok(error instanceof StructuredToolError);
      assert.equal(error.payload.code, "cancelled_while_queued");
      return true;
    });

    // 模拟用户接管撤销 tab-q，释放操作 1
    bridge.revokeTabForThread("thread-queue", "tab-q");
    releaseFirstOp();

    await assert.rejects(op1Promise, (error: unknown) => {
      assert.ok(error instanceof StructuredToolError);
      assert.equal(error.payload.code, DESKTOP_BRIDGE_ERROR_CODES.tabRevoked);
      return true;
    });

    // 排队中的下一次点击拿到锁后二次校验立即以 TAB_REVOKED 中断
    await assert.rejects(queuedClickPromise, (error: unknown) => {
      assert.ok(error instanceof StructuredToolError);
      assert.equal(error.payload.code, DESKTOP_BRIDGE_ERROR_CODES.tabRevoked);
      return true;
    });

    // 断言 Mock Bridge 从未收到任何鼠标点击 CDP 命令
    assert.equal(
      bridge.cdpCommands.filter((c) => c.method === "Input.dispatchMouseEvent").length,
      0,
    );

    // 2) DEBUGGER_DETACHED_BY_USER 透传
    const detachCtx = bridge.turn("thread-c1", "turn-detach");
    bridge.onCdpCommand = (cmd, socket) => {
      if (cmd.tabId === "tab-c1" && cmd.method === "Accessibility.getFullAXTree") {
        socket.write(
          encodeTextFrame(
            JSON.stringify({
              method: "Inspector.detached",
              params: { reason: "canceled_by_user" },
            }),
          ),
        );
        return "handled";
      }
      return undefined;
    };
    await assert.rejects(
      () =>
        wrappedSnapshot.execute(
          { pageId: "tab-c1", interactiveOnly: true } as never,
          detachCtx(wrappedSnapshot, { pageId: "tab-c1" }),
        ),
      (error: unknown) => {
        assert.ok(error instanceof StructuredToolError);
        assert.equal(error.payload.code, DESKTOP_BRIDGE_ERROR_CODES.debuggerDetachedByUser);
        return true;
      },
    );
    bridge.onCdpCommand = undefined;

    // 3) 并发双对话严格隔离（各自携带对应 threadId / turnId）
    const c1Ctx = bridge.turn("thread-c1", "turn-c1");
    const c2Ctx = bridge.turn("thread-c2", "turn-c2");
    const [snap1, snap2] = (await Promise.all([
      wrappedSnapshot.execute({ interactiveOnly: true } as never, c1Ctx(wrappedSnapshot)),
      wrappedSnapshot.execute({ interactiveOnly: true } as never, c2Ctx(wrappedSnapshot)),
    ])) as [
      Awaited<ReturnType<typeof browserSnapshot.execute>>,
      Awaited<ReturnType<typeof browserSnapshot.execute>>,
    ];
    assert.equal(snap1.page.pageId, "tab-c1");
    assert.equal(snap1.snapshot.refs[0]?.name, "Btn C1");
    assert.equal(snap2.page.pageId, "tab-c2");
    assert.equal(snap2.snapshot.refs[0]?.name, "Btn C2");

    // 4) 鱼泡 / Playwright attach / browser_stop 在 Desktop 模式全部硬拦截，绝不静默切外部 Chrome
    let externalFallbackTouched = false;
    let fallbackGuardArmed = false;
    setRuntimeStateForTests({
      instancePool: {
        getBundle: () => {
          if (fallbackGuardArmed) {
            externalFallbackTouched = true;
            throw new Error("Should never fall back to external Chrome");
          }
          return undefined;
        },
        listBundles: () => {
          if (fallbackGuardArmed) {
            externalFallbackTouched = true;
            throw new Error("Should never fall back to external Chrome");
          }
          return [];
        },
      } as unknown as BrowserInstancePool,
    });
    fallbackGuardArmed = true;

    await assert.rejects(
      () => wrappedYupaoRead.execute({} as never, c1Ctx(wrappedYupaoRead)),
      (error: unknown) => {
        assert.ok(error instanceof StructuredToolError);
        assert.equal(error.payload.code, DESKTOP_BRIDGE_ERROR_CODES.playwrightUnsupported);
        return true;
      },
    );
    await assert.rejects(
      () =>
        wrappedYupaoSend.execute(
          { conversationId: "c-1", message: "hello" } as never,
          c1Ctx(wrappedYupaoSend),
        ),
      (error: unknown) => {
        assert.ok(error instanceof StructuredToolError);
        assert.equal(error.payload.code, DESKTOP_BRIDGE_ERROR_CODES.playwrightUnsupported);
        return true;
      },
    );
    await assert.rejects(
      () => wrappedAttach.execute({} as never, c1Ctx(wrappedAttach)),
      (error: unknown) => {
        assert.ok(error instanceof StructuredToolError);
        assert.equal(error.payload.code, DESKTOP_BRIDGE_ERROR_CODES.playwrightUnsupported);
        return true;
      },
    );
    await assert.rejects(
      () => browserStop.execute({ all: true }, c1Ctx(browserStop)),
      (error: unknown) => {
        assert.ok(error instanceof StructuredToolError);
        assert.equal(error.payload.code, DESKTOP_BRIDGE_ERROR_CODES.forbidden);
        return true;
      },
    );
    assert.equal(externalFallbackTouched, false);
  });

  it("requires a new binding after revocation and never guesses the last visible page", async () => {
    bridge = new LocalMockDesktopBrowserBridge();
    bridge.registerHostTab({
      tabId: "tab-a",
      url: "https://www.zhipin.com/web/chat/index",
      title: "BOSS Primary A",
      active: false,
      buttonName: "Btn A",
      candidates: [
        {
          conversationId: "conv-a",
          candidateId: "cand-a",
          name: "原页A候选人",
          position: "前端",
          hasUnread: true,
          unreadCount: 1,
          lastMessageTime: "12:00",
          messagePreview: "来自A",
        },
      ],
    });
    bridge.registerHostTab({
      tabId: "tab-b",
      url: "https://www.zhipin.com/web/chat/index",
      title: "BOSS Secondary B",
      active: true,
      buttonName: "Btn B",
      candidates: [
        {
          conversationId: "conv-b",
          candidateId: "cand-b",
          name: "次页B候选人",
          position: "后端",
          hasUnread: true,
          unreadCount: 2,
          lastMessageTime: "12:01",
          messagePreview: "来自B",
        },
      ],
    });
    bridge.authorizeThreadTabs("thread-state", ["tab-a", "tab-b"], "tab-a");
    await bridge.start();

    const wrappedSnapshot = withBrowserInstanceInput(browserSnapshot);
    const wrappedRead = withBrowserInstanceInput(zhipinReadMessages);
    const wrappedNavigate = withBrowserInstanceInput(navigateActiveTab);
    const wrappedOpenPlatform = withBrowserInstanceInput(openPlatform);
    const ctx = bridge.turn("thread-state", "turn-s1");

    // 1) 首轮操作原页 A，建立 threadState.boundPrimaryTabId = "tab-a"
    const initialSnap = (await wrappedSnapshot.execute(
      { interactiveOnly: true } as never,
      ctx(wrappedSnapshot),
    )) as Awaited<ReturnType<typeof browserSnapshot.execute>>;
    assert.equal(initialSnap.page.pageId, "tab-a");

    // 2) 用户撤销主目标原页 A（仅剩 B 在授权列表中，revokedTabIds 含 "tab-a"）
    //    不传 pageId 调用各类工具，必须优先返回 TAB_REVOKED 而不是误报 BOUND_PRIMARY_TAB_CLOSED，且绝不操作 B
    bridge.revokeTabForThread("thread-state", "tab-a");
    for (const invoke of [
      () => wrappedSnapshot.execute({ interactiveOnly: true } as never, ctx(wrappedSnapshot)),
      () =>
        wrappedRead.execute(
          { onlyUnread: false, autoScroll: false, maxScrolls: 0, sortBy: "time" } as never,
          ctx(wrappedRead),
        ),
      () =>
        wrappedNavigate.execute({ url: "https://example.com/next" } as never, ctx(wrappedNavigate)),
      () => wrappedOpenPlatform.execute({ platform: "zhipin" } as never, ctx(wrappedOpenPlatform)),
    ]) {
      await assert.rejects(invoke, (error: unknown) => {
        assert.ok(error instanceof StructuredToolError);
        assert.equal(error.payload.code, DESKTOP_BRIDGE_ERROR_CODES.tabRevoked);
        return true;
      });
    }
    assert.equal(
      bridge.cdpCommands.filter((c) => c.tabId === "tab-b").length,
      0,
      "revoked primary tab must not fall back to tab-b",
    );

    // Clearing the primary cannot authorize B. A fresh binding must select it explicitly.
    bridge.revokedTabIdsByThread.delete("thread-state");
    bridge.boundPrimaryTabIdByThread.delete("thread-state");
    bridge.tabsExtrasByThread.set("thread-state", { boundPrimaryTabId: null });

    await assert.rejects(
      wrappedSnapshot.execute({ interactiveOnly: true } as never, ctx(wrappedSnapshot)),
      (error) =>
        error instanceof StructuredToolError &&
        error.payload.code === DESKTOP_BRIDGE_ERROR_CODES.boundPrimaryTabClosed,
    );
    assert.equal(bridge.cdpCommands.filter((c) => c.tabId === "tab-b").length, 0);
    bridge.tabsExtrasByThread.delete("thread-state");
    bridge.authorizeThreadTabs("thread-state", ["tab-b"], "tab-b");
    const recoveredSnap = (await wrappedSnapshot.execute(
      { interactiveOnly: true } as never,
      ctx(wrappedSnapshot, { bindingId: "new-task" }),
    )) as Awaited<ReturnType<typeof browserSnapshot.execute>>;
    assert.equal(recoveredSnap.page.pageId, "tab-b");
    assert.equal(recoveredSnap.snapshot.refs[0]?.name, "Btn B");
  });

  it("supports concurrent embedded (with _meta) and external Chrome (without _meta) threads in the same browser-use-agent process without interference", async () => {
    // 1) 启动内置 Desktop Bridge（服务 embedded 对话）
    bridge = new LocalMockDesktopBrowserBridge();
    bridge.registerHostTab({
      tabId: "emb-tab-1",
      url: "https://example.com/embedded",
      title: "Embedded Tab",
      active: true,
      buttonName: "Embedded Button",
    });
    bridge.authorizeThreadTabs("thread-embedded", ["emb-tab-1"], "emb-tab-1");
    await bridge.start();

    // 2) 启动外部 Chrome Mock CDP 端点（服务 external 对话）
    const externalRequests: string[] = [];
    const externalCdpServer = createServer((req, res) => {
      externalRequests.push(req.url ?? "/");
      if (req.url === "/json/version") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/external",
          }),
        );
        return;
      }
      if (req.url === "/json/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            {
              id: "ext-tab-1",
              type: "page",
              title: "External Chrome BOSS",
              url: "https://www.zhipin.com/web/chat/index",
              webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/page/ext-tab-1",
            },
          ]),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => externalCdpServer.listen(0, "127.0.0.1", resolve));
    const extPort = (externalCdpServer.address() as AddressInfo).port;

    try {
      const externalPool = new BrowserInstancePool(
        BrowserRuntimeConfigSchema.parse({
          mode: "existing-session",
          cdpUrl: `http://127.0.0.1:${String(extPort)}`,
        }),
        undefined,
      );
      setRuntimeStateForTests({ instancePool: externalPool });

      const wrappedStatus = withBrowserInstanceInput(browserStatus, {
        startRuntime: false,
        serializePageOps: false,
      });
      const wrappedList = withBrowserInstanceInput(listPages, { serializePageOps: false });
      const wrappedSnapshot = withBrowserInstanceInput(browserSnapshot);

      const embeddedCtx = bridge.turn("thread-embedded", "turn-emb");
      const externalCtx: AgentContext = {
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        llm: { generateText: async () => "" },
      };

      // 同进程并行执行 embedded 对话与 external 对话
      const [embStatus, extStatus, embPages, extPages, embSnap] = (await Promise.all([
        wrappedStatus.execute({} as never, embeddedCtx(wrappedStatus)),
        wrappedStatus.execute({} as never, externalCtx),
        wrappedList.execute({} as never, embeddedCtx(wrappedList)),
        wrappedList.execute({} as never, externalCtx),
        wrappedSnapshot.execute({ interactiveOnly: true } as never, embeddedCtx(wrappedSnapshot)),
      ])) as [
        Awaited<ReturnType<typeof browserStatus.execute>>,
        Awaited<ReturnType<typeof browserStatus.execute>>,
        Awaited<ReturnType<typeof listPages.execute>>,
        Awaited<ReturnType<typeof listPages.execute>>,
        Awaited<ReturnType<typeof browserSnapshot.execute>>,
      ];

      // embedded 对话严格走 desktop-bridge，只见内置页签 emb-tab-1
      assert.equal(embStatus.mode, "desktop-bridge");
      assert.equal(embStatus.running, true);
      assert.equal(embStatus.playwrightAttached, false);
      assert.deepEqual(
        embPages.pages.map((p) => p.pageId),
        ["emb-tab-1"],
      );
      assert.equal(embSnap.page.pageId, "emb-tab-1");
      assert.equal(embSnap.snapshot.refs[0]?.name, "Embedded Button");

      // external 对话自然走外部 Chrome existing-session，只见外部页签 ext-tab-1
      assert.equal(extStatus.mode, "existing-session");
      assert.equal(extStatus.running, true);
      assert.equal(extStatus.endpointReachable, true);
      assert.equal(extStatus.availableTabsCount, 1);
      assert.equal(extStatus.playwrightAttached, false);
      assert.deepEqual(
        extPages.pages.map((p) => p.pageId),
        ["ext-tab-1"],
      );

      // 验证两条链路隔离：外部 Chrome 收到 /json/list，Desktop Bridge 收到 /v1/tabs 且 0 次 /json/version
      assert.equal(externalRequests.includes("/json/list"), true);
      assert.equal(
        bridge.httpRequests.some(
          (r) => r.path.includes("/json/version") || r.path.includes("/json/list"),
        ),
        false,
      );
    } finally {
      externalCdpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => externalCdpServer.close(() => resolve()));
    }
  });
});

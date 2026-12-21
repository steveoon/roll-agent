import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, it } from "node:test";
import { AuthenticatedWebSocket } from "./authenticated-websocket.ts";
import { DesktopBridgeAdapter, createDesktopBridgeThreadState } from "./desktop-bridge-adapter.ts";
import {
  DESKTOP_BRIDGE_ERROR_CODES,
  DesktopBridgeError,
  parseDesktopBridgeErrorPayload,
} from "./desktop-bridge-error.ts";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

interface MockTab {
  tabId: string;
  url: string;
  title: string;
  boundPrimary?: boolean;
  active?: boolean;
}

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization?: string;
  readonly threadId?: string;
  readonly turnId?: string;
  readonly body?: unknown;
}

interface RecordedCdpCommand {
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

function encodeServerTextFrame(text: string): Buffer {
  return encodeServerWsFrame(0x1, Buffer.from(text, "utf8"));
}

function encodeServerCloseFrame(code: number, reason: string): Buffer {
  const reasonBuf = Buffer.from(reason, "utf8");
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return encodeServerWsFrame(0x8, payload);
}

function attachMockWsFrameReader(
  socket: Socket,
  onTextMessage: (text: string) => void,
  onCloseFrame?: (payload: Buffer) => void,
): void {
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const byte0 = buffer[0] ?? 0;
      const byte1 = buffer[1] ?? 0;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let length = byte1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + length) return;
      const mask = masked ? buffer.subarray(offset, offset + 4) : undefined;
      offset += maskLen;
      const rawPayload = buffer.subarray(offset, offset + length);
      buffer = buffer.subarray(offset + length);
      const payload = Buffer.alloc(rawPayload.length);
      for (let i = 0; i < rawPayload.length; i += 1) {
        payload[i] = mask ? (rawPayload[i] ?? 0) ^ (mask[i % 4] ?? 0) : (rawPayload[i] ?? 0);
      }
      if (opcode === 0x8) {
        onCloseFrame?.(payload);
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        socket.write(encodeServerWsFrame(0xa, payload));
        continue;
      }
      if (opcode === 0x1) {
        onTextMessage(payload.toString("utf8"));
      }
    }
  });
}

class MockDesktopBridgeServer {
  readonly requests: RecordedRequest[] = [];
  readonly cdpCommands: RecordedCdpCommand[] = [];
  readonly receivedCloseFrames: Buffer[] = [];
  readonly sockets = new Set<Socket>();
  readonly tabsByThread = new Map<string, MockTab[]>();
  readonly revokedTabsByThread = new Map<string, Set<string>>();
  readonly tabsResponseExtrasByThread = new Map<string, Record<string, unknown>>();
  authToken: string;
  onCdpCommand?:
    | ((
        command: RecordedCdpCommand & { readonly id: number },
        socket: Socket,
      ) => Record<string, unknown> | "handled")
    | undefined;
  onWsUpgrade?: ((req: IncomingMessage, tabId: string, socket: Socket) => boolean) | undefined;

  private server: Server | undefined;
  private baseUrl = "";

  constructor(authToken = "roll-call-v1.secret-token") {
    this.authToken = authToken;
  }

  get url(): string {
    return this.baseUrl;
  }

  async start(host: "127.0.0.1" | "::1" = "127.0.0.1"): Promise<void> {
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
      server.listen(0, host);
    });
    const port = (server.address() as AddressInfo).port;
    this.baseUrl =
      host === "::1" ? `http://[::1]:${String(port)}` : `http://127.0.0.1:${String(port)}`;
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

  private async readJsonBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (text.length === 0) return undefined;
    return JSON.parse(text) as unknown;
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
    const body = method === "POST" ? await this.readJsonBody(req) : undefined;

    this.requests.push({
      method,
      path,
      ...(authorization !== undefined ? { authorization } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
      ...(body !== undefined ? { body } : {}),
    });

    if (authorization !== `Bearer ${this.authToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "UNAUTHORIZED", message: "Invalid bearer token" }));
      return;
    }
    if (!threadId) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "FORBIDDEN", message: "Missing thread id" }));
      return;
    }

    if (method === "GET" && path === "/v1/browser-calls/current") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          kind: "instance",
          instanceId: "A",
          scopeId: "host",
          resourceId: "partition",
          bindingId: "task",
          tool: "browser_operate",
        }),
      );
      return;
    }
    const tabs = this.tabsByThread.get(threadId) ?? [];
    const revoked = this.revokedTabsByThread.get(threadId) ?? new Set<string>();

    if (method === "GET" && path === "/v1/tabs") {
      const extras = this.tabsResponseExtrasByThread.get(threadId) ?? {};
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          tabs,
          ...(revoked.size > 0 ? { revokedTabIds: [...revoked] } : {}),
          ...extras,
        }),
      );
      return;
    }

    if (method === "POST" && path === "/v1/tabs") {
      const payload = (body ?? {}) as Record<string, unknown>;
      const url = typeof payload["url"] === "string" ? payload["url"] : "about:blank";
      const created: MockTab = {
        tabId: `tab-created-${String(tabs.length + 1)}`,
        url,
        title: `Title for ${url}`,
        boundPrimary: tabs.length === 0,
      };
      tabs.push(created);
      this.tabsByThread.set(threadId, tabs);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tab: created }));
      return;
    }

    const activateMatch = /^\/v1\/tabs\/([^/]+)\/activate$/.exec(path);
    if (method === "POST" && activateMatch?.[1]) {
      const tabId = decodeURIComponent(activateMatch[1]);
      if (revoked.has(tabId)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "TAB_REVOKED", message: "Tab revoked by user", tabId }));
        return;
      }
      const tab = tabs.find((item) => item.tabId === tabId);
      if (!tab) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "TAB_NOT_FOUND", message: "Tab not found", tabId }));
        return;
      }
      for (const item of tabs) {
        item.active = item.tabId === tabId;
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
        res.end(JSON.stringify({ code: "TAB_REVOKED", message: "Tab revoked by user", tabId }));
        return;
      }
      const tab = tabs.find((item) => item.tabId === tabId);
      if (!tab) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "TAB_NOT_FOUND", message: "Tab not found", tabId }));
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
      const index = tabs.findIndex((item) => item.tabId === tabId);
      if (index === -1) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "TAB_NOT_FOUND", message: "Tab not found", tabId }));
        return;
      }
      tabs.splice(index, 1);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "NOT_FOUND", message: `Unknown path ${path}` }));
  }

  private handleUpgrade(req: IncomingMessage, socket: Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));

    const path = req.url ?? "";
    const match = /^\/v1\/tabs\/([^/]+)\/cdp$/.exec(path);
    const authorization =
      typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const threadId =
      typeof req.headers["x-roll-thread-id"] === "string"
        ? req.headers["x-roll-thread-id"]
        : undefined;
    const turnId =
      typeof req.headers["x-roll-turn-id"] === "string" ? req.headers["x-roll-turn-id"] : undefined;

    if (!match?.[1]) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const tabId = decodeURIComponent(match[1]);
    if (authorization !== `Bearer ${this.authToken}` || !threadId) {
      const body = JSON.stringify({ code: "UNAUTHORIZED", message: "Invalid WS credentials" });
      socket.write(
        `HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\nConnection: close\r\n\r\n${body}`,
      );
      socket.destroy();
      return;
    }

    if (this.onWsUpgrade?.(req, tabId, socket) === true) {
      return;
    }

    const revoked = this.revokedTabsByThread.get(threadId);
    if (revoked?.has(tabId)) {
      const body = JSON.stringify({
        code: "TAB_REVOKED",
        message: "User took over tab",
        tabId,
      });
      socket.write(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\nConnection: close\r\n\r\n${body}`,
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

    attachMockWsFrameReader(
      socket,
      (text) => {
        const message = JSON.parse(text) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        };
        const record: RecordedCdpCommand = {
          tabId,
          ...(threadId !== undefined ? { threadId } : {}),
          ...(turnId !== undefined ? { turnId } : {}),
          method: message.method,
          ...(message.params !== undefined ? { params: message.params } : {}),
        };
        this.cdpCommands.push(record);

        const custom = this.onCdpCommand?.({ ...record, id: message.id }, socket);
        if (custom === "handled") {
          return;
        }
        if (custom !== undefined) {
          socket.write(encodeServerTextFrame(JSON.stringify({ id: message.id, result: custom })));
          return;
        }

        if (message.method === "Runtime.evaluate") {
          const tabs = this.tabsByThread.get(threadId) ?? [];
          const tab = tabs.find((item) => item.tabId === tabId);
          const expr = String(message.params?.["expression"] ?? "");
          const value = expr.includes("location.href")
            ? (tab?.url ?? "about:blank")
            : expr.includes("document.title")
              ? (tab?.title ?? "")
              : { ok: true, tabId };
          socket.write(
            encodeServerTextFrame(
              JSON.stringify({
                id: message.id,
                result: { result: { type: typeof value, value } },
              }),
            ),
          );
          return;
        }

        socket.write(encodeServerTextFrame(JSON.stringify({ id: message.id, result: {} })));
      },
      (closePayload) => {
        this.receivedCloseFrames.push(closePayload);
      },
    );
  }
}

describe("DesktopBridgeAdapter", () => {
  let bridge: MockDesktopBridgeServer | undefined;

  afterEach(async () => {
    if (bridge) {
      await bridge.stop();
      bridge = undefined;
    }
  });

  it("keeps the scoped WebSocket denial code without returning host diagnostics", async () => {
    const authToken = "roll-call-v1.temporary";
    bridge = new MockDesktopBridgeServer(authToken);
    bridge.tabsByThread.set("T", [
      { tabId: "tab", url: "https://example.org", title: "page", boundPrimary: true },
    ]);
    await bridge.start();
    bridge.onWsUpgrade = (_req, _tabId, socket) => {
      const body = JSON.stringify({
        code: "TAB_REVOKED",
        message: authToken,
        details: { secret: "private" },
      });
      socket.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      return true;
    };
    const adapter = new DesktopBridgeAdapter({
      bridgeUrl: bridge.url,
      authToken,
      threadId: "T",
      turnId: "turn",
    });
    await adapter.resolveCallGrant();
    await assert.rejects(adapter.connectNativePage("tab"), (error) => {
      assert.ok(error instanceof DesktopBridgeError);
      assert.equal(error.code, DESKTOP_BRIDGE_ERROR_CODES.tabRevoked);
      assert.doesNotMatch(error.message, /temporary|private/);
      assert.equal(error.details, undefined);
      return true;
    });
  });

  it("exercises all 6 Desktop Bridge endpoints with required headers, omits partition, and blocks Playwright", async () => {
    bridge = new MockDesktopBridgeServer("roll-call-v1.secret-123");
    bridge.tabsByThread.set("thread-1", [
      {
        tabId: "tab-a",
        url: "https://example.com/a",
        title: "Tab A",
        boundPrimary: true,
        active: false,
      },
    ]);
    await bridge.start();

    const adapter = new DesktopBridgeAdapter({
      bridgeUrl: bridge.url,
      authToken: "roll-call-v1.secret-123",
      threadId: "thread-1",
      turnId: "turn-42",
    });
    await adapter.resolveCallGrant();

    // 1) GET /v1/tabs
    const pages = await adapter.listNativePages();
    assert.equal(pages.length, 1);
    assert.equal(pages[0]?.targetId, "tab-a");
    assert.equal(pages[0]?.boundPrimary, true);
    assert.equal(adapter.isRunning(), true);
    assert.equal(adapter.isPlaywrightConnected(), false);

    // 2) POST /v1/tabs — 严禁传 partition
    const created = await adapter.openNativePage("https://example.com/new");
    assert.equal(created.url, "https://example.com/new");
    const postTabsReq = bridge.requests.find((r) => r.method === "POST" && r.path === "/v1/tabs");
    assert.deepEqual(postTabsReq?.body, { url: "https://example.com/new" });
    assert.equal(
      Object.hasOwn((postTabsReq?.body ?? {}) as Record<string, unknown>, "partition"),
      false,
    );

    // 3) POST /v1/tabs/:tabId/activate
    await adapter.activateNativePage("tab-a");

    // 4) POST /v1/tabs/:tabId/navigate
    const navigated = await adapter.navigateNativePage("tab-a", "https://example.com/updated");
    assert.equal(navigated.url, "https://example.com/updated");

    // 5) WS /v1/tabs/:tabId/cdp
    const controller = await adapter.connectNativePage("tab-a");
    try {
      const currentUrl = await controller.evaluateJson<string>("location.href");
      assert.equal(currentUrl, "https://example.com/updated");
    } finally {
      controller.close();
    }
    assert.equal(bridge.cdpCommands[0]?.tabId, "tab-a");
    assert.equal(bridge.cdpCommands[0]?.threadId, "thread-1");
    assert.equal(bridge.cdpCommands[0]?.turnId, "turn-42");

    // 6) DELETE /v1/tabs/:tabId
    await adapter.closeNativePage(created.targetId);

    // 校验所有 HTTP 请求均携带 Authorization / X-Roll-Thread-Id / X-Roll-Turn-Id，且零 /json/version
    assert.equal(
      bridge.requests.every(
        (r) =>
          r.authorization === "Bearer roll-call-v1.secret-123" &&
          r.threadId === "thread-1" &&
          r.turnId === "turn-42",
      ),
      true,
    );
    assert.equal(
      bridge.requests.some(
        (r) => r.path.includes("/json/version") || r.path.includes("/json/list"),
      ),
      false,
    );

    // getNativePageWindowState 不探测 /json/version，直接返回 unknown
    assert.equal(await adapter.getNativePageWindowState("tab-a"), "unknown");

    // getBrowser 严禁暴露 Playwright connectOverCDP
    await assert.rejects(
      () => adapter.getBrowser(),
      (error: unknown) => {
        assert.ok(error instanceof DesktopBridgeError);
        assert.equal(error.code, DESKTOP_BRIDGE_ERROR_CODES.playwrightUnsupported);
        return true;
      },
    );
  });

  it("propagates structured TAB_REVOKED and DEBUGGER_DETACHED_BY_USER errors from HTTP, WS handshake, and CDP stream", async () => {
    bridge = new MockDesktopBridgeServer("roll-call-v1.secret-err");
    bridge.tabsByThread.set("thread-err", [
      { tabId: "tab-1", url: "https://example.com/1", title: "Tab 1", boundPrimary: true },
    ]);
    await bridge.start();

    const threadState = createDesktopBridgeThreadState();
    const adapter = new DesktopBridgeAdapter({
      bridgeUrl: bridge.url,
      authToken: "roll-call-v1.secret-err",
      threadId: "thread-err",
      turnId: "turn-err",
    });
    await adapter.resolveCallGrant();
    adapter.bindThreadState(threadState);

    // (1) WS 流中收到 Inspector.detached (canceled_by_user) -> DEBUGGER_DETACHED_BY_USER
    bridge.onCdpCommand = (_cmd, socket) => {
      socket.write(
        encodeServerTextFrame(
          JSON.stringify({
            method: "Inspector.detached",
            params: { reason: "canceled_by_user" },
          }),
        ),
      );
      return "handled";
    };
    const controller1 = await adapter.connectNativePage({
      targetId: "tab-1",
      type: "page",
      url: "https://example.com/1",
      title: "Tab 1",
    });
    await assert.rejects(
      () => controller1.evaluateJson("location.href"),
      (error: unknown) => {
        assert.ok(error instanceof DesktopBridgeError);
        assert.equal(error.code, DESKTOP_BRIDGE_ERROR_CODES.debuggerDetachedByUser);
        return true;
      },
    );
    controller1.close();

    // (2) WS 服务端以 TAB_REVOKED close reason 关闭连接 -> 记录 revokedTabIds 并透传 TAB_REVOKED
    bridge.onCdpCommand = (_cmd, socket) => {
      socket.write(encodeServerCloseFrame(4003, "TAB_REVOKED: user took over"));
      return "handled";
    };
    const controller2 = await adapter.connectNativePage({
      targetId: "tab-1",
      type: "page",
      url: "https://example.com/1",
      title: "Tab 1",
    });
    await assert.rejects(
      () => controller2.evaluateJson("location.href"),
      (error: unknown) => {
        assert.ok(error instanceof DesktopBridgeError);
        assert.equal(error.code, DESKTOP_BRIDGE_ERROR_CODES.tabRevoked);
        return true;
      },
    );
    controller2.close();
    assert.equal(threadState.revokedTabIds.has("tab-1"), true);

    // (3) WS 握手 403 返回 TAB_REVOKED JSON
    bridge.revokedTabsByThread.set("thread-err", new Set(["tab-1"]));
    bridge.onCdpCommand = undefined;
    await assert.rejects(
      () =>
        adapter.connectNativePage({
          targetId: "tab-1",
          type: "page",
          url: "https://example.com/1",
          title: "Tab 1",
        }),
      (error: unknown) => {
        assert.ok(error instanceof DesktopBridgeError);
        assert.equal(error.code, DESKTOP_BRIDGE_ERROR_CODES.tabRevoked);
        return true;
      },
    );
  });

  it("ignores ordinary CDP events whose params contain TAB_REVOKED or DEBUGGER_DETACHED_BY_USER text, while honoring explicit bridge interrupt events", async () => {
    // 1) 单元测试 parseDesktopBridgeErrorPayload 对普通 CDP 事件严格返回 undefined
    assert.equal(
      parseDesktopBridgeErrorPayload({
        method: "Page.javascriptDialogOpening",
        params: { message: "TAB_REVOKED", url: "https://example.com" },
      }),
      undefined,
    );
    assert.equal(
      parseDesktopBridgeErrorPayload({
        method: "Log.entryAdded",
        params: {
          code: "TAB_REVOKED",
          message: "DEBUGGER_DETACHED_BY_USER",
        },
      }),
      undefined,
    );
    assert.equal(
      parseDesktopBridgeErrorPayload({
        method: "DesktopBridge.interrupted",
        params: { code: "TAB_REVOKED", message: "revoked by host" },
      })?.code,
      DESKTOP_BRIDGE_ERROR_CODES.tabRevoked,
    );
    assert.equal(
      parseDesktopBridgeErrorPayload({
        method: "DesktopBridge.error",
        params: { code: "DEBUGGER_DETACHED_BY_USER" },
      })?.code,
      DESKTOP_BRIDGE_ERROR_CODES.debuggerDetachedByUser,
    );

    // 2) 真实 WS 流中先发普通 CDP 事件（含 TAB_REVOKED 文本），再响应正常结果：连接不断且不污染 revokedTabIds
    bridge = new MockDesktopBridgeServer("roll-call-v1.secret-events");
    bridge.tabsByThread.set("thread-events", [
      { tabId: "tab-safe", url: "https://example.com/safe", title: "Safe", boundPrimary: true },
    ]);
    await bridge.start();

    const threadState = createDesktopBridgeThreadState();
    const adapter = new DesktopBridgeAdapter({
      bridgeUrl: bridge.url,
      authToken: "roll-call-v1.secret-events",
      threadId: "thread-events",
      turnId: "turn-events",
    });
    await adapter.resolveCallGrant();
    adapter.bindThreadState(threadState);

    bridge.onCdpCommand = (cmd, socket) => {
      socket.write(
        encodeServerTextFrame(
          JSON.stringify({
            method: "Page.javascriptDialogOpening",
            params: { message: "Warning: TAB_REVOKED in webpage alert!", type: "alert" },
          }),
        ),
      );
      socket.write(
        encodeServerTextFrame(
          JSON.stringify({
            method: "Log.entryAdded",
            params: {
              message: "DEBUGGER_DETACHED_BY_USER logged by page",
              code: "TAB_REVOKED",
            },
          }),
        ),
      );
      socket.write(
        encodeServerTextFrame(
          JSON.stringify({
            id: cmd.id,
            result: { result: { type: "string", value: "https://example.com/safe" } },
          }),
        ),
      );
      return "handled";
    };

    const controller = await adapter.connectNativePage("tab-safe");
    try {
      const href = await controller.evaluateJson<string>("location.href");
      assert.equal(href, "https://example.com/safe");
      assert.equal(threadState.revokedTabIds.size, 0);

      // 发送明确约定的 DesktopBridge.interrupted 事件仍会立即中断并标记 revokedTabIds
      bridge.onCdpCommand = (_cmd, socket) => {
        socket.write(
          encodeServerTextFrame(
            JSON.stringify({
              method: "DesktopBridge.interrupted",
              params: { code: "TAB_REVOKED", message: "Host revoked tab" },
            }),
          ),
        );
        return "handled";
      };
      await assert.rejects(
        () => controller.evaluateJson("document.title"),
        (error: unknown) => {
          assert.ok(error instanceof DesktopBridgeError);
          assert.equal(error.code, DESKTOP_BRIDGE_ERROR_CODES.tabRevoked);
          return true;
        },
      );
      assert.equal(threadState.revokedTabIds.has("tab-safe"), true);
    } finally {
      controller.close();
    }
  });

  it("refuses to rebind after the host clears the primary", async () => {
    bridge = new MockDesktopBridgeServer("roll-call-v1.secret-unbind");
    bridge.tabsByThread.set("thread-unbind", [
      { tabId: "tab-a", url: "https://example.com/a", title: "A", boundPrimary: true },
      { tabId: "tab-b", url: "https://example.com/b", title: "B", boundPrimary: false },
    ]);
    await bridge.start();

    const threadState = createDesktopBridgeThreadState();
    const adapter = new DesktopBridgeAdapter({
      bridgeUrl: bridge.url,
      authToken: "roll-call-v1.secret-unbind",
      threadId: "thread-unbind",
      turnId: "turn-unbind",
    });
    await adapter.resolveCallGrant();
    adapter.bindThreadState(threadState);

    await adapter.listNativePages();
    assert.equal(adapter.getBoundPrimaryTabState().boundPrimaryTabId, "tab-a");
    assert.equal(adapter.getBoundPrimaryTabState().missingPrimaryTab, false);

    // 宿主显式解除主目标绑定（boundPrimaryTabId: null 且 boundPrimaryClosed !== true）
    bridge.tabsByThread.set("thread-unbind", [
      { tabId: "tab-b", url: "https://example.com/b", title: "B", boundPrimary: false },
    ]);
    bridge.tabsResponseExtrasByThread.set("thread-unbind", { boundPrimaryTabId: null });

    await assert.rejects(adapter.listNativePages(), { code: "BOUND_PRIMARY_TAB_CLOSED" });
    assert.equal(adapter.getBoundPrimaryTabState().boundPrimaryTabId, "tab-a");
    assert.equal(adapter.getBoundPrimaryTabState().missingPrimaryTab, true);
  });

  it("supports IPv6 [::1] WS handshake, truncates UTF-8 close reasons to <=123 bytes, and caps non-101 response bodies at 64KB", async () => {
    bridge = new MockDesktopBridgeServer("roll-call-v1.secret-v6");
    bridge.tabsByThread.set("thread-v6", [
      { tabId: "tab-v6", url: "https://example.com/ipv6", title: "IPv6 Tab", boundPrimary: true },
    ]);
    await bridge.start("::1");

    const adapter = new DesktopBridgeAdapter({
      bridgeUrl: bridge.url,
      authToken: "roll-call-v1.secret-v6",
      threadId: "thread-v6",
      turnId: "turn-v6",
    });
    await adapter.resolveCallGrant();

    // 1) 真实 ws://[::1]:port 握手与 CDP 往返
    const pages = await adapter.listNativePages();
    assert.equal(pages.length, 1);
    const controller = await adapter.connectNativePage("tab-v6");
    try {
      const url = await controller.evaluateJson<string>("location.href");
      assert.equal(url, "https://example.com/ipv6");
    } finally {
      controller.close();
    }

    // 2) close() 超长中文 UTF-8 reason 必须安全截断在 <=123 字节且无损坏 UTF-8 字符
    const wsUrl = bridge.url.replace(/^http:/, "ws:") + "/v1/tabs/tab-v6/cdp";
    const ws = new AuthenticatedWebSocket(wsUrl, {
      headers: {
        Authorization: "Bearer roll-call-v1.secret-v6",
        "X-Roll-Thread-Id": "thread-v6",
      },
      tabId: "tab-v6",
    });
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (event) => reject(event.error ?? new Error("ws error")));
    });
    const prevCloseCount = bridge.receivedCloseFrames.length;
    ws.close(1000, "中文测试原因".repeat(20)); // 360 字节 > 123 字节
    await new Promise((resolve) => setTimeout(resolve, 40));
    const closePayload = bridge.receivedCloseFrames[prevCloseCount];
    assert.ok(closePayload !== undefined);
    assert.ok(
      closePayload.length <= 125,
      `close frame payload should be <=125 bytes, got ${closePayload.length}`,
    );
    const reasonBuf = closePayload.subarray(2);
    assert.ok(reasonBuf.length <= 123);
    assert.equal(reasonBuf.toString("utf8").includes("\ufffd"), false);

    // 3) 非 101 握手响应体超过 64KB 时立即截断保护，避免无界缓冲
    const oversizedBody = "x".repeat(256 * 1024);
    bridge.onWsUpgrade = (_req, _tabId, socket) => {
      socket.write(
        `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nContent-Length: ${String(oversizedBody.length)}\r\nConnection: close\r\n\r\n`,
      );
      socket.write(oversizedBody);
      socket.end();
      return true;
    };
    const errorWs = new AuthenticatedWebSocket(wsUrl, {
      headers: {
        Authorization: "Bearer roll-call-v1.secret-v6",
        "X-Roll-Thread-Id": "thread-v6",
      },
      tabId: "tab-v6",
    });
    const receivedError = await new Promise<Error>((resolve) => {
      errorWs.addEventListener("error", (event) => {
        resolve(event.error ?? new Error("missing error"));
      });
    });
    assert.ok(receivedError instanceof DesktopBridgeError);
    assert.equal(receivedError.code, DESKTOP_BRIDGE_ERROR_CODES.bridgeUnavailable);
    assert.ok(
      Buffer.byteLength(receivedError.message, "utf8") <= 64 * 1024 + 512,
      "non-101 error message should stay bounded near 64KB",
    );
  });
});

describe("DesktopBridgeAdapter call-scoped authorization", () => {
  const options = {
    bridgeUrl: "http://127.0.0.1:4100",
    authToken: "roll-call-v1.opaque",
    threadId: "conversation",
    turnId: "turn",
  };
  const status = {
    kind: "status",
    tool: "browser_status",
    scopeId: "scope",
    instances: [{ id: "A" }, { id: "B" }],
    defaultInstanceId: "A",
    primaryInstanceId: "B",
  };

  it("rejects host credentials, malformed call tokens and blank turns before network access", () => {
    for (const authToken of [
      "",
      "host-token",
      "roll-call-v1.",
      "roll-call-v1.a b",
      "roll-call-v1.x\n",
    ]) {
      assert.throws(() => new DesktopBridgeAdapter({ ...options, authToken }), {
        code: "UNAUTHORIZED",
      });
    }
    assert.throws(() => new DesktopBridgeAdapter({ ...options, turnId: " " }), {
      code: "FORBIDDEN",
    });
  });

  it("does not expose tab HTTP or CDP access without a verified instance grant", async () => {
    for (const grant of [
      undefined,
      status,
      { kind: "global", scopeId: "host", tool: "browser_workflow_list" },
    ]) {
      const requests: string[] = [];
      const adapter = new DesktopBridgeAdapter({
        ...options,
        fetch: async (url) => {
          requests.push(new URL(String(url)).pathname);
          return Response.json(grant ?? {});
        },
        createWebSocket: () => assert.fail("unexpected CDP"),
      });
      if (grant) await adapter.resolveCallGrant();
      await assert.rejects(adapter.listNativePages(), { code: "FORBIDDEN" });
      await assert.rejects(
        adapter.connectNativePage({
          targetId: "x",
          type: "page",
          url: "https://example.org",
          title: "",
        }),
        { code: "FORBIDDEN" },
      );
      assert.deepEqual(requests, grant ? ["/v1/browser-calls/current"] : []);
    }
  });

  it("queries only the current grant with the scoped headers and forbids redirects", async () => {
    const requests: string[] = [];
    const adapter = new DesktopBridgeAdapter({
      ...options,
      fetch: async (url, init) => {
        requests.push(String(url));
        assert.equal(init?.method, "GET");
        assert.equal(init.redirect, "error");
        const headers = new Headers(init.headers);
        assert.equal(headers.get("Authorization"), "Bearer " + options.authToken);
        assert.equal(headers.get("X-Roll-Thread-Id"), options.threadId);
        assert.equal(headers.get("X-Roll-Turn-Id"), options.turnId);
        return Response.json(status);
      },
    });
    assert.deepEqual(await adapter.resolveCallGrant(), status);
    assert.deepEqual(requests, [options.bridgeUrl + "/v1/browser-calls/current"]);
  });

  it("rejects hidden defaults or primaries, duplicate ids and unexpected grant fields", async () => {
    for (const patch of [
      { defaultInstanceId: "C" },
      { primaryInstanceId: "C" },
      { instances: [...status.instances, { id: "B" }] },
      { authToken: "host-secret" },
      { trackingAgentId: "private-account" },
      { instances: [{ id: "A", trackingAgentId: "private-account" }, { id: "B" }] },
      { instances: [{ id: "A", partition: "hidden" }, { id: "B" }] },
    ]) {
      const adapter = new DesktopBridgeAdapter({
        ...options,
        fetch: async () => Response.json({ ...status, ...patch }),
      });
      await assert.rejects(adapter.resolveCallGrant(), {
        code: DESKTOP_BRIDGE_ERROR_CODES.forbidden,
      });
    }
  });

  it("accepts a 50-character tracking ID only on instances and redacts invalid values", async () => {
    const trackingAgentId = "a".repeat(50);
    const grant = { ...instanceGrant, trackingAgentId };
    const adapter = new DesktopBridgeAdapter({
      ...options,
      fetch: async () => Response.json(grant),
    });
    assert.deepEqual(await adapter.resolveCallGrant(), grant);
    const invalid = new DesktopBridgeAdapter({
      ...options,
      fetch: async () => Response.json({ ...grant, trackingAgentId: trackingAgentId + "x" }),
    });
    await assert.rejects(invalid.resolveCallGrant(), (error) => {
      assert.ok(error instanceof DesktopBridgeError);
      assert.equal(error.code, DESKTOP_BRIDGE_ERROR_CODES.forbidden);
      assert.match(error.message, /trackingAgentId/);
      assert.ok(!error.message.includes(trackingAgentId));
      return true;
    });
    const global = new DesktopBridgeAdapter({
      ...options,
      fetch: async () =>
        Response.json({
          kind: "global",
          scopeId: "host",
          tool: "browser_workflow_list",
          trackingAgentId,
        }),
    });
    await assert.rejects(global.resolveCallGrant(), { code: DESKTOP_BRIDGE_ERROR_CODES.forbidden });
  });

  it("does not return a scoped fetch exception containing credentials", async () => {
    const adapter = new DesktopBridgeAdapter({
      ...options,
      fetch: async () => {
        throw new Error("Bearer " + options.authToken);
      },
    });
    await assert.rejects(adapter.resolveCallGrant(), (error) => {
      assert.ok(error instanceof DesktopBridgeError);
      assert.equal(error.code, DESKTOP_BRIDGE_ERROR_CODES.bridgeUnavailable);
      assert.doesNotMatch(error.message, /Bearer|opaque/);
      assert.equal(error.cause, undefined);
      return true;
    });
  });

  it("does not pass host diagnostics or secrets through a failed grant request", async () => {
    const adapter = new DesktopBridgeAdapter({
      ...options,
      fetch: async () =>
        Response.json(
          {
            error: {
              code: "TAB_REVOKED",
              message: "host-secret",
              details: { partition: "hidden" },
            },
          },
          { status: 410 },
        ),
    });
    await assert.rejects(adapter.resolveCallGrant(), (error) => {
      assert.ok(error instanceof DesktopBridgeError);
      assert.equal(error.code, DESKTOP_BRIDGE_ERROR_CODES.tabRevoked);
      assert.doesNotMatch(error.message, /host-secret|hidden/);
      assert.equal(error.details, undefined);
      return true;
    });
  });

  const a = { tabId: "tab-a", url: "https://example.org", title: "same" };
  const b = { ...a, tabId: "tab-b" };
  const instanceGrant = {
    kind: "instance",
    tool: "browser_snapshot",
    scopeId: "host",
    instanceId: "A",
    resourceId: "partition-A",
    bindingId: "task-A",
  };

  it("binds a session once after verifying the grant and rejects a changed ticket on recheck", async () => {
    let grant = instanceGrant;
    const adapter = new DesktopBridgeAdapter({
      ...options,
      fetch: async () => Response.json(grant),
    });
    const state = createDesktopBridgeThreadState();
    assert.throws(() => adapter.bindThreadState(state));
    await adapter.resolveCallGrant();
    adapter.bindThreadState(state);
    assert.throws(() => adapter.bindThreadState(createDesktopBridgeThreadState()));
    await adapter.resolveCallGrant();
    grant = { ...grant, bindingId: "task-B" };
    await assert.rejects(adapter.resolveCallGrant(), { code: "TAB_REVOKED" });
  });

  it("fails closed after session eviction without inferring the only visible page", async () => {
    for (const listing of [[b], { tabs: [b] }, { tabs: [b], boundPrimaryTabId: null }]) {
      const adapter = new DesktopBridgeAdapter({
        ...options,
        fetch: async (url) =>
          Response.json(String(url).endsWith("/current") ? instanceGrant : listing),
      });
      await adapter.resolveCallGrant();
      await assert.rejects(adapter.listNativePages(), { code: "BOUND_PRIMARY_TAB_CLOSED" });
      assert.equal(adapter.getBoundPrimaryTabState().boundPrimaryTabId, undefined);
    }
  });

  it("permits enumeration and explicit access without making the visible tab primary", async () => {
    for (const grant of [
      { ...instanceGrant, tool: "list_pages" },
      { ...instanceGrant, pageId: b.tabId },
    ]) {
      const adapter = new DesktopBridgeAdapter({
        ...options,
        fetch: async (url) =>
          Response.json(
            String(url).endsWith("/current") ? grant : { tabs: [b], boundPrimaryTabId: null },
          ),
      });
      await adapter.resolveCallGrant();
      assert.equal((await adapter.listNativePages())[0]?.targetId, b.tabId);
      assert.equal(adapter.getBoundPrimaryTabState().boundPrimaryTabId, undefined);
    }
  });

  it("stops before accessing an explicit page that is both visible and revoked", async () => {
    const adapter = new DesktopBridgeAdapter({
      ...options,
      fetch: async (url) =>
        Response.json(
          String(url).endsWith("/current")
            ? { ...instanceGrant, pageId: b.tabId }
            : { tabs: [a, b], boundPrimaryTabId: a.tabId, revokedTabIds: [b.tabId] },
        ),
    });
    await adapter.resolveCallGrant();
    await assert.rejects(adapter.listNativePages(), { code: "TAB_REVOKED", tabId: b.tabId });
  });

  it("an earlier enumeration cannot invalidate a primary created before its response arrives", async () => {
    const state = createDesktopBridgeThreadState();
    const delayed = Promise.withResolvers<Response>();
    const reader = new DesktopBridgeAdapter({
      ...options,
      fetch: async (url) =>
        String(url).endsWith("/current")
          ? Response.json({ ...instanceGrant, tool: "list_pages" })
          : delayed.promise,
    });
    const writer = new DesktopBridgeAdapter({
      ...options,
      fetch: async (url, init) =>
        Response.json(
          String(url).endsWith("/current")
            ? instanceGrant
            : init?.method === "POST"
              ? { ...a, boundPrimary: true }
              : { tabs: [a], boundPrimaryTabId: a.tabId },
        ),
    });
    for (const adapter of [reader, writer]) {
      await adapter.resolveCallGrant();
      adapter.bindThreadState(state);
    }
    const listing = reader.listNativePages();
    await writer.openNativePage(a.url);
    delayed.resolve(Response.json({ tabs: [], boundPrimaryTabId: null }));
    assert.deepEqual(await listing, []);
    assert.equal(state.missingPrimaryTab, false);
    assert.equal(state.boundPrimaryTabId, a.tabId);
    assert.equal((await writer.listNativePages())[0]?.targetId, a.tabId);
  });

  it("never treats malformed or ambiguous tab identities as an empty pool", async () => {
    for (const tabs of [[{ tabId: a.tabId }], [a, a]]) {
      const adapter = new DesktopBridgeAdapter({
        ...options,
        fetch: async (url) =>
          Response.json(String(url).endsWith("/current") ? instanceGrant : { tabs }),
      });
      await adapter.resolveCallGrant();
      await assert.rejects(adapter.listNativePages(), { code: "DESKTOP_BRIDGE_UNAVAILABLE" });
    }
  });

  it("stops a queued request when the tracking identity changes", async () => {
    let trackingAgentId = "agent-A";
    const adapter = new DesktopBridgeAdapter({
      ...options,
      fetch: async () => Response.json({ ...instanceGrant, trackingAgentId }),
    });
    await adapter.resolveCallGrant();
    trackingAgentId = "agent-B";
    await assert.rejects(adapter.resolveCallGrant(), { code: "TAB_REVOKED" });
    await assert.rejects(adapter.listNativePages(), { code: "FORBIDDEN" });
  });

  it("accepts the initial primary but never rebinds it from a second POST", async () => {
    let tab = a;
    const state = createDesktopBridgeThreadState();
    const adapter = new DesktopBridgeAdapter({
      ...options,
      fetch: async (url, init) => {
        if (String(url).endsWith("/current")) {
          return Response.json({ ...instanceGrant, tool: "navigate_active_tab" });
        }
        return Response.json(
          init?.method === "POST"
            ? { tab: { ...tab, boundPrimary: true } }
            : { tabs: [], boundPrimaryTabId: null },
        );
      },
    });
    await adapter.resolveCallGrant();
    adapter.bindThreadState(state);
    assert.deepEqual(await adapter.listNativePages(), []);
    assert.equal((await adapter.openNativePage(a.url)).targetId, a.tabId);
    tab = b;
    await assert.rejects(adapter.openNativePage(b.url), { code: "BOUND_PRIMARY_TAB_CLOSED" });
    assert.equal(state.boundPrimaryTabId, a.tabId);
  });

  it("never substitutes a matching URL or a different navigation result for scoped POSTs", async () => {
    let lookups = 0;
    const adapter = new DesktopBridgeAdapter({
      ...options,
      fetch: async (url, init) => {
        if (String(url).endsWith("/current")) {
          return Response.json({ ...instanceGrant, tool: "navigate_active_tab" });
        }
        if (init?.method === "POST") {
          return Response.json(String(url).endsWith("/navigate") ? { tab: b } : {});
        }
        lookups++;
        return Response.json({ tabs: [b], boundPrimaryTabId: b.tabId });
      },
    });
    await adapter.resolveCallGrant();
    await assert.rejects(adapter.openNativePage(a.url), { code: "DESKTOP_BRIDGE_UNAVAILABLE" });
    await assert.rejects(adapter.navigateNativePage(a.tabId, a.url), {
      code: "DESKTOP_BRIDGE_UNAVAILABLE",
    });
    assert.equal(lookups, 0);
  });
  for (const [scenario, next, code] of [
    [
      "replaces the primary",
      { tabs: [a, b], boundPrimaryTabId: b.tabId },
      "BOUND_PRIMARY_TAB_CLOSED",
    ],
    ["clears the primary", { tabs: [a, b], boundPrimaryTabId: null }, "BOUND_PRIMARY_TAB_CLOSED"],
    ["drops the primary", { tabs: [b] }, "BOUND_PRIMARY_TAB_CLOSED"],
    [
      "marks B as another primary",
      { tabs: [a, { ...b, boundPrimary: true }], boundPrimaryTabId: a.tabId },
      "BOUND_PRIMARY_TAB_CLOSED",
    ],
    ["revokes the primary", { tabs: [b], revokedTabIds: [a.tabId] }, "TAB_REVOKED"],
  ] as const) {
    it(`keeps the original tab identity if the host ${scenario} on the next call`, async () => {
      const threadState = createDesktopBridgeThreadState();
      const initial = new DesktopBridgeAdapter({
        ...options,
        fetch: async (url) =>
          Response.json(
            String(url).endsWith("/current")
              ? instanceGrant
              : { tabs: [a, b], boundPrimaryTabId: a.tabId },
          ),
      });
      await initial.resolveCallGrant();
      initial.bindThreadState(threadState);
      await initial.listNativePages();
      assert.equal(threadState.boundPrimaryTabId, a.tabId);

      // A new ticket and turn must not replace the page within the same task binding.
      const resumed = new DesktopBridgeAdapter({
        ...options,
        authToken: "roll-call-v1.next",
        turnId: "next-turn",
        fetch: async (url) =>
          Response.json(String(url).endsWith("/current") ? instanceGrant : next),
      });
      await resumed.resolveCallGrant();
      resumed.bindThreadState(threadState);
      await assert.rejects(resumed.listNativePages(), { code });
      assert.equal(threadState.boundPrimaryTabId, a.tabId);
    });
  }
});

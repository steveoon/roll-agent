import { createHash, randomBytes } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import type { Duplex } from "node:stream";
import { createDesktopBridgeHttpError } from "./desktop-bridge-error.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSING = 2;
const WS_CLOSED = 3;
const MAX_CLOSE_REASON_BYTES = 123;
const MAX_ERROR_RESPONSE_BODY_BYTES = 64 * 1024;

function truncateUtf8Bytes(text: string, maxBytes: number): Buffer {
  const full = Buffer.from(text, "utf8");
  if (full.length <= maxBytes) {
    return full;
  }
  let end = maxBytes;
  while (end > 0 && ((full[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return full.subarray(0, end);
}

export type NativeCdpCloseEvent = {
  readonly code?: number;
  readonly reason?: string;
};

export type NativeCdpErrorEvent = Event & {
  readonly error?: Error;
};

export type NativeCdpTransportMessageEvent = {
  readonly data?: unknown;
};

export interface NativeCdpTransport {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(
    type: "message",
    listener: (event: NativeCdpTransportMessageEvent) => void,
  ): void;
  addEventListener(type: "error", listener: (event: NativeCdpErrorEvent) => void): void;
  addEventListener(type: "close", listener: (event?: NativeCdpCloseEvent) => void): void;
  removeEventListener(type: "open", listener: () => void): void;
  removeEventListener(
    type: "message",
    listener: (event: NativeCdpTransportMessageEvent) => void,
  ): void;
  removeEventListener(type: "error", listener: (event: NativeCdpErrorEvent) => void): void;
  removeEventListener(type: "close", listener: (event?: NativeCdpCloseEvent) => void): void;
}

export interface AuthenticatedWebSocketOptions {
  readonly redactHostErrors?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly tabId?: string;
}

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  const maskKey = randomBytes(4);
  let headerLength = 2;
  if (length >= 126 && length <= 0xffff) {
    headerLength += 2;
  } else if (length > 0xffff) {
    headerLength += 8;
  }

  const frame = Buffer.allocUnsafe(headerLength + 4 + length);
  frame[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (length < 126) {
    frame[1] = 0x80 | length;
  } else if (length <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(length, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(length), 2);
    offset = 10;
  }

  maskKey.copy(frame, offset);
  offset += 4;
  for (let i = 0; i < length; i += 1) {
    frame[offset + i] = (payload[i] ?? 0) ^ (maskKey[i & 3] ?? 0);
  }
  return frame;
}

function createErrorEvent(error: Error): NativeCdpErrorEvent {
  return Object.assign(new Event("error"), { error });
}

/**
 * 零外部依赖的 RFC 6455 WebSocket 客户端。
 *
 * Node 内置 WHATWG WebSocket 不允许携带自定义握手头，而 Desktop Browser Bridge
 * 要求在 WS Upgrade 阶段验证 `Authorization` 与 `X-Roll-Thread-Id` / `X-Roll-Turn-Id`，
 * 且需要在 HTTP Upgrade 非 101 响应与 WS Close Frame 中保留结构化中断码（如 `TAB_REVOKED`、
 * `DEBUGGER_DETACHED_BY_USER`）。
 */
export class AuthenticatedWebSocket implements NativeCdpTransport {
  readyState: number = WS_CONNECTING;

  private socket: Duplex | undefined;
  private req: http.ClientRequest | undefined;
  private receiveBuffer: Buffer = Buffer.alloc(0);
  private fragmentedOpcode: number | undefined;
  private fragmentedChunks: Buffer[] = [];
  private closedEmitted = false;
  private closeCode: number | undefined;
  private closeReason: string | undefined;

  private readonly openListeners = new Set<() => void>();
  private readonly messageListeners = new Set<(event: NativeCdpTransportMessageEvent) => void>();
  private readonly errorListeners = new Set<(event: NativeCdpErrorEvent) => void>();
  private readonly closeListeners = new Set<(event?: NativeCdpCloseEvent) => void>();
  private readonly signal: AbortSignal | undefined;
  private readonly onAbort = (): void => {
    this.fail(new Error("Desktop Browser Bridge WebSocket aborted."));
  };

  constructor(url: string, options: AuthenticatedWebSocketOptions = {}) {
    this.signal = options.signal;
    if (this.signal?.aborted) {
      queueMicrotask(() => {
        this.fail(new Error("Desktop Browser Bridge WebSocket aborted."));
      });
      return;
    }
    this.signal?.addEventListener("abort", this.onAbort, { once: true });

    const parsed = new URL(url);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      queueMicrotask(() => {
        this.fail(new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`));
      });
      return;
    }

    const key = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
    const transportModule = parsed.protocol === "wss:" ? https : http;

    const hostname = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
    const req = transportModule.request({
      protocol: parsed.protocol === "wss:" ? "https:" : "http:",
      hostname,
      port:
        parsed.port.length > 0
          ? Number.parseInt(parsed.port, 10)
          : parsed.protocol === "wss:"
            ? 443
            : 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers: {
        ...(options.headers ?? {}),
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
      },
    });
    this.req = req;

    req.on("upgrade", (res, socket, head) => {
      if (this.readyState !== WS_CONNECTING) {
        socket.destroy();
        return;
      }

      const acceptHeader = res.headers["sec-websocket-accept"];
      if (acceptHeader !== expectedAccept) {
        socket.destroy();
        this.fail(new Error("WebSocket handshake rejected: invalid Sec-WebSocket-Accept header."));
        return;
      }

      this.socket = socket;
      this.readyState = WS_OPEN;

      socket.on("data", (chunk: Buffer) => {
        this.handleSocketData(chunk);
      });
      socket.on("error", (err) => {
        this.fail(err instanceof Error ? err : new Error(String(err)));
      });
      socket.on("close", () => {
        this.finishClose();
      });

      for (const listener of [...this.openListeners]) {
        listener();
      }

      if (head.length > 0) {
        this.handleSocketData(head);
      }
    });

    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let finished = false;
      const finalize = (): void => {
        if (finished) {
          return;
        }
        finished = true;
        const bodyText = Buffer.concat(chunks).toString("utf8");
        const error = createDesktopBridgeHttpError({
          redactHostErrors: options.redactHostErrors === true,
          statusCode: res.statusCode ?? 500,
          statusText: res.statusMessage ?? "",
          bodyText,
          path: parsed.pathname,
          ...(options.tabId !== undefined ? { tabId: options.tabId } : {}),
        });
        this.fail(error);
      };

      res.on("data", (chunk: Buffer | string) => {
        if (finished) {
          return;
        }
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        const remaining = MAX_ERROR_RESPONSE_BODY_BYTES - totalBytes;
        if (remaining <= 0) {
          res.destroy();
          finalize();
          return;
        }
        if (buf.length > remaining) {
          chunks.push(buf.subarray(0, remaining));
          totalBytes += remaining;
          res.destroy();
          finalize();
          return;
        }
        chunks.push(buf);
        totalBytes += buf.length;
      });
      res.on("end", finalize);
      res.on("close", finalize);
    });

    req.on("error", (err) => {
      this.fail(err instanceof Error ? err : new Error(String(err)));
    });

    req.end();
  }

  send(data: string): void {
    if (this.readyState !== WS_OPEN || this.socket === undefined) {
      throw new Error("WebSocket is not open.");
    }
    this.socket.write(encodeClientFrame(0x1, Buffer.from(data, "utf8")));
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === WS_CLOSED || this.readyState === WS_CLOSING) {
      return;
    }
    if (this.readyState === WS_CONNECTING) {
      this.readyState = WS_CLOSED;
      this.req?.destroy();
      this.finishClose();
      return;
    }

    this.readyState = WS_CLOSING;
    if (this.socket !== undefined && !this.socket.destroyed) {
      const reasonBuf =
        reason !== undefined ? truncateUtf8Bytes(reason, MAX_CLOSE_REASON_BYTES) : Buffer.alloc(0);
      const payload =
        code !== undefined
          ? Buffer.concat([Buffer.from([(code >> 8) & 0xff, code & 0xff]), reasonBuf])
          : Buffer.alloc(0);
      try {
        this.socket.write(encodeClientFrame(0x8, payload));
      } catch {
        // Ignore write failures during shutdown.
      }
      this.socket.end();
      this.socket.destroy();
    }
    this.finishClose();
  }

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(
    type: "message",
    listener: (event: NativeCdpTransportMessageEvent) => void,
  ): void;
  addEventListener(type: "error", listener: (event: NativeCdpErrorEvent) => void): void;
  addEventListener(type: "close", listener: (event?: NativeCdpCloseEvent) => void): void;
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener:
      | (() => void)
      | ((event: NativeCdpTransportMessageEvent) => void)
      | ((event: NativeCdpErrorEvent) => void)
      | ((event?: NativeCdpCloseEvent) => void),
  ): void {
    switch (type) {
      case "open":
        this.openListeners.add(listener as () => void);
        break;
      case "message":
        this.messageListeners.add(listener as (event: NativeCdpTransportMessageEvent) => void);
        break;
      case "error":
        this.errorListeners.add(listener as (event: NativeCdpErrorEvent) => void);
        break;
      case "close":
        this.closeListeners.add(listener as (event?: NativeCdpCloseEvent) => void);
        break;
    }
  }

  removeEventListener(type: "open", listener: () => void): void;
  removeEventListener(
    type: "message",
    listener: (event: NativeCdpTransportMessageEvent) => void,
  ): void;
  removeEventListener(type: "error", listener: (event: NativeCdpErrorEvent) => void): void;
  removeEventListener(type: "close", listener: (event?: NativeCdpCloseEvent) => void): void;
  removeEventListener(
    type: "open" | "message" | "error" | "close",
    listener:
      | (() => void)
      | ((event: NativeCdpTransportMessageEvent) => void)
      | ((event: NativeCdpErrorEvent) => void)
      | ((event?: NativeCdpCloseEvent) => void),
  ): void {
    switch (type) {
      case "open":
        this.openListeners.delete(listener as () => void);
        break;
      case "message":
        this.messageListeners.delete(listener as (event: NativeCdpTransportMessageEvent) => void);
        break;
      case "error":
        this.errorListeners.delete(listener as (event: NativeCdpErrorEvent) => void);
        break;
      case "close":
        this.closeListeners.delete(listener as (event?: NativeCdpCloseEvent) => void);
        break;
    }
  }

  private handleSocketData(chunk: Buffer): void {
    this.receiveBuffer =
      this.receiveBuffer.length === 0 ? chunk : Buffer.concat([this.receiveBuffer, chunk]);

    while (this.receiveBuffer.length >= 2) {
      const byte0 = this.receiveBuffer[0] ?? 0;
      const byte1 = this.receiveBuffer[1] ?? 0;
      const fin = (byte0 & 0x80) !== 0;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLength = byte1 & 0x7f;
      let offset = 2;

      if (payloadLength === 126) {
        if (this.receiveBuffer.length < 4) return;
        payloadLength = this.receiveBuffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLength === 127) {
        if (this.receiveBuffer.length < 10) return;
        const bigLen = this.receiveBuffer.readBigUInt64BE(2);
        if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
          this.fail(new Error("WebSocket frame exceeds maximum supported size."));
          return;
        }
        payloadLength = Number(bigLen);
        offset = 10;
      }

      const maskLength = masked ? 4 : 0;
      const frameEnd = offset + maskLength + payloadLength;
      if (this.receiveBuffer.length < frameEnd) {
        return;
      }

      let payload = this.receiveBuffer.subarray(offset + maskLength, frameEnd);
      if (masked) {
        const maskKey = this.receiveBuffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLength);
        for (let i = 0; i < payloadLength; i += 1) {
          unmasked[i] = (payload[i] ?? 0) ^ (maskKey[i & 3] ?? 0);
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }

      this.receiveBuffer = this.receiveBuffer.subarray(frameEnd);
      this.handleFrame(fin, opcode, payload);
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    // Control frames (0x8 close, 0x9 ping, 0xA pong)
    if (opcode === 0x9) {
      if (this.readyState === WS_OPEN && this.socket !== undefined && !this.socket.destroyed) {
        this.socket.write(encodeClientFrame(0xa, payload));
      }
      return;
    }
    if (opcode === 0xa) {
      return;
    }
    if (opcode === 0x8) {
      if (payload.length >= 2) {
        this.closeCode = payload.readUInt16BE(0);
        this.closeReason = payload.subarray(2).toString("utf8");
      }
      if (this.readyState === WS_OPEN && this.socket !== undefined && !this.socket.destroyed) {
        try {
          this.socket.write(encodeClientFrame(0x8, payload.subarray(0, 2)));
        } catch {
          // Ignore close echo write errors.
        }
      }
      this.socket?.destroy();
      this.finishClose();
      return;
    }

    // Data frames (0x0 continuation, 0x1 text, 0x2 binary)
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        this.emitMessage(opcode, payload);
      } else {
        this.fragmentedOpcode = opcode;
        this.fragmentedChunks = [payload];
      }
      return;
    }

    if (opcode === 0x0 && this.fragmentedOpcode !== undefined) {
      this.fragmentedChunks.push(payload);
      if (fin) {
        const assembled = Buffer.concat(this.fragmentedChunks);
        const originalOpcode = this.fragmentedOpcode;
        this.fragmentedOpcode = undefined;
        this.fragmentedChunks = [];
        this.emitMessage(originalOpcode, assembled);
      }
    }
  }

  private emitMessage(opcode: number, payload: Buffer): void {
    const data: unknown = opcode === 0x1 ? payload.toString("utf8") : payload;
    const event: NativeCdpTransportMessageEvent = { data };
    for (const listener of [...this.messageListeners]) {
      listener(event);
    }
  }

  private fail(error: Error): void {
    if (this.closedEmitted) {
      return;
    }
    this.readyState = WS_CLOSED;
    this.signal?.removeEventListener("abort", this.onAbort);
    this.req?.destroy();
    this.socket?.destroy();

    const errorEvent = createErrorEvent(error);
    for (const listener of [...this.errorListeners]) {
      listener(errorEvent);
    }
    this.finishClose();
  }

  private finishClose(): void {
    if (this.closedEmitted) {
      return;
    }
    this.closedEmitted = true;
    this.readyState = WS_CLOSED;
    this.signal?.removeEventListener("abort", this.onAbort);
    const closeEvent: NativeCdpCloseEvent = {
      ...(this.closeCode !== undefined ? { code: this.closeCode } : {}),
      ...(this.closeReason !== undefined ? { reason: this.closeReason } : {}),
    };
    for (const listener of [...this.closeListeners]) {
      listener(closeEvent);
    }
  }
}

export function createAuthenticatedWebSocket(
  url: string,
  options: AuthenticatedWebSocketOptions = {},
): AuthenticatedWebSocket {
  return new AuthenticatedWebSocket(url, options);
}

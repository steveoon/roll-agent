import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { openExternalUrl } from "../../utils/open-url.ts";
import type { ChatRound } from "./clipboard-copy.ts";
import { shareBlocks, type ShareBlock } from "./markdown-text.ts";

export interface ShareSessionPayload {
  readonly rounds: readonly ChatRound[];
  readonly model?: string;
}

export interface SharePreviewOptions {
  readonly initialTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly maxLifetimeMs?: number;
}

interface ShareRoundDocument {
  readonly id: number;
  readonly question: string;
  readonly blocks: readonly ShareBlock[];
  readonly maskedSecrets: number;
}

interface ShareDocument {
  readonly model: string;
  readonly createdAt: string;
  readonly maskedSecrets: number;
  readonly rounds: readonly ShareRoundDocument[];
}

const KNOWN_SECRET_PREFIX_RE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g;
const BEARER_SECRET_RE = /\b(bearer\s+)([A-Za-z0-9._+/=-]{6,})/gi;
const KEY_VALUE_SECRET_RE =
  /(\b[\w-]*(?:token|password|passwd|secret|api[_-]?key)["']?\s*[:=]\s*)(?:"([^"\r\n\s]{4,})"|'([^'\r\n\s]{4,})'|([A-Za-z0-9._/+:@~-]{4,}))/gi;
const BENIGN_SECRET_VALUES = new Set([
  "true",
  "false",
  "null",
  "undefined",
  "none",
  "empty",
  "string",
  "number",
  "boolean",
  "object",
  "redacted",
  "masked",
  "placeholder",
]);

function isBenignAssignedValue(value: string): boolean {
  if (/^•+$/.test(value)) return true;
  if (/^\d{1,7}$/.test(value)) return true;
  return BENIGN_SECRET_VALUES.has(value.toLowerCase());
}

// Best effort only. The preview lets the user review, hide, and edit what remains.
function mask(text: string): { readonly text: string; readonly maskedSecrets: number } {
  const home = homedir();
  let output = home.length > 1 ? text.replaceAll(home, "~") : text;
  let maskedSecrets = 0;

  // 1. Key-value credential assignments (preserve surrounding quotes and trailing punctuation/JSON)
  output = output.replace(
    KEY_VALUE_SECRET_RE,
    (match, prefix: string, dqVal?: string, sqVal?: string, bareVal?: string) => {
      const value = dqVal ?? sqVal ?? bareVal ?? "";
      if (!value || isBenignAssignedValue(value)) {
        return match;
      }
      maskedSecrets += 1;
      if (dqVal !== undefined) return `${prefix}"••••"`;
      if (sqVal !== undefined) return `${prefix}'••••'`;
      return `${prefix}••••`;
    },
  );

  // 2. Bearer authorization tokens
  output = output.replace(BEARER_SECRET_RE, (match, prefix: string, token: string) => {
    if (isBenignAssignedValue(token)) return match;
    maskedSecrets += 1;
    return `${prefix}••••`;
  });

  // 3. Standalone high-confidence API/cloud token prefixes
  output = output.replace(KNOWN_SECRET_PREFIX_RE, () => {
    maskedSecrets += 1;
    return "••••";
  });

  return { text: output, maskedSecrets };
}

function formatDate(now: Date): string {
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}.${month}.${day}`;
}

export function buildShareDocument(payload: ShareSessionPayload, now = new Date()): ShareDocument {
  let maskedSecrets = 0;
  const rounds: ShareRoundDocument[] = payload.rounds.map((round, index) => {
    let roundMasked = 0;
    const maskedQuestion = mask(round.question);
    roundMasked += maskedQuestion.maskedSecrets;
    const maskedReplies = round.replies.map((reply) => {
      const masked = mask(reply);
      roundMasked += masked.maskedSecrets;
      return masked.text;
    });
    maskedSecrets += roundMasked;
    const blocks = maskedReplies.flatMap((reply) => shareBlocks(reply));
    return {
      id: index + 1,
      question: maskedQuestion.text,
      blocks,
      maskedSecrets: roundMasked,
    };
  });
  return {
    model: payload.model?.trim() ?? "",
    createdAt: formatDate(now),
    maskedSecrets,
    rounds,
  };
}

export async function openSharePreview(
  payload: ShareSessionPayload,
  open: (url: string) => Promise<void> = openExternalUrl,
  options?: SharePreviewOptions,
): Promise<void> {
  const template = await readFile(new URL("../../../../share.html", import.meta.url), "utf8");
  const documentData = buildShareDocument(payload);
  const nonce = randomUUID();
  const html = template
    .replaceAll("ROLL_NONCE", nonce)
    .replace("ROLL_SHARE_DATA", () => JSON.stringify(documentData).replaceAll("<", "\\u003c"));

  // Local loopback only. Keep the conversation out of URLs, logs, and temporary files.
  // Allow short-lived refreshes on the same secret path bounded by a hard max lifetime.
  const initialTimeoutMs = options?.initialTimeoutMs ?? 60_000;
  const idleTimeoutMs = options?.idleTimeoutMs ?? 5 * 60_000;
  const maxLifetimeMs = options?.maxLifetimeMs ?? 30 * 60_000;
  const path = "/" + randomUUID();
  let idleTimer: NodeJS.Timeout | undefined;
  let maxTimer: NodeJS.Timeout | undefined;
  let closed = false;

  const closeNow = (): void => {
    if (closed) return;
    closed = true;
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (maxTimer !== undefined) clearTimeout(maxTimer);
    server.close();
  };

  const scheduleIdleClose = (ms: number): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (ms <= 0) {
      closeNow();
      return;
    }
    idleTimer = setTimeout(closeNow, ms).unref();
  };

  const server = createServer((req, res) => {
    const fetchSite = req.headers["sec-fetch-site"];
    if (
      closed ||
      req.method !== "GET" ||
      req.url !== path ||
      req.headers.host !== "127.0.0.1:" + String(req.socket.localPort) ||
      fetchSite === "cross-site"
    ) {
      res.writeHead(404, { Connection: "close" }).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy":
        "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'nonce-" +
        nonce +
        "'",
      Connection: "close",
    });
    res.end(html);
    scheduleIdleClose(idleTimeoutMs);
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  scheduleIdleClose(initialTimeoutMs);
  if (maxLifetimeMs > 0) {
    maxTimer = setTimeout(closeNow, maxLifetimeMs).unref();
  }
  server.once("close", () => {
    closed = true;
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (maxTimer !== undefined) clearTimeout(maxTimer);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("无可用的本机分享地址");
    await open("http://127.0.0.1:" + String(address.port) + path);
  } catch (error) {
    closeNow();
    throw error;
  }
}

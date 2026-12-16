import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { openExternalUrl } from "../../utils/open-url.ts";
import type { ChatRound } from "./clipboard-copy.ts";
import { shareBlocks } from "./markdown-text.ts";

// Best effort only. The preview lets the user review and edit what remains.
function mask(text: string): string {
  const home = homedir();
  return (home.length > 1 ? text.replaceAll(home, "~") : text)
    .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_[\w-]{16,}|github_pat_[\w-]{16,})\b/gi, "••••")
    .replace(/\b(bearer\s+)[\w.+/=-]+/gi, "$1••••")
    .replace(/(\b[\w-]*(?:token|password|secret|api[_-]?key)["']?\s*[:=]\s*)[^\r\n]+/gi, "$1••••");
}

export async function openSharePreview(
  round: ChatRound,
  open: (url: string) => Promise<void> = openExternalUrl,
): Promise<void> {
  const template = await readFile(new URL("../../../../share.html", import.meta.url), "utf8");
  const turn = {
    question: mask(round.question),
    blocks: round.replies.flatMap((reply) => shareBlocks(mask(reply))),
  };
  const nonce = randomUUID();
  const html = template
    .replaceAll("ROLL_NONCE", nonce)
    .replace("ROLL_SHARE_DATA", () => JSON.stringify(turn).replaceAll("<", "\\u003c"));

  // One local navigation. Keep the conversation out of URLs, logs and temporary files.
  const path = "/" + randomUUID();
  let consumed = false;
  const server = createServer((req, res) => {
    if (
      consumed ||
      req.method !== "GET" ||
      req.url !== path ||
      req.headers.host !== "127.0.0.1:" + req.socket.localPort
    ) {
      res.writeHead(404, { Connection: "close" }).end();
      return;
    }
    consumed = true;
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-" +
        nonce +
        "'",
      Connection: "close",
    });
    res.end(html);
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  const timer = setTimeout(() => server.close(), 60_000).unref();
  server.once("close", () => clearTimeout(timer));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("无可用的本机分享地址");
    await open("http://127.0.0.1:" + address.port + path);
  } catch (error) {
    server.close();
    throw error;
  }
}

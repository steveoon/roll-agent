import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export type MarkdownLink =
  | { readonly kind: "web"; readonly url: string }
  | { readonly kind: "local"; readonly path: string };

const unsafeText = /[\p{Cc}\p{Bidi_Control}]/u;

/** Classify the actual Markdown destination, never its (possibly misleading) label. No I/O. */
export function parseMarkdownLink(href: string): MarkdownLink | undefined {
  if (!href || href.length > 8192 || unsafeText.test(href) || href.startsWith("#")) return;
  try {
    if (/^https?:\/\//iu.test(href)) {
      if (href.includes("\\")) return;
      const url = new URL(href);
      if (url.username || url.password) return;
      return { kind: "web", url: url.href };
    }

    let path: string;
    if (/^file:\/\//iu.test(href)) {
      const url = new URL(href);
      if (url.host || url.search) return;
      path = fileURLToPath(url);
    } else {
      const local = href.split(/[?#]/u, 1)[0];
      if (!local) return;
      path = decodeURIComponent(local);
    }
    // Reject URI schemes before stripping :line so tel:123 cannot become a local path.
    const drivePath = process.platform === "win32" && /^[a-z]:[\\/]/iu.test(path);
    const sourceRef = /^[^:/\\]+\.[\w-]+:\d+(?:[:-]\d+)?$/u.test(path);
    if (!drivePath && !sourceRef && /^[a-z][a-z\d+.-]*:/iu.test(path)) return;
    path = path.replace(/:\d+(?:[:-]\d+)?$/u, "");
    if (!path || unsafeText.test(path) || /^[\\/]{2}/u.test(path)) return;
    if (path.startsWith("~/")) path = resolve(homedir(), path.slice(2));
    const absolute = resolve(path);
    if (/^[\\/]{2}/u.test(absolute)) return;
    return { kind: "local", path: absolute };
  } catch {
    return undefined;
  }
}

export function markdownLinkHint(link: MarkdownLink): string {
  if (link.kind === "web") return `浏览器打开 · ${link.url}`;
  return `${process.platform === "darwin" ? "访达" : "文件管理器"}中定位 · ${link.path}`;
}

const run = promisify(execFile);

/** Never hand an untrusted URL to cmd/start, or a file to its associated application. */
export async function openMarkdownLink(
  link: MarkdownLink,
  platform: NodeJS.Platform = process.platform,
  launch: (command: string, args: string[]) => Promise<void> = async (command, args) => {
    await run(command, args, { windowsHide: true, timeout: 10_000 });
  },
): Promise<void> {
  if (link.kind === "web") {
    if (platform === "win32") {
      return launch("rundll32.exe", ["url.dll,FileProtocolHandler", link.url]);
    }
    return launch(platform === "darwin" ? "open" : "xdg-open", [link.url]);
  }
  const path = link.path;
  const directory = (await lstat(path)).isDirectory();
  if (platform === "darwin") {
    return launch("open", directory ? ["-a", "Finder", path] : ["-R", path]);
  }
  if (platform === "win32") {
    return launch("explorer.exe", directory ? [path] : ["/select,", path]);
  }
  return launch("xdg-open", [directory ? path : dirname(path)]);
}

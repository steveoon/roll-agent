import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { resolveCorePackageRoot } from "./package-root.ts";

export function bundledWindowsServerPath(
  packageRoot = resolveCorePackageRoot(import.meta.dirname, "../.."),
  arch: NodeJS.Architecture = process.arch,
): string {
  const relative = join(`win32-${arch}`, "Roll Server.exe");
  const prebuilt = join(packageRoot, "native", "prebuilt", relative);
  return existsSync(prebuilt) ? prebuilt : join(packageRoot, "dist", "native", relative);
}

export interface WindowsServerHost {
  readonly executablePath: string;
  readonly digest: string;
  readonly bytes: Buffer;
}

// Resolve without installing. Status and update --check must never modify the user's files.
export function resolveWindowsServerHost(
  source = bundledWindowsServerPath(),
  directory = join(homedir(), ".roll-agent", "scheduler", "server"),
): WindowsServerHost {
  if (!existsSync(source)) throw new Error(`未找到 Windows 调度宿主 ${source}，请重新安装 Roll`);
  const bytes = readFileSync(source);
  const digest = createHash("sha256").update(bytes).digest("hex");
  return {
    executablePath: join(directory, `Roll Server-${digest.slice(0, 16)}.exe`),
    digest,
    bytes,
  };
}

export function windowsServerArguments(executablePath: string, logPath: string): string[] {
  return [executablePath, "--retry-ms=60000", "--log-file", logPath, "--"];
}

// Never overwrite a running image. Prepare the new copy before stopping the old task.
export async function withWindowsServerHost<T>(
  host: WindowsServerHost,
  install: () => Promise<T>,
): Promise<T> {
  const { executablePath, bytes } = host;
  const directory = dirname(executablePath);
  if (!existsSync(executablePath) || !readFileSync(executablePath).equals(bytes)) {
    mkdirSync(directory, { recursive: true });
    const temp = `${executablePath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, bytes, { flag: "wx" });
      renameSync(temp, executablePath);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  const installed = await install();
  // Only after the new daemon's handshake and metadata commit. A still-locked
  // old image can be collected on the next successful install.
  const files = await readdir(directory).catch(() => []);
  for (const name of files) {
    if (!/^Roll Server-[0-9a-f]{16}\.exe$/u.test(name)) continue;
    const path = join(directory, name);
    if (path !== executablePath) await unlink(path).catch(() => undefined);
  }
  return installed;
}

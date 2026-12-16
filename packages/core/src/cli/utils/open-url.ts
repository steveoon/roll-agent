import { spawn } from "node:child_process";

interface ExternalOpenCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export function getExternalOpenCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): ExternalOpenCommand {
  if (platform === "darwin") return { command: "open", args: [url] };
  if (platform === "win32") {
    return { command: "cmd.exe", args: ["/d", "/s", "/c", "start", "", url] };
  }
  return { command: "xdg-open", args: [url] };
}

export function openExternalUrl(url: string): Promise<void> {
  const command = getExternalOpenCommand(url);
  return new Promise((resolve, reject) => {
    const child = spawn(command.command, [...command.args], {
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command.command} 退出码：${String(code)}`));
    });
  });
}

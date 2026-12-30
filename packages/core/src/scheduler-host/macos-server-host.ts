import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { createConnection } from "node:net";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { installedRollServerAppPath, rollServerExecutablePath } from "./paths.ts";
import { SCHEDULER_SERVICE_RESTART_COMMAND } from "./service-binary.ts";

const execFileAsync = promisify(execFile);

export const ROLL_SERVER_BUNDLE_ID = "com.roll-agent.server" as const;
export const ROLL_SERVER_DISPLAY_NAME = "Roll Server" as const;

export const MACOS_ACCESSIBILITY_STATES = {
  full: "full",
  partial: "partial",
  denied: "denied",
} as const;
export type MacOsAccessibilityState =
  (typeof MACOS_ACCESSIBILITY_STATES)[keyof typeof MACOS_ACCESSIBILITY_STATES];

export const MACOS_SCREEN_RECORDING_STATES = {
  granted: "granted",
  denied: "denied",
} as const;
export type MacOsScreenRecordingState =
  (typeof MACOS_SCREEN_RECORDING_STATES)[keyof typeof MACOS_SCREEN_RECORDING_STATES];

export const MACOS_HOST_PERMISSION_SOURCES = {
  liveSocket: "live-socket",
  standaloneProbe: "standalone-probe",
  unavailable: "unavailable",
} as const;
export type MacOsHostPermissionSource =
  (typeof MACOS_HOST_PERMISSION_SOURCES)[keyof typeof MACOS_HOST_PERMISSION_SOURCES];

export const MACOS_REQUESTABLE_PERMISSIONS = {
  accessibility: "accessibility",
  screenRecording: "screen-recording",
} as const;
export type MacOsRequestablePermission =
  (typeof MACOS_REQUESTABLE_PERMISSIONS)[keyof typeof MACOS_REQUESTABLE_PERMISSIONS];

export interface MacOsHostPermissions {
  readonly source: MacOsHostPermissionSource;
  readonly platform: "darwin";
  readonly osMajorVersion?: number;
  readonly bundleId: string;
  readonly displayName: string;
  readonly appPath?: string;
  readonly executablePath?: string;
  readonly pid?: number;
  readonly signingMode?: "signed" | "adhoc" | "unsigned";
  readonly accessibility: MacOsAccessibilityState;
  readonly accessibilityDetail?: string;
  readonly screenRecording: MacOsScreenRecordingState;
  readonly screenLocked: boolean;
  readonly checkedAt: string;
  readonly readyForDesktopAutomation: boolean;
  readonly error?: string;
}

export function resolveRollServerAppDir(executablePath: string | undefined): string | undefined {
  if (executablePath === undefined) {
    return undefined;
  }
  const trimmed = executablePath.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.endsWith(".app")) {
    return trimmed;
  }
  const marker = "/Contents/MacOS/";
  const idx = trimmed.lastIndexOf(marker);
  if (idx > 0) {
    const candidate = trimmed.slice(0, idx);
    if (candidate.endsWith(".app")) {
      return candidate;
    }
  }
  return undefined;
}

export interface ResolvedRollServerBundle {
  readonly appDir: string;
  readonly executablePath: string;
  readonly digest: string;
}

export interface SyncedRollServerBundle extends ResolvedRollServerBundle {
  readonly updated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeAccessibilityState(value: unknown): MacOsAccessibilityState {
  if (value === MACOS_ACCESSIBILITY_STATES.full) return MACOS_ACCESSIBILITY_STATES.full;
  if (value === MACOS_ACCESSIBILITY_STATES.partial) return MACOS_ACCESSIBILITY_STATES.partial;
  return MACOS_ACCESSIBILITY_STATES.denied;
}

function normalizeScreenRecordingState(value: unknown): MacOsScreenRecordingState {
  return value === MACOS_SCREEN_RECORDING_STATES.granted
    ? MACOS_SCREEN_RECORDING_STATES.granted
    : MACOS_SCREEN_RECORDING_STATES.denied;
}

function normalizeSigningMode(value: unknown): "signed" | "adhoc" | "unsigned" | undefined {
  if (value === "signed" || value === "adhoc" || value === "unsigned") {
    return value;
  }
  return undefined;
}

export function computeRollServerBundleDigest(appDir: string): string | undefined {
  const executablePath = rollServerExecutablePath(appDir);
  const plistPath = join(appDir, "Contents", "Info.plist");
  if (!existsSync(executablePath) || !existsSync(plistPath)) {
    return undefined;
  }
  const hash = createHash("sha256");
  hash.update(readFileSync(executablePath));
  hash.update(Buffer.from([0]));
  hash.update(readFileSync(plistPath));
  const iconPath = join(appDir, "Contents", "Resources", "AppIcon.icns");
  if (existsSync(iconPath)) {
    hash.update(Buffer.from([0]));
    hash.update(readFileSync(iconPath));
  }
  return hash.digest("hex");
}

function candidateBundledAppDirs(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const candidates: string[] = [];
  const envOverride = env["ROLL_SERVER_APP_PATH"]?.trim();
  if (envOverride) {
    candidates.push(resolve(envOverride));
  }
  const corePackageRoot = resolve(import.meta.dirname, "..", "..");
  candidates.push(
    join(corePackageRoot, "dist", "native", "darwin", "Roll Server.app"),
    join(corePackageRoot, "native", "prebuilt", "darwin", "Roll Server.app"),
  );
  return candidates;
}

export function resolveBundledRollServerApp(
  options: { readonly env?: NodeJS.ProcessEnv; readonly platform?: NodeJS.Platform } = {},
): ResolvedRollServerBundle | undefined {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return undefined;
  }
  for (const appDir of candidateBundledAppDirs(options.env)) {
    const digest = computeRollServerBundleDigest(appDir);
    if (digest !== undefined) {
      return {
        appDir,
        executablePath: rollServerExecutablePath(appDir),
        digest,
      };
    }
  }
  return undefined;
}

export function resolveInstalledRollServerApp(
  options: { readonly homeDir?: string; readonly platform?: NodeJS.Platform } = {},
): ResolvedRollServerBundle | undefined {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return undefined;
  }
  const appDir = installedRollServerAppPath(options.homeDir);
  const digest = computeRollServerBundleDigest(appDir);
  if (digest === undefined) {
    return undefined;
  }
  return {
    appDir,
    executablePath: rollServerExecutablePath(appDir),
    digest,
  };
}

// Older tarballs shipped RollServer as 0644. Only repair the per-user copy,
// including when the content digest matches and the bundle will not be replaced.
function ensureRollServerExecutable(appDir: string): void {
  const executable = rollServerExecutablePath(appDir);
  const stat = lstatSync(executable);
  if (!stat.isFile()) {
    throw new Error(`RollServer 必须是普通文件（${executable}）`);
  }
  try {
    if ((stat.mode & 0o100) === 0) {
      chmodSync(executable, 0o755);
    }
    accessSync(executable, constants.X_OK);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`无法为 Roll Server 设置执行权限（${detail}）`, { cause: error });
  }
}

/**
 * Sync the bundled `Roll Server.app` into a stable per-user path (`~/Library/Application Support/Roll/Roll Server.app`).
 * Skips rewriting when the installed digest already matches to avoid unnecessary TCC churn.
 */
export function syncInstalledRollServerApp(
  options: {
    readonly homeDir?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
  } = {},
): SyncedRollServerBundle | undefined {
  const bundled = resolveBundledRollServerApp(options);
  if (bundled === undefined) {
    return undefined;
  }
  const targetAppDir = installedRollServerAppPath(options.homeDir);
  const existingDigest = computeRollServerBundleDigest(targetAppDir);
  if (existingDigest === bundled.digest) {
    ensureRollServerExecutable(targetAppDir);
    return {
      appDir: targetAppDir,
      executablePath: rollServerExecutablePath(targetAppDir),
      digest: bundled.digest,
      updated: false,
    };
  }
  const parentDir = dirname(targetAppDir);
  mkdirSync(parentDir, { recursive: true, mode: 0o755 });
  const stagingAppDir = join(parentDir, `.Roll Server.${randomUUID()}.tmp.app`);
  const backupAppDir = join(parentDir, `.Roll Server.${randomUUID()}.bak.app`);
  try {
    cpSync(bundled.appDir, stagingAppDir, { recursive: true, force: true });
    ensureRollServerExecutable(stagingAppDir);
    const hadExisting = existsSync(targetAppDir);
    if (hadExisting) {
      renameSync(targetAppDir, backupAppDir);
    }
    try {
      renameSync(stagingAppDir, targetAppDir);
    } catch (swapError) {
      if (hadExisting && existsSync(backupAppDir) && !existsSync(targetAppDir)) {
        renameSync(backupAppDir, targetAppDir);
      }
      throw swapError;
    }
    if (existsSync(backupAppDir)) {
      rmSync(backupAppDir, { recursive: true, force: true });
    }
  } catch (error) {
    rmSync(stagingAppDir, { recursive: true, force: true });
    throw error;
  }
  return {
    appDir: targetAppDir,
    executablePath: rollServerExecutablePath(targetAppDir),
    digest: bundled.digest,
    updated: true,
  };
}

function parsePermissionSnapshot(
  raw: unknown,
  source: MacOsHostPermissionSource,
  options: { readonly includeAppPath?: boolean } = {},
): MacOsHostPermissions | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const accessibility = normalizeAccessibilityState(raw["accessibility"]);
  const screenRecording = normalizeScreenRecordingState(raw["screenRecording"]);
  const bundleId = asString(raw["bundleId"]) ?? ROLL_SERVER_BUNDLE_ID;
  const displayName = asString(raw["displayName"]) ?? ROLL_SERVER_DISPLAY_NAME;
  const executablePath = asString(raw["executablePath"]);
  const appPath =
    options.includeAppPath === false
      ? undefined
      : (resolveRollServerAppDir(asString(raw["appPath"])) ??
        resolveRollServerAppDir(executablePath));
  const osMajorVersion = asNumber(raw["osMajorVersion"]);
  const pid = asNumber(raw["pid"]);
  const signingMode = normalizeSigningMode(raw["signingMode"]);
  const accessibilityDetail = asString(raw["accessibilityDetail"]);
  const screenLocked = raw["screenLocked"] === true;
  const checkedAt = asString(raw["checkedAt"]) ?? new Date().toISOString();

  return {
    source,
    platform: "darwin",
    ...(osMajorVersion !== undefined ? { osMajorVersion } : {}),
    bundleId,
    displayName,
    ...(appPath !== undefined ? { appPath } : {}),
    ...(executablePath !== undefined ? { executablePath } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(signingMode !== undefined ? { signingMode } : {}),
    accessibility,
    ...(accessibilityDetail !== undefined ? { accessibilityDetail } : {}),
    screenRecording,
    screenLocked,
    checkedAt,
    readyForDesktopAutomation:
      accessibility === MACOS_ACCESSIBILITY_STATES.full &&
      screenRecording === MACOS_SCREEN_RECORDING_STATES.granted,
  };
}

function sendControlSocketRequest(
  socketPath: string,
  payload: Readonly<Record<string, unknown>>,
  timeoutMs: number,
): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    if (!existsSync(socketPath)) {
      resolve(undefined);
      return;
    }
    let settled = false;
    const finish = (value: Record<string, unknown> | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    let raw = "";
    socket.on("connect", () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on("data", (chunk) => {
      raw += chunk.toString("utf8");
      if (raw.includes("\n")) {
        try {
          const parsed = JSON.parse(raw.trim()) as unknown;
          finish(isRecord(parsed) ? parsed : undefined);
        } catch {
          finish(undefined);
        }
      }
    });
    socket.on("end", () => {
      if (raw.trim().length === 0) {
        finish(undefined);
        return;
      }
      try {
        const parsed = JSON.parse(raw.trim()) as unknown;
        finish(isRecord(parsed) ? parsed : undefined);
      } catch {
        finish(undefined);
      }
    });
    socket.on("error", () => finish(undefined));
  });
}

function unavailablePermissions(error: string): MacOsHostPermissions {
  return {
    source: MACOS_HOST_PERMISSION_SOURCES.unavailable,
    platform: "darwin",
    bundleId: ROLL_SERVER_BUNDLE_ID,
    displayName: ROLL_SERVER_DISPLAY_NAME,
    accessibility: MACOS_ACCESSIBILITY_STATES.denied,
    screenRecording: MACOS_SCREEN_RECORDING_STATES.denied,
    screenLocked: false,
    checkedAt: new Date().toISOString(),
    readyForDesktopAutomation: false,
    error,
  };
}

export async function probeMacOsHostPermissions(
  options: {
    readonly controlSocketPath?: string;
    readonly installedAppExecutablePath?: string;
    readonly allowStandaloneFallback?: boolean;
    readonly timeoutMs?: number;
    readonly platform?: NodeJS.Platform;
  } = {},
): Promise<MacOsHostPermissions | undefined> {
  if ((options.platform ?? process.platform) !== "darwin") {
    return undefined;
  }
  const timeoutMs = options.timeoutMs ?? 2_500;
  if (options.controlSocketPath) {
    const response = await sendControlSocketRequest(
      options.controlSocketPath,
      { action: "probe" },
      timeoutMs,
    );
    if (response?.["ok"] === true) {
      const parsed = parsePermissionSnapshot(
        response["permissions"],
        MACOS_HOST_PERMISSION_SOURCES.liveSocket,
      );
      if (parsed !== undefined) {
        return parsed;
      }
    }
  }

  if (options.allowStandaloneFallback === false) {
    return unavailablePermissions("后台 Roll Server 未运行或控制通道不可达");
  }

  const installedExecutable =
    options.installedAppExecutablePath ?? resolveInstalledRollServerApp()?.executablePath;
  const usingBundledFallback = installedExecutable === undefined;
  const executable = installedExecutable ?? resolveBundledRollServerApp()?.executablePath;
  if (!executable || !existsSync(executable)) {
    return unavailablePermissions("未找到 Roll Server.app，请运行 roll schedule service install");
  }

  try {
    const { stdout } = await execFileAsync(executable, ["--probe-permissions"], {
      timeout: timeoutMs,
      encoding: "utf8",
    });
    const parsed = parsePermissionSnapshot(
      JSON.parse(stdout.trim()) as unknown,
      MACOS_HOST_PERMISSION_SOURCES.standaloneProbe,
      // Do not surface a temporary package-internal bundle path before Roll Server.app
      // has been synced into ~/Library/Application Support/Roll/Roll Server.app.
      { includeAppPath: !usingBundledFallback },
    );
    return parsed ?? unavailablePermissions("Roll Server 权限探针返回格式无效");
  } catch (error) {
    if (isRecord(error) && error["code"] === "EACCES") {
      // Uninstall can leave the app on disk without a service record to restart.
      const command =
        options.installedAppExecutablePath === undefined
          ? "roll schedule service install"
          : SCHEDULER_SERVICE_RESTART_COMMAND;
      return unavailablePermissions(`Roll Server 缺少执行权限，请运行 ${command} 修复。`);
    }
    return unavailablePermissions(
      `Roll Server 权限探测失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function openMacOsPrivacySettings(
  permission: MacOsRequestablePermission,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform !== "darwin") {
    return false;
  }
  const targetUrl =
    permission === MACOS_REQUESTABLE_PERMISSIONS.accessibility
      ? "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
      : "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
  try {
    await execFileAsync("/usr/bin/open", [targetUrl], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

export async function revealRollServerInFinder(
  appDir: string = installedRollServerAppPath(),
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform !== "darwin" || !existsSync(appDir)) {
    return false;
  }
  try {
    await execFileAsync("/usr/bin/open", ["-R", appDir], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

export async function requestMacOsHostPermission(options: {
  readonly permission: MacOsRequestablePermission;
  readonly openSettings?: boolean;
  readonly controlSocketPath?: string;
  readonly installedAppExecutablePath?: string;
  readonly timeoutMs?: number;
  readonly platform?: NodeJS.Platform;
}): Promise<MacOsHostPermissions | undefined> {
  if ((options.platform ?? process.platform) !== "darwin") {
    return undefined;
  }
  const timeoutMs = options.timeoutMs ?? 4_000;
  const openSettings = options.openSettings ?? true;

  if (options.controlSocketPath) {
    const response = await sendControlSocketRequest(
      options.controlSocketPath,
      {
        action: "request",
        permission: options.permission,
        openSettings,
      },
      timeoutMs,
    );
    if (response?.["ok"] === true) {
      const parsed = parsePermissionSnapshot(
        response["permissions"],
        MACOS_HOST_PERMISSION_SOURCES.liveSocket,
      );
      if (parsed !== undefined) {
        return parsed;
      }
    }
  }

  const executable =
    options.installedAppExecutablePath ??
    resolveInstalledRollServerApp()?.executablePath ??
    syncInstalledRollServerApp()?.executablePath ??
    resolveBundledRollServerApp()?.executablePath;
  if (!executable || !existsSync(executable)) {
    if (openSettings) {
      await openMacOsPrivacySettings(options.permission);
    }
    return unavailablePermissions("未找到 Roll Server.app，请先运行 roll schedule service install");
  }

  try {
    const args = ["--request-permission", options.permission];
    if (openSettings) {
      args.push("--open-settings");
    }
    const { stdout } = await execFileAsync(executable, args, {
      timeout: timeoutMs,
      encoding: "utf8",
    });
    const parsedResponse = JSON.parse(stdout.trim()) as unknown;
    const rawPerms = isRecord(parsedResponse) ? parsedResponse["permissions"] : undefined;
    const parsed = parsePermissionSnapshot(rawPerms, MACOS_HOST_PERMISSION_SOURCES.standaloneProbe);
    return parsed ?? unavailablePermissions("Roll Server 权限请求返回格式无效");
  } catch (error) {
    if (openSettings) {
      await openMacOsPrivacySettings(options.permission);
    }
    return unavailablePermissions(
      `Roll Server 权限请求失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

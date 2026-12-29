import { spawn } from "node:child_process";
import { StructuredToolError } from "@roll-agent/sdk";
import { resolveAgentDesktopBinary, type ResolvedAgentDesktopBinary } from "./binary.ts";

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DesktopDisplay {
  readonly id: string;
  readonly isPrimary: boolean;
  readonly scale: number;
  readonly bounds: Rect;
}

export interface DesktopWindow {
  readonly id: string;
  readonly appName: string;
  readonly title: string;
  readonly pid: number;
  readonly bounds: Rect;
  readonly isFocused: boolean;
  readonly visible: boolean;
  readonly accessible: boolean;
}

export interface DesktopApp {
  readonly name: string;
  readonly bundleId?: string;
  readonly pid: number;
  readonly presentation?: string;
}

export interface DesktopPermissionState {
  readonly state: string;
  readonly detail?: string;
}

export interface DesktopStatusData {
  readonly platform: string;
  readonly version: string;
  readonly permissions: Readonly<Record<string, DesktopPermissionState>>;
  readonly supportedSurfaces: readonly string[];
}

export interface AxNode {
  readonly role: string;
  readonly name?: string;
  readonly value?: string;
  readonly description?: string;
  readonly refId?: string;
  readonly bounds?: Rect;
  readonly actions?: readonly string[];
  readonly states?: readonly string[];
  readonly childrenCount?: number;
  readonly children?: readonly AxNode[];
}

export interface DesktopSnapshotData {
  readonly app: string;
  readonly snapshotId: string;
  readonly refCount: number;
  readonly complete: boolean;
  readonly tree?: AxNode;
}

export interface ScreenshotData {
  readonly path: string;
  readonly format: string;
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
}

export interface CommandRunOptions {
  readonly stdin?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface CommandRunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type ProcessRunner = (
  binaryPath: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  options: CommandRunOptions,
) => Promise<CommandRunResult>;

export interface AgentDesktopEnvelope {
  readonly ok: boolean;
  readonly command?: string;
  readonly data?: unknown;
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    readonly suggestion?: string;
    readonly details?: unknown;
  };
}

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_BYTES = 2 * 1024 * 1024;
const SIGKILL_GRACE_MS = 2_000;

interface AppAliasGroup {
  readonly names: readonly string[];
  readonly bundleId?: string;
}

/** 常见中英文桌面应用别名映射（严格精确匹配组内成员，避免短词误匹配无关应用） */
const APP_ALIASES: readonly AppAliasGroup[] = [
  { names: ["wechat", "weixin", "微信"], bundleId: "com.tencent.xinWeChat" },
  { names: ["wecom", "wxwork", "企业微信"], bundleId: "com.tencent.WeWorkMac" },
  { names: ["finder", "访达"], bundleId: "com.apple.finder" },
  {
    names: ["system settings", "settings", "system preferences", "系统设置", "系统偏好设置"],
    bundleId: "com.apple.systempreferences",
  },
  { names: ["activity monitor", "活动监视器"], bundleId: "com.apple.ActivityMonitor" },
  { names: ["maps", "apple maps", "地图"], bundleId: "com.apple.Maps" },
  { names: ["feishu", "lark", "飞书"], bundleId: "com.electron.lark" },
  { names: ["dingtalk", "钉钉"], bundleId: "com.alibaba.dingtalkmac" },
  { names: ["notes", "备忘录"], bundleId: "com.apple.Notes" },
  { names: ["textedit", "文本编辑"], bundleId: "com.apple.TextEdit" },
  { names: ["calculator", "计算器"], bundleId: "com.apple.calculator" },
  { names: ["mail", "邮件"], bundleId: "com.apple.mail" },
  { names: ["messages", "信息"], bundleId: "com.apple.MobileSMS" },
  { names: ["calendar", "日历"], bundleId: "com.apple.iCal" },
  { names: ["reminders", "提醒事项"], bundleId: "com.apple.reminders" },
  { names: ["photos", "照片"], bundleId: "com.apple.Photos" },
  { names: ["contacts", "通讯录"], bundleId: "com.apple.AddressBook" },
  { names: ["weather", "天气"], bundleId: "com.apple.weather" },
  { names: ["clock", "时钟"], bundleId: "com.apple.clock" },
  { names: ["stocks", "股市"], bundleId: "com.apple.stocks" },
  { names: ["books", "图书"], bundleId: "com.apple.iBooksX" },
  { names: ["freeform", "无边记"], bundleId: "com.apple.freeform" },
  { names: ["shortcuts", "快捷指令"], bundleId: "com.apple.shortcuts" },
  { names: ["voice memos", "语音备忘录"], bundleId: "com.apple.VoiceMemos" },
  { names: ["facetime", "facetime通话"], bundleId: "com.apple.FaceTime" },
  { names: ["app store", "应用商店"], bundleId: "com.apple.AppStore" },
  { names: ["dictionary", "词典"], bundleId: "com.apple.Dictionary" },
  { names: ["disk utility", "磁盘工具"], bundleId: "com.apple.DiskUtility" },
  { names: ["console", "控制台"], bundleId: "com.apple.Console" },
  { names: ["screenshot", "截屏"], bundleId: "com.apple.screencaptureui" },
  { names: ["terminal", "终端"], bundleId: "com.apple.Terminal" },
  { names: ["chrome", "google chrome"], bundleId: "com.google.Chrome" },
  { names: ["safari", "safari浏览器"], bundleId: "com.apple.Safari" },
  { names: ["music", "音乐"], bundleId: "com.apple.Music" },
  { names: ["preview", "预览"], bundleId: "com.apple.Preview" },
  { names: ["quicktime", "quicktime player"], bundleId: "com.apple.QuickTimePlayerX" },
  { names: ["keynote", "keynote讲演"], bundleId: "com.apple.iWork.Keynote" },
  { names: ["pages", "pages文稿"], bundleId: "com.apple.iWork.Pages" },
  { names: ["numbers", "numbers表格"], bundleId: "com.apple.iWork.Numbers" },
  { names: ["vscode", "visual studio code", "code"], bundleId: "com.microsoft.VSCode" },
  {
    names: ["youdao", "youdaodict", "网易有道翻译", "有道翻译"],
    bundleId: "com.youdao.YoudaoDict",
  },
  { names: ["qq"], bundleId: "com.tencent.qq" },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseRect(value: unknown): Rect | undefined {
  if (!isRecord(value)) return undefined;
  const x = asNumber(value["x"]);
  const y = asNumber(value["y"]);
  const width = asNumber(value["width"]);
  const height = asNumber(value["height"]);
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    return undefined;
  }
  return { x, y, width, height };
}

function parseAxNode(value: unknown): AxNode | undefined {
  if (!isRecord(value)) return undefined;
  const role = asString(value["role"]);
  if (!role) return undefined;
  const name = asString(value["name"]);
  const rawVal = value["value"];
  const val =
    typeof rawVal === "string"
      ? rawVal
      : typeof rawVal === "number" || typeof rawVal === "boolean"
        ? String(rawVal)
        : undefined;
  const description = asString(value["description"]);
  const refId = asString(value["ref_id"]);
  const bounds = parseRect(value["bounds"]);
  const actions = Array.isArray(value["available_actions"])
    ? value["available_actions"].filter((item): item is string => typeof item === "string")
    : undefined;
  const states = Array.isArray(value["states"])
    ? value["states"].filter((item): item is string => typeof item === "string")
    : undefined;
  const childrenCount = asNumber(value["children_count"]);
  const children = Array.isArray(value["children"])
    ? value["children"]
        .map((child) => parseAxNode(child))
        .filter((child): child is AxNode => child !== undefined)
    : undefined;

  return {
    role,
    ...(name !== undefined && name.length > 0 ? { name } : {}),
    ...(val !== undefined && val.length > 0 ? { value: val } : {}),
    ...(description !== undefined && description.length > 0 ? { description } : {}),
    ...(refId !== undefined ? { refId } : {}),
    ...(bounds !== undefined ? { bounds } : {}),
    ...(actions !== undefined && actions.length > 0 ? { actions } : {}),
    ...(states !== undefined && states.length > 0 ? { states } : {}),
    ...(childrenCount !== undefined ? { childrenCount } : {}),
    ...(children !== undefined && children.length > 0 ? { children } : {}),
  };
}

export function defaultProcessRunner(
  binaryPath: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  options: CommandRunOptions,
): Promise<CommandRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, [...args], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const terminateChild = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        return;
      }
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already exited.
          }
        }
      }, SIGKILL_GRACE_MS);
      killTimer.unref();
    };

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onAbort = (): void => {
      terminateChild();
      if (options.signal?.reason instanceof StructuredToolError) {
        fail(options.signal.reason);
        return;
      }
      fail(
        new StructuredToolError({
          code: "cancelled",
          message: "桌面操作已被用户取消",
        }),
      );
    };

    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            terminateChild();
            fail(
              new StructuredToolError({
                code: "timeout",
                message: `agent-desktop 命令执行超时（${String(timeoutMs)}ms）`,
              }),
            );
          }, timeoutMs)
        : undefined;

    child.stdin.on("error", () => {
      // 子进程提前退出时写入 stdin 可能触发 EPIPE，忽略以交由 close/error 处理。
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        terminateChild();
        fail(
          new StructuredToolError({
            code: "output_too_large",
            message: `agent-desktop 输出超过大小上限（${String(MAX_STDOUT_BYTES)} 字节）`,
          }),
        );
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= MAX_STDERR_BYTES) {
        stderrChunks.push(chunk);
      }
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        fail(
          new StructuredToolError({
            code: "binary_missing",
            message: `未找到 agent-desktop 可执行文件（${binaryPath}）。请重新安装 @roll-agent/ruyi-agent 或设置 AGENT_DESKTOP_BIN。`,
          }),
        );
        return;
      }
      fail(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code ?? 0,
      });
    });

    if (options.stdin !== undefined) {
      child.stdin.end(options.stdin, "utf8");
    } else {
      child.stdin.end();
    }
  });
}

function parseEnvelope(stdout: string, stderr: string, exitCode: number): AgentDesktopEnvelope {
  const trimmed = stdout.trim();
  const lastLine = trimmed.split(/\r?\n/u).at(-1)?.trim() ?? "";
  if (lastLine.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(lastLine);
      if (isRecord(parsed) && typeof parsed["ok"] === "boolean") {
        return parsed as unknown as AgentDesktopEnvelope;
      }
    } catch {
      // Fall through to full stdout parse.
    }
  }
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed) && typeof parsed["ok"] === "boolean") {
        return parsed as unknown as AgentDesktopEnvelope;
      }
    } catch {
      // Fall through to error.
    }
  }
  throw new StructuredToolError({
    code: "invalid_response",
    message: `agent-desktop 返回非预期输出（exit=${String(exitCode)}）: ${(stderr || trimmed).slice(0, 400)}`,
  });
}

interface ExpandedAppQuery {
  readonly rawLower: string;
  readonly exactNames: ReadonlySet<string>;
  readonly exactBundleIds: ReadonlySet<string>;
  readonly launchBundleId?: string;
}

function expandAppQuery(query: string): ExpandedAppQuery | undefined {
  const rawLower = query.trim().toLowerCase();
  if (!rawLower) return undefined;

  const exactNames = new Set<string>([rawLower]);
  const exactBundleIds = new Set<string>([rawLower]);
  let launchBundleId: string | undefined;

  for (const group of APP_ALIASES) {
    const bundleLower = group.bundleId?.toLowerCase();
    if (group.names.includes(rawLower) || bundleLower === rawLower) {
      for (const name of group.names) {
        exactNames.add(name);
      }
      if (group.bundleId && bundleLower) {
        exactBundleIds.add(bundleLower);
        launchBundleId ??= group.bundleId;
      }
    }
  }

  return {
    rawLower,
    exactNames,
    exactBundleIds,
    ...(launchBundleId !== undefined ? { launchBundleId } : {}),
  };
}

/**
 * 为未运行应用生成启动候选参数：优先原始输入，macOS 下按需回退到精确 Bundle ID（如 微信 -> com.tencent.xinWeChat）。
 */
export function resolveLaunchCandidates(
  query: string,
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const candidates: string[] = [trimmed];
  if (platform === "darwin") {
    const expanded = expandAppQuery(trimmed);
    if (
      expanded?.launchBundleId &&
      expanded.launchBundleId.toLowerCase() !== trimmed.toLowerCase()
    ) {
      candidates.push(expanded.launchBundleId);
    }
  }
  return candidates;
}

export function matchWindowByAppQuery(
  windows: readonly DesktopWindow[],
  query: string,
  apps: readonly DesktopApp[] = [],
): DesktopWindow | undefined {
  const expanded = expandAppQuery(query);
  if (!expanded) return undefined;
  const { rawLower, exactNames, exactBundleIds } = expanded;

  const matchedPids = new Set<number>();
  for (const app of apps) {
    const nameLower = app.name.toLowerCase();
    const bundleLower = app.bundleId?.toLowerCase() ?? "";
    if (
      exactNames.has(nameLower) ||
      (bundleLower.length > 0 && exactBundleIds.has(bundleLower)) ||
      (rawLower.length >= 2 && nameLower.includes(rawLower))
    ) {
      matchedPids.add(app.pid);
    }
  }

  const scoreWindow = (win: DesktopWindow): number => {
    const appLower = win.appName.toLowerCase();
    const titleLower = win.title.toLowerCase();
    let score = 0;
    if (appLower === rawLower) score += 200;
    else if (exactNames.has(appLower)) score += 150;
    else if (matchedPids.has(win.pid)) score += 120;
    else if (rawLower.length >= 2 && appLower.includes(rawLower)) score += 60;
    else if (rawLower.length >= 2 && titleLower.includes(rawLower)) score += 25;
    else return 0;

    if (win.visible) score += 20;
    if (win.accessible) score += 10;
    if (win.isFocused) score += 5;
    if (win.bounds.width > 100 && win.bounds.height > 100) score += 15;
    return score;
  };

  let best: DesktopWindow | undefined;
  let bestScore = 0;
  for (const win of windows) {
    const score = scoreWindow(win);
    if (score > bestScore) {
      bestScore = score;
      best = win;
    }
  }
  return best;
}

export interface AgentDesktopClientOptions {
  readonly binary?: ResolvedAgentDesktopBinary;
  readonly runner?: ProcessRunner;
  readonly sessionId?: string;
}

export class AgentDesktopClient {
  readonly binary: ResolvedAgentDesktopBinary;
  private readonly runner: ProcessRunner;
  private readonly customRunnerProvided: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly sessionId: string | undefined;
  private readonly windowAppCache = new Map<string, string>();

  constructor(options: AgentDesktopClientOptions & { readonly platform?: NodeJS.Platform } = {}) {
    this.binary = options.binary ?? resolveAgentDesktopBinary();
    this.customRunnerProvided = options.runner !== undefined;
    this.runner = options.runner ?? defaultProcessRunner;
    this.platform = options.platform ?? process.platform;
    this.sessionId = options.sessionId;
  }

  async invoke(args: readonly string[], options: CommandRunOptions = {}): Promise<unknown> {
    const finalArgs =
      this.sessionId !== undefined ? [...args, "--session", this.sessionId] : [...args];
    const result = await this.runner(this.binary.binaryPath, finalArgs, this.binary.env, options);
    const envelope = parseEnvelope(result.stdout, result.stderr, result.exitCode);
    if (!envelope.ok) {
      const code = envelope.error?.code ?? "desktop_error";
      const message = envelope.error?.message ?? "agent-desktop 执行失败";
      const suggestion = envelope.error?.suggestion;
      const details = isRecord(envelope.error?.details) ? envelope.error.details : undefined;
      throw new StructuredToolError({
        code: code.toLowerCase(),
        message: suggestion ? `${message}（建议: ${suggestion}）` : message,
        ...(details !== undefined ? { details } : {}),
      });
    }
    return envelope.data;
  }

  async status(signal?: AbortSignal): Promise<DesktopStatusData> {
    const raw = await this.invoke(["status"], { ...(signal ? { signal } : {}) });
    if (!isRecord(raw)) {
      throw new StructuredToolError({ code: "invalid_response", message: "status 数据格式异常" });
    }
    const permissions: Record<string, DesktopPermissionState> = {};
    if (isRecord(raw["permissions"])) {
      for (const [key, val] of Object.entries(raw["permissions"])) {
        if (isRecord(val) && typeof val["state"] === "string") {
          const detail = asString(val["detail"]) ?? asString(val["message"]);
          permissions[key] = {
            state: val["state"],
            ...(detail !== undefined ? { detail } : {}),
          };
        }
      }
    }
    const supportedSurfaces = Array.isArray(raw["supported_surfaces"])
      ? raw["supported_surfaces"].filter((item): item is string => typeof item === "string")
      : [];
    return {
      platform: asString(raw["platform"]) ?? process.platform,
      version: asString(raw["version"]) ?? this.binary.packageVersion ?? "unknown",
      permissions,
      supportedSurfaces,
    };
  }

  async listDisplays(signal?: AbortSignal): Promise<readonly DesktopDisplay[]> {
    const raw = await this.invoke(["list-displays"], { ...(signal ? { signal } : {}) });
    if (!Array.isArray(raw)) return [];
    const displays: DesktopDisplay[] = [];
    for (const item of raw) {
      if (!isRecord(item)) continue;
      const id = asString(item["id"]);
      const bounds = parseRect(item["bounds"]);
      if (!id || !bounds) continue;
      displays.push({
        id,
        isPrimary: item["is_primary"] === true,
        scale: asNumber(item["scale"]) ?? 1,
        bounds,
      });
    }
    return displays;
  }

  async listApps(signal?: AbortSignal): Promise<readonly DesktopApp[]> {
    const raw = await this.invoke(["list-apps"], { ...(signal ? { signal } : {}) });
    const list =
      isRecord(raw) && Array.isArray(raw["apps"]) ? raw["apps"] : Array.isArray(raw) ? raw : [];
    const apps: DesktopApp[] = [];
    for (const item of list) {
      if (!isRecord(item)) continue;
      const name = asString(item["name"]);
      const pid = asNumber(item["pid"]);
      if (!name || pid === undefined) continue;
      const bundleId = asString(item["bundle_id"]);
      const presentation = asString(item["presentation"]);
      apps.push({
        name,
        pid,
        ...(bundleId !== undefined ? { bundleId } : {}),
        ...(presentation !== undefined ? { presentation } : {}),
      });
    }
    return apps;
  }

  async listWindows(
    options: {
      readonly app?: string;
      readonly includeHidden?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<readonly DesktopWindow[]> {
    const args = ["list-windows"];
    if (options.app) {
      args.push("--app", options.app);
    }
    const inventoryTimeoutMs = options.timeoutMs ?? (options.app ? 5_000 : 8_000);
    args.push("--timeout-ms", String(inventoryTimeoutMs));

    const runOnce = async () =>
      this.invoke(args, {
        timeoutMs: inventoryTimeoutMs + 5_000,
        ...(options.signal ? { signal: options.signal } : {}),
      });

    let raw: unknown;
    try {
      raw = await runOnce();
    } catch (error) {
      // 全局窗口扫描可能被其他无关繁忙应用短暂拖超时（agent-desktop 显式标记 retryable: true），重试一次。
      const isRetryableGlobalTimeout =
        !options.app &&
        error instanceof StructuredToolError &&
        error.payload.code === "timeout" &&
        isRecord(error.payload.details) &&
        error.payload.details["retryable"] === true;
      if (!isRetryableGlobalTimeout) {
        throw error;
      }
      raw = await runOnce();
    }
    if (!Array.isArray(raw)) return [];
    const windows: DesktopWindow[] = [];
    for (const item of raw) {
      if (!isRecord(item)) continue;
      const id = asString(item["id"]);
      const appName = asString(item["app_name"]);
      const bounds = parseRect(item["bounds"]);
      const pid = asNumber(item["pid"]);
      if (!id || !appName || !bounds || pid === undefined) continue;
      const win: DesktopWindow = {
        id,
        appName,
        title: asString(item["title"]) ?? "",
        pid,
        bounds,
        isFocused: item["is_focused"] === true,
        visible: item["visible"] === true,
        accessible: item["accessible"] === true,
      };
      this.rememberWindowApp(win.id, win.appName);
      if (
        options.includeHidden ||
        (win.visible && win.bounds.width > 50 && win.bounds.height > 50)
      ) {
        windows.push(win);
      }
    }
    return windows;
  }

  private rememberWindowApp(windowId: string, appName: string): void {
    if (!windowId || !appName) return;
    if (this.windowAppCache.size >= 128 && !this.windowAppCache.has(windowId)) {
      const oldest = this.windowAppCache.keys().next().value;
      if (oldest !== undefined) {
        this.windowAppCache.delete(oldest);
      }
    }
    this.windowAppCache.set(windowId, appName);
  }

  /**
   * 通过轻量级 list-apps（进程表，不受无关无响应窗口阻塞）反查目标应用的运行中主进程，
   * 优先选择 foreground 主进程，避开同名无窗口后台 Helper 进程。
   */
  async resolveRunningApp(query: string, signal?: AbortSignal): Promise<DesktopApp | undefined> {
    const expanded = expandAppQuery(query);
    if (!expanded) return undefined;
    const { rawLower, exactNames, exactBundleIds } = expanded;
    try {
      const apps = await this.listApps(signal);
      const rank = (app: DesktopApp): number => {
        const nameLower = app.name.toLowerCase();
        const bundleLower = app.bundleId?.toLowerCase() ?? "";
        let score = 0;
        if (bundleLower.length > 0 && exactBundleIds.has(bundleLower)) score += 300;
        else if (exactNames.has(nameLower)) score += 200;
        else if (rawLower.length >= 2 && nameLower.includes(rawLower)) score += 80;
        else return 0;

        if (app.presentation === "foreground") score += 100;
        else if (app.presentation === "background") score -= 40;
        return score;
      };

      let best: DesktopApp | undefined;
      let bestScore = 0;
      for (const app of apps) {
        const score = rank(app);
        if (score > bestScore) {
          bestScore = score;
          best = app;
        }
      }
      return best;
    } catch {
      // Fallback to caller query.
    }
    return undefined;
  }

  async resolveAppDisplayName(query: string, signal?: AbortSignal): Promise<string | undefined> {
    const app = await this.resolveRunningApp(query, signal);
    return app?.name;
  }

  async resolveTargetWindow(
    target: { readonly app?: string; readonly windowId?: string; readonly includeHidden?: boolean },
    signal?: AbortSignal,
  ): Promise<DesktopWindow | undefined> {
    const includeHidden = target.includeHidden ?? false;
    const effectiveApp =
      target.app ??
      (target.windowId !== undefined ? this.windowAppCache.get(target.windowId) : undefined);
    if (effectiveApp) {
      const resolvedAppName = await this.resolveAppDisplayName(effectiveApp, signal);
      const queryName = resolvedAppName ?? effectiveApp;
      try {
        const scopedWindows = await this.listWindows({
          app: queryName,
          includeHidden,
          ...(signal ? { signal } : {}),
        });
        if (target.windowId) {
          const exactWin = scopedWindows.find((w) => w.id === target.windowId);
          if (exactWin) return exactWin;
          // 显式指定了 windowId 时绝不静默降级为同应用其他窗口；继续走下方全局精确 ID 兜底查找
        } else {
          const scopedMatch =
            matchWindowByAppQuery(scopedWindows, queryName) ??
            matchWindowByAppQuery(scopedWindows, effectiveApp);
          if (scopedMatch) return scopedMatch;
          // 进程已在运行但当前暂无可见窗口（例如刚启动尚未弹出窗口），直接返回 undefined，避免回退全局扫描
          if (resolvedAppName !== undefined) {
            return undefined;
          }
        }
      } catch (error) {
        // 目标应用未运行（APP_NOT_FOUND）且不是按 windowId/标题兜底时，直接返回 undefined 交给上层 launch，
        // 绝不回退到可能被无关卡顿进程拖慢的全局 list-windows。
        const isAppNotFound =
          error instanceof StructuredToolError && error.payload.code === "app_not_found";
        if (isAppNotFound && !target.windowId) {
          return undefined;
        }
        // 其他错误（如用户传了窗口标题关键字）允许回退到全局窗口列表
      }
    }

    const windows = await this.listWindows({ includeHidden, ...(signal ? { signal } : {}) });
    if (target.windowId) {
      return windows.find((w) => w.id === target.windowId);
    }
    if (target.app) {
      const direct = matchWindowByAppQuery(windows, target.app);
      if (direct) return direct;
      const apps = await this.listApps(signal);
      return matchWindowByAppQuery(windows, target.app, apps);
    }
    return windows.find((w) => w.isFocused) ?? windows[0];
  }

  async launch(
    app: string,
    options: {
      readonly activate?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<unknown> {
    const args = ["launch", app];
    if (options.activate !== false) {
      args.push("--activate", "--headed");
    }
    return this.invoke(args, {
      timeoutMs: options.timeoutMs ?? 12_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  async focusWindow(
    target: { readonly windowId?: string; readonly app?: string; readonly title?: string },
    signal?: AbortSignal,
  ): Promise<unknown> {
    const args = ["focus-window", "--headed"];
    if (target.windowId) args.push("--window-id", target.windowId);
    if (target.app) args.push("--app", target.app);
    if (target.title) args.push("--title", target.title);
    return this.invoke(args, { ...(signal ? { signal } : {}) });
  }

  async snapshot(options: {
    readonly app?: string;
    readonly windowId?: string;
    readonly interactiveOnly?: boolean;
    readonly compact?: boolean;
    readonly includeBounds?: boolean;
    readonly maxDepth?: number;
    readonly rootRef?: string;
    readonly signal?: AbortSignal;
  }): Promise<DesktopSnapshotData> {
    const args = ["snapshot"];
    if (options.windowId) {
      args.push("--window-id", options.windowId);
    } else if (options.app) {
      args.push("--app", options.app);
    }
    if (options.interactiveOnly !== false) args.push("-i");
    if (options.compact !== false) args.push("--compact");
    if (options.includeBounds !== false) args.push("--include-bounds");
    if (options.maxDepth !== undefined) args.push("--max-depth", String(options.maxDepth));
    if (options.rootRef) args.push("--root", options.rootRef);

    const raw = await this.invoke(args, {
      timeoutMs: 15_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!isRecord(raw)) {
      throw new StructuredToolError({ code: "invalid_response", message: "snapshot 返回格式异常" });
    }
    const tree = parseAxNode(raw["tree"]);
    return {
      app: asString(raw["app"]) ?? options.app ?? "",
      snapshotId: asString(raw["snapshot_id"]) ?? "",
      refCount: asNumber(raw["ref_count"]) ?? 0,
      complete: raw["complete"] === true,
      ...(tree !== undefined ? { tree } : {}),
    };
  }

  async screenshotToFile(options: {
    readonly path: string;
    readonly windowId?: string;
    readonly app?: string;
    readonly screen?: number;
    readonly signal?: AbortSignal;
  }): Promise<ScreenshotData> {
    const args = ["screenshot"];
    if (options.screen !== undefined) {
      args.push("--screen", String(options.screen));
    } else if (options.windowId) {
      args.push("--window-id", options.windowId);
    } else if (options.app) {
      args.push("--app", options.app);
    }
    args.push(options.path);

    const raw = await this.invoke(args, {
      timeoutMs: 15_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!isRecord(raw)) {
      throw new StructuredToolError({
        code: "invalid_response",
        message: "screenshot 返回格式异常",
      });
    }
    return {
      path: asString(raw["path"]) ?? options.path,
      format: asString(raw["format"]) ?? "png",
      width: asNumber(raw["width"]) ?? 0,
      height: asNumber(raw["height"]) ?? 0,
      scaleFactor: asNumber(raw["scale_factor"]) ?? 1,
    };
  }

  async clickRef(
    ref: string,
    options: {
      readonly button?: "left" | "right";
      readonly clickCount?: 1 | 2;
      readonly headed?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<unknown> {
    const command =
      options.button === "right"
        ? "right-click"
        : options.clickCount === 2
          ? "double-click"
          : "click";
    const args = [command, ref];
    if (options.headed) args.push("--headed");
    return this.invoke(args, { ...(options.signal ? { signal: options.signal } : {}) });
  }

  async mouseClick(
    x: number,
    y: number,
    options: {
      readonly button?: "left" | "right" | "middle";
      readonly count?: number;
      readonly modifiers?: readonly string[];
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<unknown> {
    const args = [
      "mouse-click",
      "--headed",
      `--xy=${String(Math.round(x))},${String(Math.round(y))}`,
    ];
    if (options.button && options.button !== "left") {
      args.push("--button", options.button);
    }
    if (options.count && options.count > 1) {
      args.push("--count", String(options.count));
    }
    for (const mod of options.modifiers ?? []) {
      args.push("--modifiers", mod);
    }
    return this.invoke(args, { ...(options.signal ? { signal: options.signal } : {}) });
  }

  async mouseWheel(
    x: number,
    y: number,
    options: { readonly dx?: number; readonly dy?: number; readonly signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const args = [
      "mouse-wheel",
      "--headed",
      `--x=${String(Math.round(x))}`,
      `--y=${String(Math.round(y))}`,
    ];
    if (options.dx !== undefined && options.dx !== 0) {
      args.push(`--dx=${String(Math.round(options.dx))}`);
    }
    if (options.dy !== undefined) {
      args.push(`--dy=${String(Math.round(options.dy))}`);
    }
    return this.invoke(args, { ...(options.signal ? { signal: options.signal } : {}) });
  }

  async setValueRef(ref: string, value: string, signal?: AbortSignal): Promise<unknown> {
    return this.invoke(["set-value", ref, "--stdin"], {
      stdin: value,
      ...(signal ? { signal } : {}),
    });
  }

  async typeRef(
    ref: string,
    text: string,
    options: { readonly headed?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const args = ["type", ref, "--stdin"];
    if (options.headed) args.push("--headed");
    return this.invoke(args, {
      stdin: text,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  async pressKey(
    combo: string,
    options: {
      readonly app?: string;
      readonly windowId?: string;
      readonly headed?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<unknown> {
    const args = ["press", combo];
    if (options.windowId) {
      args.push("--window-id", options.windowId);
    } else if (options.app) {
      args.push("--app", options.app);
    }
    if (options.headed !== false) {
      args.push("--headed");
    }
    return this.invoke(args, { ...(options.signal ? { signal: options.signal } : {}) });
  }

  async clipboardGetText(signal?: AbortSignal): Promise<string | undefined> {
    if (this.platform === "darwin" && !this.customRunnerProvided) {
      try {
        const res = await this.runner(
          "pbpaste",
          [],
          { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
          { timeoutMs: 3_000, ...(signal ? { signal } : {}) },
        );
        return res.exitCode === 0 ? res.stdout : undefined;
      } catch {
        return undefined;
      }
    }
    try {
      const raw = await this.invoke(["clipboard-get", "--format", "text"], {
        ...(signal ? { signal } : {}),
      });
      if (typeof raw === "string") return raw;
      if (isRecord(raw) && typeof raw["text"] === "string") return raw["text"];
      if (isRecord(raw) && typeof raw["content"] === "string") return raw["content"];
      return undefined;
    } catch {
      return undefined;
    }
  }

  async clipboardSetText(text: string, signal?: AbortSignal): Promise<void> {
    if (this.platform === "darwin" && !this.customRunnerProvided) {
      const res = await this.runner(
        "pbcopy",
        [],
        { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
        { stdin: text, timeoutMs: 3_000, ...(signal ? { signal } : {}) },
      );
      if (res.exitCode !== 0) {
        throw new StructuredToolError({
          code: "clipboard_error",
          message: `pbcopy 写入剪贴板失败（exit=${String(res.exitCode)}）: ${res.stderr.slice(0, 200)}`,
        });
      }
      return;
    }
    await this.invoke(["clipboard-set", "--headed", "--stdin"], {
      stdin: text,
      ...(signal ? { signal } : {}),
    });
  }
}

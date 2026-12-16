import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { StructuredToolError, type ToolResultImage } from "@roll-agent/sdk";
import type { AgentDesktopClient, DesktopWindow, Rect } from "./client.ts";

const execFileAsync = promisify(execFile);

export interface RawOcrBlock {
  readonly text: string;
  readonly confidence: number;
  readonly nx: number;
  readonly ny: number;
  readonly nw: number;
  readonly nh: number;
}

export interface OcrElement {
  readonly ref: string;
  readonly text: string;
  readonly confidence: number;
  readonly localBounds: Rect;
  readonly screenBounds: Rect;
  readonly center: { readonly x: number; readonly y: number };
}

export interface VisionCaptureResult {
  readonly fullBounds?: Rect;
  readonly captureBounds: Rect;
  readonly origPixelWidth: number;
  readonly origPixelHeight: number;
  readonly ocrBlocks: readonly OcrElement[];
  readonly ocrAvailable: boolean;
  readonly ocrNotice?: string;
  readonly image?: ToolResultImage;
  readonly imageWidth?: number;
  readonly imageHeight?: number;
  readonly visionElapsedMs?: number;
}

export interface FrontmostAppInfo {
  readonly pid?: number;
  readonly bundleId?: string;
  readonly name?: string;
}

export interface ActivateAppResult {
  readonly activated: boolean;
  readonly pid?: number;
  readonly frontmostPid?: number;
  readonly elapsedMs?: number;
}

export interface MacWindowState {
  readonly found: boolean;
  readonly onscreen?: boolean;
  readonly sharing?: number;
}

export interface WindowAtPointInfo {
  readonly found: boolean;
  readonly windowId?: string;
  readonly pid?: number;
  readonly appName?: string;
  readonly bounds?: Rect;
}

export interface AtomicClickResult {
  readonly clicked?: boolean;
  readonly restoredCursor: boolean;
  readonly yieldedMs: number;
  readonly elapsedMs: number;
  readonly occludedBy?: {
    readonly pid?: number;
    readonly appName?: string;
    readonly windowId?: string;
  };
}

interface VisionAnalyzeResponse {
  readonly ok: boolean;
  readonly error?: string;
  readonly origWidth?: number;
  readonly origHeight?: number;
  readonly imageWidth?: number | null;
  readonly imageHeight?: number | null;
  readonly blocks?: readonly RawOcrBlock[];
  readonly elapsedMs?: number;
}

let cachedHelperBinaryPath: string | undefined;

export function parseCgWindowId(windowId: string): number | undefined {
  const match = /^w-(\d+)$/u.exec(windowId.trim());
  if (!match?.[1]) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * 将 Vision OCR 归一化坐标映射到：
 * - localBounds：相对所属窗口左上角（当提供 regionOffset 时自动加上裁剪偏移，保持整个窗口坐标一致）
 * - screenBounds / center：全局屏幕逻辑坐标
 */
export function mapOcrBlocksToElements(
  rawBlocks: readonly RawOcrBlock[],
  captureBounds: Rect,
  observationId: string,
  regionOffset: { readonly x: number; readonly y: number } = { x: 0, y: 0 },
): readonly OcrElement[] {
  return rawBlocks.map((block, index) => {
    const cropX = Math.round(block.nx * captureBounds.width);
    const cropY = Math.round(block.ny * captureBounds.height);
    const localW = Math.max(1, Math.round(block.nw * captureBounds.width));
    const localH = Math.max(1, Math.round(block.nh * captureBounds.height));

    const localX = Math.round(regionOffset.x + cropX);
    const localY = Math.round(regionOffset.y + cropY);
    const screenX = Math.round(captureBounds.x + cropX);
    const screenY = Math.round(captureBounds.y + cropY);

    return {
      ref: `ocr_${observationId}_${String(index + 1)}`,
      text: block.text,
      confidence: block.confidence,
      localBounds: { x: localX, y: localY, width: localW, height: localH },
      screenBounds: { x: screenX, y: screenY, width: localW, height: localH },
      center: {
        x: Math.round(screenX + localW / 2),
        y: Math.round(screenY + localH / 2),
      },
    };
  });
}

function isOwnedPrivateEntry(targetPath: string, expectDirectory: boolean): boolean {
  try {
    const stat = lstatSync(targetPath);
    if (stat.isSymbolicLink()) return false;
    if (expectDirectory ? !stat.isDirectory() : !stat.isFile()) return false;
    if (process.platform !== "win32") {
      const uid = process.getuid?.();
      if (uid !== undefined && stat.uid !== uid) return false;
      if ((stat.mode & 0o022) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 返回并校验当前用户独占的私有缓存目录，拒绝公共 /tmp 下的 symlink 或他人预建目录劫持。
 */
export function ensurePrivateCacheDir(preferredDir?: string): string {
  const uidSuffix = process.getuid ? String(process.getuid()) : "user";
  const candidates = [
    ...(preferredDir !== undefined ? [preferredDir] : []),
    join(homedir(), ".cache", "roll-ruyi"),
    join(tmpdir(), `roll-ruyi-${uidSuffix}`),
  ];

  for (const dir of candidates) {
    try {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      if (isOwnedPrivateEntry(dir, true)) {
        return dir;
      }
    } catch {
      // Try next candidate.
    }
  }
  throw new Error("无法创建安全的私有缓存目录（请检查用户主目录或临时目录权限）");
}

// npm may unpack non-bin assets without the executable bit. Never compile or download code here.
export function resolveVisionHelper(nativeDir: string): string | undefined {
  const binary = join(nativeDir, "ruyi-helper");
  try {
    const stat = lstatSync(binary);
    if (!stat.isFile() || (stat.mode & 0o022) !== 0) return undefined;
    if ((stat.mode & 0o100) === 0 && stat.uid === process.getuid?.()) {
      chmodSync(binary, (stat.mode & 0o777) | 0o100);
    }
    accessSync(binary, constants.X_OK);
    return binary;
  } catch {
    return undefined;
  }
}

function ensureVisionHelperBinary(signal?: AbortSignal): string | undefined {
  if (process.platform !== "darwin") return undefined;
  signal?.throwIfAborted();
  cachedHelperBinaryPath ??= resolveVisionHelper(resolve(import.meta.dirname, "../native"));
  return cachedHelperBinaryPath;
}

/**
 * 常驻 macOS Swift Worker：
 * - 主线程专职 60fps AppKit Overlay（灵动胶囊 HUD、虚拟光标、涟漪、窗口微光与急停按钮）；
 * - 后台并发队列处理 Vision OCR 与图像压缩，互不阻塞；
 * - 使用请求 ID 多路复用 + 独立 `event: "user_stop"` 反向推送通道。
 */
class VisionDaemonClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private binaryPath: string | undefined;
  private lineBuffer = "";
  private nextRequestId = 1;
  private readonly pending = new Map<
    number,
    {
      readonly resolve: (value: unknown) => void;
      readonly reject: (error: Error) => void;
    }
  >();
  private readonly stopListeners = new Set<() => void>();
  private exitHookRegistered = false;

  private resetProcess(reason: Error): void {
    const proc = this.child;
    this.child = undefined;
    this.lineBuffer = "";
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const item of entries) {
      item.reject(reason);
    }
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Already dead.
      }
    }
  }

  private ensureStarted(binaryPath: string): ChildProcessWithoutNullStreams {
    if (
      this.child &&
      this.binaryPath === binaryPath &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    ) {
      return this.child;
    }

    this.shutdown();
    const proc = spawn(binaryPath, ["--daemon"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = proc;
    this.binaryPath = binaryPath;
    this.lineBuffer = "";

    proc.stdin.on("error", () => {
      // Handled via close/error.
    });

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      this.lineBuffer += chunk;
      if (this.lineBuffer.length > 16 * 1024 * 1024) {
        this.resetProcess(new Error("Vision daemon stdout buffer exceeded 16MB limit"));
        return;
      }
      let nlIdx = this.lineBuffer.indexOf("\n");
      while (nlIdx >= 0) {
        const line = this.lineBuffer.slice(0, nlIdx).trim();
        this.lineBuffer = this.lineBuffer.slice(nlIdx + 1);
        if (line.length > 0) {
          this.handleStdoutLine(line);
        }
        nlIdx = this.lineBuffer.indexOf("\n");
      }
    });

    proc.on("error", (err) => {
      this.resetProcess(err);
    });

    proc.on("close", (code, sig) => {
      if (this.child === proc) {
        this.resetProcess(
          new Error(`Vision daemon exited unexpectedly (code=${String(code)}, sig=${String(sig)})`),
        );
      }
    });

    if (!this.exitHookRegistered) {
      this.exitHookRegistered = true;
      process.once("exit", () => {
        this.shutdown();
      });
    }

    return proc;
  }

  private handleStdoutLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return;
    }
    const record = parsed as Record<string, unknown>;
    if (record["event"] === "user_stop") {
      for (const listener of [...this.stopListeners]) {
        try {
          listener();
        } catch {
          // Ignore listener failures.
        }
      }
      return;
    }

    const reqId = typeof record["id"] === "number" ? record["id"] : undefined;
    if (reqId !== undefined) {
      const entry = this.pending.get(reqId);
      if (entry) {
        this.pending.delete(reqId);
        entry.resolve(record);
      }
      return;
    }

    // Legacy fallback if response omits id
    const firstKey = this.pending.keys().next();
    if (!firstKey.done) {
      const entry = this.pending.get(firstKey.value);
      this.pending.delete(firstKey.value);
      entry?.resolve(record);
    }
  }

  subscribeUserStop(listener: () => void): () => void {
    this.stopListeners.add(listener);
    return () => {
      this.stopListeners.delete(listener);
    };
  }

  notify(binaryPath: string, payload: Record<string, unknown>): void {
    try {
      const proc = this.ensureStarted(binaryPath);
      proc.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
    } catch {
      // Non-critical overlay notification failure must never break desktop actions.
    }
  }

  request<T>(
    binaryPath: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    }
    const proc = this.ensureStarted(binaryPath);
    const id = this.nextRequestId;
    this.nextRequestId += 1;

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
      };
      const finishResolve = (value: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value as T);
      };
      const finishReject = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onAbort = (): void => {
        finishReject(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
      };
      const timer = setTimeout(() => {
        finishReject(new Error(`Vision daemon request timed out (${String(timeoutMs)}ms)`));
      }, timeoutMs);

      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { resolve: finishResolve, reject: finishReject });
      proc.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, "utf8");
    });
  }

  shutdown(): void {
    this.resetProcess(new Error("Vision daemon shut down"));
  }
}

const sharedVisionDaemon = new VisionDaemonClient();
let overlayNotifyQueue: Promise<void> = Promise.resolve();

export function shutdownVisionDaemon(): void {
  sharedVisionDaemon.shutdown();
}

export function sendMacOverlayCommand(payload: Record<string, unknown>): void {
  if (process.platform !== "darwin") return;
  if (cachedHelperBinaryPath) {
    sharedVisionDaemon.notify(cachedHelperBinaryPath, payload);
    return;
  }
  overlayNotifyQueue = overlayNotifyQueue
    .then(() => {
      const bin = ensureVisionHelperBinary();
      if (bin) {
        sharedVisionDaemon.notify(bin, payload);
      }
    })
    .catch(() => undefined);
}

export function subscribeMacOverlayUserStop(listener: () => void): () => void {
  return sharedVisionDaemon.subscribeUserStop(listener);
}

export async function getFrontmostMacApp(
  signal?: AbortSignal,
): Promise<FrontmostAppInfo | undefined> {
  if (process.platform !== "darwin") return undefined;
  const bin = ensureVisionHelperBinary(signal);
  if (!bin) return undefined;
  try {
    const res = await sharedVisionDaemon.request<{
      readonly ok: boolean;
      readonly pid?: number | null;
      readonly bundleId?: string | null;
      readonly name?: string | null;
    }>(bin, { cmd: "frontmost" }, 3_000, signal);
    if (!res.ok) return undefined;
    return {
      ...(typeof res.pid === "number" ? { pid: res.pid } : {}),
      ...(typeof res.bundleId === "string" ? { bundleId: res.bundleId } : {}),
      ...(typeof res.name === "string" ? { name: res.name } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function activateMacApp(
  target: { readonly pid?: number; readonly bundleId?: string; readonly windowBounds?: Rect },
  signal?: AbortSignal,
): Promise<ActivateAppResult | undefined> {
  if (process.platform !== "darwin") return undefined;
  const bin = ensureVisionHelperBinary(signal);
  if (!bin) return undefined;
  try {
    const res = await sharedVisionDaemon.request<{
      readonly ok: boolean;
      readonly activated: boolean;
      readonly pid?: number | null;
      readonly frontmostPid?: number | null;
      readonly elapsedMs?: number;
    }>(
      bin,
      {
        cmd: "activate",
        ...(target.pid !== undefined ? { pid: target.pid } : {}),
        ...(target.bundleId !== undefined ? { bundleId: target.bundleId } : {}),
        ...(target.windowBounds !== undefined ? { bounds: target.windowBounds } : {}),
      },
      5_000,
      signal,
    );
    if (!res.ok) return undefined;
    return {
      activated: res.activated,
      ...(typeof res.pid === "number" ? { pid: res.pid } : {}),
      ...(typeof res.frontmostPid === "number" ? { frontmostPid: res.frontmostPid } : {}),
      ...(typeof res.elapsedMs === "number" ? { elapsedMs: res.elapsedMs } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function windowAtPointMac(
  x: number,
  y: number,
  signal?: AbortSignal,
): Promise<WindowAtPointInfo | undefined> {
  if (process.platform !== "darwin") return undefined;
  const bin = ensureVisionHelperBinary(signal);
  if (!bin) return undefined;
  try {
    const res = await sharedVisionDaemon.request<{
      readonly ok: boolean;
      readonly found: boolean;
      readonly windowId?: string | null;
      readonly pid?: number | null;
      readonly appName?: string | null;
      readonly bounds?: Rect | null;
    }>(bin, { cmd: "window_at_point", x: Math.round(x), y: Math.round(y) }, 2_000, signal);
    if (!res.ok) return undefined;
    return {
      found: res.found,
      ...(typeof res.windowId === "string" ? { windowId: res.windowId } : {}),
      ...(typeof res.pid === "number" ? { pid: res.pid } : {}),
      ...(typeof res.appName === "string" ? { appName: res.appName } : {}),
      ...(res.bounds ? { bounds: res.bounds } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function getMacWindowState(
  cgWindowId: number,
  signal?: AbortSignal,
): Promise<MacWindowState | undefined> {
  if (process.platform !== "darwin") return undefined;
  const bin = ensureVisionHelperBinary(signal);
  if (!bin) return undefined;
  try {
    const res = await sharedVisionDaemon.request<{
      readonly ok: boolean;
      readonly found: boolean;
      readonly onscreen?: boolean | null;
      readonly sharing?: number | null;
    }>(bin, { cmd: "window_state", cgWindowId }, 3_000, signal);
    if (!res.ok) return undefined;
    return {
      found: res.found,
      ...(typeof res.onscreen === "boolean" ? { onscreen: res.onscreen } : {}),
      ...(typeof res.sharing === "number" ? { sharing: res.sharing } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * macOS 原生非侵入式原子点击：
 * 若用户正在手动移动/拖拽鼠标先温和礼让，随后在 ~8ms 内完成点击并将物理光标精准归还用户原位，
 * 实现虚拟光标与真实鼠标的感知解耦。
 */
export async function atomicClickMac(
  options: {
    readonly x: number;
    readonly y: number;
    readonly button?: "left" | "right" | "middle";
    readonly clickCount?: 1 | 2;
    readonly modifiers?: readonly string[];
    readonly expectedPid?: number;
  },
  signal?: AbortSignal,
): Promise<AtomicClickResult | undefined> {
  if (process.platform !== "darwin") return undefined;
  const bin = ensureVisionHelperBinary(signal);
  if (!bin) return undefined;
  try {
    const res = await sharedVisionDaemon.request<{
      readonly ok: boolean;
      readonly clicked?: boolean;
      readonly restoredCursor?: boolean;
      readonly yieldedMs?: number;
      readonly elapsedMs?: number;
      readonly occludedByPid?: number | null;
      readonly occludedByApp?: string | null;
      readonly occludedByWindowId?: string | null;
    }>(
      bin,
      {
        cmd: "atomic_click",
        x: Math.round(options.x),
        y: Math.round(options.y),
        button: options.button ?? "left",
        clickCount: options.clickCount ?? 1,
        ...(options.modifiers !== undefined && options.modifiers.length > 0
          ? { modifiers: [...options.modifiers] }
          : {}),
        ...(options.expectedPid !== undefined ? { pid: options.expectedPid } : {}),
      },
      4_000,
      signal,
    );
    if (!res.ok) return undefined;
    const occludedBy =
      res.clicked === false
        ? {
            ...(typeof res.occludedByPid === "number" ? { pid: res.occludedByPid } : {}),
            ...(typeof res.occludedByApp === "string" ? { appName: res.occludedByApp } : {}),
            ...(typeof res.occludedByWindowId === "string"
              ? { windowId: res.occludedByWindowId }
              : {}),
          }
        : undefined;
    return {
      clicked: res.clicked !== false,
      restoredCursor: res.restoredCursor === true,
      yieldedMs: res.yieldedMs ?? 0,
      elapsedMs: res.elapsedMs ?? 0,
      ...(occludedBy !== undefined ? { occludedBy } : {}),
    };
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
    }
    // Request was already written to the native daemon; never silently fall back to a second physical click.
    throw new StructuredToolError({
      code: "timeout",
      message: `原生原子点击未及时返回结果（${error instanceof Error ? error.message : String(error)}），为避免重复点击已中止回退，请重新观察确认界面状态。`,
    });
  }
}

async function captureShadowlessMacWindow(
  cgWindowId: number,
  pngPath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await execFileAsync("screencapture", ["-x", "-o", "-l", String(cgWindowId), pngPath], {
      timeout: 10_000,
      ...(signal ? { signal } : {}),
    });
    return existsSync(pngPath);
  } catch {
    return false;
  }
}

export function normalizeRegionInBounds(
  region: Rect,
  fullBounds: Rect,
): {
  readonly normalized: {
    readonly nx: number;
    readonly ny: number;
    readonly nw: number;
    readonly nh: number;
  };
  readonly clampedLocal: Rect;
  readonly screenBounds: Rect;
} {
  const x = Math.max(0, Math.min(fullBounds.width - 1, Math.round(region.x)));
  const y = Math.max(0, Math.min(fullBounds.height - 1, Math.round(region.y)));
  const width = Math.max(1, Math.min(fullBounds.width - x, Math.round(region.width)));
  const height = Math.max(1, Math.min(fullBounds.height - y, Math.round(region.height)));

  return {
    normalized: {
      nx: x / fullBounds.width,
      ny: y / fullBounds.height,
      nw: width / fullBounds.width,
      nh: height / fullBounds.height,
    },
    clampedLocal: { x, y, width, height },
    screenBounds: {
      x: Math.round(fullBounds.x + x),
      y: Math.round(fullBounds.y + y),
      width,
      height,
    },
  };
}

export interface CaptureAndAnalyzeOptions {
  readonly client: AgentDesktopClient;
  readonly observationId: string;
  readonly window?: DesktopWindow;
  readonly screenIndex?: number;
  readonly region?: Rect;
  readonly includeImage: boolean;
  readonly runOcr: boolean;
  readonly maxImageEdge?: number;
  readonly jpegQuality?: number;
  readonly signal?: AbortSignal;
}

/**
 * 截取目标窗口或屏幕画面，并在 macOS 上通过常驻 Vision.framework Worker 完成：
 * 1) 可选局部 ROI 裁剪（速度与 Token 双重减负）；
 * 2) 精确逻辑坐标映射的中英文 OCR 文本块提取；
 * 3) 适中尺寸的 JPEG 压缩，用于 Roll 原生 mcpImages 多模态视觉闭环。
 */
export async function captureAndAnalyze(
  options: CaptureAndAnalyzeOptions,
): Promise<VisionCaptureResult> {
  const cacheDir = ensurePrivateCacheDir();
  const runId = randomUUID().slice(0, 12);
  const pngPath = join(cacheDir, `cap-${runId}.png`);
  const jpgPath = join(cacheDir, `cap-${runId}.jpg`);

  try {
    let fullBounds: Rect;
    let captured = false;
    let shadowFallbackNotice: string | undefined;

    if (options.window && options.screenIndex === undefined) {
      fullBounds = options.window.bounds;
      const cgId = process.platform === "darwin" ? parseCgWindowId(options.window.id) : undefined;
      if (cgId !== undefined) {
        captured = await captureShadowlessMacWindow(cgId, pngPath, options.signal);
      }
      if (!captured) {
        try {
          const shot = await options.client.screenshotToFile({
            path: pngPath,
            windowId: options.window.id,
            ...(options.signal ? { signal: options.signal } : {}),
          });
          captured = true;
          if (
            process.platform === "darwin" &&
            shot.scaleFactor > 0 &&
            shot.width / shot.scaleFactor > options.window.bounds.width + 4
          ) {
            shadowFallbackNotice =
              "本次截图回退至含阴影窗口抓图，OCR 与局部坐标可能存在轻微边缘偏移。";
          }
        } catch (captureError) {
          if (cgId !== undefined) {
            const winState = await getMacWindowState(cgId, options.signal);
            if (winState?.found && winState.sharing === 0) {
              throw new StructuredToolError({
                code: "window_capture_blocked",
                message: `目标窗口「${options.window.appName}」(${options.window.id}) 当前处于系统防截屏/隐私保护状态（kCGWindowSharingNone），macOS 禁止捕获该窗口画面。请先检查应用的防截屏/隐私设置或关闭敏感弹窗后重试。`,
              });
            }
            if (winState?.found && winState.onscreen === false) {
              throw new StructuredToolError({
                code: "window_offscreen",
                message: `目标窗口「${options.window.appName}」(${options.window.id}) 当前未显示在活跃屏幕空间（可能位于其他桌面空间或被隐藏），请先调用 desktop_focus 激活该应用再观察。`,
              });
            }
          }
          throw captureError;
        }
      }
    } else {
      const screenIndex = options.screenIndex ?? 0;
      const displays = await options.client.listDisplays(options.signal);
      const display = displays[screenIndex] ?? displays.find((d) => d.isPrimary) ?? displays[0];
      const shot = await options.client.screenshotToFile({
        path: pngPath,
        screen: screenIndex,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      fullBounds = display?.bounds ?? {
        x: 0,
        y: 0,
        width: Math.round(shot.width / (shot.scaleFactor || 1)),
        height: Math.round(shot.height / (shot.scaleFactor || 1)),
      };
      captured = true;
    }

    if (!captured || !existsSync(pngPath)) {
      throw new Error("截图失败，未生成图像文件");
    }

    const regionSpec =
      options.region !== undefined
        ? normalizeRegionInBounds(options.region, fullBounds)
        : undefined;
    const effectiveBounds = regionSpec?.screenBounds ?? fullBounds;
    const regionOffset = regionSpec
      ? { x: regionSpec.clampedLocal.x, y: regionSpec.clampedLocal.y }
      : { x: 0, y: 0 };

    const helperBin = ensureVisionHelperBinary(options.signal);
    if (helperBin) {
      const parsed = await sharedVisionDaemon.request<VisionAnalyzeResponse>(
        helperBin,
        {
          cmd: "analyze",
          inputPath: pngPath,
          ocr: options.runOcr,
          ...(options.includeImage
            ? {
                jpegOut: jpgPath,
                maxEdge: options.maxImageEdge ?? 1280,
                quality: options.jpegQuality ?? 0.78,
              }
            : {}),
          ...(regionSpec ? { region: regionSpec.normalized } : {}),
        },
        30_000,
        options.signal,
      );

      if (!parsed.ok) {
        throw new Error(parsed.error ?? "Vision analyze failed");
      }

      const ocrBlocks = options.runOcr
        ? mapOcrBlocksToElements(
            parsed.blocks ?? [],
            effectiveBounds,
            options.observationId,
            regionOffset,
          )
        : [];
      const image: ToolResultImage | undefined =
        options.includeImage && existsSync(jpgPath)
          ? {
              data: readFileSync(jpgPath).toString("base64"),
              mimeType: "image/jpeg",
            }
          : undefined;

      return {
        fullBounds,
        captureBounds: effectiveBounds,
        origPixelWidth: parsed.origWidth ?? 0,
        origPixelHeight: parsed.origHeight ?? 0,
        ocrBlocks,
        ocrAvailable: true,
        ...(shadowFallbackNotice !== undefined ? { ocrNotice: shadowFallbackNotice } : {}),
        ...(image !== undefined ? { image } : {}),
        ...(typeof parsed.imageWidth === "number" ? { imageWidth: parsed.imageWidth } : {}),
        ...(typeof parsed.imageHeight === "number" ? { imageHeight: parsed.imageHeight } : {}),
        ...(typeof parsed.elapsedMs === "number" ? { visionElapsedMs: parsed.elapsedMs } : {}),
      };
    }

    const image: ToolResultImage | undefined = options.includeImage
      ? {
          data: readFileSync(pngPath).toString("base64"),
          mimeType: "image/png",
        }
      : undefined;

    const fallbackNotice =
      process.platform === "darwin"
        ? "内置 macOS 助手不可用，已跳过本地 OCR，仅返回 AX 与截图。请运行 desktop_status 检查。"
        : "当前平台暂未启用 macOS Vision OCR，已返回 AX 与截图。";

    return {
      fullBounds,
      captureBounds: fullBounds,
      origPixelWidth: 0,
      origPixelHeight: 0,
      ocrBlocks: [],
      ocrAvailable: false,
      ocrNotice: shadowFallbackNotice
        ? `${fallbackNotice} ${shadowFallbackNotice}`
        : fallbackNotice,
      ...(image !== undefined ? { image } : {}),
    };
  } finally {
    rmSync(pngPath, { force: true });
    rmSync(jpgPath, { force: true });
  }
}

export async function isVisionOcrReady(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const bin = ensureVisionHelperBinary();
  if (!bin) return false;
  try {
    const reply = await sharedVisionDaemon.request<{ ok: boolean }>(bin, { cmd: "ping" }, 3_000);
    return reply.ok === true;
  } catch {
    return false;
  }
}

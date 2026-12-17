import { StructuredToolError } from "@roll-agent/sdk";
import type { DesktopWindow, Rect } from "../client.ts";
import type { DesktopRuntime } from "../runtime.ts";
import type { OcrElement, WindowAtPointInfo } from "../vision.ts";
import type { CoordinateSpace } from "./schemas.ts";

const RESIZE_TOLERANCE_PT = 2;
const BOUNDS_TOLERANCE_PT = 2;
const CO_LOCATED_WINDOW_TOLERANCE_PT = 10;

export interface LivePointResolution {
  readonly point: { readonly x: number; readonly y: number };
  readonly window?: DesktopWindow;
  readonly elementBounds?: Rect;
}

export interface TargetWindowContext {
  readonly expectedWindow?: DesktopWindow;
}

function isRectClose(a: Rect, b: Rect, tolerance: number): boolean {
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance &&
    Math.abs(a.height - b.height) <= tolerance
  );
}

function isSameWindowOrCoLocatedLayer(hit: WindowAtPointInfo, target: DesktopWindow): boolean {
  if (hit.windowId !== undefined && hit.windowId === target.id) {
    return true;
  }
  if (
    hit.pid !== undefined &&
    hit.pid === target.pid &&
    hit.bounds !== undefined &&
    isRectClose(hit.bounds, target.bounds, CO_LOCATED_WINDOW_TOLERANCE_PT)
  ) {
    // Electron/Chromium apps (e.g. Feishu) often stack two co-located layer-0 windows under the same PID & bounds.
    return true;
  }
  return false;
}

function isPointInsideRect(
  point: { readonly x: number; readonly y: number },
  rect: Rect,
  tolerance = BOUNDS_TOLERANCE_PT,
): boolean {
  return (
    point.x >= rect.x - tolerance &&
    point.x <= rect.x + rect.width + tolerance &&
    point.y >= rect.y - tolerance &&
    point.y <= rect.y + rect.height + tolerance
  );
}

/**
 * 确保目标窗口所属应用已处于前台（快速路径 + 弹窗/浮层豁免）：
 * 1) 若目标应用已为 frontmost 且未要求强制抬窗，直接 0ms 返回；
 * 2) macOS 上优先走常驻 Swift activate + AXRaise（~15ms，可精准抬升同应用指定窗口）；
 * 3) 非 macOS 或 Swift 不可用时走 agent-desktop focus-window，并在假阴性报错时复查前台状态兜底。
 */
export async function ensureWindowAppActive(
  runtime: DesktopRuntime,
  target: DesktopWindow,
  options: { readonly forceWindowFocus?: boolean; readonly signal?: AbortSignal } = {},
): Promise<{ readonly fastPath: boolean }> {
  const frontmost = await runtime.getFrontmostApp(options.signal);
  const alreadyFrontApp = frontmost?.pid !== undefined && frontmost.pid === target.pid;

  if (alreadyFrontApp && !options.forceWindowFocus) {
    return { fastPath: true };
  }

  if (runtime.platform === "darwin" && !options.forceWindowFocus) {
    const activated = await runtime.activateApp(
      { pid: target.pid, windowBounds: target.bounds },
      options.signal,
    );
    if (activated?.activated || activated?.frontmostPid === target.pid) {
      await runtime.sleep(40, options.signal);
      return { fastPath: false };
    }
  }

  // 非 macOS、需要显式切换同应用特定窗口、或原生激活不可用时，走 agent-desktop focus-window 并带假阴性复查
  try {
    await runtime.client.focusWindow({ windowId: target.id }, options.signal);
    await runtime.sleep(60, options.signal);
    return { fastPath: false };
  } catch (error) {
    // 针对 Qt/自绘窗或弹窗的典型假阴性：复查一次前台 PID / isFocused，若已到位则放行
    const recheckFront = await runtime.getFrontmostApp(options.signal);
    if (recheckFront?.pid === target.pid) {
      return { fastPath: false };
    }
    const refreshed = await runtime.client.resolveTargetWindow(
      { windowId: target.id, app: target.appName, includeHidden: true },
      options.signal,
    );
    if (refreshed?.isFocused) {
      return { fastPath: false };
    }
    throw error;
  }
}

export async function fetchLiveWindow(
  runtime: DesktopRuntime,
  observedWindow: DesktopWindow,
  signal?: AbortSignal,
): Promise<DesktopWindow | undefined> {
  const visible = await runtime.client.resolveTargetWindow(
    { windowId: observedWindow.id, app: observedWindow.appName, includeHidden: false },
    signal,
  );
  if (visible) return visible;
  // 弹出搜索框/菜单等子窗可能被标记为非常规窗口，兜底按 exact windowId 查一次
  return runtime.client.resolveTargetWindow(
    { windowId: observedWindow.id, app: observedWindow.appName, includeHidden: true },
    signal,
  );
}

function isLikelyInAppModalSheet(hit: WindowAtPointInfo, target: DesktopWindow): boolean {
  if (hit.pid === undefined || hit.pid !== target.pid || !hit.bounds) {
    return false;
  }
  const smallerThanParent =
    hit.bounds.width < target.bounds.width * 0.85 &&
    hit.bounds.height < target.bounds.height * 0.85;
  const center = {
    x: hit.bounds.x + hit.bounds.width / 2,
    y: hit.bounds.y + hit.bounds.height / 2,
  };
  return smallerThanParent && isPointInsideRect(center, target.bounds, 20);
}

/**
 * 统一重叠窗口防遮挡与两级主动抬升自愈（仅针对 layer-0 正常应用窗口，零误杀系统浮层/灵动岛/程序坞）：
 * 1) 落点最顶层窗口已是目标窗（或同 PID 同位置双层窗如飞书）→ 0ms 放行；
 * 2) 被遮挡（无论跨应用还是同应用另一独立窗）→ 统一依次尝试 activate+AXRaise 与 focusWindow 主动抬升并复检；
 * 3) 仅当两级抬升后仍被其他应用窗口或同应用另一独立大窗遮挡时，才报 target_occluded（同进程小尺寸模态子窗/Sheet 放行避免误杀）。
 */
export async function ensurePointInteractiveOnWindow(
  runtime: DesktopRuntime,
  targetWindow: DesktopWindow,
  point: { readonly x: number; readonly y: number },
  signal?: AbortSignal,
): Promise<{ readonly healed: boolean }> {
  const initialHit = await runtime.windowAtPoint(point.x, point.y, signal);
  if (!initialHit || !initialHit.found) {
    return { healed: false };
  }
  if (isSameWindowOrCoLocatedLayer(initialHit, targetWindow)) {
    return { healed: false };
  }

  // 第 1 级主动抬升：原生 activate + AXRaise
  await runtime.activateApp({ pid: targetWindow.pid, windowBounds: targetWindow.bounds }, signal);
  await runtime.sleep(45, signal);
  let hit = await runtime.windowAtPoint(point.x, point.y, signal);
  if (!hit || !hit.found || isSameWindowOrCoLocatedLayer(hit, targetWindow)) {
    return { healed: true };
  }

  // 第 2 级主动抬升：显式 focusWindow 兜底
  try {
    await runtime.client.focusWindow({ windowId: targetWindow.id }, signal);
    await runtime.sleep(55, signal);
  } catch {
    // 忽略 focusWindow 假阴性，以随后的 Z-order 实测为准
  }
  hit = await runtime.windowAtPoint(point.x, point.y, signal);
  if (!hit || !hit.found || isSameWindowOrCoLocatedLayer(hit, targetWindow)) {
    return { healed: true };
  }

  // 同进程小尺寸模态子窗/Sheet 无法被主窗盖过，放行以避免误杀合法弹窗交互
  if (isLikelyInAppModalSheet(hit, targetWindow)) {
    return { healed: true };
  }

  const blockerLabel = `${hit.appName ?? `PID ${String(hit.pid ?? "?")}`}${hit.windowId ? ` (${hit.windowId})` : ""}`;
  throw new StructuredToolError({
    code: "target_occluded",
    message: `目标位置 screen(${String(point.x)}, ${String(point.y)}) 仍被「${blockerLabel}」遮挡，主动抬升「${targetWindow.appName}」(${targetWindow.id}) 后未能置顶，已中止操作以防误点其他窗口。`,
  });
}

/**
 * 焦点守卫：在执行无显式定位的粘贴/危险按键前校验前台应用是否仍归属目标窗口，
 * 防止前一步误点切走窗口后把内容盲粘进错误应用。
 */
export async function assertFrontmostMatchesExpectedWindow(
  runtime: DesktopRuntime,
  expectedWindow: DesktopWindow | undefined,
  actionLabel: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!expectedWindow) return;
  const frontmost = await runtime.getFrontmostApp(signal);
  if (frontmost?.pid !== undefined && frontmost.pid !== expectedWindow.pid) {
    const actualLabel = frontmost.name ?? `PID ${String(frontmost.pid)}`;
    throw new StructuredToolError({
      code: "focus_lost",
      message: `执行${actionLabel}前检测到前台焦点已从「${expectedWindow.appName}」意外切换至「${actualLabel}」，已中止以防误操作其他应用。请重新聚焦并核对界面状态。`,
    });
  }
}

/**
 * 统一受保护物理点击派发（供 click / type 共用）：
 * 优先走 macOS 原生 atomicClick（带鼠标礼让 + 派发前 0.5ms 最终 Z-order 命中确认 + 0px 归位），
 * 仅在原生点击明确不可用（非 macOS / 未编译）时才回退 client.mouseClick。
 */
export async function dispatchPhysicalClick(
  runtime: DesktopRuntime,
  point: { readonly x: number; readonly y: number },
  options: {
    readonly button?: "left" | "right" | "middle";
    readonly clickCount?: 1 | 2;
    readonly modifiers?: readonly string[];
    readonly expectedPid?: number;
    readonly actionLabel?: string;
  } = {},
  signal?: AbortSignal,
): Promise<{ readonly cursorRestored?: boolean }> {
  const button = options.button ?? "left";
  const clickCount = options.clickCount ?? 1;
  const atomic = await runtime.atomicClick(
    {
      x: point.x,
      y: point.y,
      button,
      clickCount,
      ...(options.modifiers !== undefined ? { modifiers: options.modifiers } : {}),
      ...(options.expectedPid !== undefined ? { expectedPid: options.expectedPid } : {}),
    },
    signal,
  );
  if (atomic) {
    if (atomic.clicked === false) {
      const blocker = `${atomic.occludedBy?.appName ?? `PID ${String(atomic.occludedBy?.pid ?? "?")}`}${atomic.occludedBy?.windowId ? ` (${atomic.occludedBy.windowId})` : ""}`;
      const label = options.actionLabel ?? "点击";
      throw new StructuredToolError({
        code: "target_occluded",
        message: `${label}派发前最终命中校验发现目标位置 screen(${String(point.x)}, ${String(point.y)}) 已被「${blocker}」遮挡（可能动画或鼠标礼让期间窗口已切换），已中止以防误触其他应用。`,
      });
    }
    return { cursorRestored: atomic.restoredCursor };
  }
  await runtime.client.mouseClick(point.x, point.y, {
    button,
    count: clickCount,
    ...(options.modifiers !== undefined ? { modifiers: options.modifiers } : {}),
    ...(signal ? { signal } : {}),
  });
  return {};
}

/**
 * 统一受保护键盘按键派发（供 type / press_key 共用）：
 * 每次真正派发硬件按键前自动核对前台归属 expectedWindow，避免工具层漏写焦点守卫。
 */
export async function dispatchGuardedKey(
  runtime: DesktopRuntime,
  combo: string,
  options: {
    readonly expectedWindow?: DesktopWindow;
    readonly actionLabel?: string;
    readonly windowId?: string;
    readonly app?: string;
    readonly headed?: boolean;
  } = {},
  signal?: AbortSignal,
): Promise<void> {
  await assertFrontmostMatchesExpectedWindow(
    runtime,
    options.expectedWindow,
    options.actionLabel ?? `按键 ${combo}`,
    signal,
  );
  await runtime.client.pressKey(combo, {
    ...(options.windowId !== undefined ? { windowId: options.windowId } : {}),
    ...(options.app !== undefined ? { app: options.app } : {}),
    headed: options.headed ?? true,
    ...(signal ? { signal } : {}),
  });
}

/**
 * 激活关联应用、核验目标窗口实时几何坐标并确认落点未被其他应用遮挡：
 * - 窗口已关闭则报 window_not_found；
 * - 窗口尺寸变化超容差报 stale_ref；
 * - 窗口仅发生平移时按最新原点动态修正落点坐标；
 * - 落点若被重叠窗口盖住，优先自动抬升目标窗再执行。
 */
export async function focusAndResolveOcrPoint(
  runtime: DesktopRuntime,
  ref: string,
  signal?: AbortSignal,
): Promise<LivePointResolution & { readonly element: OcrElement }> {
  const match = runtime.observations.findOcrRef(ref);
  if (!match) {
    throw new StructuredToolError({
      code: "stale_ref",
      message: `未找到 OCR 引用 ${ref}（可能已过期），请重新调用 desktop_observe 获取最新画面。`,
    });
  }

  const observedWindow = match.observation.window;
  if (!observedWindow) {
    return {
      element: match.element,
      point: match.element.center,
      elementBounds: match.element.screenBounds,
    };
  }

  await ensureWindowAppActive(runtime, observedWindow, { ...(signal ? { signal } : {}) });

  const liveWindow = await fetchLiveWindow(runtime, observedWindow, signal);
  if (!liveWindow) {
    throw new StructuredToolError({
      code: "window_not_found",
      message: `目标窗口 ${observedWindow.appName} (${observedWindow.id}) 已关闭或不可见，请重新观察桌面。`,
    });
  }

  if (
    Math.abs(liveWindow.bounds.width - observedWindow.bounds.width) > RESIZE_TOLERANCE_PT ||
    Math.abs(liveWindow.bounds.height - observedWindow.bounds.height) > RESIZE_TOLERANCE_PT
  ) {
    throw new StructuredToolError({
      code: "stale_ref",
      message: `窗口 ${liveWindow.appName} 尺寸已由 ${String(Math.round(observedWindow.bounds.width))}x${String(Math.round(observedWindow.bounds.height))} 变为 ${String(Math.round(liveWindow.bounds.width))}x${String(Math.round(liveWindow.bounds.height))}，OCR 引用 ${ref} 已失效，请重新调用 desktop_observe。`,
    });
  }

  const { localBounds } = match.element;
  const screenX = Math.round(liveWindow.bounds.x + localBounds.x);
  const screenY = Math.round(liveWindow.bounds.y + localBounds.y);
  const point = {
    x: Math.round(screenX + localBounds.width / 2),
    y: Math.round(screenY + localBounds.height / 2),
  };

  await ensurePointInteractiveOnWindow(runtime, liveWindow, point, signal);

  return {
    element: match.element,
    window: liveWindow,
    elementBounds: {
      x: screenX,
      y: screenY,
      width: localBounds.width,
      height: localBounds.height,
    },
    point,
  };
}

/**
 * 解析 (x, y) 逻辑坐标，彻底消除 region 裁剪后的坐标系漂移，并防护越界与重叠遮挡：
 * - coordinateSpace="window"（默认）：恒定以完整目标窗口左上角为原点（不再受上次 region 影响），越出窗口边界直接拒绝；
 * - coordinateSpace="region"：显式以最近局部裁剪区域左上角为原点（并补偿窗口平移），越出裁剪区边界直接拒绝；
 * - coordinateSpace="screen"：全局屏幕绝对坐标（若落点在绑定窗口内仍执行防遮挡抬升）。
 */
export async function focusAndResolveCoordinatePoint(
  runtime: DesktopRuntime,
  x: number,
  y: number,
  coordinateSpace: CoordinateSpace,
  signal?: AbortSignal,
  context?: TargetWindowContext,
): Promise<LivePointResolution & { readonly resolvedFrom: CoordinateSpace }> {
  const latest = runtime.observations.latest();

  if (coordinateSpace === "screen") {
    const point = { x: Math.round(x), y: Math.round(y) };
    const anchorWindow = context?.expectedWindow;
    if (anchorWindow) {
      const liveAnchor = (await fetchLiveWindow(runtime, anchorWindow, signal)) ?? anchorWindow;
      if (isPointInsideRect(point, liveAnchor.bounds)) {
        await ensurePointInteractiveOnWindow(runtime, liveAnchor, point, signal);
      }
      return { point, resolvedFrom: "screen", window: liveAnchor };
    }
    return {
      point,
      resolvedFrom: "screen",
    };
  }

  const preferredWindow = context?.expectedWindow ?? latest?.window;
  let liveWindow: DesktopWindow | undefined;
  let liveBounds: Rect | undefined;

  if (preferredWindow) {
    await ensureWindowAppActive(runtime, preferredWindow, { ...(signal ? { signal } : {}) });
    liveWindow = await fetchLiveWindow(runtime, preferredWindow, signal);
    if (!liveWindow) {
      throw new StructuredToolError({
        code: "window_not_found",
        message: `目标窗口 ${preferredWindow.appName} (${preferredWindow.id}) 已关闭或不可见，请重新观察桌面。`,
      });
    }

    if (coordinateSpace === "region") {
      const matchedObs =
        runtime.observations.findObservationByWindowId(liveWindow.id) ??
        (latest?.window?.id === liveWindow.id ? latest : undefined);
      if (matchedObs?.cropped && matchedObs.captureBounds && matchedObs.window) {
        const dx = liveWindow.bounds.x - matchedObs.window.bounds.x;
        const dy = liveWindow.bounds.y - matchedObs.window.bounds.y;
        liveBounds = {
          x: matchedObs.captureBounds.x + dx,
          y: matchedObs.captureBounds.y + dy,
          width: matchedObs.captureBounds.width,
          height: matchedObs.captureBounds.height,
        };
      } else {
        throw new StructuredToolError({
          code: "invalid_input",
          message: `当前窗口「${liveWindow.appName}」(${liveWindow.id}) 没有可用的 region 局部裁剪观察，请改用 coordinateSpace="window"（整窗相对坐标）或先执行带 region 的 desktop_observe。`,
        });
      }
    } else {
      // coordinateSpace="window" 永远以完整实时窗口 bounds 为原点，杜绝局部裁剪引发的坐标漂移
      liveBounds = liveWindow.bounds;
    }
  } else {
    if (coordinateSpace === "region") {
      if (!latest?.cropped || !latest.captureBounds) {
        throw new StructuredToolError({
          code: "invalid_input",
          message:
            '当前没有可用的 region 局部裁剪观察，请改用 coordinateSpace="window" / "screen" 或先执行带 region 的 desktop_observe。',
        });
      }
      liveBounds = latest.captureBounds;
    } else {
      liveBounds = latest?.fullBounds ?? latest?.captureBounds;
    }
  }

  const resolved = runtime.observations.resolveScreenPoint(x, y, coordinateSpace, liveBounds);
  const point = { x: resolved.x, y: resolved.y };

  if (liveBounds && !isPointInsideRect(point, liveBounds)) {
    const scopeName =
      coordinateSpace === "region"
        ? "局部裁剪区"
        : liveWindow
          ? `窗口「${liveWindow.appName}」`
          : "观察区域";
    throw new StructuredToolError({
      code: "target_out_of_bounds",
      message: `坐标 ${coordinateSpace}(${String(x)}, ${String(y)}) 换算为 screen(${String(point.x)}, ${String(point.y)})，已超出${scopeName}合法范围 [0..${String(Math.round(liveBounds.width))}, 0..${String(Math.round(liveBounds.height))}]，已拒绝执行以防误点其他应用。`,
    });
  }

  // 局部观察后窗口若被缩小，也必须确保落点仍在当前实时完整窗口内
  if (liveWindow && coordinateSpace === "region" && !isPointInsideRect(point, liveWindow.bounds)) {
    throw new StructuredToolError({
      code: "target_out_of_bounds",
      message: `局部坐标 region(${String(x)}, ${String(y)}) 换算为 screen(${String(point.x)}, ${String(point.y)})，已超出窗口「${liveWindow.appName}」最新尺寸 ${String(Math.round(liveWindow.bounds.width))}x${String(Math.round(liveWindow.bounds.height))}，请重新调用 desktop_observe。`,
    });
  }

  if (liveWindow) {
    await ensurePointInteractiveOnWindow(runtime, liveWindow, point, signal);
  }

  return {
    point,
    resolvedFrom: resolved.resolvedFrom,
    ...(liveWindow !== undefined ? { window: liveWindow } : {}),
  };
}

import type { AxNode, DesktopWindow, Rect } from "./client.ts";
import type { OcrElement } from "./vision.ts";

export interface IndexedAxElement {
  readonly refId: string;
  readonly role: string;
  readonly name?: string;
  readonly bounds?: Rect;
}

export interface StoredObservation {
  readonly id: string;
  readonly timestamp: number;
  readonly window?: DesktopWindow;
  readonly fullBounds?: Rect;
  readonly captureBounds?: Rect;
  readonly cropped?: boolean;
  readonly axSnapshotId?: string;
  readonly axByRef?: ReadonlyMap<string, IndexedAxElement>;
  readonly ocrByRef: ReadonlyMap<string, OcrElement>;
}

export function indexAxTree(root: AxNode | undefined): ReadonlyMap<string, IndexedAxElement> {
  const map = new Map<string, IndexedAxElement>();
  if (!root) return map;
  const visit = (node: AxNode): void => {
    if (node.refId) {
      map.set(node.refId, {
        refId: node.refId,
        role: node.role,
        ...(node.name !== undefined ? { name: node.name } : {}),
        ...(node.bounds !== undefined ? { bounds: node.bounds } : {}),
      });
    }
    for (const child of node.children ?? []) {
      visit(child);
    }
  };
  visit(root);
  return map;
}

const MAX_HISTORY = 6;
const SPARSE_AX_THRESHOLD = 10;

export function isAxRef(ref: string): boolean {
  return ref.startsWith("@");
}

export function isOcrRef(ref: string): boolean {
  return ref.startsWith("ocr_");
}

export function parseAxSnapshotId(ref: string): string | undefined {
  const match = /^@([^:\s]+):e\d+$/u.exec(ref.trim());
  return match?.[1];
}

export class ObservationStore {
  private counter = 0;
  private readonly history: StoredObservation[] = [];
  private readonly sparseAxApps = new Set<string>();

  nextObservationId(): string {
    this.counter += 1;
    return String(this.counter);
  }

  recordAxRefCount(appName: string, refCount: number): void {
    const key = appName.trim().toLowerCase();
    if (!key) return;
    if (refCount < SPARSE_AX_THRESHOLD) {
      this.sparseAxApps.add(key);
    } else {
      this.sparseAxApps.delete(key);
    }
  }

  isKnownSparseAxApp(appName: string): boolean {
    return this.sparseAxApps.has(appName.trim().toLowerCase());
  }

  record(entry: Omit<StoredObservation, "timestamp">): StoredObservation {
    const stored: StoredObservation = {
      ...entry,
      timestamp: Date.now(),
    };
    this.history.push(stored);
    if (this.history.length > MAX_HISTORY) {
      this.history.shift();
    }
    return stored;
  }

  latest(): StoredObservation | undefined {
    return this.history.at(-1);
  }

  findObservationByWindowId(windowId: string): StoredObservation | undefined {
    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      const obs = this.history[i];
      if (obs?.window?.id === windowId) {
        return obs;
      }
    }
    return undefined;
  }

  findOcrRef(ref: string):
    | {
        readonly element: OcrElement;
        readonly observation: StoredObservation;
        readonly isLatest: boolean;
      }
    | undefined {
    const latestId = this.history.at(-1)?.id;
    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      const obs = this.history[i];
      if (!obs) continue;
      const element = obs.ocrByRef.get(ref);
      if (element) {
        return {
          element,
          observation: obs,
          isLatest: obs.id === latestId,
        };
      }
    }
    return undefined;
  }

  findWindowByAxRef(ref: string): DesktopWindow | undefined {
    const snapshotId = parseAxSnapshotId(ref);
    if (!snapshotId) return undefined;
    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      const obs = this.history[i];
      if (obs?.axSnapshotId === snapshotId && obs.window) {
        return obs.window;
      }
    }
    return undefined;
  }

  findAxRef(ref: string):
    | {
        readonly element: IndexedAxElement;
        readonly window?: DesktopWindow;
      }
    | undefined {
    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      const obs = this.history[i];
      const element = obs?.axByRef?.get(ref);
      if (element) {
        return {
          element,
          ...(obs?.window !== undefined ? { window: obs.window } : {}),
        };
      }
    }
    return undefined;
  }

  /**
   * 将输入坐标解析为全局屏幕逻辑坐标：
   * - "window"（默认）：始终以完整窗口左上角（或整屏观察时的 captureBounds 左上角）为原点，绝不因 region 裁剪漂移；
   * - "region"：显式以最近一次局部裁剪观察的 captureBounds 左上角为原点；
   * - "screen"：全局主屏左上角 (0, 0) 为原点。
   */
  resolveScreenPoint(
    x: number,
    y: number,
    coordinateSpace: "window" | "region" | "screen" = "window",
    liveBounds?: Rect,
  ): {
    readonly x: number;
    readonly y: number;
    readonly resolvedFrom: "window" | "region" | "screen";
  } {
    if (coordinateSpace === "screen") {
      return { x: Math.round(x), y: Math.round(y), resolvedFrom: "screen" };
    }
    if (coordinateSpace === "region") {
      const regionBounds = liveBounds ?? this.latest()?.captureBounds;
      if (!regionBounds) {
        return { x: Math.round(x), y: Math.round(y), resolvedFrom: "screen" };
      }
      return {
        x: Math.round(regionBounds.x + x),
        y: Math.round(regionBounds.y + y),
        resolvedFrom: "region",
      };
    }
    const baseBounds =
      liveBounds ??
      this.latest()?.window?.bounds ??
      this.latest()?.fullBounds ??
      this.latest()?.captureBounds;
    if (!baseBounds) {
      return { x: Math.round(x), y: Math.round(y), resolvedFrom: "screen" };
    }
    return {
      x: Math.round(baseBounds.x + x),
      y: Math.round(baseBounds.y + y),
      resolvedFrom: "window",
    };
  }
}

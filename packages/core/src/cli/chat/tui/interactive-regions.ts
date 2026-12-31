import type { Rect } from "./lib.ts";

export interface PointerPosition {
  readonly x: number;
  readonly y: number;
}

export interface HitRegion {
  readonly id: string;
  readonly rect: Rect;
  readonly onClick: () => void;
}

export function pointInRect(x: number, y: number, rect: Rect): boolean {
  return x >= rect.x && y >= rect.y && x < rect.x + rect.columns && y < rect.y + rect.rows;
}

/**
 * Per-frame interactive hit-region registry for modern GUI direct manipulation
 * (top bar pills, clickable transcript cards, code copy buttons, floating badges, action buttons).
 *
 * Regions registered later take priority over earlier ones (top-most wins).
 */
export class HitRegionRegistry {
  private regions: HitRegion[] = [];
  private pointer: PointerPosition = { x: -1, y: -1 };
  private hovered: HitRegion | undefined;

  /** Resets regions at the beginning of each frame and captures the latest pointer coordinate. */
  beginFrame(pointer: PointerPosition): void {
    this.regions = [];
    this.pointer = pointer;
    // Expanding a row can move its header away from a stationary pointer.
    this.hovered = undefined;
  }

  /**
   * Registers an interactive rectangle for the current frame and returns whether the pointer
   * is currently hovering over it so callers can render hover styles immediately.
   */
  register(id: string, rect: Rect, onClick: () => void): boolean {
    if (rect.columns <= 0 || rect.rows <= 0) {
      return false;
    }
    const region = { id, rect, onClick };
    this.regions.push(region);
    if (!pointInRect(this.pointer.x, this.pointer.y, rect)) {
      return false;
    }
    this.hovered = region;
    return true;
  }

  /** Finds the top-most region under `(x, y)` from the most recently rendered frame. */
  hitTest(x: number, y: number): HitRegion | undefined {
    for (let i = this.regions.length - 1; i >= 0; i -= 1) {
      const region = this.regions[i]!;
      if (pointInRect(x, y, region.rect)) {
        return region;
      }
    }
    return undefined;
  }

  /** Compare against the top-most region under the pointer in the latest frame. */
  updateHover(x: number, y: number): boolean {
    this.pointer = { x, y };
    const next = this.hitTest(x, y);
    if (next === this.hovered) {
      return false;
    }
    this.hovered = next;
    return true;
  }

  /** Dispatches a click to the top-most hit region. Returns true when a region handled it. */
  dispatchClick(x: number, y: number): boolean {
    const hit = this.hitTest(x, y);
    if (hit === undefined) {
      return false;
    }
    hit.onClick();
    return true;
  }
}

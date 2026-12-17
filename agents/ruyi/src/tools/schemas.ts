import { z } from "zod";
import type { AxNode, Rect } from "../client.ts";

export const RectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});

export const WindowSummarySchema = z.object({
  id: z.string(),
  appName: z.string(),
  title: z.string(),
  pid: z.number(),
  bounds: RectSchema,
  isFocused: z.boolean(),
});

export const CoordinateSpaceSchema = z.enum(["window", "region", "screen"]);
export type CoordinateSpace = z.infer<typeof CoordinateSpaceSchema>;

export const McpImageSchema = z.object({
  data: z.string(),
  mimeType: z.string(),
});

export interface CompactAxResult {
  readonly lines: readonly string[];
  readonly truncated: boolean;
  readonly totalNodes: number;
}

/**
 * 将 AX 树序列化为极简紧凑的缩进文本行，显著降低上下文 Token 消耗同时完整保留 @ref、role、name、value 与局部坐标。
 */
export function formatCompactAxTree(
  root: AxNode | undefined,
  windowBounds: Rect | undefined,
  maxLines = 180,
): CompactAxResult {
  if (!root) {
    return { lines: [], truncated: false, totalNodes: 0 };
  }
  const lines: string[] = [];
  let totalNodes = 0;
  let truncated = false;

  const visit = (node: AxNode, depth: number): void => {
    totalNodes += 1;
    if (lines.length >= maxLines) {
      truncated = true;
      return;
    }
    const indent = "  ".repeat(Math.min(depth, 8));
    const parts: string[] = [node.role];
    if (node.refId) parts.push(node.refId);
    if (node.name) parts.push(JSON.stringify(node.name.slice(0, 80)));
    if (node.value && node.value !== node.name) {
      parts.push(`val=${JSON.stringify(node.value.slice(0, 80))}`);
    }
    if (node.states && node.states.length > 0) {
      parts.push(`[${node.states.join(",")}]`);
    }
    if (node.bounds) {
      const rx = windowBounds
        ? Math.round(node.bounds.x - windowBounds.x)
        : Math.round(node.bounds.x);
      const ry = windowBounds
        ? Math.round(node.bounds.y - windowBounds.y)
        : Math.round(node.bounds.y);
      parts.push(
        `(${String(rx)},${String(ry)},${String(Math.round(node.bounds.width))}x${String(Math.round(node.bounds.height))})`,
      );
    }
    if (node.childrenCount !== undefined && (!node.children || node.children.length === 0)) {
      parts.push(`children=${String(node.childrenCount)}`);
    }
    lines.push(`${indent}${parts.join(" ")}`);

    for (const child of node.children ?? []) {
      visit(child, depth + 1);
    }
  };

  visit(root, 0);
  return { lines, truncated, totalNodes };
}

/** 将常见按键别名规范化为 agent-desktop 支持的键名 */
export function normalizeKeyCombo(raw: string, platform: NodeJS.Platform): string {
  const tokens = raw
    .trim()
    .split("+")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);

  const mapped = tokens.map((token) => {
    switch (token) {
      case "enter":
        return "return";
      case "esc":
        return "escape";
      case "del":
        return "delete";
      case "bs":
        return "backspace";
      case "command":
      case "meta":
      case "super":
        return platform === "darwin" ? "cmd" : "meta";
      case "control":
        return "ctrl";
      case "option":
        return "alt";
      case "primary":
        return platform === "darwin" ? "cmd" : "ctrl";
      case "arrowup":
        return "up";
      case "arrowdown":
        return "down";
      case "arrowleft":
        return "left";
      case "arrowright":
        return "right";
      case "spacebar":
        return "space";
      default:
        return token;
    }
  });

  return mapped.join("+");
}

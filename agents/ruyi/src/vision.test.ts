import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  ensurePrivateCacheDir,
  mapOcrBlocksToElements,
  normalizeRegionInBounds,
  parseCgWindowId,
  resolveVisionHelper,
} from "./vision.ts";

describe("vision helpers", () => {
  it("restores the owner executable bit but rejects missing, writable or linked helpers", () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "ruyi-native-"));
    const binary = join(dir, "ruyi-helper");
    try {
      assert.equal(resolveVisionHelper(dir), undefined);
      writeFileSync(binary, "", { mode: 0o600 });
      assert.equal(resolveVisionHelper(dir), binary);
      chmodSync(binary, 0o777);
      assert.equal(resolveVisionHelper(dir), undefined);
      rmSync(binary);
      symlinkSync(process.execPath, binary);
      assert.equal(resolveVisionHelper(dir), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses CGWindowID from agent-desktop window id", () => {
    assert.equal(parseCgWindowId("w-59639"), 59639);
    assert.equal(parseCgWindowId("w-0"), undefined);
    assert.equal(parseCgWindowId("invalid"), undefined);
  });

  it("maps normalized OCR boxes into local and secondary-display global logical coordinates", () => {
    const elements = mapOcrBlocksToElements(
      [{ text: "文件传输助手", confidence: 0.99, nx: 0.1, ny: 0.2, nw: 0.2, nh: 0.05 }],
      { x: 451, y: 1473, width: 872, height: 902 },
      "3",
    );

    assert.equal(elements.length, 1);
    const first = elements[0];
    assert.ok(first);
    assert.equal(first.ref, "ocr_3_1");
    assert.equal(first.text, "文件传输助手");
    assert.deepEqual(first.localBounds, { x: 87, y: 180, width: 174, height: 45 });
    assert.deepEqual(first.screenBounds, { x: 538, y: 1653, width: 174, height: 45 });
    assert.deepEqual(first.center, { x: 625, y: 1676 });
  });

  it("clamps region crops and adds regionOffset to localBounds while keeping screen coordinates exact", () => {
    const fullWindow = { x: 400, y: 200, width: 800, height: 600 };
    const spec = normalizeRegionInBounds({ x: 300, y: 400, width: 600, height: 300 }, fullWindow);
    assert.deepEqual(spec.clampedLocal, { x: 300, y: 400, width: 500, height: 200 });
    assert.deepEqual(spec.screenBounds, { x: 700, y: 600, width: 500, height: 200 });
    assert.equal(spec.normalized.nx, 300 / 800);
    assert.equal(spec.normalized.nw, 500 / 800);

    const elements = mapOcrBlocksToElements(
      [{ text: "如意测试通过", confidence: 0.98, nx: 0.1, ny: 0.25, nw: 0.3, nh: 0.2 }],
      spec.screenBounds,
      "9",
      { x: spec.clampedLocal.x, y: spec.clampedLocal.y },
    );
    const el = elements[0];
    assert.ok(el);
    // localBounds is relative to the full window (300 + 50 = 350, 400 + 50 = 450)
    assert.deepEqual(el.localBounds, { x: 350, y: 450, width: 150, height: 40 });
    // screenBounds is global screen coordinates (700 + 50 = 750, 600 + 50 = 650)
    assert.deepEqual(el.screenBounds, { x: 750, y: 650, width: 150, height: 40 });
    assert.deepEqual(el.center, { x: 825, y: 670 });
  });

  it("rejects symlinked or world-writable cache directories in ensurePrivateCacheDir", () => {
    if (process.platform === "win32") return;
    const base = mkdtempSync(join(tmpdir(), "ruyi-cache-sec-"));
    try {
      const target = join(base, "real-dir");
      const link = join(base, "symlink-dir");
      mkdirSync(target, { mode: 0o700 });
      symlinkSync(target, link);

      const resolvedFromLink = ensurePrivateCacheDir(link);
      assert.notEqual(resolvedFromLink, link);

      const worldWritable = join(base, "writable-dir");
      mkdirSync(worldWritable, { mode: 0o777 });
      chmodSync(worldWritable, 0o777);
      const resolvedFromWritable = ensurePrivateCacheDir(worldWritable);
      assert.notEqual(resolvedFromWritable, worldWritable);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

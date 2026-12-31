import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTestApp } from "tui";
import {
  cycleChatTheme,
  dimBackdrop,
  isChatTheme,
  mixHex,
  paintCanvas,
  resolveRollChatTheme,
  rgbTo256Index,
  syncFrameTheme,
} from "./theme.ts";

describe("cli/chat/tui/theme", () => {
  it("calibrates dark L0/L1/L2/Border to distinct 256-color grayscale anchors", () => {
    const dark = resolveRollChatTheme("dark");
    assert.equal(dark.palette.opaque, true);
    const l0 = rgbTo256Index(dark.palette.canvasBg!);
    const l1 = rgbTo256Index(dark.palette.surfaceBg!);
    const l2 = rgbTo256Index(dark.palette.hoverBg!);
    const border = rgbTo256Index(dark.palette.borderFg!);

    assert.ok(l0 < l1, `expected L0 (${l0}) < L1 (${l1})`);
    assert.ok(l1 < l2, `expected L1 (${l1}) < L2 (${l2})`);
    assert.ok(l2 < border, `expected L2 (${l2}) < Border (${border})`);
  });

  it("calibrates light palette to gentle neutral 256-color steps for Terminal.app", () => {
    const light = resolveRollChatTheme("light");
    assert.equal(light.palette.opaque, true);
    assert.equal(rgbTo256Index(light.palette.canvasBg!), 231);
    assert.equal(rgbTo256Index(light.palette.surfaceBg!), 255);
    assert.equal(rgbTo256Index(light.palette.hoverBg!), 254);
    assert.equal(rgbTo256Index(light.palette.borderFg!), 188);
  });

  it("cycles through dark -> light -> terminal -> dark and validates names", () => {
    assert.equal(isChatTheme("dark"), true);
    assert.equal(isChatTheme("light"), true);
    assert.equal(isChatTheme("terminal"), true);
    assert.equal(isChatTheme("neon"), false);

    assert.equal(cycleChatTheme("dark"), "light");
    assert.equal(cycleChatTheme("light"), "terminal");
    assert.equal(cycleChatTheme("terminal"), "dark");
  });

  it("quantizes mixHex to cap animation style table growth", () => {
    assert.equal(mixHex("#000000", "#ffffff", 0), "#000000");
    assert.equal(mixHex("#000000", "#ffffff", 1), "#ffffff");
    const unique = new Set<string>();
    for (let i = 0; i <= 100; i += 1) {
      unique.add(mixHex("#102030", "#f0e0d0", i / 100, 16));
    }
    assert.ok(unique.size <= 17, `expected <= 17 quantized steps, got ${unique.size}`);
  });

  it("paints opaque canvas, syncs frame.theme in place, and dims backdrop", () => {
    const dark = resolveRollChatTheme("dark");
    const light = resolveRollChatTheme("light");
    let useLight = false;
    let dim = false;

    const app = createTestApp({
      columns: 40,
      rows: 10,
      view: (frame) => {
        const active = useLight ? light : dark;
        syncFrameTheme(frame, active);
        paintCanvas(frame, active);
        if (dim) {
          dimBackdrop(frame, active);
        }
      },
    });

    assert.equal(app.frame.theme.primary.fg, dark.palette.accentFg);
    assert.notEqual(app.frame.cells.styles[0], 0);
    const darkCanvasStyle = app.frame.cells.styles[0];

    dim = true;
    app.frame.redraw();
    app.settle();
    assert.notEqual(app.frame.cells.styles[0], darkCanvasStyle);

    useLight = true;
    dim = false;
    app.frame.redraw();
    app.settle();
    assert.equal(app.frame.theme.primary.fg, light.palette.accentFg);
    assert.notEqual(app.frame.cells.styles[0], darkCanvasStyle);
  });
});

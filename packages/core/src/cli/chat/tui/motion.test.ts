import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTestApp } from "tui";
import {
  drawIndeterminateBar,
  drawSemanticMeter,
  drawShimmerText,
  drawToastPill,
  isReducedMotion,
  ToastState,
} from "./motion.ts";
import { resolveRollChatTheme } from "./theme.ts";

describe("cli/chat/tui/motion", () => {
  it("detects reduced motion from NO_COLOR, TERM=dumb, and ROLL_REDUCED_MOTION", () => {
    assert.equal(isReducedMotion({ env: {} }), false);
    assert.equal(isReducedMotion({ env: { NO_COLOR: "1" } }), true);
    assert.equal(isReducedMotion({ env: { TERM: "dumb" } }), true);
    assert.equal(isReducedMotion({ env: { ROLL_REDUCED_MOTION: "true" } }), true);
  });

  it("renders shimmer text and indeterminate bar with frame.animate() only when motion enabled", () => {
    let reduced = false;
    let animatingCalls = 0;

    const app = createTestApp({
      columns: 40,
      rows: 6,
      view: (frame) => {
        const origAnimate = frame.animate;
        frame.animate = () => {
          animatingCalls += 1;
          origAnimate();
        };
        drawShimmerText(frame, 1, 1, "深度推理中…", {
          baseFg: "#6e7b91",
          highlightFg: "#ffffff",
          bg: "#0a0c10",
          reducedMotion: reduced,
        });
        drawIndeterminateBar(
          frame,
          { x: 1, y: 2, columns: 20, rows: 1 },
          {
            accentFg: "#22d3ee",
            secondaryFg: "#a78bfa",
            trackFg: "#2c3548",
            bg: "#0a0c10",
            reducedMotion: reduced,
          },
        );
        drawSemanticMeter(frame, { x: 1, y: 3, columns: 12, rows: 1 }, 0.5, {
          theme: resolveRollChatTheme("dark"),
        });
      },
    });

    assert.ok(app.screen().join("\n").includes("深度推理中…"));
    assert.ok(animatingCalls > 0);

    animatingCalls = 0;
    reduced = true;
    app.frame.redraw();
    app.settle();
    assert.equal(animatingCalls, 0);
  });

  it("fades ToastState in and stops animating after expiration", () => {
    const theme = resolveRollChatTheme("dark");
    const toast = new ToastState();
    let now = 1_000;
    toast.show("已复制代码", "success", 2_000, now);

    const app = createTestApp({
      columns: 40,
      rows: 4,
      view: (frame) => {
        const snap = toast.sample(frame, now, false);
        if (snap) {
          drawToastPill(frame, frame.rect, snap, theme);
        }
      },
    });

    app.advance(200);
    assert.ok(app.screen().join("\n").includes("已复制代码"));

    // Expire: first frame triggers fade-out transition, advancing completes it
    now = 3_500;
    app.frame.redraw();
    app.settle();
    app.advance(300);
    assert.ok(!app.screen().join("\n").includes("已复制代码"));
  });
});

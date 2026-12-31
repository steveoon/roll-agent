import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createMarkdown,
  createSpring,
  createTransition,
  Dialog,
  drawMeter,
  drawSparkline,
  findMatch,
  runApp,
  ScrollArea,
  Textarea,
  widthOf,
} from "./lib.ts";

describe("cli/chat/tui/lib", () => {
  it("re-exports core tui runtime primitives, motion helpers, meters, and fuzzy search", () => {
    assert.equal(typeof runApp, "function");
    assert.equal(typeof createMarkdown, "function");
    assert.equal(typeof createSpring, "function");
    assert.equal(typeof createTransition, "function");
    assert.equal(typeof drawMeter, "function");
    assert.equal(typeof drawSparkline, "function");
    assert.equal(typeof findMatch, "function");
    assert.equal(typeof Dialog.Root, "function");
    assert.equal(typeof ScrollArea.Root, "function");
    assert.equal(typeof Textarea.Root, "function");
    assert.equal(widthOf("输入"), 4);
  });
});

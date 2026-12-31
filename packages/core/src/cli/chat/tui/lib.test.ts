import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMarkdown, Dialog, runApp, ScrollArea, Textarea, widthOf } from "./lib.ts";

describe("cli/chat/tui/lib", () => {
  it("re-exports core tui runtime primitives and unicode width helpers", () => {
    assert.equal(typeof runApp, "function");
    assert.equal(typeof createMarkdown, "function");
    assert.equal(typeof Dialog.Root, "function");
    assert.equal(typeof ScrollArea.Root, "function");
    assert.equal(typeof Textarea.Root, "function");
    assert.equal(widthOf("输入"), 4);
  });
});

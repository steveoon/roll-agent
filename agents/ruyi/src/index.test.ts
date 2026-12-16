import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { isMainEntrypoint } from "./index.ts";

describe("isMainEntrypoint", () => {
  it("matches paths containing spaces and CJK characters", () => {
    const filePath = "/Users/test/Application Support/如意 Agent/dist/index.js";
    const fileUrl = pathToFileURL(filePath).href;
    assert.equal(isMainEntrypoint(fileUrl, filePath, "darwin"), true);
  });

  it("matches through symlinks to the same file", () => {
    const dir = mkdtempSync(join(tmpdir(), "ruyi-entry-test-"));
    try {
      const target = join(dir, "index.js");
      const link = join(dir, "index-link.js");
      writeFileSync(target, "// entry\n");
      symlinkSync(target, link);
      assert.equal(isMainEntrypoint(pathToFileURL(target).href, link, "darwin"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns false for different files or missing argv[1]", () => {
    assert.equal(isMainEntrypoint("file:///a/index.js", undefined), false);
    assert.equal(isMainEntrypoint("file:///a/index.js", "/a/other.js", "darwin"), false);
  });
});

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { pathToFileURL } from "node:url";
import { openMarkdownLink, parseMarkdownLink } from "./markdown-link.ts";

it("resolves local Markdown references without changing web fragments or query strings", () => {
  const path = resolve("中文 file.md");
  for (const href of [
    "./中文%20file.md:20-33",
    "中文 file.md:20:9",
    `${pathToFileURL(path).href}#L20`,
  ]) {
    assert.deepEqual(parseMarkdownLink(href), { kind: "local", path });
  }
  assert.deepEqual(parseMarkdownLink("~/docs/index.md"), {
    kind: "local",
    path: join(homedir(), "docs/index.md"),
  });
  const url = "https://github.com/org/repo/blob/main/file.ts?a=2&b=3#L189-L235";
  assert.deepEqual(parseMarkdownLink(url), { kind: "web", url });
});

it("ignores unsupported schemes, control characters, invalid paths and remote shares", () => {
  for (const href of [
    "#heading",
    "mailto:x@y.com",
    "tel:123",
    "javascript:alert(1)",
    "data:text/html,x",
    "https://user@host",
    "https://",
    "file://remote/share",
    "//host/file",
    "%5C%5Chost%5Cfile",
    "./bad%00file",
    "./%zz",
    "./a\u202eb",
    "https://test.org/\n",
  ]) {
    assert.equal(parseMarkdownLink(href), undefined, href);
  }
});

it("opens URLs as one argument and reveals files without launching them", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "roll-link-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "脚本 & demo.sh");
  await writeFile(path, "");
  const calls: string[][] = [];
  const launch = async (command: string, args: string[]) => {
    calls.push([command, ...args]);
  };
  const url = "https://example.org/?x=1&y=2#L12";
  for (const platform of ["darwin", "linux", "win32"] as const) {
    await openMarkdownLink({ kind: "web", url }, platform, launch);
    await openMarkdownLink({ kind: "local", path }, platform, launch);
  }
  await openMarkdownLink({ kind: "local", path: dir }, "darwin", launch);
  await assert.rejects(
    openMarkdownLink({ kind: "local", path: join(dir, "missing") }, "darwin", launch),
  );
  assert.deepEqual(calls, [
    ["open", url],
    ["open", "-R", path],
    ["xdg-open", url],
    ["xdg-open", dir],
    ["rundll32.exe", "url.dll,FileProtocolHandler", url],
    ["explorer.exe", "/select,", path],
    ["open", "-a", "Finder", dir],
  ]);
});

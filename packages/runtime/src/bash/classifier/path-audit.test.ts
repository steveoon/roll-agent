import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { auditPathArgs, containsEscapingRedirection, isEscapingPathArg } from "./path-audit.ts";

const WORKDIR = resolve(import.meta.dirname, "../../../../..");

test("isEscapingPathArg 识别绝对路径、~ 与 .. 路径段", () => {
  assert.equal(isEscapingPathArg("/etc/passwd"), true);
  assert.equal(isEscapingPathArg("~/.ssh/id_rsa"), true);
  assert.equal(isEscapingPathArg("~"), true);
  assert.equal(isEscapingPathArg(".."), true);
  assert.equal(isEscapingPathArg("../secrets"), true);
  assert.equal(isEscapingPathArg("a/../../b"), true);
  assert.equal(isEscapingPathArg("C:\\Windows\\System32"), true);
  assert.equal(isEscapingPathArg("README.md"), false);
  assert.equal(isEscapingPathArg("src/index.ts"), false);
  assert.equal(isEscapingPathArg("a..b"), false);
  assert.equal(isEscapingPathArg("HEAD~1..HEAD"), false);
  assert.equal(isEscapingPathArg("main..dev"), false);
});

test("路径命令带逃逸参数 → outside-workspace", () => {
  assert.equal(auditPathArgs("cat", ["cat", "~/.ssh/id_rsa"], WORKDIR), "outside-workspace");
  assert.equal(auditPathArgs("cat", ["cat", "/etc/passwd"], WORKDIR), "outside-workspace");
  assert.equal(auditPathArgs("find", ["find", "/", "-name", "x"], WORKDIR), "outside-workspace");
  assert.equal(
    auditPathArgs("tail", ["tail", "-f", "/var/log/system.log"], WORKDIR),
    "outside-workspace",
  );
  assert.equal(auditPathArgs("ls", ["ls", "-la", "../.."], WORKDIR), "outside-workspace");
  assert.equal(auditPathArgs("cd", ["cd", "/tmp"], WORKDIR), "outside-workspace");
  assert.equal(auditPathArgs("cd", ["cd", ".."], WORKDIR), "outside-workspace");
  assert.equal(auditPathArgs("cd", ["cd"], WORKDIR), "outside-workspace");
  assert.equal(auditPathArgs("cd", ["cd", "-"], WORKDIR), "outside-workspace");
  assert.equal(
    auditPathArgs("sed", ["sed", "-n", "1,5p", "~/.zshrc"], WORKDIR),
    "outside-workspace",
  );
  assert.equal(auditPathArgs("base64", ["base64", "/etc/passwd"], WORKDIR), "outside-workspace");
  assert.equal(
    auditPathArgs("git", ["git", "diff", "--no-index", "/a", "/b"], WORKDIR),
    "outside-workspace",
  );
  assert.equal(auditPathArgs("cp", ["cp", "~/.ssh/id_rsa", "."], WORKDIR), "outside-workspace");
  assert.equal(auditPathArgs("node", ["node", "../outside.js"], WORKDIR), "outside-workspace");
});

test("工作区内现存相对路径 → safe，未创建或非路径标识符 → unverified", () => {
  assert.equal(auditPathArgs("cat", ["cat", "README.md"], WORKDIR), "safe");
  assert.equal(auditPathArgs("ls", ["ls", "-la"], WORKDIR), "safe");
  assert.equal(auditPathArgs("ls", ["ls", "packages"], WORKDIR), "safe");
  assert.equal(auditPathArgs("find", ["find", ".", "-name", "*.ts"], WORKDIR), "safe");
  assert.equal(auditPathArgs("sed", ["sed", "-n", "2,5p", "README.md"], WORKDIR), "safe");
  assert.equal(auditPathArgs("git", ["git", "log", "main..dev"], WORKDIR), "unverified");
  assert.equal(auditPathArgs("git", ["git", "diff", "HEAD~1"], WORKDIR), "unverified");
  assert.equal(
    auditPathArgs("git", ["git", "commit", "-m", "docs: mention /etc/passwd"], WORKDIR),
    "unverified",
  );
  assert.equal(auditPathArgs("cat", ["cat"], WORKDIR), "safe");
  assert.equal(auditPathArgs("cat", ["cat", "not-created-yet.txt"], WORKDIR), "unverified");
  assert.equal(
    auditPathArgs("node", ["node", "-e", "console.log('/etc/passwd')"], WORKDIR),
    "unverified",
  );
});

test("grep/rg 首个非 flag 参数与短选项簇 pattern 豁免，越界目标返回 outside-workspace", () => {
  assert.equal(auditPathArgs("grep", ["grep", "/api/users", "package.json"], WORKDIR), "safe");
  assert.equal(auditPathArgs("rg", ["rg", "a..b", "packages"], WORKDIR), "safe");
  assert.equal(auditPathArgs("grep", ["grep", "secret", "~/.zshrc"], WORKDIR), "outside-workspace");
  assert.equal(
    auditPathArgs("rg", ["rg", "secret", "/Users/someone"], WORKDIR),
    "outside-workspace",
  );
  assert.equal(
    auditPathArgs("grep", ["grep", "-r", "foo", "../other"], WORKDIR),
    "outside-workspace",
  );
  assert.equal(auditPathArgs("rg", ["rg", "--", "-z", "../outside"], WORKDIR), "outside-workspace");
  assert.equal(
    auditPathArgs("grep", ["grep", "-neTODO", "/etc/passwd"], WORKDIR),
    "outside-workspace",
  );
  assert.equal(
    auditPathArgs("grep", ["grep", "-ne", "TODO", "/etc/passwd"], WORKDIR),
    "outside-workspace",
  );
  assert.equal(auditPathArgs("rg", ["rg", "-neTODO", "/etc/passwd"], WORKDIR), "outside-workspace");
  assert.equal(
    auditPathArgs("rg", ["rg", "-ne", "TODO", "/etc/passwd"], WORKDIR),
    "outside-workspace",
  );
});

test("重定向扫描区分工作区内文件、/dev/null 与越界路径", () => {
  assert.equal(containsEscapingRedirection("pnpm test 2>/dev/null", WORKDIR), false);
  assert.equal(containsEscapingRedirection("echo ok > dist/out.log", WORKDIR), false);
  assert.equal(containsEscapingRedirection("echo pwn >> ~/.zshrc", WORKDIR), true);
  assert.equal(containsEscapingRedirection("cat < /etc/passwd", WORKDIR), true);
});

test("非文件类命令跳过路径审计", () => {
  assert.equal(auditPathArgs("echo", ["echo", "/etc/passwd"], WORKDIR), "safe");
  assert.equal(auditPathArgs("which", ["which", "node"], WORKDIR), "safe");
  assert.equal(auditPathArgs("seq", ["seq", "1", "10"], WORKDIR), "safe");
  assert.equal(auditPathArgs("expr", ["expr", "1", "+", "2"], WORKDIR), "safe");
});

test(
  "存在于工作区内但 realpath 越界的 symlink → outside-workspace",
  { skip: process.platform === "win32" },
  (context) => {
    const fixture = mkdtempSync(join(tmpdir(), "roll-path-audit-"));
    context.after(() => rmSync(fixture, { recursive: true, force: true }));
    const workdir = join(fixture, "workspace");
    const outsideDir = join(fixture, "outside");
    mkdirSync(workdir);
    mkdirSync(outsideDir);
    writeFileSync(join(fixture, "outside.txt"), "outside");
    writeFileSync(join(workdir, "inside.txt"), "inside");
    symlinkSync("../outside.txt", join(workdir, "innocent.txt"));
    symlinkSync("../outside", join(workdir, "escape"));

    assert.equal(auditPathArgs("cat", ["cat", "inside.txt"], workdir), "safe");
    assert.equal(auditPathArgs("cat", ["cat", join(workdir, "inside.txt")], workdir), "unverified");
    assert.equal(
      containsEscapingRedirection(`printf 'A\\n' >> "${join(workdir, "new.log")}"`, workdir),
      false,
    );
    assert.equal(
      auditPathArgs("cat", ["cat", join(outsideDir, "secret.txt")], workdir),
      "outside-workspace",
    );
    assert.equal(auditPathArgs("cat", ["cat", "innocent.txt"], workdir), "outside-workspace");
    assert.equal(
      auditPathArgs("cat", ["cat", "escape/late-secret.txt"], workdir),
      "outside-workspace",
    );
    assert.equal(
      auditPathArgs("grep", ["grep", "-f", "innocent.txt", "inside.txt"], workdir),
      "outside-workspace",
    );
  },
);

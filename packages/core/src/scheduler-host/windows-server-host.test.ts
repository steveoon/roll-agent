import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { resolveWindowsPowerShellExecutable } from "../companion-host/windows-system.ts";
import {
  resolveWindowsServerHost,
  withWindowsServerHost,
} from "../execution-environment/windows-server-host.ts";
import { describeSchedulerServiceBinary } from "./service-binary.ts";

const windowsOnly = { skip: process.platform !== "win32" };
const server = join(
  import.meta.dirname,
  "../../native/prebuilt",
  `win32-${process.arch}`,
  "Roll Server.exe",
);

test("宿主独立于包路径，摘要变化时成功切换后才清理旧副本", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "roll-server-sync-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "Roll Server.exe");
  const installedDir = join(dir, "user", "server");
  writeFileSync(source, "v1");
  const first = resolveWindowsServerHost(source, installedDir);
  assert.equal(existsSync(first.executablePath), false);
  await withWindowsServerHost(first, async () => {
    assert.equal(readFileSync(first.executablePath, "utf8"), "v1");
  });
  const unrelated = join(installedDir, "personal.exe");
  writeFileSync(unrelated, "keep");
  writeFileSync(source, "v2");
  const next = resolveWindowsServerHost(source, installedDir);
  assert.notEqual(next.executablePath, first.executablePath);
  assert.equal(readFileSync(first.executablePath, "utf8"), "v1");
  const binary = (host: typeof first) => ({
    command: process.execPath,
    cliEntrypoint: import.meta.filename,
    rollVersion: "1.0.0",
    hostAppPath: host.executablePath,
    hostAppDigest: host.digest,
  });
  const report = describeSchedulerServiceBinary(binary(first), binary(next), existsSync);
  assert.equal(report.status, "outdated");
  assert.match(report.reason ?? "", /restart --installed-settings/u);
  assert.equal(report.hostAppExists, true);
  await assert.rejects(
    withWindowsServerHost(next, async () => {
      throw new Error("handshake failed");
    }),
    /handshake failed/u,
  );
  assert.ok(existsSync(first.executablePath));
  await withWindowsServerHost(next, async () => {
    assert.ok(existsSync(first.executablePath));
    assert.equal(readFileSync(next.executablePath, "utf8"), "v2");
  });
  assert.equal(existsSync(first.executablePath), false);
  assert.equal(readFileSync(unrelated, "utf8"), "keep");
});

test(
  "Windows Roll Server 在应用初始化之前将 stdout 和 stderr 追加到日志",
  windowsOnly,
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "roll server 中文-"));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    const log = join(dir, "启动 诊断.log");
    writeFileSync(log, "previous\n");
    const result = spawnSync(
      server,
      [
        "--log-file",
        log,
        "--",
        process.execPath,
        "-e",
        'process.stdout.write("started\\n"); throw new Error("early-failure");',
      ],
      { stdio: "ignore", timeout: 15_000 },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(readFileSync(log, "utf8"), /^previous\nstarted\n[\s\S]*Error: early-failure/u);
  },
);

test(
  "Windows Roll Server 日志父目录缺失时降级启动，命令行含前导空白仍保留参数",
  windowsOnly,
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "roll-server-fallback-"));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    const missingLog = join(dir, "deleted-data-dir", "scheduler.log");
    const marker = join(dir, "started.txt");
    const fallback = spawnSync(
      server,
      [
        "--log-file",
        missingLog,
        "--",
        process.execPath,
        "-e",
        'require("node:fs").writeFileSync(process.argv[1], "ok"); process.exitCode = 19;',
        marker,
      ],
      { stdio: "ignore", timeout: 15_000 },
    );
    assert.ifError(fallback.error);
    assert.equal(fallback.status, 19);
    assert.equal(readFileSync(marker, "utf8"), "ok");

    // Start-Process quotes FilePath ("Roll Server.exe") while preserving leading spaces in ArgumentList.
    const leadingWhitespace = spawnSync(
      resolveWindowsPowerShellExecutable(),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$p = Start-Process -Wait -PassThru -FilePath $env:ROLL_SERVER -ArgumentList $env:ROLL_ARGS; exit $p.ExitCode",
      ],
      {
        stdio: "ignore",
        timeout: 15_000,
        env: {
          ...process.env,
          ROLL_SERVER: server,
          ROLL_ARGS: `   --log-file "${missingLog}" -- "${process.execPath}" -e "process.exitCode = 23"`,
        },
      },
    );
    assert.ifError(leadingWhitespace.error);
    assert.equal(leadingWhitespace.status, 23);
  },
);

test("Windows Roll Server 在打开日志或启动进程之前拒绝非 node.exe", windowsOnly, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "roll-server-target-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "denied.log");
  for (const name of ["cmd.exe", "powershell.exe", "not-node.exe"]) {
    const result = spawnSync(
      server,
      [
        "--log-file",
        log,
        "--",
        join(process.env.SystemRoot ?? "C:\\Windows", "System32", name),
        "/?",
      ],
      { stdio: "ignore", timeout: 5000 },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 160); // ERROR_BAD_ARGUMENTS
    assert.equal(existsSync(log), false);
  }
});

test("Windows Roll Server 保留 Node 参数，失败重试三次后透传退出码", windowsOnly, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "roll server 参数-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const output = join(dir, "argv.json");
  const args = ["中文 目录", 'a"b', "C:\\data dir\\", "", "--flag"];
  const probe = `require("node:fs").appendFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)) + "\\n");
    process.exitCode = 37;`;
  const result = spawnSync(
    server,
    [
      "--retry-ms=10",
      "--log-file",
      join(dir, "启动 日志.log"),
      "--",
      process.execPath,
      "-e",
      probe,
      "--",
      output,
      ...args,
    ],
    {
      stdio: "ignore",
      timeout: 15_000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 37);
  const calls = readFileSync(output, "utf8").trim().split(/\r?\n/u);
  assert.deepEqual(calls, Array<string>(4).fill(JSON.stringify(args)));
});

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!existsSync(path)) {
    assert.ok(Date.now() < deadline, `等待测试进程写入 ${path} 超时`);
    await delay(50);
  }
}

test("Windows Roll Server 被终止时只回收 daemon，保留其子进程", windowsOnly, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "roll-server-lifecycle-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const entry = join(dir, "daemon.cjs");
  // Only a surviving worker can acknowledge its parent's exit. Both probes stop on fixture cleanup.
  writeFileSync(
    entry,
    `const fs = require("node:fs");
    setInterval(() => { if (!fs.existsSync(__filename)) process.exit(0); }, 100);
    setTimeout(() => process.exit(1), 60_000);
    if (process.argv[2] === "worker") {
      const daemon = process.ppid;
      process.kill(daemon, 0);
      fs.writeFileSync(__filename + ".ready", "");
      setInterval(() => {
        try { process.kill(daemon, 0); }
        catch (error) {
          if (error.code !== "ESRCH") throw error;
          fs.writeFileSync(__filename + ".settled", "");
          process.exit(0);
        }
      }, 50);
    } else {
      // Match createInvocationSpawner: libuv ties a non-detached worker to its parent.
      require("node:child_process").spawn(process.execPath, [__filename, "worker"], {
        stdio: "ignore", windowsHide: true, detached: true
      });
    }`,
  );
  const host = spawn(
    server,
    ["--retry-ms=10", "--log-file", join(dir, "启动 日志.log"), "--", process.execPath, entry],
    { stdio: "ignore" },
  );
  t.after(() => {
    if (!host.killed) host.kill();
  });
  await once(host, "spawn");
  await waitForFile(`${entry}.ready`);
  assert.ok(host.kill());
  await waitForFile(`${entry}.settled`);
});

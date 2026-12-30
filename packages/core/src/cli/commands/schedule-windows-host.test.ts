import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { describeSchedulerServiceBinary } from "../../scheduler-host/service-binary.ts";
import { describeWindowsSchedulerHost } from "./schedule-windows-host.ts";

test("Windows 宿主诊断区分未安装、探测失败、旧版 node 与宿主文件存在", () => {
  const node = { command: "node.exe", cliEntrypoint: "roll.js", rollVersion: "1" };
  const current = { ...node, hostAppPath: "C:\\Roll\\Roll Server-123.exe" };
  const legacy = describeSchedulerServiceBinary(node, current, () => true);
  const present = describeSchedulerServiceBinary(current, current, () => true);
  assert.equal(describeWindowsSchedulerHost(false, undefined).status, "not-installed");
  assert.equal(describeWindowsSchedulerHost(false, undefined, "probe failed").status, "unknown");
  assert.equal(describeWindowsSchedulerHost(true, undefined).status, "unknown");
  assert.equal(describeWindowsSchedulerHost(true, legacy).status, "legacy-node");
  assert.equal(describeWindowsSchedulerHost(true, present).status, "present");
});

for (const command of ["schedule-setup", "schedule-service-status"]) {
  test(`Windows ${command} 从已安装服务记录诊断宿主文件丢失，文本和 JSON 提供登录与提权限制`, () => {
    const home = mkdtempSync(join(tmpdir(), "roll-windows-host-"));
    try {
      const hostAppPath = join(home, "Roll Server-123.exe");
      mkdirSync(join(home, ".roll-agent"));
      writeFileSync(
        join(home, ".roll-agent", "scheduler-service.json"),
        JSON.stringify({
          schemaVersion: 1,
          phase: "installed",
          dataDir: home,
          maxConcurrentRuns: 2,
          binary: {
            command: process.execPath,
            cliEntrypoint: process.execPath,
            rollVersion: "1",
            hostAppPath,
          },
        }),
      );
      // 只替换计划任务系统调用，两个入口仍读取隔离的服务记录并检查真实文件。
      const service = new URL("../../scheduler-host/service.ts", import.meta.url).href;
      const mock = `export * from '${service}';
        export const createSchedulerServiceController = () => ({
          status: async () => ({ installed: true, running: false })
        });`;
      writeFileSync(
        join(home, "mock.mjs"),
        `export function resolve(id, ctx, next) {
          if (id === '../../scheduler-host/service.ts')
            return { shortCircuit: true, url: "data:text/javascript,${encodeURIComponent(mock)}" };
          return next(id, ctx);
        }`,
      );
      const child = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--experimental-sqlite",
          "--input-type=module",
          "--eval",
          `import {register} from 'node:module';
           register('./mock.mjs', import.meta.url);
           const {default: cmd} = await import('${new URL(`./${command}.ts`, import.meta.url).href}');
           Object.defineProperty(process, 'platform', {value: 'win32'});
           await cmd.run({args: {check: true}});
           await cmd.run({args: {json: true}});`,
          process.execPath,
        ],
        { cwd: home, env: { HOME: home, USERPROFILE: home }, encoding: "utf8", timeout: 10_000 },
      );
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      assert.ok(child.stderr.includes(hostAppPath), child.stderr);
      assert.doesNotMatch(child.stderr, /macOS TCC|尚未安装/u);
      const details: unknown = JSON.parse(child.stdout);
      const binary = { status: "broken", hostAppExists: false };
      assert.partialDeepStrictEqual(details, {
        windowsHost: { status: "missing", path: hostAppPath },
        ...(command === "schedule-setup"
          ? { service: { binary }, permissionsRequired: false }
          : { binary }),
      });
      for (const output of [child.stderr, child.stdout]) {
        assert.match(output, /可能.*Defender.*隔离/u);
        assert.match(output, /restart --installed-settings/u);
        assert.match(output, /InteractiveToken.*登录/u);
        assert.match(output, /UAC\/UIPI.*管理员/u);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

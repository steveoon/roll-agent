import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// 仅替换向导直接依赖的系统操作。配置、已安装服务 metadata 与向导分支都走真实代码。
function runSetup(scenario: "upgrade" | "busy" | "standalone" | "unavailable") {
  const home = mkdtempSync(join(tmpdir(), "roll-schedule-setup-"));
  try {
    const cwd = join(home, "work");
    const installed = join(home, "installed");
    mkdirSync(cwd);
    mkdirSync(join(home, ".roll-agent"));
    writeFileSync(join(cwd, "roll.config.yaml"), JSON.stringify({ scheduler: { dataDir: cwd } }));
    writeFileSync(
      join(home, ".roll-agent", "scheduler-service.json"),
      JSON.stringify({
        schemaVersion: 1,
        phase: "installed",
        dataDir: installed,
        maxConcurrentRuns: 6,
        retention: { maxAgeDays: 300, maxThreadsPerSchedule: 600 },
      }),
    );
    const mocks = {
      "@clack/prompts": `
        export const isCancel = () => false;
        export const confirm = async () => true;
        export const select = async ({ options }) => {
          // 让辅助功能复检的三秒等待窗口过期，模拟授权在重启前尚未生效。
          let now = Date.now();
          Date.now = () => (now += 4000);
          return options[0].value;
        };
      `,
      "../../scheduler-host/service.ts": `
        export const withSchedulerServiceManagementLock = async fn => fn();
      `,
      "./schedule-service-utils.ts": `
        export const assertNodeSqliteAvailable = async () => {};
        export const describeInstalledSchedulerServiceBinary = () => ({status: 'outdated'});
        export const describeSchedulerServiceRestartRefusal = () => 'RESTART_REFUSED';
        export const installSchedulerServiceUnlocked = () => { throw Error('unexpected install') };
        export const probeSchedulerService = () => { throw Error('unexpected status') };
        export const restartInstalledSchedulerServiceUnlocked = async ({force}) => {
          if (force) throw Error('unexpected force');
          console.log('restart-installed');
          return { action: process.env.SCENARIO === 'busy' ? 'refuse-live-runs' : 'restart' };
        };
      `,
      "../../scheduler-host/macos-server-host.ts": `
        export * from '${new URL("../../scheduler-host/macos-server-host.ts", import.meta.url).href}';
        let probes = 0;
        export const probeMacOsHostPermissions = async ({controlSocketPath}) => {
          console.log(controlSocketPath);
          if (process.env.SCENARIO === 'unavailable') {
            return {source: 'unavailable', displayName: 'Roll Server', accessibility: 'denied',
              screenRecording: 'denied', readyForDesktopAutomation: false, error: 'Roll Server 缺少执行权限'};
          }
          const offline = process.env.SCENARIO === 'standalone';
          const ready = offline || ++probes >= 4;
          return {source: offline ? 'standalone-probe' : 'live-socket', displayName: 'Roll Server',
            accessibility: offline || probes >= 3 ? 'full' : 'denied', screenRecording: ready ? 'granted' : 'denied',
            readyForDesktopAutomation: ready};
        };
        export const requestMacOsHostPermission = async ({controlSocketPath}) => console.log(controlSocketPath);
      `,
    };
    writeFileSync(
      join(cwd, "mocks.mjs"),
      `const mocks = ${JSON.stringify(mocks)};
       export function resolve(id, ctx, next) {
         if (ctx.parentURL?.endsWith('/schedule-setup.ts') && Object.hasOwn(mocks, id))
           return {shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mocks[id])};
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
         register('./mocks.mjs', import.meta.url);
         const {default: setup} = await import('${new URL("./schedule-setup.ts", import.meta.url).href}');
         Object.defineProperty(process, 'platform', {value: 'darwin'});
         for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, 'isTTY', {value: true});
         await setup.run({args: {check: ['standalone', 'unavailable'].includes(process.env.SCENARIO)}});`,
      ],
      {
        cwd,
        env: { HOME: home, USERPROFILE: home, SCENARIO: scenario },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    assert.ifError(child.error);
    return { ...child, socket: join(installed, "roll-server.sock") };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("setup 升级旧服务、辅助功能和录屏权限刷新均保留已安装设置，探针和授权请求使用同一个已安装 socket", () => {
  const { status, stderr, stdout, socket } = runSetup("upgrade");
  assert.equal(status, 0, stderr);
  assert.deepEqual(stdout.trim().split(/\r?\n/u), [
    "restart-installed",
    socket,
    socket,
    socket,
    "restart-installed",
    socket,
    socket,
    "restart-installed",
    socket,
  ]);
  assert.match(stderr, /后台权限全部就绪/u);
});

test("setup 升级遇到运行中的任务时报告拒绝并停止引导", () => {
  const { status, stderr, stdout } = runSetup("busy");
  assert.equal(status, 1, stderr);
  assert.match(stderr, /RESTART_REFUSED/u);
  assert.doesNotMatch(stderr, /已就绪/u);
  assert.equal(stdout.trim(), "restart-installed");
});

test("setup --check 保留独立探针结果，不宣称后台服务权限已就绪", () => {
  const { status, stderr, stdout, socket } = runSetup("standalone");
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), socket);
  assert.match(stderr, /standalone-probe/u);
  assert.doesNotMatch(stderr, /全部就绪/u);
});

test("setup --check 探针不可用时显示诊断，不把占位状态误报为系统未授权", () => {
  const { status, stderr, stdout, socket } = runSetup("unavailable");
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), socket);
  assert.match(stderr, /Roll Server 缺少执行权限/u);
  assert.doesNotMatch(stderr, /未授权|权限引导/u);
});

test("formatMacOsManualAddHint 按 macOS 版本与权限类型输出路径、拖入及 ⌘⇧G 引导", async () => {
  const { formatMacOsManualAddHint } = await import("./schedule-setup.ts");
  const appPath = "/Users/demo/Library/Application Support/Roll/Roll Server.app";

  const mac26Screen = formatMacOsManualAddHint({
    permission: "screen-recording",
    appPath,
    osMajorVersion: 26,
  });
  assert.match(mac26Screen, /\/Applications/u);
  assert.match(mac26Screen, /在访达中定位它/u);
  assert.match(mac26Screen, /⌘⇧G/u);
  assert.ok(mac26Screen.includes(appPath));

  const mac26Ax = formatMacOsManualAddHint({
    permission: "accessibility",
    appPath,
    osMajorVersion: 26,
  });
  assert.match(mac26Ax, /辅助功能/u);
  assert.match(mac26Ax, /⌘⇧G/u);
  assert.ok(mac26Ax.includes(appPath));

  const mac27Ax = formatMacOsManualAddHint({
    permission: "accessibility",
    appPath,
    osMajorVersion: 27,
  });
  assert.match(mac27Ax, /系统与 App 保护覆盖/u);
  assert.match(mac27Ax, /控制整台 Mac 和所有 App/u);

  const mac27Screen = formatMacOsManualAddHint({
    permission: "screen-recording",
    appPath,
    osMajorVersion: 27,
  });
  assert.match(mac27Screen, /录屏与系统录音/u);
  assert.match(mac27Screen, /⌘⇧G/u);
  assert.ok(mac27Screen.includes(appPath));
});

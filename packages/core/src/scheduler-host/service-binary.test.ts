import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SCHEDULER_SERVICE_BINARY_STATUSES,
  SCHEDULER_SERVICE_RESTART_COMMAND,
  describeSchedulerServiceBinary,
} from "./service-binary.ts";

const current = {
  command: "/nvm/v24/bin/node",
  cliEntrypoint: "/nvm/v24/lib/node_modules/@roll-agent/core/dist/cli/index.js",
  rollVersion: "0.9.1",
};

test("未记录 binary 的旧 metadata 报 unknown，并提示重装后才可检测", () => {
  const report = describeSchedulerServiceBinary(undefined, current, () => true);
  assert.equal(report.status, SCHEDULER_SERVICE_BINARY_STATUSES.unknown);
  assert.equal(report.recorded, undefined);
  assert.match(report.reason ?? "", /未记录/u);
  assert.match(report.reason ?? "", new RegExp(SCHEDULER_SERVICE_RESTART_COMMAND, "u"));
});

test("固化的 node 或 CLI 入口已不存在时报 broken，指出缺失路径", () => {
  const recorded = { ...current, command: "/nvm/v22/bin/node" };
  const report = describeSchedulerServiceBinary(
    recorded,
    current,
    (path) => path !== recorded.command,
  );
  assert.equal(report.status, SCHEDULER_SERVICE_BINARY_STATUSES.broken);
  assert.equal(report.commandExists, false);
  assert.equal(report.entrypointExists, true);
  assert.match(report.reason ?? "", /node 已不存在/u);
  assert.match(report.reason ?? "", /\/nvm\/v22\/bin\/node/u);
  assert.match(report.reason ?? "", new RegExp(SCHEDULER_SERVICE_RESTART_COMMAND, "u"));
});

test("路径都存在但版本或路径与当前 roll 不同时报 outdated", () => {
  const byVersion = describeSchedulerServiceBinary(
    { ...current, rollVersion: "0.9.0" },
    current,
    () => true,
  );
  assert.equal(byVersion.status, SCHEDULER_SERVICE_BINARY_STATUSES.outdated);
  assert.equal(byVersion.versionMismatch, true);
  assert.match(byVersion.reason ?? "", /v0\.9\.0/u);
  assert.match(byVersion.reason ?? "", /v0\.9\.1/u);
  assert.doesNotMatch(byVersion.reason ?? "", /正在运行的 daemon/u);
  const byPath = describeSchedulerServiceBinary(
    { ...current, command: "/nvm/v22/bin/node" },
    current,
    () => true,
  );
  assert.equal(byPath.status, SCHEDULER_SERVICE_BINARY_STATUSES.outdated);
  assert.equal(byPath.versionMismatch, false);
  assert.match(byPath.reason ?? "", /node 与当前不同/u);
});

test("记录与当前完全一致时报 current 且无 reason", () => {
  const report = describeSchedulerServiceBinary(current, current, () => true);
  assert.equal(report.status, SCHEDULER_SERVICE_BINARY_STATUSES.current);
  assert.equal(report.reason, undefined);
  assert.equal(report.commandExists, true);
  assert.equal(report.entrypointExists, true);
  assert.equal(report.versionMismatch, false);
});

test("Windows 旧计划任务提示保留安装设置切换到无窗口宿主", () => {
  const withHost = { ...current, hostAppPath: "C:\\Roll\\Roll Server.exe" };
  const legacy = describeSchedulerServiceBinary(
    { ...current, hostAppPath: "C:\\node_modules\\core\\dist\\native\\win32-x64\\Roll Server.exe" },
    withHost,
    () => true,
  );
  assert.equal(legacy.status, "outdated");
  assert.match(legacy.reason ?? "", /包目录.*restart --installed-settings/u);
  const upgrade = describeSchedulerServiceBinary(current, withHost, () => true);
  assert.equal(upgrade.status, SCHEDULER_SERVICE_BINARY_STATUSES.outdated);
  assert.match(upgrade.reason ?? "", /restart --installed-settings.*Roll Server\.exe/u);
  assert.equal(describeSchedulerServiceBinary(withHost, withHost, () => true).status, "current");
  const missing = describeSchedulerServiceBinary(
    withHost,
    withHost,
    (path) => path !== withHost.hostAppPath,
  );
  assert.equal(missing.status, SCHEDULER_SERVICE_BINARY_STATUSES.broken);
  assert.equal(missing.hostAppExists, false);
});

test("从裸 node 升级到 Roll Server.app 托管时报 outdated，宿主缺失时报 broken", () => {
  const withHost = {
    ...current,
    hostAppPath:
      "/Users/tester/Library/Application Support/Roll/Roll Server.app/Contents/MacOS/RollServer",
    hostAppDigest: "sha256-v1",
  };
  const upgrade = describeSchedulerServiceBinary(current, withHost, () => true);
  assert.equal(upgrade.status, SCHEDULER_SERVICE_BINARY_STATUSES.outdated);
  assert.match(upgrade.reason ?? "", /Roll Server\.app/u);

  const missingHost = describeSchedulerServiceBinary(
    withHost,
    withHost,
    (path) => path !== withHost.hostAppPath,
  );
  assert.equal(missingHost.status, SCHEDULER_SERVICE_BINARY_STATUSES.broken);
  assert.equal(missingHost.hostAppExists, false);
  assert.match(missingHost.reason ?? "", /Roll Server 宿主已不存在/u);

  const digestDrift = describeSchedulerServiceBinary(
    withHost,
    { ...withHost, hostAppDigest: "sha256-v2" },
    () => true,
  );
  assert.equal(digestDrift.status, SCHEDULER_SERVICE_BINARY_STATUSES.outdated);
  assert.match(digestDrift.reason ?? "", /宿主版本已更新/u);
});

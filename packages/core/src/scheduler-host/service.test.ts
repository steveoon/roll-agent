import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  bundledWindowsServerPath,
  resolveWindowsServerHost,
} from "../execution-environment/windows-server-host.ts";
import { createBundledRollInvocation } from "../companion-host/invocation.ts";
import {
  createMacOsLaunchAgentPlanForIdentity,
  createWindowsScheduledTaskPlanForIdentity,
} from "../companion-host/service.ts";
import { SCHEDULER_SERVICE_LABEL, createSchedulerPaths } from "./paths.ts";
import {
  installSchedulerServiceControllerSafely,
  schedulerServiceIdentity,
  withSchedulerServiceManagementLock,
} from "./service.ts";

test("scheduler service identity 指向 roll schedule daemon --foreground", () => {
  const invocation = createBundledRollInvocation({
    command: "/bundle/node",
    cliEntrypoint: "/bundle/roll.js",
    execArgv: ["--experimental-strip-types", "--inspect"],
  });
  const home = "/Users/tester";
  const dataDir = resolve(home, ".roll-agent", "scheduler");
  const identity = schedulerServiceIdentity(createSchedulerPaths(dataDir, home), invocation, {
    maxConcurrentRuns: 3,
  });
  assert.equal(identity.label, SCHEDULER_SERVICE_LABEL);
  assert.equal(
    identity.plistPath,
    join(home, "Library", "LaunchAgents", "dev.roll-agent.scheduler.plist"),
  );
  assert.equal(identity.logPath, join(dataDir, "scheduler.log"));
  assert.deepEqual(identity.programArguments, [
    "/bundle/node",
    "--experimental-strip-types",
    "/bundle/roll.js",
    "schedule",
    "daemon",
    "--foreground",
    "--data-dir",
    dataDir,
    "--max-concurrent-runs",
    "3",
  ]);
  const plan = createMacOsLaunchAgentPlanForIdentity(identity, 501);
  assert.equal(plan.serviceTarget, `gui/501/${SCHEDULER_SERVICE_LABEL}`);
});

test("scheduler service identity 传入 macOsHostExecutable 时由 Roll Server 监督启动", () => {
  const invocation = createBundledRollInvocation({
    command: "/bundle/node",
    cliEntrypoint: "/bundle/roll.js",
    execArgv: [],
  });
  const home = "/Users/tester";
  const dataDir = resolve(home, ".roll-agent", "scheduler");
  const paths = createSchedulerPaths(dataDir, home);
  const hostExec =
    "/Users/tester/Library/Application Support/Roll/Roll Server.app/Contents/MacOS/RollServer";
  const identity = schedulerServiceIdentity(paths, invocation, {
    maxConcurrentRuns: 2,
    macOsHostExecutable: hostExec,
  });
  assert.deepEqual(identity.programArguments.slice(0, 5), [
    hostExec,
    "--supervise",
    "--control-socket",
    paths.controlSocketPath,
    "--",
  ]);
  assert.equal(identity.programArguments[5], "/bundle/node");
});

test("scheduler service identity 把 metadata generation 传给 daemon 启动握手", () => {
  const invocation = createBundledRollInvocation({
    command: "/bundle/node",
    cliEntrypoint: "/bundle/roll.js",
    execArgv: [],
  });
  const dataDir = "/Users/tester/.roll-agent/scheduler";
  const identity = schedulerServiceIdentity(
    createSchedulerPaths(dataDir, "/Users/tester"),
    invocation,
    { maxConcurrentRuns: 2, generation: "service-generation" },
  );

  assert.deepEqual(identity.programArguments.slice(-2), [
    "--service-generation",
    "service-generation",
  ]);
});

test("scheduler service identity 固化安装时解析出的 retention 保留期参数", () => {
  const invocation = createBundledRollInvocation({
    command: "/bundle/node",
    cliEntrypoint: "/bundle/roll.js",
    execArgv: [],
  });
  const home = "/Users/tester";
  const dataDir = resolve(home, ".roll-agent", "scheduler");
  const identity = schedulerServiceIdentity(createSchedulerPaths(dataDir, home), invocation, {
    maxConcurrentRuns: 2,
    retention: { maxAgeDays: 90, maxThreadsPerSchedule: 250 },
    generation: "gen-90d",
  });

  assert.deepEqual(identity.programArguments, [
    "/bundle/node",
    "/bundle/roll.js",
    "schedule",
    "daemon",
    "--foreground",
    "--data-dir",
    dataDir,
    "--max-concurrent-runs",
    "2",
    "--retention-max-age-days",
    "90",
    "--retention-max-threads-per-schedule",
    "250",
    "--service-generation",
    "gen-90d",
  ]);
});

test("scheduler service management lock serializes install and uninstall across data-dir changes", async () => {
  const home = mkdtempSync(join(tmpdir(), "roll-scheduler-service-lock-"));
  let releaseFirst: (() => void) | undefined;
  let markEntered: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  try {
    const first = withSchedulerServiceManagementLock(async () => {
      markEntered?.();
      await gate;
      return "first";
    }, home);
    await entered;
    await assert.rejects(
      withSchedulerServiceManagementLock(async () => "second", home),
      /另一个 roll schedule service/u,
    );
    releaseFirst?.();
    assert.equal(await first, "first");
    assert.equal(
      await withSchedulerServiceManagementLock(async () => "after-release", home),
      "after-release",
    );
  } finally {
    releaseFirst?.();
    rmSync(home, { recursive: true, force: true });
  }
});

test("failed scheduler service install disables and stops a partially registered task", async () => {
  const events: string[] = [];
  const controller = {
    install: async () => {
      events.push("install");
      throw new Error("start failed");
    },
    uninstall: async () => undefined,
    start: async () => undefined,
    status: async () => ({ installed: true, running: false, enabled: true }),
    disable: async () => {
      events.push("disable");
    },
    stop: async () => {
      events.push("stop");
    },
  };

  await assert.rejects(installSchedulerServiceControllerSafely(controller), /start failed/u);
  assert.deepEqual(events, ["install", "disable", "stop"]);
});

test("failed scheduler service install still disables when Task status is unreadable", async () => {
  const events: string[] = [];
  const controller = {
    install: async () => {
      events.push("install");
      throw new Error("run failed");
    },
    uninstall: async () => undefined,
    start: async () => undefined,
    status: async () => {
      events.push("status-error");
      throw new Error("query failed");
    },
    disable: async () => {
      events.push("disable");
    },
    stop: async () => {
      events.push("stop");
    },
  };

  await assert.rejects(installSchedulerServiceControllerSafely(controller), /run failed/u);
  assert.deepEqual(events, ["install", "status-error", "disable", "stop"]);
});

test("service 注册成功但 daemon generation 未就绪时仍清理半安装服务", async () => {
  const events: string[] = [];
  const controller = {
    install: async () => {
      events.push("install");
    },
    uninstall: async () => undefined,
    start: async () => undefined,
    status: async () => ({ installed: true, running: false, enabled: true }),
    disable: async () => {
      events.push("disable");
    },
    stop: async () => {
      events.push("stop");
    },
  };

  await assert.rejects(
    installSchedulerServiceControllerSafely(controller, async () => {
      throw new Error("daemon generation did not become ready");
    }),
    /generation did not become ready/u,
  );
  assert.deepEqual(events, ["install", "disable", "stop"]);
});

test("scheduler identity 携带 Windows XML 路径与显示名", () => {
  const invocation = createBundledRollInvocation({
    command: "/bundle/node",
    cliEntrypoint: "/bundle/roll.js",
    execArgv: [],
  });
  const home = "/Users/tester";
  const dataDir = resolve(home, ".roll-agent", "scheduler");
  const identity = schedulerServiceIdentity(createSchedulerPaths(dataDir, home), invocation, {
    maxConcurrentRuns: 2,
  });
  assert.equal(identity.displayName, "roll schedule daemon");
  assert.equal(identity.windowsTaskXmlPath, join(dataDir, "scheduler-task.xml"));
});

test("Windows 计划任务通过 Roll Server.exe 启动原有 daemon，长路径仍经 XML 注册", () => {
  const longEntrypoint = `C:\\Users\\tester\\AppData\\Local\\pnpm\\global\\5\\.pnpm\\@roll-agent+core@0.12.0\\node_modules\\@roll-agent\\core\\bin\\roll.js`;
  const invocation = createBundledRollInvocation({
    command: "C:\\Program Files\\nodejs\\node.exe",
    cliEntrypoint: longEntrypoint,
    execArgv: ["--disable-warning=ExperimentalWarning", "--experimental-sqlite"],
  });
  const paths = createSchedulerPaths(
    "C:\\Users\\tester\\.roll-agent\\scheduler",
    "C:\\Users\\tester",
  );
  const host = resolveWindowsServerHost(undefined, resolve("独立 目录"));
  const identity = schedulerServiceIdentity(paths, invocation, {
    windowsHostExecutable: host.executablePath,
    maxConcurrentRuns: 2,
    generation: "win-gen",
  });
  const plan = createWindowsScheduledTaskPlanForIdentity(identity, "C:\\Windows");
  assert.deepEqual(identity.programArguments, [
    host.executablePath,
    "--retry-ms=60000",
    "--log-file",
    paths.logPath,
    "--",
    invocation.command,
    ...invocation.execArgv,
    invocation.cliEntrypoint,
    "schedule",
    "daemon",
    "--foreground",
    "--data-dir",
    resolve("C:\\Users\\tester\\.roll-agent\\scheduler"),
    "--max-concurrent-runs",
    "2",
    "--service-generation",
    "win-gen",
  ]);
  assert.ok(plan.taskCommand.length > 261);
  assert.equal(plan.create.args.includes("/TR"), false);
  assert.equal(plan.create.args.includes(plan.taskCommand), false);
  const xml = plan.renderTaskXml({ userId: "S-1-5-21-1-2-3-1001" });
  assert.ok(xml.includes(`<Command>${host.executablePath}</Command>`));
  assert.ok(
    xml.includes(
      `<Arguments>"--retry-ms=60000" "--log-file" "${paths.logPath}" "--" "${invocation.command}"`,
    ),
  );
  assert.match(xml, /"--service-generation" "win-gen"<\/Arguments>/u);
  assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>/u);
  assert.match(xml, /<Description>roll schedule daemon<\/Description>/u);
});

test("Windows 发布包从当前 Core 对应架构目录加载宿主", () => {
  const root = resolve("fixture-core");
  for (const arch of ["x64", "arm64"] as const) {
    assert.equal(
      bundledWindowsServerPath(root, arch),
      join(root, "dist", "native", `win32-${arch}`, "Roll Server.exe"),
    );
  }
});

test("POSIX 半安装的 LaunchAgent 在 readiness 失败时直接卸载，避免下次登录拉起一个不领任务的 daemon", async () => {
  const events: string[] = [];
  const controller = {
    install: async () => {
      events.push("install");
    },
    uninstall: async () => {
      events.push("uninstall");
    },
    start: async () => undefined,
    stop: async () => {
      events.push("stop");
    },
    status: async () => ({ installed: true, running: false }),
  };
  await assert.rejects(
    installSchedulerServiceControllerSafely(controller, async () => {
      throw new Error("generation not ready");
    }),
    /generation not ready/u,
  );
  assert.deepEqual(events, ["install", "uninstall"]);
});

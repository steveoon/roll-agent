import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigurableToolPolicy } from "./configurable-policy.ts";
import { ScheduleToolGrantPolicy } from "./schedule-grant-policy.ts";
import { UnattendedToolPolicy } from "./unattended-policy.ts";
import {
  SCHEDULE_TOOL_GRANT_MODES,
  derivePermanentGrantPatchFromApproval,
  scheduleToolGrantPatternSchema,
} from "../scheduler/tool-grants.ts";
import { buildFileToolset } from "../tool-bridge/file-tools/index.ts";
import { ToolRegistry } from "../tool-bridge/naming.ts";
import { isNormalizedToolResult, TOOL_OUTCOME_KINDS } from "../tool-bridge/normalize-result.ts";

test("ScheduleToolGrantPolicy：未配置或 inherit 模式保持底层策略不变", () => {
  const base = new ConfigurableToolPolicy({ defaultMode: "guarded" });
  const nonePolicy = new ScheduleToolGrantPolicy({
    inner: base,
    grants: undefined,
    workdir: "/tmp/work",
  });
  const inheritPolicy = new ScheduleToolGrantPolicy({
    inner: base,
    grants: { mode: SCHEDULE_TOOL_GRANT_MODES.inherit, allowTools: ["ruyi-agent.*"] },
    workdir: "/tmp/work",
  });
  const ctx = { agentName: "ruyi-agent", toolName: "desktop_click", input: {} };
  assert.equal(nonePolicy.check(ctx).action, "confirm");
  assert.equal(inheritPolicy.check(ctx).action, "confirm");
});

test("ScheduleToolGrantPolicy：allowTools 精确与 Agent 通配放行非破坏性工具，未声明工具仍拦截", () => {
  const base = new ConfigurableToolPolicy({ defaultMode: "guarded" });
  const granted = new ScheduleToolGrantPolicy({
    inner: base,
    grants: {
      mode: SCHEDULE_TOOL_GRANT_MODES.grants,
      allowTools: ["ruyi-agent.*", "browser-use-agent.zhipin_say_hello"],
    },
    workdir: "/tmp/work",
  });
  const unattended = new UnattendedToolPolicy(granted);

  assert.equal(
    unattended.check({ agentName: "ruyi-agent", toolName: "desktop_click", input: {} }).action,
    "allow",
  );
  assert.equal(
    unattended.check({
      agentName: "browser-use-agent",
      toolName: "zhipin_say_hello",
      input: { ref: "c1" },
    }).action,
    "allow",
  );
  // 未声明的写操作仍被拦截并进入待确认清单
  assert.equal(
    unattended.check({
      agentName: "browser-use-agent",
      toolName: "zhipin_send_message",
      input: { text: "hi" },
    }).action,
    "deny",
  );
  assert.equal(unattended.deniedConfirmations.length, 1);
  assert.equal(unattended.deniedConfirmations[0]?.toolName, "zhipin_send_message");
});

test("ScheduleToolGrantPolicy 红线：底层 deny 与 destructiveHint 永不可绕过", () => {
  const denyOverrideBase = new ConfigurableToolPolicy({
    defaultMode: "guarded",
    overrides: { "ruyi-agent.desktop_click": "deny" },
  });
  const grantedOverDeny = new ScheduleToolGrantPolicy({
    inner: denyOverrideBase,
    grants: { mode: SCHEDULE_TOOL_GRANT_MODES.grants, allowTools: ["ruyi-agent.*"] },
    workdir: "/tmp/work",
  });
  assert.equal(
    grantedOverDeny.check({ agentName: "ruyi-agent", toolName: "desktop_click", input: {} }).action,
    "deny",
  );

  const globalDenyBase = new ConfigurableToolPolicy({ defaultMode: "deny" });
  const grantedOverGlobalDeny = new ScheduleToolGrantPolicy({
    inner: globalDenyBase,
    grants: {
      mode: SCHEDULE_TOOL_GRANT_MODES.grants,
      allowTools: ["ruyi-agent.*"],
      allowSafeShell: true,
    },
    workdir: "/tmp/work",
  });
  assert.equal(
    grantedOverGlobalDeny.check({ agentName: "ruyi-agent", toolName: "desktop_click", input: {} })
      .action,
    "deny",
  );

  const guardedBase = new ConfigurableToolPolicy({ defaultMode: "guarded" });
  const grantedWithDestructive = new ScheduleToolGrantPolicy({
    inner: guardedBase,
    grants: {
      mode: SCHEDULE_TOOL_GRANT_MODES.grants,
      allowTools: ["ruyi-agent.*", "roll.bash"],
      allowSafeShell: true,
    },
    workdir: "/tmp/work",
  });
  assert.equal(
    grantedWithDestructive.check({
      agentName: "ruyi-agent",
      toolName: "desktop_delete_all",
      input: {},
      annotations: { destructiveHint: true },
    }).action,
    "confirm",
  );
  assert.equal(
    grantedWithDestructive.check({
      agentName: "roll",
      toolName: "bash",
      input: { command: "rm -rf /tmp/foo" },
      annotations: { destructiveHint: true },
    }).action,
    "confirm",
  );
});

test("ScheduleToolGrantPolicy：工作区外路径仅在显式 allowReadPaths 内且防前缀伪匹配与 symlink 逃逸", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-grant-paths-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workdir = join(root, "work");
  const allowedDir = join(root, "docs");
  const siblingPrefixDir = join(root, "docs-secret");
  mkdirSync(workdir);
  mkdirSync(allowedDir);
  mkdirSync(siblingPrefixDir);
  const allowedFile = join(allowedDir, "a.txt");
  const secretFile = join(siblingPrefixDir, "b.txt");
  writeFileSync(allowedFile, "ok", "utf8");
  writeFileSync(secretFile, "secret", "utf8");
  const escapeLink = join(allowedDir, "escape.txt");
  if (process.platform !== "win32") {
    symlinkSync(secretFile, escapeLink);
  }

  const base = new ConfigurableToolPolicy({ defaultMode: "guarded" });
  const policy = new ScheduleToolGrantPolicy({
    inner: base,
    grants: {
      mode: SCHEDULE_TOOL_GRANT_MODES.grants,
      // 即使账本被篡改写入 roll.*，策略层仍拦截内置工具通配且不开放未授权外路径
      allowTools: ["roll.*"],
      allowReadPaths: [allowedDir],
    },
    workdir,
  });

  // roll.* 在 Schema 层即被禁止，且在策略层也不会放行 write_file / bash / schedule_create
  assert.equal(scheduleToolGrantPatternSchema.safeParse("roll.*").success, false);
  assert.equal(
    policy.check({
      agentName: "roll",
      toolName: "write_file",
      input: { file_path: "a.txt", content: "x" },
      annotations: {},
    }).action,
    "confirm",
  );
  assert.equal(
    policy.check({
      agentName: "roll",
      toolName: "bash",
      input: { command: "echo hi" },
      annotations: {},
    }).action,
    "confirm",
  );

  // 显式 allowTools 写 roll.bash 或 roll.schedule_create 也不绕过 allowSafeShell / 不可授权红线
  const strictShellPolicy = new ScheduleToolGrantPolicy({
    inner: base,
    grants: {
      mode: SCHEDULE_TOOL_GRANT_MODES.grants,
      allowTools: ["roll.bash", "roll.schedule_create", "roll.agent_install"],
    },
    workdir,
  });
  assert.equal(
    strictShellPolicy.check({
      agentName: "roll",
      toolName: "bash",
      input: { command: "echo hi" },
      annotations: {},
    }).action,
    "confirm",
  );
  assert.equal(
    strictShellPolicy.check({
      agentName: "roll",
      toolName: "schedule_create",
      input: {},
      annotations: {},
    }).action,
    "confirm",
  );
  assert.equal(
    strictShellPolicy.check({
      agentName: "roll",
      toolName: "agent_install",
      input: {},
      annotations: {},
    }).action,
    "confirm",
  );

  // 命中 allowReadPaths 的只读文件工具 → allow
  assert.equal(
    policy.check({
      agentName: "roll",
      toolName: "read_file",
      input: { path: allowedFile },
      annotations: { readOnlyHint: true, escapesWorkspaceHint: true },
    }).action,
    "allow",
  );
  // 前缀相近目录 docs-secret → 仍 confirm
  assert.equal(
    policy.check({
      agentName: "roll",
      toolName: "read_file",
      input: { path: secretFile },
      annotations: { readOnlyHint: true, escapesWorkspaceHint: true },
    }).action,
    "confirm",
  );
  if (process.platform !== "win32") {
    // 指向外部的 symlink → 仍 confirm
    assert.equal(
      policy.check({
        agentName: "roll",
        toolName: "read_file",
        input: { path: escapeLink },
        annotations: { readOnlyHint: true, escapesWorkspaceHint: true },
      }).action,
      "confirm",
    );
  }
});

test("guarded 下精确授权 write_file 和 edit_file 只放行工作区内写入，外部只读路径仍需审批写入", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-grant-write-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workdir = join(root, "work");
  const outside = join(root, "reports");
  mkdirSync(workdir);
  mkdirSync(outside);
  const policy = new UnattendedToolPolicy(
    new ScheduleToolGrantPolicy({
      inner: new ConfigurableToolPolicy({ defaultMode: "guarded" }),
      grants: {
        mode: SCHEDULE_TOOL_GRANT_MODES.grants,
        allowTools: ["roll.write_file", "roll.edit_file"],
        allowReadPaths: [outside],
      },
      workdir,
    }),
  );
  const { readTools, editTools } = buildFileToolset({ workdir }, new ToolRegistry(), {
    policy,
    requestApproval: async () => assert.fail("无人值守不应请求交互审批"),
  });
  const tools = { ...readTools, ...editTools };
  const run = async (name: string, input: Record<string, unknown>) => {
    const tool = tools[name];
    assert.ok(tool?.execute);
    const result = await tool.execute(input, {
      toolCallId: name,
      messages: [],
      context: undefined,
    });
    assert.ok(isNormalizedToolResult(result));
    return result.outcome.kind;
  };

  for (const dir of [workdir, outside]) {
    const inside = dir === workdir;
    const expected = inside ? TOOL_OUTCOME_KINDS.success : TOOL_OUTCOME_KINDS.policyDenied;
    const fresh = join(dir, "new.txt");
    const existing = join(dir, "existing.txt");
    writeFileSync(existing, "before");
    assert.equal(await run("roll__write_file", { file_path: fresh, content: "new" }), expected);
    assert.equal(existsSync(fresh), inside);
    assert.equal(await run("roll__read_file", { path: existing }), TOOL_OUTCOME_KINDS.success);
    assert.equal(
      await run("roll__edit_file", {
        file_path: existing,
        edits: [{ old_string: "before", new_string: "after" }],
      }),
      expected,
    );
    assert.equal(readFileSync(existing, "utf8"), inside ? "after" : "before");
  }
  assert.deepEqual(
    policy.deniedConfirmations.map((item) => [
      item.toolName,
      item.fileWriteBaseline?.admittedExternal,
    ]),
    [
      ["write_file", true],
      ["edit_file", true],
    ],
  );
});

test("ScheduleToolGrantPolicy：allowSafeShell 放行工作区内安全命令，拦截危险和越界命令", () => {
  const base = new ConfigurableToolPolicy({ defaultMode: "guarded" });
  const policy = new ScheduleToolGrantPolicy({
    inner: base,
    grants: {
      mode: SCHEDULE_TOOL_GRANT_MODES.grants,
      allowTools: [],
      allowSafeShell: true,
    },
    workdir: "/tmp/work",
  });

  assert.equal(
    policy.check({
      agentName: "roll",
      toolName: "bash",
      input: { command: "osascript -e 'display notification \"ok\"'" },
      annotations: {},
    }).action,
    "allow",
  );
  assert.equal(
    policy.check({
      agentName: "roll",
      toolName: "bash",
      input: { command: "cat /etc/passwd" },
      annotations: { escapesWorkspaceHint: true },
    }).action,
    "confirm",
  );
  assert.equal(
    policy.check({
      agentName: "roll",
      toolName: "bash",
      input: { command: "rm -rf ." },
      annotations: { destructiveHint: true },
    }).action,
    "confirm",
  );
});

test("derivePermanentGrantPatchFromApproval：按风险边界精确推导永久授权补丁", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "roll-derive-grant-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workdir = join(root, "work");
  const outsideDir = join(root, "outside");
  mkdirSync(workdir);
  mkdirSync(outsideDir);
  const outsideFile = join(outsideDir, "report.txt");
  writeFileSync(outsideFile, "data", "utf8");

  const mcp = derivePermanentGrantPatchFromApproval({
    agentName: "ruyi-agent",
    toolName: "desktop_click",
    cwd: workdir,
    inputJson: JSON.stringify({ windowId: "w-1" }),
    reason: "写/发送类操作",
  });
  assert.equal(mcp.eligible, true);
  if (mcp.eligible) {
    assert.deepEqual(mcp.patch, { allowTools: ["ruyi-agent.desktop_click"] });
  }

  const extRead = derivePermanentGrantPatchFromApproval({
    agentName: "roll",
    toolName: "read_file",
    cwd: workdir,
    inputJson: JSON.stringify({ path: outsideFile }),
    reason: "读取工作目录以外的文件",
  });
  assert.equal(extRead.eligible, true);
  if (extRead.eligible) {
    assert.deepEqual(extRead.patch, { allowReadPaths: [outsideFile] });
  }

  const safeShell = derivePermanentGrantPatchFromApproval({
    agentName: "roll",
    toolName: "bash",
    cwd: workdir,
    inputJson: JSON.stringify({ command: "echo hello", workdir }),
    reason: "未知操作，默认需确认",
  });
  assert.equal(safeShell.eligible, true);
  if (safeShell.eligible) {
    assert.deepEqual(safeShell.patch, { allowSafeShell: true });
  }

  const dangerousShell = derivePermanentGrantPatchFromApproval({
    agentName: "roll",
    toolName: "bash",
    cwd: workdir,
    inputJson: JSON.stringify({ command: "rm -rf /tmp/x", workdir }),
    reason: "未知操作，默认需确认",
  });
  assert.equal(dangerousShell.eligible, false);

  const fileWrite = derivePermanentGrantPatchFromApproval({
    agentName: "roll",
    toolName: "write_file",
    cwd: workdir,
    inputJson: JSON.stringify({ file_path: "a.txt", content: "x" }),
    reason: "写/发送类操作",
  });
  assert.equal(fileWrite.eligible, false);

  const destructive = derivePermanentGrantPatchFromApproval({
    agentName: "ruyi-agent",
    toolName: "desktop_click",
    cwd: workdir,
    inputJson: "{}",
    reason: "破坏性操作",
  });
  assert.equal(destructive.eligible, false);
});

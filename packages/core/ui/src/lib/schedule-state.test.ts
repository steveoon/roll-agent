import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ScheduleStatusSummary } from "../types.ts";
import {
  SCHEDULE_ACTION_PATHS,
  SCHEDULE_ADD_EXAMPLE,
  SCHEDULE_KILL_CONFIRM,
  deriveRollServerAppPath,
  deriveScheduleWarnings,
  describeApprovalStatus,
  describeRunStatus,
  describeScheduleAction,
  describeScheduleActionResult,
  formatApprovalInputPreview,
  formatApprovalSummaryTarget,
  getInvocationCancelMode,
  isScheduleUnavailableError,
  type ScheduleAction,
} from "./schedule-state.ts";

function statusFixture(overrides: {
  installed?: boolean;
  running?: boolean;
  liveness?: string;
  active?: number;
  metadataStatus?: string;
  metadataPhase?: string;
  binary?: { status: string; reason?: string };
  installedDataDir?: string;
  unresolvedPlaceholders?: readonly string[];
}): ScheduleStatusSummary {
  return {
    dataDir: "/tmp/sched",
    logPath: "/tmp/sched/scheduler.log",
    daemon: { liveness: overrides.liveness ?? "running" },
    service: {
      metadataStatus: overrides.metadataStatus ?? "valid",
      ...(overrides.metadataPhase !== undefined ? { metadataPhase: overrides.metadataPhase } : {}),
      installed: overrides.installed ?? true,
      running: overrides.running ?? true,
      ...(overrides.binary !== undefined ? { binary: overrides.binary } : {}),
      ...(overrides.installedDataDir !== undefined
        ? { installedDataDir: overrides.installedDataDir }
        : {}),
    },
    schedules: { total: 2, active: overrides.active ?? 2, paused: 0, completed: 0 },
    ...(overrides.unresolvedPlaceholders !== undefined
      ? { unresolvedPlaceholders: overrides.unresolvedPlaceholders }
      : {}),
  };
}

describe("schedule-state", () => {
  it("reports a legacy daemon as a recoverable warning rather than hiding task data", () => {
    const status = statusFixture({});
    const warnings = deriveScheduleWarnings({
      ...status,
      daemon: { liveness: "running", requiresRestart: true },
    });
    assert.ok(
      warnings.some(
        (warning) => warning.includes("任务与历史仍可查询") && warning.includes("写入操作暂不可用"),
      ),
    );
  });
  it("keeps one HTTP path per action", () => {
    const actions = Object.keys(SCHEDULE_ACTION_PATHS) as ScheduleAction[];
    assert.deepEqual(actions.sort(), [
      "approve",
      "cancel",
      "extend",
      "notify-on-complete",
      "pause",
      "reject",
      "request-permission",
      "resume",
      "reveal-host",
      "service-install",
      "service-restart",
      "service-uninstall",
      "test-notification",
    ]);
    const paths = Object.values(SCHEDULE_ACTION_PATHS);
    assert.equal(new Set(paths).size, paths.length);
    for (const path of paths) {
      assert.match(path, /^\/api\/schedule\//u);
    }
  });

  it("presents every action and requires confirmation only for uninstall", () => {
    for (const action of Object.keys(SCHEDULE_ACTION_PATHS) as ScheduleAction[]) {
      const presentation = describeScheduleAction(action);
      assert.ok(presentation.label.length > 0);
      assert.ok(presentation.progress.length > 0);
    }
    assert.ok(describeScheduleAction("service-uninstall").confirm);
    assert.equal(describeScheduleAction("pause").confirm, undefined);
    assert.match(SCHEDULE_KILL_CONFIRM, /进程树/u);
  });

  it("maps run statuses onto display tones with a neutral fallback", () => {
    assert.deepEqual(describeRunStatus("completed"), { label: "成功", tone: "ok" });
    assert.deepEqual(describeRunStatus("failed"), { label: "失败", tone: "error" });
    assert.deepEqual(describeRunStatus("running"), { label: "运行中", tone: "active" });
    assert.deepEqual(describeRunStatus("mystery"), { label: "mystery", tone: "neutral" });
  });

  it("offers plain cancel for queued runs and kill for running ones", () => {
    assert.equal(getInvocationCancelMode("pending"), "cancel");
    assert.equal(getInvocationCancelMode("claimed"), "cancel");
    assert.equal(getInvocationCancelMode("retry"), "cancel");
    assert.equal(getInvocationCancelMode("running"), "kill");
    assert.equal(getInvocationCancelMode("completed"), undefined);
    assert.equal(getInvocationCancelMode("failed"), undefined);
  });

  it("derives warnings for the states users must act on", () => {
    assert.deepEqual(deriveScheduleWarnings(statusFixture({})), []);

    const notInstalled = deriveScheduleWarnings(
      statusFixture({ installed: false, running: false, liveness: "stopped", active: 1 }),
    );
    assert.equal(notInstalled.length, 1);
    assert.match(notInstalled[0] ?? "", /不会自动运行/u);

    assert.deepEqual(
      deriveScheduleWarnings(
        statusFixture({ installed: false, running: false, liveness: "stopped", active: 0 }),
      ),
      [],
    );

    const outdated = deriveScheduleWarnings(
      statusFixture({ binary: { status: "outdated", reason: "roll 版本已更新" } }),
    );
    assert.equal(outdated.length, 1);
    assert.match(outdated[0] ?? "", /旧版本/u);
    assert.match(outdated[0] ?? "", /「重启服务」/u);
    assert.doesNotMatch(outdated[0] ?? "", /roll schedule service restart/u);

    const stoppedDaemon = deriveScheduleWarnings(statusFixture({ liveness: "stopped" }));
    assert.equal(stoppedDaemon.length, 1);
    assert.match(stoppedDaemon[0] ?? "", /后台进程未在运行/u);
    assert.match(stoppedDaemon[0] ?? "", /「重启服务」/u);

    const installing = deriveScheduleWarnings(statusFixture({ metadataPhase: "installing" }));
    assert.ok(installing.some((w) => w.includes("未完成")));

    const invalid = deriveScheduleWarnings(statusFixture({ metadataStatus: "invalid" }));
    assert.ok(invalid.some((w) => w.includes("fail-closed")));
  });

  it("warns when config placeholders cannot resolve in the scheduled-service environment", () => {
    const unresolved = deriveScheduleWarnings(
      statusFixture({ unresolvedPlaceholders: ["DASHSCOPE_API_KEY", "REPLY_TOKEN"] }),
    );
    assert.equal(unresolved.length, 1);
    assert.match(unresolved[0] ?? "", /2 个密钥/u);
    assert.match(unresolved[0] ?? "", /DASHSCOPE_API_KEY/u);
    assert.match(unresolved[0] ?? "", /secrets\.env/u);
    assert.match(unresolved[0] ?? "", /终端/u);
    assert.doesNotMatch(unresolved[0] ?? "", /占位符|shell|chmod|KEY=VALUE/u);

    const many = deriveScheduleWarnings(
      statusFixture({ unresolvedPlaceholders: ["A_KEY", "B_KEY", "C_KEY", "D_KEY", "E_KEY"] }),
    );
    assert.match(many[0] ?? "", /5 个密钥/u);
    assert.match(many[0] ?? "", /A_KEY、B_KEY、C_KEY 等/u);
    assert.doesNotMatch(many[0] ?? "", /E_KEY/u);

    assert.deepEqual(deriveScheduleWarnings(statusFixture({ unresolvedPlaceholders: [] })), []);
  });

  it("warns loudly when the installed service pins a different data-dir", () => {
    const forked = deriveScheduleWarnings(statusFixture({ installedDataDir: "/tmp/old-sched" }));
    assert.equal(forked.length, 1);
    assert.match(forked[0] ?? "", /\/tmp\/old-sched/u);
    assert.match(forked[0] ?? "", /\/tmp\/sched/u);
    assert.match(forked[0] ?? "", /仍会被执行|仍会执行/u);
    assert.match(forked[0] ?? "", /不在下方显示/u);

    assert.deepEqual(deriveScheduleWarnings(statusFixture({ installedDataDir: "/tmp/sched" })), []);
  });

  it("keeps CLI-visible warnings from action results instead of a blanket success", () => {
    assert.deepEqual(describeScheduleActionResult("pause", { ok: true }), {
      tone: "success",
      message: "暂停已完成。",
    });
    const unverified = describeScheduleActionResult("cancel", {
      ok: true,
      killed: true,
      unverifiedDescendants: true,
    });
    assert.equal(unverified.tone, "warning");
    assert.match(unverified.message, /后代进程/u);
    assert.match(unverified.message, /手动检查/u);
    const reauthorized = describeScheduleActionResult("resume", {
      ok: true,
      authorityChanged: true,
    });
    assert.equal(reauthorized.tone, "success");
    assert.match(reauthorized.message, /重新授权/u);
    assert.deepEqual(describeScheduleActionResult("service-install", undefined), {
      tone: "success",
      message: "安装服务已完成。",
    });
    assert.equal(describeScheduleActionResult("approve", { outcome: "completed" }).tone, "success");
    assert.equal(describeScheduleActionResult("approve", { outcome: "uncertain" }).tone, "warning");
    assert.match(
      describeScheduleActionResult("approve", { outcome: "policy-denied" }).message,
      /拒绝/u,
    );
    assert.deepEqual(
      describeApprovalStatus({
        decision: "approved",
        executionStatus: "uncertain",
        continuationStatus: "skipped",
      }),
      { label: "结果待核实", tone: "error" },
    );
    assert.deepEqual(
      describeApprovalStatus({
        decision: "approved",
        executionStatus: "succeeded",
        continuationStatus: "completed",
      }),
      { label: "已放行并完成", tone: "ok" },
    );
  });

  it("shows a runnable schedule add example (prompt is positional, no --prompt flag)", () => {
    assert.match(SCHEDULE_ADD_EXAMPLE, /^roll schedule add "/u);
    assert.match(SCHEDULE_ADD_EXAMPLE, /--name/u);
    assert.match(SCHEDULE_ADD_EXAMPLE, /--every/u);
    assert.doesNotMatch(SCHEDULE_ADD_EXAMPLE, /--prompt/u);
  });

  it("recognizes the schedule_unavailable API error", () => {
    assert.equal(isScheduleUnavailableError({ status: 404, code: "schedule_unavailable" }), true);
    assert.equal(isScheduleUnavailableError({ status: 404, code: "not_found" }), false);
    assert.equal(isScheduleUnavailableError({ status: 500, code: "schedule_unavailable" }), false);
    assert.equal(isScheduleUnavailableError(new Error("x")), false);
  });

  it("strips redundant tool prefix from approval summary and pretty-prints JSON input", () => {
    assert.equal(
      formatApprovalSummaryTarget("roll.write_file: check-in.txt", "roll.write_file"),
      "check-in.txt",
    );
    assert.equal(
      formatApprovalSummaryTarget("roll.bash: rm -f /tmp/stale.txt", "roll.bash"),
      "rm -f /tmp/stale.txt",
    );
    assert.equal(formatApprovalSummaryTarget("roll.write_file", "roll.write_file"), undefined);
    assert.equal(
      formatApprovalSummaryTarget("custom summary", "roll.write_file"),
      "custom summary",
    );
    assert.equal(
      formatApprovalInputPreview('{"file_path":"check-in.txt","content":"hi\\n"}'),
      '{\n  "file_path": "check-in.txt",\n  "content": "hi\\n"\n}',
    );
    assert.equal(formatApprovalInputPreview("not-json"), "not-json");
  });

  it("summarizes test-notification outcomes per channel", () => {
    const okToast = describeScheduleActionResult("test-notification", {
      ok: true,
      webhookFormat: "feishu",
      desktop: { attempted: true, ok: true },
      webhook: { attempted: true, ok: true },
    });
    assert.equal(okToast.tone, "success");
    assert.match(okToast.message, /桌面通知：已发送/u);
    assert.match(okToast.message, /Webhook \(feishu\)：已发送/u);

    const partialToast = describeScheduleActionResult("test-notification", {
      ok: false,
      webhookFormat: "feishu",
      desktop: { attempted: true, ok: true },
      webhook: {
        attempted: true,
        ok: false,
        error: "飞书 Webhook 返回错误（code=19024）：Key Words Not Found",
      },
    });
    assert.equal(partialToast.tone, "warning");
    assert.match(partialToast.message, /19024/u);

    const disabledToast = describeScheduleActionResult("test-notification", {
      ok: false,
      webhookFormat: "json",
      desktop: { attempted: false, ok: false },
      webhook: { attempted: false, ok: false },
    });
    assert.equal(disabledToast.tone, "warning");
    assert.match(disabledToast.message, /未启用任何通知通道/u);

    const notifyToast = describeScheduleActionResult("notify-on-complete", {
      ok: true,
      schedule: { notifyOnComplete: "on", notifyOnCompleteDisplay: "开启" },
    });
    assert.equal(notifyToast.tone, "success");
    assert.match(notifyToast.message, /开启/u);

    const revealOk = describeScheduleActionResult("reveal-host", {
      ok: true,
      revealed: true,
      appPath: "/Users/demo/Library/Application Support/Roll/Roll Server.app",
    });
    assert.equal(revealOk.tone, "success");
    assert.match(revealOk.message, /访达/u);
    assert.match(revealOk.message, /⌘⇧G/u);

    const revealMissing = describeScheduleActionResult("reveal-host", {
      ok: false,
      revealed: false,
    });
    assert.equal(revealMissing.tone, "warning");
    assert.match(revealMissing.message, /未找到/u);

    assert.equal(
      deriveRollServerAppPath({
        appPath: "/Users/demo/Library/Application Support/Roll/Roll Server.app",
        executablePath:
          "/Users/demo/Library/Application Support/Roll/Roll Server.app/Contents/MacOS/RollServer",
      }),
      "/Users/demo/Library/Application Support/Roll/Roll Server.app",
    );
    assert.equal(
      deriveRollServerAppPath({
        executablePath:
          "/Users/demo/Library/Application Support/Roll/Roll Server.app/Contents/MacOS/RollServer",
      }),
      "/Users/demo/Library/Application Support/Roll/Roll Server.app",
    );
    assert.equal(deriveRollServerAppPath({ executablePath: "/usr/local/bin/node" }), undefined);
  });
});

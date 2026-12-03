import { test } from "node:test";
import assert from "node:assert/strict";
import { ConfigurableToolPolicy } from "./configurable-policy.ts";
import {
  UNATTENDED_CONFIRMATION_DENIED_REASON,
  UnattendedToolPolicy,
} from "./unattended-policy.ts";
import type { ToolPolicyContext } from "../types/policy.ts";

function context(toolName: string, extra: Partial<ToolPolicyContext> = {}): ToolPolicyContext {
  return { agentName: "browser-use-agent", toolName, input: {}, ...extra };
}

test("UnattendedToolPolicy 把 confirm 转成 deny 并记录完整输入", () => {
  const policy = new UnattendedToolPolicy(new ConfigurableToolPolicy({ defaultMode: "auto" }));
  const input = { ref: "e1", target: "delete" };
  const decision = policy.check(
    context("browser_click", { input, annotations: { destructiveHint: true } }),
  );
  input.target = "mutated";
  assert.equal(decision.action, "deny");
  assert.equal(decision.reason, UNATTENDED_CONFIRMATION_DENIED_REASON);
  assert.deepEqual(policy.deniedConfirmations, [
    {
      agentName: "browser-use-agent",
      toolName: "browser_click",
      input: { ref: "e1", target: "delete" },
      reason: "破坏性操作",
    },
  ]);
});

test("UnattendedToolPolicy 透传 allow 与 deny", () => {
  const policy = new UnattendedToolPolicy(
    new ConfigurableToolPolicy({
      defaultMode: "auto",
      overrides: { "browser-use-agent.browser_status": "deny" },
    }),
  );
  assert.equal(policy.check(context("browser_read")).action, "allow");
  assert.equal(policy.check(context("browser_status")).action, "deny");
  assert.equal(policy.check(context("browser_status")).reason, "配置拒绝执行");
  assert.deepEqual(policy.deniedConfirmations, []);
});

test("deniedConfirmations 返回副本", () => {
  const policy = new UnattendedToolPolicy(new ConfigurableToolPolicy({ defaultMode: "guarded" }));
  policy.check(context("send_message"));
  const first = policy.deniedConfirmations;
  policy.check(context("delete_item"));
  assert.equal(first.length, 1);
  assert.equal(policy.deniedConfirmations.length, 2);
});

test("UnattendedToolPolicy 在 preflightOnly 下不吞掉 confirm 且不记录待审批，正式检查保留文件基线", () => {
  const policy = new UnattendedToolPolicy(
    new ConfigurableToolPolicy({
      defaultMode: "guarded",
      overrides: { "roll.edit_file": "deny" },
    }),
  );

  // preflightOnly 对 confirm 透传，不记账；对真正 deny 仍返回 deny
  const preflightWrite = policy.check({
    agentName: "roll",
    toolName: "write_file",
    input: { file_path: "app.env", content: "mode=new\n" },
    preflightOnly: true,
  });
  assert.equal(preflightWrite.action, "confirm");
  assert.equal(policy.deniedConfirmations.length, 0);

  const preflightDenied = policy.check({
    agentName: "roll",
    toolName: "edit_file",
    input: { file_path: "app.env", edits: [] },
    preflightOnly: true,
  });
  assert.equal(preflightDenied.action, "deny");
  assert.equal(policy.deniedConfirmations.length, 0);

  // 正式门禁捕获 fileWriteBaseline
  const baseline = {
    baselineDigest: "a".repeat(64),
    admittedExternal: false,
    admittedTarget: "/tmp/app.env",
  };
  const finalDecision = policy.check({
    agentName: "roll",
    toolName: "write_file",
    input: { file_path: "app.env", content: "mode=new\n" },
    fileWriteBaseline: baseline,
  });
  assert.equal(finalDecision.action, "deny");
  assert.equal(finalDecision.reason, UNATTENDED_CONFIRMATION_DENIED_REASON);
  assert.deepEqual(policy.deniedConfirmations[0]?.fileWriteBaseline, baseline);
});

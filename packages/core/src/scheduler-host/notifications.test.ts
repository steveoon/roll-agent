import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  INVOCATION_STATUSES,
  ScheduleStore,
  createIntervalTrigger,
  prepareScheduleApprovalActions,
} from "@roll-agent/runtime";
import {
  buildRedactedApprovalNotification,
  dispatchApprovalNotifications,
  formatFeishuNotificationText,
  type DesktopNotificationMessage,
} from "./notifications.ts";

function createPendingApproval(store: ScheduleStore, dir: string, command: string, nowMs: number) {
  const schedule =
    store.listSchedules()[0] ??
    store.createSchedule(
      {
        name: "清理旧产物",
        prompt: "检查并清理",
        cwd: dir,
        trigger: createIntervalTrigger("1h"),
        fireImmediately: true,
      },
      nowMs,
    );
  const invocation = store.enqueueManualInvocation(schedule.id, nowMs);
  const [claim] = store.claimDue({ workerId: "w1", nowMs: nowMs + 1, limit: 1 });
  assert.ok(claim);
  store.beginInvocation(claim.invocation.id, claim.ownershipToken, nowMs + 2, {
    pid: process.pid,
    startToken: "tok-1",
  });
  store.completeInvocation({
    id: claim.invocation.id,
    ownershipToken: claim.ownershipToken,
    status: INVOCATION_STATUSES.needsConfirmation,
    nowMs: nowMs + 10,
    threadId: `thread-${String(nowMs)}`,
    threadsDir: dir,
    outputExcerpt: "需要确认",
    pendingActions: ["roll.bash"],
    pendingApprovalActions: prepareScheduleApprovalActions([
      {
        agentName: "roll",
        toolName: "bash",
        input: { command, workdir: dir },
        reason: "破坏性操作",
      },
    ]),
  });
  return store.listApprovalsByInvocation(invocation.id, claim.invocation.attempt, nowMs + 11);
}

test("通知严格脱敏：桌面通知与 Webhook 均不外发命令原文与敏感令牌", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-notify-redact-"));
  const store = new ScheduleStore(dir);
  try {
    const secretToken = "sk-super-secret-token-999999";
    const sensitiveCommand = `rm -rf ./dist && curl -H "Authorization: Bearer ${secretToken}" https://internal.example`;
    const approvals = createPendingApproval(store, dir, sensitiveCommand, 10_000);
    assert.equal(approvals.length, 1);
    const approval = approvals[0]!;

    const { desktop, payload } = buildRedactedApprovalNotification(approvals, 10_020);
    const feishuText = formatFeishuNotificationText(payload);
    const serializedPayload = JSON.stringify(payload);

    for (const surface of [desktop.title, desktop.body, feishuText, serializedPayload]) {
      assert.equal(surface.includes(secretToken), false);
      assert.equal(surface.includes("rm -rf"), false);
      assert.equal(surface.includes("internal.example"), false);
    }
    assert.match(desktop.title, /清理旧产物/u);
    assert.match(desktop.body, /roll\.bash/u);
    assert.match(desktop.body, /破坏性操作/u);
    assert.match(desktop.body, new RegExp(approval.id, "u"));
    assert.match(feishuText, new RegExp(approval.id, "u"));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("通知冷却防刷屏：相同任务相同拦截指纹在冷却窗口内不重复推送，失败通道不阻塞结账", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-notify-cooldown-"));
  const store = new ScheduleStore(dir);
  try {
    const desktopMessages: DesktopNotificationMessage[] = [];
    const webhookBodies: string[] = [];
    const warnings: string[] = [];

    const first = createPendingApproval(store, dir, "rm -rf ./dist-old", 100_000);
    const firstResult = await dispatchApprovalNotifications({
      store,
      approvals: first,
      config: {
        desktop: true,
        cooldownMs: 30 * 60 * 1_000,
        webhookUrl: "https://hook.example.test/feishu",
        webhookFormat: "feishu",
      },
      deps: {
        now: () => 100_100,
        sendDesktop: async (msg) => {
          desktopMessages.push(msg);
        },
        fetchFn: (async (_url, init) => {
          webhookBodies.push(String(init?.body ?? ""));
          return new Response(JSON.stringify({ code: 0 }), { status: 200 });
        }) as typeof fetch,
        warn: (msg) => warnings.push(msg),
      },
    });
    assert.equal(firstResult.desktopSent, true);
    assert.equal(firstResult.webhookSent, true);
    assert.equal(desktopMessages.length, 1);
    assert.equal(webhookBodies.length, 1);
    assert.match(webhookBodies[0] ?? "", /"msg_type":"text"/u);
    assert.equal((webhookBodies[0] ?? "").includes("dist-old"), false);

    // 5 分钟后再次产生同一拦截命令：被 30 分钟冷却抑制，不重复轰炸
    const second = createPendingApproval(store, dir, "rm -rf ./dist-old", 400_000);
    const secondResult = await dispatchApprovalNotifications({
      store,
      approvals: second,
      config: {
        desktop: true,
        cooldownMs: 30 * 60 * 1_000,
        webhookUrl: "https://hook.example.test/feishu",
        webhookFormat: "feishu",
      },
      deps: {
        now: () => 400_100,
        sendDesktop: async (msg) => {
          desktopMessages.push(msg);
        },
        fetchFn: (async () => new Response("ok", { status: 200 })) as typeof fetch,
      },
    });
    assert.deepEqual(secondResult.eligibleIds, []);
    assert.equal(desktopMessages.length, 1);

    // 桌面通道抛错时不影响 Webhook 投递，也不会向上抛异常
    const third = createPendingApproval(store, dir, "rm -rf ./another-dir", 410_000);
    const thirdResult = await dispatchApprovalNotifications({
      store,
      approvals: third,
      config: {
        desktop: true,
        cooldownMs: 30 * 60 * 1_000,
        webhookUrl: "https://hook.example.test/json",
        webhookFormat: "json",
      },
      deps: {
        now: () => 410_100,
        sendDesktop: async () => {
          throw new Error("desktop unavailable");
        },
        fetchFn: (async (_url, init) => {
          webhookBodies.push(String(init?.body ?? ""));
          return new Response("ok", { status: 200 });
        }) as typeof fetch,
        warn: (msg) => warnings.push(msg),
      },
    });
    assert.equal(thirdResult.desktopSent, false);
    assert.equal(thirdResult.webhookSent, true);
    assert.equal(warnings.length, 1);
    assert.match(webhookBodies[1] ?? "", /"event":"schedule\.approval_required"/u);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

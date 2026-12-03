import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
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
  computeFeishuWebhookSign,
  dispatchApprovalNotifications,
  formatFeishuNotificationText,
  sendTestApprovalNotification,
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

test("飞书 Webhook 支持 HMAC-SHA256 签名校验，并在 HTTP 200 业务码非零时判定失败且不进入冷却", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-notify-feishu-"));
  const store = new ScheduleStore(dir);
  try {
    const warnings: string[] = [];
    const sentPayloads: Array<Record<string, unknown>> = [];
    const nowMs = 1_700_000_000_500;
    const expectedTs = "1700000000";
    const secret = "feishu-sign-secret";
    const expectedSign = createHmac("sha256", `${expectedTs}\n${secret}`)
      .update("")
      .digest("base64");
    assert.equal(computeFeishuWebhookSign(expectedTs, secret), expectedSign);

    // 1. 飞书返回 HTTP 200 但业务码 19024（关键词不匹配）：必须判失败，且不得记录 notified_at 触发冷却
    const first = createPendingApproval(store, dir, "rm -rf ./cache-1", nowMs);
    const firstResult = await dispatchApprovalNotifications({
      store,
      approvals: first,
      config: {
        desktop: false,
        cooldownMs: 30 * 60 * 1_000,
        webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-key",
        webhookSecret: secret,
        webhookFormat: "feishu",
      },
      deps: {
        now: () => nowMs,
        fetchFn: (async (_url, init) => {
          sentPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(JSON.stringify({ code: 19024, msg: "Key Words Not Found" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }) as typeof fetch,
        warn: (msg) => warnings.push(msg),
      },
    });
    assert.equal(firstResult.webhookSent, false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /19024.*Key Words Not Found/u);
    assert.equal(sentPayloads[0]?.timestamp, expectedTs);
    assert.equal(sentPayloads[0]?.sign, expectedSign);
    assert.equal(sentPayloads[0]?.msg_type, "text");

    // 紧接着重试相同动作：因为上次并未成功发送，不能被冷却吞掉
    const retry = createPendingApproval(store, dir, "rm -rf ./cache-1", nowMs + 10_000);
    const retryResult = await dispatchApprovalNotifications({
      store,
      approvals: retry,
      config: {
        desktop: false,
        cooldownMs: 30 * 60 * 1_000,
        webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-key",
        webhookSecret: secret,
        webhookFormat: "feishu",
      },
      deps: {
        now: () => nowMs + 10_000,
        fetchFn: (async () =>
          new Response(JSON.stringify({ StatusCode: 0, StatusMessage: "success" }), {
            status: 200,
          })) as typeof fetch,
      },
    });
    assert.equal(retryResult.webhookSent, true);
    assert.equal(retryResult.eligibleIds.length, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sendTestApprovalNotification 逐通道验证连通性、未解析占位符与飞书业务错误", async () => {
  // 1. 桌面 + 飞书签名 Webhook 双通
  const desktopSent: DesktopNotificationMessage[] = [];
  const webhookSent: Array<Record<string, unknown>> = [];
  const okResult = await sendTestApprovalNotification({
    config: {
      desktop: true,
      cooldownMs: 1_800_000,
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/ok",
      webhookSecret: "sec-123",
      webhookFormat: "feishu",
    },
    deps: {
      now: () => 1_700_000_123_000,
      sendDesktop: async (msg) => {
        desktopSent.push(msg);
      },
      fetchFn: (async (_url, init) => {
        webhookSent.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ code: 0, msg: "success" }), { status: 200 });
      }) as typeof fetch,
    },
  });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.desktop.ok, true);
  assert.equal(okResult.webhook.ok, true);
  assert.equal(desktopSent.length, 1);
  assert.equal(webhookSent[0]?.timestamp, "1700000123");
  assert.equal(webhookSent[0]?.sign, computeFeishuWebhookSign("1700000123", "sec-123"));
  assert.match(
    String((webhookSent[0]?.content as { text?: string } | undefined)?.text ?? ""),
    /Roll 定时任务待放行/u,
  );

  // 2. 未解析环境变量占位符时返回清晰失败原因
  const unresolvedResult = await sendTestApprovalNotification({
    config: {
      desktop: false,
      cooldownMs: 1_800_000,
      webhookUrl: `\${FEISHU_BOT_WEBHOOK}`,
      webhookFormat: "feishu",
    },
    deps: {
      fetchFn: (async () => {
        throw new Error("should not call fetch on unresolved placeholder");
      }) as typeof fetch,
    },
  });
  assert.equal(unresolvedResult.ok, false);
  assert.equal(unresolvedResult.desktop.attempted, false);
  assert.equal(unresolvedResult.webhook.attempted, true);
  assert.equal(unresolvedResult.webhook.ok, false);
  assert.match(unresolvedResult.webhook.error ?? "", /未解析的环境变量占位符/u);

  // 3. 飞书返回 StatusCode 非零时测试明确失败
  const feishuErr = await sendTestApprovalNotification({
    config: {
      desktop: false,
      cooldownMs: 1_800_000,
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/bad-sign",
      webhookSecret: "wrong-secret",
      webhookFormat: "feishu",
    },
    deps: {
      fetchFn: (async () =>
        new Response(JSON.stringify({ StatusCode: 19021, StatusMessage: "sign match fail" }), {
          status: 200,
        })) as typeof fetch,
    },
  });
  assert.equal(feishuErr.ok, false);
  assert.match(feishuErr.webhook.error ?? "", /19021.*sign match fail/u);

  // 4. 两个通道均未启用时 ok 为 false
  const noneEnabled = await sendTestApprovalNotification({
    config: {
      desktop: false,
      cooldownMs: 1_800_000,
      webhookFormat: "json",
    },
  });
  assert.equal(noneEnabled.ok, false);
  assert.equal(noneEnabled.desktop.attempted, false);
  assert.equal(noneEnabled.webhook.attempted, false);
});

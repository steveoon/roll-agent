import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
  COMPLETION_NOTIFICATION_SOURCES,
  buildFeishuApprovalCard,
  buildFeishuCompletionCard,
  buildFeishuTestCard,
  buildRedactedApprovalNotification,
  buildRedactedCompletionNotification,
  computeFeishuWebhookSign,
  dispatchApprovalNotifications,
  dispatchCompletionNotifications,
  resolveCompletionNotificationEnabled,
  sendTestApprovalNotification,
  summarizeScheduleRoundsForNotification,
  type DesktopNotificationMessage,
  type FeishuInteractiveCard,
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
    const feishuCard = buildFeishuApprovalCard(payload);
    const serializedCard = JSON.stringify(feishuCard);
    const serializedPayload = JSON.stringify(payload);

    for (const surface of [desktop.title, desktop.body, serializedCard, serializedPayload]) {
      assert.equal(surface.includes(secretToken), false);
      assert.equal(surface.includes("rm -rf"), false);
      assert.equal(surface.includes("internal.example"), false);
    }
    assert.match(desktop.title, /清理旧产物/u);
    assert.match(desktop.body, /roll\.bash/u);
    assert.match(desktop.body, /破坏性操作/u);
    assert.match(desktop.body, new RegExp(approval.id, "u"));
    assert.equal(feishuCard.schema, "2.0");
    assert.equal(feishuCard.header.template, "orange");
    assert.match(feishuCard.header.title.content, /Roll/u);
    assert.match(feishuCard.header.title.content, /待放行/u);
    assert.equal(feishuCard.header.subtitle?.content, "清理旧产物");
    assert.equal(feishuCard.header.text_tag_list, undefined);
    assert.match(serializedCard, /roll\.bash/u);
    assert.match(serializedCard, /破坏性操作/u);
    assert.match(serializedCard, new RegExp(`roll schedule approve ${approval.id}`, "u"));
    assert.match(serializedCard, /定时任务管理 → 待确认操作/u);
    assert.match(serializedCard, /\/approvals/u);
    // 单条可放行保持克制：审批编号只出现在可直接复制的命令中，且不叠加同义状态标签
    assert.equal(serializedCard.split(approval.id).length - 1, 1);
    assert.equal(serializedCard.includes("支持放行续跑"), false);
    // 确保严格遵循 Card 2.0，不含废弃的 div.fields 或非法的 column.corner_radius
    assert.equal(serializedCard.includes('"fields"'), false);
    assert.equal(serializedCard.includes('"corner_radius"'), false);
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
        onComplete: false,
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
    assert.match(webhookBodies[0] ?? "", /"msg_type":"interactive"/u);
    assert.match(webhookBodies[0] ?? "", /"schema":"2\.0"/u);
    assert.equal((webhookBodies[0] ?? "").includes("dist-old"), false);

    // 5 分钟后再次产生同一拦截命令：被 30 分钟冷却抑制，不重复轰炸
    const second = createPendingApproval(store, dir, "rm -rf ./dist-old", 400_000);
    const secondResult = await dispatchApprovalNotifications({
      store,
      approvals: second,
      config: {
        desktop: true,
        onComplete: false,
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
        onComplete: false,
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
        onComplete: false,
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
    assert.equal(sentPayloads[0]?.msg_type, "interactive");
    assert.equal((sentPayloads[0]?.card as FeishuInteractiveCard | undefined)?.schema, "2.0");

    // 紧接着重试相同动作：因为上次并未成功发送，不能被冷却吞掉
    const retry = createPendingApproval(store, dir, "rm -rf ./cache-1", nowMs + 10_000);
    const retryResult = await dispatchApprovalNotifications({
      store,
      approvals: retry,
      config: {
        desktop: false,
        onComplete: false,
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
      onComplete: false,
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
  assert.equal(webhookSent[0]?.msg_type, "interactive");
  const testCard = webhookSent[0]?.card as FeishuInteractiveCard | undefined;
  assert.equal(testCard?.schema, "2.0");
  assert.equal(testCard?.header.template, "green");
  assert.equal(testCard?.header.subtitle, undefined);
  const serializedTestCard = JSON.stringify(testCard);
  assert.match(testCard?.header.title.content ?? "", /Roll/u);
  assert.match(serializedTestCard, /待放行/u);
  assert.match(serializedTestCard, /已启用/u);
  assert.equal(serializedTestCard.includes("已接通"), false);
  assert.equal(serializedTestCard.includes("成功接入"), false);
  assert.equal(serializedTestCard.includes("sec-123"), false);
  assert.equal(serializedTestCard.includes("open.feishu.cn"), false);

  // 2. 未解析环境变量占位符时返回清晰失败原因
  const unresolvedResult = await sendTestApprovalNotification({
    config: {
      desktop: false,
      onComplete: false,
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
      onComplete: false,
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
      onComplete: false,
      cooldownMs: 1_800_000,
      webhookFormat: "json",
    },
  });
  assert.equal(noneEnabled.ok, false);
  assert.equal(noneEnabled.desktop.attempted, false);
  assert.equal(noneEnabled.webhook.attempted, false);
});

test("飞书 Webhook 对 HTTP 200 非飞书回执（HTML/空体/缺成功码）严格 fail-closed 且不进冷却，同时兼容旧版回执与普通 JSON Webhook", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roll-notify-feishu-receipt-"));
  const store = new ScheduleStore(dir);
  let mode: "html" | "empty" | "unknown-json" | "legacy-ok" | "v2-ok" | "plain-ok" = "html";
  const hits: string[] = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      hits.push(`${mode}:${req.url ?? ""}`);
      if (mode === "html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body>SSO Login Required</body></html>");
        return;
      }
      if (mode === "empty") {
        res.writeHead(200);
        res.end("");
        return;
      }
      if (mode === "unknown-json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (mode === "legacy-ok") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ StatusCode: 0, StatusMessage: "success" }));
        return;
      }
      if (mode === "v2-ok") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, msg: "success", data: {} }));
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const hookUrl = `http://127.0.0.1:${String(port)}/hook`;

  try {
    // 1. 飞书返回 HTTP 200 + 普通 HTML：测试通知失败，正式提醒也不记已通知、不进入冷却
    mode = "html";
    const htmlTest = await sendTestApprovalNotification({
      config: {
        desktop: false,
        onComplete: false,
        cooldownMs: 30 * 60 * 1_000,
        webhookUrl: hookUrl,
        webhookFormat: "feishu",
      },
    });
    assert.equal(htmlTest.ok, false);
    assert.equal(htmlTest.webhook.ok, false);
    assert.match(htmlTest.webhook.error ?? "", /JSON 回执|HTML/u);

    const warnings: string[] = [];
    const first = createPendingApproval(store, dir, "rm -rf ./html-test", 500_000);
    const firstDispatch = await dispatchApprovalNotifications({
      store,
      approvals: first,
      config: {
        desktop: false,
        onComplete: false,
        cooldownMs: 30 * 60 * 1_000,
        webhookUrl: hookUrl,
        webhookFormat: "feishu",
      },
      deps: {
        now: () => 500_100,
        warn: (msg) => warnings.push(msg),
      },
    });
    assert.equal(firstDispatch.webhookSent, false);
    assert.equal(warnings.length, 1);
    assert.equal(store.getApproval(first[0]!.id)?.notifiedAtMs, undefined);

    // 2. 飞书返回 HTTP 200 + 空响应体、非飞书 JSON（缺少 code=0 / StatusCode=0）：同样 fail-closed
    for (const invalidMode of ["empty", "unknown-json"] as const) {
      mode = invalidMode;
      const res = await sendTestApprovalNotification({
        config: {
          desktop: false,
          onComplete: false,
          cooldownMs: 30 * 60 * 1_000,
          webhookUrl: hookUrl,
          webhookFormat: "feishu",
        },
      });
      assert.equal(res.ok, false, `expected feishu ${invalidMode} to fail`);
      assert.equal(res.webhook.ok, false);
    }

    // 3. 10 秒后同一任务同一操作在飞书恢复返回旧版 StatusCode: 0 时，不会被刚才的失败触发冷却
    mode = "legacy-ok";
    const retry = createPendingApproval(store, dir, "rm -rf ./html-test", 510_000);
    const retryDispatch = await dispatchApprovalNotifications({
      store,
      approvals: retry,
      config: {
        desktop: false,
        onComplete: false,
        cooldownMs: 30 * 60 * 1_000,
        webhookUrl: hookUrl,
        webhookFormat: "feishu",
      },
      deps: { now: () => 510_100 },
    });
    assert.equal(retryDispatch.eligibleIds.length, 1);
    assert.equal(retryDispatch.webhookSent, true);
    assert.equal(store.getApproval(retry[0]!.id)?.notifiedAtMs, 510_100);

    // 4. 新版飞书 code: 0 正常通过
    mode = "v2-ok";
    const v2Test = await sendTestApprovalNotification({
      config: {
        desktop: false,
        onComplete: false,
        cooldownMs: 30 * 60 * 1_000,
        webhookUrl: hookUrl,
        webhookFormat: "feishu",
      },
    });
    assert.equal(v2Test.ok, true);

    // 5. 普通 JSON Webhook 保持原有 HTTP 2xx 约定（200 + 纯文本 "ok" 或空体均成功）
    for (const jsonMode of ["plain-ok", "empty"] as const) {
      mode = jsonMode;
      const jsonTest = await sendTestApprovalNotification({
        config: {
          desktop: false,
          onComplete: false,
          cooldownMs: 30 * 60 * 1_000,
          webhookUrl: hookUrl,
          webhookFormat: "json",
        },
      });
      assert.equal(jsonTest.ok, true, `expected json webhook ${jsonMode} to succeed`);
    }
    assert.ok(hits.length >= 7);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("飞书消息卡片针对不可重放项、多条混合、截断、特殊字符转义与无签名测试态分别呈现清晰引导", () => {
  const expiresAt = "2026-12-03T10:30:00.000Z";

  // 1. 单条不可自动重放：不误导执行 approve，引导先查看再手动处理
  const nonReplayableCard = buildFeishuApprovalCard({
    event: "schedule.approval_required",
    timestamp: "2026-12-03T06:00:00.000Z",
    scheduleId: "sch_1",
    scheduleName: "每日巡检\n同步",
    invocationId: "inv_1",
    actionHint: "",
    approvals: [
      {
        id: "apr_manual_1",
        tool: "roll.exec_command",
        reason: "外部副作用 <script>*test*</script>_raw",
        replayable: false,
        expiresAt,
      },
    ],
  });
  const nonReplayableJson = JSON.stringify(nonReplayableCard);
  assert.equal(nonReplayableCard.header.subtitle?.content, "每日巡检 同步");
  assert.equal(nonReplayableCard.header.text_tag_list?.[0]?.text.content, "需手动处理");
  assert.match(nonReplayableJson, /该操作无法自动重放/u);
  assert.match(nonReplayableJson, /apr_manual_1/u);
  assert.match(nonReplayableJson, /roll schedule approvals/u);
  assert.equal(nonReplayableJson.includes("roll schedule approve apr_manual_1"), false);
  assert.equal(nonReplayableJson.includes("<script>"), false);
  assert.match(nonReplayableJson, /&#60;script&#62;&#42;test&#42;&#60;\/script&#62;&#95;raw/u);

  // 2. 多条混合且超过 5 条：仅展示前 5 条并给出剩余条数提示，仅给例外项标「需手动处理」
  const manyApprovals = Array.from({ length: 6 }, (_, idx) => ({
    id: `apr_batch_${String(idx + 1)}`,
    tool: idx % 2 === 0 ? "roll.write_file" : "roll.bash",
    reason: idx === 1 ? "敏感操作" : "配置要求确认",
    replayable: idx !== 1,
    expiresAt: idx === 0 ? "2026-12-03T09:00:00.000Z" : "2026-12-03T11:00:00.000Z",
  }));
  const batchCard = buildFeishuApprovalCard({
    event: "schedule.approval_required",
    timestamp: "2026-12-03T06:00:00.000Z",
    scheduleId: "sch_2",
    scheduleName: "批量发布检查",
    invocationId: "inv_2",
    actionHint: "",
    approvals: manyApprovals,
  });
  const batchJson = JSON.stringify(batchCard);
  assert.equal(batchCard.header.text_tag_list?.[0]?.text.content, "6 项");
  assert.match(batchCard.config.summary.content, /6 项操作/u);
  assert.match(batchJson, /apr_batch_5/u);
  assert.equal(batchJson.includes("apr_batch_6"), false);
  assert.match(batchJson, /其余 1 项请在本机查看/u);
  assert.match(batchJson, /最早有效期至/u);
  assert.match(batchJson, /标注「需手动处理」的操作无法自动重放/u);
  assert.equal(batchJson.includes("可放行"), false);
  assert.match(batchJson, /roll schedule approve`/u);

  // 3. 多条全部不可重放：顶栏统一标「2 项 · 需手动处理」，条目内不重复贴标签
  const allManualCard = buildFeishuApprovalCard({
    event: "schedule.approval_required",
    timestamp: "2026-12-03T06:00:00.000Z",
    scheduleId: "sch_3",
    scheduleName: "人工复核任务",
    invocationId: "inv_3",
    actionHint: "",
    approvals: [
      {
        id: "apr_m1",
        tool: "roll.bash",
        reason: "含外部请求",
        replayable: false,
        expiresAt,
      },
      {
        id: "apr_m2",
        tool: "roll.write_file",
        reason: "路径受限",
        replayable: false,
        expiresAt,
      },
    ],
  });
  const allManualJson = JSON.stringify(allManualCard);
  assert.equal(allManualCard.header.text_tag_list?.[0]?.text.content, "2 项 · 需手动处理");
  assert.equal(allManualJson.includes("<text_tag"), false);
  assert.match(allManualJson, /roll schedule approvals/u);

  // 4. 未启用签名校验时的测试通知卡片
  const unsignedTestCard = buildFeishuTestCard({
    timestampMs: Date.parse("2026-12-03T06:30:00.000Z"),
    signEnabled: false,
  });
  const unsignedJson = JSON.stringify(unsignedTestCard);
  assert.equal(unsignedTestCard.schema, "2.0");
  assert.equal(unsignedTestCard.header.template, "green");
  assert.equal(unsignedTestCard.header.subtitle, undefined);
  assert.match(unsignedJson, /未启用/u);
  assert.match(unsignedJson, /Roll/u);
  assert.match(unsignedJson, /待放行/u);
  assert.equal(unsignedJson.includes('"fields"'), false);
  assert.equal(unsignedJson.includes('"corner_radius"'), false);

  // 5. 开启完成通知时的测试卡片仍包含 Roll 与 待放行，并说明自动调度完成也会推送
  const withCompleteTestCard = buildFeishuTestCard({
    timestampMs: Date.parse("2026-12-03T06:30:00.000Z"),
    signEnabled: true,
    onComplete: true,
  });
  const withCompleteJson = JSON.stringify(withCompleteTestCard);
  assert.match(withCompleteJson, /Roll/u);
  assert.match(withCompleteJson, /待放行/u);
  assert.match(withCompleteJson, /自动调度完成/u);
});

test("完成通知三态开关解析、脱敏卡片呈现（常规与续跑不同查看入口）及每轮原子单次派发", async () => {
  // 1. 全局 × 任务级 6 种组合
  assert.equal(resolveCompletionNotificationEnabled({ onComplete: false }, undefined), false);
  assert.equal(resolveCompletionNotificationEnabled({ onComplete: false }, "inherit"), false);
  assert.equal(resolveCompletionNotificationEnabled({ onComplete: false }, "on"), true);
  assert.equal(resolveCompletionNotificationEnabled({ onComplete: false }, "off"), false);
  assert.equal(resolveCompletionNotificationEnabled({ onComplete: true }, "inherit"), true);
  assert.equal(resolveCompletionNotificationEnabled({ onComplete: true }, "on"), true);
  assert.equal(resolveCompletionNotificationEnabled({ onComplete: true }, "off"), false);

  // 2. 常规自动调度完成：有限轮数最后一轮（第 20/20 轮），卡片走 inspect/最近运行//schedule，不外发正文
  const finishedRounds = summarizeScheduleRoundsForNotification(
    { maxRounds: 20 },
    { roundNumber: 20 },
  );
  assert.deepEqual(finishedRounds, { round: 20, max: 20, isFinal: true });
  assert.equal(summarizeScheduleRoundsForNotification({ maxRounds: 2 }, undefined), undefined);
  const scheduledBuilt = buildRedactedCompletionNotification({
    source: COMPLETION_NOTIFICATION_SOURCES.scheduled,
    scheduleId: "sch_daily",
    scheduleName: "早间日报汇总",
    invocationId: "inv_daily_1",
    attempt: 1,
    completedAtMs: Date.parse("2026-12-03T00:02:18.000Z"),
    durationMs: 18_200,
    rounds: finishedRounds,
  });
  const scheduledCard = buildFeishuCompletionCard(scheduledBuilt.payload);
  const scheduledCardJson = JSON.stringify(scheduledCard);
  assert.equal(scheduledCard.schema, "2.0");
  assert.equal(scheduledCard.header.template, "green");
  assert.equal(scheduledCard.header.title.content, "Roll 定时任务已完成");
  assert.equal(scheduledCard.header.subtitle?.content, "早间日报汇总");
  assert.equal(scheduledCard.header.text_tag_list?.[0]?.text.content, "第 20/20 轮 · 最后一轮");
  assert.match(scheduledBuilt.desktop.body, /第 20\/20 轮（最后一轮）/u);
  assert.match(scheduledCardJson, /耗时 18s/u);
  assert.match(scheduledCardJson, /roll schedule inspect inv_daily_1/u);
  assert.match(scheduledCardJson, /定时任务管理 → 最近运行/u);
  assert.match(scheduledCardJson, /\/schedule/u);
  assert.match(scheduledCardJson, /结果正文未外发/u);
  assert.equal(scheduledCardJson.includes('"fields"'), false);
  assert.equal(scheduledCardJson.includes('"corner_radius"'), false);

  // 3. 延迟放行的第 1/2 轮审批续跑完成：顶栏标「续跑完成」与「第 1/2 轮」（不标最后一轮），入口指向 roll chat --view
  const delayedRoundOne = summarizeScheduleRoundsForNotification(
    { maxRounds: 2 },
    { roundNumber: 1 },
  );
  assert.deepEqual(delayedRoundOne, { round: 1, max: 2, isFinal: false });
  const contBuilt = buildRedactedCompletionNotification({
    source: COMPLETION_NOTIFICATION_SOURCES.approvalContinuation,
    scheduleId: "sch_clean",
    scheduleName: "清理旧产物",
    invocationId: "inv_clean_1",
    attempt: 1,
    completedAtMs: Date.parse("2026-12-03T06:30:00.000Z"),
    durationMs: 65_000,
    rounds: delayedRoundOne,
    approvalId: "apr_1",
    continuationThreadId: "thr_cont_999",
  });
  const contCard = buildFeishuCompletionCard(contBuilt.payload);
  const contCardJson = JSON.stringify(contCard);
  assert.equal(contCard.header.text_tag_list?.[0]?.text.content, "续跑完成");
  assert.equal(contCard.header.text_tag_list?.[1]?.text.content, "第 1/2 轮");
  assert.equal(contCardJson.includes("最后一轮"), false);
  assert.equal(contCardJson.includes("已结束"), false);
  assert.match(contBuilt.desktop.body, /第 1\/2 轮/u);
  assert.equal(contBuilt.desktop.body.includes("最后一轮"), false);
  assert.match(contCardJson, /耗时 1m 5s/u);
  assert.match(contCardJson, /roll chat --view thr_cont_999/u);
  assert.match(contCardJson, /定时任务管理 → 待确认操作（显示历史记录）/u);
  assert.match(contCardJson, /\/approvals all/u);
  assert.equal(contCardJson.includes("roll schedule inspect"), false);

  // 4. dispatchCompletionNotifications：遵守统一通道（仅开桌面也可收到续跑完成）且同一轮原子只发一次
  const dir = mkdtempSync(join(tmpdir(), "roll-notify-complete-dispatch-"));
  const store = new ScheduleStore(dir);
  try {
    const schedule = store.createSchedule(
      {
        name: "每日汇总",
        prompt: "汇总",
        cwd: dir,
        trigger: createIntervalTrigger("1d"),
        fireImmediately: true,
        notifyOnComplete: "on",
      },
      200_000,
    );
    const [claim] = store.claimDue({ workerId: "w1", nowMs: 200_000, limit: 1 });
    assert.ok(claim);
    store.beginInvocation(claim.invocation.id, claim.ownershipToken, 200_010, {
      pid: process.pid,
      startToken: "tok-c",
    });
    store.completeInvocation({
      id: claim.invocation.id,
      ownershipToken: claim.ownershipToken,
      status: INVOCATION_STATUSES.completed,
      nowMs: 205_000,
      threadId: "t-done",
      outputExcerpt: "SECRET_BODY_MUST_NOT_LEAK",
    });

    const desktops: DesktopNotificationMessage[] = [];
    const webhooks: Array<Record<string, unknown>> = [];
    const first = await dispatchCompletionNotifications({
      store,
      completion: {
        source: COMPLETION_NOTIFICATION_SOURCES.scheduled,
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        invocationId: claim.invocation.id,
        attempt: 1,
        completedAtMs: 205_000,
        durationMs: 4_990,
      },
      notifyOnComplete: "on",
      config: {
        desktop: true,
        onComplete: false,
        cooldownMs: 1_800_000,
        webhookUrl: "https://hook.example.test/json",
        webhookFormat: "json",
      },
      deps: {
        now: () => 205_000,
        sendDesktop: async (msg) => {
          desktops.push(msg);
        },
        fetchFn: (async (_url, init) => {
          webhooks.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response("ok", { status: 200 });
        }) as typeof fetch,
      },
    });
    assert.deepEqual(first, { enabled: true, claimed: true, desktopSent: true, webhookSent: true });
    assert.equal(desktops.length, 1);
    assert.equal(webhooks.length, 1);
    assert.equal(webhooks[0]?.event, "schedule.run_completed");
    assert.equal(JSON.stringify(webhooks[0]).includes("SECRET_BODY_MUST_NOT_LEAK"), false);
    assert.equal((desktops[0]?.body ?? "").includes("SECRET_BODY_MUST_NOT_LEAK"), false);

    // 同一 (invocationId, attempt) 再次派发：原子 CAS 拒绝重复发送
    const duplicate = await dispatchCompletionNotifications({
      store,
      completion: {
        source: COMPLETION_NOTIFICATION_SOURCES.scheduled,
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        invocationId: claim.invocation.id,
        attempt: 1,
        completedAtMs: 205_001,
      },
      notifyOnComplete: "on",
      config: {
        desktop: true,
        onComplete: true,
        cooldownMs: 1_800_000,
        webhookFormat: "json",
      },
      deps: {
        sendDesktop: async (msg) => {
          desktops.push(msg);
        },
      },
    });
    assert.deepEqual(duplicate, {
      enabled: true,
      claimed: false,
      desktopSent: false,
      webhookSent: false,
    });
    assert.equal(desktops.length, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

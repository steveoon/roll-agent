import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { buildShareDocument, openSharePreview } from "./share.ts";

test("buildShareDocument 保留富文本排版、表格、列表与代码语言，并按轮次准确统计脱敏凭据", () => {
  const key = "sk-example123456789";
  const reply = [
    "## **验收**概览",
    "",
    "检查 `dist` 和 `a < b &amp; c` 目录并参考 [文档](https://example.org/docs) 与 ~~旧方案~~。",
    "",
    "- [x] 完成构建",
    "  - 嵌套**子项**",
    "- [ ] 等待复查",
    "",
    "0. 准备环境",
    "1. 执行校验",
    "",
    "| 模块 | 状态 |",
    "| --- | --- |",
    "| `core` | **通过** |",
    "",
    "```ts",
    "const ok = true;",
    "```",
    "",
    "```diff",
    "- old",
    "+ new",
    "```",
    "",
    "> 位置 " + homedir() + "/demo",
    "",
    "---",
    "",
    "Bearer example.token",
    "API_KEY=" + key,
  ].join("\n");

  const doc = buildShareDocument(
    {
      model: "openai/gpt-5",
      rounds: [{ question: "进度如何？", replies: [reply] }],
    },
    new Date("2026-12-16T10:00:00+08:00"),
  );

  assert.equal(doc.model, "openai/gpt-5");
  assert.equal(doc.createdAt, "2026.12.16");
  assert.equal(doc.maskedSecrets, 2);
  assert.equal(doc.rounds.length, 1);
  assert.equal(doc.rounds[0]?.maskedSecrets, 2);
  assert.equal("markdown" in (doc.rounds[0] ?? {}), false);

  const blocks = doc.rounds[0]?.blocks;
  assert.ok(blocks);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ["heading", "paragraph", "list", "list", "table", "code", "diff", "quote", "hr", "paragraph"],
  );

  assert.deepEqual(blocks[0], {
    kind: "heading",
    depth: 2,
    runs: [
      { type: "strong", text: "验收" },
      { type: "text", text: "概览" },
    ],
    text: "**验收**概览",
  });
  assert.deepEqual(blocks[1], {
    kind: "paragraph",
    runs: [
      { type: "text", text: "检查 " },
      { type: "code", text: "dist" },
      { type: "text", text: " 和 " },
      { type: "code", text: "a < b &amp; c" },
      { type: "text", text: " 目录并参考 " },
      { type: "link", text: "文档", href: "https://example.org/docs" },
      { type: "text", text: " 与 " },
      { type: "del", text: "旧方案" },
      { type: "text", text: "。" },
    ],
    text: "检查 `dist` 和 `a < b &amp; c` 目录并参考 [文档](https://example.org/docs) 与 ~~旧方案~~。",
  });
  assert.equal(blocks[2]?.kind, "list");
  if (blocks[2]?.kind === "list") {
    assert.equal(blocks[2].items.length, 3);
    assert.equal(blocks[2].items[0]?.checked, true);
    assert.equal(blocks[2].items[1]?.depth, 1);
    assert.equal(blocks[2].items[2]?.checked, false);
  }
  assert.equal(blocks[3]?.kind, "list");
  if (blocks[3]?.kind === "list") {
    assert.deepEqual(
      blocks[3].items.map((item) => item.marker),
      ["0.", "1."],
    );
  }
  assert.equal(blocks[4]?.kind, "table");
  if (blocks[4]?.kind === "table") {
    assert.equal(blocks[4].headers.length, 2);
    assert.deepEqual(blocks[4].rows[0]?.[0], [{ type: "code", text: "core" }]);
    assert.deepEqual(blocks[4].rows[0]?.[1], [{ type: "strong", text: "通过" }]);
  }
  assert.deepEqual(blocks[5], { kind: "code", lang: "ts", text: "const ok = true;" });
  assert.deepEqual(blocks[6], { kind: "diff", text: "- old\n+ new" });
  assert.equal(blocks[7]?.kind, "quote");
  if (blocks[7]?.kind === "quote") {
    assert.equal(blocks[7].text, "位置 ~/demo");
  }
  assert.equal(blocks[9]?.kind, "paragraph");
  if (blocks[9]?.kind === "paragraph") {
    assert.equal(blocks[9].text, "Bearer ••••\nAPI_KEY=••••");
  }
});

test("脱敏正则精确遮盖凭据且不误伤 token 计数、中文说明或破坏 JSON 结构", () => {
  const doc = buildShareDocument({
    rounds: [
      {
        question: "排查说明",
        replies: [
          "本轮 token: 1200，耗时 2.3s，secret: true，password: null",
          "关于 secret: 我们在代码里做了脱敏处理",
          '{"api_key": "sk-real12345678", "model": "gpt-5"}',
          "password='hunter2!' token=ghp_1234567890abcdef1234",
        ],
      },
      {
        question: "普通问答",
        replies: ["没有任何凭据"],
      },
    ],
  });

  assert.equal(doc.rounds[0]?.maskedSecrets, 3);
  assert.equal(doc.rounds[1]?.maskedSecrets, 0);
  assert.equal(doc.maskedSecrets, 3);

  const texts = doc.rounds[0]?.blocks.map((b) => b.text) ?? [];
  assert.equal(texts[0], "本轮 token: 1200，耗时 2.3s，secret: true，password: null");
  assert.equal(texts[1], "关于 secret: 我们在代码里做了脱敏处理");
  assert.equal(texts[2], '{"api_key": "••••", "model": "gpt-5"}');
  assert.equal(texts[3], "password='••••' token=••••");
});

test("分享预览严格限制本机安全头、拒绝跨站请求、防脚本注入并支持短时刷新复用", async () => {
  const question = "</script><script>oops()</script> $&";
  const key = "sk-example123456789";

  await openSharePreview(
    {
      model: "claude-sonnet-4",
      rounds: [
        { question: "第一轮", replies: ["第一轮答复"] },
        { question, replies: ["API_KEY=" + key] },
      ],
    },
    async (url) => {
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+$/);
      assert.equal((await fetch(new URL("/", url))).status, 404);
      assert.equal((await fetch(url, { method: "HEAD" })).status, 404);
      assert.equal((await fetch(url, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 404);

      const first = await fetch(url);
      assert.equal(first.status, 200);
      assert.equal(first.headers.get("cache-control"), "no-store");
      assert.equal(first.headers.get("x-content-type-options"), "nosniff");
      assert.equal(first.headers.get("cross-origin-resource-policy"), "same-origin");
      assert.match(first.headers.get("content-security-policy") ?? "", /default-src 'none'/);
      const html = await first.text();
      assert.ok(!html.includes(question));
      assert.ok(!html.includes(key));

      const payload = html.match(/<script id="share-data"[^>]*>([\s\S]*?)<\/script>/)?.[1];
      assert.ok(payload);
      const parsed = JSON.parse(payload);
      assert.equal(parsed.model, "claude-sonnet-4");
      assert.equal(parsed.maskedSecrets, 1);
      assert.equal(parsed.rounds.length, 2);
      assert.equal(parsed.rounds[0].maskedSecrets, 0);
      assert.equal(parsed.rounds[1].maskedSecrets, 1);
      assert.equal(parsed.rounds[1].question, question);

      // 短时刷新同一路径依然可读，不会因误刷新白屏
      const second = await fetch(url);
      assert.equal(second.status, 200);
    },
    { idleTimeoutMs: 500, maxLifetimeMs: 2_000 },
  );
});

test("空闲窗口为 0 时读取一次后立即关闭服务", async () => {
  await openSharePreview(
    { rounds: [{ question: "hi", replies: ["hello"] }] },
    async (url) => {
      assert.equal((await fetch(url)).status, 200);
      await assert.rejects(fetch(url));
    },
    { idleTimeoutMs: 0 },
  );
});

test("超过最大生存上限后即使不断刷新也会关闭服务", async () => {
  await openSharePreview(
    { rounds: [{ question: "hi", replies: ["hello"] }] },
    async (url) => {
      assert.equal((await fetch(url)).status, 200);
      await new Promise((resolve) => setTimeout(resolve, 90));
      await assert.rejects(fetch(url));
    },
    { idleTimeoutMs: 5_000, maxLifetimeMs: 60 },
  );
});

test("系统浏览器启动失败后关闭分享入口", async () => {
  let preview = "";
  await assert.rejects(
    openSharePreview({ rounds: [{ question: "hi", replies: ["hello"] }] }, async (url) => {
      preview = url;
      throw new Error("cannot launch");
    }),
    /cannot launch/,
  );
  assert.ok(preview);
  await assert.rejects(fetch(preview));
});

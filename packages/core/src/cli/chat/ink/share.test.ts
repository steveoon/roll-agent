import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { openSharePreview } from "./share.ts";

test("分享预览只提供一次本机访问，正文作为数据处理，保留排版并遮盖常见凭据", async () => {
  const question = "</script><script>oops()</script> $&";
  const key = "sk-example123456789";
  const diff = "- 旧值\n+ 新值";
  const reply = [
    "## 结果",
    "",
    "```diff",
    diff,
    "```",
    "",
    "位置 " + homedir() + "/demo",
    "",
    "Bearer example.token",
    "API_KEY=" + key,
  ].join("\n");
  await openSharePreview({ question, replies: [reply] }, async (url) => {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+$/);
    assert.equal((await fetch(new URL("/", url))).status, 404);
    assert.equal((await fetch(url, { method: "HEAD" })).status, 404);
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    const html = await response.text();
    assert.ok(!html.includes(question));
    assert.ok(!html.includes(key));
    assert.ok(!html.includes("example.token"));
    const payload = html.match(/<script id="turn"[^>]*>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(payload);
    assert.deepEqual(JSON.parse(payload), {
      question,
      blocks: [
        { kind: "heading", text: "结果" },
        { kind: "diff", text: diff },
        { kind: "body", text: "位置 ~/demo" },
        { kind: "body", text: "Bearer ••••\nAPI_KEY=••••" },
      ],
    });
    await assert.rejects(fetch(url));
  });
});

test("系统浏览器启动失败后关闭分享入口", async () => {
  let preview = "";
  await assert.rejects(
    openSharePreview({ question: "hi", replies: ["hello"] }, async (url) => {
      preview = url;
      throw new Error("cannot launch");
    }),
    /cannot launch/,
  );
  assert.ok(preview);
  await assert.rejects(fetch(preview));
});

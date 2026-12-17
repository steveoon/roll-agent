import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildOsc52,
  chatRounds,
  lastRoundCopyText,
  wrapTmuxPassthrough,
} from "./clipboard-copy.ts";
import type { HistoryItem } from "./state.ts";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

function user(text: string): HistoryItem {
  return { kind: "user", id: `u-${text}`, text };
}

function assistant(text: string): HistoryItem {
  return { kind: "assistant", id: `a-${text}`, text };
}

test("lastRoundCopyText 取最后一条用户消息与其后的助手回复", () => {
  const history: HistoryItem[] = [
    user("第一问"),
    assistant("第一答"),
    user("第二问"),
    assistant("第二答"),
  ];
  assert.equal(lastRoundCopyText(history), "【用户】\n第二问\n\n【助手】\n第二答");
});

test("lastRoundCopyText 合并同一轮的多段助手输出并跳过非消息条目", () => {
  const history: HistoryItem[] = [
    user("问"),
    assistant("上半"),
    { kind: "notice", id: "n1", text: "忽略我" },
    assistant("下半"),
  ];
  assert.equal(lastRoundCopyText(history), "【用户】\n问\n\n【助手】\n上半\n\n下半");
});

test("lastRoundCopyText 在助手尚未回复时只复制用户消息", () => {
  assert.equal(lastRoundCopyText([user("刚发出")]), "【用户】\n刚发出");
});

test("lastRoundCopyText 无用户消息时返回 undefined", () => {
  assert.equal(lastRoundCopyText([]), undefined);
  assert.equal(lastRoundCopyText([{ kind: "notice", id: "n", text: "x" }]), undefined);
});

test("chatRounds 按顺序收集所有已完成问答轮次并忽略无回复轮次", () => {
  const history: HistoryItem[] = [
    user("孤立问题"),
    user("第一轮"),
    assistant("答 1A"),
    { kind: "notice", id: "n1", text: "跳过通知" },
    assistant("答 1B"),
    user("第二轮"),
    assistant(`${ESC}[32m答 2${ESC}[0m`),
    user("等待回复的问题"),
  ];
  assert.deepEqual(chatRounds(history), [
    { question: "第一轮", replies: ["答 1A", "答 1B"] },
    { question: "第二轮", replies: ["答 2"] },
  ]);
});

test("复制为分层纯文本，保留编号、待办状态、引用和链接目标", () => {
  const reply = [
    "## **验收**",
    "",
    "3. 检查 `dist`",
    "   - [x] 本地通过",
    "   - [ ] 等待复查",
    "4. 记录结果",
    "",
    "> 参考[**指南**](https://example.org/guide)  ",
    "> https://example.org/status",
  ].join("\n");
  const text = lastRoundCopyText([user("进度？"), assistant(reply)]);
  assert.equal(
    text,
    [
      "【用户】",
      "进度？",
      "",
      "【助手】",
      "▎验收",
      "",
      "3. 检查 dist",
      "   ☑ 本地通过",
      "   ☐ 等待复查",
      "4. 记录结果",
      "",
      "│ 参考指南 (https://example.org/guide)",
      "│ https://example.org/status",
    ].join("\n"),
  );
});

test("复制表格按行关联列名，不依赖等宽字体或终端宽度", () => {
  const reply = "| 项目 | 结果 |\n|---|---|\n| **构建** | 通过 |\n| `test` | 进行中 |";
  assert.equal(
    lastRoundCopyText([user("状态"), assistant(reply)]),
    "【用户】\n状态\n\n【助手】\n• 项目：构建  ·  结果：通过\n• 项目：test  ·  结果：进行中",
  );
});

test("用户输入和代码中的标记保持原样，OSC 52 负载与正文完全一致", () => {
  const question = "# 请保留 **原文**";
  const code = "if (a < b) {\n  console.log('**原文** &amp;');\n}";
  const reply = [ESC + "[32m示例" + ESC + "[0m", "", "```js", code, "```"].join("\n");
  const text = lastRoundCopyText([user(question), assistant(reply)]);
  assert.ok(text);
  const expected = "【用户】\n" + question + "\n\n【助手】\n示例\n\n" + code;
  assert.equal(text, expected);
  assert.equal(buildOsc52(text), ESC + "]52;c;" + Buffer.from(expected).toString("base64") + BEL);
});

test("buildOsc52 生成 base64 负载的 OSC 52 序列", () => {
  const expected = `${ESC}]52;c;${Buffer.from("hi", "utf8").toString("base64")}${BEL}`;
  assert.equal(buildOsc52("hi"), expected);
});

test("wrapTmuxPassthrough 转义内层 ESC 并加 DCS 信封", () => {
  const inner = `${ESC}]52;c;aGk=${BEL}`;
  const wrapped = wrapTmuxPassthrough(inner);
  assert.ok(wrapped.startsWith(`${ESC}Ptmux;`));
  assert.ok(wrapped.endsWith(`${ESC}${String.fromCharCode(92)}`));
  assert.ok(wrapped.includes(`${ESC}${ESC}]52;c;`));
});

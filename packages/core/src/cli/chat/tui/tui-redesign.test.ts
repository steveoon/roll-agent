import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import type { AgentSession, SessionEvent } from "@roll-agent/runtime";
import { createTestApp } from "tui";
import { ChatSessionRunner } from "../session-runner.ts";
import { SESSION_HISTORY_GROUPS, type SessionPickerItem } from "../session-picker-format.ts";
import type { MarkdownLink } from "./markdown-link.ts";
import { extractSelectedText, normalizeSelectionRange } from "./text-selection.ts";
import { resolveRollChatTheme } from "./theme.ts";
import { createTuiChatApp } from "./tui-app.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

function sendSgrMouse(
  app: ReturnType<typeof createTestApp>,
  buttonCode: number,
  x: number,
  y: number,
  suffix: "M" | "m",
): void {
  app.input(`\x1b[<${String(buttonCode)};${String(x + 1)};${String(y + 1)}${suffix}`);
}

function makeIdleSession(id = "redesign-sess"): AgentSession {
  return {
    id,
    async *send(): AsyncIterable<SessionEvent> {
      yield { type: "message-start", messageId: "m-1" };
      yield { type: "message-finish", text: "ok" };
    },
    approve: () => true,
    reject: () => true,
    cancel: () => false,
    getSkillSummaries: () => [
      { name: "roll-core", description: "操作注册的 Roll Agent", source: "workspace" },
    ],
    getContextWindow: () => 200_000,
    close: async () => {},
  } as unknown as AgentSession;
}

describe("TUI Chat App (Modern GUI Redesign)", () => {
  it("opens Inspector by default on wide terminals (>=120 cols), supports Ctrl+\\, close click, and drag resize", () => {
    const runner = new ChatSessionRunner(makeIdleSession(), {
      model: "gpt-5",
      contextWindow: 200_000,
      streamFlushMs: 0,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      reducedMotion: true,
      workspaceLabel: "nano-agent",
      banner: {
        version: "5.0.0",
        model: "gpt-5",
        agentCount: 5,
        skillCount: 12,
      },
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 140,
      rows: 30,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // 1. Wide terminal opens Inspector automatically and keeps `"5 agents"` sentinel unique
    const initialScreen = app.screen().join("\n");
    assert.ok(
      initialScreen.includes("会话概览"),
      "Inspector should be open by default at 140 cols",
    );
    assert.ok(initialScreen.includes("上下文"));
    assert.ok(initialScreen.includes("对话脉络"));
    assert.ok(initialScreen.includes("nano-agent"));
    assert.equal(initialScreen.split("5 agents").length - 1, 1);

    // 2. Drag the left border of the Inspector (starts at column 140 - 34 = 106) wider to column 98
    const beforePos = app.find("会话概览");
    assert.ok(beforePos);
    const borderX = 140 - 34;
    sendSgrMouse(app, 0, borderX, 6, "M");
    sendSgrMouse(app, 32, 98, 6, "M");
    sendSgrMouse(app, 0, 98, 6, "m");
    app.settle();
    const afterPos = app.find("会话概览");
    assert.ok(afterPos && afterPos.x < beforePos.x, "dragging left border should widen Inspector");

    // 3. Ctrl+\ collapses Inspector cleanly
    app.press("ctrl+\\");
    app.settle();
    assert.ok(!app.screen().join("\n").includes("会话概览"));

    // 4. Clicking topbar inspector pill re-opens it
    const panelBtn = app.find("面板");
    assert.ok(panelBtn);
    app.click(panelBtn.x, panelBtn.y);
    app.settle();
    assert.ok(app.screen().join("\n").includes("会话概览"));

    // 5. Clicking Inspector close [×] collapses it again
    const closeBtn = app.find("×");
    assert.ok(closeBtn, "Inspector header should display clickable close button");
    app.click(closeBtn.x, closeBtn.y);
    app.settle();
    assert.ok(!app.screen().join("\n").includes("会话概览"));

    tuiApp.dispose();
    runner.dispose();
  });

  it("hides Inspector by default on narrow terminals (<120 cols)", () => {
    const runner = new ChatSessionRunner(makeIdleSession(), {
      model: "gpt-5",
      contextWindow: 200_000,
      streamFlushMs: 0,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      reducedMotion: true,
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 100,
      rows: 30,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    assert.ok(!app.screen().join("\n").includes("会话概览"));
    tuiApp.dispose();
    runner.dispose();
  });

  it("toggles individual reasoning folds and copies fenced code blocks on click without breaking drag selection", () => {
    const copied: string[] = [];
    const runner = new ChatSessionRunner(makeIdleSession(), {
      model: "gpt-5",
      contextWindow: 200_000,
      streamFlushMs: 0,
      initialHistory: [
        { kind: "user", id: "u-1", text: "给我一段代码" },
        { kind: "reasoning", id: "r-1", text: "先分析需求再写代码细节", durationMs: 2_100 },
        {
          kind: "assistant",
          id: "a-1",
          text: "这是示例代码：\n\n```ts\nconst answer = 42;\nconsole.log(answer);\n```",
        },
      ],
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      reducedMotion: true,
      copyToClipboard: async (value) => {
        copied.push(value);
        return true;
      },
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 96,
      rows: 26,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // 1. Reasoning starts collapsed; clicking its header row expands only that item
    assert.ok(!app.screen().join("\n").includes("先分析需求再写代码细节"));
    const reasonPos = app.find("推理过程");
    assert.ok(reasonPos);
    app.click(reasonPos.x, reasonPos.y);
    app.settle();
    assert.ok(app.screen().join("\n").includes("先分析需求再写代码细节"));

    // Clicking again collapses it back
    const expandedPos = app.find("推理过程");
    assert.ok(expandedPos);
    app.click(expandedPos.x, expandedPos.y);
    app.settle();
    assert.ok(!app.screen().join("\n").includes("先分析需求再写代码细节"));

    // 2. Clicking the Markdown code block `[复制]` button copies the fenced code
    const copyBtn = app.find("复制");
    assert.ok(copyBtn, "code block should render a clickable copy button");
    app.click(copyBtn.x, copyBtn.y);
    app.settle();
    assert.equal(copied.length, 1);
    assert.ok(copied[0]!.includes("const answer = 42;"));
    assert.ok(copied[0]!.includes("console.log(answer);"));

    // 3. Drag-selecting text still works with zero conflict
    const prosePos = app.find("这是示例代码");
    assert.ok(prosePos);
    sendSgrMouse(app, 0, prosePos.x, prosePos.y, "M");
    sendSgrMouse(app, 32, prosePos.x + 11, prosePos.y, "M");
    sendSgrMouse(app, 0, prosePos.x + 11, prosePos.y, "m");
    app.settle();
    assert.equal(copied.length, 2);
    assert.ok(copied[1]!.includes("这是示例代码"));

    tuiApp.dispose();
    runner.dispose();
  });

  for (const columns of [48, 140]) {
    it(`handles Markdown links on hover, click and drag at ${columns} columns`, async (t) => {
      const url =
        "https://github.com/steveoon/roll-agent/blob/main/scripts/verify-published-packages.mjs#L189-L235";
      const opened: MarkdownLink[] = [];
      const copied: string[] = [];
      const runner = new ChatSessionRunner(makeIdleSession(), {
        model: "gpt-5",
        contextWindow: 200_000,
        streamFlushMs: 0,
        initialHistory: [
          {
            kind: "assistant",
            id: "links",
            text: [
              "上文\n\n".repeat(32),
              `实际位置：[**来源**:189-235](${url})，正文`,
              "[PR #385](https://github.com/steveoon/roll-agent/pull/385)",
              "[文件](./a%20b.ts:9) [危险](javascript:alert) `隐藏`",
              "```md\n[代码](https://example.com)\n```",
            ].join("\n\n"),
          },
        ],
      });
      runner.start();
      const host: { app?: ReturnType<typeof createTestApp> } = {};
      const ui = createTuiChatApp({
        runner,
        reducedMotion: true,
        onExit: () => {},
        onUserSubmit: () => {},
        onRedraw: () => host.app?.frame.redraw(),
        openLink: async (target) => {
          opened.push(target);
          if (target.kind === "local") throw new Error("missing");
        },
        copyToClipboard: async (value) => {
          copied.push(value);
          return true;
        },
      });
      t.after(() => {
        ui.dispose();
        runner.dispose();
      });
      const app = createTestApp({ columns, rows: 34, mouse: true, view: ui.view, keys: ui.keys });
      host.app = app;
      const find = (label: string) => {
        const pos = app.find(label);
        assert.ok(pos, `${label}\n${app.screen().join("\n")}`);
        return pos;
      };
      const click = (label: string) => {
        const { x, y } = find(label);
        app.click(x, y);
        app.settle();
      };
      const source = find("来源");
      sendSgrMouse(app, 35, source.x + 1, source.y, "M");
      app.settle();
      find("浏览器打开");
      assert.equal(opened.length, 0);
      app.click(source.x + 1, source.y);
      app.settle();
      click("189-235");
      click("L235");
      assert.deepEqual(opened, Array(3).fill({ kind: "web", url }));
      for (const label of ["，", "危险", "代码"]) click(label);
      assert.equal(opened.length, 3);
      const pr = find("PR #385");
      sendSgrMouse(app, 0, pr.x, pr.y, "M");
      sendSgrMouse(app, 32, pr.x + 3, pr.y, "M");
      sendSgrMouse(app, 0, pr.x, pr.y, "m");
      sendSgrMouse(app, 0, pr.x, pr.y, "M");
      sendSgrMouse(app, 32, pr.x + 6, pr.y, "M");
      sendSgrMouse(app, 0, pr.x + 6, pr.y, "m");
      app.settle();
      assert.deepEqual(copied, ["PR #385"]);
      assert.equal(opened.length, 3);
      app.wheel(10, 6, "up");
      app.settle();
      assert.notEqual(find("PR #385").y, pr.y);
      click("PR #385");
      assert.deepEqual(opened[3], {
        kind: "web",
        url: "https://github.com/steveoon/roll-agent/pull/385",
      });
      const file = find("文件");
      sendSgrMouse(app, 35, file.x, file.y, "M");
      app.settle();
      find("中定位");
      click("文件");
      await Promise.resolve();
      app.settle();
      assert.deepEqual(opened[4], { kind: "local", path: resolve("a b.ts") });
      find("无法定位文件");
    });
  }

  it("opens Ctrl+K Command Palette with fuzzy search and switches themes cleanly", () => {
    const runner = new ChatSessionRunner(makeIdleSession(), {
      model: "gpt-5",
      contextWindow: 200_000,
      streamFlushMs: 0,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      reducedMotion: true,
      initialTheme: "dark",
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 100,
      rows: 26,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // Open Ctrl+K Command Palette
    app.press("ctrl+k");
    app.settle();
    assert.ok(app.screen().join("\n").includes("命令中心"));

    // Filter for light theme and execute via Enter
    app.type("light");
    app.settle();
    assert.ok(app.screen().join("\n").includes("纸感浅色"));
    app.press("enter");
    app.settle();

    // Palette closed and theme switched to light
    assert.ok(!app.screen().join("\n").includes("命令中心"));
    assert.equal(app.frame.theme.primary.fg, "#0284c7");

    // /theme terminal switches to transparent host mode
    app.type("/theme terminal");
    app.press("enter");
    app.settle();
    assert.equal(app.frame.theme.surface, "auto");

    tuiApp.dispose();
    runner.dispose();
  });

  it("opens /model instantaneously from cached items and preserves query/selection when background sync finishes", async () => {
    const runner = new ChatSessionRunner(makeIdleSession(), {
      model: "gpt-5",
      contextWindow: 200_000,
      streamFlushMs: 0,
    });
    runner.start();

    const cachedItems: readonly SessionPickerItem[] = [
      { id: "openai/gpt-5", title: "openai/gpt-5", meta: "已配置 · 当前", isCurrent: true },
      { id: "anthropic/claude-sonnet", title: "anthropic/claude-sonnet", meta: "已配置" },
    ];
    let resolveRemote!: (items: readonly SessionPickerItem[]) => void;
    const remotePromise = new Promise<readonly SessionPickerItem[]>((resolve) => {
      resolveRemote = resolve;
    });

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      reducedMotion: true,
      modelSwitching: {
        loadCachedItems: () => cachedItems,
        loadItems: () => remotePromise,
        switchTo: async (id) => ({
          id,
          model: id.split("/")[1] ?? id,
          contextWindow: 400_000,
        }),
        setAsDefault: async (id) => `已设为默认 ${id}`,
      },
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 96,
      rows: 24,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // 1. Click topbar model pill -> instant cached list + background sync indicator
    const modelPill = app.find("gpt-5 ▾");
    assert.ok(modelPill, "topbar should show clickable model pill");
    app.click(modelPill.x, modelPill.y);
    app.settle();

    const immediate = app.screen().join("\n");
    assert.ok(immediate.includes("anthropic/claude-sonnet"), "cached models must show immediately");
    assert.ok(immediate.includes("同步模型目录"), "background sync shimmer should appear");

    // 2. User moves cursor to second item while background refresh is still in flight
    app.press("down");
    app.settle();

    // 3. Remote refresh completes with a new prepended model; selection must stay on claude-sonnet
    resolveRemote([{ id: "chatgpt/gpt-6", title: "chatgpt/gpt-6", meta: "订阅" }, ...cachedItems]);
    await waitFor(() => app.screen().join("\n").includes("chatgpt/gpt-6"));
    app.frame.redraw();
    app.settle();
    assert.ok(!app.screen().join("\n").includes("同步模型目录"));

    // Pressing Enter switches to the item user highlighted before refresh arrived
    app.press("enter");
    await waitFor(() => runner.getState().status.model === "claude-sonnet");

    tuiApp.dispose();
    runner.dispose();
  });

  it("displays floating jump-to-bottom button when scrolled up and returns to bottom on click", () => {
    const manyItems = Array.from({ length: 40 }, (_, i) => ({
      kind: "assistant" as const,
      id: `m-${String(i)}`,
      text: `历史消息行 ${String(i)}`,
    }));
    const runner = new ChatSessionRunner(makeIdleSession(), {
      model: "gpt-5",
      contextWindow: 200_000,
      streamFlushMs: 0,
      initialHistory: manyItems,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      reducedMotion: true,
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 90,
      rows: 22,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // Scroll up away from bottom
    app.wheel(10, 6, "up");
    app.wheel(10, 6, "up");
    app.settle();
    const jumpBtn = app.find("回到最新");
    assert.ok(jumpBtn, "floating jump-to-bottom pill should appear when scrolled up");

    // Click it to jump straight back to latest message
    app.click(jumpBtn.x, jumpBtn.y);
    app.settle();
    assert.ok(!app.screen().join("\n").includes("回到最新"));
    assert.ok(app.screen().join("\n").includes("历史消息行 39"));

    tuiApp.dispose();
    runner.dispose();
  });

  it("leaves zero unstyled cells in opaque light theme and aligns card margins cleanly", () => {
    const runner = new ChatSessionRunner(makeIdleSession(), {
      model: "gpt-5",
      contextWindow: 200_000,
      streamFlushMs: 0,
      initialHistory: [
        { kind: "user", id: "u-1", text: "请给一段示例" },
        {
          kind: "assistant",
          id: "a-1",
          text: "**加粗正文** 与普通文本\n\n```ts\nconst x = 1;\n```",
        },
      ],
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      reducedMotion: true,
      initialTheme: "light",
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 96,
      rows: 24,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // 1. Every cell on screen must have a non-zero style id under opaque light theme
    const styles = app.frame.cells.styles;
    let unstyled = 0;
    for (let i = 0; i < styles.length; i += 1) {
      if (styles[i] === 0) unstyled += 1;
    }
    assert.equal(unstyled, 0, "opaque light theme must not leak style=0 cells");

    // 2. User bubble uses a lush solid block with seamless half-cell `▄`/`▀` top/bottom padding
    //    (zero inner wireframe gap), while fenced code blocks keep clean rounded borders.
    const lightTheme = resolveRollChatTheme("light");
    const userStripe = app.find("▎");
    const codeLang = app.find("ts ─");
    const codeLine = app.find("const x = 1;");
    assert.ok(userStripe && codeLang && codeLine);
    assert.equal(userStripe.x, 2); // ` ▎ ` starts at x=1
    assert.equal(codeLang.x, 4); // `╭─ ts ─` starts at x=1
    assert.equal(codeLine.x, 4); // `│  const` starts at x=1
    const screenRows = app.screen();
    assert.ok(
      screenRows[userStripe.y - 1]!.includes("▄"),
      "user bubble should use lower-half block top padding",
    );
    assert.ok(
      screenRows[userStripe.y + 1]!.includes("▀"),
      "user bubble should use upper-half block bottom padding",
    );
    const capStyle = app.frame.cells.styles[(userStripe.y - 1) * app.frame.cells.columns + 1]!;
    assert.equal(
      capStyle,
      app.frame.styles.style({
        fg: lightTheme.palette.userBubbleBg!,
        bg: lightTheme.palette.canvasBg!,
      }),
      "half-block padding caps must bridge userBubbleBg cleanly into canvasBg",
    );

    // Multi-line selection spanning a user bubble must strip decorative `▄`/`▀` rows cleanly
    const copiedAcrossBubble = extractSelectedText(
      app.frame.cells,
      app.frame.rect,
      normalizeSelectionRange({ x: 0, y: userStripe.y - 1 }, { x: 40, y: userStripe.y + 1 }),
    );
    assert.ok(copiedAcrossBubble.includes("请给一段示例"));
    assert.ok(!copiedAcrossBubble.includes("▄") && !copiedAcrossBubble.includes("▀"));

    // 3. Composer field background must match canvasBg cleanly (no raised surfaceBg strip inside rounded box)
    const promptGlyph = app.find("›");
    assert.ok(promptGlyph);
    const fieldCellStyle =
      app.frame.cells.styles[promptGlyph.y * app.frame.cells.columns + promptGlyph.x + 3]!;
    assert.equal(
      fieldCellStyle,
      app.frame.styles.style(lightTheme.styles.canvas),
      "composer Textarea.Field must paint canvasBg rather than leaving an inner surface strip",
    );

    tuiApp.dispose();
    runner.dispose();
  });

  it("closes Command Palette and pickers on backdrop click outside the modal box", () => {
    const runner = new ChatSessionRunner(makeIdleSession(), {
      model: "gpt-5",
      contextWindow: 200_000,
      streamFlushMs: 0,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      reducedMotion: true,
      modelSwitching: {
        loadCachedItems: () => [{ id: "openai/gpt-5", title: "openai/gpt-5", meta: "当前" }],
        loadItems: async () => [{ id: "openai/gpt-5", title: "openai/gpt-5", meta: "当前" }],
        switchTo: async (id) => ({ id, model: id, contextWindow: 200_000 }),
        setAsDefault: async () => "ok",
      },
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 100,
      rows: 26,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // Backdrop click dismisses Ctrl+K Command Palette
    app.press("ctrl+k");
    app.settle();
    assert.ok(app.screen().join("\n").includes("命令中心"));
    app.click(0, 0);
    app.settle();
    assert.ok(!app.screen().join("\n").includes("命令中心"));

    // Backdrop click dismisses /model picker
    app.type("/model");
    app.press("enter");
    app.settle();
    assert.ok(app.screen().join("\n").includes("选择聊天模型"));
    app.click(0, 0);
    app.settle();
    assert.ok(!app.screen().join("\n").includes("选择聊天模型"));

    tuiApp.dispose();
    runner.dispose();
  });

  it("jumps to matching user prompt when clicking an anchor in Inspector prompt outline", () => {
    const history = [
      {
        kind: "user" as const,
        id: "u-first",
        text: "请先核对定时任务配置",
      },
      {
        kind: "assistant" as const,
        id: "a-first",
        text: "首轮回复内容：定时任务全部已检查。",
      },
      ...Array.from({ length: 30 }, (_, i) => ({
        kind: "assistant" as const,
        id: `pad-${String(i)}`,
        text: `填充对话段落 ${String(i)}`,
      })),
      {
        kind: "user" as const,
        id: "u-latest",
        text: "总结最后的改动清单",
      },
      {
        kind: "assistant" as const,
        id: "a-latest",
        text: "这是最新一轮回复。",
      },
    ];
    const runner = new ChatSessionRunner(makeIdleSession(), {
      model: "gpt-5",
      contextWindow: 200_000,
      streamFlushMs: 0,
      initialHistory: history,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      reducedMotion: true,
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 140,
      rows: 30,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // Initially scrolled at bottom: first prompt is off-screen in transcript, but clickable in Inspector outline
    const outlineAnchor = app.find("请先核对定时任务配置");
    assert.ok(
      outlineAnchor && outlineAnchor.x >= 100,
      "user prompt anchor should appear inside right Inspector prompt outline",
    );
    assert.ok(
      !app.screen().join("\n").includes("首轮回复内容"),
      "first prompt turn should initially be scrolled off-screen",
    );

    // Clicking the prompt anchor jumps transcript straight back to that prompt
    app.click(outlineAnchor.x, outlineAnchor.y);
    app.settle();
    assert.ok(
      app.screen().join("\n").includes("首轮回复内容"),
      "clicking prompt outline anchor should jump transcript to that prompt turn",
    );

    tuiApp.dispose();
    runner.dispose();
  });

  it("isolates modal wheel scrolling from underlying transcript in both directions and spaces picker groups", () => {
    const manyItems = Array.from({ length: 40 }, (_, i) => ({
      kind: "assistant" as const,
      id: `bg-${String(i)}`,
      text: `底层对话内容行 ${String(i)}`,
    }));
    const runner = new ChatSessionRunner(makeIdleSession(), {
      model: "gpt-5",
      contextWindow: 200_000,
      streamFlushMs: 0,
      initialHistory: manyItems,
    });
    runner.start();

    const pickerSessions: readonly SessionPickerItem[] = [
      {
        id: "s-1",
        title: "项目会话一",
        meta: "1 分钟前 · 4 条消息",
        group: SESSION_HISTORY_GROUPS.project,
        isCurrent: true,
      },
      {
        id: "s-2",
        title: "项目会话二",
        meta: "5 分钟前 · 8 条消息",
        group: SESSION_HISTORY_GROUPS.project,
      },
      {
        id: "s-3",
        title: "旧版历史会话三",
        meta: "2 天前 · 12 条消息",
        group: SESSION_HISTORY_GROUPS.legacy,
      },
      {
        id: "s-4",
        title: "旧版历史会话四",
        meta: "3 天前 · 20 条消息",
        group: SESSION_HISTORY_GROUPS.legacy,
      },
    ];

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      reducedMotion: true,
      sessionSwitching: {
        loadItems: () => pickerSessions,
        resume: async () => makeIdleSession("resumed"),
        onRetired: () => {},
      },
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 110,
      rows: 28,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // Open /resume picker over overflowing transcript
    app.type("/resume");
    app.press("enter");
    app.settle();

    // 1. Verify visual blank spacer row inside the modal box between current-project and legacy groups
    const pickerLines = app.screen();
    const legacyHeaderIdx = pickerLines.findIndex((line) =>
      line.includes(SESSION_HISTORY_GROUPS.legacy),
    );
    assert.ok(legacyHeaderIdx > 1, "legacy group header should be rendered");
    const spacerLine = pickerLines[legacyHeaderIdx - 1]!;
    const leftEdge = spacerLine.indexOf("│");
    const rightEdge = spacerLine.lastIndexOf("│");
    assert.ok(leftEdge >= 0 && rightEdge > leftEdge, "modal borders should frame the spacer row");
    assert.equal(
      spacerLine.slice(leftEdge + 1, rightEdge).trim(),
      "",
      "a blank spacer row must separate distinct picker groups",
    );

    // 2. Scroll down -> up -> down inside picker; underlying transcript must never scroll
    const target = app.find("项目会话二");
    assert.ok(target);
    app.wheel(target.x, target.y, "down");
    app.settle();
    assert.ok(
      app.screen().some((line) => line.includes("❯") && line.includes("项目会话二")),
      "wheel down must move picker selection to second item",
    );

    app.wheel(target.x, target.y, "up");
    app.settle();
    assert.ok(
      app.screen().some((line) => line.includes("❯") && line.includes("项目会话一")),
      "wheel up must move picker selection back to first item without leaking to transcript",
    );

    app.wheel(target.x, target.y, "down");
    app.wheel(target.x, target.y, "down");
    app.settle();
    assert.ok(
      app.screen().some((line) => line.includes("❯") && line.includes("旧版历史会话三")),
      "subsequent wheel down must continue controlling picker list, not underlying transcript",
    );

    // Close picker and confirm transcript stayed pinned at bottom (latest message visible, no jump button)
    app.press("escape");
    app.settle();
    const restoredScreen = app.screen().join("\n");
    assert.ok(restoredScreen.includes("底层对话内容行 39"));
    assert.ok(!restoredScreen.includes("回到最新"), "background transcript must not have scrolled");

    tuiApp.dispose();
    runner.dispose();
  });

  it("keeps slash popup command and description on the same overlay surface, hides scrollbars until scrolled, omits busy braille spinner, and simplifies idle token bar", async () => {
    let finishTurn: (() => void) | undefined;
    const busySession = {
      id: "redesign-polish",
      async *send(): AsyncIterable<SessionEvent> {
        yield { type: "message-start", messageId: "m-p1" };
        await new Promise<void>((resolve) => {
          finishTurn = resolve;
        });
        yield { type: "text-delta", delta: "已完成精简验证。" };
        yield {
          type: "message-finish",
          text: "已完成精简验证。",
          totalUsage: { inputTokens: 58_000, outputTokens: 640, totalTokens: 58_640 },
        };
      },
      approve: () => true,
      reject: () => true,
      cancel: () => false,
      getSkillSummaries: () => [],
      getContextWindow: () => 200_000,
      close: async () => {},
    } as unknown as AgentSession;

    const manyItems = Array.from({ length: 36 }, (_, i) => ({
      kind: "assistant" as const,
      id: `hist-${String(i)}`,
      text: `历史记录条目 ${String(i)}`,
    }));
    const runner = new ChatSessionRunner(busySession, {
      model: "gpt-5",
      contextWindow: 200_000,
      streamFlushMs: 0,
      initialHistory: manyItems,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      reducedMotion: true,
      initialTheme: "dark",
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 140,
      rows: 26,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // 1. Scrollbar hidden by default; footer hint bar & Inspector footer align on penultimate row above 1-row bottom breathing margin
    const initialScreen = app.screen();
    assert.ok(
      !initialScreen.some((line) => line.includes("┃")),
      "scrollbar thumb should remain hidden before scrolling",
    );
    const footerRow = initialScreen[initialScreen.length - 2]!;
    const bottomPadRow = initialScreen[initialScreen.length - 1]!;
    assert.ok(
      footerRow.includes("Enter 发送") && footerRow.includes("拖拽左缘调宽"),
      "chat hint bar and Inspector footer should align on the same row above the bottom margin",
    );
    assert.equal(
      bottomPadRow.replace(/[│┃\s]/g, ""),
      "",
      "bottom-most row on >=20-row terminals must stay a clean 1-row breathing margin",
    );
    assert.ok(
      initialScreen.join("\n").includes("本轮发送后统计"),
      "Inspector should show clear window state rather than 等待首轮统计 when history exists",
    );

    // Scrolling reveals the scrollbar thumb
    app.wheel(20, 8, "up");
    app.settle();
    assert.ok(
      app.screen().some((line) => line.includes("┃")),
      "scrollbar thumb should appear while actively scrolling",
    );

    // 2. Slash popup non-highlighted command and description share identical overlay background style (no black cutout)
    app.type("/");
    app.settle();
    const lines = app.screen();
    const secondCmdRow = lines.findIndex(
      (line) => line.includes("/resume") || line.includes("/compact") || line.includes("/clear"),
    );
    assert.ok(secondCmdRow >= 0, "expected visible slash command row");
    const cmdLine = lines[secondCmdRow]!;
    assert.ok(!cmdLine.includes("❯"), "pick a non-highlighted slash row for bg parity check");
    const slashCol = cmdLine.indexOf("/");
    let descCol = cmdLine.indexOf(" ", slashCol + 2);
    while (descCol >= 0 && cmdLine[descCol] === " ") {
      descCol += 1;
    }
    assert.ok(slashCol >= 0 && descCol > slashCol && descCol < cmdLine.length);
    const cells = app.frame.cells;
    const darkTheme = resolveRollChatTheme("dark");
    const cmdStyleId = cells.styles[secondCmdRow * cells.columns + slashCol]!;
    const descStyleId = cells.styles[secondCmdRow * cells.columns + descCol]!;
    assert.equal(
      cmdStyleId,
      app.frame.styles.style(darkTheme.styles.overlayAccentBold),
      "non-highlighted slash command name must use overlayAccentBold (overlayBg)",
    );
    assert.notEqual(
      cmdStyleId,
      app.frame.styles.style(darkTheme.styles.accentBold),
      "slash command name must never fall back to canvasBg accentBold",
    );
    assert.equal(
      descStyleId,
      app.frame.styles.style(darkTheme.styles.overlayMuted),
      "non-highlighted slash description must share overlayBg via overlayMuted",
    );

    // Dismiss slash popup and trigger a busy turn
    app.press("escape");
    app.settle();
    app.type("测试精简状态栏");
    app.press("enter");
    await waitFor(() => finishTurn !== undefined);
    app.frame.redraw();
    app.settle();

    // 3. Busy activity bar must not render a leading Braille spinner alongside shimmer/progress bar
    const busyScreen = app.screen().join("\n");
    assert.ok(busyScreen.includes("等待模型响应…"));
    assert.ok(
      !/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(busyScreen),
      "busy status bar must not render redundant spinning Braille dots",
    );

    // 4. After turn completes, bottom idle status bar shows compact hairline meter + % only (no verbose turn/tok/session dump)
    finishTurn?.();
    await waitFor(() => runner.getState().phase === "idle" && !runner.isBusy());
    app.frame.redraw();
    app.settle();
    const idleLines = app.screen();
    // Isolate left chat workspace rows (exclude right Inspector panel starting around col 108)
    const chatColumnText = idleLines.map((line) => line.slice(0, 100)).join("\n");
    assert.ok(chatColumnText.includes("上下文 "), "idle status bar should label the context gauge");
    assert.ok(chatColumnText.includes("29%"), "idle status bar should display context percentage");
    assert.ok(
      chatColumnText.includes("━") || chatColumnText.includes("─"),
      "idle status bar should render hairline progress meter",
    );
    assert.ok(!chatColumnText.includes("turn in"), "idle status bar must omit verbose turn in/out");
    assert.ok(
      !chatColumnText.includes("session "),
      "idle status bar must omit verbose session total",
    );

    tuiApp.dispose();
    runner.dispose();
  });

  it("renders /schedule as a modern rounded modal with status badges, wheel scrolling, and backdrop close", async () => {
    const runner = new ChatSessionRunner(makeIdleSession(), {
      model: "gpt-5",
      contextWindow: 200_000,
      streamFlushMs: 0,
      initialHistory: Array.from({ length: 30 }, (_, i) => ({
        kind: "assistant" as const,
        id: `bg-s-${String(i)}`,
        text: `对话记录 ${String(i)}`,
      })),
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      reducedMotion: true,
      scheduleBrowser: {
        listTasks: async () => [
          {
            id: "t-1",
            name: "核心巡检任务",
            trigger: "每 5 分钟",
            status: "active",
            removed: false,
          },
          {
            id: "t-2",
            name: "暂停同步任务",
            trigger: "每 10 分钟",
            status: "paused",
            removed: false,
          },
          {
            id: "t-3",
            name: "已归档旧任务",
            trigger: "历史任务",
            status: null,
            removed: true,
          },
        ],
        listRuns: async () => ({
          items: [
            {
              id: "run-1",
              scheduledAt: "2026-12-31 14:00",
              mode: "scheduled",
              status: "completed",
              excerpt: "巡检完毕",
              attempts: [1],
            },
          ],
        }),
        inspect: async () => ({
          invocationId: "run-1",
          taskName: "核心巡检任务",
          attempt: 1,
          attempts: [1],
          cwd: "/workspace",
          mode: "scheduled",
          status: "completed",
          sessionId: "sess-run-1",
          summary: "**检查情况：** 窗口 `w-18071` 正常\n\n- 刷新结果：通过",
          canContinue: false,
        }),
        readTranscript: async () => ({ text: "### 详细记录\n\n**状态**：一切正常" }),
        continueRun: async () => makeIdleSession("cont"),
      },
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 110,
      rows: 28,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    app.type("/schedule");
    app.press("enter");
    await waitFor(() => app.screen().join("\n").includes("核心巡检任务"));
    app.frame.redraw();
    app.settle();

    const screenText = app.screen().join("\n");
    assert.ok(screenText.includes("● 运行中"));
    assert.ok(screenText.includes("◌ 已暂停"));
    assert.ok(screenText.includes("○ 已移除"));

    // Wheel down -> up inside modal moves task highlight smoothly without scrolling background chat
    const taskPos = app.find("暂停同步任务");
    assert.ok(taskPos);
    app.wheel(taskPos.x, taskPos.y, "down");
    app.settle();
    assert.ok(
      app.screen().some((line) => line.includes("▌") && line.includes("暂停同步任务")),
      "wheel down should advance schedule selection",
    );
    app.wheel(taskPos.x, taskPos.y, "up");
    app.settle();
    assert.ok(
      app.screen().some((line) => line.includes("▌") && line.includes("核心巡检任务")),
      "wheel up should return schedule selection to first task",
    );

    // Drill into run -> detail and verify Markdown is rendered (no raw `**` or backticks)
    app.press("enter");
    await waitFor(() => app.screen().join("\n").includes("巡检完毕"));
    app.press("enter");
    await waitFor(() => app.screen().join("\n").includes("检查情况："));
    app.frame.redraw();
    app.settle();
    const detailScreen = app.screen().join("\n");
    assert.ok(detailScreen.includes("检查情况："));
    assert.ok(detailScreen.includes("w-18071"));
    assert.ok(!detailScreen.includes("**检查情况：**"), "Markdown bold markers must be parsed");
    assert.ok(!detailScreen.includes("`w-18071`"), "Markdown inline code backticks must be parsed");

    // Scroll detail down to verify transcript Markdown section
    app.press("pagedown");
    app.settle();
    const scrolledDetail = app.screen().join("\n");
    assert.ok(scrolledDetail.includes("一切正常"));
    assert.ok(!scrolledDetail.includes("**状态**"), "transcript Markdown bold must be parsed");

    // Clicking backdrop closes the modal cleanly and background transcript stayed pinned to end
    app.click(0, 0);
    app.settle();
    assert.ok(!app.screen().join("\n").includes("运行详情"));
    assert.ok(app.screen().join("\n").includes("对话记录 29"));

    tuiApp.dispose();
    runner.dispose();
  });

  for (const columns of [48, 104, 140]) {
    it(`reserves hover hints for long tool commands at ${String(columns)} columns`, () => {
      const runner = new ChatSessionRunner(makeIdleSession(), {
        model: "gpt-5",
        contextWindow: 200_000,
        initialHistory: [
          {
            kind: "tool",
            id: "long",
            name: "roll.bash",
            args: JSON.stringify({ command: `node --test ${"检查".repeat(40)} end-marker` }),
            ok: false,
          },
          { kind: "tool", id: "short", name: "roll.bash", args: '{"command":"pwd"}', ok: true },
        ],
      });
      runner.start();
      const host: { app?: ReturnType<typeof createTestApp> } = {};
      const copied: string[] = [];
      const tuiApp = createTuiChatApp({
        runner,
        reducedMotion: true,
        copyToClipboard: async (value) => {
          copied.push(value);
          return true;
        },
        onUserSubmit: () => {},
        onExit: () => {},
        onRedraw: () => host.app?.frame.redraw(),
      });
      try {
        const app = createTestApp({
          columns,
          rows: 26,
          mouse: true,
          view: tuiApp.view,
          keys: tuiApp.keys,
        });
        host.app = app;
        const long = app.find("node --test");
        const short = app.find("pwd");
        assert.ok(long && short);
        const before = app.screen()[long.y];
        sendSgrMouse(app, 35, long.x, long.y, "M");
        app.settle();
        assert.match(app.screen()[long.y]!, /roll\.bash node --test.*… +点击展开参数/u);
        const hint = app.find("点击展开参数");
        assert.ok(hint && hint.y === long.y);
        sendSgrMouse(app, 0, long.x, long.y, "M");
        sendSgrMouse(app, 32, long.x + 3, long.y, "M");
        sendSgrMouse(app, 0, long.x + 3, long.y, "m");
        app.settle();
        assert.deepEqual(copied, ["node"]);
        assert.ok(!app.screen().join("\n").includes("end-marker"));

        sendSgrMouse(app, 35, short.x, short.y, "M");
        app.settle();
        assert.equal(app.screen()[long.y], before);
        assert.match(app.screen()[short.y]!, /roll\.bash pwd +点击展开参数/u);

        sendSgrMouse(app, 35, hint.x, hint.y, "M");
        app.settle();
        app.click(hint.x, hint.y);
        app.settle();
        assert.ok(app.screen().join("\n").includes("end-marker"));
        const header = app.find("✕ roll.bash");
        assert.ok(header);
        sendSgrMouse(app, 35, header.x, header.y, "M");
        app.settle();
        assert.match(app.screen()[header.y]!, /点击收起参数/u);
      } finally {
        tuiApp.dispose();
        runner.dispose();
      }
    });
  }

  it("auto-collapses >=3 consecutive plain tools into a clickable group, formats semantic args, and supports /tools", () => {
    const runner = new ChatSessionRunner(makeIdleSession(), {
      model: "gpt-5",
      contextWindow: 200_000,
      streamFlushMs: 0,
      initialHistory: [
        { kind: "user", id: "u-1", text: "检查仓库改动" },
        { kind: "assistant", id: "a-1", text: "我先只读检查关键文件。" },
        {
          kind: "tool",
          id: "t-1",
          name: "roll.grep",
          args: '{"pattern":"TUI","path":"docs/a.md"}',
          ok: true,
        },
        {
          kind: "tool",
          id: "t-2",
          name: "roll.grep",
          args: '{"pattern":"theme","path":"docs/b.md"}',
          ok: true,
        },
        {
          kind: "tool",
          id: "t-3",
          name: "roll.bash",
          args: '{"command":"git status --short"}',
          ok: true,
        },
        {
          kind: "tool",
          id: "t-4",
          name: "roll.read_file",
          args: '{"path":"package.json","limit":20}',
          ok: true,
        },
        { kind: "tool", id: "t-fail", name: "roll.bash", args: '{"command":"false"}', ok: false },
        { kind: "assistant", id: "a-2", text: "检查结论已经整理完成。" },
      ],
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      reducedMotion: true,
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 110,
      rows: 26,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // 1. Consecutive 4 plain tools collapse into 1 summary line while failed tool stays exposed
    const folded = app.screen().join("\n");
    assert.ok(folded.includes("已执行 4 项工具"), "4 consecutive plain tools should auto-collapse");
    assert.ok(folded.includes("grep ×2"), "group summary should rank tool frequencies");
    assert.ok(
      folded.includes("✕ roll.bash"),
      "failed tools must stay exposed outside folded group",
    );
    assert.ok(
      !folded.includes("git status --short"),
      "folded tool details stay hidden until expanded",
    );

    // 2. Clicking the tool-group header expands items with semantic summaries (no raw JSON braces)
    const groupPos = app.find("已执行 4 项工具");
    assert.ok(groupPos);
    app.click(groupPos.x, groupPos.y);
    app.settle();
    const expanded = app.screen().join("\n");
    assert.ok(expanded.includes("git status --short"));
    assert.ok(expanded.includes("package.json (前 20 行)"));
    assert.ok(!expanded.includes('{"command":"git status --short"}'));

    // 3. /tools off restores automatic folding and /tools on expands globally
    app.type("/tools on");
    app.press("enter");
    app.settle();
    assert.ok(!app.screen().join("\n").includes("已执行 4 项工具"));
    assert.ok(app.screen().join("\n").includes("git status --short"));

    app.type("/tools off");
    app.press("enter");
    app.settle();
    assert.ok(app.screen().join("\n").includes("已执行 4 项工具"));

    tuiApp.dispose();
    runner.dispose();
  });

  it("keeps footer pills stable under modals, groups Ctrl+K with range counter, highlights current model in /model, and uses compact empty /approvals", async () => {
    const runner = new ChatSessionRunner(makeIdleSession(), {
      model: "gpt-6.3-astra",
      contextWindow: 200_000,
      streamFlushMs: 0,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      reducedMotion: true,
      modelSwitching: {
        loadCachedItems: () => [
          { id: "openai/gpt-6", title: "openai/gpt-6", meta: "已配置" },
          { id: "anthropic/claude", title: "anthropic/claude", meta: "已配置" },
          {
            id: "chatgpt/gpt-6.3-astra",
            title: "GPT-6.3-Astra",
            meta: "ChatGPT 订阅 · gpt-6.3-astra · 当前",
          },
        ],
        loadItems: async () => [
          { id: "openai/gpt-6", title: "openai/gpt-6", meta: "已配置" },
          { id: "anthropic/claude", title: "anthropic/claude", meta: "已配置" },
          {
            id: "chatgpt/gpt-6.3-astra",
            title: "GPT-6.3-Astra",
            meta: "ChatGPT 订阅 · gpt-6.3-astra · 当前",
          },
        ],
        switchTo: async (id) => ({ id, model: id, contextWindow: 200_000 }),
        setAsDefault: async () => "ok",
      },
      approvalBrowser: {
        countActionable: async () => ({ pendingCount: 0, uncertainCount: 0, previewItems: [] }),
        list: async () => [],
        approve: async () => {
          throw new Error("unused");
        },
        reject: async () => {
          throw new Error("unused");
        },
      },
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 120,
      rows: 30,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // 1. Capture footer pill column before opening modal; must stay identical while Ctrl+K is open
    const beforeFooter = app.screen()[app.screen().length - 2]!;
    const beforeCmdCol = beforeFooter.indexOf("⌘K 命令");
    assert.ok(beforeCmdCol > 0);

    app.press("ctrl+k");
    app.settle();
    const paletteLines = app.screen();
    const duringFooter = paletteLines[paletteLines.length - 2]!;
    assert.equal(
      duringFooter.indexOf("⌘K 命令"),
      beforeCmdCol,
      "footer action pills must stay anchored in place when a modal opens",
    );
    const paletteText = paletteLines.join("\n");
    assert.ok(paletteText.includes("常用操作"), "Command Palette should display visual groups");
    assert.ok(
      /\d+–\d+ \/ \d+/.test(paletteText),
      "Command Palette should show scroll range indicator",
    );

    app.press("escape");
    app.settle();

    // 2. /model auto-selects active model with ● marker and groups ChatGPT vs configured models
    app.type("/model");
    app.press("enter");
    app.settle();
    const modelText = app.screen().join("\n");
    assert.ok(modelText.includes("ChatGPT 订阅"));
    assert.ok(modelText.includes("已配置模型"));
    assert.ok(
      modelText.includes("❯ ● GPT-6.3-Astra"),
      "model picker must auto-focus the active model with ● indicator",
    );
    app.press("escape");
    app.settle();

    // 3. Empty /approvals renders a compact centered empty card with clickable history CTA
    app.type("/approvals");
    app.press("enter");
    await waitFor(() => app.screen().join("\n").includes("查看历史审批"));
    app.frame.redraw();
    app.settle();
    const approvalLines = app.screen();
    const boxTopRow = approvalLines.findIndex((line) => line.includes("╭─"));
    const boxBottomRow = approvalLines.findIndex((line) => line.includes("╰─"));
    assert.ok(
      boxTopRow >= 0 && boxBottomRow > boxTopRow && boxBottomRow - boxTopRow <= 16,
      "empty approvals modal should size compactly instead of stretching full screen",
    );
    assert.ok(approvalLines.join("\n").includes("查看历史审批 (h)"));

    tuiApp.dispose();
    runner.dispose();
  });
});

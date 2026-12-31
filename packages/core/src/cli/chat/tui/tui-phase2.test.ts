import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  SCHEDULE_APPROVAL_CONTINUATION_STATUSES,
  SCHEDULE_APPROVAL_DECISIONS,
  SCHEDULE_APPROVAL_EXECUTION_STATUSES,
  ThreadStore,
  type AgentSession,
  type ScheduleApprovalRecord,
  type SessionEvent,
} from "@roll-agent/runtime";
import type { ModelMessage } from "ai";
import { createTestApp } from "tui";
import type {
  ChatConnection,
  ChatConnectionSnapshot,
} from "../../../runtime-host/chatgpt-connection.ts";
import { EXECUTE_APPROVAL_OUTCOMES } from "../../../scheduler-host/execute-approval.ts";
import type { ScheduleApprovalPort } from "../approval-browser.ts";
import { CHAT_PHASES, type HistoryItem } from "../state.ts";
import { createTranscriptHistorySource } from "../transcript-history.ts";
import type { ScheduleBrowserPort } from "../schedule-browser.ts";
import { SESSION_HISTORY_GROUPS } from "../session-picker-format.ts";
import { ChatSessionRunner } from "../session-runner.ts";
import { ApprovalBrowserView } from "./browsers.ts";
import { createTuiChatApp } from "./tui-app.ts";
import type { PendingUserInput } from "./user-input-view.ts";

function waitFor(predicate: () => boolean, label = "condition", timeoutMs = 2500): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started >= timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timed out waiting for: ${label}`));
      }
    }, 10);
  });
}

function makeStubSession(
  id: string,
  overrides: Partial<Record<string, unknown>> = {},
): AgentSession {
  return {
    id,
    async *send(): AsyncIterable<SessionEvent> {
      yield { type: "message-finish", text: "ok" };
    },
    approve: () => true,
    reject: () => true,
    cancel: () => false,
    close: async () => {},
    getMessages: () => [],
    getContextWindow: () => 128_000,
    getSkillSummaries: () => [],
    ...overrides,
  } as unknown as AgentSession;
}

describe("TUI Chat App (Phase 2 panels, forms, attachments, and SQLite anchoring)", () => {
  it("handles pasted image paths, clipboard images, Backspace removal, and attachment submit", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "roll-tui-attach-"));
    const imgPath = join(tempDir, "sample.png");
    // Minimal 1x1 PNG bytes
    const pngBytes = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
      "hex",
    );
    writeFileSync(imgPath, pngBytes);

    const receivedInputs: unknown[] = [];
    const session = makeStubSession("sess-attach", {
      async *send(input: unknown): AsyncIterable<SessionEvent> {
        receivedInputs.push(input);
        yield { type: "text-delta", delta: "收到图片" };
        yield { type: "message-finish", text: "收到图片" };
      },
    });

    const runner = new ChatSessionRunner(session, {
      model: "gpt-5",
      contextWindow: 128_000,
      streamFlushMs: 0,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
      readClipboardImage: async () => ({
        kind: "image",
        data: pngBytes.toString("base64"),
        mediaType: "image/png",
      }),
    });
    const app = createTestApp({
      columns: 90,
      rows: 24,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    try {
      // 1. Bracketed paste of a real local PNG file attaches chip without mutating draft
      app.input(`\x1b[200~${imgPath}\x1b[201~`);
      app.settle();
      assert.equal(runner.getState().draft, "");
      assert.ok(app.screen().join("\n").includes("sample.png"));

      // 2. Ctrl+V reads clipboard image
      app.press("ctrl+v");
      await waitFor(() => app.screen().join("\n").includes("剪贴板图像1.png"));

      // 3. Backspace on empty draft removes the last attachment (clipboard image)
      app.press("backspace");
      app.settle();
      assert.ok(!app.screen().join("\n").includes("剪贴板图像1.png"));
      assert.ok(app.screen().join("\n").includes("sample.png"));

      // 4. Submit with caption and remaining attachment
      app.type("请看截图");
      app.press("enter");
      await waitFor(() => runner.getState().phase === CHAT_PHASES.idle && !runner.isBusy());

      assert.equal(receivedInputs.length, 1);
      const submitted = receivedInputs[0] as {
        text: string;
        attachments: Array<{ data: string; mediaType: string }>;
      };
      assert.equal(submitted.text, "请看截图");
      assert.equal(submitted.attachments.length, 1);
      assert.equal(submitted.attachments[0]?.mediaType, "image/png");
      assert.equal(submitted.attachments[0]?.data, pngBytes.toString("base64"));
    } finally {
      tuiApp.dispose();
      runner.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("drives multi-step UserInputForm validation, choice multi-select, and summary submission", async () => {
    const resolved: Array<{ requestId: string; result: unknown }> = [];
    const session = makeStubSession("sess-form", {
      async *send(): AsyncIterable<SessionEvent> {
        yield {
          type: "user-input-required",
          requestId: "req-1" as PendingUserInput["requestId"],
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          form: {
            title: "部署配置",
            controls: [
              { id: "name", type: "text", label: "服务名", required: true, minLength: 2 },
              {
                id: "replicas",
                type: "number",
                label: "副本数",
                required: true,
                integer: true,
                min: 1,
                max: 5,
              },
              { id: "canary", type: "boolean", label: "灰度发布", required: true },
              {
                id: "regions",
                type: "choice",
                label: "区域",
                multiple: true,
                required: true,
                options: [
                  { id: "cn", label: "中国" },
                  { id: "us", label: "美国" },
                ],
              },
            ],
          },
        };
        yield { type: "message-finish", text: "配置已收到" };
      },
      resolveUserInput(requestId: string, result: unknown) {
        resolved.push({ requestId, result });
        return true;
      },
      cancelUserInput: () => true,
    });

    const runner = new ChatSessionRunner(session, {
      model: "gpt-5",
      contextWindow: 128_000,
      streamFlushMs: 0,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
    });
    const app = createTestApp({
      columns: 90,
      rows: 26,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    app.type("开始部署");
    app.press("enter");
    await waitFor(() => runner.getState().phase === CHAT_PHASES.userInput);
    app.frame.redraw();
    app.settle();
    assert.ok(app.screen().join("\n").includes("部署配置"));

    // Control 1: validation failure then valid text
    app.type("a");
    app.press("enter");
    app.settle();
    assert.ok(app.screen().join("\n").includes("至少输入 2 个字符"));
    app.type("pi");
    app.press("enter");
    app.settle();

    // Control 2: number range validation then valid integer
    app.type("9");
    app.press("enter");
    app.settle();
    assert.ok(app.screen().join("\n").includes("不能大于 5"));
    app.press("backspace");
    app.type("3");
    app.press("enter");
    app.settle();

    // Control 3: boolean toggle to true (`y`) and confirm
    app.type("y");
    app.press("enter");
    app.settle();

    // Control 4: multi-select choice (space on first, down + space on second, enter)
    app.type(" ");
    app.press("down");
    app.type(" ");
    app.press("enter");
    app.settle();

    // Summary screen: submit directly (cursor defaults to "提交")
    assert.ok(app.screen().join("\n").includes("确认提交"));
    assert.ok(app.screen().join("\n").includes("api"));
    app.press("enter");

    await waitFor(() => runner.getState().phase === CHAT_PHASES.idle && !runner.isBusy());
    assert.equal(resolved.length, 1);
    assert.deepEqual(resolved[0], {
      requestId: "req-1",
      result: {
        status: "submitted",
        values: [
          { id: "name", value: "api" },
          { id: "replicas", value: 3 },
          { id: "canary", value: true },
          { id: "regions", value: ["cn", "us"] },
        ],
      },
    });

    tuiApp.dispose();
    runner.dispose();
  });

  it("supports /resume session switching with legacy project assignment and empty-session retirement", async () => {
    let closedOld = false;
    const retiredIds: string[] = [];
    const resumedCalls: Array<{ id: string; assign?: boolean | undefined }> = [];

    const oldSession = makeStubSession("sess-new-empty", {
      close: async () => {
        closedOld = true;
      },
    });
    const targetSession = makeStubSession("sess-legacy-1", {
      getMessages: (): ModelMessage[] => [{ role: "user", content: "恢复后的历史消息" }],
    });

    const runner = new ChatSessionRunner(oldSession, {
      model: "gpt-5",
      contextWindow: 128_000,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
      sessionSwitching: {
        loadItems: (_currentId, allProjects) => [
          {
            id: "sess-legacy-1",
            title: "旧版架构讨论",
            meta: "2 小时前 · 4 条消息",
            group: SESSION_HISTORY_GROUPS.legacy,
            canAssignToProject: true,
          },
          ...(allProjects
            ? [
                {
                  id: "sess-other-proj",
                  title: "其他项目会话",
                  meta: "1 天前 · 2 条消息",
                  group: SESSION_HISTORY_GROUPS.other,
                },
              ]
            : []),
        ],
        resume: async (id, assign) => {
          resumedCalls.push({ id, assign });
          return targetSession;
        },
        onRetired: (id) => {
          retiredIds.push(id);
        },
      },
    });
    const app = createTestApp({
      columns: 90,
      rows: 24,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    app.type("/resume");
    app.press("enter");
    app.settle();
    assert.ok(app.screen().join("\n").includes("旧版架构讨论"));

    // Toggle allProjects with Ctrl+P
    app.press("ctrl+p");
    app.settle();
    assert.ok(app.screen().join("\n").includes("其他项目会话"));

    // Filter to the legacy session and press Enter -> opens assign confirmation
    app.type("架构");
    app.press("enter");
    app.settle();
    assert.ok(app.screen().join("\n").includes("恢复并归入当前项目"));

    // Pick second choice ("恢复并归入当前项目") and confirm
    app.press("down");
    app.press("enter");
    await waitFor(() => runner.getSession().id === "sess-legacy-1" && retiredIds.length === 1);
    app.frame.redraw();
    app.settle();

    assert.equal(closedOld, true);
    assert.deepEqual(retiredIds, ["sess-new-empty"]);
    assert.deepEqual(resumedCalls, [{ id: "sess-legacy-1", assign: true }]);
    assert.ok(app.screen().join("\n").includes("恢复后的历史消息"));

    tuiApp.dispose();
    runner.dispose();
  });

  it("supports 3-stage /model switching (choose -> chooseEffort -> setAsDefault)", async () => {
    const switchCalls: Array<{ input: string; effort?: string | undefined }> = [];
    const defaultCalls: string[] = [];

    const session = makeStubSession("sess-model");
    const runner = new ChatSessionRunner(session, {
      model: "gpt-4o",
      contextWindow: 128_000,
      initialThinkingLevel: "off",
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
      modelSwitching: {
        loadItems: async () => [
          { id: "openai/gpt-5", title: "openai/gpt-5", meta: "ctx 400k" },
          { id: "anthropic/claude-4", title: "anthropic/claude-4", meta: "ctx 200k" },
        ],
        getThinkingLevels: async () => ["medium", "high"],
        switchTo: async (input, effort) => {
          switchCalls.push({ input, effort });
          return {
            id: input,
            model: "gpt-5",
            contextWindow: 400_000,
            contextWindowSource: "catalog",
            ...(effort === undefined ? {} : { thinkingLevel: effort }),
          };
        },
        setAsDefault: async (id) => {
          defaultCalls.push(id);
          return `已将默认 LLM 设为 ${id}`;
        },
      },
    });
    const app = createTestApp({
      columns: 90,
      rows: 24,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    app.type("/model");
    app.press("enter");
    await waitFor(() => app.screen().join("\n").includes("openai/gpt-5"));

    // Stage 1: select openai/gpt-5 -> triggers Stage 2 (chooseEffort because "off" not supported)
    app.press("enter");
    await waitFor(() => app.screen().join("\n").includes("请选择推理档位"));

    // Stage 2: pick "high" (second option)
    app.press("down");
    app.press("enter");
    await waitFor(() => app.screen().join("\n").includes("是否设为默认"));

    // Stage 3: pick "同时设为默认 LLM" (second option)
    app.press("down");
    app.press("enter");
    await waitFor(() => defaultCalls.length === 1);
    app.frame.redraw();
    app.settle();

    assert.deepEqual(switchCalls, [{ input: "openai/gpt-5", effort: "high" }]);
    assert.deepEqual(defaultCalls, ["openai/gpt-5"]);
    assert.equal(runner.getState().status.model, "gpt-5");
    assert.equal(runner.getState().status.thinkingLevel, "high");
    assert.ok(app.screen().join("\n").includes("已将默认 LLM 设为 openai/gpt-5"));

    tuiApp.dispose();
    runner.dispose();
  });

  function pendingApproval(): ScheduleApprovalRecord {
    const nowMs = Date.now();
    return {
      id: "apr-1",
      scheduleId: "sch-1",
      scheduleName: "每日巡检",
      invocationId: "inv-1",
      attempt: 1,
      actionIndex: 0,
      threadId: "thr-1",
      threadsDir: "/tmp/threads",
      cwd: "/tmp/proj",
      agentName: "roll",
      toolName: "bash",
      summary: "清理临时缓存",
      reason: "需要人工确认",
      inputJson: '{"command":"rm -rf cache"}',
      inputHash: "hash-1",
      replayable: true,
      nonReplayableReason: undefined,
      decision: SCHEDULE_APPROVAL_DECISIONS.pending,
      decidedAtMs: undefined,
      decisionNote: undefined,
      executionStatus: SCHEDULE_APPROVAL_EXECUTION_STATUSES.notStarted,
      executor: undefined,
      executionStartedAtMs: undefined,
      executionFinishedAtMs: undefined,
      executionExitCode: undefined,
      executionOutputExcerpt: undefined,
      executionError: undefined,
      continuationStatus: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.notStarted,
      continuationThreadId: undefined,
      continuationOutputExcerpt: undefined,
      continuationError: undefined,
      notifiedAtMs: undefined,
      createdAtMs: nowMs - 5_000,
      expiresAtMs: nowMs + 60_000,
      updatedAtMs: nowMs - 5_000,
    };
  }

  for (const [key, label, expected] of [
    ["Y", "放行并续跑", ["approve", "apr-1", undefined]],
    ["P", "放行并永久允许", ["approve", "apr-1", { rememberForSchedule: true }]],
    ["X", "仅执行不续跑", ["approve", "apr-1", { skipContinuation: true }]],
    ["N", "拒绝", ["reject", "apr-1"]],
  ] as const) {
    it(`/approvals ${key} waits for Enter and Esc cancels without leaving the detail`, async (t) => {
      const item = {
        ...pendingApproval(),
        agentName: "monitor",
        toolName: "status",
        summary: "查询运行状态",
        inputJson: "{}",
        replayable: key !== "N",
      };
      const calls: unknown[] = [];
      const browser = new ApprovalBrowserView(
        {
          countActionable: async () => ({
            pendingCount: 1,
            uncertainCount: 0,
            previewItems: [item],
          }),
          list: async () => [item],
          approve: async (id, options) => {
            calls.push(["approve", id, options]);
            return { outcome: EXECUTE_APPROVAL_OUTCOMES.notFound, approvalId: id };
          },
          reject: async (id) => {
            calls.push(["reject", id]);
            return { outcome: "rejected", record: item };
          },
        },
        { onClose: () => {}, onRedraw: () => {}, onCopy: () => {} },
      );
      t.after(() => browser.dispose());
      await waitFor(() => !browser.controller.getSnapshot().busy);
      const app = createTestApp({
        columns: 100,
        view: (frame) => browser.render(frame, frame.rect),
        keys: (input) => browser.handleKey(input),
      });
      app.press("enter");
      if (!item.replayable) {
        app.type("ypx");
        app.press("enter");
        assert.deepEqual(calls, []);
      }
      app.type(key);
      assert.deepEqual(calls, []);
      assert.ok(app.screen().join("\n").includes(`确认${label}`));
      app.press("escape");
      app.press("enter");
      assert.deepEqual(calls, []);
      assert.ok(app.screen().join("\n").includes("审批详情"));
      app.type(key.toLowerCase());
      app.press("enter");
      assert.deepEqual(calls, [expected]);
    });
  }

  it("supports /approvals startup badge + fullscreen approve flow and /schedule continueRun", async () => {
    let pendingRecord = pendingApproval();

    const approvalPort: ScheduleApprovalPort = {
      countActionable: async () =>
        pendingRecord.decision === SCHEDULE_APPROVAL_DECISIONS.pending
          ? { pendingCount: 1, uncertainCount: 0, previewItems: [pendingRecord] }
          : { pendingCount: 0, uncertainCount: 0, previewItems: [] },
      list: async () => [pendingRecord],
      approve: async () => {
        pendingRecord = {
          ...pendingRecord,
          decision: SCHEDULE_APPROVAL_DECISIONS.approved,
          executionStatus: SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded,
          continuationStatus: SCHEDULE_APPROVAL_CONTINUATION_STATUSES.completed,
        };
        return { outcome: EXECUTE_APPROVAL_OUTCOMES.completed, approval: pendingRecord };
      },
      reject: async () => ({ outcome: "rejected", record: pendingRecord }),
    };

    const continuedSession = makeStubSession("sess-from-schedule", {
      getMessages: (): ModelMessage[] => [{ role: "assistant", content: "来自定时任务的派生会话" }],
    });
    const schedulePort: ScheduleBrowserPort = {
      listTasks: async () => [
        { id: "sch-1", name: "每日巡检", trigger: "每天 09:00", status: "active", removed: false },
      ],
      listRuns: async () => ({
        items: [
          {
            id: "inv-1",
            scheduledAt: "2026-12-30 09:00",
            mode: "scheduled",
            status: "completed",
            excerpt: "巡检正常",
            attempts: [1],
          },
        ],
      }),
      inspect: async () => ({
        invocationId: "inv-1",
        taskName: "每日巡检",
        attempt: 1,
        attempts: [1],
        cwd: "/tmp/proj",
        mode: "scheduled",
        status: "completed",
        summary: "全部健康",
        sessionId: "run-sess-1",
        canContinue: true,
      }),
      readTranscript: async () => ({ text: "用户：执行巡检\n助手：全部健康" }),
      continueRun: async () => continuedSession,
    };

    const session = makeStubSession("sess-browsers");
    const runner = new ChatSessionRunner(session, {
      model: "gpt-5",
      contextWindow: 128_000,
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
      approvalBrowser: approvalPort,
      scheduleBrowser: schedulePort,
    });
    const app = createTestApp({
      columns: 92,
      rows: 24,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // 1. Startup badge & notice appear automatically
    await waitFor(() => app.screen().join("\n").includes("1 待确认"), "startup approval badge");
    assert.ok(app.screen().join("\n").includes("输入 /approvals 立即处理"));

    // 2. A destructive command may be approved once but cannot be remembered.
    app.type("/approvals");
    app.press("enter");
    await waitFor(() => app.screen().join("\n").includes("每日巡检"), "approvals list");
    app.press("enter");
    app.settle();
    assert.ok(app.screen().join("\n").includes("清理临时缓存"));
    assert.ok(!app.screen().join("\n").includes("永久允许"));
    app.input("y\r");
    assert.equal(pendingRecord.decision, SCHEDULE_APPROVAL_DECISIONS.pending);
    assert.equal(app.find("确认放行"), null);
    app.type("p");
    app.press("enter");
    assert.equal(pendingRecord.decision, SCHEDULE_APPROVAL_DECISIONS.pending);
    app.type("y");
    assert.equal(pendingRecord.decision, SCHEDULE_APPROVAL_DECISIONS.pending);
    app.press("enter");
    await waitFor(
      () => app.screen().join("\n").includes("操作已确定性执行成功"),
      "approval execute feedback",
    );
    app.press("escape");
    app.settle();
    app.press("escape");
    app.settle();
    assert.ok(!app.screen().join("\n").includes("1 待确认"));

    // 3. Open /schedule -> task -> run -> detail -> press 'c' to continue session
    app.type("/schedule");
    app.press("enter");
    await waitFor(
      () =>
        app.screen().join("\n").includes("定时任务列表 (1)") &&
        app.screen().join("\n").includes("每日巡检"),
      "schedule task list",
    );
    app.press("enter");
    await waitFor(() => app.screen().join("\n").includes("巡检正常"), "schedule run list");
    app.press("enter");
    await waitFor(() => app.screen().join("\n").includes("全部健康"), "schedule run detail");
    app.type("c");
    await waitFor(
      () => runner.getSession().id === "sess-from-schedule",
      "schedule continueRun session",
    );
    app.frame.redraw();
    app.settle();
    assert.ok(app.screen().join("\n").includes("来自定时任务的派生会话"));

    tuiApp.dispose();
    runner.dispose();
  });

  it("supports /share, /view, ? shortcuts panel without Ctrl+T, and ConnectionNotice", async () => {
    const sharedPayloads: unknown[] = [];
    const failedSnap: ChatConnectionSnapshot = {
      state: "failed",
      message: "ChatGPT 订阅连接中断，请输入 /reconnect 重试",
      reportedInTurn: false,
    };
    const connection: ChatConnection = {
      start: () => {},
      retry: async () => {},
      getSnapshot: () => failedSnap,
      subscribe: () => () => {},
    };

    const session = makeStubSession("sess-misc");
    const runner = new ChatSessionRunner(session, {
      model: "gpt-5",
      contextWindow: 128_000,
      initialHistory: [
        { kind: "user", id: "u1", text: "你好" },
        { kind: "assistant", id: "a1", text: "你好世界" },
      ],
    });
    runner.start();

    const host: { app?: ReturnType<typeof createTestApp> } = {};
    const tuiApp = createTuiChatApp({
      runner,
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        host.app?.frame.redraw();
        host.app?.settle();
      },
      connection,
      viewConversation: (id) => `只读回放(${id || "current"})`,
      sharePreview: async (payload) => {
        sharedPayloads.push(payload);
      },
    });
    const app = createTestApp({
      columns: 90,
      rows: 24,
      mouse: true,
      view: tuiApp.view,
      keys: tuiApp.keys,
    });
    host.app = app;

    // ConnectionNotice rendered cleanly
    assert.ok(app.screen().join("\n").includes("ChatGPT 订阅连接中断"));

    // `?` on empty input toggles ShortcutsPanel without putting `?` into draft, and omits Ctrl+T
    app.type("?");
    app.settle();
    const withShortcuts = app.screen().join("\n");
    assert.equal(runner.getState().draft, "");
    assert.ok(withShortcuts.includes("直接拖选复制文本"));
    assert.ok(!withShortcuts.includes("Ctrl+T"), "must never reintroduce legacy Ctrl+T workaround");
    app.press("escape");
    app.settle();

    // /view
    app.type("/view demo-42");
    app.press("enter");
    app.settle();
    assert.ok(app.screen().join("\n").includes("只读回放(demo-42)"));

    // /share
    app.type("/share");
    app.press("enter");
    await waitFor(() => sharedPayloads.length === 1);
    app.frame.redraw();
    app.settle();
    assert.ok(app.screen().join("\n").includes("已在本机浏览器打开分享工作台"));

    tuiApp.dispose();
    runner.dispose();
  });

  it("loads older SQLite pages on top scroll with stable anchor and handles 2500-item resize smoothly", async () => {
    // Part A: Real SQLite ThreadStore top-scroll pagination & anchor stability
    const dir = mkdtempSync(join(tmpdir(), "roll-tui-sqlite-"));
    const store = new ThreadStore(dir);
    try {
      const threadId = store.createThread();
      const messages: ModelMessage[] = Array.from({ length: 120 }, (_, idx) => ({
        role: idx % 2 === 0 ? "user" : "assistant",
        content: `sqlite-msg-${String(idx).padStart(3, "0")}`,
      }));
      store.appendMessages(threadId, messages);
      const historySource = createTranscriptHistorySource(store);
      const session = makeStubSession(threadId);
      const runner = new ChatSessionRunner(session, {
        model: "gpt-5",
        contextWindow: 128_000,
      });
      runner.start();

      const host: { app?: ReturnType<typeof createTestApp> } = {};
      const tuiApp = createTuiChatApp({
        runner,
        onUserSubmit: () => {},
        onExit: () => {},
        onRedraw: () => {
          host.app?.frame.redraw();
          host.app?.settle();
        },
        historySource,
      });
      const app = createTestApp({
        columns: 80,
        rows: 22,
        mouse: true,
        view: tuiApp.view,
        keys: tuiApp.keys,
      });
      host.app = app;

      // Initially stuck to end showing msg-119
      assert.ok(app.screen().join("\n").includes("sqlite-msg-119"));
      assert.ok(!app.screen().join("\n").includes("sqlite-msg-060"));

      // Scroll all the way to the top of the first 50-item page to trigger SQLite loadOlderHistory
      for (let i = 0; i < 40; i += 1) {
        app.wheel(10, 5, "up");
      }
      app.settle();

      // Wait for async page prepend, then scroll slightly up to see newly prepended older messages
      await waitFor(() => {
        app.wheel(10, 5, "up");
        app.settle();
        const text = app.screen().join("\n");
        return text.includes("sqlite-msg-069") || text.includes("sqlite-msg-068");
      });

      const anchoredScreen = app.screen().join("\n");
      assert.ok(
        !anchoredScreen.includes("sqlite-msg-119"),
        "prepending older SQLite page must not jump viewport back to bottom",
      );

      tuiApp.dispose();
      runner.dispose();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }

    // Part B: 2,500-item history render + column width resize benchmark
    const largeHistory: HistoryItem[] = Array.from({ length: 2500 }, (_, idx) => {
      if (idx % 5 === 0) {
        return {
          kind: "user",
          id: `bulk-${String(idx)}`,
          text: `第 ${String(idx)} 轮问题：请核对模块 ${String(idx % 17)} 的状态`,
        };
      }
      if (idx % 5 === 1) {
        return {
          kind: "tool",
          id: `bulk-${String(idx)}`,
          name: "roll.bash",
          args: `{"command":"check-status --id ${String(idx)}"}`,
          ok: true,
        };
      }
      return {
        kind: "assistant",
        id: `bulk-${String(idx)}`,
        text: `第 **${String(idx)}** 条回复：状态正常，延迟 \`${String(idx % 40)}ms\`。`,
      };
    });

    const bulkSession = makeStubSession("sess-bulk");
    const bulkRunner = new ChatSessionRunner(bulkSession, {
      model: "gpt-5",
      contextWindow: 128_000,
      initialHistory: largeHistory,
    });
    bulkRunner.start();

    const bulkHost: { app?: ReturnType<typeof createTestApp> } = {};
    const bulkApp = createTuiChatApp({
      runner: bulkRunner,
      onUserSubmit: () => {},
      onExit: () => {},
      onRedraw: () => {
        bulkHost.app?.frame.redraw();
        bulkHost.app?.settle();
      },
    });

    const t0 = performance.now();
    const app = createTestApp({
      columns: 120,
      rows: 36,
      mouse: true,
      view: bulkApp.view,
      keys: bulkApp.keys,
    });
    bulkHost.app = app;
    const initialMs = performance.now() - t0;

    const tScroll = performance.now();
    app.wheel(10, 10, "up");
    app.wheel(10, 10, "up");
    app.settle();
    const scrollMs = performance.now() - tScroll;

    const tResize = performance.now();
    app.resize(80, 36);
    app.settle();
    const resizeMs = performance.now() - tResize;

    const resizedScreen = app.screen().join("\n");
    assert.ok(
      resizedScreen.includes("249") || resizedScreen.includes("248"),
      "resized 2500-item transcript must stay anchored near the scrolled tail",
    );
    // Guard against catastrophic regression while recording actual timings.
    assert.ok(initialMs < 5000, `2500-item initial layout took ${initialMs.toFixed(1)}ms`);
    assert.ok(scrollMs < 200, `2500-item wheel scroll took ${scrollMs.toFixed(1)}ms`);
    assert.ok(resizeMs < 5000, `2500-item width resize took ${resizeMs.toFixed(1)}ms`);

    bulkApp.dispose();
    bulkRunner.dispose();
  });
});

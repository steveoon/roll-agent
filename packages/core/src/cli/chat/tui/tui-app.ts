import { randomUUID } from "node:crypto";
import type { AgentSession } from "@roll-agent/runtime";
import type { ThinkingLevel } from "../../../llm/providers.ts";
import { isThinkingLevel, legacyThinkingLevels } from "../../../llm/thinking-levels.ts";
import type {
  ChatConnection,
  ChatConnectionSnapshot,
} from "../../../runtime-host/chatgpt-connection.ts";
import { GLYPHS } from "../../utils/glyphs.ts";
import { formatStartupApprovalNotice, type ScheduleApprovalPort } from "../approval-browser.ts";
import { buildBannerLines, type BannerInfo } from "../banner.ts";
import { diffDisplayNotice, resolveDiffDisplayToggle } from "../diff-display.ts";
import { runFastModeCommand, type ChatFastModeControl } from "../fast-mode.ts";
import type {
  ChatModelSwitching,
  ChatModelSwitchResult,
  ChatSessionSwitching,
} from "../repl-types.ts";
import { chatRounds, copyTextToClipboard, lastRoundCopyText } from "../clipboard-copy.ts";
import { readClipboardImage, type ClipboardImageResult } from "../clipboard-image.ts";
import {
  buildSkillListLines,
  filterSlashEntries,
  isSlashCommandShaped,
  isSlashCommandToken,
  parseSkillInvocation,
  SLASH_COMMANDS,
  type SlashEntry,
} from "../commands.ts";
import { messagesToHistory } from "../history-from-messages.ts";
import { appendInputHistory } from "../input-history.ts";
import { DEFAULT_CHOICE_ITEMS } from "../model-picker-format.ts";
import {
  attachmentExists,
  formatAttachmentSize,
  loadPendingAttachment,
  MAX_ATTACHMENT_BYTES,
  parsePastedImagePaths,
  type PendingChatAttachment,
} from "../paste-attachments.ts";
import { openSharePreview, type ShareSessionPayload } from "../share.ts";
import { CHAT_PHASES, type ConfirmDecision, type HistoryItem } from "../state.ts";
import { cycleThinking } from "../thinking.ts";
import type { TranscriptHistoryReader, TranscriptHistorySource } from "../transcript-history.ts";
import { resolveTurnActivity, type TurnActivity } from "../turn-activity.ts";
import type { ScheduleBrowserPort } from "../schedule-browser.ts";
import type { SessionPickerItem } from "../session-picker-format.ts";
import type { ChatSessionRunner } from "../session-runner.ts";
import type { TerminalAgentStatus } from "../terminal-agent-status.ts";
import { ApprovalBrowserView, ScheduleBrowserView } from "./browsers.ts";
import { ConfirmDialog } from "./confirm-dialog.ts";
import {
  definePrimitive,
  drawBox,
  paint,
  ScrollArea,
  split,
  text,
  Textarea,
  truncate,
  widthOf,
  type Frame,
  type Key,
  type Rect,
} from "./lib.ts";
import {
  formatContextWindowNotice,
  MODEL_PICKER_STAGES,
  renderModelPicker,
  renderSessionPicker,
  type ModelPickerState,
  type SessionPickerRenderResult,
  type SessionPickerState,
} from "./pickers.ts";
import {
  drawConnectionNotice,
  drawIdleStatusBar,
  drawShortcutsPanel,
  drawTurnActivityBar,
  shortcutsPanelHeight,
  SPINNER_FRAMES,
  SPINNER_INTERVAL_MS,
  type PendingApprovalBadge,
} from "./status-bar.ts";
import { TextSelectionOverlay } from "./text-selection.ts";
import { TranscriptView } from "./transcript-view.ts";
import { UserInputFormSession } from "./user-input-view.ts";

export const TUI_HINTS = "Enter 发送 · Shift+Enter 换行 · 拖选即复制 · /help 命令 · ? 快捷键";

export interface TuiChatAppOptions {
  readonly runner: ChatSessionRunner;
  readonly onUserSubmit: (text: string) => void;
  readonly onExit: () => void;
  readonly onRedraw: () => void;
  readonly historySource?: TranscriptHistorySource;
  readonly banner?: BannerInfo;
  readonly fastMode?: ChatFastModeControl;
  readonly connection?: ChatConnection;
  readonly terminalAgentStatus?: TerminalAgentStatus;
  readonly getStatus?: () => string;
  readonly viewConversation?: (threadId: string) => string;
  readonly getProvider?: () => string;
  readonly getThinkingLevels?: () => readonly ThinkingLevel[];
  readonly sessionSwitching?: ChatSessionSwitching;
  readonly modelSwitching?: ChatModelSwitching;
  readonly scheduleBrowser?: ScheduleBrowserPort;
  readonly approvalBrowser?: ScheduleApprovalPort;
  readonly resolveAutoApprove?: (session: AgentSession) => boolean;
  readonly copyToClipboard?: (text: string) => Promise<boolean>;
  readonly sharePreview?: (payload: ShareSessionPayload) => Promise<void>;
  readonly readClipboardImage?: () => Promise<ClipboardImageResult>;
}

interface PagedHistoryState {
  reader: TranscriptHistoryReader | undefined;
  items: readonly HistoryItem[];
  rowsBeforePrepend?: number;
  beforeSequence: number | undefined;
  hasMore: boolean;
  loading: boolean;
  error: string | undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function initPagedHistory(
  threadId: string,
  source: TranscriptHistorySource | undefined,
): PagedHistoryState {
  if (source === undefined) {
    return {
      reader: undefined,
      items: [],
      beforeSequence: undefined,
      hasMore: false,
      loading: false,
      error: undefined,
    };
  }
  try {
    const reader = source(threadId);
    const page = reader.read();
    return {
      reader,
      items: page.items,
      beforeSequence: page.nextBeforeSequence,
      hasMore: page.nextBeforeSequence !== undefined,
      loading: false,
      error: undefined,
    };
  } catch (error) {
    return {
      reader: undefined,
      items: [],
      beforeSequence: undefined,
      hasMore: false,
      loading: false,
      error: errorText(error),
    };
  }
}

function formatPagedHistoryNotice(paged: PagedHistoryState): string | undefined {
  if (paged.loading) return "正在加载更早记录…";
  if (paged.error !== undefined) {
    return `历史加载失败：${paged.error}${paged.hasMore ? " · 向上滚动重试" : ""}`;
  }
  if (paged.hasMore) return "↑ 还有更早记录，向上滚动加载";
  if (paged.reader?.legacy) return "已到现存历史开头（旧版迁移，可能缺少更早记录）";
  if (paged.items.length > 0) return "已到历史开头";
  return undefined;
}

function defaultClipboardFallback(content: string): Promise<boolean> {
  if (process.platform !== "darwin") {
    return Promise.resolve(false);
  }
  // OSC 52 is already sent by `frame.copy()`; invoke local pbcopy as an extra macOS safeguard.
  return copyTextToClipboard(content, { write: () => true });
}

export function createTuiChatApp(options: TuiChatAppOptions): {
  readonly view: (frame: Frame) => void;
  readonly keys: (key: Key, frame: Frame) => boolean;
  readonly dispose: () => void;
} {
  const { runner, onRedraw } = options;
  const transcriptView = new TranscriptView();
  let pagedHistory = initPagedHistory(runner.getSession().id, options.historySource);
  const pageRows = (): number =>
    transcriptView.rowsThrough(pagedHistory.items.length + (options.banner ? 1 : 0));
  const copyFallback = options.copyToClipboard ?? defaultClipboardFallback;
  const readClipboard = options.readClipboardImage ?? readClipboardImage;
  const sharePreviewFn = options.sharePreview ?? openSharePreview;

  const initialSeedHistory = options.historySource ? pagedHistory.items : runner.getState().history;
  let inputHistory: readonly string[] = initialSeedHistory.reduce<readonly string[]>(
    (acc, item) => (item.kind === "user" ? appendInputHistory(acc, item.text) : acc),
    [],
  );
  let historyCursor: number | undefined;
  let slashHighlight = 0;
  let shortcutsOpen = false;
  let tipMessage = "";
  let tipTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTickTimer: ReturnType<typeof setInterval> | undefined;
  let activityTimer: ReturnType<typeof setInterval> | undefined;
  let spinnerFrame = 0;
  let turnStartedAt: number | undefined;
  let phaseTiming: { readonly key: string; readonly startedAt: number } | undefined;
  let connectionSnapshot: ChatConnectionSnapshot | undefined = options.connection?.getSnapshot();

  // Attachments & clipboard image state
  let attachments: readonly PendingChatAttachment[] = [];
  let clipboardPending = false;
  let clipboardCounter = 0;
  let attachmentEpoch = 0;

  // Phase 2 overlays & browsers
  let userInputSession: UserInputFormSession | null = null;
  let confirmDialog: ConfirmDialog | undefined;
  let sessionPicker: SessionPickerState | undefined;
  let lastSessionPickerRender: SessionPickerRenderResult | null = null;
  let modelPicker: ModelPickerState | undefined;
  let lastModelPickerRender: SessionPickerRenderResult | null = null;
  let modelPickerRequest = 0;
  let approvalBrowserView: ApprovalBrowserView | null = null;
  let scheduleBrowserView: ScheduleBrowserView | null = null;
  let approvalBadge: PendingApprovalBadge = { pendingCount: 0, uncertainCount: 0 };
  let startupApprovalShown = false;
  let approvalCountRequest = 0;
  let disposed = false;

  let combinedHistoryCache: {
    readonly bannerWidth: number;
    readonly pagedItems: readonly HistoryItem[];
    readonly liveHistory: readonly HistoryItem[];
    readonly merged: readonly HistoryItem[];
  } | null = null;

  let lastTextareaApi: { setValue: (value: string) => void } | null = null;
  let lastScrollAreaApi: {
    scroll: (key: Key) => boolean;
    scrollToEnd: () => boolean;
    offset: () => number;
    isAtStart: () => boolean;
    isAtEnd: () => boolean;
  } | null = null;
  let lastSelectionClear: (() => void) | null = null;

  const setTip = (message: string, durationMs = 2500): void => {
    tipMessage = message;
    if (tipTimer !== undefined) {
      clearTimeout(tipTimer);
    }
    if (message.length > 0 && durationMs > 0) {
      tipTimer = setTimeout(() => {
        tipTimer = undefined;
        tipMessage = "";
        onRedraw();
      }, durationMs);
    }
    onRedraw();
  };

  const pushNotice = (message: string, tone: "info" | "warning" = "warning"): void => {
    runner.commitHistory({ kind: "notice", id: randomUUID(), text: message, tone });
  };

  const syncActivityTiming = (activity: TurnActivity | undefined): void => {
    const now = Date.now();
    if (activity === undefined) {
      turnStartedAt = undefined;
      phaseTiming = undefined;
    } else {
      turnStartedAt ??= now;
      if (phaseTiming === undefined || phaseTiming.key !== activity.key) {
        phaseTiming = { key: activity.key, startedAt: now };
      }
    }

    const needsAnimation =
      activity?.animated === true || connectionSnapshot?.state === "connecting";
    if (needsAnimation && activityTimer === undefined) {
      activityTimer = setInterval(() => {
        spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length;
        onRedraw();
      }, SPINNER_INTERVAL_MS);
    } else if (!needsAnimation && activityTimer !== undefined) {
      clearInterval(activityTimer);
      activityTimer = undefined;
    }
  };

  const syncUserInputSession = (): void => {
    const state = runner.getState();
    if (state.phase === CHAT_PHASES.userInput && state.pendingUserInput !== undefined) {
      if (userInputSession?.request.requestId !== state.pendingUserInput.requestId) {
        const req = state.pendingUserInput;
        userInputSession = new UserInputFormSession(
          req,
          (result) => {
            runner.resolveUserInput(req.requestId, result);
          },
          onRedraw,
        );
      }
    } else if (userInputSession !== null) {
      userInputSession = null;
    }
  };

  const syncDeadlineTick = (): void => {
    const state = runner.getState();
    const hasDeadline =
      (state.phase === CHAT_PHASES.confirm && runner.getConfirmDeadlineMs() !== undefined) ||
      (state.phase === CHAT_PHASES.userInput && state.pendingUserInput !== undefined);
    if (hasDeadline && deadlineTickTimer === undefined) {
      deadlineTickTimer = setInterval(() => {
        onRedraw();
      }, 1000);
    } else if (!hasDeadline && deadlineTickTimer !== undefined) {
      clearInterval(deadlineTickTimer);
      deadlineTickTimer = undefined;
    }
  };

  const refreshApprovalsCount = (announceStartup = false): void => {
    const port = options.approvalBrowser;
    if (port === undefined) return;
    const reqId = ++approvalCountRequest;
    port
      .countActionable()
      .then((summary) => {
        if (disposed || reqId !== approvalCountRequest) return;
        approvalBadge = {
          pendingCount: summary.pendingCount,
          uncertainCount: summary.uncertainCount,
        };
        if (announceStartup && !startupApprovalShown) {
          startupApprovalShown = true;
          const startupNotice = formatStartupApprovalNotice(summary);
          if (startupNotice !== undefined) {
            pushNotice(startupNotice, "warning");
          }
        }
        onRedraw();
      })
      .catch(() => {
        /* Best-effort status badge & startup notice: never interrupt chat. */
      });
  };

  const unsubRunner = runner.subscribe(() => {
    const state = runner.getState();
    if (state.draft.length > 0 || state.phase !== CHAT_PHASES.idle) {
      shortcutsOpen = false;
    }
    syncUserInputSession();
    syncDeadlineTick();
    syncActivityTiming(resolveTurnActivity(state));
    onRedraw();
  });

  const unsubConnection = options.connection?.subscribe(() => {
    connectionSnapshot = options.connection?.getSnapshot();
    const current = runner.getState().status.model;
    const nextWindow = runner.getSession().getContextWindow?.();
    if (nextWindow !== runner.getState().status.contextWindow) {
      runner.setModel(current, nextWindow);
    }
    syncActivityTiming(resolveTurnActivity(runner.getState()));
    onRedraw();
  });
  options.connection?.start();
  syncUserInputSession();
  syncDeadlineTick();
  syncActivityTiming(resolveTurnActivity(runner.getState()));
  refreshApprovalsCount(true);
  options.terminalAgentStatus?.ready();

  const loadOlderHistory = (): void => {
    if (pagedHistory.loading || !pagedHistory.hasMore || pagedHistory.reader === undefined) {
      return;
    }
    pagedHistory.loading = true;
    pagedHistory.error = undefined;
    onRedraw();
    const reader = pagedHistory.reader;
    const before = pagedHistory.beforeSequence;
    Promise.resolve()
      .then(() => reader.read(before))
      .then(
        (page) => {
          if (pagedHistory.reader !== reader) return;
          const existing = new Set(pagedHistory.items.map((item) => item.id));
          pagedHistory.rowsBeforePrepend = pageRows();
          pagedHistory.items = [
            ...page.items.filter((item) => !existing.has(item.id)),
            ...pagedHistory.items,
          ];
          pagedHistory.beforeSequence = page.nextBeforeSequence;
          pagedHistory.hasMore = page.nextBeforeSequence !== undefined;
          pagedHistory.loading = false;
          onRedraw();
        },
        (error: unknown) => {
          if (pagedHistory.reader !== reader) return;
          pagedHistory.loading = false;
          pagedHistory.error = errorText(error);
          onRedraw();
        },
      );
  };

  const mergedHistory = (width: number): readonly HistoryItem[] => {
    const liveHistory = runner.getState().history;
    if (
      combinedHistoryCache !== null &&
      combinedHistoryCache.bannerWidth === width &&
      combinedHistoryCache.pagedItems === pagedHistory.items &&
      combinedHistoryCache.liveHistory === liveHistory
    ) {
      return combinedHistoryCache.merged;
    }
    const items: HistoryItem[] = [];
    if (options.banner !== undefined) {
      items.push({
        kind: "banner",
        id: "tui-banner",
        lines: buildBannerLines(options.banner, width, { hints: TUI_HINTS }),
      });
    }
    const seenIds = new Set<string>();
    for (const item of pagedHistory.items) {
      seenIds.add(item.id);
      items.push(item);
    }
    for (const item of liveHistory) {
      if (!seenIds.has(item.id)) {
        items.push(item);
      }
    }
    combinedHistoryCache = {
      bannerWidth: width,
      pagedItems: pagedHistory.items,
      liveHistory,
      merged: items,
    };
    return items;
  };

  const adoptSession = (nextSession: AgentSession): void => {
    const previous = runner.getSession();
    if (previous === nextSession) {
      return;
    }
    options.terminalAgentStatus?.resetSession();
    const nextAutoApprove =
      options.resolveAutoApprove === undefined
        ? runner.getState().status.autoApprove
        : options.resolveAutoApprove(nextSession);
    lastScrollAreaApi?.scrollToEnd();
    pagedHistory = initPagedHistory(nextSession.id, options.historySource);
    const priorHistory =
      options.historySource === undefined
        ? messagesToHistory(nextSession.getMessages())
        : undefined;
    const seed = options.historySource ? pagedHistory.items : (priorHistory ?? []);
    inputHistory = seed.reduce<readonly string[]>(
      (acc, item) => (item.kind === "user" ? appendInputHistory(acc, item.text) : acc),
      [],
    );
    historyCursor = undefined;
    attachments = [];
    attachmentEpoch += 1;
    combinedHistoryCache = null;

    const currentStatus = runner.getState().status;
    runner.replaceSession(nextSession, currentStatus.model, nextSession.getContextWindow?.(), {
      autoApprove: nextAutoApprove,
      ...(priorHistory === undefined ? {} : { history: priorHistory }),
    });
    options.terminalAgentStatus?.ready();

    previous
      .close()
      .then(() => options.sessionSwitching?.onRetired(previous.id))
      .catch(() => undefined);
    onRedraw();
  };

  const resolveThinkingLevels = (): readonly ThinkingLevel[] =>
    options.getThinkingLevels?.() ?? legacyThinkingLevels;

  const isLocalThinking = (): boolean => options.getProvider?.() === "lmstudio";

  const pushLocalThinkingNotice = (): void => {
    pushNotice(
      "推理强度跟随 LM Studio。在 LM Studio 设置 Thinking 和 Reasoning Budget；/show-think on 仅展开已返回的思考文本。",
      "info",
    );
  };

  const toggleAutoMode = (): void => {
    runner.toggleAutoMode();
    setTip(`自动批准工具：${runner.getState().status.autoApprove ? "开启" : "关闭"}`);
  };

  const handleCopyLastRound = (frame?: Frame): void => {
    const content = lastRoundCopyText(mergedHistory(80));
    if (!content) {
      setTip("暂无可复制的对话内容");
      return;
    }
    frame?.copy(content);
    copyFallback(content).catch(() => false);
    setTip(`已复制本轮对话（${String(content.length)} 字）`);
  };

  const handleFastModeToggle = (arg?: string): void => {
    runFastModeCommand(arg ?? "", options.fastMode)
      .then((notice) => {
        if (notice !== undefined) {
          pushNotice(notice.text, notice.tone);
        }
      })
      .catch((error: unknown) => {
        pushNotice(errorText(error), "warning");
      });
  };

  // --- Attachments: pasted image paths & clipboard image ---

  const handlePasteText = (pasted: string): boolean => {
    const paths = parsePastedImagePaths(pasted);
    if (paths === undefined || !paths.every(attachmentExists)) {
      return false;
    }
    const loaded: PendingChatAttachment[] = [];
    for (const path of paths) {
      const result = loadPendingAttachment(path);
      if (result.ok) {
        loaded.push(result.attachment);
      } else {
        pushNotice(result.message, "warning");
      }
    }
    if (loaded.length === 0) {
      return false;
    }
    attachments = [...attachments, ...loaded];
    setTip(`已添加 ${String(loaded.length)} 张图片附件`);
    return true;
  };

  const handleClipboardImage = (): void => {
    if (clipboardPending) {
      return;
    }
    clipboardPending = true;
    const epoch = attachmentEpoch;
    onRedraw();
    readClipboard()
      .then((result) => {
        clipboardPending = false;
        if (disposed) return;
        if (epoch !== attachmentEpoch) {
          pushNotice(
            "剪贴板图像在消息发送后才读取完成，已丢弃；如需附上请再按一次 Ctrl+V",
            "warning",
          );
          return;
        }
        if (result.kind === "file") {
          const loaded = loadPendingAttachment(result.path);
          if (loaded.ok) {
            attachments = [...attachments, loaded.attachment];
            setTip(`已添加剪贴板文件 ${loaded.attachment.name}`);
          } else {
            pushNotice(loaded.message, "warning");
          }
          return;
        }
        if (result.kind === "image") {
          const bytes = Buffer.from(result.data, "base64").length;
          if (bytes > MAX_ATTACHMENT_BYTES) {
            pushNotice(
              `剪贴板图像超过 ${formatAttachmentSize(MAX_ATTACHMENT_BYTES)} 上限（实际 ${formatAttachmentSize(bytes)}）`,
              "warning",
            );
            return;
          }
          clipboardCounter += 1;
          const name = `剪贴板图像${String(clipboardCounter)}.png`;
          attachments = [
            ...attachments,
            {
              name,
              path: "",
              sizeLabel: formatAttachmentSize(bytes),
              data: result.data,
              mediaType: result.mediaType,
            },
          ];
          setTip(`已添加 ${name}`);
          return;
        }
        if (result.kind === "none") {
          setTip("剪贴板中没有图像");
          return;
        }
        if (result.kind === "unsupported") {
          setTip("当前平台暂不支持剪贴板图像粘贴");
          return;
        }
        pushNotice(`读取剪贴板失败: ${result.message}`, "warning");
      })
      .catch((error: unknown) => {
        clipboardPending = false;
        if (!disposed) {
          pushNotice(`读取剪贴板失败: ${errorText(error)}`, "warning");
        }
      });
  };

  // --- Session Picker (/resume) ---

  const openSessionPicker = (allProjects = false): boolean => {
    if (options.sessionSwitching === undefined) {
      return false;
    }
    const items = options.sessionSwitching.loadItems(runner.getSession().id, allProjects);
    sessionPicker = {
      items,
      allProjects,
      query: "",
      selectedIndex: Math.max(
        0,
        items.findIndex((item) => item.isCurrent),
      ),
      busy: false,
      confirmCursor: 0,
    };
    onRedraw();
    return true;
  };

  const resumeSelectedSession = (threadId: string, assignToCurrentProject?: boolean): void => {
    const switching = options.sessionSwitching;
    if (switching === undefined) {
      sessionPicker = undefined;
      return;
    }
    if (threadId === runner.getSession().id && !assignToCurrentProject) {
      sessionPicker = undefined;
      onRedraw();
      return;
    }
    if (sessionPicker !== undefined) {
      sessionPicker = { ...sessionPicker, busy: true, error: undefined };
      onRedraw();
    }
    switching.resume(threadId, assignToCurrentProject).then(
      (next) => {
        if (disposed) return;
        sessionPicker = undefined;
        if (next === runner.getSession()) {
          setTip("已将当前会话归入本项目");
          return;
        }
        adoptSession(next);
      },
      (error: unknown) => {
        if (disposed) return;
        if (sessionPicker !== undefined) {
          sessionPicker = {
            ...sessionPicker,
            busy: false,
            error: errorText(error),
          };
          onRedraw();
        }
      },
    );
  };

  const handleSessionPickerPick = (item: SessionPickerItem): void => {
    if (item.canAssignToProject === true) {
      if (sessionPicker !== undefined) {
        sessionPicker = {
          ...sessionPicker,
          confirmingAssign: item,
          confirmCursor: 0,
          error: undefined,
        };
        onRedraw();
      }
      return;
    }
    resumeSelectedSession(item.id);
  };

  // --- Model Picker (/model) ---

  const openModelPicker = (): boolean => {
    const switching = options.modelSwitching;
    if (switching === undefined) {
      return false;
    }
    const reqId = ++modelPickerRequest;
    modelPicker = {
      stage: MODEL_PICKER_STAGES.choose,
      items: [],
      query: "",
      selectedIndex: 0,
      busy: true,
      loading: true,
    };
    onRedraw();
    Promise.resolve()
      .then(() => switching.loadItems(runner.getState().status.model))
      .then(
        (items) => {
          if (disposed || reqId !== modelPickerRequest) return;
          runner.setModel(runner.getState().status.model, runner.getSession().getContextWindow?.());
          modelPicker = {
            stage: MODEL_PICKER_STAGES.choose,
            items,
            query: "",
            selectedIndex: 0,
            busy: false,
          };
          onRedraw();
        },
        (error: unknown) => {
          if (disposed || reqId !== modelPickerRequest) return;
          modelPicker = undefined;
          pushNotice(`加载模型失败：${errorText(error)}`, "warning");
          onRedraw();
        },
      );
    return true;
  };

  const switchModelTo = (targetId: string, chosenEffort?: ThinkingLevel): void => {
    const switching = options.modelSwitching;
    if (switching === undefined) {
      pushNotice("当前界面不支持切换模型", "warning");
      return;
    }
    const reqId = ++modelPickerRequest;
    modelPicker = {
      stage: MODEL_PICKER_STAGES.choose,
      items: modelPicker?.items ?? [],
      query: "",
      selectedIndex: 0,
      busy: true,
    };
    onRedraw();

    const prepare = async (): Promise<ChatModelSwitchResult | undefined> => {
      if (chosenEffort === undefined && switching.getThinkingLevels !== undefined) {
        const levels = await switching.getThinkingLevels(targetId);
        if (disposed || reqId !== modelPickerRequest) return undefined;
        if (!levels.includes(runner.getState().status.thinkingLevel)) {
          if (levels.length === 0) {
            throw new Error("目标模型没有可用推理档位");
          }
          modelPicker = {
            stage: MODEL_PICKER_STAGES.chooseEffort,
            items: levels.map((level) => ({
              id: level,
              title: level,
              meta: "选择后应用模型与推理强度",
            })),
            query: "",
            selectedIndex: 0,
            chosenId: targetId,
            busy: false,
          };
          onRedraw();
          return undefined;
        }
      }
      return switching.switchTo(targetId, chosenEffort);
    };

    prepare().then(
      (result) => {
        if (disposed || result === undefined || reqId !== modelPickerRequest) return;
        runner.setModel(result.model, result.contextWindow, result.thinkingLevel);
        pushNotice(
          `已切换到 ${result.id}（${formatContextWindowNotice(result.contextWindow, result.contextWindowSource)}，仅本次 roll chat 生效）`,
          "info",
        );
        const defaultItems = result.id.startsWith("chatgpt/")
          ? DEFAULT_CHOICE_ITEMS.map((item) =>
              item.id === "set-default"
                ? {
                    ...item,
                    meta: "聊天及定时任务使用订阅；Runtime 服务 / Companion 暂不可用",
                  }
                : item,
            )
          : DEFAULT_CHOICE_ITEMS;
        modelPicker = {
          stage: MODEL_PICKER_STAGES.confirmDefault,
          items: defaultItems,
          query: "",
          selectedIndex: 0,
          chosenId: result.id,
          busy: false,
        };
        onRedraw();
      },
      (error: unknown) => {
        if (disposed || reqId !== modelPickerRequest) return;
        modelPicker = undefined;
        pushNotice(`切换模型失败：${errorText(error)}`, "warning");
        onRedraw();
      },
    );
  };

  const handleModelPickerSelect = (selectedId: string): void => {
    const switching = options.modelSwitching;
    if (switching === undefined || modelPicker === undefined) return;
    if (modelPicker.stage === MODEL_PICKER_STAGES.choose) {
      switchModelTo(selectedId);
      return;
    }
    const chosenId = modelPicker.chosenId;
    if (modelPicker.stage === MODEL_PICKER_STAGES.chooseEffort) {
      if (chosenId !== undefined && isThinkingLevel(selectedId)) {
        switchModelTo(chosenId, selectedId);
      }
      return;
    }
    if (selectedId !== "set-default" || chosenId === undefined) {
      modelPicker = undefined;
      onRedraw();
      return;
    }
    modelPicker = { ...modelPicker, busy: true };
    onRedraw();
    switching.setAsDefault(chosenId).then(
      (message) => {
        if (disposed) return;
        modelPicker = undefined;
        pushNotice(message, "info");
        onRedraw();
      },
      (error: unknown) => {
        if (disposed) return;
        modelPicker = undefined;
        pushNotice(`写入默认 LLM 失败：${errorText(error)}`, "warning");
        onRedraw();
      },
    );
  };

  // --- Fullscreen Browsers (/approvals & /schedule) ---

  const openApprovalBrowser = (includeHistory: boolean): void => {
    if (options.approvalBrowser === undefined) {
      pushNotice("当前界面不支持查看定时任务审批", "warning");
      return;
    }
    approvalBrowserView?.dispose();
    approvalBrowserView = new ApprovalBrowserView(options.approvalBrowser, {
      initialIncludeHistory: includeHistory,
      onMutated: () => {
        refreshApprovalsCount(false);
      },
      onClose: () => {
        approvalBrowserView?.dispose();
        approvalBrowserView = null;
        refreshApprovalsCount(false);
        onRedraw();
      },
      onRedraw,
      onCopy: (selected) => {
        copyFallback(selected).catch(() => false);
        setTip(`已复制 ${String(selected.length)} 字`);
      },
    });
    onRedraw();
  };

  const openScheduleBrowser = (): void => {
    if (options.scheduleBrowser === undefined) {
      pushNotice("当前界面不支持查看定时任务", "warning");
      return;
    }
    scheduleBrowserView?.dispose();
    scheduleBrowserView = new ScheduleBrowserView(options.scheduleBrowser, {
      onClose: () => {
        scheduleBrowserView?.dispose();
        scheduleBrowserView = null;
        onRedraw();
      },
      onContinue: (nextSession) => {
        scheduleBrowserView?.dispose();
        scheduleBrowserView = null;
        adoptSession(nextSession);
      },
      onRedraw,
      onCopy: (selected) => {
        copyFallback(selected).catch(() => false);
        setTip(`已复制 ${String(selected.length)} 字`);
      },
    });
    onRedraw();
  };

  // --- Slash Commands ---

  const handleSlashCommand = (rawCommand: string): boolean => {
    const trimmed = rawCommand.trim();
    const parts = trimmed.split(/\s+/u);
    const token = parts[0] ?? "";
    const arg = parts.slice(1).join(" ").trim();
    const argLower = (parts[1] ?? "").toLowerCase();

    if (token === "/exit" || token === "/quit") {
      options.onExit();
      return true;
    }
    if (token === "/help") {
      const lines = SLASH_COMMANDS.map((cmd) => `${cmd.name}  ${cmd.description}`).join("\n");
      pushNotice(`可用命令：\n${lines}\n\n${TUI_HINTS}`, "info");
      return true;
    }
    if (token === "/compact") {
      runner.compact();
      return true;
    }
    if (token === "/status") {
      pushNotice(options.getStatus?.() ?? `模型：${runner.getState().status.model}`, "info");
      return true;
    }
    if (token === "/skills") {
      const skills = runner.getSession().getSkillSummaries?.() ?? [];
      pushNotice(buildSkillListLines(skills).join("\n"), "info");
      return true;
    }
    if (token === "/auto") {
      const next =
        argLower === "on"
          ? true
          : argLower === "off"
            ? false
            : !runner.getState().status.autoApprove;
      runner.setAutoMode(next);
      pushNotice(`自动批准工具调用：${next ? "开启" : "关闭"}`, "info");
      return true;
    }
    if (token === "/fast") {
      handleFastModeToggle(arg || undefined);
      return true;
    }
    if (token === "/show-think") {
      const current = runner.getState().thinkingDisplay;
      const next =
        argLower === "on" || argLower === "expanded"
          ? "expanded"
          : argLower === "off" || argLower === "collapsed"
            ? "collapsed"
            : current === "collapsed"
              ? "expanded"
              : "collapsed";
      runner.setThinkingDisplay(next);
      pushNotice(`思考内容显示：${next === "expanded" ? "展开" : "折叠"}`, "info");
      return true;
    }
    if (token === "/diff") {
      const next = resolveDiffDisplayToggle(argLower, runner.getState().diffDisplay);
      runner.setDiffDisplay(next);
      pushNotice(diffDisplayNotice(next), "info");
      return true;
    }
    if (token === "/think") {
      if (isLocalThinking()) {
        pushLocalThinkingNotice();
        return true;
      }
      const level = runner.getState().status.thinkingLevel;
      const enable = argLower === "on" || (argLower === "" && level === "off");
      if (argLower !== "" && argLower !== "on" && argLower !== "off") {
        pushNotice("用法: /think [on | off]", "warning");
      } else if (!enable) {
        runner.setThinking("off");
      } else if (level === "off") {
        const levels = resolveThinkingLevels();
        runner.setThinking(
          levels.includes("medium")
            ? "medium"
            : (levels.find((item) => item !== "off") ?? "medium"),
        );
      }
      return true;
    }
    if (token === "/effort") {
      if (isLocalThinking()) {
        pushLocalThinkingNotice();
        return true;
      }
      const levels = resolveThinkingLevels();
      if (!argLower) {
        pushNotice(
          `当前推理强度：${runner.getState().status.thinkingLevel}（可选：${levels.join(" / ")}）`,
          "info",
        );
        return true;
      }
      if (!isThinkingLevel(argLower) || !levels.includes(argLower)) {
        pushNotice(`不支持的推理强度 "${arg}"（可选：${levels.join(" / ")}）`, "warning");
        return true;
      }
      runner.setThinking(argLower);
      return true;
    }
    if (token === "/reconnect") {
      if (options.connection) {
        // The connection snapshot owns progress and the sanitized failure message.
        options.connection.retry().catch(() => {});
      } else {
        pushNotice("当前连接无需 ChatGPT 授权恢复。", "info");
      }
      return true;
    }
    if (token === "/resume") {
      if (argLower !== "" && argLower !== "all") {
        pushNotice("用法: /resume [all]", "warning");
        return true;
      }
      if (!openSessionPicker(argLower === "all")) {
        pushNotice("当前界面不支持会话切换", "warning");
      }
      return true;
    }
    if (token === "/model") {
      if (arg.length === 0) {
        if (!openModelPicker()) {
          pushNotice("当前界面不支持切换模型", "warning");
        }
        return true;
      }
      switchModelTo(arg);
      return true;
    }
    if (token === "/approvals") {
      if (argLower !== "" && argLower !== "all") {
        pushNotice("用法: /approvals [all]", "warning");
        return true;
      }
      openApprovalBrowser(argLower === "all");
      return true;
    }
    if (token === "/schedule") {
      openScheduleBrowser();
      return true;
    }
    if (token === "/share") {
      if (parts.length !== 1) {
        pushNotice("用法: /share", "warning");
        return true;
      }
      const rounds = chatRounds(mergedHistory(80));
      if (rounds.length === 0) {
        pushNotice("暂无可分享的问答", "info");
        return true;
      }
      sharePreviewFn({ rounds, model: runner.getState().status.model }).then(
        () => {
          if (!disposed) {
            pushNotice("已在本机浏览器打开分享工作台，请核对内容后再导出。", "info");
          }
        },
        () => {
          if (!disposed) {
            pushNotice("无法打开分享预览，请检查本机浏览器后重试。", "warning");
          }
        },
      );
      return true;
    }
    if (token === "/view") {
      try {
        pushNotice(options.viewConversation?.(parts[1] ?? "") ?? "当前入口不支持只读查看", "info");
      } catch (error) {
        pushNotice(errorText(error), "warning");
      }
      return true;
    }
    return false;
  };

  const getSlashMatches = (draftValue: string): readonly SlashEntry[] => {
    if (
      !isSlashCommandShaped(draftValue) ||
      draftValue.includes("\n") ||
      draftValue.includes(" ")
    ) {
      return [];
    }
    const skills = runner.getSession().getSkillSummaries?.() ?? [];
    return filterSlashEntries(draftValue, skills);
  };

  // TUI handles Tab focus traversal and textarea End before ordinary key handlers.
  // A non-modal layer lets these shortcuts run first without stealing mouse focus.
  const promptKeys = definePrimitive({
    name: "chat-shortcuts",
    state: () => null,
    api: () => null,
    slots: (slot, Root) => {
      const layer = slot("keys", {
        trap: { modal: false },
        keysFirst: (key) => {
          if (key.ctrl && key.name === "end") {
            lastScrollAreaApi?.scrollToEnd();
            return true;
          }
          if (key.name !== "tab" || key.ctrl || key.alt) return false;
          if (key.shift) {
            toggleAutoMode();
            return true;
          }
          const matches = getSlashMatches(runner.getState().draft);
          const picked = matches[Math.min(slashHighlight, matches.length - 1)];
          if (!picked) return false;
          lastTextareaApi?.setValue(picked.kind === "skill" ? `${picked.name} ` : picked.name);
          return true;
        },
      });
      return (frame: Frame, rect: Rect) => Root(frame, {}, (root) => layer(root, rect));
    },
  });

  const submitUserInput = (rawText: string): void => {
    const trimmed = rawText.trim();
    lastTextareaApi?.setValue("");

    if (trimmed.length === 0 && attachments.length === 0) {
      return;
    }

    if (trimmed.length > 0) {
      inputHistory = appendInputHistory(inputHistory, trimmed);
    }

    if (
      attachments.length === 0 &&
      (isSlashCommandToken(trimmed) || isSlashCommandShaped(trimmed))
    ) {
      const skills = runner.getSession().getSkillSummaries?.() ?? [];
      const skillMatch = parseSkillInvocation(trimmed, skills);
      if (skillMatch === undefined && handleSlashCommand(trimmed)) {
        return;
      }
    }

    const activeAttachments = attachments;
    attachments = [];
    attachmentEpoch += 1;

    options.onUserSubmit(trimmed.length > 0 ? trimmed : "[图片]");
    lastScrollAreaApi?.scrollToEnd();
    runner.submit(trimmed, activeAttachments, () => {
      // Text and images belong to the same submission. Never merge them into a newer draft.
      if (runner.getState().draft || attachments.length || clipboardPending) return;
      attachments = activeAttachments;
      runner.setDraft(rawText);
    });
  };

  const resolveConfirmChoice = (value: string): void => {
    const decision: ConfirmDecision =
      value === "session"
        ? { approved: true, scope: "session" }
        : value === "yes"
          ? { approved: true }
          : { approved: false };
    runner.resolveConfirm(decision);
  };

  const view = (frame: Frame): void => {
    const totalRect = frame.rect;

    // Fullscreen browsers take over the viewport cleanly.
    if (approvalBrowserView !== null) {
      approvalBrowserView.render(frame, totalRect);
      return;
    }
    if (scheduleBrowserView !== null) {
      scheduleBrowserView.render(frame, totalRect);
      return;
    }

    const state = runner.getState();
    const activity = resolveTurnActivity(state);
    const compact = totalRect.rows <= 12 || totalRect.columns <= 48;
    const hintRows = totalRect.rows >= 9 ? 1 : 0;
    const [workspaceRect, hintRect] =
      hintRows > 0 ? split(totalRect, "rows", [-1, 1]) : [totalRect, undefined];
    if (!workspaceRect) {
      return;
    }

    const modalOpen = sessionPicker !== undefined || modelPicker !== undefined;
    const isUserInputPhase =
      state.phase === CHAT_PHASES.userInput && userInputSession !== null && !modalOpen;
    const inputDisabled =
      modalOpen || state.phase === CHAT_PHASES.confirm || state.phase === CHAT_PHASES.userInput;
    const slashMatches =
      inputDisabled || historyCursor !== undefined ? [] : getSlashMatches(state.draft);
    const showSlash = slashMatches.length > 0;
    const showShortcuts = !inputDisabled && !showSlash && shortcutsOpen && state.draft.length === 0;
    const showConnectionNotice =
      connectionSnapshot?.state === "failed" && connectionSnapshot.reportedInTurn !== true;
    const fastModeAvailable = options.fastMode?.isAvailable() === true;
    const hasAttachmentRow = attachments.length > 0 || clipboardPending;

    const maxInputRows = compact
      ? 1
      : Math.min(6, Math.max(1, Math.floor(workspaceRect.rows * 0.3)));
    const editorCols = Math.max(4, workspaceRect.columns - 5);

    const drawMainWorkspace = (
      promptBoxRows: number,
      renderFooter: (footerRect: Rect) => void,
    ): void => {
      const statusLineRows = workspaceRect.rows >= promptBoxRows + 3 ? 1 : 0;
      const statusGapRows =
        statusLineRows > 0 && activity !== undefined && workspaceRect.rows >= promptBoxRows + 5
          ? 1
          : 0;
      const connNoticeRows =
        showConnectionNotice && workspaceRect.rows >= promptBoxRows + statusLineRows + 3 ? 1 : 0;

      const popupBudget = Math.max(
        0,
        workspaceRect.rows - promptBoxRows - statusLineRows - statusGapRows - connNoticeRows - 3,
      );
      const popupVisibleItems = showSlash
        ? Math.min(slashMatches.length, compact ? 1 : Math.min(6, Math.max(0, popupBudget - 2)))
        : 0;
      const popupBoxRows =
        popupVisibleItems > 0
          ? popupVisibleItems + 2
          : showShortcuts && popupBudget >= 3
            ? shortcutsPanelHeight(fastModeAvailable, Math.min(8, popupBudget))
            : 0;

      const transcriptRows = Math.max(
        1,
        workspaceRect.rows -
          promptBoxRows -
          popupBoxRows -
          statusLineRows -
          statusGapRows -
          connNoticeRows,
      );

      let cursorY = workspaceRect.y;
      const transcriptRect: Rect = {
        x: workspaceRect.x,
        y: cursorY,
        columns: workspaceRect.columns,
        rows: transcriptRows,
      };
      cursorY += transcriptRows + statusGapRows;

      const statusLineRect: Rect | null =
        statusLineRows > 0
          ? { x: workspaceRect.x, y: cursorY, columns: workspaceRect.columns, rows: 1 }
          : null;
      cursorY += statusLineRows;

      const connNoticeRect: Rect | null =
        connNoticeRows > 0
          ? { x: workspaceRect.x, y: cursorY, columns: workspaceRect.columns, rows: 1 }
          : null;
      cursorY += connNoticeRows;

      const popupRect: Rect | null =
        popupBoxRows > 0
          ? { x: workspaceRect.x, y: cursorY, columns: workspaceRect.columns, rows: popupBoxRows }
          : null;
      cursorY += popupBoxRows;

      const footerRect: Rect = {
        x: workspaceRect.x,
        y: cursorY,
        columns: workspaceRect.columns,
        rows: Math.max(1, workspaceRect.y + workspaceRect.rows - cursorY),
      };

      // 1. Transcript area (non-focusable so scrolling & drag-selecting never steal prompt focus)
      const contentCols = Math.max(8, transcriptRect.columns - 1);
      const allItems = mergedHistory(contentCols);
      const measured = transcriptView.measure(frame, allItems, state.live, contentCols, {
        thinkingDisplay: state.thinkingDisplay,
        diffDisplay: state.diffDisplay,
        historyNotice: formatPagedHistoryNotice(pagedHistory),
      });

      let scrolledAwayFromEnd = false;
      ScrollArea.Root(
        frame,
        {
          id: "chat-transcript",
          label: "对话历史",
          focusable: false,
          total: measured.totalRows,
          anchor: "top",
          stickToEnd: true,
          onOffsetChange: (nextOffset, details) => {
            if (nextOffset === 0 && (details.reason === "wheel" || details.reason === "keyboard")) {
              loadOlderHistory();
            }
          },
        },
        (areaRoot) => {
          lastScrollAreaApi = areaRoot.api;
          // Only shift by rows inserted above the reader. A frame can also append live text.
          if (pagedHistory.rowsBeforePrepend !== undefined) {
            const added = pageRows() - pagedHistory.rowsBeforePrepend;
            delete pagedHistory.rowsBeforePrepend;
            areaRoot.api.scrollTo(areaRoot.api.offset() + added);
          }
          ScrollArea.Viewport(areaRoot, transcriptRect, (viewport) => {
            transcriptView.drawVisible(
              frame,
              viewport.rect,
              viewport.api.offset(),
              allItems,
              measured,
              {
                thinkingDisplay: state.thinkingDisplay,
                diffDisplay: state.diffDisplay,
              },
            );
            scrolledAwayFromEnd = !viewport.api.isAtEnd();
            if (!modalOpen) {
              TextSelectionOverlay.Root(
                frame,
                {
                  id: "chat-transcript-selection",
                  onCopy: (selectedText) => {
                    copyFallback(selectedText).catch(() => false);
                    setTip(`已复制 ${String(selectedText.length)} 字`);
                  },
                },
                (selRoot) => {
                  lastSelectionClear = selRoot.api.clear;
                  TextSelectionOverlay.Surface(selRoot, viewport.rect);
                },
              );
            }
          });
        },
      );

      // 2. Status line / live turn activity bar right above the prompt
      if (statusLineRect !== null) {
        if (activity !== undefined) {
          const now = Date.now();
          drawTurnActivityBar(frame, statusLineRect, {
            activity,
            phaseElapsedMs:
              phaseTiming === undefined ? 0 : Math.max(0, now - phaseTiming.startedAt),
            turnElapsedMs: turnStartedAt === undefined ? 0 : Math.max(0, now - turnStartedAt),
            spinnerFrame,
            connection: connectionSnapshot,
          });
        } else {
          drawIdleStatusBar(frame, statusLineRect, {
            status: state.status,
            connection: connectionSnapshot,
            approvals: approvalBadge,
            fastMode: options.fastMode?.getEnabled() === true,
            localThinking: isLocalThinking(),
            spinnerFrame,
          });
        }
      }

      // 3. Connection notice (when subscription connection failed)
      if (connNoticeRect !== null) {
        drawConnectionNotice(frame, connNoticeRect, connectionSnapshot);
      }

      // 4. Slash command popup or Shortcuts panel
      if (popupRect !== null) {
        if (popupVisibleItems > 0) {
          const innerPopup = drawBox(frame.cells, popupRect, {
            border: "rounded",
            style: frame.styles.style(frame.theme.border),
          });
          const startIndex = Math.max(
            0,
            Math.min(
              slashHighlight - popupVisibleItems + 1,
              slashMatches.length - popupVisibleItems,
            ),
          );
          for (let row = 0; row < popupVisibleItems; row += 1) {
            const entry = slashMatches[startIndex + row];
            if (!entry) continue;
            const highlighted = startIndex + row === slashHighlight;
            const rowRect: Rect = {
              x: innerPopup.x,
              y: innerPopup.y + row,
              columns: innerPopup.columns,
              rows: 1,
            };
            if (highlighted) {
              paint(frame, rowRect, frame.theme.highlight);
            }
            const cmdStyle = highlighted ? frame.theme.highlight : frame.theme.primary;
            const descStyle = highlighted ? frame.theme.highlight : frame.theme.muted;
            const marker = highlighted ? "❯ " : "  ";
            const nextX = text(
              frame,
              rowRect.x + 1,
              rowRect.y,
              `${marker}${entry.name}`,
              cmdStyle,
              rowRect,
            );
            if (nextX + 2 < rowRect.x + rowRect.columns) {
              text(
                frame,
                nextX + 1,
                rowRect.y,
                truncate(entry.description, rowRect.x + rowRect.columns - nextX - 1),
                descStyle,
                rowRect,
              );
            }
          }
        } else if (showShortcuts) {
          drawShortcutsPanel(frame, popupRect, fastModeAvailable);
        }
      }

      // 5. Footer (prompt box or UserInputForm)
      renderFooter(footerRect);

      // 6. Bottom hint / transient feedback row
      if (hintRect !== undefined) {
        const leftHint =
          tipMessage.length > 0
            ? ` ${tipMessage}`
            : scrolledAwayFromEnd
              ? " ↓ Ctrl+End 返回底部"
              : activity !== undefined
                ? " Esc 中断当前回合 · Ctrl+C 取消"
                : " Shift+Tab 自动批准 · Ctrl+Y 复制本轮 · Ctrl+V 贴图 · ? 快捷键";
        const leftStyle =
          tipMessage.length > 0
            ? frame.theme.success
            : scrolledAwayFromEnd
              ? frame.theme.primary
              : frame.theme.muted;
        text(frame, hintRect.x, hintRect.y, leftHint, leftStyle, hintRect);
        const rightHint = "拖选即复制 ";
        const rightWidth = widthOf(rightHint);
        const rightX = hintRect.x + hintRect.columns - rightWidth;
        if (rightX > hintRect.x + widthOf(leftHint) + 1) {
          text(frame, rightX, hintRect.y, rightHint, frame.theme.muted, hintRect);
        }
      }
    };

    if (isUserInputPhase && userInputSession !== null) {
      const form = userInputSession;
      const maxFormRows = Math.max(6, Math.floor(workspaceRect.rows * 0.55));
      const formRows = form.desiredRows(maxFormRows);
      drawMainWorkspace(formRows, (footerRect) => {
        form.render(frame, footerRect);
      });
    } else {
      Textarea.Root(
        frame,
        {
          id: "chat-input",
          label: "消息输入",
          autoFocus: !inputDisabled,
          disabled: inputDisabled,
          value: state.draft,
          onValueChange: (value, details) => {
            if (details.key?.name === "paste" && handlePasteText(details.key.text)) {
              details.cancel();
              return;
            }
            if (
              state.phase === CHAT_PHASES.idle &&
              state.draft.length === 0 &&
              details.key?.name === "char" &&
              details.key.text === "?" &&
              !details.key.ctrl &&
              !details.key.alt
            ) {
              shortcutsOpen = !shortcutsOpen;
              details.cancel();
              onRedraw();
              return;
            }
            runner.setDraft(value);
            slashHighlight = 0;
            shortcutsOpen = false;
            historyCursor = undefined;
            lastSelectionClear?.();
          },
          onSubmit: (value) => {
            if (runner.isBusy()) {
              setTip("当前回合尚未结束，草稿已保留，请稍后再发送");
              return;
            }
            if (showSlash) {
              const picked = slashMatches[Math.min(slashHighlight, slashMatches.length - 1)];
              if (picked !== undefined && value.trim() !== picked.name) {
                if (picked.kind === "skill") {
                  const nextDraft = `${picked.name} `;
                  lastTextareaApi?.setValue(nextDraft);
                  return;
                }
                submitUserInput(picked.name);
                return;
              }
            }
            submitUserInput(value);
          },
          onKey: (key) => {
            if (showSlash) {
              if (key.name === "up") {
                slashHighlight = (slashHighlight - 1 + slashMatches.length) % slashMatches.length;
                return true;
              }
              if (key.name === "down") {
                slashHighlight = (slashHighlight + 1) % slashMatches.length;
                return true;
              }
              if (key.name === "escape") {
                lastTextareaApi?.setValue("");
                return true;
              }
            }

            if (key.name === "backspace" && state.draft.length === 0 && attachments.length > 0) {
              attachments = attachments.slice(0, -1);
              setTip("已移除附件");
              return true;
            }

            if (key.ctrl && !key.alt && key.name === "char" && key.text === "v") {
              handleClipboardImage();
              return true;
            }

            if (key.ctrl || key.alt || key.shift) return false;
            if (key.name !== "up" && key.name !== "down") return false;
            if (
              historyCursor === undefined &&
              (key.name !== "up" || state.draft || !inputHistory.length)
            ) {
              return false;
            }
            const index = Math.max(
              0,
              (historyCursor ?? inputHistory.length) + (key.name === "up" ? -1 : 1),
            );
            // setValue also calls onValueChange, which ends history navigation on edits.
            lastTextareaApi?.setValue(inputHistory[index] ?? "");
            historyCursor = index < inputHistory.length ? index : undefined;
            return true;
          },
        },
        (inputRoot) => {
          lastTextareaApi = inputRoot.api;
          const contentRows = Math.max(1, Math.min(maxInputRows, inputRoot.api.rows(editorCols)));
          const attachmentRows = hasAttachmentRow ? 1 : 0;
          const promptBoxRows = contentRows + attachmentRows + 2;

          drawMainWorkspace(promptBoxRows, (promptBoxRect) => {
            const boxStyle = frame.styles.style(
              inputRoot.focusWithin ? frame.theme.focusBorder : frame.theme.border,
            );
            const promptInner = drawBox(frame.cells, promptBoxRect, {
              border: "rounded",
              style: boxStyle,
            });
            let editorY = promptInner.y;
            if (hasAttachmentRow && promptInner.rows >= 2) {
              const chips = attachments.map(
                (item) => `${GLYPHS.attach} ${item.name} (${item.sizeLabel})`,
              );
              if (clipboardPending) {
                chips.push("正在读取剪贴板图像…");
              }
              const chipLine = ` ${chips.join("  ")}${attachments.length > 0 && state.draft.length === 0 ? "  (Backspace 移除)" : ""}`;
              text(
                frame,
                promptInner.x,
                editorY,
                truncate(chipLine, Math.max(4, promptInner.columns)),
                frame.theme.info,
                promptInner,
              );
              editorY += 1;
            }
            text(frame, promptInner.x + 1, editorY, "› ", frame.theme.primary, promptInner);
            const fieldRect: Rect = {
              x: promptInner.x + 3,
              y: editorY,
              columns: Math.max(1, promptInner.columns - 4),
              rows: Math.max(1, promptInner.y + promptInner.rows - editorY),
            };
            if (!inputDisabled) promptKeys(frame, fieldRect);
            Textarea.Field(inputRoot, fieldRect);
          });
        },
      );
    }

    // 7. Modal overlays: SessionPicker / ModelPicker / Tool Confirm Dialog
    if (sessionPicker !== undefined) {
      const currentPicker = sessionPicker;
      lastSessionPickerRender = renderSessionPicker(frame, currentPicker, {
        onQueryChange: (value) => {
          if (sessionPicker !== undefined) {
            sessionPicker = { ...sessionPicker, query: value, selectedIndex: 0 };
          }
        },
        onMove: (delta) => {
          if (sessionPicker === undefined) return;
          if (sessionPicker.confirmingAssign !== undefined) {
            sessionPicker = {
              ...sessionPicker,
              confirmCursor: sessionPicker.confirmCursor === 0 ? 1 : 0,
            };
            return;
          }
          const count = lastSessionPickerRender?.selectable.length ?? 0;
          if (count === 0) return;
          const next = Math.max(0, Math.min(count - 1, sessionPicker.selectedIndex + delta));
          sessionPicker = { ...sessionPicker, selectedIndex: next };
        },
        onSelectItem: handleSessionPickerPick,
        onToggleAllProjects: () => {
          if (sessionPicker === undefined || options.sessionSwitching === undefined) return;
          const nextAll = !sessionPicker.allProjects;
          sessionPicker = {
            ...sessionPicker,
            allProjects: nextAll,
            items: options.sessionSwitching.loadItems(runner.getSession().id, nextAll),
            selectedIndex: 0,
            error: undefined,
          };
          onRedraw();
        },
        onAssignChoice: (assign) => {
          const item = sessionPicker?.confirmingAssign;
          if (item !== undefined) {
            resumeSelectedSession(item.id, assign);
          }
        },
      });
      return;
    }
    lastSessionPickerRender = null;

    if (modelPicker !== undefined) {
      const currentPicker = modelPicker;
      lastModelPickerRender = renderModelPicker(frame, currentPicker, {
        onQueryChange: (value) => {
          if (modelPicker !== undefined) {
            modelPicker = { ...modelPicker, query: value, selectedIndex: 0 };
          }
        },
        onMove: (delta) => {
          if (modelPicker === undefined) return;
          const count = lastModelPickerRender?.selectable.length ?? 0;
          if (count === 0) return;
          const next = Math.max(0, Math.min(count - 1, modelPicker.selectedIndex + delta));
          modelPicker = { ...modelPicker, selectedIndex: next };
        },
        onSelectId: handleModelPickerSelect,
      });
      return;
    }
    lastModelPickerRender = null;

    if (state.phase === CHAT_PHASES.confirm && state.pendingConfirm !== undefined) {
      if (confirmDialog?.request !== state.pendingConfirm) {
        confirmDialog = new ConfirmDialog(state.pendingConfirm);
      }
      confirmDialog.render(
        frame,
        runner.getConfirmDeadlineMs(),
        resolveConfirmChoice,
        toggleAutoMode,
      );
    } else {
      confirmDialog = undefined;
    }
  };

  const handlePickerMouseOrNav = (
    key: Key,
    rendered: SessionPickerRenderResult | null,
    handlers: {
      readonly onMove: (delta: number) => void;
      readonly onSelect: (item: SessionPickerItem) => void;
      readonly onCancel: () => void;
      readonly onEnterCurrent: () => void;
      readonly extra?: () => boolean;
    },
  ): boolean => {
    if (key.mouse !== undefined && rendered !== null) {
      const { x, y, columns, rows } = rendered.listArea;
      const inList =
        key.mouse.x >= x && key.mouse.x < x + columns && key.mouse.y >= y && key.mouse.y < y + rows;
      if (inList && key.mouse.action === "scroll-up") {
        handlers.onMove(-1);
        return true;
      }
      if (inList && key.mouse.action === "scroll-down") {
        handlers.onMove(1);
        return true;
      }
      if (inList && key.mouse.action === "press" && key.mouse.button === "left") {
        const row = rendered.visibleRows[key.mouse.y - y];
        if (row !== undefined && row.selectableIdx >= 0 && row.row.item !== undefined) {
          handlers.onSelect(row.row.item);
          return true;
        }
      }
      return true;
    }

    if (key.name === "escape" && !key.alt) {
      handlers.onCancel();
      return true;
    }
    if (key.name === "up") {
      handlers.onMove(-1);
      return true;
    }
    if (key.name === "down") {
      handlers.onMove(1);
      return true;
    }
    if (key.name === "enter") {
      handlers.onEnterCurrent();
      return true;
    }
    return handlers.extra?.() ?? false;
  };

  const keys = (key: Key, frame: Frame): boolean => {
    // 1. Fullscreen browsers own all keys while open.
    if (approvalBrowserView !== null) {
      return approvalBrowserView.handleKey(key);
    }
    if (scheduleBrowserView !== null) {
      return scheduleBrowserView.handleKey(key);
    }

    // 2. Modal SessionPicker / ModelPicker
    if (sessionPicker !== undefined) {
      const picker = sessionPicker;
      if (picker.busy) return true;
      return handlePickerMouseOrNav(key, lastSessionPickerRender, {
        onMove: (delta) => {
          if (sessionPicker === undefined) return;
          if (sessionPicker.confirmingAssign !== undefined) {
            sessionPicker = {
              ...sessionPicker,
              confirmCursor: sessionPicker.confirmCursor === 0 ? 1 : 0,
            };
          } else {
            const count = lastSessionPickerRender?.selectable.length ?? 0;
            if (count > 0) {
              sessionPicker = {
                ...sessionPicker,
                selectedIndex: Math.max(
                  0,
                  Math.min(count - 1, sessionPicker.selectedIndex + delta),
                ),
              };
            }
          }
          onRedraw();
        },
        onSelect: (item) => {
          if (picker.confirmingAssign !== undefined) {
            resumeSelectedSession(picker.confirmingAssign.id, item.id === "assign");
          } else {
            handleSessionPickerPick(item);
          }
        },
        onEnterCurrent: () => {
          if (picker.confirmingAssign !== undefined) {
            resumeSelectedSession(picker.confirmingAssign.id, picker.confirmCursor === 1);
            return;
          }
          const picked = lastSessionPickerRender?.selectable[picker.selectedIndex];
          if (picked !== undefined) {
            handleSessionPickerPick(picked);
          }
        },
        onCancel: () => {
          if (picker.confirmingAssign !== undefined) {
            sessionPicker = {
              ...picker,
              confirmingAssign: undefined,
              confirmCursor: 0,
              error: undefined,
            };
          } else {
            sessionPicker = undefined;
          }
          onRedraw();
        },
      });
    }

    if (modelPicker !== undefined) {
      const picker = modelPicker;
      // Only list discovery can be dismissed. A switch or save may already have committed.
      if (picker.busy && !picker.loading) return true;
      return handlePickerMouseOrNav(key, lastModelPickerRender, {
        onMove: (delta) => {
          if (modelPicker === undefined) return;
          const count = lastModelPickerRender?.selectable.length ?? 0;
          if (count > 0) {
            modelPicker = {
              ...modelPicker,
              selectedIndex: Math.max(0, Math.min(count - 1, modelPicker.selectedIndex + delta)),
            };
            onRedraw();
          }
        },
        onSelect: (item) => handleModelPickerSelect(item.id),
        onEnterCurrent: () => {
          const picked = lastModelPickerRender?.selectable[picker.selectedIndex];
          if (picked !== undefined) {
            handleModelPickerSelect(picked.id);
          }
        },
        onCancel: () => {
          modelPickerRequest += 1;
          modelPicker = undefined;
          onRedraw();
        },
      });
    }

    const state = runner.getState();

    // 3. Active UserInputForm
    if (state.phase === CHAT_PHASES.userInput && userInputSession !== null) {
      return userInputSession.handleKey(key);
    }

    // 4. Ctrl+C: cancel active turn, clear non-empty draft, or exit when idle with empty draft.
    if (key.ctrl && !key.alt && key.name === "char" && key.text === "c") {
      if (state.phase === CHAT_PHASES.busy || state.phase === CHAT_PHASES.cancelling) {
        runner.cancel();
        return true;
      }
      if (state.phase === CHAT_PHASES.confirm) {
        runner.resolveConfirm({ approved: false });
        return true;
      }
      if (state.draft.length > 0) {
        lastTextareaApi?.setValue("");
        setTip("已清空草稿（再按 Ctrl+C 退出）");
        return true;
      }
      options.onExit();
      return true;
    }

    if (key.name === "escape" && !key.alt) {
      if (state.phase === CHAT_PHASES.busy) {
        runner.cancel();
        return true;
      }
      if (shortcutsOpen) {
        shortcutsOpen = false;
        onRedraw();
        return true;
      }
    }

    if (key.ctrl && !key.alt && !key.shift && key.name === "char" && key.text === "g") {
      if (state.phase === CHAT_PHASES.idle && options.fastMode?.isAvailable()) {
        handleFastModeToggle();
        return true;
      }
    }

    if (key.ctrl && !key.alt && key.name === "char" && key.text === "y") {
      handleCopyLastRound(frame);
      return true;
    }

    if (key.alt && !key.ctrl && key.name === "char" && (key.text === "." || key.text === ",")) {
      if (isLocalThinking()) {
        pushLocalThinkingNotice();
        return true;
      }
      const delta = key.text === "." ? 1 : -1;
      const next = cycleThinking(state.status.thinkingLevel, delta, resolveThinkingLevels());
      runner.setThinking(next);
      return true;
    }

    if (key.name === "pageup" || key.name === "pagedown") {
      const scrolled = lastScrollAreaApi?.scroll(key) ?? false;
      if (scrolled && lastScrollAreaApi?.isAtStart()) {
        loadOlderHistory();
      }
      return scrolled;
    }

    return false;
  };

  const dispose = (): void => {
    disposed = true;
    unsubRunner();
    unsubConnection?.();
    approvalBrowserView?.dispose();
    approvalBrowserView = null;
    scheduleBrowserView?.dispose();
    scheduleBrowserView = null;
    if (tipTimer !== undefined) {
      clearTimeout(tipTimer);
      tipTimer = undefined;
    }
    if (deadlineTickTimer !== undefined) {
      clearInterval(deadlineTickTimer);
      deadlineTickTimer = undefined;
    }
    if (activityTimer !== undefined) {
      clearInterval(activityTimer);
      activityTimer = undefined;
    }
  };

  return { view, keys, dispose };
}

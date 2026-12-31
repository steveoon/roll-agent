import { randomUUID } from "node:crypto";
import type { AgentSession } from "@roll-agent/runtime";
import type { ChatTheme } from "../../../config/schema.ts";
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
import { CommandPaletteSession, type CommandPaletteItem } from "./command-palette.ts";
import { ConfirmDialog } from "./confirm-dialog.ts";
import {
  drawInspectorPanel,
  INSPECTOR_DEFAULT_WIDTH,
  INSPECTOR_MAX_WIDTH,
  INSPECTOR_MIN_WIDTH,
  INSPECTOR_WIDE_BREAKPOINT,
  type InspectorRenderResult,
} from "./inspector-panel.ts";
import { HitRegionRegistry, pointInRect } from "./interactive-regions.ts";
import {
  capturePointer,
  createSpring,
  createTransition,
  definePrimitive,
  drawBox,
  drawMatches,
  fill,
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
import { markdownLinkHint, openMarkdownLink, type MarkdownLink } from "./markdown-link.ts";
import { drawComposerSweepOverlay, drawToastPill, isReducedMotion, ToastState } from "./motion.ts";
import {
  filterPickerItems,
  findCurrentModelIndex,
  formatContextWindowNotice,
  MODEL_PICKER_STAGES,
  normalizeModelPickerItems,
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
  drawTopAppBar,
  drawTurnActivityBar,
  hasIdleStatusContent,
  shortcutsPanelHeight,
  SPINNER_FRAMES,
  SPINNER_INTERVAL_MS,
  type PendingApprovalBadge,
} from "./status-bar.ts";
import { TextSelectionOverlay } from "./text-selection.ts";
import {
  cycleChatTheme,
  isChatTheme,
  normalizeRegionStyles,
  paintCanvas,
  resolveRollChatTheme,
  syncFrameTheme,
  type RollChatTheme,
} from "./theme.ts";
import { TOOL_DISPLAY_MODES, type ToolDisplayMode } from "./tool-summary.ts";
import { TranscriptView } from "./transcript-view.ts";
import { UserInputFormSession } from "./user-input-view.ts";

export const TUI_HINTS = "Enter 发送 · Shift+Enter 换行 · /help 命令 · Ctrl+K 命令中心";

export interface TuiChatAppOptions {
  readonly runner: ChatSessionRunner;
  readonly onUserSubmit: (text: string) => void;
  readonly onExit: () => void;
  readonly onRedraw: () => void;
  readonly historySource?: TranscriptHistorySource;
  readonly banner?: BannerInfo;
  readonly workspaceLabel?: string;
  readonly initialTheme?: ChatTheme;
  readonly reducedMotion?: boolean;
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
  readonly openLink?: (target: MarkdownLink) => Promise<void>;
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
  const regions = new HitRegionRegistry();
  const toastState = new ToastState();
  const reducedMotion = options.reducedMotion ?? isReducedMotion();
  let themeName: ChatTheme = options.initialTheme ?? "dark";
  let activeTheme: RollChatTheme = resolveRollChatTheme(themeName);
  const toggledItemIds = new Set<string>();
  const contextRatioSpring = createSpring(0, { stiffness: 160, damping: 24 });
  const usedTokensTransition = createTransition(0, { duration: 420 });
  const slashHighlightSpring = createSpring(0, { stiffness: 360, damping: 32 });
  const pickerHighlightSpring = createSpring(0, { stiffness: 360, damping: 32 });
  const inspectorWidthSpring = createSpring(0, { stiffness: 240, damping: 28 });
  let inspectorInitialized = false;
  let inspectorUserPref: boolean | null = null;
  let inspectorTargetWidth = INSPECTOR_DEFAULT_WIDTH;
  let inspectorDraggingBorder = false;
  let lastInspectorRect: Rect | null = null;
  let lastInspectorResult: InspectorRenderResult | null = null;
  let inspectorOutlineOffset: number | undefined;
  let lastTotalCols = 0;
  let lastTranscriptOffset = 0;
  let lastTranscriptViewportRows = 0;
  let lastTranscriptAtEnd = true;
  let recentUserMessage: { readonly id: string; readonly atFrameMs: number } | undefined;
  let lastSeenUserHistoryCount = 0;
  let lastSeenToolHistoryCount = 0;
  const activeToolStartedAt = new Map<string, number>();
  const recentToolCompleted = new Map<string, number>();
  let toolDisplay: ToolDisplayMode = TOOL_DISPLAY_MODES.compact;
  let lastSubmitFrameMs: number | undefined;
  let modalOpenedAtFrameMs: number | undefined;
  let lastMergedItems: readonly HistoryItem[] = [];
  let lastNoticeRowCount = 0;
  let commandPaletteOpen = false;
  const commandPalette = new CommandPaletteSession({
    onClose: () => {
      commandPaletteOpen = false;
      onRedraw();
    },
    onRedraw,
  });
  let lastTranscriptRect: Rect | null = null;
  let lastJumpBottomRect: Rect | null = null;
  let lastFrameRef: Frame | null = null;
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
  let scrollbarVisible = false;
  let scrollbarHideTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTickTimer: ReturnType<typeof setInterval> | undefined;
  let activityTimer: ReturnType<typeof setInterval> | undefined;
  let activityTimerIntervalMs = 0;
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
    scrollTo: (offset: number) => boolean;
    scrollToEnd: () => boolean;
    offset: () => number;
    isAtStart: () => boolean;
    isAtEnd: () => boolean;
  } | null = null;
  let lastSelectionClear: (() => void) | null = null;

  const setTip = (
    message: string,
    durationMs = 2500,
    tone: "info" | "success" | "warning" = "success",
  ): void => {
    tipMessage = message;
    if (message.length > 0) {
      toastState.show(message, tone, durationMs > 0 ? durationMs : 2500);
    } else {
      toastState.clear();
    }
    if (tipTimer !== undefined) {
      clearTimeout(tipTimer);
    }
    if (message.length > 0 && durationMs > 0) {
      tipTimer = setTimeout(() => {
        tipTimer = undefined;
        tipMessage = "";
        toastState.clear();
        onRedraw();
      }, durationMs);
      tipTimer.unref();
    }
    onRedraw();
  };

  const handleOpenLink = (target: MarkdownLink): void => {
    const open = options.openLink ?? openMarkdownLink;
    open(target).catch(() => {
      if (disposed) return;
      const message = target.kind === "web" ? "无法打开浏览器" : "无法定位文件，请检查路径和权限";
      setTip(`${message}，可拖选复制地址`, 3000, "warning");
    });
  };

  const pushNotice = (message: string, tone: "info" | "warning" = "warning"): void => {
    runner.commitHistory({ kind: "notice", id: randomUUID(), text: message, tone });
  };

  const showScrollbarTemporarily = (): void => {
    const changed = !scrollbarVisible;
    scrollbarVisible = true;
    if (scrollbarHideTimer !== undefined) {
      clearTimeout(scrollbarHideTimer);
    }
    scrollbarHideTimer = setTimeout(() => {
      scrollbarHideTimer = undefined;
      if (scrollbarVisible) {
        scrollbarVisible = false;
        onRedraw();
      }
    }, 1_200);
    scrollbarHideTimer.unref();
    if (changed) {
      onRedraw();
    }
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

    // Shimmer & indeterminate bar animate via `frame.animate()`; only `connecting` needs fast
    // spinner ticks while an active turn only needs 1s timer ticks for elapsed counters.
    const desiredIntervalMs =
      connectionSnapshot?.state === "connecting"
        ? SPINNER_INTERVAL_MS
        : activity !== undefined
          ? 1_000
          : 0;
    if (desiredIntervalMs !== activityTimerIntervalMs) {
      if (activityTimer !== undefined) {
        clearInterval(activityTimer);
        activityTimer = undefined;
      }
      activityTimerIntervalMs = desiredIntervalMs;
      if (desiredIntervalMs > 0) {
        activityTimer = setInterval(() => {
          spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length;
          onRedraw();
        }, desiredIntervalMs);
        activityTimer.unref();
      }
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
      deadlineTickTimer.unref();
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
    const nowWallMs = Date.now();
    // Track live active tool start timestamps for unobtrusive elapsed seconds display
    const liveToolIds = new Set<string>();
    for (const activeTool of state.live.activeTools) {
      liveToolIds.add(activeTool.toolCallId);
      if (!activeToolStartedAt.has(activeTool.toolCallId)) {
        activeToolStartedAt.set(activeTool.toolCallId, nowWallMs);
      }
    }
    for (const existingId of activeToolStartedAt.keys()) {
      if (!liveToolIds.has(existingId)) {
        activeToolStartedAt.delete(existingId);
      }
    }

    // Capture freshly committed user messages & completed tools for subtle finite micro-animations
    let userCount = 0;
    let latestUserId: string | undefined;
    let toolCount = 0;
    const newlyCompletedToolIds: string[] = [];
    for (const item of state.history) {
      if (item.kind === "user") {
        userCount += 1;
        latestUserId = item.id;
      } else if (item.kind === "tool") {
        toolCount += 1;
        if (toolCount > lastSeenToolHistoryCount) {
          newlyCompletedToolIds.push(item.id);
        }
      }
    }
    if (userCount > lastSeenUserHistoryCount && latestUserId !== undefined) {
      recentUserMessage = { id: latestUserId, atFrameMs: lastFrameRef?.time ?? 0 };
      inspectorOutlineOffset = undefined;
    }
    lastSeenUserHistoryCount = userCount;

    if (newlyCompletedToolIds.length > 0) {
      const stamp = lastFrameRef?.time ?? 0;
      for (const toolId of newlyCompletedToolIds) {
        recentToolCompleted.set(toolId, stamp);
      }
      if (recentToolCompleted.size > 32) {
        for (const oldestKey of recentToolCompleted.keys()) {
          recentToolCompleted.delete(oldestKey);
          if (recentToolCompleted.size <= 24) break;
        }
      }
    }
    lastSeenToolHistoryCount = toolCount;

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
    inspectorOutlineOffset = undefined;
    activeToolStartedAt.clear();
    recentToolCompleted.clear();
    lastSeenToolHistoryCount = 0;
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

  const toggleItemFold = (itemId: string): void => {
    if (toggledItemIds.has(itemId)) {
      toggledItemIds.delete(itemId);
    } else {
      toggledItemIds.add(itemId);
    }
    onRedraw();
  };

  const applyChatTheme = (next: ChatTheme): void => {
    themeName = next;
    activeTheme = resolveRollChatTheme(next);
    setTip(`已切换主题：${activeTheme.label} (${next})`, 2500, "info");
  };

  const cycleThinkingStep = (delta: 1 | -1): void => {
    if (isLocalThinking()) {
      pushLocalThinkingNotice();
      return;
    }
    const next = cycleThinking(
      runner.getState().status.thinkingLevel,
      delta,
      resolveThinkingLevels(),
    );
    runner.setThinking(next);
    setTip(`推理强度：${next}`, 2000, "info");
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
    modalOpenedAtFrameMs = lastFrameRef?.time ?? 0;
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

  const openCommandPalette = (): void => {
    shortcutsOpen = false;
    commandPalette.reset();
    commandPaletteOpen = true;
    modalOpenedAtFrameMs = lastFrameRef?.time ?? 0;
    onRedraw();
  };

  const isInspectorAvailable = (totalCols: number): boolean => totalCols >= 92;

  const isInspectorDesiredOpen = (totalCols: number): boolean => {
    if (!isInspectorAvailable(totalCols)) {
      return false;
    }
    if (inspectorUserPref !== null) {
      return inspectorUserPref;
    }
    return totalCols >= INSPECTOR_WIDE_BREAKPOINT;
  };

  const toggleInspector = (): void => {
    if (!isInspectorAvailable(lastTotalCols || INSPECTOR_WIDE_BREAKPOINT)) {
      setTip("当前终端较窄（需 >= 92 列）无法展开侧边面板", 2200, "warning");
      return;
    }
    const currentlyOpen = isInspectorDesiredOpen(lastTotalCols || INSPECTOR_WIDE_BREAKPOINT);
    inspectorUserPref = !currentlyOpen;
    onRedraw();
  };

  const openModelPicker = (): boolean => {
    const switching = options.modelSwitching;
    if (switching === undefined) {
      return false;
    }
    const reqId = ++modelPickerRequest;
    const currentModel = runner.getState().status.model;
    const cached = switching.loadCachedItems?.(currentModel);
    const hasCached = cached !== undefined && cached.length > 0;
    modelPicker = {
      stage: MODEL_PICKER_STAGES.choose,
      items: hasCached ? cached : [],
      query: "",
      selectedIndex: hasCached ? findCurrentModelIndex(cached) : 0,
      busy: !hasCached,
      loading: !hasCached,
      refreshing: hasCached,
    };
    modalOpenedAtFrameMs = lastFrameRef?.time ?? 0;
    onRedraw();
    Promise.resolve()
      .then(() => switching.loadItems(currentModel))
      .then(
        (items) => {
          if (disposed || reqId !== modelPickerRequest) return;
          runner.setModel(runner.getState().status.model, runner.getSession().getContextWindow?.());
          const prev = modelPicker;
          if (prev === undefined || prev.stage !== MODEL_PICKER_STAGES.choose) {
            return;
          }
          // Preserve user query and highlighted item ID seamlessly when background sync arrives.
          // When arriving from an empty loading state, jump straight to the active model.
          let nextSelectedIndex: number;
          if (prev.loading === true && prev.query.trim().length === 0) {
            nextSelectedIndex = findCurrentModelIndex(items);
          } else {
            const prevFiltered = filterPickerItems(
              normalizeModelPickerItems(prev.items),
              prev.query,
            );
            const highlightedId = prevFiltered[prev.selectedIndex]?.id;
            const nextFiltered = filterPickerItems(normalizeModelPickerItems(items), prev.query);
            nextSelectedIndex = 0;
            if (highlightedId !== undefined) {
              const matchIdx = nextFiltered.findIndex((item) => item.id === highlightedId);
              if (matchIdx >= 0) {
                nextSelectedIndex = matchIdx;
              } else {
                nextSelectedIndex = Math.max(
                  0,
                  Math.min(prev.selectedIndex, Math.max(0, nextFiltered.length - 1)),
                );
              }
            }
          }
          modelPicker = {
            stage: MODEL_PICKER_STAGES.choose,
            items,
            query: prev.query,
            selectedIndex: nextSelectedIndex,
            busy: false,
            loading: false,
            refreshing: false,
          };
          onRedraw();
        },
        (error: unknown) => {
          if (disposed || reqId !== modelPickerRequest) return;
          if (modelPicker !== undefined && modelPicker.items.length > 0) {
            modelPicker = { ...modelPicker, refreshing: false, error: errorText(error) };
            onRedraw();
            return;
          }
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
    modalOpenedAtFrameMs = lastFrameRef?.time ?? 0;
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
    modalOpenedAtFrameMs = lastFrameRef?.time ?? 0;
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
      toggledItemIds.clear();
      runner.setThinkingDisplay(next);
      pushNotice(`思考内容显示：${next === "expanded" ? "展开" : "折叠"}`, "info");
      return true;
    }
    if (token === "/diff") {
      const next = resolveDiffDisplayToggle(argLower, runner.getState().diffDisplay);
      toggledItemIds.clear();
      runner.setDiffDisplay(next);
      pushNotice(diffDisplayNotice(next), "info");
      return true;
    }
    if (token === "/tools") {
      const next: ToolDisplayMode =
        argLower === "on" || argLower === "expanded"
          ? TOOL_DISPLAY_MODES.expanded
          : argLower === "off" || argLower === "compact"
            ? TOOL_DISPLAY_MODES.compact
            : toolDisplay === TOOL_DISPLAY_MODES.compact
              ? TOOL_DISPLAY_MODES.expanded
              : TOOL_DISPLAY_MODES.compact;
      if (
        argLower !== "" &&
        argLower !== "on" &&
        argLower !== "off" &&
        argLower !== "expanded" &&
        argLower !== "compact"
      ) {
        pushNotice("用法: /tools [on | off]", "warning");
        return true;
      }
      toolDisplay = next;
      toggledItemIds.clear();
      pushNotice(
        next === TOOL_DISPLAY_MODES.expanded
          ? "连续工具调用显示：全部展开"
          : "连续工具调用显示：自动折叠（≥ 3 项自动收起）",
        "info",
      );
      return true;
    }
    if (token === "/theme") {
      if (argLower === "") {
        applyChatTheme(cycleChatTheme(themeName));
        return true;
      }
      if (!isChatTheme(argLower)) {
        pushNotice("用法: /theme [dark | light | terminal]", "warning");
        return true;
      }
      applyChatTheme(argLower);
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
          if (key.ctrl && !key.alt && key.name === "char" && key.text.toLowerCase() === "k") {
            openCommandPalette();
            return true;
          }
          if (key.ctrl && !key.alt && key.name === "char" && key.text === "\\") {
            toggleInspector();
            return true;
          }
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

  const canSubmitInput = (): boolean => {
    if (!runner.isBusy() && runner.getState().phase === CHAT_PHASES.idle) return true;
    setTip("当前回合尚未结束，草稿已保留，请稍后再发送");
    return false;
  };

  const submitUserInput = (rawText: string): void => {
    if (!canSubmitInput()) return;
    const trimmed = rawText.trim();
    lastTextareaApi?.setValue("");

    if (trimmed.length === 0 && attachments.length === 0) {
      return;
    }

    if (trimmed.length > 0) {
      inputHistory = appendInputHistory(inputHistory, trimmed);
    }

    if (isSlashCommandToken(trimmed) || isSlashCommandShaped(trimmed)) {
      const skills = runner.getSession().getSkillSummaries?.() ?? [];
      const skillMatch = parseSkillInvocation(trimmed, skills);
      if (skillMatch === undefined && handleSlashCommand(trimmed)) {
        return;
      }
    }

    const activeAttachments = attachments;
    attachments = [];
    attachmentEpoch += 1;
    lastSubmitFrameMs = lastFrameRef?.time ?? 0;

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

  const buildCommandPaletteItems = (): readonly CommandPaletteItem[] => {
    const items: CommandPaletteItem[] = [];
    if (options.modelSwitching !== undefined) {
      items.push({
        id: "action:model",
        group: "常用操作",
        title: "切换聊天模型",
        description: "选择或搜索可用 LLM（支持设为默认）",
        shortcut: "/model",
        run: () => {
          openModelPicker();
        },
      });
    }
    if (options.sessionSwitching !== undefined) {
      items.push({
        id: "action:resume",
        group: "常用操作",
        title: "切换 / 恢复历史会话",
        description: "查看本项目或全部项目历史对话",
        shortcut: "/resume",
        run: () => {
          openSessionPicker(false);
        },
      });
    }
    items.push(
      {
        id: "action:auto",
        group: "常用操作",
        title: runner.getState().status.autoApprove ? "关闭自动批准工具" : "开启自动批准工具",
        description: "免逐条确认自动放行工具调用",
        shortcut: "Shift+Tab",
        run: () => toggleAutoMode(),
      },
      {
        id: "action:copy-round",
        group: "常用操作",
        title: "复制本轮问答",
        description: "复制最近一轮用户提问与助手回复",
        shortcut: "Ctrl+Y",
        run: () => handleCopyLastRound(lastFrameRef ?? undefined),
      },
    );
    if (options.approvalBrowser !== undefined) {
      items.push({
        id: "action:approvals",
        group: "常用操作",
        title: "打开待审批中心",
        description: "查看并处理定时任务待确认操作",
        shortcut: "/approvals",
        run: () => openApprovalBrowser(false),
      });
    }
    if (options.scheduleBrowser !== undefined) {
      items.push({
        id: "action:schedule",
        group: "常用操作",
        title: "打开定时任务面板",
        description: "浏览定时任务与执行记录",
        shortcut: "/schedule",
        run: () => openScheduleBrowser(),
      });
    }

    items.push(
      {
        id: "action:theme-cycle",
        group: "界面与外观",
        title: "切换界面主题",
        description: `当前：${activeTheme.label} · 深色 / 浅色 / 跟随终端`,
        shortcut: "/theme",
        run: () => {
          applyChatTheme(cycleChatTheme(themeName));
        },
      },
      {
        id: "action:theme-dark",
        group: "界面与外观",
        title: "主题：曜石深色 (dark)",
        description: "跨终端统一深色画布",
        run: () => applyChatTheme("dark"),
      },
      {
        id: "action:theme-light",
        group: "界面与外观",
        title: "主题：纸感浅色 (light)",
        description: "清爽亮白纸感画布",
        run: () => applyChatTheme("light"),
      },
      {
        id: "action:theme-terminal",
        group: "界面与外观",
        title: "主题：跟随终端 (terminal)",
        description: "透底继承宿主终端背景色",
        run: () => applyChatTheme("terminal"),
      },
      {
        id: "action:inspector",
        group: "界面与外观",
        title: isInspectorDesiredOpen(lastTotalCols || INSPECTOR_WIDE_BREAKPOINT)
          ? "收起「会话概览」面板"
          : "展开「会话概览」面板",
        description: "查看上下文占用与对话脉络锚点导航",
        shortcut: "Ctrl+\\",
        run: () => toggleInspector(),
      },
      {
        id: "action:tools-toggle",
        group: "界面与外观",
        title:
          toolDisplay === TOOL_DISPLAY_MODES.compact
            ? "展开全部连续工具调用"
            : "自动折叠连续工具调用",
        description: "控制多步编码任务中的工具列表紧凑度",
        shortcut: "/tools",
        run: () => {
          handleSlashCommand("/tools");
        },
      },
    );

    for (const cmd of SLASH_COMMANDS) {
      items.push({
        id: `cmd:${cmd.name}`,
        group: "斜杠命令",
        title: cmd.name,
        description: cmd.description,
        run: () => {
          // Palette actions never own the composer's draft or attachments.
          if (canSubmitInput()) handleSlashCommand(cmd.name);
        },
      });
    }

    const skills = runner.getSession().getSkillSummaries?.() ?? [];
    for (const skill of skills) {
      items.push({
        id: `skill:${skill.name}`,
        group: "Skills",
        title: `/${skill.name}`,
        description: skill.description || skill.source,
        run: () => {
          lastTextareaApi?.setValue(`/${skill.name} `);
        },
      });
    }

    return items;
  };

  const view = (frame: Frame): void => {
    lastFrameRef = frame;
    syncFrameTheme(frame, activeTheme);
    paintCanvas(frame, activeTheme);
    regions.beginFrame(frame.pointer);

    const totalRect = frame.rect;
    lastTotalCols = totalRect.columns;

    const state = runner.getState();
    const activity = resolveTurnActivity(state);
    const compact = totalRect.rows <= 12 || totalRect.columns <= 48;
    // Spacious 3-row centered desktop header on tall terminals (>=28 rows), 2-row bar on 24-27 rows,
    // and compact 1-row bar on short windows (14-23 rows) so transcript viewport stays generous.
    const topBarRows =
      compact || totalRect.rows < 14 ? 0 : totalRect.rows >= 28 ? 3 : totalRect.rows >= 24 ? 2 : 1;
    const hintRows = totalRect.rows >= 9 ? 1 : 0;
    // Symmetrical 1-row bottom safe margin on regular/tall terminals so the footer hint bar
    // and Inspector footer breathe cleanly above the terminal bottom edge (matching top padding).
    const bottomPadRows = !compact && totalRect.rows >= 20 ? 1 : 0;
    const topSplits = split(totalRect, "rows", topBarRows > 0 ? [topBarRows, -1] : [-1]);
    const topBarRect = topBarRows > 0 ? topSplits[0] : undefined;
    const belowTopRect = topSplits[topBarRows > 0 ? 1 : 0];
    if (!belowTopRect) {
      return;
    }

    // Smooth spring-animated right Inspector drawer (open by default on >= 120 columns)
    // Spans the full height beneath the Top App Bar so its footer aligns flush with the chat hint bar.
    const inspectorAvailable = isInspectorAvailable(totalRect.columns) && !compact;
    const inspectorDesired = inspectorAvailable && isInspectorDesiredOpen(totalRect.columns);
    const maxInspectorCols = Math.max(
      INSPECTOR_MIN_WIDTH,
      Math.min(INSPECTOR_MAX_WIDTH, Math.floor(totalRect.columns * 0.38)),
    );
    const clampedInspectorTarget = Math.max(
      INSPECTOR_MIN_WIDTH,
      Math.min(maxInspectorCols, inspectorTargetWidth),
    );
    const targetInspectorCols = inspectorDesired ? clampedInspectorTarget : 0;
    if (!inspectorInitialized) {
      inspectorInitialized = true;
      inspectorWidthSpring.set(targetInspectorCols);
    } else if (reducedMotion || inspectorDraggingBorder) {
      inspectorWidthSpring.set(targetInspectorCols);
    } else {
      inspectorWidthSpring.to(targetInspectorCols);
    }
    const renderedInspectorCols = Math.max(
      0,
      Math.min(
        maxInspectorCols,
        Math.round(
          reducedMotion || inspectorDraggingBorder
            ? targetInspectorCols
            : inspectorWidthSpring.update(frame),
        ),
      ),
    );

    const rawWorkspaceCol: Rect =
      renderedInspectorCols >= 8
        ? {
            x: belowTopRect.x,
            y: belowTopRect.y,
            columns: Math.max(36, belowTopRect.columns - renderedInspectorCols),
            rows: belowTopRect.rows,
          }
        : belowTopRect;

    const inspectorRect: Rect | null =
      renderedInspectorCols >= 8
        ? {
            x: rawWorkspaceCol.x + rawWorkspaceCol.columns,
            y: belowTopRect.y,
            columns: belowTopRect.columns - rawWorkspaceCol.columns,
            rows: belowTopRect.rows,
          }
        : null;
    lastInspectorRect = inspectorRect;

    // Wide-screen comfortable centered reading column (~104 cols); full width on <= 110 cols.
    const readingMaxCols = 104;
    const centeredCol: Rect =
      rawWorkspaceCol.columns > readingMaxCols + 6
        ? {
            x: rawWorkspaceCol.x + Math.floor((rawWorkspaceCol.columns - readingMaxCols) / 2),
            y: rawWorkspaceCol.y,
            columns: readingMaxCols,
            rows: rawWorkspaceCol.rows,
          }
        : rawWorkspaceCol;

    const colLayout =
      hintRows > 0
        ? bottomPadRows > 0
          ? [-1, 1, bottomPadRows]
          : [-1, 1]
        : bottomPadRows > 0
          ? [-1, bottomPadRows]
          : [-1];
    const colSplits = split(centeredCol, "rows", colLayout);
    const workspaceRect = colSplits[0];
    const hintRect = hintRows > 0 ? colSplits[1] : undefined;
    if (!workspaceRect) {
      return;
    }

    const modalOpen =
      approvalBrowserView !== null ||
      scheduleBrowserView !== null ||
      commandPaletteOpen ||
      sessionPicker !== undefined ||
      modelPicker !== undefined ||
      state.phase === CHAT_PHASES.confirm;
    const isUserInputPhase =
      state.phase === CHAT_PHASES.userInput && userInputSession !== null && !modalOpen;
    const inputDisabled = modalOpen || state.phase === CHAT_PHASES.userInput;
    const slashMatches =
      inputDisabled || historyCursor !== undefined ? [] : getSlashMatches(state.draft);
    const showSlash = slashMatches.length > 0;
    const showShortcuts = !inputDisabled && !showSlash && shortcutsOpen && state.draft.length === 0;
    const showConnectionNotice =
      connectionSnapshot?.state === "failed" && connectionSnapshot.reportedInTurn !== true;
    const fastModeAvailable = options.fastMode?.isAvailable() === true;
    const hasAttachmentRow = attachments.length > 0 || clipboardPending;

    // Smooth context window ratio shared by status bar and inspector meter
    const usedCtxTokens =
      state.status.contextInputTokens ?? state.status.turnUsage?.inputTokens ?? 0;
    const targetCtxRatio =
      state.status.contextWindow !== undefined && state.status.contextWindow > 0
        ? Math.max(0, Math.min(1, usedCtxTokens / state.status.contextWindow))
        : 0;
    contextRatioSpring.to(targetCtxRatio);
    const smoothedContextRatio = reducedMotion ? targetCtxRatio : contextRatioSpring.update(frame);
    if (reducedMotion) {
      usedTokensTransition.set(usedCtxTokens);
    } else {
      usedTokensTransition.to(usedCtxTokens);
    }
    const smoothedUsedTokens = reducedMotion ? usedCtxTokens : usedTokensTransition.update(frame);

    // Persistent Top App Bar with clickable status pills
    if (topBarRect !== undefined) {
      drawTopAppBar(frame, topBarRect, {
        theme: activeTheme,
        workspaceLabel: options.workspaceLabel,
        model: state.status.model,
        thinkingLevel: state.status.thinkingLevel,
        localThinking: isLocalThinking(),
        autoApprove: state.status.autoApprove,
        fastMode: options.fastMode?.getEnabled() === true,
        fastModeAvailable,
        approvals: approvalBadge,
        inspectorOpen: inspectorDesired,
        inspectorAvailable,
        regions: modalOpen ? undefined : regions,
        onOpenSessions:
          options.sessionSwitching === undefined
            ? undefined
            : () => {
                openSessionPicker(false);
              },
        onOpenModels:
          options.modelSwitching === undefined
            ? undefined
            : () => {
                openModelPicker();
              },
        onCycleThinking: () => {
          cycleThinkingStep(1);
        },
        onToggleAutoApprove: toggleAutoMode,
        onToggleFastMode: fastModeAvailable
          ? () => {
              handleFastModeToggle();
            }
          : undefined,
        onOpenApprovals:
          options.approvalBrowser === undefined
            ? undefined
            : () => {
                openApprovalBrowser(false);
              },
        onToggleInspector: inspectorAvailable ? toggleInspector : undefined,
      });
    }

    const maxInputRows = compact
      ? 1
      : Math.min(6, Math.max(1, Math.floor(workspaceRect.rows * 0.3)));
    const insetPad = workspaceRect.columns >= 20 ? 1 : 0;
    const alignedX = workspaceRect.x + insetPad;
    const alignedCols = Math.max(8, workspaceRect.columns - insetPad * 2);
    const editorCols = Math.max(4, alignedCols - 5);

    const drawMainWorkspace = (
      promptBoxRows: number,
      renderFooter: (footerRect: Rect) => void,
    ): void => {
      const wantsStatusLine =
        activity !== undefined ||
        hasIdleStatusContent({
          status: state.status,
          connection: connectionSnapshot,
          includeTopBarFields: topBarRect === undefined,
        });
      const statusLineRows = wantsStatusLine && workspaceRect.rows >= promptBoxRows + 3 ? 1 : 0;
      const statusGapRows = statusLineRows > 0 && workspaceRect.rows >= promptBoxRows + 5 ? 1 : 0;
      const connNoticeRows =
        showConnectionNotice && workspaceRect.rows >= promptBoxRows + statusLineRows + 3 ? 1 : 0;
      const topTranscriptPad =
        topBarRect !== undefined &&
        totalRect.rows >= 26 &&
        workspaceRect.rows >= promptBoxRows + statusLineRows + statusGapRows + connNoticeRows + 6
          ? 1
          : 0;

      const popupBudget = Math.max(
        0,
        workspaceRect.rows -
          topTranscriptPad -
          promptBoxRows -
          statusLineRows -
          statusGapRows -
          connNoticeRows -
          3,
      );
      const popupVisibleItems = showSlash
        ? Math.min(slashMatches.length, compact ? 1 : Math.min(6, Math.max(0, popupBudget - 2)))
        : 0;
      const popupBoxRows =
        popupVisibleItems > 0
          ? popupVisibleItems + 2
          : showShortcuts && popupBudget >= 4
            ? shortcutsPanelHeight(fastModeAvailable, Math.min(12, popupBudget))
            : 0;

      const transcriptRows = Math.max(
        1,
        workspaceRect.rows -
          topTranscriptPad -
          promptBoxRows -
          popupBoxRows -
          statusLineRows -
          statusGapRows -
          connNoticeRows,
      );

      let cursorY = workspaceRect.y + topTranscriptPad;
      const transcriptRect: Rect = {
        x: workspaceRect.x,
        y: cursorY,
        columns: workspaceRect.columns,
        rows: transcriptRows,
      };
      lastTranscriptRect = transcriptRect;
      lastJumpBottomRect = null;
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
          ? { x: alignedX, y: cursorY, columns: alignedCols, rows: popupBoxRows }
          : null;
      cursorY += popupBoxRows;

      const footerRect: Rect = {
        x: alignedX,
        y: cursorY,
        columns: alignedCols,
        rows: Math.max(1, workspaceRect.y + workspaceRect.rows - cursorY),
      };

      let linkHint: string | undefined;
      // 1. Transcript area (non-focusable so scrolling & drag-selecting never steal prompt focus)
      const contentCols = Math.max(8, transcriptRect.columns - 1);
      const allItems = mergedHistory(contentCols);
      const measured = transcriptView.measure(frame, allItems, state.live, contentCols, {
        thinkingDisplay: state.thinkingDisplay,
        diffDisplay: state.diffDisplay,
        toolDisplay,
        theme: activeTheme,
        toggledItemIds,
        historyNotice: formatPagedHistoryNotice(pagedHistory),
        activeToolStartedAt,
        nowMs: Date.now(),
        reducedMotion,
      });
      lastMergedItems = allItems;
      lastNoticeRowCount = measured.noticeRows.length;

      let scrolledAwayFromEnd = false;
      ScrollArea.Root(
        frame,
        {
          id: "chat-transcript",
          label: "对话历史",
          focusable: false,
          disabled: modalOpen,
          total: measured.totalRows,
          anchor: "top",
          stickToEnd: true,
          onOffsetChange: (nextOffset, details) => {
            if (details.reason === "wheel" || details.reason === "keyboard") {
              showScrollbarTemporarily();
              if (nextOffset === 0) {
                loadOlderHistory();
              }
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
            lastTranscriptOffset = viewport.api.offset();
            lastTranscriptViewportRows = viewport.rect.rows;
            lastTranscriptAtEnd = viewport.api.isAtEnd();
            transcriptView.drawVisible(
              frame,
              viewport.rect,
              viewport.api.offset(),
              allItems,
              measured,
              {
                thinkingDisplay: state.thinkingDisplay,
                diffDisplay: state.diffDisplay,
                toolDisplay,
                theme: activeTheme,
                toggledItemIds,
                regions: modalOpen ? undefined : regions,
                onToggleItem: toggleItemFold,
                onOpenLink: handleOpenLink,
                onHoverLink: (target) => {
                  linkHint = markdownLinkHint(target);
                },
                onCopyCode: (code, lineCount) => {
                  lastFrameRef?.copy(code);
                  copyFallback(code).catch(() => false);
                  setTip(`已复制代码（${String(lineCount)} 行）`);
                },
                recentUserMessage,
                recentToolCompleted,
                reducedMotion,
              },
            );
            scrolledAwayFromEnd = !viewport.api.isAtEnd();
            if (!modalOpen) {
              TextSelectionOverlay.Root(
                frame,
                {
                  id: "chat-transcript-selection",
                  clickTarget: (point) => regions.hitTest(point.x, point.y)?.id,
                  onCopy: (selectedText) => {
                    copyFallback(selectedText).catch(() => false);
                    setTip(`已复制 ${String(selectedText.length)} 字`);
                  },
                  onClick: (point) => {
                    regions.dispatchClick(point.x, point.y);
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
      // Guarantee opaque canvas background & auto-hiding scrollbar across Markdown/ScrollArea cells
      normalizeRegionStyles(frame, transcriptRect, activeTheme, "canvas", {
        hideScrollbar: !scrollbarVisible,
      });

      // Floating "jump to latest" pill in bottom-right of transcript when scrolled up
      if (
        scrolledAwayFromEnd &&
        !modalOpen &&
        transcriptRect.columns >= 20 &&
        transcriptRect.rows >= 3
      ) {
        const jumpLabel = activity !== undefined ? " ↓ 新消息 " : " ↓ 回到最新 ";
        const jumpWidth = widthOf(jumpLabel);
        const jumpRect: Rect = {
          x: transcriptRect.x + transcriptRect.columns - jumpWidth - 2,
          y: transcriptRect.y + transcriptRect.rows - 1,
          columns: jumpWidth,
          rows: 1,
        };
        lastJumpBottomRect = jumpRect;
        const hovered = regions.register("transcript:jump-bottom", jumpRect, () => {
          lastScrollAreaApi?.scrollToEnd();
          onRedraw();
        });
        if (hovered) linkHint = undefined;
        text(
          frame,
          jumpRect.x,
          jumpRect.y,
          jumpLabel,
          hovered ? activeTheme.styles.badgePrimary : activeTheme.styles.pillAccent,
          jumpRect,
        );
      }

      // Floating animated Toast pill in top-right of transcript
      if (!modalOpen && transcriptRect.rows >= 2) {
        const toastSnap = toastState.sample(frame, Date.now(), reducedMotion);
        if (toastSnap !== undefined) {
          const toastRect = drawToastPill(
            frame,
            {
              x: transcriptRect.x,
              y: transcriptRect.y,
              columns: transcriptRect.columns,
              rows: 1,
            },
            toastSnap,
            activeTheme,
          );
          // Never click through a floating notice to a link hidden underneath it.
          if (toastRect && regions.register("transcript:toast", toastRect, () => {})) {
            linkHint = undefined;
          }
        }
      }

      // 2. Status line / live turn activity bar right above the prompt
      if (statusLineRect !== null) {
        if (activity !== undefined) {
          const now = Date.now();
          drawTurnActivityBar(frame, statusLineRect, {
            activity,
            theme: activeTheme,
            phaseElapsedMs:
              phaseTiming === undefined ? 0 : Math.max(0, now - phaseTiming.startedAt),
            turnElapsedMs: turnStartedAt === undefined ? 0 : Math.max(0, now - turnStartedAt),
            spinnerFrame,
            connection: connectionSnapshot,
            reducedMotion,
          });
        } else {
          drawIdleStatusBar(frame, statusLineRect, {
            status: state.status,
            theme: activeTheme,
            connection: connectionSnapshot,
            approvals: approvalBadge,
            fastMode: options.fastMode?.getEnabled() === true,
            localThinking: isLocalThinking(),
            spinnerFrame,
            smoothedContextRatio,
            includeTopBarFields: topBarRect === undefined,
          });
        }
      }

      // 3. Connection notice (when subscription connection failed)
      if (connNoticeRect !== null) {
        drawConnectionNotice(frame, connNoticeRect, connectionSnapshot, activeTheme);
      }

      // 4. Slash command popup or Shortcuts panel
      if (popupRect !== null) {
        if (popupVisibleItems > 0) {
          const innerPopup = drawBox(frame.cells, popupRect, {
            border: "rounded",
            style: frame.styles.style(activeTheme.styles.border),
          });
          fill(frame.cells, innerPopup, frame.styles.style(activeTheme.styles.overlay));
          const startIndex = Math.max(
            0,
            Math.min(
              slashHighlight - popupVisibleItems + 1,
              slashMatches.length - popupVisibleItems,
            ),
          );
          const targetRow = Math.max(
            0,
            Math.min(popupVisibleItems - 1, slashHighlight - startIndex),
          );
          slashHighlightSpring.to(targetRow);
          const visualHighlightRow = reducedMotion
            ? targetRow
            : Math.max(
                0,
                Math.min(popupVisibleItems - 1, Math.round(slashHighlightSpring.update(frame))),
              );
          const slashQuery = state.draft.trim().replace(/^\//, "");
          const padX = innerPopup.columns >= 40 ? 2 : 1;
          let cmdColWidth = 10;
          for (let row = 0; row < popupVisibleItems; row += 1) {
            const candidate = slashMatches[startIndex + row];
            if (candidate) {
              cmdColWidth = Math.max(cmdColWidth, Math.min(20, widthOf(candidate.name)));
            }
          }

          for (let row = 0; row < popupVisibleItems; row += 1) {
            const entry = slashMatches[startIndex + row];
            if (!entry) continue;
            const entryIdx = startIndex + row;
            const rowRect: Rect = {
              x: innerPopup.x,
              y: innerPopup.y + row,
              columns: innerPopup.columns,
              rows: 1,
            };
            const hovered = regions.register(`slash:${entry.name}`, rowRect, () => {
              slashHighlight = entryIdx;
              if (entry.kind === "skill") {
                lastTextareaApi?.setValue(`${entry.name} `);
              } else {
                submitUserInput(entry.name);
              }
            });
            const highlighted = row === visualHighlightRow || hovered;
            if (highlighted) {
              fill(frame.cells, rowRect, frame.styles.style(activeTheme.styles.hover));
            }
            const cmdStyle = highlighted
              ? activeTheme.styles.pillAccent
              : activeTheme.styles.overlayAccentBold;
            const descStyle = highlighted
              ? activeTheme.styles.hover
              : activeTheme.styles.overlayMuted;
            const matchStyle = highlighted
              ? activeTheme.styles.matchOnHover
              : activeTheme.styles.matchOnOverlay;
            const marker = entryIdx === slashHighlight ? "❯ " : "  ";
            let curX = text(frame, rowRect.x + padX, rowRect.y, marker, cmdStyle, rowRect);

            // Highlight matching query characters using tui's built-in `drawMatches`
            curX =
              slashQuery.length > 0
                ? drawMatches(
                    frame,
                    curX,
                    rowRect.y,
                    entry.name,
                    slashQuery,
                    cmdStyle,
                    rowRect,
                    matchStyle,
                  )
                : text(frame, curX, rowRect.y, entry.name, cmdStyle, rowRect);

            const descStartX = Math.max(curX + 2, rowRect.x + padX + 2 + cmdColWidth + 2);
            const descBudget = rowRect.x + rowRect.columns - padX - descStartX;
            if (descBudget >= 3) {
              text(
                frame,
                descStartX,
                rowRect.y,
                truncate(entry.description, descBudget),
                descStyle,
                rowRect,
              );
            }
          }
        } else if (showShortcuts) {
          drawShortcutsPanel(frame, popupRect, fastModeAvailable, activeTheme);
        }
      }

      // 5. Footer (composer dock or UserInputForm)
      renderFooter(footerRect);

      // 6. Bottom hint + clickable action pills row (strictly aligned with composer & transcript)
      if (hintRect !== undefined) {
        const barRect: Rect = {
          x: alignedX,
          y: hintRect.y,
          columns: alignedCols,
          rows: 1,
        };
        const leftHint =
          linkHint ??
          (tipMessage.length > 0
            ? tipMessage
            : scrolledAwayFromEnd
              ? "↓ Ctrl+End 返回底部"
              : activity !== undefined
                ? "Esc 中断当前回合 · Ctrl+C 取消"
                : "Enter 发送 · Shift+Tab 自动批准 · Ctrl+Y 复制 · ? 快捷键");
        const leftStyle = linkHint
          ? activeTheme.styles.accentBold
          : tipMessage.length > 0
            ? activeTheme.styles.success
            : scrolledAwayFromEnd
              ? activeTheme.styles.accentBold
              : activeTheme.styles.muted;

        // Right-aligned interactive action pills (always painted so backdrop never jumps on modal open)
        let rightEdge = barRect.x + barRect.columns;
        if (activity !== undefined && barRect.columns >= 36) {
          const stopLabel = " ■ 停止 ";
          const stopW = widthOf(stopLabel);
          const stopRect: Rect = { x: rightEdge - stopW, y: barRect.y, columns: stopW, rows: 1 };
          const hovered =
            !modalOpen &&
            regions.register("footer:stop", stopRect, () => {
              runner.cancel();
            });
          text(
            frame,
            stopRect.x,
            stopRect.y,
            stopLabel,
            hovered ? activeTheme.styles.badgeDanger : activeTheme.styles.pillDanger,
            stopRect,
          );
          rightEdge = stopRect.x - 1;
        } else if (barRect.columns >= 46) {
          const sendLabel = " 发送 ↵ ";
          const sendW = widthOf(sendLabel);
          const sendRect: Rect = { x: rightEdge - sendW, y: barRect.y, columns: sendW, rows: 1 };
          const sendHovered =
            !modalOpen &&
            regions.register("footer:send", sendRect, () => {
              const draft = runner.getState().draft;
              if (draft.trim().length > 0 || attachments.length > 0) {
                submitUserInput(draft);
              }
            });
          text(
            frame,
            sendRect.x,
            sendRect.y,
            sendLabel,
            sendHovered
              ? activeTheme.styles.badgePrimary
              : state.draft.trim().length > 0 || attachments.length > 0
                ? activeTheme.styles.pillAccent
                : activeTheme.styles.muted,
            sendRect,
          );
          rightEdge = sendRect.x - 1;

          if (barRect.columns >= 64) {
            const cmdLabel = " ⌘K 命令 ";
            const cmdW = widthOf(cmdLabel);
            const cmdRect: Rect = { x: rightEdge - cmdW, y: barRect.y, columns: cmdW, rows: 1 };
            const cmdHovered =
              !modalOpen &&
              regions.register("footer:command-palette", cmdRect, () => {
                openCommandPalette();
              });
            text(
              frame,
              cmdRect.x,
              cmdRect.y,
              cmdLabel,
              cmdHovered ? activeTheme.styles.pillHover : activeTheme.styles.pill,
              cmdRect,
            );
            rightEdge = cmdRect.x - 1;
          }
        }

        const rightHint = linkHint ? "" : "拖选即复制 ";
        const rightHintW = widthOf(rightHint);
        const leftBudget = Math.max(8, rightEdge - barRect.x - rightHintW - 1);
        const shownLeft =
          widthOf(leftHint) > leftBudget ? truncate(leftHint, leftBudget) : leftHint;
        text(frame, barRect.x, barRect.y, shownLeft, leftStyle, barRect);

        const hintRightX = rightEdge - rightHintW;
        if (hintRightX > barRect.x + widthOf(shownLeft) + 1) {
          text(frame, hintRightX, barRect.y, rightHint, activeTheme.styles.muted, barRect);
        }
      }
    };

    if (isUserInputPhase && userInputSession !== null) {
      const form = userInputSession;
      const maxFormRows = Math.max(6, Math.floor(workspaceRect.rows * 0.55));
      const formRows = form.desiredRows(maxFormRows);
      drawMainWorkspace(formRows, (footerRect) => {
        form.render(frame, footerRect, activeTheme);
      });
    } else {
      Textarea.Root(
        frame,
        {
          id: "chat-input",
          label: "消息输入",
          autoFocus: !inputDisabled,
          disabled: inputDisabled,
          style: activeTheme.styles.canvas,
          ...(activeTheme.palette.opaque ? {} : { theme: { surface: {} } }),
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
            if (showSlash) {
              const picked = slashMatches[Math.min(slashHighlight, slashMatches.length - 1)];
              if (picked !== undefined && value.trim() !== picked.name) {
                if (picked.kind === "skill") {
                  if (!canSubmitInput()) return;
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
            const borderStyle =
              activity !== undefined
                ? activeTheme.styles.composerBorder
                : inputRoot.focusWithin
                  ? activeTheme.styles.composerFocusBorder
                  : activeTheme.styles.composerBorder;
            // Clean translucent rounded frame matching canvasBg inside & out (zero inner hairline gap)
            const promptInner = drawBox(frame.cells, promptBoxRect, {
              border: "rounded",
              style: frame.styles.style(borderStyle),
            });
            drawComposerSweepOverlay(
              frame,
              promptBoxRect,
              lastSubmitFrameMs,
              activeTheme,
              reducedMotion,
            );
            let editorY = promptInner.y;
            if (hasAttachmentRow && promptInner.rows >= 2) {
              let chipX = promptInner.x + 1;
              const chipMaxX = promptInner.x + promptInner.columns - 1;
              for (let idx = 0; idx < attachments.length; idx += 1) {
                const item = attachments[idx]!;
                const chipText = ` ${GLYPHS.attach} ${item.name} (${item.sizeLabel}) × `;
                const chipW = widthOf(chipText);
                if (chipX + chipW > chipMaxX) {
                  break;
                }
                const chipRect: Rect = { x: chipX, y: editorY, columns: chipW, rows: 1 };
                const chipIdx = idx;
                const hovered = regions.register(`attach:${String(idx)}`, chipRect, () => {
                  attachments = [
                    ...attachments.slice(0, chipIdx),
                    ...attachments.slice(chipIdx + 1),
                  ];
                  setTip("已移除附件");
                });
                text(
                  frame,
                  chipX,
                  editorY,
                  chipText,
                  hovered ? activeTheme.styles.pillDanger : activeTheme.styles.pillAccent,
                  chipRect,
                );
                chipX += chipW + 1;
              }
              if (clipboardPending && chipX + 12 < chipMaxX) {
                text(
                  frame,
                  chipX,
                  editorY,
                  "正在读取剪贴板图像…",
                  activeTheme.styles.muted,
                  promptInner,
                );
              }
              editorY += 1;
            }
            const promptPrefixStyle = activeTheme.styles.accentBold;
            text(frame, promptInner.x + 1, editorY, "› ", promptPrefixStyle, promptInner);
            const fieldRect: Rect = {
              x: promptInner.x + 3,
              y: editorY,
              columns: Math.max(1, promptInner.columns - 4),
              rows: Math.max(1, promptInner.y + promptInner.rows - editorY),
            };
            if (!inputDisabled) promptKeys(frame, fieldRect);
            Textarea.Field(inputRoot, fieldRect);
            normalizeRegionStyles(frame, fieldRect, activeTheme, "canvas");
          });
        },
      );
    }

    // Right-hand Inspector drawer (drawn alongside main chat column)
    if (inspectorRect !== null) {
      const borderHovered =
        !modalOpen &&
        frame.pointer.y >= inspectorRect.y &&
        frame.pointer.y < inspectorRect.y + inspectorRect.rows &&
        Math.abs(frame.pointer.x - inspectorRect.x) <= 1;

      // Determine which user prompt anchor aligns with the current transcript viewport
      let activePromptId: string | undefined;
      const anchorLine =
        lastTranscriptOffset + Math.min(3, Math.floor(Math.max(1, lastTranscriptViewportRows) / 3));
      for (const item of lastMergedItems) {
        if (item.kind !== "user") continue;
        if (lastTranscriptAtEnd) {
          activePromptId = item.id;
          continue;
        }
        const row = transcriptView.itemStartRow(item.id, lastMergedItems, lastNoticeRowCount);
        if (row !== undefined && row <= anchorLine) {
          activePromptId = item.id;
        } else if (activePromptId === undefined) {
          activePromptId = item.id;
        }
      }

      lastInspectorResult = drawInspectorPanel(frame, inspectorRect, {
        theme: activeTheme,
        status: state.status,
        history: lastMergedItems,
        banner: options.banner,
        approvals: approvalBadge,
        smoothedContextRatio,
        smoothedUsedTokens,
        activePromptId,
        outlineOffset: inspectorOutlineOffset,
        hasMoreHistory: pagedHistory.hasMore,
        loadingOlderHistory: pagedHistory.loading,
        borderHovered,
        draggingBorder: inspectorDraggingBorder,
        bottomPadRows,
        regions: modalOpen ? undefined : regions,
        onClose: () => {
          inspectorUserPref = false;
          onRedraw();
        },
        onCycleTheme: () => {
          applyChatTheme(cycleChatTheme(themeName));
        },
        onJumpToItem: (itemId) => {
          const row = transcriptView.itemStartRow(itemId, lastMergedItems, lastNoticeRowCount);
          if (row !== undefined) {
            inspectorOutlineOffset = undefined;
            lastScrollAreaApi?.scrollTo(Math.max(0, row - 1));
            onRedraw();
          }
        },
        onLoadOlderHistory: pagedHistory.hasMore ? loadOlderHistory : undefined,
        onOpenApprovals:
          options.approvalBrowser === undefined
            ? undefined
            : () => {
                openApprovalBrowser(false);
              },
        onOpenSchedule:
          options.scheduleBrowser === undefined
            ? undefined
            : () => {
                openScheduleBrowser();
              },
        onOpenModels:
          options.modelSwitching === undefined
            ? undefined
            : () => {
                openModelPicker();
              },
      });
    } else {
      lastInspectorResult = null;
    }

    // 7. Modal overlays: Approvals / Schedule / CommandPalette / SessionPicker / ModelPicker / Confirm
    if (approvalBrowserView !== null) {
      approvalBrowserView.render(frame, totalRect, activeTheme, {
        openedAtFrameMs: modalOpenedAtFrameMs,
        reducedMotion,
      });
      return;
    }
    if (scheduleBrowserView !== null) {
      scheduleBrowserView.render(frame, totalRect, activeTheme, {
        openedAtFrameMs: modalOpenedAtFrameMs,
        reducedMotion,
      });
      return;
    }

    if (commandPaletteOpen) {
      commandPalette.render(
        frame,
        buildCommandPaletteItems(),
        activeTheme,
        reducedMotion,
        modalOpenedAtFrameMs,
      );
      return;
    }

    if (sessionPicker !== undefined) {
      const currentPicker = sessionPicker;
      lastSessionPickerRender = renderSessionPicker(frame, currentPicker, {
        theme: activeTheme,
        reducedMotion,
        openedAtFrameMs: modalOpenedAtFrameMs,
        highlightSpring: pickerHighlightSpring,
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
        theme: activeTheme,
        reducedMotion,
        openedAtFrameMs: modalOpenedAtFrameMs,
        highlightSpring: pickerHighlightSpring,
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
        activeTheme,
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
      const inBox = pointInRect(key.mouse.x, key.mouse.y, rendered.boxRect);
      const inList =
        key.mouse.x >= x && key.mouse.x < x + columns && key.mouse.y >= y && key.mouse.y < y + rows;
      if (key.mouse.action === "press" && key.mouse.button === "left" && !inBox) {
        handlers.onCancel();
        return true;
      }
      if (key.mouse.action === "move") {
        if (inList) {
          onRedraw();
        }
        return true;
      }
      if (inBox && key.mouse.action === "scroll-up") {
        handlers.onMove(-1);
        return true;
      }
      if (inBox && key.mouse.action === "scroll-down") {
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

    // 2. Modal CommandPalette / SessionPicker / ModelPicker
    if (commandPaletteOpen) {
      return commandPalette.handleKey(key);
    }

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

    // 3.5 Modern GUI pointer hover, inspector resize drag & direct-manipulation clicks
    if (key.mouse !== undefined) {
      if (
        (key.mouse.action === "scroll-up" || key.mouse.action === "scroll-down") &&
        lastInspectorResult?.outlineRect !== null &&
        lastInspectorResult !== null &&
        pointInRect(key.mouse.x, key.mouse.y, lastInspectorResult.outlineRect)
      ) {
        if (lastInspectorResult.outlineMaxOffset > 0) {
          const currentOffset = inspectorOutlineOffset ?? lastInspectorResult.outlineMaxOffset;
          const delta = key.mouse.action === "scroll-up" ? -2 : 2;
          inspectorOutlineOffset = Math.max(
            0,
            Math.min(lastInspectorResult.outlineMaxOffset, currentOffset + delta),
          );
          onRedraw();
        }
        return true;
      }
      if (
        (key.mouse.action === "scroll-up" || key.mouse.action === "scroll-down") &&
        lastTranscriptRect !== null &&
        pointInRect(key.mouse.x, key.mouse.y, lastTranscriptRect)
      ) {
        showScrollbarTemporarily();
        return false;
      }
      if (inspectorDraggingBorder) {
        if (key.mouse.action === "drag" || key.mouse.action === "move") {
          const maxCols = Math.max(
            INSPECTOR_MIN_WIDTH,
            Math.min(INSPECTOR_MAX_WIDTH, Math.floor(frame.rect.columns * 0.38)),
          );
          const nextWidth = frame.rect.columns - key.mouse.x;
          inspectorTargetWidth = Math.max(INSPECTOR_MIN_WIDTH, Math.min(maxCols, nextWidth));
          onRedraw();
          return true;
        }
        if (key.mouse.action === "release") {
          inspectorDraggingBorder = false;
          onRedraw();
          return true;
        }
      }
      if (key.mouse.action === "move") {
        const hoverChanged = regions.updateHover(key.mouse.x, key.mouse.y);
        const nearInspectorBorder =
          lastInspectorRect !== null &&
          key.mouse.y >= lastInspectorRect.y &&
          key.mouse.y < lastInspectorRect.y + lastInspectorRect.rows &&
          Math.abs(key.mouse.x - lastInspectorRect.x) <= 1;
        if (hoverChanged || nearInspectorBorder) {
          onRedraw();
        }
        return false;
      }
      if (key.mouse.action === "press" && key.mouse.button === "left") {
        if (
          lastInspectorRect !== null &&
          key.mouse.y >= lastInspectorRect.y &&
          key.mouse.y < lastInspectorRect.y + lastInspectorRect.rows &&
          Math.abs(key.mouse.x - lastInspectorRect.x) <= 1
        ) {
          inspectorDraggingBorder = true;
          capturePointer(
            frame,
            (captured) => {
              const ev = captured.mouse;
              if (!ev) return false;
              if (ev.action === "drag" || ev.action === "move") {
                const maxCols = Math.max(
                  INSPECTOR_MIN_WIDTH,
                  Math.min(INSPECTOR_MAX_WIDTH, Math.floor(frame.rect.columns * 0.38)),
                );
                const nextWidth = frame.rect.columns - ev.x;
                inspectorTargetWidth = Math.max(INSPECTOR_MIN_WIDTH, Math.min(maxCols, nextWidth));
                onRedraw();
                return true;
              }
              if (ev.action === "release") {
                inspectorDraggingBorder = false;
                onRedraw();
                return true;
              }
              return false;
            },
            {
              button: "left",
              cancelOnEscape: true,
              onCancel: () => {
                inspectorDraggingBorder = false;
                onRedraw();
              },
            },
          );
          onRedraw();
          return true;
        }
        const insideTranscript =
          lastTranscriptRect !== null && pointInRect(key.mouse.x, key.mouse.y, lastTranscriptRect);
        const onJumpBtn =
          lastJumpBottomRect !== null && pointInRect(key.mouse.x, key.mouse.y, lastJumpBottomRect);
        if (!insideTranscript || onJumpBtn) {
          if (regions.dispatchClick(key.mouse.x, key.mouse.y)) {
            return true;
          }
        }
      }
    }

    if (key.ctrl && !key.alt && key.name === "char" && key.text.toLowerCase() === "k") {
      openCommandPalette();
      return true;
    }

    if (key.ctrl && !key.alt && key.name === "char" && key.text === "\\") {
      toggleInspector();
      return true;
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
      cycleThinkingStep(key.text === "." ? 1 : -1);
      return true;
    }

    if (key.name === "pageup" || key.name === "pagedown") {
      const scrolled = lastScrollAreaApi?.scroll(key) ?? false;
      if (scrolled) {
        showScrollbarTemporarily();
        if (lastScrollAreaApi?.isAtStart()) {
          loadOlderHistory();
        }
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
    if (scrollbarHideTimer !== undefined) {
      clearTimeout(scrollbarHideTimer);
      scrollbarHideTimer = undefined;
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

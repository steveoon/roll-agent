import type { TerminalAgentStatus } from "../terminal-agent-status.ts";
import { ConnectionNotice } from "./connection-notice.ts";
import { runFastModeCommand, type ChatFastModeControl } from "../fast-mode.ts";
import type { ChatNotice } from "../notice.ts";
import type { ChatConnection } from "../../../runtime-host/chatgpt-connection.ts";
import { useChatConnection } from "./use-chat-connection.ts";
import { randomUUID } from "node:crypto";
import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Box, Text, useInput, useStdout, useWindowSize } from "ink";
import type { AgentSession, ContextWindowSource } from "@roll-agent/runtime";
import type { ThinkingLevel } from "../../../llm/providers.ts";
import { isThinkingLevel, legacyThinkingLevels } from "../../../llm/thinking-levels.ts";
import type { ChatThinkingDisplay } from "../../../config/schema.ts";
import { diffDisplayNotice, resolveDiffDisplayToggle } from "../diff-display.ts";
import { resolveSessionAutoApprove } from "../auto-approve.ts";
import { useSession } from "./use-session.ts";
import { CHAT_PHASES, type HistoryItem } from "./state.ts";
import { StatusLine, type PendingApprovalBadge } from "./status-line.ts";
import { TextPrompt, type TextPromptProps } from "./text-prompt.ts";
import { ConfirmSelect } from "./confirm-select.ts";
import { UserInputForm } from "./user-input-form.ts";
import { SlashPopup } from "./slash-popup.ts";
import { ShortcutsPanel } from "./shortcuts-panel.ts";
import { SessionPicker, type SessionPickerLabels } from "./session-picker.ts";
import { DEFAULT_CHOICE_ITEMS } from "../model-picker-format.ts";
import { formatTokens } from "../../utils/token-format.ts";
import { messagesToHistory } from "./history-from-messages.ts";
import type { SessionPickerItem } from "../session-picker-format.ts";
import {
  buildSkillListLines,
  filterSlashEntries,
  isSlashCommandShaped,
  isSlashCommandToken,
  parseSkillInvocation,
  SLASH_COMMANDS,
} from "./commands.ts";
import { chatRounds, copyTextToClipboard, lastRoundCopyText } from "./clipboard-copy.ts";
import { openSharePreview, type ShareSessionPayload } from "./share.ts";
import { createInMemoryHintFlagStore, type HintFlagStore } from "./hint-flags.ts";
import { bannerTextLine, buildBannerLines, type BannerInfo } from "../banner.ts";
import { cycleThinking } from "./thinking.ts";
import { appendInputHistory } from "./input-history.ts";
import {
  attachmentExists,
  formatAttachmentSize,
  loadPendingAttachment,
  MAX_ATTACHMENT_BYTES,
  parsePastedImagePaths,
  type PendingChatAttachment,
} from "./paste-attachments.ts";
import { readClipboardImage } from "./clipboard-image.ts";
import { resolveTurnActivity } from "./turn-activity.ts";
import { TurnStatusLine } from "./turn-status-line.ts";
import { resolveChatLayout } from "./layout.ts";
import { TranscriptViewport } from "./transcript-viewport.ts";
import { ScheduleBrowser } from "./schedule-browser.ts";
import type { ScheduleBrowserPort } from "../schedule-browser.ts";
import { ApprovalBrowser } from "./approval-browser.ts";
import { formatStartupApprovalNotice, type ScheduleApprovalPort } from "../approval-browser.ts";
import type { TranscriptHistorySource } from "./transcript-history.ts";
import { useTranscriptHistory } from "./use-transcript-history.ts";

export interface ChatSessionSwitching {
  readonly loadItems: (
    currentSessionId: string,
    allProjects?: boolean,
  ) => readonly SessionPickerItem[];
  readonly resume: (threadId: string, assignToCurrentProject?: boolean) => Promise<AgentSession>;
  readonly onRetired: (threadId: string) => void;
}

export interface ChatModelSwitchResult {
  readonly id: string;
  readonly model: string;
  readonly contextWindow: number | undefined;
  readonly contextWindowSource?: ContextWindowSource;
  readonly thinkingLevel?: ThinkingLevel;
}

const CONTEXT_WINDOW_SOURCE_LABELS: Record<ContextWindowSource, string> = {
  override: "配置覆盖",
  catalog: "模型目录",
  rule: "内置规则",
};

export function formatContextWindowNotice(
  window: number | undefined,
  source: ContextWindowSource | undefined,
): string {
  if (window === undefined || source === undefined) {
    return "ctx 未知";
  }
  return `ctx ${formatTokens(window)} · ${CONTEXT_WINDOW_SOURCE_LABELS[source]}`;
}

export interface ChatModelSwitching {
  readonly loadItems: (
    currentModel: string,
  ) => readonly SessionPickerItem[] | Promise<readonly SessionPickerItem[]>;
  readonly getThinkingLevels?: (input: string) => Promise<readonly ThinkingLevel[]>;
  readonly switchTo: (
    input: string,
    thinkingLevel?: ThinkingLevel,
  ) => Promise<ChatModelSwitchResult>;
  readonly setAsDefault: (id: string) => Promise<string>;
}

export interface ChatAppProps {
  readonly terminalAgentStatus?: TerminalAgentStatus;
  readonly getStatus?: () => string;
  readonly viewConversation?: (threadId: string) => string;
  readonly fastMode?: ChatFastModeControl;
  readonly beforeSend?: (signal: AbortSignal) => Promise<void>;
  readonly connection?: ChatConnection;
  readonly session: AgentSession;
  readonly model: string;
  readonly initialHistory?: readonly HistoryItem[];
  readonly historySource?: TranscriptHistorySource;
  readonly banner?: BannerInfo;
  readonly initialThinkingLevel?: ThinkingLevel;
  readonly initialThinkingDisplay?: ChatThinkingDisplay;
  readonly initialAutoApprove?: boolean;
  readonly resolveAutoApprove?: (session: AgentSession) => boolean;
  readonly onThinkingChange?: (level: ThinkingLevel) => void;
  readonly getThinkingLevels?: () => readonly ThinkingLevel[];
  readonly getProvider?: () => string;
  readonly onUserSubmit: (text: string) => void;
  readonly onExit: () => void;
  readonly copyToClipboard?: (text: string) => Promise<boolean>;
  readonly sharePreview?: (payload: ShareSessionPayload) => Promise<void>;
  readonly hintFlags?: HintFlagStore;
  readonly sessionSwitching?: ChatSessionSwitching;
  readonly modelSwitching?: ChatModelSwitching;
  readonly scheduleBrowser?: ScheduleBrowserPort;
  readonly approvalBrowser?: ScheduleApprovalPort;
}

interface SessionPickerState {
  readonly items: readonly SessionPickerItem[];
  readonly busy: boolean;
  readonly error?: string;
}

const MODEL_PICKER_STAGES = {
  choose: "choose",
  chooseEffort: "choose-effort",
  confirmDefault: "confirm-default",
} as const;
type ModelPickerStage = (typeof MODEL_PICKER_STAGES)[keyof typeof MODEL_PICKER_STAGES];

interface ModelPickerState {
  readonly stage: ModelPickerStage;
  readonly items: readonly SessionPickerItem[];
  readonly busy: boolean;
  readonly loading?: boolean;
  readonly chosenId?: string;
}

const MODEL_PICKER_LABELS: SessionPickerLabels = {
  title: "切换模型",
  summary: (count) => `共 ${String(count)} 个模型`,
  empty: "没有可切换的模型：先在 roll.config.yaml 配置 provider 的 api-key / models",
  select: "Enter 切换",
  busy: "切换中…",
};

const DEFAULT_CHOICE_LABELS: SessionPickerLabels = {
  title: "是否设为默认 LLM？",
  summary: () => "",
  empty: "",
  select: "Enter 确认",
  busy: "写入中…",
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ChatSessionViewProps extends Omit<ChatAppProps, "sessionSwitching"> {
  readonly picker: SessionPickerState | undefined;
  readonly onOpenPicker: (allProjects?: boolean) => boolean;
  readonly onPickerSelect: (threadId: string, assignToCurrentProject?: boolean) => void;
  readonly onPickerCancel: () => void;
  readonly onModelChanged: (model: string, thinkingLevel: ThinkingLevel) => void;
  readonly onScheduleContinue: (session: AgentSession) => void;
  readonly approvalBadge?: PendingApprovalBadge;
  readonly startupApprovalNotice?: string;
  readonly onStartupApprovalNoticeShown?: () => void;
  readonly onRefreshApprovalsCount?: () => void;
}

export const INK_HINTS = "/exit 退出 · Esc 中断 · / 命令 · ? 快捷键";

const SHOW_THINK_SCOPE_HINT = "（仅当前会话生效，/resume 切换会话后按配置重置）";

function reasoningCommandDescription(
  entry: { name: string; description: string },
  local: boolean,
): string {
  return local && (entry.name === "/think" || entry.name === "/effort")
    ? "推理设置跟随 LM Studio；查看服务端设置说明"
    : entry.description;
}

function helpText(fastModeAvailable: boolean, local: boolean): string {
  return [
    ...SLASH_COMMANDS.map(
      (command) => `${command.name} — ${reasoningCommandDescription(command, local)}`,
    ),
    `快捷键: ${fastModeAvailable ? "Ctrl+G 切换 Fast（也可 /fast） · " : ""}Ctrl+T 释放/恢复鼠标 · Ctrl+Y 复制本轮对话`,
  ].join("\n");
}

export function ChatApp(props: ChatAppProps): ReactElement {
  const [activeSession, setActiveSession] = useState(props.session);
  const [activeModel, setActiveModel] = useState(props.model);
  const [activeThinkingLevel, setActiveThinkingLevel] = useState<ThinkingLevel>(
    props.initialThinkingLevel ?? "medium",
  );
  const modelChanged = useCallback((model: string, thinkingLevel: ThinkingLevel) => {
    setActiveModel(model);
    setActiveThinkingLevel(thinkingLevel);
  }, []);
  const changeThinking = useCallback(
    (level: ThinkingLevel) => {
      // Preserve both states when the provider rejects the requested effort.
      props.onThinkingChange?.(level);
      setActiveThinkingLevel(level);
    },
    [props.onThinkingChange],
  );
  const [sessionHistory, setSessionHistory] = useState<readonly HistoryItem[] | undefined>(
    props.initialHistory,
  );
  const [picker, setPicker] = useState<SessionPickerState | undefined>(undefined);
  const retiringRef = useRef<AgentSession | undefined>(undefined);
  const sessionSwitching = props.sessionSwitching;

  useEffect(() => {
    const retiring = retiringRef.current;
    if (retiring === undefined || retiring === activeSession) return;
    retiringRef.current = undefined;
    retiring
      .close()
      .then(() => sessionSwitching?.onRetired(retiring.id))
      .catch((error: unknown) => {
        process.stderr.write(`原会话清理未完成：${errorText(error)}\n`);
      });
  }, [activeSession, sessionSwitching]);

  const openPicker = useCallback(
    (allProjects = false): boolean => {
      if (sessionSwitching === undefined) {
        return false;
      }
      setPicker({ items: sessionSwitching.loadItems(activeSession.id, allProjects), busy: false });
      return true;
    },
    [sessionSwitching, activeSession],
  );

  const cancelPicker = useCallback(() => {
    setPicker(undefined);
  }, []);

  const selectSession = useCallback(
    (threadId: string, assignToCurrentProject?: boolean) => {
      if (sessionSwitching === undefined) {
        return;
      }
      if (threadId === activeSession.id && !assignToCurrentProject) {
        setPicker(undefined);
        return;
      }
      setPicker((current) =>
        current === undefined ? current : { items: current.items, busy: true },
      );
      sessionSwitching.resume(threadId, assignToCurrentProject).then(
        (next) => {
          if (next === activeSession) {
            setPicker(undefined);
            return;
          }
          props.terminalAgentStatus?.resetSession();
          retiringRef.current = activeSession;
          setSessionHistory(
            props.historySource ? undefined : messagesToHistory(next.getMessages()),
          );
          setActiveSession(next);
          setPicker(undefined);
        },
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          setPicker((current) =>
            current === undefined ? current : { items: current.items, busy: false, error: message },
          );
        },
      );
    },
    [sessionSwitching, activeSession, props.historySource, props.terminalAgentStatus],
  );

  const sessionAutoApprove = props.resolveAutoApprove
    ? props.resolveAutoApprove(activeSession)
    : resolveSessionAutoApprove(props.initialAutoApprove === true, activeSession);

  const [approvalBadge, setApprovalBadge] = useState<PendingApprovalBadge>({
    pendingCount: 0,
    uncertainCount: 0,
  });
  const [startupApprovalNotice, setStartupApprovalNotice] = useState<string | undefined>(undefined);
  const startupApprovalShownRef = useRef(false);
  const approvalMountedRef = useRef(true);
  const approvalRequestRef = useRef(0);

  useEffect(() => {
    approvalMountedRef.current = true;
    return () => {
      approvalMountedRef.current = false;
    };
  }, []);

  const refreshApprovalsCount = useCallback(
    (announceStartup = false) => {
      const port = props.approvalBrowser;
      if (port === undefined) return;
      const requestId = ++approvalRequestRef.current;
      port
        .countActionable()
        .then((summary) => {
          if (!approvalMountedRef.current || requestId !== approvalRequestRef.current) return;
          setApprovalBadge({
            pendingCount: summary.pendingCount,
            uncertainCount: summary.uncertainCount,
          });
          if (announceStartup && !startupApprovalShownRef.current) {
            const text = formatStartupApprovalNotice(summary);
            if (text !== undefined) {
              setStartupApprovalNotice(text);
            }
          }
        })
        .catch(() => {
          /* Best-effort status badge & startup notice: never interrupt chat. */
        });
    },
    [props.approvalBrowser],
  );

  useEffect(() => {
    refreshApprovalsCount(true);
  }, [refreshApprovalsCount]);

  const handleStartupApprovalNoticeShown = useCallback(() => {
    startupApprovalShownRef.current = true;
    setStartupApprovalNotice(undefined);
  }, []);

  const handleRefreshApprovalsCount = useCallback(() => {
    refreshApprovalsCount(false);
  }, [refreshApprovalsCount]);

  return h(ChatSessionView, {
    key: activeSession.id,
    session: activeSession,
    model: activeModel,
    onUserSubmit: props.onUserSubmit,
    onExit: props.onExit,
    ...(sessionHistory !== undefined ? { initialHistory: sessionHistory } : {}),
    ...(props.historySource === undefined ? {} : { historySource: props.historySource }),
    ...(props.banner !== undefined ? { banner: props.banner } : {}),
    initialThinkingLevel: activeThinkingLevel,
    ...(props.initialThinkingDisplay !== undefined
      ? { initialThinkingDisplay: props.initialThinkingDisplay }
      : {}),
    initialAutoApprove: sessionAutoApprove,
    onThinkingChange: changeThinking,
    ...(props.getProvider ? { getProvider: props.getProvider } : {}),
    ...(props.getThinkingLevels !== undefined
      ? { getThinkingLevels: props.getThinkingLevels }
      : {}),
    ...(props.sharePreview ? { sharePreview: props.sharePreview } : {}),
    ...(props.copyToClipboard !== undefined ? { copyToClipboard: props.copyToClipboard } : {}),
    ...(props.hintFlags !== undefined ? { hintFlags: props.hintFlags } : {}),
    ...(props.modelSwitching !== undefined ? { modelSwitching: props.modelSwitching } : {}),
    ...(props.connection ? { connection: props.connection } : {}),
    ...(props.fastMode ? { fastMode: props.fastMode } : {}),
    ...(props.beforeSend ? { beforeSend: props.beforeSend } : {}),
    ...(props.terminalAgentStatus ? { terminalAgentStatus: props.terminalAgentStatus } : {}),
    ...(props.getStatus ? { getStatus: props.getStatus } : {}),
    ...(props.viewConversation ? { viewConversation: props.viewConversation } : {}),
    ...(props.scheduleBrowser !== undefined ? { scheduleBrowser: props.scheduleBrowser } : {}),
    ...(props.approvalBrowser !== undefined
      ? {
          approvalBrowser: props.approvalBrowser,
          approvalBadge,
          onStartupApprovalNoticeShown: handleStartupApprovalNoticeShown,
          onRefreshApprovalsCount: handleRefreshApprovalsCount,
        }
      : {}),
    ...(startupApprovalNotice === undefined ? {} : { startupApprovalNotice }),
    picker,
    onOpenPicker: openPicker,
    onPickerSelect: selectSession,
    onPickerCancel: cancelPicker,
    onModelChanged: modelChanged,
    onScheduleContinue: (next: AgentSession) => {
      props.terminalAgentStatus?.resetSession();
      retiringRef.current = activeSession;
      setSessionHistory(props.historySource ? undefined : messagesToHistory(next.getMessages()));
      setActiveSession(next);
    },
  });
}

function ChatSessionView(props: ChatSessionViewProps): ReactElement {
  const { session, model, onUserSubmit, onExit } = props;
  const connection = useChatConnection(props.connection);
  const fastModeAvailable = props.fastMode?.isAvailable() ?? false;
  const windowSize = useWindowSize();
  const layout = resolveChatLayout(windowSize.columns, windowSize.rows);
  const contextWindow = session.getContextWindow();
  const submittedAttachments = useRef<readonly PendingChatAttachment[]>([]);
  const availableSkills = session.getSkillSummaries();
  const archivedHistory = useTranscriptHistory(session.id, props.historySource);
  const initialHistory = props.historySource ? archivedHistory.items : (props.initialHistory ?? []);
  const [inputHistory, setInputHistory] = useState<readonly string[]>(() =>
    initialHistory.reduce<readonly string[]>(
      (history, item) => (item.kind === "user" ? appendInputHistory(history, item.text) : history),
      [],
    ),
  );
  const rememberInput = useCallback((text: string): void => {
    setInputHistory((history) => appendInputHistory(history, text));
  }, []);
  const {
    state,
    submit,
    compact,
    cancel,
    resolveConfirm,
    resolveUserInput,
    setDraft,
    setThinking,
    setModel,
    setThinkingDisplay,
    setDiffDisplay,
    setAutoMode,
    toggleAutoMode,
    commitHistory,
  } = useSession(session, {
    ...(props.beforeSend ? { beforeSend: props.beforeSend } : {}),
    ...(props.terminalAgentStatus ? { terminalAgentStatus: props.terminalAgentStatus } : {}),
    onPreparationCancelled: () => setAttachments(submittedAttachments.current),
    model,
    contextWindow,
    ...(!props.historySource && props.initialHistory
      ? { initialHistory: props.initialHistory }
      : {}),
    ...(props.initialThinkingLevel ? { initialThinkingLevel: props.initialThinkingLevel } : {}),
    ...(props.initialThinkingDisplay
      ? { initialThinkingDisplay: props.initialThinkingDisplay }
      : {}),
    ...(props.initialAutoApprove !== undefined
      ? { initialAutoApprove: props.initialAutoApprove }
      : {}),
    ...(props.onThinkingChange ? { onThinkingChange: props.onThinkingChange } : {}),
  });
  // Child input effects have mounted before this parent effect runs. A render() return
  // alone is not readiness; do not announce idle before keyboard listeners exist.
  useEffect(() => {
    props.terminalAgentStatus?.ready();
  }, [props.terminalAgentStatus]);
  const displayHistory = useMemo(
    () => [...archivedHistory.items, ...state.history],
    [archivedHistory.items, state.history],
  );

  useEffect(() => {
    const synchronizeWindow = () => setModel(model, session.getContextWindow());
    synchronizeWindow();
    return props.connection?.subscribe(synchronizeWindow);
  }, [props.connection, session, model, setModel]);

  const [modelPicker, setModelPicker] = useState<ModelPickerState | undefined>(undefined);
  const modelPickerRequest = useRef(0);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [approvalsOpen, setApprovalsOpen] = useState<
    { readonly includeHistory: boolean } | undefined
  >(undefined);
  const modelSwitching = props.modelSwitching;

  useEffect(() => {
    if (props.startupApprovalNotice === undefined) return;
    commitHistory({
      kind: "notice",
      id: randomUUID(),
      text: props.startupApprovalNotice,
      tone: "warning",
    });
    props.onStartupApprovalNoticeShown?.();
  }, [props.startupApprovalNotice, props.onStartupApprovalNoticeShown, commitHistory]);
  const notice = (text: string, tone: ChatNotice["tone"] = "warning"): void => {
    commitHistory({ kind: "notice", id: randomUUID(), text, tone });
  };
  const changeFastMode = (argument = ""): void => {
    runFastModeCommand(argument, props.fastMode).then((result) => {
      if (result !== undefined) {
        commitHistory({ kind: "notice", id: randomUUID(), ...result }, true);
      }
    });
  };
  const openModelPicker = (): boolean => {
    if (!modelSwitching) {
      return false;
    }
    const request = ++modelPickerRequest.current;
    setModelPicker({ stage: MODEL_PICKER_STAGES.choose, items: [], busy: true, loading: true });
    Promise.resolve()
      .then(() => modelSwitching.loadItems(state.status.model))
      .then(
        (items) => {
          if (request !== modelPickerRequest.current) return;
          setModel(state.status.model, session.getContextWindow());
          setModelPicker({ stage: MODEL_PICKER_STAGES.choose, items, busy: false });
        },
        (error: unknown) => {
          if (request !== modelPickerRequest.current) return;
          setModelPicker(undefined);
          notice(`加载模型失败：${errorText(error)}`);
        },
      );
    return true;
  };
  const localThinking = props.getProvider?.() === "lmstudio";
  const localThinkingNotice = () =>
    notice(
      "推理强度跟随 LM Studio。在 LM Studio 设置 Thinking 和 Reasoning Budget；/show-think on 仅展开已返回的思考文本。",
      "info",
    );
  const thinkingLevels = (): readonly ThinkingLevel[] =>
    props.getThinkingLevels?.() ?? legacyThinkingLevels;
  const switchModelTo = (input: string, chosenEffort?: ThinkingLevel): void => {
    if (!modelSwitching) {
      notice("当前界面不支持切换模型");
      return;
    }
    setModelPicker((current) => ({
      stage: MODEL_PICKER_STAGES.choose,
      items: current?.items ?? [],
      busy: true,
    }));
    const request = ++modelPickerRequest.current;
    const prepare = async (): Promise<ChatModelSwitchResult | undefined> => {
      if (chosenEffort === undefined && modelSwitching.getThinkingLevels !== undefined) {
        const levels = await modelSwitching.getThinkingLevels(input);
        if (request !== modelPickerRequest.current) return undefined;
        if (!levels.includes(state.status.thinkingLevel)) {
          if (levels.length === 0) throw new Error("目标模型没有可用推理档位");
          setModelPicker({
            stage: MODEL_PICKER_STAGES.chooseEffort,
            items: levels.map((level) => ({
              id: level,
              title: level,
              meta: "选择后应用模型与推理强度",
            })),
            chosenId: input,
            busy: false,
          });
          return undefined;
        }
      }
      return modelSwitching.switchTo(input, chosenEffort);
    };
    prepare().then(
      (result) => {
        if (result === undefined || request !== modelPickerRequest.current) return;
        setModel(result.model, result.contextWindow, result.thinkingLevel);
        props.onModelChanged(result.model, result.thinkingLevel ?? state.status.thinkingLevel);
        notice(
          `已切换到 ${result.id}（${formatContextWindowNotice(result.contextWindow, result.contextWindowSource)}，仅本次 roll chat 生效）`,
          "info",
        );
        setModelPicker({
          stage: MODEL_PICKER_STAGES.confirmDefault,
          items: result.id.startsWith("chatgpt/")
            ? DEFAULT_CHOICE_ITEMS.map((item) =>
                item.id === "set-default"
                  ? { ...item, meta: "聊天及定时任务使用订阅；Runtime 服务 / Companion 暂不可用" }
                  : item,
              )
            : DEFAULT_CHOICE_ITEMS,
          busy: false,
          chosenId: result.id,
        });
      },
      (error: unknown) => {
        if (request !== modelPickerRequest.current) return;
        setModelPicker(undefined);
        notice(`切换模型失败：${errorText(error)}`);
      },
    );
  };
  const onModelPickerSelect = (id: string): void => {
    if (!modelSwitching || modelPicker === undefined) {
      return;
    }
    if (modelPicker.stage === MODEL_PICKER_STAGES.choose) {
      switchModelTo(id);
      return;
    }
    const chosenId = modelPicker.chosenId;
    if (modelPicker.stage === MODEL_PICKER_STAGES.chooseEffort) {
      if (chosenId !== undefined && isThinkingLevel(id)) switchModelTo(chosenId, id);
      return;
    }
    if (id !== "set-default" || chosenId === undefined) {
      setModelPicker(undefined);
      return;
    }
    setModelPicker({ ...modelPicker, busy: true });
    modelSwitching.setAsDefault(chosenId).then(
      (text) => {
        setModelPicker(undefined);
        notice(text, "info");
      },
      (error: unknown) => {
        setModelPicker(undefined);
        notice(`写入默认 LLM 失败：${errorText(error)}`);
      },
    );
  };

  const animateBanner = props.banner !== undefined && initialHistory.length === 0;
  const [bannerSettled, setBannerSettled] = useState(!animateBanner);
  const handleBannerSettled = useCallback(() => {
    setBannerSettled(true);
  }, []);
  const bannerLines =
    props.banner === undefined
      ? undefined
      : buildBannerLines(props.banner, layout.columns, { hints: INK_HINTS });
  const [selected, setSelected] = useState(0);
  const [mouseTracking, setMouseTracking] = useState(true);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [tip, setTip] = useState<string | undefined>(undefined);
  const fallbackHintFlagsRef = useRef<HintFlagStore | undefined>(undefined);
  fallbackHintFlagsRef.current ??= createInMemoryHintFlagStore();
  const hintFlags = props.hintFlags ?? fallbackHintFlagsRef.current;
  const { stdout } = useStdout();
  const copyLastRound = (): void => {
    const text = lastRoundCopyText(displayHistory);
    if (text === undefined) {
      notice("暂无可复制的消息", "info");
      return;
    }
    const copy = props.copyToClipboard ?? ((value: string) => copyTextToClipboard(value, stdout));
    copy(text).then((ok) => {
      commitHistory({
        kind: "notice",
        id: randomUUID(),
        text: ok ? "已复制本轮对话" : "复制失败,请重试",
        tone: ok ? "info" : "warning",
      });
    });
  };
  const slashActive = state.phase === CHAT_PHASES.idle && isSlashCommandShaped(state.draft);
  const slashPopupActive =
    slashActive && isSlashCommandToken(state.draft.split(/\s+/).at(-1) ?? "");
  const shortcutsVisible =
    shortcutsOpen && state.phase === CHAT_PHASES.idle && state.draft.length === 0;

  useEffect(() => {
    if (state.draft.length > 0 || state.phase !== CHAT_PHASES.idle) {
      setShortcutsOpen(false);
    }
  }, [state.draft, state.phase]);

  useEffect(() => {
    if (
      !hintFlags.isShown("copy-round") &&
      state.phase === CHAT_PHASES.idle &&
      state.history.some((item) => item.kind === "assistant")
    ) {
      hintFlags.markShown("copy-round");
      setTip("Ctrl+Y 复制本轮对话 · /share 生成分享图片");
    }
  }, [state.phase, state.history, hintFlags]);

  const handleWheelScroll = useCallback(() => {
    if (!hintFlags.isShown("mouse-release")) {
      hintFlags.markShown("mouse-release");
      setTip("Ctrl+T 释放鼠标后可直接选中复制");
    }
  }, [hintFlags]);
  const matches = slashPopupActive
    ? filterSlashEntries(state.draft, availableSkills).map((entry) =>
        localThinking && entry.kind === "command"
          ? { ...entry, description: reasoningCommandDescription(entry, true) }
          : entry,
      )
    : [];
  const maxIndex = Math.max(matches.length - 1, 0);
  const selectedIndex = Math.min(selected, maxIndex);

  useInput((input, key) => {
    if (
      props.picker !== undefined ||
      modelPicker !== undefined ||
      scheduleOpen ||
      approvalsOpen !== undefined
    ) {
      return;
    }
    if (state.phase === CHAT_PHASES.userInput) {
      if (layout.tooSmall && key.escape && !key.meta && state.pendingUserInput !== undefined) {
        resolveUserInput(state.pendingUserInput.requestId, {
          status: "cancelled",
          reason: "用户取消",
        });
      }
      return;
    }
    if (state.phase === CHAT_PHASES.busy && key.escape && !key.meta) {
      cancel();
    } else if (key.ctrl && !key.meta && !key.shift && input === "g") {
      if (
        fastModeAvailable &&
        state.phase === CHAT_PHASES.idle &&
        !layout.tooSmall &&
        (key.eventType === undefined || key.eventType === "press")
      ) {
        changeFastMode();
      }
    } else if (key.tab && key.shift) {
      toggleAutoMode();
    } else if (localThinking && key.meta && (input === "." || input === ",")) {
      localThinkingNotice();
    } else if (key.meta && input === ".") {
      setThinking(cycleThinking(state.status.thinkingLevel, 1, thinkingLevels()));
    } else if (key.meta && input === ",") {
      setThinking(cycleThinking(state.status.thinkingLevel, -1, thinkingLevels()));
    } else if (key.ctrl && input === "t") {
      setMouseTracking((current) => !current);
    } else if (key.ctrl && input === "y") {
      copyLastRound();
    } else if (key.escape && !key.meta && shortcutsOpen) {
      setShortcutsOpen(false);
    }
  });

  const [attachments, setAttachments] = useState<readonly PendingChatAttachment[]>([]);

  const handlePasteText = useCallback(
    (pasted: string): boolean => {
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
          commitHistory({ kind: "notice", id: randomUUID(), text: result.message });
        }
      }
      if (loaded.length === 0) {
        return false;
      }
      setAttachments((current) => [...current, ...loaded]);
      return true;
    },
    [commitHistory],
  );

  const removeLastAttachment = useCallback(() => {
    setAttachments((current) => current.slice(0, -1));
  }, []);

  const [clipboardPending, setClipboardPending] = useState(false);
  const clipboardBusyRef = useRef(false);
  const clipboardCounterRef = useRef(0);
  const attachmentEpochRef = useRef(0);
  const handleClipboardImage = useCallback(() => {
    if (clipboardBusyRef.current) {
      return;
    }
    clipboardBusyRef.current = true;
    setClipboardPending(true);
    const epoch = attachmentEpochRef.current;
    const notice = (text: string): void => {
      commitHistory({ kind: "notice", id: randomUUID(), text });
    };
    readClipboardImage().then((result) => {
      clipboardBusyRef.current = false;
      setClipboardPending(false);
      if (epoch !== attachmentEpochRef.current) {
        notice("剪贴板图像在消息发送后才读取完成，已丢弃；如需附上请再按一次 Ctrl+V");
        return;
      }
      if (result.kind === "file") {
        const loaded = loadPendingAttachment(result.path);
        if (loaded.ok) {
          setAttachments((current) => [...current, loaded.attachment]);
        } else {
          notice(loaded.message);
        }
        return;
      }
      if (result.kind === "image") {
        const bytes = Buffer.from(result.data, "base64").length;
        if (bytes > MAX_ATTACHMENT_BYTES) {
          notice(
            `剪贴板图像超过 ${formatAttachmentSize(MAX_ATTACHMENT_BYTES)} 上限（实际 ${formatAttachmentSize(bytes)}）`,
          );
          return;
        }
        clipboardCounterRef.current += 1;
        setAttachments((current) => [
          ...current,
          {
            name: `剪贴板图像${String(clipboardCounterRef.current)}.png`,
            path: "",
            sizeLabel: formatAttachmentSize(bytes),
            data: result.data,
            mediaType: result.mediaType,
          },
        ]);
        return;
      }
      if (result.kind === "none") {
        notice("剪贴板中没有图像");
        return;
      }
      if (result.kind === "unsupported") {
        notice("当前平台暂不支持剪贴板图像粘贴");
        return;
      }
      notice(`读取剪贴板失败: ${result.message}`);
    });
  }, [commitHistory]);

  const handleSubmit = (raw: string): void => {
    const text = raw.trim();
    setTip(undefined);
    if (text.length === 0 && attachments.length === 0) {
      setDraft("");
      return;
    }
    if (text.length > 0) {
      rememberInput(text);
    }
    // banner 需先于首条消息落入 Static，否则顺序颠倒
    handleBannerSettled();
    onUserSubmit(text.length > 0 ? text : "[图片]");
    submittedAttachments.current = attachments;
    submit(text, attachments);
    attachmentEpochRef.current += 1;
    setAttachments([]);
  };

  const runSlash: TextPromptProps["onSlashRun"] = (raw, replaceDraft) => {
    handleBannerSettled();
    setTip(undefined);
    replaceDraft("");
    const text = raw.trim();
    rememberInput(text);
    const parts = text.split(/\s+/);
    const name = parts[0] ?? "";
    const arg = (parts[1] ?? "").toLowerCase();
    const level = state.status.thinkingLevel;
    if (name === "/reconnect") {
      if (props.connection) {
        // The live failed snapshot owns recovery feedback; never append duplicate history.
        props.connection.retry().catch(() => {});
      } else notice("当前连接无需 ChatGPT 授权恢复。", "info");
      return;
    }
    if (name === "/fast") {
      changeFastMode(parts.slice(1).join(" "));
      return;
    }
    if (name === "/compact") {
      compact();
      return;
    }
    if (localThinking && (name === "/think" || name === "/effort")) {
      localThinkingNotice();
      return;
    }
    if (name === "/think") {
      if (arg === "off") {
        setThinking("off");
      } else if (arg === "on") {
        setThinking(level === "off" ? "medium" : level);
      } else {
        setThinking(level === "off" ? "medium" : "off");
      }
      return;
    }
    if (name === "/effort") {
      const levels = thinkingLevels();
      if (arg === "") {
        notice(`当前推理强度：${level}；可选档位：${levels.join(" · ") || "无"}`, "info");
      } else if (arg !== "off" && isThinkingLevel(arg) && levels.includes(arg)) {
        setThinking(arg);
      } else {
        commitHistory({
          kind: "notice",
          id: randomUUID(),
          text: `用法: /effort ${levels.filter((item) => item !== "off").join(" | ")}；/think off 请求关闭推理`,
        });
      }
      return;
    }
    if (name === "/model") {
      const target = parts.slice(1).join(" ").trim();
      if (target.length === 0) {
        if (!openModelPicker()) {
          notice("当前界面不支持切换模型");
        }
        return;
      }
      switchModelTo(target);
      return;
    }
    if (name === "/show-think") {
      const next: ChatThinkingDisplay =
        arg === "on" || arg === "expanded"
          ? "expanded"
          : arg === "off" || arg === "collapsed"
            ? "collapsed"
            : state.thinkingDisplay === "collapsed"
              ? "expanded"
              : "collapsed";
      setThinkingDisplay(next);
      commitHistory({
        kind: "notice",
        id: randomUUID(),
        tone: "info",
        text:
          next === "expanded"
            ? `已完成的思考将完整显示${SHOW_THINK_SCOPE_HINT}`
            : `已完成的思考将折叠为一行摘要，/show-think on 可恢复完整显示${SHOW_THINK_SCOPE_HINT}`,
      });
      return;
    }
    if (name === "/diff") {
      const next = resolveDiffDisplayToggle(arg, state.diffDisplay);
      setDiffDisplay(next);
      notice(diffDisplayNotice(next), "info");
      return;
    }
    if (name === "/auto") {
      if (arg === "on") {
        setAutoMode(true);
      } else if (arg === "off") {
        setAutoMode(false);
      } else {
        toggleAutoMode();
      }
      return;
    }
    if (name === "/skills") {
      const [header, ...rows] = buildSkillListLines(availableSkills, layout.contentWidth);
      commitHistory({
        kind: "banner",
        id: randomUUID(),
        lines: [
          bannerTextLine(header ?? ""),
          ...rows.map((row) => bannerTextLine(row, { dim: true })),
        ],
      });
      return;
    }
    if (name === "/share") {
      if (parts.length !== 1) {
        notice("用法: /share");
        return;
      }
      const rounds = chatRounds(displayHistory);
      if (rounds.length === 0) {
        notice("暂无可分享的问答", "info");
        return;
      }
      const preview = props.sharePreview ?? openSharePreview;
      preview({ rounds, model: state.status.model }).then(
        () => notice("已在本机浏览器打开分享工作台，请核对内容后再导出。", "info"),
        () => notice("无法打开分享预览，请检查本机浏览器后重试。"),
      );
      return;
    }
    if (name === "/status") {
      notice(props.getStatus?.() ?? "当前入口没有状态信息", "info");
      return;
    }
    if (name === "/view") {
      try {
        notice(props.viewConversation?.(parts[1] ?? "") ?? "当前入口不支持只读查看", "info");
      } catch (error) {
        notice(errorText(error));
      }
      return;
    }
    if (name === "/resume") {
      if (arg !== "" && arg !== "all") {
        notice("用法: /resume [all]");
        return;
      }
      if (!props.onOpenPicker(arg === "all")) {
        commitHistory({ kind: "notice", id: randomUUID(), text: "当前界面不支持会话切换" });
      }
      return;
    }
    if (name === "/schedule") {
      if (props.scheduleBrowser === undefined) {
        notice("当前界面不支持查看定时任务");
      } else {
        setScheduleOpen(true);
      }
      return;
    }
    if (name === "/approvals") {
      if (parts.length > 2 || (arg !== "" && arg !== "all")) {
        notice("用法: /approvals [all]");
        return;
      }
      if (props.approvalBrowser === undefined) {
        notice("当前界面不支持查看定时任务待确认审批");
      } else {
        setApprovalsOpen({ includeHistory: arg === "all" });
      }
      return;
    }
    if (name === "/help") {
      notice(helpText(fastModeAvailable, localThinking), "info");
      return;
    }
    if (name === "/exit") {
      onExit();
      return;
    }
    const invocation = parseSkillInvocation(text, availableSkills);
    if (invocation) {
      if (invocation.prompt.length === 0) {
        replaceDraft(`${invocation.skills.map((skill) => `/${skill.name}`).join(" ")} `);
        return;
      }
      handleSubmit(text);
      return;
    }
    commitHistory({ kind: "notice", id: randomUUID(), text: `未知命令 ${name}` });
    replaceDraft(text);
  };

  const onSlashMove = (direction: 1 | -1): void => {
    setSelected((current) =>
      Math.min(Math.max(Math.min(current, maxIndex) + direction, 0), maxIndex),
    );
  };
  const onSlashComplete = (): void => {
    const entry = matches[selectedIndex];
    if (entry) {
      const tokens = state.draft.split(/\s+/);
      tokens[tokens.length - 1] = entry.name;
      setDraft(`${tokens.join(" ")} `);
      setSelected(0);
    }
  };
  const onSlashRun: TextPromptProps["onSlashRun"] = (raw, replaceDraft) => {
    const token = raw.trim().split(/\s+/, 1)[0] ?? "";
    const exact = SLASH_COMMANDS.some((command) => command.name === token);
    const selectedEntry = matches[selectedIndex];
    if (!exact && selectedEntry?.kind === "skill") {
      const tokens = raw.split(/\s+/);
      tokens[tokens.length - 1] = selectedEntry.name;
      replaceDraft(`${tokens.join(" ")} `);
      setSelected(0);
      return;
    }
    runSlash(exact ? raw : (selectedEntry?.name ?? raw), replaceDraft);
  };

  const footer =
    props.picker !== undefined
      ? h(SessionPicker, {
          items: props.picker.items,
          busy: props.picker.busy,
          ...(props.picker.error !== undefined ? { error: props.picker.error } : {}),
          width: layout.columns,
          maxRows: layout.promptRows + layout.popupRows,
          onSelect: props.onPickerSelect,
          onCancel: props.onPickerCancel,
        })
      : modelPicker !== undefined
        ? h(SessionPicker, {
            items: modelPicker.items,
            busy: modelPicker.busy,
            cancelWhileBusy: modelPicker.loading === true,
            width: layout.columns,
            maxRows: layout.promptRows + layout.popupRows,
            labels:
              modelPicker.stage === MODEL_PICKER_STAGES.choose
                ? modelPicker.loading
                  ? {
                      ...MODEL_PICKER_LABELS,
                      busy: "加载模型… · Esc 取消",
                      empty: "正在获取可用模型…",
                    }
                  : MODEL_PICKER_LABELS
                : modelPicker.stage === MODEL_PICKER_STAGES.chooseEffort
                  ? {
                      ...MODEL_PICKER_LABELS,
                      title: "目标模型不支持当前强度，请选择推理档位",
                      select: "Enter 应用模型与强度",
                    }
                  : DEFAULT_CHOICE_LABELS,
            onSelect: onModelPickerSelect,
            onCancel: () => {
              modelPickerRequest.current++;
              setModelPicker(undefined);
            },
          })
        : state.phase === CHAT_PHASES.confirm && state.pendingConfirm !== undefined
          ? h(ConfirmSelect, {
              key: state.pendingConfirm.approvalId,
              prompt: state.pendingConfirm.prompt,
              args: state.pendingConfirm.args,
              ...(state.pendingConfirm.explanation !== undefined
                ? { explanation: state.pendingConfirm.explanation }
                : {}),
              ...(state.pendingConfirm.sessionGrantLabel !== undefined
                ? { sessionGrantLabel: state.pendingConfirm.sessionGrantLabel }
                : {}),
              ...(state.pendingConfirm.diff !== undefined
                ? { diff: state.pendingConfirm.diff }
                : {}),
              ...(state.pendingConfirm.fullDiff !== undefined
                ? { fullDiff: state.pendingConfirm.fullDiff }
                : {}),
              width: layout.columns,
              maxRows: layout.promptRows + layout.popupRows,
              onDecide: resolveConfirm,
            })
          : state.phase === CHAT_PHASES.userInput && state.pendingUserInput !== undefined
            ? h(UserInputForm, {
                key: state.pendingUserInput.requestId,
                request: state.pendingUserInput,
                width: layout.columns,
                viewportRows: layout.renderRows,
                maxRows: layout.promptRows + layout.popupRows,
                onResolve: (result) => {
                  if (state.pendingUserInput !== undefined) {
                    resolveUserInput(state.pendingUserInput.requestId, result);
                  }
                },
              })
            : h(TextPrompt, {
                value: state.draft,
                width: layout.columns,
                viewportRows: layout.renderRows,
                maxRows: layout.promptRows,
                showHint: layout.showHelp,
                inputHistory,
                disabled: state.phase !== CHAT_PHASES.idle,
                ...(state.phase === CHAT_PHASES.cancelling
                  ? { disabledHint: "中断请求已发送，等待当前活动退出…" }
                  : {}),
                slashActive,
                slashPopupActive,
                mouseTracking,
                ...(tip === undefined ? {} : { tip }),
                onShortcutsToggle: () => {
                  setShortcutsOpen((current) => !current);
                },
                autoApprove: state.status.autoApprove,
                ...(fastModeAvailable ? { fastMode: props.fastMode?.getEnabled() ?? false } : {}),
                attachments,
                attachmentsPending: clipboardPending,
                onChange: setDraft,
                onSubmit: handleSubmit,
                onSlashMove,
                onSlashComplete,
                onSlashRun,
                onPasteText: handlePasteText,
                onRemoveLastAttachment: removeLastAttachment,
                onRequestClipboardImage: handleClipboardImage,
              });
  const turnActivity = resolveTurnActivity(state);

  if (scheduleOpen && props.scheduleBrowser !== undefined) {
    return h(ScheduleBrowser, {
      port: props.scheduleBrowser,
      width: layout.columns,
      height: layout.renderRows,
      onClose: () => setScheduleOpen(false),
      onContinue: props.onScheduleContinue,
    });
  }

  if (approvalsOpen !== undefined && props.approvalBrowser !== undefined) {
    return h(ApprovalBrowser, {
      port: props.approvalBrowser,
      width: layout.columns,
      height: layout.renderRows,
      initialIncludeHistory: approvalsOpen.includeHistory,
      onClose: () => {
        setApprovalsOpen(undefined);
        props.onRefreshApprovalsCount?.();
      },
      ...(props.onRefreshApprovalsCount === undefined
        ? {}
        : { onMutated: props.onRefreshApprovalsCount }),
    });
  }

  if (layout.tooSmall) {
    return h(
      Box,
      {
        width: layout.columns,
        height: layout.renderRows,
        alignItems: "center",
        justifyContent: "center",
        flexDirection: "column",
        overflow: "hidden",
      },
      h(Text, { color: "yellow", bold: true }, "终端窗口过小"),
      h(Text, { dimColor: true }, "请调整到至少 40 × 10；当前会话和草稿已保留"),
    );
  }

  return h(
    Box,
    {
      flexDirection: "column",
      width: layout.columns,
      height: layout.renderRows,
      overflow: "hidden",
    },
    h(TranscriptViewport, {
      width: layout.columns,
      history: displayHistory,
      ...(props.historySource === undefined
        ? {}
        : {
            historyNotice: archivedHistory.notice,
            onLoadOlder:
              archivedHistory.hasMore && !archivedHistory.loading
                ? archivedHistory.loadOlder
                : undefined,
          }),
      live: state.live,
      mouseTracking,
      onWheelScroll: handleWheelScroll,
      thinkingDisplay: state.thinkingDisplay,
      diffDisplay: state.diffDisplay,
      onBannerSettled: handleBannerSettled,
      animateBanner: animateBanner && !bannerSettled,
      navigationBlocked:
        state.phase === CHAT_PHASES.confirm ||
        state.phase === CHAT_PHASES.userInput ||
        slashPopupActive ||
        props.picker !== undefined,
      ...(bannerLines === undefined ? {} : { banner: bannerLines }),
    }),
    h(
      Box,
      { flexShrink: 0, marginTop: turnActivity === undefined ? 0 : 1 },
      turnActivity === undefined
        ? h(StatusLine, {
            status: state.status,
            localThinking,
            width: layout.columns,
            connection,
            ...(props.approvalBadge === undefined ? {} : { approvals: props.approvalBadge }),
          })
        : h(TurnStatusLine, { activity: turnActivity, width: layout.columns, connection }),
    ),
    h(ConnectionNotice, { snapshot: connection, width: layout.columns }),
    slashPopupActive
      ? h(SlashPopup, {
          matches,
          selected: selectedIndex,
          width: layout.columns,
          maxRows: layout.popupRows,
        })
      : shortcutsVisible
        ? h(ShortcutsPanel, {
            width: layout.columns,
            maxRows: layout.popupRows,
            fastModeAvailable,
          })
        : null,
    footer,
  );
}

import type { TerminalAgentStatus } from "../terminal-agent-status.ts";
import type { ChatConnection } from "../../../runtime-host/chatgpt-connection.ts";
import type { ChatFastModeControl } from "../fast-mode.ts";
import { createElement as h } from "react";
import { render } from "ink";
import type { AgentSession } from "@roll-agent/runtime";
import type { ThinkingLevel } from "../../../llm/providers.ts";
import type { ChatThinkingDisplay } from "../../../config/schema.ts";
import { ChatApp, INK_HINTS, type ChatModelSwitching } from "./app.ts";
import { resolveSessionAutoApprove, type ThreadLineageRecord } from "../auto-approve.ts";
import { messagesToHistory } from "./history-from-messages.ts";
import { titleFromMessage } from "../title.ts";
import {
  buildSessionPickerItems,
  type BuildSessionPickerItemsOptions,
} from "../session-picker-format.ts";
import type { BannerInfo } from "../banner.ts";
import { log } from "../../utils/output.ts";
import { createChatTerminalOutput } from "./terminal-output.ts";
import { DISABLE_MOUSE_TRACKING } from "./mouse-input.ts";
import { createFileHintFlagStore } from "./hint-flags.ts";
import type { ScheduleApprovalPort } from "../approval-browser.ts";
import type { ScheduleBrowserPort } from "../schedule-browser.ts";
import {
  createTranscriptHistorySource,
  type TranscriptHistoryStore,
} from "./transcript-history.ts";

export interface InkReplThreadSummary {
  readonly id: string;
  readonly title: string | undefined;
  readonly updatedAt: string;
  readonly workspace?: string;
}

export interface InkReplStore extends Partial<TranscriptHistoryStore> {
  getThread?(threadId: string): ThreadLineageRecord | undefined;
  updateTitle(threadId: string, title: string): void;
  countMessages(threadId: string): number;
  deleteThread(threadId: string, options?: { readonly onlyIfEmpty?: boolean }): void;
  listThreads(options?: {
    readonly origin?: "interactive";
    readonly workspace?: string | null;
  }): readonly InkReplThreadSummary[];
}

export interface RunInkReplOptions {
  readonly terminalAgentStatus?: TerminalAgentStatus;
  readonly getStatus?: () => string;
  readonly viewConversation?: (threadId: string) => string;
  readonly workspace?: string;
  readonly allProjects?: boolean;
  readonly occupancy?: BuildSessionPickerItemsOptions["occupancy"];
  readonly fastMode?: ChatFastModeControl;
  readonly beforeSend?: (signal: AbortSignal) => Promise<void>;
  readonly connection?: ChatConnection;
  readonly model: string;
  readonly banner?: BannerInfo;
  readonly initialThinkingLevel?: ThinkingLevel;
  readonly initialThinkingDisplay?: ChatThinkingDisplay;
  readonly initialAutoApprove?: boolean;
  readonly onThinkingChange?: (level: ThinkingLevel) => void;
  readonly getThinkingLevels?: () => readonly ThinkingLevel[];
  readonly getProvider?: () => string;
  readonly onStarted?: () => void;
  readonly signal?: AbortSignal;
  readonly resumeSession?: (
    threadId: string,
    assignToCurrentProject?: boolean,
  ) => Promise<AgentSession>;
  readonly onActiveSessionChange?: (session: AgentSession) => void;
  readonly modelSwitching?: ChatModelSwitching;
  readonly scheduleBrowser?: ScheduleBrowserPort;
  readonly approvalBrowser?: ScheduleApprovalPort;
}

export async function runInkRepl(
  session: AgentSession,
  store: InkReplStore,
  isNewSession: boolean,
  options: RunInkReplOptions,
): Promise<void> {
  let active = session;
  let titled = !isNewSession;
  const initial = { id: session.id, isNew: isNewSession, submitted: false };

  const onUserSubmit = (text: string): void => {
    if (active.id === initial.id) {
      initial.submitted = true;
    }
    if (!titled) {
      store.updateTitle(active.id, titleFromMessage(text));
      titled = true;
    }
  };

  const resumeSession = options.resumeSession;
  const sessionSwitching =
    resumeSession === undefined
      ? undefined
      : {
          loadItems: (currentSessionId: string, allProjects = false) =>
            buildSessionPickerItems(store.listThreads({ origin: "interactive" }), {
              currentSessionId,
              countMessages: (threadId: string) => store.countMessages(threadId),
              now: new Date(),
              ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
              allProjects: allProjects || options.allProjects === true,
              ...(options.occupancy ? { occupancy: options.occupancy } : {}),
            }),
          resume: async (threadId: string, assignToCurrentProject?: boolean) => {
            const next = await resumeSession(threadId, assignToCurrentProject);
            active = next;
            titled =
              store.listThreads().find((thread) => thread.id === next.id)?.title !== undefined;
            options.onActiveSessionChange?.(next);
            return next;
          },
          onRetired: (threadId: string) => {
            if (
              initial.isNew &&
              threadId === initial.id &&
              !initial.submitted &&
              store.countMessages(threadId) === 0
            ) {
              store.deleteThread(threadId, { onlyIfEmpty: true });
            }
          },
        };

  const browserPort = options.scheduleBrowser;
  const scheduleBrowser =
    browserPort === undefined
      ? undefined
      : {
          listTasks: () => browserPort.listTasks(),
          listRuns: (...args: Parameters<ScheduleBrowserPort["listRuns"]>) =>
            browserPort.listRuns(...args),
          inspect: (...args: Parameters<ScheduleBrowserPort["inspect"]>) =>
            browserPort.inspect(...args),
          readTranscript: (...args: Parameters<ScheduleBrowserPort["readTranscript"]>) =>
            browserPort.readTranscript(...args),
          continueRun: async (invocationId: string, attempt: number): Promise<AgentSession> => {
            const next = await browserPort.continueRun(invocationId, attempt);
            active = next;
            titled =
              store.listThreads({ origin: "interactive" }).find((thread) => thread.id === next.id)
                ?.title !== undefined;
            options.onActiveSessionChange?.(next);
            return next;
          },
        };

  if (!options.banner) {
    log.info(`多轮对话已就绪（${INK_HINTS}）`);
  }
  const historySource =
    store.listRecentTranscriptMessages &&
    store.listToolExecutions &&
    store.getTranscriptCompleteness
      ? createTranscriptHistorySource({
          listRecentTranscriptMessages: store.listRecentTranscriptMessages.bind(store),
          listToolExecutions: store.listToolExecutions.bind(store),
          getTranscriptCompleteness: store.getTranscriptCompleteness.bind(store),
        })
      : undefined;
  const priorHistory =
    historySource === undefined ? messagesToHistory(session.getMessages()) : undefined;

  const terminalOutput = createChatTerminalOutput(process.stdout);
  try {
    const instance: ReturnType<typeof render> = render(
      h(ChatApp, {
        session,
        model: options.model,
        onUserSubmit,
        onExit: () => {
          instance.unmount();
        },
        hintFlags: createFileHintFlagStore(),
        ...(priorHistory === undefined ? {} : { initialHistory: priorHistory }),
        ...(historySource === undefined ? {} : { historySource }),
        ...(sessionSwitching === undefined ? {} : { sessionSwitching }),
        ...(options.banner === undefined ? {} : { banner: options.banner }),
        ...(options.initialThinkingLevel
          ? { initialThinkingLevel: options.initialThinkingLevel }
          : {}),
        ...(options.initialThinkingDisplay
          ? { initialThinkingDisplay: options.initialThinkingDisplay }
          : {}),
        ...(options.initialAutoApprove !== undefined
          ? { initialAutoApprove: options.initialAutoApprove }
          : {}),
        resolveAutoApprove: (target) =>
          resolveSessionAutoApprove(options.initialAutoApprove === true, target, store),
        ...(options.onThinkingChange ? { onThinkingChange: options.onThinkingChange } : {}),
        ...(options.getThinkingLevels ? { getThinkingLevels: options.getThinkingLevels } : {}),
        ...(options.getProvider ? { getProvider: options.getProvider } : {}),
        ...(options.modelSwitching ? { modelSwitching: options.modelSwitching } : {}),
        ...(options.connection ? { connection: options.connection } : {}),
        ...(options.fastMode ? { fastMode: options.fastMode } : {}),
        ...(options.beforeSend ? { beforeSend: options.beforeSend } : {}),
        ...(options.terminalAgentStatus
          ? { terminalAgentStatus: options.terminalAgentStatus }
          : {}),
        ...(options.getStatus ? { getStatus: options.getStatus } : {}),
        ...(options.viewConversation ? { viewConversation: options.viewConversation } : {}),
        ...(scheduleBrowser === undefined ? {} : { scheduleBrowser }),
        ...(options.approvalBrowser === undefined
          ? {}
          : { approvalBrowser: options.approvalBrowser }),
      }),
      {
        stdout: terminalOutput.stdout,
        interactive: true,
        alternateScreen: true,
        kittyKeyboard: {
          mode: "auto",
          flags: ["disambiguateEscapeCodes", "reportAlternateKeys"],
        },
      },
    );
    options.onStarted?.();
    const handleAbort = (): void => {
      instance.unmount();
    };
    options.signal?.addEventListener("abort", handleAbort, { once: true });
    if (options.signal?.aborted === true) {
      handleAbort();
    }
    try {
      await instance.waitUntilExit();
    } finally {
      options.signal?.removeEventListener("abort", handleAbort);
    }
  } finally {
    terminalOutput.dispose();
    process.stdout.write(DISABLE_MOUSE_TRACKING);
  }
  await active.close();

  if (
    initial.isNew &&
    active.id === initial.id &&
    !initial.submitted &&
    store.countMessages(active.id) === 0
  ) {
    store.deleteThread(active.id, { onlyIfEmpty: true });
    process.stderr.write("本次会话无消息，未保存\n");
    return;
  }

  const messageCount = active
    .getMessages()
    .filter((message) => message.role === "user" || message.role === "assistant").length;
  process.stderr.write(
    `会话 ${active.id} · ${String(messageCount)} 条消息\n继续：roll chat --session ${active.id}\n`,
  );
}

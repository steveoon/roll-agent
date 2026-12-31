import { basename } from "node:path";
import type { AgentSession } from "@roll-agent/runtime";
import { log } from "../../utils/output.ts";
import { resolveSessionAutoApprove } from "../auto-approve.ts";
import { messagesToHistory } from "../history-from-messages.ts";
import type { FullscreenReplStore, RunFullscreenReplOptions } from "../repl-types.ts";
import { createTranscriptHistorySource } from "../transcript-history.ts";
import type { ScheduleBrowserPort } from "../schedule-browser.ts";
import { buildSessionPickerItems } from "../session-picker-format.ts";
import { ChatSessionRunner } from "../session-runner.ts";
import { titleFromMessage } from "../title.ts";
import { runApp } from "./lib.ts";
import { installFullscreenOutputGuard } from "./stderr-guard.ts";
import { resolveRollChatTheme } from "./theme.ts";
import { createTuiChatApp, TUI_HINTS } from "./tui-app.ts";

export async function runTuiRepl(
  session: AgentSession,
  store: FullscreenReplStore,
  isNewSession: boolean,
  options: RunFullscreenReplOptions,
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
  const scheduleBrowser: ScheduleBrowserPort | undefined =
    browserPort === undefined
      ? undefined
      : {
          listTasks: () => browserPort.listTasks(),
          listRuns: (...args) => browserPort.listRuns(...args),
          inspect: (...args) => browserPort.inspect(...args),
          readTranscript: (...args) => browserPort.readTranscript(...args),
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
    log.info(`多轮对话已就绪（${TUI_HINTS}）`);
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

  const resolveAutoApprove = (target: AgentSession): boolean =>
    resolveSessionAutoApprove(options.initialAutoApprove === true, target, store);

  const runner = new ChatSessionRunner(session, {
    model: options.model,
    contextWindow: session.getContextWindow?.(),
    initialAutoApprove: resolveAutoApprove(session),
    ...(priorHistory === undefined ? {} : { initialHistory: priorHistory }),
    ...(options.initialThinkingLevel === undefined
      ? {}
      : { initialThinkingLevel: options.initialThinkingLevel }),
    ...(options.initialThinkingDisplay === undefined
      ? {}
      : { initialThinkingDisplay: options.initialThinkingDisplay }),
    ...(options.terminalAgentStatus === undefined
      ? {}
      : { terminalAgentStatus: options.terminalAgentStatus }),
    ...(options.beforeSend === undefined ? {} : { beforeSend: options.beforeSend }),
    ...(options.onThinkingChange === undefined
      ? {}
      : { onThinkingChange: options.onThinkingChange }),
  });

  const runtime: { stop?: () => void; redraw?: () => void } = {};

  const tuiApp = createTuiChatApp({
    runner,
    onUserSubmit,
    onExit: () => {
      runtime.stop?.();
    },
    onRedraw: () => {
      runtime.redraw?.();
    },
    resolveAutoApprove,
    ...(historySource === undefined ? {} : { historySource }),
    ...(options.banner === undefined ? {} : { banner: options.banner }),
    ...(options.workspace === undefined ? {} : { workspaceLabel: basename(options.workspace) }),
    ...(options.initialTheme === undefined ? {} : { initialTheme: options.initialTheme }),
    ...(options.fastMode === undefined ? {} : { fastMode: options.fastMode }),
    ...(options.connection === undefined ? {} : { connection: options.connection }),
    ...(options.terminalAgentStatus === undefined
      ? {}
      : { terminalAgentStatus: options.terminalAgentStatus }),
    ...(options.getStatus === undefined ? {} : { getStatus: options.getStatus }),
    ...(options.viewConversation === undefined
      ? {}
      : { viewConversation: options.viewConversation }),
    ...(options.getProvider === undefined ? {} : { getProvider: options.getProvider }),
    ...(options.getThinkingLevels === undefined
      ? {}
      : { getThinkingLevels: options.getThinkingLevels }),
    ...(sessionSwitching === undefined ? {} : { sessionSwitching }),
    ...(options.modelSwitching === undefined ? {} : { modelSwitching: options.modelSwitching }),
    ...(scheduleBrowser === undefined ? {} : { scheduleBrowser }),
    ...(options.approvalBrowser === undefined ? {} : { approvalBrowser: options.approvalBrowser }),
  });

  const initialTheme = resolveRollChatTheme(options.initialTheme ?? "dark");
  const outputGuard = installFullscreenOutputGuard();
  let handleAbort: (() => void) | undefined;
  try {
    runner.start();
    const app = runApp({
      view: tuiApp.view,
      keys: tuiApp.keys,
      mouse: true,
      theme: { ...initialTheme.tui },
      surfaces: !initialTheme.palette.opaque,
    });
    runtime.stop = app.stop;
    runtime.redraw = app.redraw;
    options.onStarted?.();

    handleAbort = (): void => {
      app.stop();
    };
    options.signal?.addEventListener("abort", handleAbort, { once: true });
    if (options.signal?.aborted === true) {
      handleAbort();
    }

    await app.done();
  } finally {
    if (handleAbort !== undefined) {
      options.signal?.removeEventListener("abort", handleAbort);
    }
    tuiApp.dispose();
    runner.dispose();
    outputGuard.dispose();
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

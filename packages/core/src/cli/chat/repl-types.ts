import type { AgentSession, ContextWindowSource } from "@roll-agent/runtime";
import type { ChatTheme, ChatThinkingDisplay } from "../../config/schema.ts";
import type { ThinkingLevel } from "../../llm/providers.ts";
import type { ChatConnection } from "../../runtime-host/chatgpt-connection.ts";
import type { ScheduleApprovalPort } from "./approval-browser.ts";
import type { ThreadLineageRecord } from "./auto-approve.ts";
import type { BannerInfo } from "./banner.ts";
import type { ChatFastModeControl } from "./fast-mode.ts";
import type { ScheduleBrowserPort } from "./schedule-browser.ts";
import type { BuildSessionPickerItemsOptions, SessionPickerItem } from "./session-picker-format.ts";
import type { TerminalAgentStatus } from "./terminal-agent-status.ts";
import type { TranscriptHistoryStore } from "./transcript-history.ts";

export interface FullscreenReplThreadSummary {
  readonly id: string;
  readonly title: string | undefined;
  readonly updatedAt: string;
  readonly workspace?: string;
}

export interface FullscreenReplStore extends Partial<TranscriptHistoryStore> {
  getThread?(threadId: string): ThreadLineageRecord | undefined;
  updateTitle(threadId: string, title: string): void;
  countMessages(threadId: string): number;
  deleteThread(threadId: string, options?: { readonly onlyIfEmpty?: boolean }): void;
  listThreads(options?: {
    readonly origin?: "interactive";
    readonly workspace?: string | null;
  }): readonly FullscreenReplThreadSummary[];
}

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

export interface ChatModelSwitching {
  readonly loadCachedItems?: (currentModel: string) => readonly SessionPickerItem[];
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

export interface RunFullscreenReplOptions {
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
  readonly initialTheme?: ChatTheme;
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

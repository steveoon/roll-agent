import { stripVTControlCharacters } from "node:util";
import {
  REJECT_APPROVAL_OUTCOMES,
  SCHEDULE_APPROVAL_CONTINUATION_STATUSES,
  SCHEDULE_APPROVAL_DECISIONS,
  SCHEDULE_APPROVAL_EXECUTION_STATUSES,
  type RejectApprovalResult,
  type ScheduleApprovalContinuationStatus,
  type ScheduleApprovalDecision,
  type ScheduleApprovalExecutionStatus,
  type ScheduleApprovalRecord,
} from "@roll-agent/runtime";
import {
  EXECUTE_APPROVAL_OUTCOMES,
  type ExecuteScheduledApprovalResult,
} from "../../scheduler-host/execute-approval.ts";

export interface ScheduleApprovalSummaryCount {
  readonly pendingCount: number;
  readonly uncertainCount: number;
  readonly previewItems: readonly ScheduleApprovalRecord[];
}

export interface ScheduleApprovalPort {
  countActionable(): Promise<ScheduleApprovalSummaryCount>;
  list(options?: { readonly includeHistory?: boolean }): Promise<readonly ScheduleApprovalRecord[]>;
  approve(
    id: string,
    options?: {
      readonly skipContinuation?: boolean;
      readonly rememberForSchedule?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<ExecuteScheduledApprovalResult>;
  reject(id: string, note?: string): Promise<RejectApprovalResult>;
}

export interface ApprovalActionFeedback {
  readonly tone: "info" | "warning";
  readonly text: string;
}

const DECISION_LABELS: Readonly<Record<ScheduleApprovalDecision, string>> = {
  [SCHEDULE_APPROVAL_DECISIONS.pending]: "待确认",
  [SCHEDULE_APPROVAL_DECISIONS.approved]: "已批准",
  [SCHEDULE_APPROVAL_DECISIONS.rejected]: "已拒绝",
  [SCHEDULE_APPROVAL_DECISIONS.expired]: "已过期",
};

const EXECUTION_LABELS: Readonly<Record<ScheduleApprovalExecutionStatus, string>> = {
  [SCHEDULE_APPROVAL_EXECUTION_STATUSES.notStarted]: "未执行",
  [SCHEDULE_APPROVAL_EXECUTION_STATUSES.running]: "执行中",
  [SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded]: "已执行成功",
  [SCHEDULE_APPROVAL_EXECUTION_STATUSES.failed]: "执行失败",
  [SCHEDULE_APPROVAL_EXECUTION_STATUSES.uncertain]: "结果待核实",
};

const CONTINUATION_LABELS: Readonly<Record<ScheduleApprovalContinuationStatus, string>> = {
  [SCHEDULE_APPROVAL_CONTINUATION_STATUSES.notStarted]: "未续跑",
  [SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running]: "续跑中",
  [SCHEDULE_APPROVAL_CONTINUATION_STATUSES.completed]: "续跑完成",
  [SCHEDULE_APPROVAL_CONTINUATION_STATUSES.needsConfirmation]: "续跑产生新待确认项",
  [SCHEDULE_APPROVAL_CONTINUATION_STATUSES.failed]: "续跑失败",
  [SCHEDULE_APPROVAL_CONTINUATION_STATUSES.skipped]: "已跳过续跑",
};

const MAX_DISPLAY_INPUT_CHARS = 4_000;
const MAX_DISPLAY_EXCERPT_CHARS = 2_000;

function sanitizeDisplay(text: string): string {
  return stripVTControlCharacters(text).replaceAll("\r", "");
}

function formatSingleLine(text: string): string {
  return sanitizeDisplay(text).replace(/\s+/gu, " ").trim();
}

function formatTimestamp(ms: number): string {
  return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

function formatPrettyInputJson(inputJson: string | undefined): string | undefined {
  if (inputJson === undefined) return undefined;
  let formatted = inputJson;
  try {
    formatted = JSON.stringify(JSON.parse(inputJson), null, 2);
  } catch {
    /* Fall back to raw JSON string if malformed. */
  }
  const clean = sanitizeDisplay(formatted);
  if (clean.length <= MAX_DISPLAY_INPUT_CHARS) return clean;
  return `${clean.slice(0, MAX_DISPLAY_INPUT_CHARS)}\n…（已截断，完整参数共 ${String(clean.length)} 字符）`;
}

export function formatApprovalRecordStatus(
  record: Pick<ScheduleApprovalRecord, "decision" | "executionStatus" | "continuationStatus">,
): string {
  if (record.decision !== SCHEDULE_APPROVAL_DECISIONS.approved) {
    return DECISION_LABELS[record.decision];
  }
  const executionLabel = EXECUTION_LABELS[record.executionStatus];
  if (record.executionStatus !== SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded) {
    return `${DECISION_LABELS.approved} · ${executionLabel}`;
  }
  return `${DECISION_LABELS.approved} · ${executionLabel} · ${CONTINUATION_LABELS[record.continuationStatus]}`;
}

export function isApprovalActionable(
  record: Pick<ScheduleApprovalRecord, "decision" | "executionStatus" | "continuationStatus">,
): boolean {
  return (
    record.decision === SCHEDULE_APPROVAL_DECISIONS.pending ||
    record.executionStatus === SCHEDULE_APPROVAL_EXECUTION_STATUSES.running ||
    record.executionStatus === SCHEDULE_APPROVAL_EXECUTION_STATUSES.uncertain ||
    record.continuationStatus === SCHEDULE_APPROVAL_CONTINUATION_STATUSES.running
  );
}

export function formatStartupApprovalNotice(
  summary: ScheduleApprovalSummaryCount,
): string | undefined {
  const { pendingCount, uncertainCount, previewItems } = summary;
  if (pendingCount <= 0 && uncertainCount <= 0) {
    return undefined;
  }
  const countParts: string[] = [];
  if (pendingCount > 0) {
    countParts.push(`${String(pendingCount)} 项待确认操作`);
  }
  if (uncertainCount > 0) {
    countParts.push(`${String(uncertainCount)} 项结果待核实`);
  }
  const preview = previewItems
    .slice(0, 2)
    .map(
      (item) =>
        `${formatSingleLine(item.scheduleName)} · ${formatSingleLine(`${item.agentName}.${item.toolName}`)}`,
    );
  const totalHighlighted = pendingCount + uncertainCount;
  const previewSuffix =
    preview.length > 0
      ? `（${preview.join("；")}${totalHighlighted > preview.length ? " 等" : ""}）`
      : "";
  const actionHint = pendingCount > 0 ? "输入 /approvals 立即处理" : "输入 /approvals 查看详情";
  return `定时任务有 ${countParts.join("、")}${previewSuffix}；${actionHint}`;
}

export function formatApprovalItemTitle(record: ScheduleApprovalRecord): string {
  const status = formatApprovalRecordStatus(record);
  const name = formatSingleLine(record.scheduleName);
  const summary = formatSingleLine(record.summary);
  return `[${status}] ${name} · ${summary}`;
}

export function formatApprovalItemMeta(record: ScheduleApprovalRecord): string {
  const parts: string[] = [record.id];
  if (!record.replayable && record.decision === SCHEDULE_APPROVAL_DECISIONS.pending) {
    parts.push("不可直接重放");
  } else if (record.reason !== undefined && record.reason.trim().length > 0) {
    parts.push(formatSingleLine(record.reason));
  }
  parts.push(formatTimestamp(record.createdAtMs));
  return parts.join(" · ");
}

export function formatApprovalDetailText(
  record: ScheduleApprovalRecord,
  followUpApprovals: readonly ScheduleApprovalRecord[] = [],
): string {
  const lines: string[] = [
    `${formatSingleLine(record.scheduleName)} · ${formatApprovalRecordStatus(record)}`,
    `审批 ID：${record.id}`,
    `所属运行：${record.invocationId}（第 ${String(record.attempt)} 次尝试）`,
    `原任务目录：${sanitizeDisplay(record.cwd)}`,
    `工具：${formatSingleLine(`${record.agentName}.${record.toolName}`)}`,
    `操作摘要：${formatSingleLine(record.summary)}`,
    ...(record.reason !== undefined && record.reason.trim().length > 0
      ? [`拦截原因：${formatSingleLine(record.reason)}`]
      : []),
    `创建时间：${formatTimestamp(record.createdAtMs)}`,
    `过期时间：${formatTimestamp(record.expiresAtMs)}`,
    ...(record.decidedAtMs !== undefined
      ? [`处理时间：${formatTimestamp(record.decidedAtMs)}`]
      : []),
    ...(record.decisionNote !== undefined && record.decisionNote.trim().length > 0
      ? [`处理备注：${formatSingleLine(record.decisionNote)}`]
      : []),
  ];

  const prettyInput = formatPrettyInputJson(record.inputJson);
  if (prettyInput !== undefined) {
    lines.push("", "待执行参数（原样）：", prettyInput);
  }

  if (!record.replayable) {
    lines.push(
      "",
      `不可直接重放：${formatSingleLine(record.nonReplayableReason ?? "该审批记录不包含可安全重放的原始参数，请手动核实或直接拒绝以消除提醒")}`,
    );
  }

  if (record.executionStatus === SCHEDULE_APPROVAL_EXECUTION_STATUSES.uncertain) {
    lines.push(
      "",
      `⚠ 结果待核实：${formatSingleLine(record.executionError ?? "原执行进程在中途退出，为避免重复副作用已停止自动重试，请人工核实该操作是否已生效")}`,
    );
  } else if (record.executionStatus === SCHEDULE_APPROVAL_EXECUTION_STATUSES.running) {
    lines.push("", "执行状态：当前正在执行中，请稍候刷新查看结果。");
  } else if (record.executionStatus === SCHEDULE_APPROVAL_EXECUTION_STATUSES.succeeded) {
    const exitText =
      record.executionExitCode === undefined
        ? ""
        : `（退出码 ${String(record.executionExitCode)}）`;
    lines.push("", `动作执行结果：成功${exitText}`);
    if (
      record.executionOutputExcerpt !== undefined &&
      record.executionOutputExcerpt.trim().length > 0
    ) {
      const output = sanitizeDisplay(record.executionOutputExcerpt).slice(
        0,
        MAX_DISPLAY_EXCERPT_CHARS,
      );
      lines.push("动作执行输出：", output);
    }
  } else if (record.executionStatus === SCHEDULE_APPROVAL_EXECUTION_STATUSES.failed) {
    lines.push("", `动作执行失败：${formatSingleLine(record.executionError ?? "未知执行错误")}`);
    if (
      record.executionOutputExcerpt !== undefined &&
      record.executionOutputExcerpt.trim().length > 0
    ) {
      lines.push(
        "失败输出摘录：",
        sanitizeDisplay(record.executionOutputExcerpt).slice(0, MAX_DISPLAY_EXCERPT_CHARS),
      );
    }
  }

  if (record.continuationThreadId !== undefined) {
    lines.push("", `续跑线程：${record.continuationThreadId}`);
  }
  if (
    record.continuationStatus === SCHEDULE_APPROVAL_CONTINUATION_STATUSES.completed &&
    record.continuationOutputExcerpt !== undefined &&
    record.continuationOutputExcerpt.trim().length > 0
  ) {
    lines.push(
      "续跑收尾摘要：",
      sanitizeDisplay(record.continuationOutputExcerpt).slice(0, MAX_DISPLAY_EXCERPT_CHARS),
    );
  } else if (
    record.continuationStatus === SCHEDULE_APPROVAL_CONTINUATION_STATUSES.needsConfirmation
  ) {
    lines.push("续跑状态：原操作已执行成功，但续跑阶段遇到新的受限操作并已生成新的待确认项。");
  } else if (
    record.continuationStatus === SCHEDULE_APPROVAL_CONTINUATION_STATUSES.failed &&
    record.continuationError !== undefined
  ) {
    lines.push(`续跑失败：${formatSingleLine(record.continuationError)}`);
  }

  if (followUpApprovals.length > 0) {
    lines.push(
      "",
      `本次续跑新产生的待确认操作（${String(followUpApprovals.length)} 项，返回列表即可处理）：`,
      ...followUpApprovals.map(
        (item) =>
          `  - ${item.id} · ${formatSingleLine(item.summary)}${item.reason ? `（${formatSingleLine(item.reason)}）` : ""}`,
      ),
    );
  }

  return lines.join("\n");
}

export function describeApprovalExecuteResult(
  result: ExecuteScheduledApprovalResult,
): ApprovalActionFeedback {
  if (result.outcome === EXECUTE_APPROVAL_OUTCOMES.notFound) {
    return { tone: "warning", text: `审批记录 ${result.approvalId} 不存在` };
  }
  const exitText =
    result.approval.executionExitCode === undefined
      ? ""
      : `（退出码 ${String(result.approval.executionExitCode)}）`;
  const rememberSuffix =
    result.rememberedGrant?.applied === true
      ? `；已加入本任务永久允许（${formatSingleLine(result.rememberedGrant.description ?? `${result.approval.agentName}.${result.approval.toolName}`)}）`
      : result.rememberedGrant?.skippedReason !== undefined
        ? `（未加入永久允许：${formatSingleLine(result.rememberedGrant.skippedReason)}）`
        : "";
  const handlers: Readonly<
    Record<
      Exclude<ExecuteScheduledApprovalResult["outcome"], typeof EXECUTE_APPROVAL_OUTCOMES.notFound>,
      () => ApprovalActionFeedback
    >
  > = {
    [EXECUTE_APPROVAL_OUTCOMES.completed]: () => ({
      tone: "info",
      text:
        result.approval.continuationStatus === SCHEDULE_APPROVAL_CONTINUATION_STATUSES.skipped
          ? `操作已确定性执行成功${exitText}（已按要求跳过续跑）${rememberSuffix}`
          : `操作已确定性执行成功${exitText}，续跑收尾已完成${rememberSuffix}`,
    }),
    [EXECUTE_APPROVAL_OUTCOMES.needsConfirmation]: () => ({
      tone: "warning",
      text: `原操作已执行成功${exitText}${rememberSuffix}，但续跑遇到新受限操作（新增 ${String(result.followUpApprovals?.length ?? 0)} 项待确认），返回列表可继续处理`,
    }),
    [EXECUTE_APPROVAL_OUTCOMES.executionFailed]: () => ({
      tone: "warning",
      text: `动作执行失败：${formatSingleLine(result.error ?? result.approval.executionError ?? "未知错误")}`,
    }),
    [EXECUTE_APPROVAL_OUTCOMES.continuationFailed]: () => ({
      tone: "warning",
      text: `动作已执行成功${exitText}，但续跑失败：${formatSingleLine(result.error ?? result.approval.continuationError ?? "未知错误")}`,
    }),
    [EXECUTE_APPROVAL_OUTCOMES.policyDenied]: () => ({
      tone: "warning",
      text: `实时策略复核拒绝执行：${formatSingleLine(result.error ?? "当前配置禁止该操作")}`,
    }),
    [EXECUTE_APPROVAL_OUTCOMES.alreadyDecided]: () => ({
      tone: "warning",
      text: `该审批当前状态为「${formatApprovalRecordStatus(result.approval)}」，未重复执行`,
    }),
    [EXECUTE_APPROVAL_OUTCOMES.expired]: () => ({
      tone: "warning",
      text: "该审批已超过有效期，未执行",
    }),
    [EXECUTE_APPROVAL_OUTCOMES.notReplayable]: () => ({
      tone: "warning",
      text: `该审批不可直接重放：${formatSingleLine(result.error ?? result.approval.nonReplayableReason ?? "缺少可重放参数")}`,
    }),
    [EXECUTE_APPROVAL_OUTCOMES.uncertain]: () => ({
      tone: "warning",
      text: `执行状态待核实：${formatSingleLine(result.error ?? result.approval.executionError ?? "请人工核实该操作是否已生效")}`,
    }),
  };
  return handlers[result.outcome]();
}

export function describeApprovalRejectResult(result: RejectApprovalResult): ApprovalActionFeedback {
  if (result.outcome === REJECT_APPROVAL_OUTCOMES.notFound) {
    return { tone: "warning", text: "审批记录不存在" };
  }
  if (result.outcome === REJECT_APPROVAL_OUTCOMES.rejected) {
    return { tone: "info", text: `已拒绝待确认操作 ${result.record.id}` };
  }
  return {
    tone: "warning",
    text: `该审批当前状态为「${formatApprovalRecordStatus(result.record)}」，未重复修改`,
  };
}

interface ApprovalListView {
  readonly kind: "list";
  readonly items: readonly ScheduleApprovalRecord[];
  readonly includeHistory: boolean;
}

interface ApprovalDetailView {
  readonly kind: "detail";
  readonly parent: ApprovalListView;
  readonly item: ScheduleApprovalRecord;
  readonly followUpApprovals: readonly ScheduleApprovalRecord[];
}

export interface ApprovalBrowserState {
  readonly view: ApprovalListView | ApprovalDetailView;
  readonly busy: boolean;
  readonly busyLabel?: string;
  readonly error?: string;
  readonly feedback?: ApprovalActionFeedback;
}

export interface ApprovalBrowserControllerOptions {
  readonly initialIncludeHistory?: boolean;
  readonly onMutated?: () => void;
}

/** Shared navigation & execution controller for Ink `/approvals` and basic REPL `/approvals`. */
export class ApprovalBrowserController {
  readonly #port: ScheduleApprovalPort;
  readonly #onMutated: (() => void) | undefined;
  readonly #listeners = new Set<() => void>();
  #version = 0;
  #mutating = false;
  #dirtyList = false;
  #pendingLoad: Promise<void> | undefined;
  #state: ApprovalBrowserState;

  constructor(port: ScheduleApprovalPort, options: ApprovalBrowserControllerOptions = {}) {
    this.#port = port;
    this.#onMutated = options.onMutated;
    this.#state = {
      view: {
        kind: "list",
        items: [],
        includeHistory: options.initialIncludeHistory === true,
      },
      busy: false,
    };
  }

  getSnapshot = (): ApprovalBrowserState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  isMutating(): boolean {
    return this.#mutating;
  }

  #set(state: ApprovalBrowserState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }

  async #load(
    busyLabel: string,
    read: () => Promise<ApprovalBrowserState["view"]>,
    preserveFeedback?: ApprovalActionFeedback,
  ): Promise<void> {
    if (this.#mutating) return;
    const version = ++this.#version;
    this.#set({
      view: this.#state.view,
      busy: true,
      busyLabel,
      ...(preserveFeedback === undefined ? {} : { feedback: preserveFeedback }),
    });
    const promise = (async () => {
      try {
        const view = await read();
        if (version === this.#version) {
          this.#set({
            view,
            busy: false,
            ...(preserveFeedback === undefined ? {} : { feedback: preserveFeedback }),
          });
        }
      } catch (error) {
        if (version === this.#version) {
          this.#set({
            view: this.#state.view,
            busy: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    })();
    this.#pendingLoad = promise;
    try {
      await promise;
    } finally {
      if (this.#pendingLoad === promise) {
        this.#pendingLoad = undefined;
      }
    }
  }

  async refresh(): Promise<void> {
    const view = this.#state.view;
    if (view.kind === "list") {
      this.#dirtyList = false;
      return this.#load("正在读取审批列表…", async () => ({
        kind: "list",
        includeHistory: view.includeHistory,
        items: await this.#port.list({ includeHistory: view.includeHistory }),
      }));
    }
    return this.#load(
      "正在刷新审批详情…",
      async () => {
        const all = await this.#port.list({ includeHistory: true });
        const latest = all.find((entry) => entry.id === view.item.id);
        return {
          kind: "detail",
          parent: view.parent,
          item: latest ?? view.item,
          followUpApprovals: view.followUpApprovals,
        };
      },
      this.#state.feedback,
    );
  }

  async toggleHistory(): Promise<void> {
    if (this.#state.busy || this.#state.view.kind !== "list") return;
    const nextIncludeHistory = !this.#state.view.includeHistory;
    this.#dirtyList = false;
    return this.#load("正在切换筛选…", async () => ({
      kind: "list",
      includeHistory: nextIncludeHistory,
      items: await this.#port.list({ includeHistory: nextIncludeHistory }),
    }));
  }

  choose(id: string): void {
    if (this.#state.busy || this.#state.view.kind !== "list") return;
    const item = this.#state.view.items.find((entry) => entry.id === id);
    if (item === undefined) return;
    this.#set({
      view: {
        kind: "detail",
        parent: this.#state.view,
        item,
        followUpApprovals: [],
      },
      busy: false,
    });
  }

  /** Returns false at the root list; refuses to leave while an approval action is in flight. */
  back(): boolean {
    if (this.#mutating) return true;
    this.#version += 1;
    const view = this.#state.view;
    if (view.kind === "list") return false;
    const parent = view.parent;
    this.#set({ view: parent, busy: false });
    if (this.#dirtyList) {
      this.refresh();
    }
    return true;
  }

  /** Async helper for prompt loops that need the refreshed list before showing the next menu. */
  async backAndRefresh(): Promise<boolean> {
    const stayed = this.back();
    if (stayed && this.#pendingLoad !== undefined) {
      await this.#pendingLoad;
    }
    return stayed;
  }

  async approve(options?: {
    readonly skipContinuation?: boolean;
    readonly rememberForSchedule?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<ExecuteScheduledApprovalResult | undefined> {
    const { view, busy } = this.#state;
    if (
      busy ||
      this.#mutating ||
      view.kind !== "detail" ||
      view.item.decision !== SCHEDULE_APPROVAL_DECISIONS.pending ||
      !view.item.replayable
    ) {
      return undefined;
    }
    this.#mutating = true;
    this.#set({
      view,
      busy: true,
      busyLabel:
        options?.skipContinuation === true
          ? "正在原任务目录精确执行操作…"
          : "正在原任务目录精确执行操作并续跑收尾…",
    });
    try {
      const result = await this.#port.approve(view.item.id, options);
      const feedback = describeApprovalExecuteResult(result);
      const nextItem =
        result.outcome === EXECUTE_APPROVAL_OUTCOMES.notFound ? view.item : result.approval;
      const followUpApprovals =
        result.outcome === EXECUTE_APPROVAL_OUTCOMES.notFound
          ? []
          : (result.followUpApprovals ?? []);
      this.#dirtyList = true;
      this.#set({
        view: {
          ...view,
          item: nextItem,
          followUpApprovals,
        },
        busy: false,
        feedback,
      });
      this.#onMutated?.();
      return result;
    } catch (error) {
      this.#set({
        view,
        busy: false,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    } finally {
      this.#mutating = false;
    }
  }

  async reject(note?: string): Promise<RejectApprovalResult | undefined> {
    const { view, busy } = this.#state;
    if (
      busy ||
      this.#mutating ||
      view.kind !== "detail" ||
      view.item.decision !== SCHEDULE_APPROVAL_DECISIONS.pending
    ) {
      return undefined;
    }
    this.#mutating = true;
    this.#set({
      view,
      busy: true,
      busyLabel: "正在拒绝待确认操作…",
    });
    try {
      const result = await this.#port.reject(view.item.id, note);
      const feedback = describeApprovalRejectResult(result);
      const nextItem =
        result.outcome === REJECT_APPROVAL_OUTCOMES.notFound ? view.item : result.record;
      this.#dirtyList = true;
      this.#set({
        view: {
          ...view,
          item: nextItem,
          followUpApprovals: [],
        },
        busy: false,
        feedback,
      });
      this.#onMutated?.();
      return result;
    } catch (error) {
      this.#set({
        view,
        busy: false,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    } finally {
      this.#mutating = false;
    }
  }
}

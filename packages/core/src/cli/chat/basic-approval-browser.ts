import type { Readable, Writable } from "node:stream";
import { confirm, isCancel, select } from "@clack/prompts";
import {
  SCHEDULE_APPROVAL_DECISIONS,
  derivePermanentGrantPatchFromApproval,
} from "@roll-agent/runtime";
import {
  ApprovalBrowserController,
  formatApprovalDetailText,
  formatApprovalItemMeta,
  formatApprovalItemTitle,
  formatApprovalRecordStatus,
  type ScheduleApprovalPort,
} from "./approval-browser.ts";

export interface BasicApprovalBrowserOptions {
  readonly input?: Readable;
  readonly output?: Writable;
  readonly signal?: AbortSignal;
  readonly initialIncludeHistory?: boolean;
}

const BROWSER_ACTIONS = {
  choose: "choose",
  approve: "approve",
  approveRemember: "approve-remember",
  approveOnly: "approve-only",
  reject: "reject",
  toggleHistory: "toggle-history",
  refresh: "refresh",
  back: "back",
} as const;
type BrowserAction = (typeof BROWSER_ACTIONS)[keyof typeof BROWSER_ACTIONS];

interface BrowserChoice {
  readonly action: BrowserAction;
  readonly id?: string;
}

async function withPromptAbort<T>(
  signal: AbortSignal | undefined,
  run: (promptSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  const promptAbort = new AbortController();
  const relayAbort = (): void => promptAbort.abort();
  signal?.addEventListener("abort", relayAbort, { once: true });
  if (signal?.aborted) promptAbort.abort();
  try {
    return await run(promptAbort.signal);
  } finally {
    signal?.removeEventListener("abort", relayAbort);
  }
}

/** Caller pauses its readline while browsing; this helper never closes the shared input. */
export async function runBasicApprovalBrowser(
  port: ScheduleApprovalPort,
  options: BasicApprovalBrowserOptions = {},
): Promise<void> {
  const output = options.output ?? process.stderr;
  const controller = new ApprovalBrowserController(port, {
    ...(options.initialIncludeHistory === true ? { initialIncludeHistory: true } : {}),
  });
  await controller.refresh();

  while (!options.signal?.aborted) {
    const { view, error, feedback } = controller.getSnapshot();
    if (error !== undefined) {
      output.write(`读取／操作失败：${error}\n`);
    }
    if (feedback !== undefined) {
      output.write(`${feedback.text}\n`);
    }

    const choices: Array<{ value: BrowserChoice; label: string; hint?: string }> = [];
    if (view.kind === "list") {
      for (const item of view.items) {
        choices.push({
          value: { action: BROWSER_ACTIONS.choose, id: item.id },
          label: formatApprovalItemTitle(item),
          hint: formatApprovalItemMeta(item),
        });
      }
      if (view.items.length === 0) {
        output.write(
          view.includeHistory ? "暂无定时任务审批记录\n" : "当前没有待确认或待核实的定时任务操作\n",
        );
      }
      choices.push({
        value: { action: BROWSER_ACTIONS.toggleHistory },
        label: view.includeHistory ? "仅看待处理" : "查看全部历史",
      });
    } else {
      output.write(`\n${formatApprovalDetailText(view.item, view.followUpApprovals)}\n\n`);
      const isPending = view.item.decision === SCHEDULE_APPROVAL_DECISIONS.pending;
      if (isPending && view.item.replayable) {
        const permanentGrant = derivePermanentGrantPatchFromApproval(view.item);
        choices.push(
          {
            value: { action: BROWSER_ACTIONS.approve },
            label: "放行并续跑",
            hint: "在原任务目录精确执行操作，成功后基于原快照续跑收尾",
          },
          ...(permanentGrant.eligible
            ? [
                {
                  value: { action: BROWSER_ACTIONS.approveRemember },
                  label: "放行并加入本任务永久允许",
                  hint: `${permanentGrant.description}（后续运行免询问）`,
                },
              ]
            : []),
          {
            value: { action: BROWSER_ACTIONS.approveOnly },
            label: "仅执行操作（不续跑）",
            hint: "仅精确执行被拦截动作，不触发后续模型续跑",
          },
          {
            value: { action: BROWSER_ACTIONS.reject },
            label: "拒绝",
            hint: "标记已拒绝并消除待处理提醒",
          },
        );
      } else if (isPending) {
        choices.push({
          value: { action: BROWSER_ACTIONS.reject },
          label: "拒绝（消除提醒）",
          hint: view.item.nonReplayableReason ?? "不可直接重放",
        });
      }
    }

    choices.push({ value: { action: BROWSER_ACTIONS.refresh }, label: "刷新" });
    choices.push({
      value: { action: BROWSER_ACTIONS.back },
      label: view.kind === "list" ? "返回聊天" : "返回列表",
    });

    const answer = await withPromptAbort(options.signal, (promptSignal) =>
      select<BrowserChoice>({
        message:
          view.kind === "list"
            ? view.includeHistory
              ? "定时任务审批（全部历史）"
              : "定时任务待确认操作"
            : `${view.item.scheduleName} · ${view.item.id} · ${formatApprovalRecordStatus(view.item)}`,
        options: choices,
        ...(options.input === undefined ? {} : { input: options.input }),
        output,
        signal: promptSignal,
      }),
    );

    if (options.signal?.aborted) return;
    if (isCancel(answer) || answer.action === BROWSER_ACTIONS.back) {
      if (!(await controller.backAndRefresh())) return;
      continue;
    }

    if (answer.action === BROWSER_ACTIONS.choose && answer.id !== undefined) {
      controller.choose(answer.id);
    } else if (answer.action === BROWSER_ACTIONS.toggleHistory) {
      await controller.toggleHistory();
    } else if (answer.action === BROWSER_ACTIONS.refresh) {
      await controller.refresh();
    } else if (
      answer.action === BROWSER_ACTIONS.approve ||
      answer.action === BROWSER_ACTIONS.approveRemember ||
      answer.action === BROWSER_ACTIONS.approveOnly
    ) {
      const skipContinuation = answer.action === BROWSER_ACTIONS.approveOnly;
      const rememberForSchedule = answer.action === BROWSER_ACTIONS.approveRemember;
      const accepted = await withPromptAbort(options.signal, (promptSignal) =>
        confirm({
          message: skipContinuation
            ? "确认在原任务目录精确执行该操作（不续跑收尾）？"
            : rememberForSchedule
              ? "确认在原任务目录精确执行该操作、加入本任务永久允许并续跑收尾？"
              : "确认在原任务目录精确执行该操作并续跑收尾？",
          initialValue: true,
          ...(options.input === undefined ? {} : { input: options.input }),
          output,
          signal: promptSignal,
        }),
      );
      if (options.signal?.aborted) return;
      if (isCancel(accepted) || accepted !== true) {
        output.write("已取消放行。\n");
        continue;
      }
      output.write(
        skipContinuation
          ? "正在原任务目录精确执行操作…\n"
          : "正在原任务目录精确执行操作并续跑收尾…\n",
      );
      await controller.approve({
        skipContinuation,
        ...(rememberForSchedule ? { rememberForSchedule: true } : {}),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } else if (answer.action === BROWSER_ACTIONS.reject) {
      await controller.reject();
    }
  }
}

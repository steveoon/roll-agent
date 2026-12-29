import { createElement as h, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ReactElement } from "react";
import { Box, Text, useInput } from "ink";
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
} from "../approval-browser.ts";
import { bannerTextLine } from "../banner.ts";
import { truncateDisplay } from "./commands.ts";
import { SessionPicker } from "./session-picker.ts";
import type { HistoryItem, LiveState } from "./state.ts";
import { TranscriptViewport } from "./transcript-viewport.ts";

export interface ApprovalBrowserProps {
  readonly port: ScheduleApprovalPort;
  readonly width: number;
  readonly height: number;
  readonly initialIncludeHistory?: boolean;
  readonly onClose: () => void;
  readonly onMutated?: () => void;
}

const PENDING_ACTIONS = {
  approve: "approve",
  approveRemember: "approve-remember",
  approveOnly: "approve-only",
  reject: "reject",
} as const;
type PendingAction = (typeof PENDING_ACTIONS)[keyof typeof PENDING_ACTIONS];

const PENDING_ACTION_PROMPTS: Readonly<Record<PendingAction, string>> = {
  [PENDING_ACTIONS.approve]: "确认在原任务目录精确执行该操作并续跑收尾？",
  [PENDING_ACTIONS.approveRemember]: "确认精确执行该操作、加入本任务永久允许白名单并续跑收尾？",
  [PENDING_ACTIONS.approveOnly]: "确认在原任务目录仅执行该操作（不续跑收尾）？",
  [PENDING_ACTIONS.reject]: "确认拒绝该待确认操作并消除提醒？",
};

const EMPTY_LIVE: LiveState = {
  streamingText: "",
  reasoningId: undefined,
  reasoningText: "",
  reasoningActive: false,
  reasoningStartedAt: undefined,
  thinkTagOpen: false,
  activeTools: [],
  generatingTools: [],
  compacting: false,
  recovering: false,
  modelStepHistoryStart: undefined,
  producedOutput: false,
};
const settled = (): void => {};

export function ApprovalBrowser(props: ApprovalBrowserProps): ReactElement {
  const controller = useMemo(
    () =>
      new ApprovalBrowserController(props.port, {
        ...(props.initialIncludeHistory === true ? { initialIncludeHistory: true } : {}),
        ...(props.onMutated === undefined ? {} : { onMutated: props.onMutated }),
      }),
    [props.port, props.initialIncludeHistory, props.onMutated],
  );
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [pendingAction, setPendingAction] = useState<PendingAction | undefined>(undefined);
  const { view } = state;

  useEffect(() => {
    controller.refresh();
  }, [controller]);

  useEffect(() => {
    if (view.kind !== "detail" || view.item.decision !== SCHEDULE_APPROVAL_DECISIONS.pending) {
      setPendingAction(undefined);
    }
  }, [view]);

  const back = (): void => {
    setPendingAction(undefined);
    if (!controller.back()) {
      props.onClose();
    }
  };

  const canReject =
    view.kind === "detail" && view.item.decision === SCHEDULE_APPROVAL_DECISIONS.pending;
  const canApprove = canReject && view.item.replayable;
  const canRemember =
    canApprove &&
    view.kind === "detail" &&
    derivePermanentGrantPatchFromApproval(view.item).eligible;

  useInput((input, key) => {
    if (state.busy) {
      if (key.escape && !controller.isMutating()) {
        back();
      }
      return;
    }

    if (view.kind === "list") {
      if (input.toLowerCase() === "r") {
        controller.refresh();
      } else if (input.toLowerCase() === "a") {
        controller.toggleHistory();
      }
      return;
    }

    if (pendingAction !== undefined) {
      if (key.escape) {
        setPendingAction(undefined);
        return;
      }
      if (key.return || input.includes("\r") || input.includes("\n")) {
        const action = pendingAction;
        setPendingAction(undefined);
        if (action === PENDING_ACTIONS.approve) {
          controller.approve();
        } else if (action === PENDING_ACTIONS.approveRemember) {
          controller.approve({ rememberForSchedule: true });
        } else if (action === PENDING_ACTIONS.approveOnly) {
          controller.approve({ skipContinuation: true });
        } else {
          controller.reject();
        }
      }
      return;
    }

    if (key.escape) {
      back();
    } else if (input.toLowerCase() === "r") {
      controller.refresh();
    } else if (input.toLowerCase() === "y" && canApprove) {
      setPendingAction(PENDING_ACTIONS.approve);
    } else if (input.toLowerCase() === "p" && canRemember) {
      setPendingAction(PENDING_ACTIONS.approveRemember);
    } else if (input.toLowerCase() === "x" && canApprove) {
      setPendingAction(PENDING_ACTIONS.approveOnly);
    } else if (input.toLowerCase() === "n" && canReject) {
      setPendingAction(PENDING_ACTIONS.reject);
    }
  });

  const history = useMemo<readonly HistoryItem[]>(
    () =>
      view.kind !== "detail"
        ? []
        : [
            {
              kind: "banner",
              id: `approval-detail:${view.item.id}:${String(view.item.updatedAtMs)}`,
              lines: [bannerTextLine(formatApprovalDetailText(view.item, view.followUpApprovals))],
            },
          ],
    [view],
  );

  if (view.kind === "detail") {
    const compact = props.height < 16;
    const statusLabel = formatApprovalRecordStatus(view.item);
    const navigation =
      props.width >= 86
        ? "PgUp/PgDn 滚动 · r 刷新 · Esc 返回列表"
        : "PgUp/PgDn 滚动 · r 刷新 · Esc 返回";
    return h(
      Box,
      { flexDirection: "column", width: props.width, height: props.height },
      h(
        Box,
        { flexShrink: 0, justifyContent: "space-between", marginBottom: compact ? 0 : 1 },
        h(
          Text,
          { bold: true },
          truncateDisplay(
            `${view.item.scheduleName} · ${view.item.id}`,
            Math.max(8, props.width - 26),
          ),
        ),
        h(
          Text,
          view.item.decision === SCHEDULE_APPROVAL_DECISIONS.pending ||
            view.item.executionStatus === "uncertain"
            ? { color: "yellow" }
            : { dimColor: true },
          statusLabel,
        ),
      ),
      h(TranscriptViewport, {
        key: `${view.item.id}:${String(view.item.updatedAtMs)}:${String(view.followUpApprovals.length)}`,
        width: props.width,
        history,
        live: EMPTY_LIVE,
        animateBanner: false,
        onBannerSettled: settled,
        navigationBlocked: state.busy || pendingAction !== undefined,
        thinkingDisplay: "expanded",
        diffDisplay: "expanded",
      }),
      state.error === undefined
        ? null
        : h(
            Box,
            { flexShrink: 0 },
            h(Text, { color: "red", wrap: "truncate-end" }, `操作失败：${state.error}`),
          ),
      state.feedback === undefined
        ? null
        : h(
            Box,
            { flexShrink: 0 },
            h(
              Text,
              {
                color: state.feedback.tone === "info" ? "green" : "yellow",
                wrap: "truncate-end",
              },
              state.feedback.text,
            ),
          ),
      h(
        Box,
        {
          flexDirection: "column",
          flexShrink: 0,
          paddingX: 1,
          borderStyle: "round",
          borderColor:
            pendingAction !== undefined
              ? "yellow"
              : (canApprove || canReject) && !state.busy
                ? "cyan"
                : "gray",
        },
        state.busy
          ? h(Text, { bold: true, color: "cyan" }, state.busyLabel ?? "正在处理审批…")
          : pendingAction !== undefined
            ? h(
                Box,
                { flexDirection: "column" },
                h(Text, { bold: true, color: "yellow" }, PENDING_ACTION_PROMPTS[pendingAction]),
                h(Text, { dimColor: true }, "Enter 确认执行 · Esc 取消"),
              )
            : canApprove
              ? h(
                  Box,
                  { flexDirection: "column" },
                  h(
                    Box,
                    { gap: 1, flexShrink: 0 },
                    h(Text, { bold: true, color: "black", backgroundColor: "cyan" }, " Y "),
                    h(Text, { bold: true, color: "cyan" }, "放行并续跑"),
                    ...(canRemember
                      ? [
                          h(Text, { dimColor: true }, "·"),
                          h(Text, { bold: true, color: "black", backgroundColor: "green" }, " P "),
                          h(Text, { bold: true, color: "green" }, "放行并永久允许"),
                        ]
                      : []),
                    h(Text, { dimColor: true }, "·"),
                    h(Text, { bold: true, color: "black", backgroundColor: "white" }, " X "),
                    h(Text, null, "仅执行不续跑"),
                    h(Text, { dimColor: true }, "·"),
                    h(Text, { bold: true, color: "black", backgroundColor: "yellow" }, " N "),
                    h(Text, { color: "yellow" }, "拒绝"),
                  ),
                  h(
                    Text,
                    { dimColor: true, wrap: "truncate-end" },
                    "先在原任务目录精确执行被拦截动作，再基于原线程快照续跑收尾",
                  ),
                )
              : canReject
                ? h(
                    Box,
                    { flexDirection: "column" },
                    h(
                      Box,
                      { gap: 1, flexShrink: 0 },
                      h(Text, { bold: true, color: "black", backgroundColor: "yellow" }, " N "),
                      h(Text, { bold: true, color: "yellow" }, "拒绝（消除提醒）"),
                    ),
                    h(
                      Text,
                      { dimColor: true, wrap: "truncate-end" },
                      view.item.nonReplayableReason ?? "该项不可直接重放，仅支持查看详情或拒绝",
                    ),
                  )
                : h(
                    Box,
                    { flexDirection: "column" },
                    h(Text, { bold: true, dimColor: true }, `当前状态：${statusLabel}`),
                    h(
                      Text,
                      { dimColor: true, wrap: "truncate-end" },
                      "按 Esc 返回列表查看其他审批记录",
                    ),
                  ),
      ),
      h(Box, { flexShrink: 0 }, h(Text, { dimColor: true }, navigation)),
    );
  }

  const items = view.items.map((record) => ({
    id: record.id,
    title: formatApprovalItemTitle(record),
    meta: formatApprovalItemMeta(record),
  }));

  return h(
    Box,
    { flexDirection: "column", width: props.width, height: props.height },
    state.error === undefined ? null : h(Text, { color: "red" }, `读取失败：${state.error}`),
    h(SessionPicker, {
      items,
      width: props.width,
      maxRows: props.height - 2,
      busy: state.busy,
      labels: {
        title: view.includeHistory ? "定时任务审批（全部历史）" : "定时任务待确认操作",
        summary: (count) => `共 ${String(count)} 项`,
        empty: view.includeHistory
          ? "暂无定时任务审批记录"
          : "当前没有待确认或待核实的定时任务操作（按 a 查看历史记录）",
        select: "Enter 查看详情",
        busy: state.busyLabel ?? "读取中…",
      },
      onSelect: (id) => {
        controller.choose(id);
      },
      onCancel: back,
    }),
    h(
      Text,
      { dimColor: true },
      view.includeHistory
        ? "a 仅看待处理 · r 刷新 · Esc 返回聊天"
        : "a 查看全部历史 · r 刷新 · Esc 返回聊天",
    ),
  );
}

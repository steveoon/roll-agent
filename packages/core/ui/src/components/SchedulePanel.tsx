import { useCallback, useEffect, useRef, useState } from "react";
import { ScheduleExtensionDialog } from "./ScheduleExtensionDialog.tsx";
import type { RollUiApi } from "../api.ts";
import {
  SCHEDULE_ADD_EXAMPLE,
  SCHEDULE_KILL_CONFIRM,
  deriveRollServerAppPath,
  deriveScheduleWarnings,
  describeApprovalStatus,
  describeRunStatus,
  describeScheduleAction,
  describeScheduleActionResult,
  formatApprovalInputPreview,
  formatApprovalSummaryTarget,
  getInvocationCancelMode,
  isScheduleUnavailableError,
  type ScheduleAction,
} from "../lib/schedule-state.ts";
import type {
  ScheduleApprovalRow,
  ScheduleHostPermissions,
  ScheduleNotifyOnCompleteMode,
  ScheduleRow,
  ScheduleRunRow,
  ScheduleStatusSummary,
} from "../types.ts";
import {
  prepareScheduleExtension,
  type ScheduleExtensionSubmission,
} from "../lib/schedule-extension.ts";

export interface SchedulePanelProps {
  readonly api: RollUiApi;
  readonly onToast: (toast: {
    readonly tone: "success" | "warning";
    readonly message: string;
  }) => void;
  readonly onUnavailable: () => void;
  readonly onPendingApprovalsChange?: (count: number) => void;
}

const RUNS_LIMIT = 20;
const APPROVALS_LIMIT = 50;

export function SchedulePanel({
  api,
  onToast,
  onUnavailable,
  onPendingApprovalsChange,
}: SchedulePanelProps) {
  const [status, setStatus] = useState<ScheduleStatusSummary>();
  const [schedules, setSchedules] = useState<readonly ScheduleRow[]>();
  const [runs, setRuns] = useState<readonly ScheduleRunRow[]>();
  const [approvals, setApprovals] = useState<readonly ScheduleApprovalRow[]>();
  const [showResolvedApprovals, setShowResolvedApprovals] = useState(false);
  const [expandedApproval, setExpandedApproval] = useState<string>();
  const [loadError, setLoadError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const loadingRef = useRef(false);
  const [busy, setBusy] = useState<ScheduleAction>();
  const [busyTarget, setBusyTarget] = useState<string>();
  const [expandedRun, setExpandedRun] = useState<string>();
  const [permissionPolling, setPermissionPolling] = useState(false);
  const busyRef = useRef<ScheduleAction>(undefined);
  const [extensionConfirmation, setExtensionConfirmation] = useState<string>();
  const extensionDecision = useRef<((approved: boolean) => void) | undefined>(undefined);

  useEffect(
    () => () => {
      // Leaving the panel while a confirmation is open must never submit the request.
      extensionDecision.current?.(false);
      extensionDecision.current = undefined;
    },
    [],
  );

  function finishExtensionConfirmation(approved: boolean): void {
    const resolve = extensionDecision.current;
    extensionDecision.current = undefined;
    setExtensionConfirmation(undefined);
    resolve?.(approved);
  }

  const refresh = useCallback(async (): Promise<void> => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    try {
      const [nextStatus, nextSchedules, nextRuns, nextApprovals] = await Promise.all([
        api.getScheduleStatus(),
        api.listSchedules(),
        api.listScheduleRuns({ limit: RUNS_LIMIT }),
        api.listScheduleApprovals({
          limit: APPROVALS_LIMIT,
          includeResolved: showResolvedApprovals,
        }),
      ]);
      setStatus(nextStatus);
      setSchedules(nextSchedules);
      setRuns(nextRuns);
      setApprovals(nextApprovals);
      onPendingApprovalsChange?.(nextStatus.pendingApprovals ?? 0);
      setLoadError(undefined);
    } catch (error) {
      if (isScheduleUnavailableError(error)) {
        onUnavailable();
        return;
      }
      setLoadError(describeError(error));
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [api, onPendingApprovalsChange, onUnavailable, showResolvedApprovals]);

  useEffect(() => {
    refresh().catch(() => undefined);
  }, [refresh]);

  useEffect(() => {
    if (!permissionPolling) return;
    if (status?.service.hostPermissions?.readyForDesktopAutomation === true) {
      setPermissionPolling(false);
      return;
    }
    const timer = window.setInterval(() => {
      refresh().catch(() => undefined);
    }, 2_000);
    const stopTimer = window.setTimeout(() => {
      setPermissionPolling(false);
    }, 90_000);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(stopTimer);
    };
  }, [permissionPolling, refresh, status?.service.hostPermissions?.readyForDesktopAutomation]);

  async function runAction(
    action: ScheduleAction,
    body?: unknown,
    options: { readonly target?: string; readonly confirm?: string } = {},
  ): Promise<boolean> {
    if (
      busyRef.current !== undefined ||
      extensionDecision.current !== undefined ||
      loadingRef.current ||
      loadError !== undefined
    ) {
      return false;
    }
    const presentation = describeScheduleAction(action);
    const confirmText = options.confirm ?? presentation.confirm;
    if (confirmText !== undefined) {
      const approved =
        action === "extend"
          ? await new Promise<boolean>((resolve) => {
              extensionDecision.current = resolve;
              setExtensionConfirmation(confirmText);
            })
          : window.confirm(confirmText);
      if (!approved) return false;
    }
    busyRef.current = action;
    setBusy(action);
    setBusyTarget(options.target);
    try {
      const result = await api.runScheduleAction(action, body);
      onToast(describeScheduleActionResult(action, result));
      return true;
    } catch (error) {
      if (isScheduleUnavailableError(error)) {
        onUnavailable();
        return false;
      }
      onToast({ tone: "warning", message: describeError(error) });
      return false;
    } finally {
      busyRef.current = undefined;
      setBusy(undefined);
      setBusyTarget(undefined);
      await refresh();
    }
  }

  const acting = busy !== undefined;
  const controlsBusy = acting || loading || loadError !== undefined;
  const taskWritesBlocked = controlsBusy || status?.daemon.requiresRestart === true;
  const warnings = status === undefined ? [] : deriveScheduleWarnings(status);

  return (
    <section className="companion-panel schedule-panel" aria-labelledby="schedule-title">
      <ScheduleExtensionDialog
        open={extensionConfirmation !== undefined}
        description={extensionConfirmation ?? ""}
        onDecision={finishExtensionConfirmation}
      />
      <div className="section-heading">
        <div>
          <p className="eyebrow">SCHEDULER</p>
          <h2 id="schedule-title">定时任务管理</h2>
        </div>
        <button
          type="button"
          className="icon-button refresh-button"
          aria-label="刷新定时任务状态"
          title="刷新定时任务状态"
          disabled={acting || loading}
          aria-busy={loading}
          onClick={() => {
            refresh().catch(() => undefined);
          }}
        >
          ↻
        </button>
      </div>
      <p className="section-description">
        查看任务与运行结果，管理开机自启的调度服务。新建任务可以在 roll chat 里直接说（例如「每 30
        分钟帮我检查一次未读消息，执行 20 轮后停止」），也可以使用 CLI：
        <code>roll schedule add</code>
        ；全局参数（数据目录、并发数、通知开关）在「定时任务」配置分区调整。
      </p>

      {acting && busy !== undefined && (
        <div className="companion-busy" role="status">
          <span className="loading-bar" />
          <span>{describeScheduleAction(busy).progress}</span>
        </div>
      )}

      {loadError !== undefined && (
        <div className="companion-error" role="alert">
          <strong>状态读取失败</strong>
          <span>{loadError}</span>
          <small>点右上角 ↻ 重试。</small>
          {status !== undefined && (
            <small>下方保留上次成功读取的数据，可能已过时；恢复读取前暂停写操作。</small>
          )}
        </div>
      )}

      {warnings.map((warning) => (
        <div className="schedule-alert" role="alert" key={warning}>
          {warning}
        </div>
      ))}

      <ServiceCard
        status={status}
        loading={loading}
        acting={controlsBusy}
        onAction={async (action) => {
          await runAction(action);
        }}
      />

      {status?.service.hostPermissions !== undefined && (
        <HostPermissionsCard
          permissions={status.service.hostPermissions}
          serviceInstalled={status.service.installed}
          acting={controlsBusy}
          polling={permissionPolling}
          onRequest={async (permission) => {
            const ok = await runAction("request-permission", { permission, openSettings: true });
            if (ok) {
              setPermissionPolling(true);
            }
          }}
          onRevealHost={async () => {
            await runAction("reveal-host");
          }}
          onRestartService={async () => {
            await runAction("service-restart");
          }}
        />
      )}

      <section className="schedule-block" aria-labelledby="schedule-approvals-title">
        <div className="panel-heading-row">
          <div>
            <p className="eyebrow">APPROVAL INBOX</p>
            <h3 id="schedule-approvals-title">待确认操作</h3>
          </div>
          <div className="schedule-approval-header-actions">
            {status?.pendingApprovals !== undefined && status.pendingApprovals > 0 && (
              <span className="schedule-pill warn">{String(status.pendingApprovals)} 项待放行</span>
            )}
            <button
              type="button"
              className="secondary-button schedule-approval-header-btn"
              disabled={controlsBusy}
              onClick={() => {
                runAction("test-notification").catch(() => undefined);
              }}
            >
              测试通知
            </button>
            <button
              type="button"
              className="text-button"
              disabled={acting || loading}
              onClick={() => setShowResolvedApprovals((prev) => !prev)}
            >
              {showResolvedApprovals ? "仅看待处理" : "显示历史记录"}
            </button>
          </div>
        </div>
        {approvals === undefined ? (
          loading ? (
            <LoadingRows label="正在读取待确认操作" />
          ) : (
            <p className="empty-inline">待确认操作读取失败，请重试。</p>
          )
        ) : approvals.length === 0 ? (
          <p className="empty-inline">
            {showResolvedApprovals ? "暂无审批记录。" : "当前没有待确认或待核实的定时任务操作。"}
            <small>
              定时任务命中删除、路径越界或需确认工具时，会在这里展示完整操作与工作目录供一键放行。
            </small>
          </p>
        ) : (
          <ul className="schedule-approval-list">
            {approvals.map((approval) => (
              <ApprovalItem
                key={approval.id}
                approval={approval}
                busy={taskWritesBlocked}
                pending={busyTarget === approval.id}
                expanded={expandedApproval === approval.id}
                onToggleDetail={() => {
                  setExpandedApproval(expandedApproval === approval.id ? undefined : approval.id);
                }}
                onApprove={() => {
                  runAction("approve", { id: approval.id }, { target: approval.id }).catch(
                    () => undefined,
                  );
                }}
                onApproveAndRemember={() => {
                  runAction(
                    "approve",
                    { id: approval.id, rememberForSchedule: true },
                    { target: approval.id },
                  ).catch(() => undefined);
                }}
                onReject={() => {
                  runAction("reject", { id: approval.id }, { target: approval.id }).catch(
                    () => undefined,
                  );
                }}
              />
            ))}
          </ul>
        )}
      </section>

      <section className="schedule-block" aria-labelledby="schedule-tasks-title">
        <div className="panel-heading-row">
          <div>
            <p className="eyebrow">TASKS</p>
            <h3 id="schedule-tasks-title">任务</h3>
          </div>
          {schedules !== undefined && schedules.length > 0 && (
            <span className="section-count">{String(schedules.length).padStart(2, "0")} 项</span>
          )}
        </div>
        {schedules === undefined ? (
          loading ? (
            <LoadingRows label="正在读取任务列表" />
          ) : (
            <p className="empty-inline">任务列表读取失败，请重试。</p>
          )
        ) : schedules.length === 0 ? (
          <p className="empty-inline">
            暂无定时任务。
            <small>用 CLI 新建：{SCHEDULE_ADD_EXAMPLE}</small>
          </p>
        ) : (
          <ul className="schedule-item-list">
            {schedules.map((schedule) => (
              <ScheduleItem
                key={schedule.id}
                schedule={schedule}
                busy={taskWritesBlocked}
                pending={busyTarget === schedule.id}
                onExtend={(submission) =>
                  runAction("extend", submission.request, {
                    target: schedule.id,
                    confirm: submission.confirmation,
                  })
                }
                onNotifyChange={(mode) => {
                  runAction(
                    "notify-on-complete",
                    { id: schedule.id, notifyOnComplete: mode },
                    { target: schedule.id },
                  ).catch(() => undefined);
                }}
                onToggle={() => {
                  if (schedule.status === "completed") return;
                  const action = schedule.status === "active" ? "pause" : "resume";
                  runAction(action, { id: schedule.id }, { target: schedule.id }).catch(
                    () => undefined,
                  );
                }}
              />
            ))}
          </ul>
        )}
      </section>

      <section className="schedule-block" aria-labelledby="schedule-runs-title">
        <div className="panel-heading-row">
          <div>
            <p className="eyebrow">RECENT RUNS</p>
            <h3 id="schedule-runs-title">最近运行</h3>
          </div>
        </div>
        {runs === undefined ? (
          loading ? (
            <LoadingRows label="正在读取运行记录" />
          ) : (
            <p className="empty-inline">运行记录读取失败，请重试。</p>
          )
        ) : runs.length === 0 ? (
          <p className="empty-inline">
            暂无运行记录。
            <small>任务到期或 roll schedule run-now 触发后会出现在这里。</small>
          </p>
        ) : (
          <ul className="schedule-item-list">
            {runs.map((run) => (
              <RunItem
                key={run.id}
                run={run}
                busy={taskWritesBlocked}
                pending={busyTarget === run.id}
                expanded={expandedRun === run.id}
                onToggleDetail={() => {
                  setExpandedRun(expandedRun === run.id ? undefined : run.id);
                }}
                onCancel={(kill) => {
                  runAction(
                    "cancel",
                    { id: run.id, ...(kill ? { kill: true } : {}) },
                    { target: run.id, ...(kill ? { confirm: SCHEDULE_KILL_CONFIRM } : {}) },
                  ).catch(() => undefined);
                }}
              />
            ))}
          </ul>
        )}
      </section>
    </section>
  );
}

interface ServiceCardProps {
  readonly status: ScheduleStatusSummary | undefined;
  readonly loading: boolean;
  readonly acting: boolean;
  readonly onAction: (action: ScheduleAction) => Promise<void>;
}

function ServiceCard({ status, loading, acting, onAction }: ServiceCardProps) {
  if (status === undefined) {
    if (!loading) return <p className="empty-inline">调度服务状态读取失败，请重试。</p>;
    return (
      <div className="status-loading" role="status">
        <span className="loading-bar" />
        <span className="loading-bar" />
        <span className="sr-only">正在读取调度服务状态</span>
      </div>
    );
  }
  const service = status.service;
  const tone = service.installed ? (service.running ? "ok" : "warn") : "off";
  const phaseLabel = service.installed
    ? service.running
      ? "运行中"
      : "已安装 · 未运行"
    : "未安装";
  const trigger = (action: ScheduleAction): void => {
    onAction(action).catch(() => undefined);
  };
  return (
    <article className="companion-status-card">
      <div className="companion-status-topline">
        <span className={`status-dot ${tone}`} aria-hidden="true" />
        <strong>调度服务</strong>
        <span className={`companion-phase ${tone}`}>{phaseLabel}</span>
      </div>
      <div className="companion-status-grid">
        <span>数据目录</span>
        <code>{status.dataDir}</code>
        <span>DAEMON</span>
        <code>
          {status.daemon.liveness}
          {status.daemon.pid !== undefined ? ` · pid ${String(status.daemon.pid)}` : ""}
        </code>
        <span>任务统计</span>
        <code>
          启用 {status.schedules.active} · 暂停 {status.schedules.paused} · 已结束{" "}
          {status.schedules.completed}
        </code>
        <span>下次唤醒</span>
        <code>{status.nextWakeAt === undefined ? "—" : formatTime(status.nextWakeAt)}</code>
        {service.binary !== undefined && (
          <>
            <span>二进制</span>
            <code>
              {service.binary.status === "current"
                ? "与当前 roll 一致"
                : (service.binary.reason ?? service.binary.status)}
            </code>
          </>
        )}
        {service.error !== undefined && (
          <>
            <span>异常</span>
            <code>{service.error}</code>
          </>
        )}
      </div>
      <div className="companion-actions schedule-service-actions">
        {!service.installed ? (
          <button
            type="button"
            className="primary-button"
            disabled={acting}
            onClick={() => trigger("service-install")}
          >
            {describeScheduleAction("service-install").label}
          </button>
        ) : (
          <>
            <button
              type="button"
              className="secondary-button"
              disabled={acting}
              onClick={() => trigger("service-restart")}
            >
              {describeScheduleAction("service-restart").label}
            </button>
            <button
              type="button"
              className="secondary-button danger-action"
              disabled={acting}
              onClick={() => trigger("service-uninstall")}
            >
              {describeScheduleAction("service-uninstall").label}
            </button>
          </>
        )}
      </div>
    </article>
  );
}

interface HostPermissionsCardProps {
  readonly permissions: ScheduleHostPermissions;
  readonly serviceInstalled: boolean;
  readonly acting: boolean;
  readonly polling: boolean;
  readonly onRequest: (permission: "accessibility" | "screen-recording") => Promise<void>;
  readonly onRevealHost: () => Promise<void>;
  readonly onRestartService: () => Promise<void>;
}

function legacyCopyText(text: string): boolean {
  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
  document.body.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}

async function writeTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return legacyCopyText(text);
  }
}

function HostPermissionsCard({
  permissions,
  serviceInstalled,
  acting,
  polling,
  onRequest,
  onRevealHost,
  onRestartService,
}: HostPermissionsCardProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<{
    readonly tone: "copied" | "failed";
    readonly text: string;
  }>();
  const copyTimerRef = useRef<number>(undefined);
  const lastCopyAnnouncementRef = useRef("");

  useEffect(
    () => () => {
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  if (permissions.source === "unavailable") {
    return (
      <div className="companion-error" role="alert">
        <strong>无法探测后台系统权限</strong>
        <span>{permissions.error ?? "请检查 Roll Server 服务状态。"}</span>
      </div>
    );
  }

  const ready = permissions.readyForDesktopAutomation;
  const showDetails = !ready || detailsOpen;
  const overallTone = ready ? "ok" : "warn";
  const phaseLabel = ready ? "全部就绪" : polling ? "等待授权生效中…" : "需要配置";
  const appPath = deriveRollServerAppPath(permissions);
  const isMacOs27Plus = (permissions.osMajorVersion ?? 0) >= 27;
  const needsAx = permissions.accessibility !== "full";
  const needsScreen = permissions.screenRecording !== "granted";

  async function handleCopyPath(): Promise<void> {
    if (appPath === undefined) return;
    if (copyTimerRef.current !== undefined) {
      window.clearTimeout(copyTimerRef.current);
    }
    const ok = await writeTextToClipboard(appPath);
    let message = ok ? "已复制路径" : "复制失败";
    if (message === lastCopyAnnouncementRef.current) {
      message += "\u00A0";
    }
    lastCopyAnnouncementRef.current = message;
    setCopyFeedback({ tone: ok ? "copied" : "failed", text: message });
    copyTimerRef.current = window.setTimeout(() => {
      setCopyFeedback(undefined);
      copyTimerRef.current = undefined;
    }, 2_200);
  }

  const axTone =
    permissions.accessibility === "full"
      ? "ok"
      : permissions.accessibility === "partial"
        ? "warn"
        : "error";
  const axDotTone = permissions.accessibility === "full" ? "ok" : "warn";
  const axLabel =
    permissions.accessibility === "full"
      ? "完整已授权"
      : permissions.accessibility === "partial"
        ? "仅部分 App（需改为完整）"
        : "未授权";
  const screenTone = permissions.screenRecording === "granted" ? "ok" : "error";
  const screenDotTone = permissions.screenRecording === "granted" ? "ok" : "warn";
  const screenLabel = permissions.screenRecording === "granted" ? "已授权" : "未授权";
  const sourceLabel =
    permissions.source === "live-socket"
      ? "运行中的后台 Roll Server 实时探针"
      : "Roll Server 独立探针（后台服务未运行）";

  return (
    <article
      className={`companion-status-card schedule-permissions-card${ready ? "" : " is-attention"}`}
      aria-labelledby="schedule-permissions-title"
    >
      <div className="companion-status-topline schedule-permissions-topline">
        <span className={`status-dot ${overallTone}`} aria-hidden="true" />
        <div className="schedule-permissions-heading">
          <h3 id="schedule-permissions-title" className="schedule-permissions-title">
            后台系统权限
          </h3>
          {ready && !showDetails && (
            <span className="schedule-permissions-summary">
              {permissions.displayName} · 辅助功能与录屏已授权
            </span>
          )}
        </div>
        <div className="schedule-permissions-topline-end">
          {ready && (
            <button
              type="button"
              className="text-button schedule-approval-detail-toggle schedule-permissions-toggle"
              aria-expanded={showDetails}
              aria-controls="schedule-permissions-details"
              onClick={() => setDetailsOpen((prev) => !prev)}
            >
              <span aria-hidden="true">{showDetails ? "▾" : "▸"}</span>
              {showDetails ? "收起详情" : "查看详情"}
            </button>
          )}
          <span
            className={`companion-phase ${overallTone}`}
            role={polling ? "status" : undefined}
            aria-live={polling ? "polite" : undefined}
          >
            {phaseLabel}
          </span>
        </div>
      </div>
      {showDetails && (
        <div id="schedule-permissions-details" className="companion-status-grid">
          <span>权限主体</span>
          <code>
            {permissions.displayName} ({permissions.bundleId})
          </code>
          {appPath !== undefined && (
            <>
              <span>应用位置</span>
              <div className="schedule-permissions-path-row">
                <code className="schedule-permissions-path">{appPath}</code>
                <span className="schedule-permissions-copy-wrap">
                  <button
                    type="button"
                    className="secondary-button schedule-permissions-copy-btn"
                    data-copied={copyFeedback?.tone === "copied" ? "" : undefined}
                    data-failed={copyFeedback?.tone === "failed" ? "" : undefined}
                    onClick={() => {
                      handleCopyPath().catch(() => undefined);
                    }}
                  >
                    复制路径
                  </button>
                  <span
                    className={`schedule-permissions-copy-status${copyFeedback !== undefined ? ` is-${copyFeedback.tone}` : ""}`}
                    role="status"
                  >
                    {copyFeedback?.text ?? ""}
                  </span>
                </span>
              </div>
            </>
          )}
          <span>辅助功能</span>
          <code className="schedule-permissions-cell">
            <span className={`schedule-permissions-value ${axTone}`}>
              <span className={`status-dot ${axDotTone}`} aria-hidden="true" />
              <span>{axLabel}</span>
            </span>
            {permissions.accessibilityDetail ? (
              <span className="schedule-permissions-detail">{permissions.accessibilityDetail}</span>
            ) : null}
          </code>
          <span>录屏与录音</span>
          <code className="schedule-permissions-cell">
            <span className={`schedule-permissions-value ${screenTone}`}>
              <span className={`status-dot ${screenDotTone}`} aria-hidden="true" />
              <span>{screenLabel}</span>
            </span>
          </code>
          <span>探测来源</span>
          <code>{sourceLabel}</code>
        </div>
      )}
      {!ready && (
        <>
          <div className="schedule-permissions-guide">
            {isMacOs27Plus && needsAx && (
              <p>
                macOS 27「系统与 App 保护覆盖」主列表仅展示已授权
                App：点击下方「授权辅助功能」打开设置后，点左下角「+」→ 在弹出菜单直接选{" "}
                <strong>Roll Server</strong> → 选择「控制整台 Mac 和所有 App」确认即可。
              </p>
            )}
            {!isMacOs27Plus && (needsAx || needsScreen) && (
              <p>
                macOS 26 及以下在系统设置点左下角「+」默认打开 <strong>/Applications</strong>
                ，看不到隐藏资源库目录中的 <strong>Roll Server</strong>
                。若列表未自动出现：点下方 <strong>「在访达中定位 Roll Server」</strong>
                ，直接把访达中高亮的 <strong>Roll Server</strong>{" "}
                拖进系统设置列表；或在「+」选择框按 <kbd>⌘</kbd>
                <kbd>⇧</kbd>
                <kbd>G</kbd>{" "}
                {appPath !== undefined ? (
                  "粘贴上方路径。"
                ) : (
                  <>
                    粘贴 <strong>~/Library/Application Support/Roll/Roll Server.app</strong>。
                  </>
                )}
                {needsScreen ? "录屏权限勾选后点「重启服务复检」生效。" : ""}
              </p>
            )}
            {isMacOs27Plus && needsScreen && (
              <p>
                录屏权限：打开设置后在列表中勾选 <strong>Roll Server</strong>
                ，再点「我已授权，重启服务复检」生效。若列表未出现，点下方{" "}
                <strong>「在访达中定位 Roll Server」</strong> 拖入列表，或在「+」选择框按{" "}
                <kbd>⌘</kbd>
                <kbd>⇧</kbd>
                <kbd>G</kbd>{" "}
                {appPath !== undefined ? (
                  "粘贴上方路径。"
                ) : (
                  <>
                    粘贴 <strong>~/Library/Application Support/Roll/Roll Server.app</strong>。
                  </>
                )}
              </p>
            )}
          </div>
          <div className="companion-actions schedule-service-actions">
            {needsAx && (
              <button
                type="button"
                className="primary-button"
                disabled={acting}
                onClick={() => {
                  onRequest("accessibility").catch(() => undefined);
                }}
              >
                授权辅助功能（打开设置）
              </button>
            )}
            {needsScreen && (
              <button
                type="button"
                className={!needsAx ? "primary-button" : "secondary-button"}
                disabled={acting}
                onClick={() => {
                  onRequest("screen-recording").catch(() => undefined);
                }}
              >
                授权录屏（打开设置）
              </button>
            )}
            <button
              type="button"
              className="secondary-button"
              disabled={acting}
              onClick={() => {
                onRevealHost().catch(() => undefined);
              }}
            >
              在访达中定位 Roll Server
            </button>
            {serviceInstalled && (
              <button
                type="button"
                className="secondary-button"
                disabled={acting}
                onClick={() => {
                  onRestartService().catch(() => undefined);
                }}
              >
                我已授权，重启服务复检
              </button>
            )}
          </div>
        </>
      )}
    </article>
  );
}

interface ScheduleItemProps {
  readonly schedule: ScheduleRow;
  readonly busy: boolean;
  readonly pending: boolean;
  readonly onToggle: () => void;
  readonly onNotifyChange: (mode: ScheduleNotifyOnCompleteMode) => void;
  readonly onExtend: (submission: ScheduleExtensionSubmission) => Promise<boolean>;
}

function ScheduleItem({
  schedule,
  busy,
  pending,
  onToggle,
  onNotifyChange,
  onExtend,
}: ScheduleItemProps) {
  const [extensionOpen, setExtensionOpen] = useState(false);
  const active = schedule.status === "active";
  const notifyMode: ScheduleNotifyOnCompleteMode = schedule.notifyOnComplete ?? "inherit";
  return (
    <li className={pending ? "is-pending" : undefined}>
      <span className={`status-dot ${active ? "ok" : "off"}`} aria-hidden="true" />
      <div className="schedule-item-main">
        <div className="schedule-item-title">
          <strong>{schedule.name}</strong>
          <span className="schedule-pill neutral">{schedule.trigger}</span>
          {schedule.maxRun !== undefined && (
            <span className="schedule-pill neutral">单次 ≤ {schedule.maxRun}</span>
          )}
          {notifyMode === "on" && <span className="schedule-pill ok">完成通知：开</span>}
          {notifyMode === "off" && <span className="schedule-pill neutral">完成通知：关</span>}
          {schedule.liveRun !== undefined && (
            <span className="schedule-pill active">
              {schedule.liveRun.mode === "manual" ? "手动运行" : "自动运行"} ·{" "}
              {describeRunStatus(schedule.liveRun.status).label}
            </span>
          )}
        </div>
        <small>{schedule.roundsDisplay}</small>
        {schedule.toolGrantsDisplay !== undefined && (
          <small>已预授权白名单：{schedule.toolGrantsDisplay}</small>
        )}
        <small>
          {schedule.status === "completed"
            ? "自动周期已结束，运行历史保留"
            : active
              ? schedule.rounds.max !== null && schedule.rounds.started >= schedule.rounds.max
                ? "自动轮数已用尽，等待本轮结算"
                : `下次运行 ${schedule.nextRunAtDisplay ?? (schedule.nextRunAt === undefined ? "—" : formatTime(schedule.nextRunAt))}`
              : "已暂停 · 恢复后按当前配置重新授权"}
          {schedule.lastRunAt !== undefined
            ? ` · 上次 ${schedule.lastRunAtDisplay ?? formatTime(schedule.lastRunAt)}`
            : ""}
        </small>
        {schedule.lastError !== undefined && (
          <small className="schedule-item-error">{schedule.lastError}</small>
        )}
        {extensionOpen && (
          <ScheduleExtensionForm
            schedule={schedule}
            busy={busy}
            onExtend={onExtend}
            onComplete={() => setExtensionOpen(false)}
          />
        )}
      </div>
      <div className="schedule-item-actions">
        <select
          className="schedule-notify-select"
          aria-label={`${schedule.name} 完成通知策略`}
          value={notifyMode}
          disabled={busy}
          onChange={(event) => {
            const next = event.target.value;
            if (next === "inherit" || next === "on" || next === "off") {
              onNotifyChange(next);
            }
          }}
        >
          <option value="inherit">完成通知：跟随全局</option>
          <option value="on">完成通知：开启</option>
          <option value="off">完成通知：关闭</option>
        </select>
        {schedule.status === "completed" ? (
          <button
            type="button"
            className="text-button"
            disabled={busy || extensionOpen}
            onClick={() => setExtensionOpen(true)}
          >
            追加轮数
          </button>
        ) : (
          <button type="button" className="text-button" disabled={busy} onClick={onToggle}>
            {active ? "暂停" : "恢复"}
          </button>
        )}
      </div>
    </li>
  );
}

interface ScheduleExtensionFormProps {
  readonly schedule: ScheduleRow;
  readonly busy: boolean;
  readonly onExtend: (submission: ScheduleExtensionSubmission) => Promise<boolean>;
  readonly onComplete: () => void;
}

function ScheduleExtensionForm({
  schedule,
  busy,
  onExtend,
  onComplete,
}: ScheduleExtensionFormProps) {
  const [amount, setAmount] = useState("");
  const [submission, setSubmission] = useState<ScheduleExtensionSubmission>();
  const [error, setError] = useState<string>();
  const submit = async (): Promise<void> => {
    try {
      const prepared = prepareScheduleExtension(schedule, amount, submission, () =>
        crypto.randomUUID(),
      );
      setSubmission(prepared);
      setError(undefined);
      if (await onExtend(prepared)) onComplete();
    } catch (error) {
      setError(describeError(error));
    }
  };
  return (
    <form
      className="schedule-extension-form"
      onSubmit={(event) => {
        event.preventDefault();
        submit().catch(() => undefined);
      }}
    >
      <label>
        追加轮数
        <input
          aria-label={`为${schedule.name}追加轮数`}
          inputMode="numeric"
          value={amount}
          disabled={busy}
          onChange={(event) => setAmount(event.target.value)}
          placeholder="例如 30"
        />
      </label>
      <button type="submit" className="text-button" disabled={busy}>
        确认追加
      </button>
      <small>保留累计轮数和历史；成功后等待一个周期再执行。</small>
      {submission !== undefined && <small>结果不明确时，保留原轮数重试可避免重复追加。</small>}
      {error !== undefined && (
        <small role="alert" className="schedule-item-error">
          {error}
        </small>
      )}
    </form>
  );
}

interface RunItemProps {
  readonly run: ScheduleRunRow;
  readonly busy: boolean;
  readonly pending: boolean;
  readonly expanded: boolean;
  readonly onToggleDetail: () => void;
  readonly onCancel: (kill: boolean) => void;
}

function RunItem({ run, busy, pending, expanded, onToggleDetail, onCancel }: RunItemProps) {
  const presentation = describeRunStatus(run.status);
  const cancelMode = getInvocationCancelMode(run.status);
  const pendingSummary =
    run.pendingActions !== undefined && run.pendingActions.length > 0
      ? `被拦截操作：${run.pendingActions.join("、")}`
      : undefined;
  const detailParts = [pendingSummary, run.error ?? run.outputExcerpt].filter(
    (part): part is string => part !== undefined && part.length > 0,
  );
  const detail = detailParts.length > 0 ? detailParts.join("\n\n") : undefined;
  const duration = describeDuration(run);
  return (
    <li className={pending ? "is-pending" : undefined}>
      <span className={`schedule-pill ${presentation.tone}`}>{presentation.label}</span>
      <div className="schedule-item-main">
        <div className="schedule-item-title">
          <strong>{run.scheduleName}</strong>
          <span className="schedule-pill neutral">
            {run.mode === "manual" ? "手动触发" : "定时触发"}
          </span>
          {run.attempt > 1 && (
            <span className="schedule-pill neutral">
              第 {String(run.attempt)}/{String(run.maxAttempts)} 次尝试
            </span>
          )}
        </div>
        <small>
          计划 {formatTime(run.scheduledFor)}
          {run.startedAt !== undefined ? ` · 开始 ${formatTime(run.startedAt)}` : ""}
          {duration !== undefined ? ` · 耗时 ${duration}` : ""}
        </small>
        {detail !== undefined && (
          <button
            type="button"
            className="text-button schedule-detail-toggle"
            onClick={onToggleDetail}
          >
            {expanded
              ? "收起详情"
              : run.error !== undefined
                ? "查看失败原因"
                : run.status === "needs_confirmation"
                  ? "查看拦截与输出"
                  : "查看输出摘要"}
          </button>
        )}
        {expanded && detail !== undefined && <pre className="schedule-run-detail">{detail}</pre>}
      </div>
      {cancelMode !== undefined && (
        <button
          type="button"
          className={`text-button${cancelMode === "kill" ? " schedule-danger" : ""}`}
          disabled={busy}
          onClick={() => onCancel(cancelMode === "kill")}
        >
          {cancelMode === "kill" ? "终止并取消" : "取消"}
        </button>
      )}
    </li>
  );
}

interface ApprovalItemProps {
  readonly approval: ScheduleApprovalRow;
  readonly busy: boolean;
  readonly pending: boolean;
  readonly expanded: boolean;
  readonly onToggleDetail: () => void;
  readonly onApprove: () => void;
  readonly onApproveAndRemember: () => void;
  readonly onReject: () => void;
}

function ApprovalItem({
  approval,
  busy,
  pending,
  expanded,
  onToggleDetail,
  onApprove,
  onApproveAndRemember,
  onReject,
}: ApprovalItemProps) {
  const presentation = describeApprovalStatus(approval);
  const summaryTarget = formatApprovalSummaryTarget(approval.summary, approval.tool);
  const detailSections: Array<{ readonly title: string; readonly body: string }> = [];
  if (approval.inputJson !== undefined) {
    detailSections.push({
      title: "原始参数",
      body: formatApprovalInputPreview(approval.inputJson),
    });
  }
  if (approval.executionOutputExcerpt !== undefined) {
    const exit =
      approval.executionExitCode === undefined
        ? ""
        : `（退出码 ${String(approval.executionExitCode)}）`;
    detailSections.push({
      title: `已批准操作输出${exit}`,
      body: approval.executionOutputExcerpt,
    });
  }
  if (approval.executionError !== undefined) {
    detailSections.push({ title: "执行说明", body: approval.executionError });
  }
  if (approval.continuationOutputExcerpt !== undefined) {
    detailSections.push({ title: "续跑汇总", body: approval.continuationOutputExcerpt });
  }
  if (approval.continuationError !== undefined) {
    detailSections.push({ title: "续跑异常", body: approval.continuationError });
  }
  const hasDetail = detailSections.length > 0;
  const isActionable = approval.decision === "pending";
  const cardClasses = [
    "schedule-approval-card",
    isActionable ? "is-actionable" : undefined,
    approval.executionStatus === "uncertain" ? "is-uncertain" : undefined,
    pending ? "is-pending" : undefined,
  ]
    .filter((value): value is string => value !== undefined)
    .join(" ");

  return (
    <li className={cardClasses}>
      <div className="schedule-approval-card-head">
        <div className="schedule-approval-card-title">
          <span className={`schedule-pill ${presentation.tone}`}>{presentation.label}</span>
          <strong>{approval.scheduleName}</strong>
          {approval.reason !== undefined && (
            <span className="schedule-approval-reason">{approval.reason}</span>
          )}
        </div>
        <time className="schedule-approval-time" dateTime={approval.createdAt}>
          {formatTime(approval.createdAt)}
        </time>
      </div>

      <div className="schedule-approval-body">
        <div className="schedule-approval-command">
          <span className="schedule-approval-tool">{approval.tool}</span>
          {summaryTarget !== undefined && (
            <code className="schedule-approval-target">{summaryTarget}</code>
          )}
        </div>

        <dl className="schedule-approval-meta">
          <dt>工作目录</dt>
          <dd>
            <code>{approval.cwd}</code>
          </dd>
          <dt>审批编号</dt>
          <dd>
            <code>
              {approval.id}
              {approval.executionExitCode !== undefined
                ? ` · 退出码 ${String(approval.executionExitCode)}`
                : ""}
            </code>
          </dd>
        </dl>

        {!approval.replayable && isActionable && (
          <p className="schedule-approval-notice">
            {approval.nonReplayableReason ?? "该操作不支持离线一键重放，可拒绝后手动处理。"}
          </p>
        )}
        {approval.executionStatus === "uncertain" && (
          <p className="schedule-approval-notice">
            {approval.executionError ??
              "结果待核实：原执行进程在中途退出，未自动重试，请人工核实操作是否已生效。"}
          </p>
        )}

        {expanded && hasDetail && (
          <div className="schedule-approval-detail-list">
            {detailSections.map((section) => (
              <div className="schedule-approval-detail-section" key={section.title}>
                <span className="schedule-approval-detail-label">{section.title}</span>
                <pre className="schedule-run-detail">{section.body}</pre>
              </div>
            ))}
          </div>
        )}
      </div>

      {(hasDetail || isActionable) && (
        <div className="schedule-approval-footer">
          {hasDetail && (
            <button
              type="button"
              className="text-button schedule-approval-detail-toggle"
              aria-expanded={expanded}
              onClick={onToggleDetail}
            >
              <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
              {expanded ? "收起详情" : "查看参数与执行结果"}
            </button>
          )}
          {isActionable && (
            <div className="schedule-approval-actions">
              <button
                type="button"
                className="secondary-button danger-action schedule-approval-btn"
                disabled={busy}
                onClick={onReject}
              >
                拒绝
              </button>
              {approval.replayable && (
                <>
                  {approval.canRememberForSchedule === true && (
                    <button
                      type="button"
                      className="secondary-button schedule-approval-btn"
                      disabled={busy}
                      title={approval.rememberGrantDescription}
                      onClick={onApproveAndRemember}
                    >
                      放行并永久允许
                    </button>
                  )}
                  <button
                    type="button"
                    className="primary-button schedule-approval-btn"
                    disabled={busy}
                    onClick={onApprove}
                  >
                    放行并续跑
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function LoadingRows({ label }: { readonly label: string }) {
  return (
    <div className="status-loading" role="status">
      <span className="loading-bar" />
      <span className="loading-bar" />
      <span className="sr-only">{label}</span>
    </div>
  );
}

function formatTime(iso: string): string {
  const time = new Date(iso);
  return Number.isNaN(time.getTime()) ? iso : time.toLocaleString();
}

function describeDuration(run: ScheduleRunRow): string | undefined {
  if (run.startedAt === undefined || run.finishedAt === undefined) return undefined;
  const ms = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 1_000) return "<1 秒";
  if (ms < 60_000) return `${String(Math.round(ms / 1_000))} 秒`;
  if (ms < 3_600_000) return `${String(Math.round(ms / 60_000))} 分钟`;
  return `${String(Math.round(ms / 360_000) / 10)} 小时`;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "定时任务操作失败";
}

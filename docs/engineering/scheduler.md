# Scheduler 工程约定

修改调度账本、claim/lease、重试、超时、进程清理、daemon/service 或 schedule 命令时读取。

本文承接根 [AGENTS.md](../../AGENTS.md) 的专项工程约定。下文源码路径均相对于仓库根目录。

## `roll schedule` 分层与安全边界

- `packages/runtime/src/scheduler/` 持有 `ScheduleStore`（`schedules.db`）、trigger、claim/lease、
  retry、单例与终态状态机；不要把业务能力或 OS 进程管理放进 Store。
- `packages/core/src/scheduler-host/` 持有 daemon、exec spawn、PID/start-token 探活、进程树清场、
  service metadata 与用户级 admission lock；CLI 命令只做参数/展示与 host 编排。
- scheduler 不补齐所有错过周期：最多触发一次并从 claim 时刻重新锚定；同一 schedule 的 scheduled
  与 manual invocation 共用单例门禁。
- 终态与单例释放必须 fail-closed：executor/tree 为 `alive`、`descendants-alive`、`unknown` 或
  metadata 无法解析时保持占用；只有证明 tree dead/settled 或显式 `--abandon` 才释放。
- `retry + 未清进程树` 仍占单例。Service restart/update 必须通过用户级 admission 阻止新 claim，
  replacement 以 `installing + replacementFrom + generation` 持久化恢复身份。
- `roll schedule add --max-run` 是每任务上限（60s–24h，缺省 1h）；timeout 终态重分类必须使用
  original attempt + `timedOutAtMs` CAS，避免覆盖时限内成功或后续 attempt。
- 待确认审批表 `schedule_approvals` 与任务完成通知策略持久化于 `schedules.db` v12（只读查询保持兼容 v5–v12 且不写文件）：`schedule_approvals` 将
  `decision`、`executionStatus`、`continuationStatus` 三段独立记账；`schedules.notify_on_complete`（`inherit` / `on` / `off`，默认 `inherit`）允许按任务覆盖全局 `scheduler.notifications.on-complete`（默认关闭）；`invocations.round_number` 在 `claimDue` 扣减轮数时持久化本次自动运行的 1-based 轮号（避免延迟放行时误用任务累计 `roundsStarted`）；`invocations.completion_notified_attempt` 配合 `ScheduleStore.claimInvocationCompletionNotification` 在 `BEGIN IMMEDIATE` 事务内原子复核 `mode = 'scheduled'`，且当同 `(invocation_id, attempt)` 存在审批项时要求全部审批均已获批成功并完成合法续跑（`approved + succeeded + completed/needs_confirmation` 且至少一条 `completed`，保持 `A → C` 连续放行语义，对拒绝/过期/失败/跳过顺序无关地不误报整轮成功），保证常规完成与并发多审批续跑收尾每轮至多触发一次完成通知（不误报手动 `run-now`、仅执行不续跑、未决或部分未执行多审批以及重试中间态）。`roll.edit_file` 与
  `roll.write_file` 在无人值守拦截期仍先通过原有读前/匹配前置校验，并将审批瞬间的原始字节
  `baselineDigest`（`string | null`）与路径准入快照持久化到 `preconditions_json`（不污染
  `input_json` / `input_hash`）。放行前先实时复核显式 `deny` 红线（含工具级 `overrides=deny` 与无
  覆盖时的 `runtime.approval.default=deny`）并原子 CAS 写 `approved + running`，再直接通过工具桥
  确定性执行被批动作（长跑 `exec_command` 轮询至真正退出才落终态；文件写操作在非 `deny` 复核后严
  格比对审批基线与路径准入，等待期间文件发生任何变更或缺少基线的旧覆写单均 fail-closed 拒绝写入以
  保留用户内容），随后基于原执行线程快照 `forkSession` 续跑收尾。续跑阶段通过
  `ContinuationReplayGuardPolicy` 对原线程及同一运行尝试内所有已成功放行动作中可识别的已完成非
  只读操作做运行时去重拦截（同时规范化 `path` 与 `file_path`），且多代 fork 保留 `scheduled` 祖先
  血统。动作执行中途崩溃探活 `dead` 时 fail-closed 标为 `uncertain` 绝不自动重试；动作已成功而续跑
  中途崩溃时保留动作成功并将续跑标为 `failed`。桌面 / Webhook 通知（待确认与完成通知）均严格脱敏，不外发模型正文 `outputExcerpt`、完整命令或原始工具入参，普通
  `roll chat --json` 保持原有摘要契约不输出原始工具入参，仅本机审批详情/放行确认预览展示格式化原
  样参数。

## 使用与排查

命令、操作步骤和平台限制见 [定时任务指南](../how-to-schedule-tasks.md)。

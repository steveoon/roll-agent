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
- 待确认审批表 `schedule_approvals`、任务级能力白名单 `schedules.tool_grants_json`、运行失败分类 `invocations.failure_kind` 与任务完成通知策略持久化于 `schedules.db` v13（只读查询保持兼容 v5–v13 且不写文件）：`schedule_approvals` 将
  `decision`、`executionStatus`、`continuationStatus` 三段独立记账；`schedules.notify_on_complete`（`inherit` / `on` / `off`，默认 `inherit`）允许按任务覆盖全局 `scheduler.notifications.on-complete`（默认关闭）；`invocations.round_number` 在 `claimDue` 扣减轮数时持久化本次自动运行的 1-based 轮号（避免延迟放行时误用任务累计 `roundsStarted`）；`invocations.completion_notified_attempt` 配合 `ScheduleStore.claimInvocationCompletionNotification` 在 `BEGIN IMMEDIATE` 事务内原子复核 `mode = 'scheduled'`，且当同 `(invocation_id, attempt)` 存在审批项时要求全部审批均已获批成功并完成合法续跑（`approved + succeeded + completed/needs_confirmation` 且至少一条 `completed`，保持 `A → C` 连续放行语义，对拒绝/过期/失败/跳过顺序无关地不误报整轮成功），保证常规完成与并发多审批续跑收尾每轮至多触发一次完成通知（不误报手动 `run-now`、仅执行不续跑、未决或部分未执行多审批以及重试中间态）。`roll.edit_file` 与
  `roll.write_file` 在无人值守拦截期仍先通过原有读前/匹配前置校验，并将审批瞬间的原始字节
  `baselineDigest`（`string | null`）与路径准入快照持久化到 `preconditions_json`（不污染
  `input_json` / `input_hash`）。放行前先实时复核显式 `deny` 红线（含工具级 `overrides=deny` 与无
  覆盖时的 `runtime.approval.default=deny`）并原子 CAS 写 `approved + running`，再直接通过工具桥
  确定性执行被批动作（长跑 `exec_command` 轮询至真正退出才落终态；文件写操作在非 `deny` 复核后严
  格比对审批基线与路径准入，等待期间文件发生任何变更或缺少基线的旧覆写单均 fail-closed 拒绝写入以
  保留用户内容），随后通过受控入口 `ConversationEngine.resumeScheduledContinuationSession` 在当次运行的
  原 `scheduled` 线程上原地续跑收尾（不再 `forkSession` 产生新的 `interactive` 会话污染对话列表；对外
  `resumeSession` 仍保持对 `scheduled` 线程的只读保护；同轮多审批并发续跑通过 `SessionClaims` 独占锁
  等待前序续跑释放（等待上限默认跟随 `runtime.turnTimeoutMs`，拿到锁后再读取最新快照与已完成审批刷新
  防重放指纹，避免锁前 TOCTOU 竞态；超时则保留已批准动作成功状态并引导通过 `--from-run` 查看接管；
  同时兼容升级过渡期遗留的旧版派生续跑线程）。续跑阶段通过
  `ContinuationReplayGuardPolicy` 对原线程及同一运行尝试内所有已成功放行动作中可识别的已完成非
  只读操作做运行时去重拦截（同时规范化 `path` 与 `file_path`），基于续跑后的线程人工派生讨论时仍保留
  `scheduled` 祖先血统。动作执行中途崩溃探活 `dead` 时 fail-closed 标为 `uncertain` 绝不自动重试；动作已成功而续跑
  中途崩溃时保留动作成功并将续跑标为 `failed`。桌面 / Webhook 通知（待确认与完成通知）均严格脱敏，不外发模型正文 `outputExcerpt`、完整命令或原始工具入参，普通
  `roll chat --json` 保持原有摘要契约不输出原始工具入参，仅本机审批详情/放行确认预览展示格式化原
  样参数。
- 定时任务执行策略与后台宿主约定：
  - macOS 用户服务（LaunchAgent）默认通过开源原生宿主 `Roll Server.app`（`com.roll-agent.server`，原子同步至 `~/Library/Application Support/Roll/Roll Server.app`）以 `--supervise --control-socket <sock> -- <node> ...` 启动调度 daemon，保持 `Roll Server.app` 为整棵后代进程树的 macOS TCC Responsible Process；旧版裸 `node` LaunchAgent 自动识别为 `outdated` 并在 `service restart`/`install` 时平滑升级。控制面 socket（`0700` 目录 + `0600` + `getpeereid` 校验同 UID）仅提供真实后台进程的 `probe`/`request` 权限探测与引导注册。
  - Windows 计划任务沿用当前用户的 `InteractiveToken`。安装和重启时，Core 在停止旧服务之前将包内对应架构的宿主原子写入 `~/.roll-agent/scheduler/server/Roll Server-<SHA-256 前 16 位>.exe`。服务记录保存独立路径和完整摘要。相同内容复用同一副本，握手和 `installed` 记录写入成功后才清理旧副本。只读状态检查不会安装或清理文件。旧的直接启动 Node、直接指向包目录和摘要变化会提示 `restart --installed-settings`。
  - 宿主只接受文件名为 `node.exe` 的目标。计划任务使用 `--retry-ms=60000 --log-file <scheduler.log> -- <node.exe> ...`。宿主以 `CREATE_NO_WINDOW` 启动 Node，用句柄白名单将标准输入接到 `NUL`、标准输出和错误追加到同一份日志。Node 初始化前的错误也能落盘。创建进程时即关联 Job Object，仅回收 daemon，独立 exec 仍按账本处理。
  - Windows 11 实测计划任务未对所有非零退出自动重启，宿主因此每分钟重试一次，最多 3 次，最终透传退出码。`schtasks /End` 返回时旧进程可能尚未退出，卸载和回滚最多等 5 秒取得 daemon 锁，再清理账本和任务。
  - `roll update` 成功自更新后用 `service restart --installed-settings` 沿用已安装的账本目录、并发上限和保留策略。手动重启默认应用当前配置。
  - Windows 的 `schedule setup` 和 `schedule service status` 检查宿主文件、提示登录和 UAC/UIPI 限制。macOS 的 `schedule setup` 升级或刷新权限时用已安装服务的控制通道和重启设置，保留账本目录、并发数与保留策略。独立探针只供诊断。
  - 单轮执行中若检测到未恢复的系统权限阻断（如 `perm_denied` / `ax_error -25211` / `desktop_status` 报告受限），以 `terminal: true, failureKind: "permission_denied"` 结算。自动调度被暂停时发送一次脱敏权限告警。
  - `desktop_batch` 在外层调用成功时也可能包含失败。仅从失败步骤的 `error` 和收尾的 `observeError` 判断权限错误。单步和批量按同一 Agent 的对应操作判断恢复，成功列窗不能清除观察失败。
  - 任务授权只处理原策略要求确认的操作。内建写入和编辑工具通过 `fileWriteBaseline.admittedExternal` 标识工作区外写入，这类写入不能凭工具名免确认。
  - 任务级能力白名单 `ScheduleToolGrantPolicy`（`packages/runtime/src/policy/schedule-grant-policy.ts`）位于 `ConfigurableToolPolicy` 与 `UnattendedToolPolicy` 之间：绝不绕过底层 `deny` 与 `destructiveHint` 红线；工作区外只读文件访问（`gateExternalPath` 已统一收口先经过 `ToolPolicy`）仅在显式 `allowReadPaths` 规范化命中（防前缀伪匹配与 symlink 逃逸）时放行；安全 Shell 仅在 `allowSafeShell` 下放行工作区内非危险命令。审批放行支持 `rememberForSchedule`（经 `derivePermanentGrantPatchFromApproval` 过滤破坏性/写文件/危险或越界 Shell 后原子追加到 `schedules.tool_grants_json`，续跑立即生效）。
- 定时会话生命周期清理遵循跨库 fail-closed 编排（`packages/core/src/scheduler-host/prune-scheduled-threads.ts`）：账本 `pruneInvocations` 与定时会话清理共用同一份 `scheduler.retention` 策略（默认 30 天、单任务最多 100 条；daemon 启动时锁定保留期配置快照，运行期不热加载重读以免配置文件移走时回退默认 30 天，配置损坏无法确认时跳过清理绝不降级使用更短期限；`service install` / `service restart` 将安装当时解析出的 `retention` 一并固化进服务启动参数与 `scheduler-service.json`，早期未固化 `retention` 的旧服务定义跳过自动清理以避免项目外回退默认 30 天），并统一保护活跃运行（含 `tree_unsettled`）与未完结审批（含 `needs_confirmation` 下的 `pending` / `running` / `uncertain` / `continuation_status=running`；只要所属 `invocations` 行仍存活就不拆散删除同轮已终结的 `schedule_approvals`，确保同轮完成通知判定始终面对完整审批集合）。先在对应 `threads.db` 通过 `ThreadStore.deleteScheduledThread` 校验 `origin.kind === "scheduled"`、调度三元组及归属 `ledgerDir` 且未被占用后级联删除，确认删除或缺失后再成对移除 `schedule_thread_refs`，并对同 `ledgerDir` 孤儿 `scheduled` 线程做兜底清理（绝不删除 `interactive`、人工派生讨论、未迁移 `origin_json IS NULL` 或异库线程）。数据库压缩显式区分 `skip | auto | force` 三态：`auto`（daemon 每小时巡检）与 `force`（手动 `roll schedule prune`）在无新删除时也会检查空闲页以支持忙后空闲补压，且均通过 `SessionClaims.maintenance()` 无占用门禁执行 `VACUUM`；`--skip-compact` 走 `skip` 绝不触发 `VACUUM`。

## 使用与排查

命令、操作步骤和平台限制见 [定时任务指南](../how-to-schedule-tasks.md)。

---
"@roll-agent/runtime": minor
"@roll-agent/core": minor
---

新增定时任务待确认操作的脱敏 Push 通知与一键确定性放行续跑闭环（含 CLI、Roll UI 与 `roll chat` 交互入口）：

- **结构化待确认账本与确定性工具执行（`@roll-agent/runtime`）**：`UnattendedToolPolicy` 完整捕获被拦截的工具入参，文件写操作在无人值守拦截期仍遵循原有前置校验并持久化审批瞬间的字节摘要与路径准入基线；`schedules.db` 升级至 `v11`（只读兼容 `v5–v11`）新增 `schedule_approvals` 表，将审批决定、工具执行与续跑收尾三段独立记账；新增 `AgentSession.executeApprovedTool`（遵守显式 `deny` 红线，长跑 `exec_command` 持续轮询至终态退出，`roll.edit_file` 与 `roll.write_file` 严格复核审批基线并在等待期文件变更时 fail-closed 保留用户内容）与 `ConversationEngine` 可选 `workdir` 支持；进程崩溃重启时区分动作中断（fail-closed 标为 `uncertain` 绝不重试）与续跑中断（保留动作成功并标续跑 `failed`）；多代 `forkSnapshot` 保留定时任务 `scheduled` 来源血统；同时修正工作区内绝对路径在 `path-audit` 中被误判为 `outside-workspace` 的问题。
- **脱敏 Push 通知、CLI 审批、Roll UI 收件箱与 `roll chat` `/approvals` 面板（`@roll-agent/core`）**：定时任务进入 `needs_confirmation` 时默认发送本机原生桌面通知，支持 `scheduler.notifications` 配置可选 Webhook（`json` / `feishu`；其中 `feishu` 发送面向群聊阅读的 Card 2.0 脱敏消息卡片，支持 `webhook-secret` HMAC-SHA256 签名校验、严格飞书成功回执白名单检测、`${ENV_VAR}` 占位符兼容与同指纹冷却去重），推送内容仅含脱敏摘要、处理指引与审批 ID 不外发完整命令参数，普通 `roll chat --json` 保持原有摘要契约不暴露原始入参；新增 `roll schedule approvals` / `approve`（含本机原样参数预览）/ `reject` / `test-notification`（支持 `--config` 显式绑定配置）子命令、`roll ui`「定时任务管理」顶部「待确认操作」卡片化收件箱、「测试通知」入口与侧边栏计数徽标（`roll ui --config` 严格绑定目标配置），以及 `roll chat`（Ink 全屏与基础 REPL）启动待确认提醒、状态栏待确认徽标与 `/approvals` 交互审批面板；放行前实时校验显式 `deny` 与默认 `deny` 策略，续跑阶段通过 `ContinuationReplayGuardPolicy` 对原线程及同一运行尝试内全部已成功放行动作（含 `path` / `file_path` 路径归一化）做运行时防重放保护。

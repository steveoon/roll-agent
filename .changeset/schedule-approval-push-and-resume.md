---
"@roll-agent/runtime": minor
"@roll-agent/core": minor
---

新增定时任务待确认操作的脱敏 Push 通知与一键确定性放行续跑闭环（含 CLI、Roll UI 与 `roll chat` 交互入口）：

- **结构化待确认账本与确定性工具执行（`@roll-agent/runtime`）**：`UnattendedToolPolicy` 完整捕获被拦截的工具入参，`schedules.db` 升级至 `v11`（只读兼容 `v5–v11`）新增 `schedule_approvals` 表，将审批决定、工具执行与续跑收尾三段独立记账；新增 `AgentSession.executeApprovedTool`（遵守显式 `deny` 红线）与 `ConversationEngine` 可选 `workdir` 支持，并在进程中途崩溃重启时 fail-closed 标记为 `uncertain`（结果待核实）且绝不自动重试；同时修正工作区内绝对路径在 `path-audit` 中被误判为 `outside-workspace` 的问题。
- **脱敏 Push 通知、CLI 审批、Roll UI 收件箱与 `roll chat` `/approvals` 面板（`@roll-agent/core`）**：定时任务进入 `needs_confirmation` 时默认发送本机原生桌面通知，支持 `scheduler.notifications` 配置可选 Webhook（`json` / `feishu`）与同指纹冷却去重，推送正文仅含脱敏摘要与审批 ID 不外发完整命令参数；新增 `roll schedule approvals` / `approve` / `reject` 子命令、`roll ui`「定时任务管理」顶部「待确认操作」收件箱与侧边栏计数徽标，以及 `roll chat`（Ink 全屏与基础 REPL）启动待确认提醒、状态栏待确认徽标与 `/approvals` 交互审批面板，实现原任务目录确定执行已批准操作后再基于快照续跑收尾。

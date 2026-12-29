---
"@roll-agent/core": minor
"@roll-agent/runtime": minor
"@roll-agent/ruyi-agent": patch
---

为 macOS 定时任务新增独立的原生后台宿主 `Roll Server.app`（`com.roll-agent.server`）与一次性系统权限引导（`roll schedule setup`、`roll chat` 提醒与 `roll ui` 后台权限卡片），替代直接对裸 `node` 进程授权，升级 Node / Roll / Agent 不再丢失辅助功能与录屏权限；运行时若遭遇未恢复的系统权限阻断会自动暂停任务并发送修复告警。

新增任务级能力预授权白名单（`toolGrants`）与审批收件箱「放行并加入本任务永久允许」闭环（支持 `roll__schedule_create`、`roll schedule add --grant-*`、`roll schedule approve --remember`、Chat `/approvals` 快捷键 `P` 与 Roll UI 按钮），并统一收口只读外路径检查进 `ToolPolicy`，在保持日常聊天默认安全策略与破坏性/`deny` 红线的前提下消除定时任务重复审批打扰；调度账本 `schedules.db` 自动迁移至 v13（只读保持兼容 v5–v13）。

修复 `@roll-agent/ruyi-agent` 在仅传 `windowId` 时回退全局窗口扫描的问题，并在 macOS `desktop_status` 中区分完整辅助功能授权与部分 App 覆盖授权。

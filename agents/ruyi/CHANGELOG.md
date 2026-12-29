# @roll-agent/ruyi-agent

## 0.1.3

### Patch Changes

- [#379](https://github.com/steveoon/roll-agent/pull/379) [`90a2de4`](https://github.com/steveoon/roll-agent/commit/90a2de4e01d8ae6305b36ecbdb3e8105aa288549) Thanks [@steveoon](https://github.com/steveoon)! - 为 macOS 定时任务新增独立的原生后台宿主 `Roll Server.app`（`com.roll-agent.server`）与一次性系统权限引导（`roll schedule setup`、`roll chat` 提醒与 `roll ui` 后台权限卡片），替代直接对裸 `node` 进程授权，升级 Node / Roll / Agent 不再丢失辅助功能与录屏权限；运行时若遭遇未恢复的系统权限阻断会自动暂停任务并发送修复告警。
  
  新增任务级能力预授权白名单（`toolGrants`）与审批收件箱「放行并加入本任务永久允许」闭环（支持 `roll__schedule_create`、`roll schedule add --grant-*`、`roll schedule approve --remember`、Chat `/approvals` 快捷键 `P` 与 Roll UI 按钮），并统一收口只读外路径检查进 `ToolPolicy`，在保持日常聊天默认安全策略与破坏性/`deny` 红线的前提下消除定时任务重复审批打扰；调度账本 `schedules.db` 自动迁移至 v13（只读保持兼容 v5–v13）。
  
  修复 `@roll-agent/ruyi-agent` 在仅传 `windowId` 时回退全局窗口扫描的问题，并在 macOS `desktop_status` 中区分完整辅助功能授权与部分 App 覆盖授权。

## 0.1.2

### Patch Changes

- Updated dependencies []:
  - @roll-agent/sdk@2.0.1

## 0.1.1

### Patch Changes

- Updated dependencies [[`fd38bca`](https://github.com/steveoon/roll-agent/commit/fd38bca450f909580dfb87832ae2e6b6385eb27a)]:
  - @roll-agent/sdk@2.0.0

## 0.1.0

### Minor Changes

- [#359](https://github.com/steveoon/roll-agent/pull/359) [`74a9767`](https://github.com/steveoon/roll-agent/commit/74a9767438054267839e083c513c75935597a5ee) Thanks [@steveoon](https://github.com/steveoon)! - 新增如意桌面操控 Agent，可用 `roll agent install ruyi` 安装。macOS 内置双架构原生助手，无需现场编译即可使用本地 OCR 和操作提示。

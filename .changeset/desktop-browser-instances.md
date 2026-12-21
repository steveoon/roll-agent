---
"@roll-agent/protocol": minor
"@roll-agent/runtime": minor
"@roll-agent/browser": minor
"@roll-agent/browser-use-agent": minor
"@roll-agent/sdk": patch
---

Desktop Bridge 支持按调用授权。启用新契约的宿主可通过 `browser_status` 发现当前对话可见的浏览器实例，使用 `browserInstance` 选择目标，在同一对话中切换实例并返回原页面。不同实例可并行，同一资源串行，快照、审批与待发回复按受信目标隔离。首次打开 BOSS 沟通页也会检查导航策略。

旧宿主默认继续走单实例通道。显式配置的桥接地址或凭证无效时中止启动。无效的桌面桥接元数据会中止调用。首次导航需要确认时由 Runtime 请求用户批准。候选人、岗位引用失效后需重新获取列表。使用隔离主目录的进程可通过 `BROWSER_WORKFLOW_ROOT` 共享同一用户的工作流版本和启停状态。

---
"@roll-agent/protocol": minor
"@roll-agent/runtime": major
"@roll-agent/browser": major
"@roll-agent/browser-use-agent": major
"@roll-agent/sdk": major
---

Desktop Bridge 改为强制按次授权。旧宿主须与 Runtime、SDK、Browser 和 browser-use-agent 一起升级。移除单实例模式探测与相关 Runtime 导出。仅向 Runtime 提供桥接地址和宿主凭证。SDK 和 DesktopBridgeAdapter 要求短期凭证、对话 ID 和轮次 ID。直接调用适配器时先用 `resolveCallGrant()` 核实授权，再用 `bindThreadState()` 绑定会话。未配置 Bridge 的 CLI 和外部 Chrome 保持原有行为。

可通过 `browser_status` 发现获准实例，用 `browserInstance` 在同一对话中切换实例并返回原页面。不同实例可并行，同一资源串行。首次打开 BOSS 沟通页会检查导航策略。宿主在实例授权中提供 `trackingAgentId` 后，同一 MCP 连接可按账号分别上报事件。缺少映射时跳过上报并告警。使用独立主目录的进程可通过 `BROWSER_WORKFLOW_ROOT` 共享同一用户的工作流版本和启停状态。

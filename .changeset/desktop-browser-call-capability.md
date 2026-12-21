---
"@roll-agent/protocol": minor
"@roll-agent/runtime": major
"@roll-agent/core": major
---

Desktop Bridge 宿主请同步升级请求校验。Core 从 browser-use-agent 的 MCP 工具声明读取能力，Runtime 在每次 `POST /v1/browser-calls` 授权请求中附带已校验的 `capability`。使用 `@roll-agent/protocol@0.16.0` 严格校验的宿主会拒绝新字段。请按 [Desktop Bridge 接入说明](https://github.com/steveoon/roll-agent/blob/main/agents/browser-use/references/desktop-bridge.md) 升级并拒绝缺少有效支持声明的内嵌调用。普通 CLI 无需调整配置，模型可见工具和 Runtime JSON-RPC 保持不变。

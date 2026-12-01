---
"@roll-agent/protocol": minor
"@roll-agent/client-node": minor
"@roll-agent/runtime": minor
---

支持桌面客户端界面受控定制与多命名自由工作台交互（Runtime Protocol 1.8）：

- **`@roll-agent/protocol`（Protocol 1.8）**：新增可选服务端请求 `clientUi.request`、`client-ui` 特性标识及 `@roll-agent/protocol/schema/1.8` JSON Schema，覆盖壳层主题/紧凑度/全局快捷指令（`shell`）、右侧多命名自由工作台（`workbench` 的 `create` / `upsert` / `switch` / `delete` 意图、专属顶栏 `quickActions`、声明式组件目录与沙盒界面、`savedWorkbenches` 摘要）以及 `patch` / `act` 的 `expectedRevision` 乐观并发基线校验，同时保持 `1.0–1.7` 严格版本隔离与向后兼容。
- **`@roll-agent/client-node`**：默认优先协商 Protocol `"1.8"`，通过 `client.capabilities.set` 按需协商并动态注册/撤销 `clientUi.request` 处理器。
- **`@roll-agent/runtime`**：在协商启用 `clientUi.request` 或注入嵌入式 `AgentSession.setClientUiHandler()` 时暴露 `roll__client_ui_inspect` 与 `roll__client_ui_update` 内建工具及零源码系统提示词指导；补齐网关入参容错归一化、会话层 15 秒截止时间主动中止与迟到结果拦截，并将客户端 `rejected` / `unavailable` 精确映射为 `invalid_input` / `tool_failed` 工具执行结果。

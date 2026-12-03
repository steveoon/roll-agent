---
"@roll-agent/protocol": minor
"@roll-agent/client-node": minor
"@roll-agent/runtime": minor
"@roll-agent/companion": patch
---

Runtime Protocol 1.8 支持桌面客户端按需向 Agent 开放界面查看、工作台修改和组件操作。

- **Protocol** 新增本地可选请求 `clientUi.request`、特性标识 `client-ui` 和 `@roll-agent/protocol/schema/1.8`。客户端可查看或更新壳层主题、快捷指令和多个命名工作台，包括工作台顶栏动作及声明式或沙盒界面。`switch` 和 `delete` 必须显式提供非空白的 `workbenchId`。`patch` 和 `act` 可使用 `expectedRevision` 检查并发修改。旧客户端仍可协商 1.0–1.7。
- **Client Node** 默认优先协商 1.8，支持在连接期间通过 `client.capabilities.set` 注册或撤销 `clientUi.request` 处理器。
- **Runtime** 在客户端确认启用该能力或嵌入式宿主调用 `AgentSession.setClientUiHandler()` 后提供 `roll__client_ui_inspect` 和 `roll__client_ui_update`。请求默认最多等待 15 秒，能力撤销会立即结束挂起请求。客户端返回的 `rejected` 和 `unavailable` 分别映射为 `invalid_input` 和 `tool_failed`。
- **Companion** 连接 1.8 Runtime 时仍可读取已授权的 App 结果，并可通过 Relay Wire 1.4 读取和设置会话推理强度。桌面界面操作仅在本地连接开放。

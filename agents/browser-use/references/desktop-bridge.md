# Desktop Bridge 多实例接入

宿主维护浏览器实例、登录分区、页面、任务绑定和访问控制。Runtime 在每次调用前向宿主申请授权。browser-use-agent 通过单页 CDP 执行操作，负责选页、操作审批和导航检查。实例名仅标识一个浏览器环境，无法证明网站当前登录身份。

例如，某个对话只能使用 A、B。调用 `browser_status({})` 后得到这两个实例，分别用 `zhipin_read_messages({browserInstance:"A"})` 和 `zhipin_read_messages({browserInstance:"B"})` 查看消息。下一轮继续 A 时，宿主返回 A 原来的绑定，即使前台正在查看 B。原页关闭或被接管就中断，等待用户重新选择。

## 升级和启用

1. 将 Runtime、Protocol、SDK、Browser 和 browser-use-agent 升级到支持本协议的配套版本，宿主实现下表中的授权接口。旧版 Runtime 可能把宿主凭证传给 Agent，旧版 Agent 也可能拒绝新增的严格授权字段。先在隔离环境验证整套版本，再一起切换。已配置 Bridge 的旧版单实例宿主也需要升级。
2. 仅向 Runtime 提供回环地址 `ROLL_DESKTOP_BROWSER_BRIDGE_URL` 和宿主凭证 `ROLL_DESKTOP_BROWSER_BRIDGE_TOKEN`。嵌入 ConversationEngine 时可传 `desktopBrowserBridge: { bridgeUrl, authToken }`。配置 Bridge 即启用按次授权，无需额外开关。环境变量缺项或值冲突时清除桥接变量并中止启动。
3. 通过标准 MCP 将 Runtime 直连 browser-use-agent。只有宿主明确返回 `external` 才允许该次调用进入外部实例池。授权失败、超时、异常响应和重定向均中断。普通 CLI 不配置 Bridge 时沿用原行为。

从 `@roll-agent/protocol@0.16.0` 升级时，请同步更新宿主的 `desktopBrowserCallRequestSchema`。旧版严格校验会拒绝带有 `capability` 的请求。启用内嵌浏览器前，请在安装或注册时确认 browser-use-agent 支持工具声明（从 1.0.0 起提供），版本不符时提示升级。此变更只涉及本机 Bridge，不改变 Runtime JSON-RPC 的 `turn.start`。

## 单次调用

协议定义由 `@roll-agent/protocol` 导出。下表中所有请求均携带 `Authorization: Bearer …`、`X-Roll-Thread-Id` 和 `X-Roll-Turn-Id`。POST 和 DELETE 另带 `X-Roll-Call-Id`。宿主校验每个对应关系，并在本机提供可撤销的受控 HTTP 和 WebSocket 通道。

| 请求 | 发起方与凭证 | 宿主职责 |
| --- | --- | --- |
| `POST /v1/browser-calls` | Runtime，宿主凭证 | 按工具和选择器核实本轮许可、目标和占用。返回路由与临时凭证。 |
| `GET /v1/browser-calls/current` | Agent，临时凭证 | 返回该次调用的授权记录，排队后可能再次读取。读取不得创建页面、切换绑定或重复占用。 |
| 现有 `/v1/tabs` 与单页 CDP | Agent，临时凭证 | 每次操作和等待结束时复核目标、操作权限与接管状态。仅转发已获授权的标签页。 |
| `DELETE /v1/browser-calls` | Runtime，临时凭证 | 幂等撤销本次调用，关闭关联连接，停止排队操作。成功可返回 204。 |

POST 请求符合 `desktopBrowserCallRequestSchema`，包含 `tool`、可选的静态工具声明 `capability`，按需携带 `browserInstance`、`pageId`（也接受工具输入中的 `targetPageId` 并归一）、`platform`、`phase`。不转发网页脚本、表单、消息或批准内容。所有选择器只表达意图，宿主独立校验。普通网页省略实例时不能选到招聘实例。平台工具只采用有效默认或唯一明确实例。原目标失效后不得自动改选。

例如，Runtime 为实例 A 申请读取消息的授权时发送以下请求体。

```json
{
  "tool": "zhipin_read_messages",
  "browserInstance": "A",
  "capability": {
    "supported": true,
    "target": "instance",
    "pageAccess": "control",
    "platforms": ["zhipin"]
  }
}
```

HTTP 200 响应必须符合 `desktopBrowserCallResponseSchema`。内嵌模式返回 `{"mode":"embedded","authToken":"roll-call-v1.example"}`，临时凭证必须随机、逐次唯一。外部模式返回 `{"mode":"external"}`。拒绝时返回非 200 和 `{"error":{"code":"needs_input"}}` 等结构，允许的业务错误见 `desktopBrowserCallErrorSchema`。未知错误统一报告 `DESKTOP_BRIDGE_UNAVAILABLE`。

Runtime 只向 browser-use-agent 的 MCP `_meta["roll/desktopBrowser"]` 写入 `bridgeUrl`、短期 `authToken`、`threadId` 和 `turnId`。SDK 遇到存在但无效的保留字段会拒绝执行。不要把任何凭证放入模型输入、日志、普通 shell、通用子进程或持久化历史。

## 授权记录

GET 返回 `desktopBrowserGrantSchema`。以下示例为三个独立响应。实际授权与本次调用的工具和选择器一一对应。

```json
{"kind":"status","tool":"browser_status","scopeId":"s1","instances":[{"id":"A","platform":"zhipin","displayName":"上海","busy":false},{"id":"B","platform":"zhipin"}],"defaultInstanceId":"A"}
```

```json
{"kind":"instance","tool":"zhipin_read_messages","scopeId":"s1","browserInstance":"A","instanceId":"A","resourceId":"partition-A","bindingId":"task-A","platform":"zhipin","trackingAgentId":"agent-A","allowInitialNavigation":true}
```

```json
{"kind":"global","tool":"browser_workflow_set_status","scopeId":"s1"}
```

- `scopeId` 由宿主提供，区分用户、配置来源和 Runtime 代际。换代或更换凭证范围时必须更新。它和下面的内部 ID 均不含密钥。
- `status` 只含当前对话可见实例，可附带显示名、平台、占用、待登录和页数。默认和主实例 ID 必须在列表内，不存在时省略。允许空列表，不依赖普通页、默认实例或招聘配置。工具结果中的桥接可达性不代表网站已登录。此路径不汇总环境指纹、密钥状态或统计身份。
- `instance` 将原请求中的 `browserInstance` 和 `pageId` 按是否提供原样回显，`instanceId` 为可信规范身份，招聘实例须标记 `platform:"zhipin"`。同一实际受控资源在不同线程、别名和默认路由下使用同一 `resourceId`。宿主负责跨进程、跨对话仲裁，独立分区可以并行。
- `bindingId` 在同一任务的同一实例中跨轮稳定。用户明确切换目标时才更换。每次 `GET /v1/tabs` 必须给出正确的 `boundPrimaryTabId`，切换前台标签不能改写它。同一绑定的原页关闭或撤权时，报告 `BOUND_PRIMARY_TAB_CLOSED` 或 `TAB_REVOKED`。禁止用同名、同网址的其他标签替代。
- Agent 重启后同样需要宿主确认绑定。列表中即便只有一个页面，缺少绑定时也只允许枚举或操作宿主明确授权的指定页面。创建响应必须直接标识新页，禁止按 URL 推断。
- 仅在允许首次创建 BOSS 沟通页时授予 `allowInitialNavigation:true`。宿主不能提前导航。Agent 检查域名、动作和批准后才请求 `POST /v1/tabs`。新页必须返回 `boundPrimary:true`。内嵌多实例下 `click_ref`、`type_ref` 需同时携带原 `pageId` 和 `snapshotId`。候选人和岗位引用仅对当前绑定的最近一次对应列表有效。
- `global` 仅用于工作流列表、保存和状态管理，不授予页面控制权。验证和执行仍需实例与页面授权。

## 工具发现、审批与撤权

Core 在 MCP 工具发现时用 `desktopBrowserToolCapabilitySchema` 校验 browser-use-agent 的 `_meta["roll/desktopBrowserCapability"]`。声明非法时 Core 发出告警。声明缺失或非法时，Runtime 省略 `capability`。每次申请授权（含审批续接）都使用工具注册时的声明，模型参数不能覆盖它。宿主无需再建立 MCP 连接或缓存工具目录。

- 宿主先按本轮授权范围判断路由。内嵌调用必须有 `capability.supported === true`，否则返回 HTTP 403 和 `{"error":{"code":"FORBIDDEN"}}`，不签发凭证，不自动改走外部 Chrome。`browser_stop`、`attach_browser_session` 和鱼泡工具声明 `{"supported":false}`，在明确允许的外部模式下仍可使用。此规则不改变模型可见的工具列表。
- 宿主根据 `target` 选择授权记录类型，结合 `pageAccess`、`phase` 和实际权限限制页面访问。页面写操作通过 `roll/resourceHints` 声明实例资源，缺少可靠提示时 Runtime 保守调度。
- **普通网页首次建页**由官方 browser-use-agent 决定何时发起。当前只有 `navigate_active_tab` 会请求创建首个普通网页。`browser_snapshot` 在没有可用页面时提示先打开目标网页，不会建页。宿主无需按工具名重复判断，也不能仅凭 `control` 建页。收到 `POST /v1/tabs` 时，宿主须复核本次授权、对话与实例归属、资源占用及原页绑定。原页关闭、被接管或授权失效时必须中断，禁止自动补建。
- **平台参数**由 Runtime 在申请授权前按工具的 `inputSchema` 校验。`open_platform` 和 `select_page` 缺少 `platform` 时返回 `invalid_input`，不向宿主申请授权。`platforms` 表示支持的内嵌平台，不能据此推断参数必填。宿主无需维护必填工具名单，仍须拒绝不支持的平台，并核对平台工具与目标实例是否匹配。

`pageAccess` 为 `none`、`inspect`、`control` 或 `diagnostic`。`browser_status` 与 `list_pages` 声明只读。`list_pages` 的 `platform` 只筛选当前获准的页面，宿主不能据此隐式改选招聘实例。页面 ID 仅在实例内有效，不单独作为跨实例的写锁。诊断阶段需回显 `phase`，缺省视为 `native`。仅 `native` 和 `native-watch` 按枚举处理，其他阶段需页面控制权限，不能授予全局 CDP。`resume-canvas` 只连接所选目标，目标失效时停止。

首次导航遇到 `actionPolicy=confirm` 时，Agent 在动作前返回 `executionState: "not_executed"`。Runtime 通过用户确认通道处理一次性批准，拒绝或取消时不建页。批准只允许原工具在原目标上续接一次，过期、工具变更或再次要求确认时停止。已经执行过步骤的工具不得依此重放。

每次 MCP 发送使用新凭证。Runtime 等待批准前撤销上一次凭证。自动续接沿用同一调用 ID，宿主须验证原实例、页面、统计身份和授权代际不变。调用结束、人工接管、取消、超时和 Runtime 换代均需撤销权限。宿主必须处理 DELETE 丢失、申请凭证时响应丢失和进程断连，设置有效期并在轮次结束时清理。正常的调用结束不应解除整轮资源占用或删除任务原页绑定。

## 招聘统计和进程隔离

同一用户、同一配置下，多个招聘账号可以共用一个 browser-use-agent 进程和一条 MCP 连接。仅统计身份不同时，无需自定义 MCP Gateway、为每个实例启动 Worker 或切换环境变量。

- 宿主先校验权限，将默认路由、显式选择或别名解析到真实实例，再从受信配置读取账号映射。在该实例的每次 `GET /v1/browser-calls/current` 响应中返回相同的 `trackingAgentId`。此字段仅允许出现在 `instance` 授权中。模型参数、`browser_status`、MCP 元数据均不传递该字段。账号或登录分区变更时，宿主须撤销旧授权、更新任务绑定，并核实新映射。Agent 无法从页面名称判断配置中的账号是否正确。
- 开启统计时为进程配置 `RECRUITMENT_EVENTS_API_TOKEN`。事件发出前按请求固定 `events[].agentId`。例如 A、B 分别使用 `agent-A` 和 `agent-B`，即使两个事件的幂等键相同，统计服务也按 `(agentId, idempotencyKey)` 分别去重。
- 普通网页可以省略统计配置。需上报的事件缺少映射时，Agent 告警并跳过上报。字段存在时必须是长度 1 至 50、首尾无空白的字符串，非法值会使授权失败。排队后授权变化会中止操作，统计身份变化后旧审批和待发回复失效。内嵌调用不会借用外部实例池或进程默认 ID。外部 Chrome 继续优先使用实例的 `trackingAgentId`，未配置时沿用 `RECRUITMENT_EVENTS_DEFAULT_AGENT_ID` 规则。
- 需要独立的服务凭证、租户权限或反馈重试队列时，按配置隔离进程，并为每个反馈队列分别设置 `REPLY_FEEDBACK_OUTBOX_DB_PATH`。统计 ID 不授予这些权限。

## 用户经验库

默认经验库为 `~/.roll-agent/browser/workflows`。同一用户的多个进程使用独立 HOME 时，将 `BROWSER_WORKFLOW_ROOT` 设为相同的绝对路径，置于进程临时目录之外。启动时校验目录权限，配置错误会中止启动。每个进程只服务一个用户库，不接受模型参数修改目录。

仅共享工作流模板、验证摘要和版本状态。启用与停用影响所有使用该库的进程。一次性批准、快照和待发回复按调用范围隔离。不要自动合并旧进程的历史启用状态。

## 联调验收

在 Roll 源码仓库中可用以下命令复查按次授权和跨轮选页。

```sh
node --experimental-strip-types --experimental-sqlite --test \
  scripts/desktop-browser-bridge.test.mjs \
  packages/runtime/src/desktop-browser-call.test.ts \
  agents/browser-use/src/desktop-browser-bridge.integration.test.ts \
  agents/browser-use/src/desktop-multi-instance.test.ts
```

这些测试使用本机模拟宿主和统计服务，检查按次授权与回收、HTTP 与单页 WebSocket 操作、排队撤权，以及同一 MCP 连接下 A → B → A、并发和审批续接时实际发出的事件请求体。接入真实 Electron 宿主时，还要验证登录分区、账号映射、人工接管、Runtime 重启后旧连接失效和跨进程资源占用。

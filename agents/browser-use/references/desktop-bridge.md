# Desktop Bridge 多实例接入

宿主维护浏览器实例、登录分区、页面、任务绑定和访问控制。Runtime 在每次调用前向宿主申请授权。browser-use-agent 通过单页 CDP 执行操作，负责选页、操作审批和导航检查。实例名仅标识一个浏览器环境，无法证明网站当前登录身份。

例如，某个对话只能使用 A、B。调用 `browser_status({})` 后得到这两个实例，分别用 `zhipin_read_messages({browserInstance:"A"})` 和 `zhipin_read_messages({browserInstance:"B"})` 查看消息。下一轮继续 A 时，宿主返回 A 原来的绑定，即使前台正在查看 B。原页关闭或被接管就中断，等待用户重新选择。

## 兼容和启用

- **旧宿主**继续通过 `GET /v1/browser-mode` 探测，每个对话仅有一个 `desktop:<threadId>`。无法满足显式选择时返回错误。已有代理层若已为目标签发单次授权，维持原有传递路径。旧版无法可靠区分宿主代际时，按宿主和凭证范围隔离进程。
- **新宿主**在启动前核对 Runtime 导出的 `DESKTOP_BROWSER_BRIDGE_CALL_AUTHORIZATION_ENV`、Agent 的 MCP 工具能力和宿主的按次授权支持。全部具备后，向 Runtime 独占提供回环地址 `ROLL_DESKTOP_BROWSER_BRIDGE_URL`、宿主凭证 `ROLL_DESKTOP_BROWSER_BRIDGE_TOKEN` 和 `ROLL_DESKTOP_BROWSER_BRIDGE_CALL_AUTHORIZATION=required`。直接嵌入 ConversationEngine 时可传 `desktopBrowserBridge: { bridgeUrl, authToken, callAuthorization: "required" }`。缺少能力时保留已验证的旧通道或提示升级。不得向不支持新契约的 Runtime 配置直连。
- **按调用路由**时，只有宿主明确返回 `external` 才允许该次调用进入外部实例池。授权失败、超时、异常响应和重定向均中断，禁止重试旧版或连接外部 Chrome。普通 CLI 不配置 Bridge 时沿用原行为。
- 新旧宿主显式配置 Bridge 时都必须同时提供有效的回环地址和非空凭证。缺项、值冲突或授权模式无效时，Runtime 清除环境中的桥接变量并中止启动。

## 单次调用

协议定义由 `@roll-agent/protocol` 导出。下表中所有请求均携带 `Authorization: Bearer …`、`X-Roll-Thread-Id` 和 `X-Roll-Turn-Id`。POST 和 DELETE 另带 `X-Roll-Call-Id`。宿主校验每个对应关系，并在本机提供可撤销的受控 HTTP 和 WebSocket 通道。

| 请求 | 发起方与凭证 | 宿主职责 |
| --- | --- | --- |
| `POST /v1/browser-calls` | Runtime，宿主凭证 | 按工具和选择器核实本轮许可、目标和占用。返回路由与临时凭证。 |
| `GET /v1/browser-calls/current` | Agent，临时凭证 | 返回该次调用的授权记录，排队后可能再次读取。读取不得创建页面、切换绑定或重复占用。 |
| 现有 `/v1/tabs` 与单页 CDP | Agent，临时凭证 | 每次操作和等待结束时复核目标、操作权限与接管状态。仅转发已获授权的标签页。 |
| `DELETE /v1/browser-calls` | Runtime，临时凭证 | 幂等撤销本次调用，关闭关联连接，停止排队操作。成功可返回 204。 |

POST 请求符合 `desktopBrowserCallRequestSchema`，包含 `tool`，按需携带 `browserInstance`、`pageId`（也接受工具输入中的 `targetPageId` 并归一）、`platform`、`phase`。不转发网页脚本、表单、消息或批准内容。所有选择器只表达意图，宿主独立校验。普通网页省略实例时不能选到招聘实例。平台工具只采用有效默认或唯一明确实例。原目标失效后不得自动改选。

HTTP 200 响应必须符合 `desktopBrowserCallResponseSchema`。内嵌模式返回 `{"mode":"embedded","authToken":"roll-call-v1.example"}`，临时凭证必须随机、逐次唯一。外部模式返回 `{"mode":"external"}`。拒绝时返回非 200 和 `{"error":{"code":"needs_input"}}` 等结构，允许的业务错误见 `desktopBrowserCallErrorSchema`。未知错误统一报告 `DESKTOP_BRIDGE_UNAVAILABLE`。

Runtime 只向 browser-use-agent 的 MCP `_meta["roll/desktopBrowser"]` 写入 `bridgeUrl`、短期 `authToken`、`threadId` 和 `turnId`。SDK 遇到存在但无效的保留字段会拒绝执行。不要把任何凭证放入模型输入、日志、普通 shell、通用子进程或持久化历史。

## 授权记录

GET 返回 `desktopBrowserGrantSchema`。以下示例为三个独立响应。实际授权与本次调用的工具和选择器一一对应。

```json
{"kind":"status","tool":"browser_status","scopeId":"s1","instances":[{"id":"A","platform":"zhipin","displayName":"上海","busy":false},{"id":"B","platform":"zhipin"}],"defaultInstanceId":"A"}
```

```json
{"kind":"instance","tool":"zhipin_read_messages","scopeId":"s1","browserInstance":"A","instanceId":"A","resourceId":"partition-A","bindingId":"task-A","platform":"zhipin","allowInitialNavigation":true}
```

```json
{"kind":"global","tool":"browser_workflow_set_status","scopeId":"s1"}
```

- `scopeId` 由宿主提供，区分用户、配置来源和 Runtime 代际。换代或更换凭证范围时必须更新。它和下面的内部 ID 均不含密钥。
- `status` 只含当前对话可见实例，可附带显示名、平台、占用、待登录和页数。默认和主实例 ID 必须在列表内，不存在时省略。允许空列表，不依赖普通页、默认 Worker 或招聘配置。工具结果中的桥接可达性不代表网站已登录。此路径不从 Worker 汇总环境指纹或密钥状态。
- `instance` 将原请求中的 `browserInstance` 和 `pageId` 按是否提供原样回显，`instanceId` 为可信规范身份，招聘实例须标记 `platform:"zhipin"`。同一实际受控资源在不同线程、别名和默认路由下使用同一 `resourceId`。宿主负责跨进程、跨对话仲裁，独立分区可以并行。
- `bindingId` 在同一任务的同一实例中跨轮稳定。用户明确切换目标时才更换。每次 `GET /v1/tabs` 必须给出正确的 `boundPrimaryTabId`，切换前台标签不能改写它。同一绑定的原页关闭或撤权时，报告 `BOUND_PRIMARY_TAB_CLOSED` 或 `TAB_REVOKED`。禁止用同名、同网址的其他标签替代。
- Worker 重启后同样需要宿主确认绑定。列表中即便只有一个页面，缺少绑定时也只允许枚举或操作宿主明确授权的指定页面。创建响应必须直接标识新页，禁止按 URL 推断。
- 仅在允许首次创建 BOSS 沟通页时授予 `allowInitialNavigation:true`。宿主不能提前导航。Agent 检查域名、动作和批准后才请求 `POST /v1/tabs`。新页必须返回 `boundPrimary:true`。内嵌多实例下 `click_ref`、`type_ref` 需同时携带原 `pageId` 和 `snapshotId`。候选人和岗位引用仅对当前绑定的最近一次对应列表有效。
- `global` 仅用于工作流列表、保存和状态管理，不授予页面控制权。验证和执行仍需实例与页面授权。

## 工具发现、审批与撤权

MCP `listTools` 可先于对话建立。使用 `desktopBrowserToolCapabilitySchema` 校验工具声明，从 `_meta["roll/desktopBrowserCapability"]` 读取 `supported`、`target`、`pageAccess` 和可选的 `platforms`。只缓存静态能力。外部连接、浏览器停止与鱼泡工具不支持内嵌模式。页面写操作通过 `roll/resourceHints` 声明实例资源，缺少可靠提示时 Runtime 保守调度。宿主仍须校验最终目标。

`pageAccess` 为 `none`、`inspect`、`control` 或 `diagnostic`。`browser_status` 与 `list_pages` 声明只读。`list_pages` 的 `platform` 只筛选当前获准的页面，宿主不能据此隐式改选招聘实例。页面 ID 仅在实例内有效，不单独作为跨实例的写锁。诊断阶段需回显 `phase`，缺省视为 `native`。仅 `native` 和 `native-watch` 按枚举处理，其他阶段需页面控制权限，不能授予全局 CDP。`resume-canvas` 只连接所选目标，目标失效时停止。

首次导航遇到 `actionPolicy=confirm` 时，Agent 在动作前返回 `executionState: "not_executed"`。Runtime 通过用户确认通道处理一次性批准，拒绝或取消时不建页。批准只允许原工具在原目标上续接一次，过期、工具变更或再次要求确认时停止。已经执行过步骤的工具不得依此重放。

每次 MCP 发送使用新凭证。Runtime 等待批准前撤销上一次凭证。自动续接沿用同一调用 ID，宿主须验证原实例、页面和授权代际不变。调用结束、人工接管、取消、超时和 Runtime 换代均需撤销权限。宿主必须处理 DELETE 丢失、申请凭证时响应丢失和进程断连，设置有效期并在轮次结束时清理。正常的调用结束不应解除整轮资源占用或删除任务原页绑定。

## 用户经验库和独立凭证

默认经验库为 `~/.roll-agent/browser/workflows`。为使用独立 HOME 的同用户 Worker 设置相同的绝对路径 `BROWSER_WORKFLOW_ROOT`，置于 Worker 临时目录之外。启动时校验目录权限，配置错误会中止启动。每个进程只服务一个用户库，不接受模型参数修改目录。

仅共享工作流模板、验证摘要和版本状态。启用与停用影响所有使用该库的进程。一次性批准、快照、待发回复和反馈队列分别隔离。不同租户密钥、事件归因或反馈重试身份应使用独立 Worker、各自的 `RECRUITMENT_EVENTS_DEFAULT_AGENT_ID` 和独立的 `REPLY_FEEDBACK_OUTBOX_DB_PATH`。派发前按宿主确认的真实资源选择 Worker，保留原选择器供 Agent 核对。不要自动合并旧 Worker 的历史启用状态。

## 联调验收

在 Roll 源码仓库中可用以下命令复查按次授权和跨轮选页。

```sh
node --experimental-strip-types --experimental-sqlite --test \
  scripts/desktop-browser-bridge.test.mjs \
  packages/runtime/src/desktop-browser-call.test.ts \
  agents/browser-use/src/desktop-browser-bridge.integration.test.ts \
  agents/browser-use/src/desktop-multi-instance.test.ts
```

这些测试使用本机模拟宿主，分别检查 Runtime 到 MCP 的授权和回收、Agent 经过 HTTP 与单页 WebSocket 实际操作的页签，以及排队撤权后的动作数。接入真实 Electron 宿主时，还要验证登录分区、人工接管、Runtime 重启后旧连接失效、跨进程资源占用和 Worker 分发，再启用直连。

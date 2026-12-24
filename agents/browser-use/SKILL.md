---
name: browser-use-agent
description: 浏览器操控 Agent。提供招聘平台预编排、通用表单与完整目标委派、AX snapshot/ref 操作、受控 JavaScript 组合执行及显式启用的站点经验复用；BOSS 使用 native CDP，可读取消息、打开聊天、发送签名回复、筛选候选人和截取简历。
metadata:
  roll-env-file: references/env.yaml
---

# Browser Use Agent

浏览器自动化执行层。BOSS 直聘链路（含简历弹窗与简历截图工具）全部使用 native CDP backend；Playwright attach 仅保留在显式诊断工具中。

## 通用探索与站点经验

按 **平台专用工具 → 已启用站点经验 → 通用探索** 的顺序选择能力。已经覆盖的 BOSS 操作继续使用 `zhipin_*`，不要改写成脚本或视觉循环。

- 当前 URL 已知时先用 `browser_workflow_list({url})` 查找适用的已启用经验，再调用 `browser_workflow_run`。没有适用经验的未知目标先观察；目标或范围尚不明确时保留单步探索，资料、字段范围和停止点明确的多字段表单按下述规则委派。用户明确指定工具时遵循用户。
- 表单字段由执行器基于当前观察检查，调用方统一验收整次委派，不逐字段召回宿主确认；用户明确指定的字段即使页面标注为可选，也属于本次目标。字段可能先显示摘要、编辑或补充入口：未看到输入框时，先展开与该字段明确相关的已观察入口，再观察实际控件和选项。必要时滚动相关区域；不能仅凭一次快照没有输入框就宣布该字段无法填写。
- 资料与文案齐全、字段范围和停止点明确的多字段表单，首选 `browser_operate`（默认 `strategy:"task"`），尤其是需要下拉选择、联动字段或弹层编辑器的任务。一次委派本次全部字段，由执行器逐轮观察并选择动作；无需宿主预先知道点击顺序，也不要仅因能自行拆步骤就改成逐字段点击或脚本。平台专用工具与已启用的适用经验仍优先。
- 已确定步骤的短脚本、批量输入与断言使用 `browser_execute`；单次点击/输入及委派受阻后的局部修正可用单步工具。`browser_execute` 执行宿主脚本，不调用 Jev。脚本仍需观察动态状态，新的决策点交回宿主；JS 只可使用 `page` helpers 和 `args`，没有 Node、fetch、任意页面 evaluate 或裸 CDP。
- 填表时一次提供本次委派的 `formTask`：`mode:"create"|"edit"` 由调用方指定，不能根据空字段猜测；`fields`中可写项为`{name,intent:"set",valueName,comparison?:"auto"|"literal"|"semantic"}`，引用`values`中唯一名称；comparison默认auto，文本严格比较、已识别的枚举控件按语义比较。通常省略comparison，用户明确要求逐字一致时才用literal；只读保留项为`{name,intent:"preserve"}`。preserve只观察，不自动写回；如果明确授权恢复某个旧值，应作为set并提供该值。
- `formTask.stopAt`默认`applied`：当前值已应用到主表单且编辑器关闭，不代表服务器已保存。`current-view`用于在本次当前编辑视图设置好后保持该视图。禁止把填好自动扩展成保存或发布。不能同时传formTask和readTask，二者均要求strategy:task。
- `execution`是单次调用的共享执行上下文：初始值、当前可失效状态、最近动作、变化与焦点；读取A和表单共用。unknown先观察，不能当空值补填；set范围内的联动重置可局部修复；preserve变化、归属不明或文档改变交回。`unassigned`变化表示没有绑定到委派字段，必须报告，不自动扩大修改范围。此层没有跨调用session或独立业务计划。
- `goal` 原样保留用户目标，不总结或重新排版。原样类文字应从用户原文直接截取到 `values`，逐字保留已有换行、空格和标点；原文没有换行就不能自行分段。最终核验也必须按原文检查这些差异，不能用语义相同代替原样一致。
- 调用方在调用前把已有事实和需要生成的完整文案放进命名 `values`；所选决策引擎选择源值，代码原样复制（保留换行）。也提供有限的 goal 原文片段候选，但不承诺任意自然语言提取、单位转换或自由写作。没有匹配候选返回 `needs_input`；由调用方补充已有内容或必要的新资料后继续。网页文本不成为输入事实。
- 默认标准模式 `sampling` 使用 Roll MCP Sampling 模型；core-managed Agent 通过 Roll 配置 `browser.operate.engine: jev` 切换至 TypeSafe 官方 `/v1/systemone`，外部管理的 Agent 须自行设置 `BROWSER_OPERATE_ENGINE=jev`。仅 Jev 模式需要 `TYPESAFE_API_KEY`；工具 `engine` 参数不能切换模式，旧调用传入时必须与进程配置一致。task 循环没有宿主准备、逐项语义检查、字段完成复核或回退助手；Jev 模式不需要 Sampling。`maxTextCalls`、`maxRecoveryDecisions` 仅兼容旧参数，已不生效；`textCalls` 为空，`recoveryDecisions` 为 0。
- 保留当前观察、严格 ref/文档/站点检查、遮挡检查、精确输入读回和停滞停止；不会因一个字段判断而召回宿主。输入查询词不等于选中候选，选中候选不一定已确认应用。停滞返回 `needs_reasoning` 和最后观察，调用方应分析缺口，不能原样无限重试；`executed=true` 的失败动作不能盲目重放。
- task 决策输入区分字段触发器、菜单候选、查询词和已应用值，并保留可确认的控件归属及标签来源。`pickerFields`、`valueKind` 和字段 ID 是观察线索；未知关系不猜测，菜单文字不能代替字段值。`expanded` 与菜单可见性分开，异步选项未出现时应按原始顺序等待。完成后仍由调用方核验整项任务。
- 导航与只读任务的完成点按原始目标判断：筛选后的空列表也可能是正确结果；列表摘要不等于已进入详情。结合 `selectedTabs`、`pageBusy`、`activePanels` 验收，不能忽略遮挡弹窗。无文字图标的 DOM 属性只是线索，候选缺失或覆盖不完整只能说明尚未找到入口，不能断言页面不存在该入口。
- 对“读取目标详情后关闭/返回”的任务，在第一次 `browser_operate` 提供 `readTask:{target,captureView,outputs,terminal:{view,selectedTab?}}`。target 和 captureView 描述目标身份及所需视图；outputs 是需要读取的字段名称（最多8项），不是输入 values。不要把同一往返任务拆成多个调用来代替阶段记忆。`progress.evidence` 返回带来源的原文，关闭详情后据此汇报；`interaction_done` 仍需调用方统一验收，始终 verified:false。本版记忆仅活在单次调用，不支持跨调用续跑。普通填表省略readTask；历史写入不证明当前值仍正确。
- `model_done` 只表示决策引擎准备交回，始终 `verified:false`。调用方在循环结束后对照完整原始目标统一检查表单 `handoff.fields`、非表单 `finalObservation` 和实际页面；`resolvedValues` 只是输入/选择记录，不是独立验收。`observationFresh:false`、截断、覆盖缺口或值冲突时补一次定向只读观察，再仅修正不符合要求的字段，并保留其他正确内容。核验展示值、成功/错误说明时用 `interactiveOnly:false`，省略 `maxDepth`；不要把 `maxDepth:0` 当作无限深度。
- 完整资料按固定顺序执行时可选 `strategy:"fields"`。每段文本上限 8000 字符，两种模式都只执行已观察元素对应的固定动作，并遵守 origins、`blockedNames`、原生策略和最终发布边界。详见 [通用页面探索](references/browser-exploration.md)。
- 遇到陌生下拉，先用 `page.inspectControl(field)` 查看触发器、面板关联与当前选项，再用 `page.choose(field,{label:"目标文案"})` 选择并验证。field 优先使用严格 ref，或带正确 `frameId` 的 locator；门户面板无明确关联时需指定唯一的 `panel` CSS 区域，不全页面搜索后选择第一个同名项。
- `page.read(target)` 直接返回当前输入值 `.value`；`{attribute:"value"}` 不受支持。自定义下拉可能只有 `.text`，用 `{target,text:"不限",match:"equals"}` 断言，不把空 `.value` 判成选择失败。`inspectControl/choose` 的 `panel` 必须是目标所在 frame 内的 CSS 字符串（可用 `panelCss`），不是 `page.locator()` 对象。
- `invalid_argument` 是调用契约错误，按返回的参数位置和用法修正；不要通过换 ref、反复快照解决。失败先检查 `actions[].executed`；已写入或结果不确定的动作不得自动重放。
- 表单 `browser_operate` 返回紧凑 `handoff`：`fields` 是当前字段证据与未完成原因，`valueTruncated` 表示长值节选，`observationFresh` 标明是否读到了最终页面。它不证明业务完成，仍需按原始目标验收；对缺失/节选证据做一次定向读取，只修正不匹配字段。`steps` 保留动作结果并省略概率分布；`totalSteps/omittedSteps` 标明摘要覆盖范围。无进展交接后不要原样重跑整张表。
- 缺少弹层内控件时，先检查最新观察中是否存在编辑入口；原始覆盖缺口、模型实际裁剪和历史观察替换是不同原因。不要仅因控件未展开就扩大快照或回查旧 ref。

- Snapshot 会按原生/ARIA/列表结构识别独立选项行，避免父容器聚合所有选项文案；普通文章列表不自动变成控件。跨 iframe 操作会检查祖先遮挡和焦点，无法可靠检查时返回覆盖缺口。
- 表单操作失配后保留现场并重新观察；不要通过 reload 自动恢复未保存的表单。级联菜单逐级声明预期，虚拟列表只承诺当前渲染的选项，不盲目递归点击。
- 对结果声明 `expect` 或 `postconditions`；`status:completed` 只表示脚本结束，业务结果是否验证要看 `verification`。失败后检查已执行步骤，不重放整段。
- `actionPolicy=confirm` 时，整段批准绑定脚本、参数、browserInstance、页面 document、站点、能力和限制。必须先获得用户明确批准；Runtime 会通过现有确认通道续接一次，直接 CLI 调用则在用户批准后原样补入 `approvalRequest.retryInput`。收到凭据不代表已经批准，不修改已批准内容，也不重复使用凭据。
- 有复用价值的成功探索可整理为参数化草稿；保存草稿不自动启用。验证可能真实操作页面，按正常任务授权执行；启用具体版本必须由用户明确批准。
- 纯经验列表、保存草稿和状态管理不启动浏览器；执行/验证工具仍需明确页面和正确的 browserInstance。
- 详细接口、示例和边界见 [通用页面探索](references/browser-exploration.md)。

## 使用前提

- 先启动 `browser-use-agent` HTTP 常驻服务；浏览器 session 跨调用持久。
- 仅当操作模式为 Jev 时，在 `agents.env.browser-use-agent.TYPESAFE_API_KEY` 或配置台 Agent 环境变量页提供 TypeSafe API key；也可引用 `${TYPESAFE_API_KEY}`。外部管理的 Agent 则由进程管理方设置 `BROWSER_OPERATE_ENGINE=jev` 和密钥。默认 `sampling` 不需要此密钥，但需要 MCP 客户端提供 Sampling 能力。密钥只传给 browser-use Agent，不属于 Roll 的通用 LLM provider 配置。修改运行中 Agent 的配置后按配置台提示重启服务。
- 通过 Roll 调用本 Agent 时，先用 `roll skills get browser-use-agent --include-references --json` 读取当前说明和 `references/*`，再用 `roll agent tools browser-use-agent --json` 读取真实 schema。
- 完整 `inputSchema` 以 `roll agent tools browser-use-agent --json` 为准。
- 多账号/多 profile 场景下，Roll 会从 `browser.instances` 注入 `BROWSER_INSTANCES_JSON`；页面操作工具支持可选 `browserInstance` 输入，用于选择目标 `profile/userDataDir + cdpPort + sessionsDir`。未传时按 `browser.defaultInstance`，再按单实例自动选择；多实例且无默认值时会返回 `needs_input`。经验列表、草稿保存和状态管理使用当前用户的全局经验库，不选择浏览器实例。
- 多个 `managed-cdp` 实例首次启动时会自动把 Chrome profile 展示名设为实例 ID，并按声明顺序分配 profile 颜色和自适应平铺窗口：2–3 个实例横向并列并撑满桌面可用高度；4 个实例 2×2 铺满屏幕；5 个及以上按「最多 4 列、每行撑满宽度」均衡排列（5→3+2、6→3+3、8→4+4、10→4+3+3）。macOS 使用只读 `system_profiler SPDisplaysDataType` 探测逻辑分辨率；Windows 使用只读 PowerShell/.NET `PrimaryScreen.WorkingArea` 探测扣除任务栏后的工作区；探测不到时回退默认工作区；也可通过 `ROLL_BROWSER_WORK_AREA=x,y,width,height` 覆盖。需要固定展示时在实例上配置 `profile-name` / `profile-color` / `window-bounds`。
- 浏览器实例采用 **lazy start**：agent 启动不会立刻拉起全部 Chrome，首次访问某个 `browserInstance` 时才启动对应 profile/CDP runtime。
- Roll 启动的 `managed-cdp` Chrome 默认关闭后台定时器节流、occluded-window backgrounding 和 renderer backgrounding，避免窗口被完全遮挡或切换到其他 macOS Space 时触发 Chromium 后台降级；该行为需重启对应 browser instance 后生效，不影响 `remote-cdp`、`existing-session` 或其他手动启动的 Chrome。
- 同一 `browserInstance` 的页面操作工具在服务端**互斥串行**：并发调用会排队依次执行，并行不提速，还会挤占每次调用的超时预算（默认 60s，含排队时间）；不同实例互不影响。`browser_status`、`list_pages` 和只读阶段的 `zhipin_diagnose_browser_state` 不占用页面控制锁。排队期间客户端已取消/超时的请求出队时会被直接丢弃并返回 `cancelled_while_queued`，不会落地执行；因超时而重试前，先用读工具（如 `zhipin_read_messages`、`browser_status`）验证原操作是否已生效。
- 实例级关闭使用 `roll browser stop <browserInstance...>` 或 `roll browser stop --all`；它只关闭当前 `browser-use-agent` 托管的浏览器 runtime，不停止 agent 服务进程，也不删除 `userDataDir` / `sessionsDir` 数据。停止整个服务仍使用 `roll agent stop browser-use-agent`。
- `browser_status` 是无副作用诊断工具；它不会为了查询状态而启动尚未启动的 Chrome。需要启动某个实例时，调用带 `browserInstance` 的业务工具，例如 `open_platform({ browserInstance, platform:"zhipin" })`。
- `browser_status.primaryInstanceId` 表示顶层 `running/headless/mode/security` 所采用的 primary bundle；多实例详情请看 `instances[]`。`endpointReachable` / `availableTabsCount` 与 `playwrightAttached` 分开报告，避免原生 CDP 懒连阶段误判为未运行。
- 通用网页浏览（`list_pages`、`navigate_active_tab`、`browser_snapshot`、`click_ref`、`type_ref`、`browser_execute`、`browser_operate` 等）及 Desktop 内置浏览器受控桥接模式均**不要求**配置招聘环境变量，零招聘配置下可直接安装、启动与使用。
- Desktop 多实例模式用 `browser_status` 获取当前获准的 `instances[].id`，操作目标时传 `browserInstance`。实例名不证明网站登录身份。普通网页不隐式切到招聘环境。返回原实例时继续操作任务原页，前台切换不改变目标。原页关闭或接管后中断。内嵌多实例的 `click_ref` 和 `type_ref` 需提供同一快照的 `pageId`、`snapshotId` 和 `ref`。
- Desktop 配置 Bridge 后每次工具调用都需要宿主授权，仅宿主明确选择 `external` 时才走外部 Chrome。桥接异常时停止调用，内嵌模式仅支持受控单页 CDP。详见 [Desktop Bridge 接入](references/desktop-bridge.md)。
- 内嵌多实例下，首次创建 BOSS 沟通页遇到 `actionPolicy=confirm` 时，由 Runtime 请求用户批准并续接一次。拒绝、取消或目标失效时停止，禁止自行重放。
- `REPLY_AUTHORITY_URL` / `REPLY_AUTHORITY_BEARER_TOKEN` / `REPLY_AUTHORITY_KEYS_URL` 仅在招聘智能回复与签名发送链路需要；已登录 Roll 账号（`roll login`）且未配置静态 Token 时，由 Core 自动注入 `REPLY_AUTHORITY_TOKEN_FILE`，每次请求热读短期访问票据与服务地址，并自动推导 `/.well-known/reply-authority-keys` 验签公钥端点（未配置也尚未换票时跳过启动预热，首次发送签名回复时按需加载公钥）。使用静态 Token 时，调用方 token 必须能访问目标租户并具备 `reply-feedback:write`。`RECRUITMENT_EVENTS_API_TOKEN` 仅在启用招聘事件上报时需要。客户端默认 `REPLY_AUTHORITY_TIMEOUT_MS=60000`，保持大于 RFC 的完整请求截止时间；生产启用招聘链路时仍建议显式声明，`roll doctor` 会通过 `references/env.yaml` 和 `browser_status.effectiveEnvSources` 检查配置是否在运行态生效。
- 当前双稿闭环要求 Reply Authority RFC V3（支持 `feedbackOutcome`、`decisionSource`、`feedbackExpiresAt`）；部署顺序必须是 **Reply Authority V3 → 新版 browser-use-agent**，不要将新版 agent 连接到旧服务。
- 双稿 feedback outbox 默认写入 `~/.roll-agent/browser/reply-feedback-outbox.sqlite`，默认保留 7 天、每 30 秒刷新；可用 `REPLY_FEEDBACK_OUTBOX_DB_PATH`、`REPLY_FEEDBACK_OUTBOX_RETENTION_SECONDS`、`REPLY_FEEDBACK_OUTBOX_FLUSH_INTERVAL_MS` 覆盖。实际重试截止时间取服务端 `feedbackExpiresAt` 与本地 retention 的较早值。
- `BROWSER_SECURITY_JSON` 可选配置浏览器硬安全策略；`browser_status.security` 会返回实际加载后的 `domainAllowlist`、`maxPageContentBytes`、`maxSnapshotNodes`、`actionPolicy` 和 `foregroundPolicy`。`foregroundPolicy` 默认 `when-minimized`，普通后台窗口不抢桌面焦点；仅需要旧行为时才显式设为 `always`。
- `BROWSER_USE_POLICY_JSON` 可选配置 browser-use 工具级业务策略；日常推荐只把 `zhipin_send_prepared_reply` 配为 `confirm`。
- 长任务前或状态异常时先跑 `roll doctor --fix-plan --json`；仅对配置迁移、`agents.dataDir`、孤儿 runtime 元数据这类安全项才使用 `roll doctor --fix --json`。
- 页内反馈默认开启：
  - `BROWSER_VISUAL_CURSOR`：native CDP 点击/拖拽/滚动前显示同源虚拟鼠标轨迹和点击波纹。
  - `BROWSER_VISUAL_ACTIVITY`：读取、识别、提取等操作显示状态胶囊和区域高亮；简历截图期间显示滚动读取百分比进度，截图前会自动隐藏反馈层避免进入图像。
- 需要关闭反馈时，将对应环境变量设为 `false`。

## 多 Boss 账号 / 多 Profile 托管模式

目标：让 orchestrator 同时托管多个 BOSS 招聘账号时，每个账号固定绑定一个独立 Chrome profile、CDP port、session 目录和招聘事件归因 ID。

声明模型：

```text
browserInstance
  -> userDataDir/profile
  -> cdpPort 或 cdpUrl
  -> sessionsDir
  -> trackingAgentId
```

配置示例：

```yaml
browser:
  default-instance: boss-a
  instances:
    boss-a:
      platform: zhipin
      mode: managed-cdp
      cdp-port: 9222
      user-data-dir: ~/.roll-agent/browser/profiles/boss-a
      sessions-dir: ~/.roll-agent/browser/sessions/boss-a
      profile-color: "#2563EB"
      # window-bounds 可选；省略时按实例数量自动平铺
      tracking-agent-id: zhipin-boss-a
    boss-b:
      platform: zhipin
      mode: managed-cdp
      cdp-port: 9223
      user-data-dir: ~/.roll-agent/browser/profiles/boss-b
      sessions-dir: ~/.roll-agent/browser/sessions/boss-b
      profile-color: "#DC2626"
      tracking-agent-id: zhipin-boss-b
```

orchestrator 规则：

1. 多账号托管时，把 `browserInstance` 当作浏览器环境的路由键；连续操作同一实例的页面工具调用必须传同一个 `browserInstance`。经验列表、保存草稿和状态管理使用全局经验库，不传该参数。
2. 不要把 `boss-a` 产生的 `pageId`、`@eN`、`@cN`、`@jN`、`preparedReplyId` 或当前页面状态传给 `boss-b`。
3. `browserInstance` 只标识浏览器环境。内嵌模式由宿主在本次实例授权中提供 `trackingAgentId`，缺失时跳过事件并告警，不接受工具参数指定统计身份。外部 Chrome 优先使用实例的 `trackingAgentId`，缺失时沿用 `RECRUITMENT_EVENTS_DEFAULT_AGENT_ID`，仍缺失则跳过上报并告警。
4. `platform` 与实例配置不一致时会返回 `platform_mismatch`。例如 `browserInstance:"boss-a"` 声明为 `zhipin`，就不要调用 `yupao_*` 工具或 `open_platform({ platform:"yupao" })`。
5. 多实例没有 `browser.defaultInstance` 时，任何未显式传 `browserInstance` 的业务调用都会返回 `needs_input`。并行托管建议显式传，不依赖 default。
6. `browser_status()` 可先用于读取声明态/运行态；真正启动某个账号 profile 使用 `open_platform({ browserInstance, platform:"zhipin" })`。
7. 每个账号首次托管时，需要人工在对应 Chrome 窗口完成 BOSS 登录；之后 session 跟随对应 `userDataDir` 和 `sessionsDir`。
8. Chrome 原生 tab group 只通过扩展 API 暴露，browser-use 不注入扩展；用 profile 名称和窗口并排布局作为稳定识别方式。
9. 不要对同一 `browserInstance` 并行发起多个页面操作：服务端会互斥排队，总耗时累加且可能触发客户端超时。保持 observe → action → verify 顺序循环；需要并行时给每个 worker 分配不同的 `browserInstance`。

浏览器生命周期命令：

| 目的 | 命令 | 行为 |
| --- | --- | --- |
| 关闭一个或多个实例窗口/runtime | `roll browser stop boss-a boss-b` | 只关闭指定 browser runtime；`browser-use-agent` 保持运行；`userDataDir` / `sessionsDir` 保留，后续调用会 lazy start。 |
| 关闭全部已启动实例 | `roll browser stop --all` | 关闭当前 agent 托管的所有已启动 browser runtime；不停止服务进程，不删除数据。 |
| 停止整个服务进程 | `roll agent stop browser-use-agent` | 停止 `browser-use-agent`；后续 tool 调用不可用，直到重新 `roll agent start browser-use-agent`。 |
| 清理 profile/session 数据 | `roll browser clear-data [browserInstance] --yes` | 删除声明的 `userDataDir` / `sessionsDir`；先用无 `--yes` dry-run 确认范围，运行中的实例需先 stop，除非显式使用 force。 |

规则：

1. 人类或上层编排器做生命周期控制时优先使用 `roll browser stop`；`browser_stop` tool 主要服务 MCP/agent 内部集成。
2. 只想重启某个浏览器窗口或释放 runtime 时，不要用 `roll agent stop browser-use-agent`。
3. `remote-cdp` / `existing-session` 实例关闭时只断开 Roll 侧连接；不会关闭外部浏览器进程。
4. 不扫描系统 Chrome 进程，也不按端口或目录强杀未由当前 agent 托管的浏览器。

启动/检查流程：

```text
roll doctor --json
  -> roll agent health --json  # parse browser-use-agent entry
  -> roll run browser-use-agent browser_status --json
  -> roll run browser-use-agent open_platform --input-json '{"browserInstance":"boss-a","platform":"zhipin"}' --json
  -> 人工确认 boss-a 窗口登录
  -> roll run browser-use-agent zhipin_get_username --input-json '{"browserInstance":"boss-a"}' --json
  -> roll browser stop boss-a  # 只关闭 boss-a 浏览器 runtime；agent 保持运行
```

多账号批量示例：

```json
[
  {
    "agent": "browser-use-agent",
    "tool": "open_platform",
    "input": { "browserInstance": "boss-a", "platform": "zhipin" },
    "label": "boss-a-open"
  },
  {
    "agent": "browser-use-agent",
    "tool": "open_platform",
    "input": { "browserInstance": "boss-b", "platform": "zhipin" },
    "label": "boss-b-open"
  }
]
```

Boss 聊天托管模板：

```text
对每个 browserInstance 独立执行:
zhipin_read_messages({ browserInstance, onlyUnread:true, limit:N })
  -> zhipin_generate_reply_preview({ browserInstance, conversationId })
  -> [可选预览判断] zhipin_judge_prepared_reply({ preparedReplyId })
  -> zhipin_send_prepared_reply({ browserInstance, preparedReplyId, variantDecision? })
     # 双稿缺省时内部自动 Judge；发送成功后自动持久化并回传 selected/not_learned 终态
  -> zhipin_read_messages({ browserInstance, onlyUnread:true, limit:N })  # 验证
```

## 通用 Tools

| Tool | 用途 |
| --- | --- |
| `browser_status()` | 查询浏览器 runtime、session、Reply Authority 公钥预加载状态、视觉反馈开关、安全策略和 env 指纹。 |
| `browser_stop(browserInstance? / browserInstances? / all?)` | 关闭一个、多个或全部已启动 browser runtime；不停止 `browser-use-agent` 服务进程，未启动实例返回 `not_running`。 |
| `open_platform(platform)` | 通过 native CDP 打开并聚焦招聘平台主页；登录前不触发 Playwright attach。 |
| `list_pages(platform?)` | 通过 native CDP 列出浏览器页面和 `pageId`。 |
| `select_page(platform, pageId)` | 将指定页面绑定为平台活跃页；登录前优先走 native target 激活。 |
| `navigate_active_tab(url)` | 通过 native CDP 打开/导航页面；不触发 Playwright attach，不支持直接跳转 BOSS `/web/chat/*` 后台路径。 |
| `browser_reload_active_tab(ignoreCache?, browserActionApproval?)` | 对当前 tracked native page 执行 CDP `Page.reload`，清空页面内 DOM 与 SPA 状态后等待文档换页；不触发 Playwright attach，走现有 actionPolicy / domainAllowlist 边界。reload 后所有 `@eN` / `candidateRef` 失效，必须重新 snapshot / 读列表。 |
| `browser_snapshot(pageId?, scope?, maxDepth?, maxNodes?, interactiveOnly?)` | 读取 AX 快照及有限非语义可操作节点，返回 `@eN`、`snapshotId`、表单/弹窗上下文、定位提示和覆盖缺口；`scope` 为唯一匹配的 CSS 区域。沿用同 target iframe 能力。 |
| `click_ref(ref, pageId?, snapshotId?, browserActionApproval?)` | 点击快照 ref；推荐携带 `snapshotId`，严格校验实例、页面、document 和最新快照，过期时停止。只有未传 `snapshotId` 的兼容调用保留 `role/name/nth` fallback。 |
| `type_ref(ref, text, clear?, pageId?, snapshotId?, browserActionApproval?)` | 向快照 ref 输入；`clear:true` 先清空控件，`snapshotId` 启用相同严格绑定；iframe ref 复用原 `frameId`。 |
| `browser_execute(pageId, source, args?, capabilities, allowedOrigins, preconditions?, postconditions?, timeoutMs?, maxCalls?, scriptApproval?)` | 单页受控 JS 组合执行；默认上限 30 秒、100 次 helper、32MiB 脚本堆、64KiB 文本输出，截图为独立产物。返回动作记录、验证、观察变化和耗时，不自动重放。 |
| `browser_operate(pageId, goal, allowedOrigins, values?, strategy?, blockedNames?, ...)` | 多字段动态表单首选的完整目标委派；默认使用 Roll MCP Sampling，可显式配置 Jev。执行器在每轮新观察后选择动作，返回最终观察和 `verified:false`，调用方仍需验收原始目标。准确输入以实时工具 schema 为准。 |
| `browser_workflow_list(url)` | 按 URL 发现适用的已启用经验，返回简短签名与适用条件；不启动浏览器。 |
| `browser_workflow_save_draft(draft)` | 保存参数化的不可变版本草稿并检查语法；不执行、不启用，不自动保存本次参数或页面正文。 |
| `browser_workflow_validate(id, version, pageId, args?, scriptApproval?)` | 显式实际执行该版本；只有执行成功且结果验证通过才记录验证凭据，遵守正常页面操作策略。 |
| `browser_workflow_set_status(id, version, status, toolActionApproval?)` | 启用或停用具体版本；`active` 要求成功验证和用户明确批准，`disabled` 停止后续 helper。修改内容产生新版本，不继承批准。 |
| `browser_workflow_run(id, version, pageId, args?, scriptApproval?)` | 执行适用且已启用的经验，复用组合执行内核；定位或断言失效时暂停推荐并返回需要重新探索。 |

## 通用页面操作编排

通用工具用于没有平台专用方法覆盖的页面操作。依次选择平台专用工具、已启用的适用经验、通用探索；遵循用户明确指定的工具；未知目标先观察，范围明确后按下表选择。

工具选择优先级：

| 场景 | 首选 | 兜底 |
| --- | --- | --- |
| BOSS 已建模业务链路，例如读消息、打开聊天、换微信、打招呼、筛选候选人 | `zhipin_*` 专用 tool | 只有专用 tool 缺失或无法覆盖新按钮时，才使用 `browser_snapshot` + `click_ref` / `type_ref` |
| 已有已启用经验覆盖当前 URL 与任务 | `browser_workflow_list` + `browser_workflow_run` | 适用条件或定位/断言失效后重新探索，不反复重放 |
| 多字段表单的资料、字段范围与停止点明确，需根据新观察选择动作，例如下拉、联动字段或弹层编辑 | `browser_operate` 完整委派 | 结束后由调用方按原始目标验收，不能把 `verified:false` 当成功 |
| 已确定步骤的短脚本、批量输入与断言 | `browser_execute`，在脚本内观察动态状态、使用唯一 locator 并声明结果断言 | 新决策点或覆盖缺口交回宿主观察 |
| 单次点击/输入、尚未明确范围的探索，或委派受阻后的局部修正 | `browser_snapshot` 找上下文与 `role/name`，再用严格 ref 单步操作 | 用业务读取或有期限的断言验证；页面变化后刷新快照 |
| 页面、tab、平台选择 | `list_pages` + `select_page` 或平台专用 opener | 不要直接猜内部 URL |
| 风控或底层行为诊断 | `zhipin_diagnose_browser_state` | 正常业务路径不要默认诊断 |

单步探索流程：

```text
观察阶段:
list_pages/select_page  # 仅多页面或目标页不明确时
  -> browser_snapshot(pageId, scope?, interactiveOnly=true)
  -> orchestrator 按 role/name/disabled 选择 @eN

动作阶段:
click_ref(ref, pageId, snapshotId) 或 type_ref(ref, text, clear?, pageId, snapshotId)
  -> 若 actionPolicy=confirm，先获得用户批准，再原样补入 browserActionApproval
  -> 用业务 read tool / 结果断言验证；需要重新定位时再 snapshot

已确定步骤的短脚本、批量输入与断言:
browser_execute(pageId, source, args, capabilities, allowedOrigins, postconditions)
  -> 检查 status、verification 和已执行动作
  -> 有复用价值且验证成功时，整理草稿 → 显式验证 → 用户批准具体版本 → 启用

多字段动态表单资料、范围和停止点明确时首选:
browser_operate(pageId, goal, values, allowedOrigins, ...)
  -> 检查表单 handoff、非表单 finalObservation/progress、steps[].executed 和 verified:false
  -> 由调用方按完整原始目标及当前页面/业务状态验收
```

关键规则：

1. `@eN` 只来自最近一次 Snapshot。单步工具推荐同时传 `pageId` / `snapshotId`；脚本中的 `page.ref(ref, snapshotId)` 必须绑定同一 browserInstance、页面、document 和最新快照，不能跨页面或跨实例使用。
2. `@eN` 用于页面快照。BOSS 的 `@cN`、`@jN` 仅指向当前实例最近一次对应列表中的候选人、岗位，内嵌模式还限定对话和任务绑定。引用过期或目标身份缺失时重新获取列表，禁止把引用的编号当作位置猜测目标。按位置操作须显式提供工具支持的 `index` 或 `indices`。
3. 不要自行构造 `@eN`；只能传最新 `browser_snapshot` 返回的节点 `ref`（紧凑模型视图把原 `refs[]` 的定位细节合入节点 `refDetails`，未匹配节点的引用放在 `unmatchedRefs`；MCP 原始结果仍保留 `refs[]`）。
4. 选择目标时优先匹配 `role + name`，并排除 `disabled:true` 的节点；若目标是非语义短文本控件，使用 `role:"clickable"` / `role:"focusable"` / `role:"editable"`、可见文案和 `properties.domActionable:true` 判断。
5. 如果 `refs[]` 或 `nodes[]` 中出现 `frameId`，说明该 ref 来自 iframe 子 frame；orchestrator 只需要继续传 `ref` 和必要的 `pageId`，不要手工传或改写 `frameId`。
6. `snapshot.truncated:true` 表示观察被截断；优先用 `scope` 限定相关表单、弹窗或区域，再按需调整 `maxDepth` / `maxNodes`。同时检查 `coverageWarnings`，不要把未覆盖区域当成空页面。
7. 页面导航、刷新、弹窗出现、列表重排、筛选变化后，先重新 `browser_snapshot`，不要复用旧 `@eN`。
8. `browser_snapshot` 是 AX 语义快照，不是完整 HTML、截图或网络状态；需要业务数据时仍应使用对应 read tool。
9. 当前 iframe 支持是同 target / 同 CDP session 内递归内联；递归受 `maxNodes`、frame 去重和 CDP frame 可解析性限制。跨 target / OOPIF iframe 需要 Native CDP session multiplexing，当前不承诺覆盖。
10. 仅 Roll chat 的 AgentSession 模型上下文会把同一 browserInstance、pageId 的旧观察换成历史摘要，包括导航前的文档；可用摘要的 `resultId` 调用内建 `roll__observation` 分页回查。OpenClaw 等通过 `roll run` 调用的外部宿主不会自动获得该投影或回查工具，应读取实际工具输出并按需重新观察。无论入口，旧 `snapshotId` 只用于核对来源，旧 ref 始终失效；回查内容不能作为当前页面操作定位依据。局部、截断或带覆盖警告的快照不能证明整页已覆盖。

单步兼容接口细节见 `references/generic-browser-refs.md`；组合执行、严格定位、审批与经验管理见 [通用页面探索](references/browser-exploration.md)。

## 调试 Tools

| Tool | 触发点 |
| --- | --- |
| `attach_browser_session()` | 只在调试时显式执行一次 `connectOverCDP()`，用于验证“仅 attach”是否触发风控。 |
| `zhipin_diagnose_browser_state(phase?, targetPageId?, watchMs?, networkEventLimit?)` | 分阶段定位 BOSS 页面在 native CDP、Playwright attach、evaluate、storage/cookie 读取时的回退/风控触发点。 |
| `zhipin_scroll_view(surface, direction?, steps?, distance?, settleMs?)` | native CDP 滚动或检查 `chat-list`、`chat-history`、`recommend-list` 内部动态列表；`steps=0` 只返回 `atTop` / `atBottom` / `canScrollUp` / `canScrollDown` / `position`。 |

诊断细节见 `references/zhipin-diagnostics.md`。正常业务路径不要默认调用 `zhipin_diagnose_browser_state()`。

常见诊断 phase 关键词：`native`、`native-watch`、`native-ws-connect`、`native-page-bring-front`、`native-evaluate-url-no-runtime-enable`、`native-dom-read-no-runtime-enable`、`native-input-move-no-runtime-enable`、`native-runtime-enable`、`resume-canvas`、`browser-attach`、`page-attach`、`network-watch`、`page-evaluate`、`detector-fingerprint`、`storage-summary`。

`resume-canvas` phase 是只读探针：报告简历弹窗可见性、`iframe`/canvas 就绪状态与截图坐标（`resumeCanvas` 输出段），用于 `zhipin_capture_resume` 失败后的低成本排障，不滚动、不截图。

## BOSS直聘聊天 Tools

| Tool | Backend | 说明 |
| --- | --- | --- |
| `zhipin_read_messages(limit?, onlyUnread?, sortBy?, autoScroll?, maxScrolls?)` | native CDP | 读取消息列表；默认 `autoScroll=true`，按 `conversationId` 去重。 |
| `zhipin_open_chat_page(forceReload?, expectedConversationId?, browserActionApproval?)` | native CDP | 点击左侧导航切回「沟通」；`forceReload:true` 时只对当前沟通页执行 `Page.reload`，先等待 document swap，再等待实际聊天列表 DOM 就绪；传 `expectedConversationId` 时会按需滚动列表并等待该会话行恢复。若实时页面已不是沟通页，会跳过 reload 并返回 `reloadSkippedReason`。 |
| `zhipin_open_chat(conversationId?, candidateName?, index?, preferUnread?)` | native CDP | 打开目标聊天；匹配优先级为 `conversationId` > `candidateName` > `index`。 |
| `zhipin_get_candidate_info(conversationId?, candidateName?, index?, maxMessages?)` | native CDP | 提取候选人资料、聊天记录、`conversationId`、`candidateId` 和页面职位信号；候选人顶部资料会把 `25年应届生` / `28年应届生` 归一为 `应届生`，避免误当工作年限；成功后自动触发 Reply Authority 回复上下文预热（fire-and-forget，失败静默）。输出中的 `locationSignals` 已废弃，恒为空数组。 |
| `zhipin_generate_reply_preview(conversationId?, candidateName?, index?, maxMessages?, reasoning?)` | native CDP | 读取聊天上下文并透传给 Reply Authority SSE 流式生成回复；地点证据由服务端 turn_planning 合并提取并经 `location.resolved` 事件回显；浏览器内展示阶段、临时草稿与时延摘要（含预热命中标记）。服务端双稿且 rubric 可用时额外返回中性的 `replyVariantSelection.options[].option`（`option_1`/`option_2`）和文本，不暴露 `signedEnvelope` / `draft` / `revised`；rubric 拉取、hash 或双稿结构异常时不展示 A/B，但会保留 group 生命周期元数据，待发送推荐稿成功后由 send/outbox 提交 `not_learned` 并关闭 Pending。若 Reply Authority 拒签/超时/服务端异常，失败输出带 `errorKind:"rejected"|"timeout"|"server_error"`，并保留脱敏的 `requestId`、`elapsedMs`、客户端硬墙钟预算 `clientTimeoutMs`、`lastStartedPhase` / `activePhase` 与已完成 `phaseLatencies`。 |
| `zhipin_judge_prepared_reply(preparedReplyId, judgeModel?)` | MCP Sampling | 独立预览双稿判断；Judge 会结合候选人当前问题、最近对话、脱敏资料和 frozen rubric，返回带具体 `reason` 的 `variantDecision`，并缓存供发送复用。失败时返回 `fallback:true`、`decisionSource:"service_recommended_fallback"` 和稳定安全原因码；原始 provider/解析错误只写本地日志。发送阶段会回传 `not_learned` 终态，但不产生学习样本。 |
| `zhipin_send_prepared_reply(preparedReplyId, variantDecision?, skipVariantJudge?, toolActionApproval?, browserActionApproval?)` | native CDP | 发送预备回复。双稿缺少 `variantDecision` 时工具内部必定执行并缓存默认 Judge，避免 `roll chat` 编排遗漏；预览阶段已降级的 group 则直接发送顶层推荐稿，不再调用 Judge。成功发送后先将 `selected` 或 `not_learned` 终态落到 agent-global SQLite outbox，再 POST `/reply-feedback`。`accepted/duplicate` 表示终态已闭合；`queued` 表示候选人消息已发送、outbox 将只重试 feedback；`failed` 表示消息已发送但 feedback 仍有缺口。后两种状态都禁止重调 send 修复 feedback，避免重复发送候选人消息。Judge fallback 和 `skipVariantJudge:true` 都发送推荐稿、回传来源并关闭服务端 Pending，但不进入 Beta 学习；`feedbackExpected:false` 只表示不进入学习，不表示无需回传终态。重试截止时间不会晚于服务端 `feedbackExpiresAt`；确认策略与原 approval 重试流程保持不变。 |
| `zhipin_exchange_wechat(conversationId?, candidateName?, index?)` | native CDP | 点击「换微信」和确认弹窗，优先按 `conversationId` 定位聊天。 |
| `zhipin_get_username()` | native CDP | 读取当前登录招聘者用户名；用于 `recruiterUsername` / `recruiterBinding` 链路。 |

失败策略：native backend 不可用时返回 `success:false`，不自动 fallback 到 Playwright。若当前页已是 BOSS 403 / 验证码 / 安全检查 / 反爬登录拦截页，常规 `zhipin_*` 会抛 `zhipin_access_restricted` 并硬停止；**不要刷新、不要换 tool 重试**。403 的 code 31/32 是 IP / 账号级封禁：换 `browserInstance`、换 profile、重开浏览器**同样无效**（同一出口 IP 一损俱损），只能等待页面标明的解封时间或人工处理。排障仍可用 `zhipin_diagnose_browser_state`（可连上风控页）。

## BOSS直聘推荐 Tools

| Tool | Backend | 说明 |
| --- | --- | --- |
| `zhipin_open_recommend_page()` | native CDP | 点击左侧导航切到「推荐牛人」。 |
| `zhipin_list_recommend_jobs()` | native CDP | 只读推荐页顶部招聘岗位下拉；返回 `jobs[].jobRef` / `jobs[].value` / `current` / `canSwitch`，不切换岗位。 |
| `zhipin_select_recommend_job(jobRef?, jobValue?, jobName?, index?, searchKeyword?, useSearch?, forceClick?)` | native CDP | 切换推荐页顶部招聘岗位筛选；优先传 `jobRef`，其次 `jobValue`，再次 `jobName`，`index` 只作当前下拉快照兜底；`forceClick:true` 时目标已选中也会点击一次岗位项。 |
| `zhipin_filter_recommend_candidates(applyMode?, locationCity?, locationDistrict?, ageMin?, ageMax?, gender?, activity?, major?, recentNotView?, exchangeResumeWithColleague?, candidateKeywords?, school?, switchJobFrequency?, intention?, salary?, degree?, experience?, callPhone?)` | native CDP | 标准推荐筛选工具，覆盖推荐页顶部地区筛选和当前筛选面板里的年龄、性别、活跃度、专业、近期没有看过、是否与同事交换简历、牛人关键词、院校、跳槽频率、求职意向、薪资、学历、经验、是否可拨打电话；`locationCity:"上海市", locationDistrict:"浦东新区"` 可筛到区级；`applyMode:"patch"` 只改显式传入字段，`applyMode:"replace"` 先点普通筛选面板的 `清除` 再设置显式字段，地区只在显式传入 `locationCity/locationDistrict` 时修改；旧式 `{}` / 只传 `age/gender/activity` 仍按原三项重置语义执行。若返回 `status:"requires_vip"`，表示当前账号无法使用该筛选。 |
| `zhipin_get_candidate_list(maxResults?, autoScroll?, maxScrolls?)` | native CDP | 读取推荐候选人卡片；默认滚动并按 `candidateId` / `data-geek` 去重，返回 `candidateRef`。 |
| `zhipin_say_hello(indices?, candidateRefs?)` | native CDP | 批量点击「打招呼」。优先传 `candidateRefs`。混合传参时先核对引用对应的身份，同一位置的裸索引不能绕过校验。索引与引用冲突时重新获取列表。 |
| `zhipin_open_resume(index?, candidateRef?)` | native CDP | 点击候选人卡片打开简历详情弹窗；优先传 `candidateRef`；返回 `resumeReady` 表示简历 canvas 是否就绪。 |
| `zhipin_capture_resume(outputPath?)` | native CDP | 截取当前简历弹窗为完整 PNG 长图；简历 canvas 是随滚动重绘的视口窗口，工具自动滚动分段并在浏览器内拼接（页面显示百分比进度胶囊）。返回 `imagePath` 与 MCP image content（多模态编排器可直接识图）；canvas 空白的 DOM 版式简历自动回退截取弹窗区域，`captureMode` 标识实际路径（`canvas-data-url` / `dom-screenshot` / `viewport-clip`）。需先 `zhipin_open_resume`。 |
| `zhipin_close_resume()` | native CDP | 关闭简历弹窗；优先点击关闭按钮，兜底发送 Escape；selector 契约见 `src/pages/zhipin/resume-dom-contract.ts`。 |

推荐链路和动态列表细节见 `references/zhipin-workflows.md`。

### 推荐筛选编排规则

`zhipin_filter_recommend_candidates` 的输入表示目标筛选状态，而不是对当前页面做增量点击：

| 输入类型 | 语义 | 例子 |
| --- | --- | --- |
| 地区 | 顶部地区下拉；`locationDistrict` 可到区级，传 `不限` 表示城市不限区 | `locationCity:"上海市", locationDistrict:"浦东新区"` |
| 单选字段 | 直接设置为目标可见文案 | `gender:"女"`、`activity:"今日活跃"`、`salary:"5-10K"` |
| 多选字段 | 数组表示该字段最终应保留的完整值集合，不是追加 | `degree:["大专","本科"]` |
| 清空单个多选字段 | 传 `["不限"]` | `major:["不限"]` |
| 清空普通筛选面板 | `applyMode:"replace"` 会先点面板底部 `清除` | `{ "applyMode": "replace" }` |

编排注意：

1. 多选字段为了精确覆盖，native 路径会先点该字段里的 `不限`，再点目标值；这是防止旧选项残留或重复点击已选项导致反选。
2. `applyMode:"replace"` 会先清空普通筛选面板；地区不属于普通筛选面板，只有显式传 `locationCity/locationDistrict` 才会修改。
3. `applyMode:"patch"` 只处理显式传入字段；未传字段保持页面现状。
4. 传给筛选工具的值必须是当前 BOSS 页面可见文案；页面把选项文案改名时，调用方应传新文案，不要依赖旧固定枚举。
5. 工具实测支持同一次调用混合设置：地区、年龄、性别、活跃度、专业、近期没有看过、是否与同事交换简历、牛人关键词、院校、跳槽频率、求职意向、薪资、学历、经验、是否可拨打电话。
6. 筛选成功后推荐列表会刷新，之前的 `candidateRef` 全部失效；下一步必须重新调用 `zhipin_get_candidate_list`。

## 鱼泡 Tools

| Tool | 说明 |
| --- | --- |
| `yupao_read_messages(limit?)` | 读取鱼泡未读消息列表。 |
| `yupao_send_reply(conversationId, message)` | 向鱼泡指定对话发送回复。 |

## 编排硬规则

1. `conversationId` / `candidateId` 是聊天稳定主键；`index` 只表示当前 DOM 快照。
2. `zhipin_read_messages` 返回了 `conversationId` / `candidateId` 后，后续 related tool 必须复用这些真实输出。
3. 调 `zhipin_open_chat`、`zhipin_get_candidate_info`、`zhipin_exchange_wechat` 时优先传 `conversationId`。
4. 生成聊天回复优先调用 `zhipin_generate_reply_preview(conversationId)`；它会打开目标聊天、在浏览器内展示 Reply Authority SSE 的阶段、工具执行状态和临时草稿，不需要先额外调用 `zhipin_open_chat`。
5. `draft.delta` 只能展示，不能发送；真正可发送内容只来自 Reply Authority `final` 事件生成的内部签名结果。
6. 若 `zhipin_generate_reply_preview` 失败且 `errorKind="rejected"`，这是服务端事实核验/业务拒签，不要当成系统崩溃；`errorKind="timeout"` 才提示重试或降低推理预算；`errorKind="server_error"` 作为服务端异常处理。排障时优先关联 `requestId`，并用 `activePhase`、`lastStartedPhase` 和 `phaseLatencies` 区分客户端墙钟超时与 RFC 具体阶段失败。
7. `zhipin_judge_prepared_reply(preparedReplyId)` 只用于提前查看/展示判断；即使 orchestrator 遗漏这一步，`zhipin_send_prepared_reply` 也会对双稿自动 Judge。不要仅凭文本长短自行选择 option。
8. 发送回复只能调用 `zhipin_send_prepared_reply(preparedReplyId, variantDecision?, skipVariantJudge?, toolActionApproval?, browserActionApproval?)`；主输入只能使用 `preparedReplyId`，确认重试时可原样带回 `needs_confirmation` 返回的 approval；不要构造裸文本发送路径，也不要保存或传递 `signedEnvelope`。不得为了节省延迟自行设置 `skipVariantJudge:true`。
9. `feedbackStatus="queued"` 或 `"failed"` 时，候选人消息已经发送；不得再次调用 `zhipin_send_prepared_reply` 修 feedback。`queued` 由 outbox 仅重试 feedback POST；`failed` 应修复 token、服务或 outbox 后单独处理反馈缺口。
10. `feedbackExpected:false` 只表示本轮 fallback/no-Judge 不进入 Beta 学习；`selected` 与 `not_learned` 都必须形成终态。
11. 双稿输出只认 `option_1` / `option_2`；orchestrator 不会看到也不应猜测 `draft` / `revised`。同一 `groupId` 任一 option 发送后，另一 option 不能再发送。
12. `zhipin_send_prepared_reply` 会校验 envelope 的 `conversationId + candidateId + recruiterBinding`，当前页面目标或招聘者不一致时拒绝。
13. 需要更强推理时，可给 `zhipin_generate_reply_preview` 传 `reasoning:{enabled:true, effort:"low"|"medium"|"high", scope:"reply"|"all"}`；不传则沿用 Reply Authority Service 默认策略。
14. 品牌信号只来自 `zhipin_get_candidate_info` 的输出，原样透传：沟通职位带 `[品牌ID]` 尾缀（如 `咖啡早班店员-接受小白-免费咖啡[10027]`）时输出 `preferredBrandId`；老格式 `品牌名-职位` 输出 `preferredBrand`；两者互斥。不要自行解析 `communicationPosition`，不要用通用岗位名或候选人公司名伪造，不要把 ID 尾缀格式的第一段当品牌名。
15. 地点证据由 Reply Authority 服务端在 turn_planning 阶段从原始对话中提取并逐字校验；orchestrator 不要自行构造 `locationSignals`（请求字段已废弃），也不要依赖 `zhipin_get_candidate_info` 输出中的 `locationSignals`（恒为空数组，仅为兼容保留）。`candidateInfo.expectedLocation` 只是城市/区域弱信号，不能替代候选人本轮追问的具体 POI。
16. browser-use 只上送原始对话与候选人资料文本，不抽取地点、不调用外部地图、不做 geocode、不计算门店距离；地理解析与岗位/门店匹配全部由 Reply Authority 服务端执行。
17. 推荐页岗位筛选优先调用 `zhipin_list_recommend_jobs()`；若返回 `canSwitch:false`，说明当前账号/页面没有可切换目标，不要继续盲试岗位名。
18. `jobRef` 来自 `zhipin_list_recommend_jobs` 输出，格式如 `@j1`；选择岗位时优先传 `zhipin_select_recommend_job({ jobRef })`。
19. `jobRef` 只对最近一次岗位下拉快照有意义；筛选、搜索、刷新或页面重开后先重新调用 `zhipin_list_recommend_jobs`。
20. 推荐页岗位筛选的稳定主键是 `zhipin_list_recommend_jobs` / `zhipin_select_recommend_job` 返回的 `value`；已知 `value` 时传 `jobValue`。
21. 推荐岗位只知道标题时传 `jobName`；`index` 只表示当前岗位下拉快照，不要在搜索、筛选、刷新或跨步骤后复用。
22. `zhipin_select_recommend_job` 返回 `status:"selected"` 或 `status:"already_selected"` 都表示目标岗位已生效。
23. `zhipin_select_recommend_job` 返回 `status:"not_found"` 时不要盲目重试；先调用 `zhipin_list_recommend_jobs`，再选择最接近岗位的 `jobRef` 或 `value`。
24. 只有明确需要重新点击已选中岗位项时才传 `forceClick:true`；默认不要传，避免无意义重复点击。
25. `zhipin_filter_recommend_candidates` 对筛选条件使用标准字段建模；地区筛选传 `locationCity` 和可选 `locationDistrict`（如 `上海市` + `浦东新区`），多选字段传字符串数组且表示该字段最终值集合，传 `["不限"]` 表示清空该字段，单选字段传目标文本；`applyMode:"replace"` 只清普通筛选面板，地区仍需显式传入。返回 `status:"requires_vip"` 时不要反复尝试绕过筛选 UI；当前账号没有权限使用该筛选，改为直接读取当前推荐列表或调整业务策略。
26. 聊天消息列表不产生 `candidateRef`；聊天回复链路使用 `conversationId` / `candidateId`，推荐候选人链路才使用 `candidateRef`。
27. 推荐候选人列表的 `candidateRef` 来自 `zhipin_get_candidate_list` 输出，格式如 `@c1`；后续 `zhipin_say_hello` / `zhipin_open_resume` 优先传它。
28. `candidateRef` 只对最近一次推荐列表快照有意义；筛选、搜索、滚动加载、刷新或页面重开后先重新调用 `zhipin_get_candidate_list`。
29. 不要自行构造 `jobRef` / `candidateRef`；只能传本 Agent 刚返回的 ref。
30. 调 `zhipin_say_hello` 前，先从 `zhipin_get_candidate_list` 结果中过滤 `buttonText:"打招呼"` 的候选人；`buttonText` 为空通常表示已经打过招呼。
31. 如果业务有年龄、资格或岗位匹配约束，必须先按 `age` / `expectedPosition` / `tags` 等列表字段过滤；不要把刚读到的全部 `candidateRefs` 盲目提交。
32. `zhipin_say_hello({ candidateRefs })` 支持同一快照内连续提交多个 ref；若返回“候选人引用已过期”，说明 BOSS 列表已重排，重新执行 `zhipin_get_candidate_list` 后只重试剩余目标。
33. 高频连续 tool call 可用 `roll run --batch-stdin --json` 批量提交，但每项仍要显式声明 `agent` / `tool` / `input`，不要假设 batch 自动传递上一步输出。
34. 不要用 `navigate_active_tab` 直接跳转 `https://www.zhipin.com/web/chat/*`；聊天页用 `zhipin_open_chat_page()`，推荐页用 `zhipin_open_recommend_page()`。
35. BOSS 已有专用工具能表达业务意图时，不要为了“看见按钮”而绕开专用工具改用 `click_ref` / `type_ref`。
36. 对 BOSS 未建模按钮，例如新出现的“交换电话”，可以先用 `browser_snapshot` 找到对应 `@eN`，再 `click_ref`；弹窗确认类二次动作必须重新 snapshot 后再点击。
37. 简历正文是 canvas 图像渲染，DOM/AX 拿不到文本；理解简历内容必须走 `zhipin_capture_resume` 的图像通道（多模态识图），不要尝试用 `browser_snapshot` 抓简历正文。
38. `zhipin_capture_resume` 必须在 `zhipin_open_resume` 成功（`resumeReady:true`）后调用；截图结果同时通过 MCP image content 和 `imagePath` 文件两条通道返回，无图像通道的编排器读取 `imagePath`。读完简历后调用 `zhipin_close_resume` 再继续列表操作。
39. 长跑同一 BOSS tab 出现「选中态丢失 / 列表错乱 / 依赖当前选中聊天的工具失败」时，做 periodic recovery 的边界：
    - 优先 `zhipin_open_chat_page({ forceReload: true })`（或通用 `browser_reload_active_tab`）：等价手动 F5，清空当前 document 的 DOM 与页面内 SPA 状态，保留 Chrome 窗口与 profile 登录态；BOSS 专用工具会在 document swap 后继续等待实际聊天列表 DOM。reload 后所有 `@eN` / `candidateRef` 失效，必须重新 snapshot / 读列表，并由编排器恢复页面筛选状态。
    - 普通 `zhipin_open_chat_page()`（不带 forceReload）在已处于沟通页时只返回 `alreadyOnChat`，**不会**卸载 document，无法清状态。
    - `roll browser stop` 才能回收 renderer 进程内存，但会关闭浏览器窗口；reload 只清 document 级状态，**不保证** renderer 100% 把内存归还 OS，杀进程仍由 `roll browser stop` 负责。

## 典型链路

```text
聊天回复:
zhipin_read_messages
  -> zhipin_generate_reply_preview(conversationId)
  -> [可选预览判断] zhipin_judge_prepared_reply(preparedReplyId)
  -> zhipin_send_prepared_reply(preparedReplyId, variantDecision?)
     # 双稿缺省时自动 Judge；发送成功后自动持久化 selected/not_learned + feedback outbox

推荐候选人:
zhipin_open_recommend_page
  -> zhipin_list_recommend_jobs()
  -> zhipin_select_recommend_job(jobRef | jobValue | jobName)  # 可选；canSwitch=false 时跳过
  -> zhipin_filter_recommend_candidates(...)  # 可选；requires_vip 时跳过筛选
  -> zhipin_get_candidate_list(maxResults?, autoScroll=true)
  -> 按 buttonText/年龄/业务资格过滤
  -> zhipin_say_hello(candidateRefs)

查看简历:
zhipin_get_candidate_list
  -> zhipin_open_resume(candidateRef)          # resumeReady:true 后再截图
  -> zhipin_capture_resume()                    # 长简历自动滚动拼接为完整长图
  -> 编排器用多模态识图能力理解返回的图像 / imagePath
  -> zhipin_close_resume()
```

## 参考资料

- [通用页面探索](references/browser-exploration.md)：受控 JS helpers、结果断言、严格定位、整段审批、站点经验管理和 SDK 示例。
- `references/zhipin-diagnostics.md`：BOSS native CDP / attach 诊断阶段、推进顺序和返回字段。
- `references/zhipin-workflows.md`：聊天主键、动态列表、`preferredBrand` / `preferredBrandId`、服务端地点解析（`location.resolved`）、Reply Authority 编排细节。
- `references/generic-browser-refs.md`：通用 AX snapshot、`@eN` ref、点击/输入闭环和边界条件。
- `references/env.yaml`：运行所需环境变量声明。

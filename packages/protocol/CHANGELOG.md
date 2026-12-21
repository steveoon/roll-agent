# @roll-agent/protocol

## 0.17.0

### Minor Changes

- [#367](https://github.com/steveoon/roll-agent/pull/367) [`a9ea807`](https://github.com/steveoon/roll-agent/commit/a9ea807bf6cb337ad81d2cc289ebbea911af949e) Thanks [@steveoon](https://github.com/steveoon)! - Desktop Bridge 宿主请同步升级请求校验。Core 从 browser-use-agent 的 MCP 工具声明读取能力，Runtime 在每次 `POST /v1/browser-calls` 授权请求中附带已校验的 `capability`。使用 `@roll-agent/protocol@0.16.0` 严格校验的宿主会拒绝新字段。请按 [Desktop Bridge 接入说明](https://github.com/steveoon/roll-agent/blob/main/agents/browser-use/references/desktop-bridge.md) 升级并拒绝缺少有效支持声明的内嵌调用。普通 CLI 无需调整配置，模型可见工具和 Runtime JSON-RPC 保持不变。

## 0.16.0

### Minor Changes

- [#364](https://github.com/steveoon/roll-agent/pull/364) [`fd38bca`](https://github.com/steveoon/roll-agent/commit/fd38bca450f909580dfb87832ae2e6b6385eb27a) Thanks [@steveoon](https://github.com/steveoon)! - Desktop Bridge 改为强制按次授权。旧宿主须与 Runtime、SDK、Browser 和 browser-use-agent 一起升级。移除单实例模式探测与相关 Runtime 导出。仅向 Runtime 提供桥接地址和宿主凭证。SDK 和 DesktopBridgeAdapter 要求短期凭证、对话 ID 和轮次 ID。直接调用适配器时先用 `resolveCallGrant()` 核实授权，再用 `bindThreadState()` 绑定会话。未配置 Bridge 的 CLI 和外部 Chrome 保持原有行为。
  
  可通过 `browser_status` 发现获准实例，用 `browserInstance` 在同一对话中切换实例并返回原页面。不同实例可并行，同一资源串行。首次打开 BOSS 沟通页会检查导航策略。宿主在实例授权中提供 `trackingAgentId` 后，同一 MCP 连接可按账号分别上报事件。缺少映射时跳过上报并告警。使用独立主目录的进程可通过 `BROWSER_WORKFLOW_ROOT` 共享同一用户的工作流版本和启停状态。

## 0.15.0

### Minor Changes

- [#334](https://github.com/steveoon/roll-agent/pull/334) [`774c128`](https://github.com/steveoon/roll-agent/commit/774c1287017a3bfd6029de0ce4a9e3d1989d6c13) Thanks [@steveoon](https://github.com/steveoon)! - Runtime Protocol 1.8 支持桌面客户端按需向 Agent 开放界面查看、工作台修改和组件操作。
  
  - **Protocol** 新增本地可选请求 `clientUi.request`、特性标识 `client-ui` 和 `@roll-agent/protocol/schema/1.8`。客户端可查看或更新壳层主题、快捷指令和多个命名工作台，包括工作台顶栏动作及声明式或沙盒界面。`switch` 和 `delete` 必须显式提供非空白的 `workbenchId`。`patch` 和 `act` 可使用 `expectedRevision` 检查并发修改。旧客户端仍可协商 1.0–1.7。
  - **Client Node** 默认优先协商 1.8，支持在连接期间通过 `client.capabilities.set` 注册或撤销 `clientUi.request` 处理器。
  - **Runtime** 在客户端确认启用该能力或嵌入式宿主调用 `AgentSession.setClientUiHandler()` 后提供 `roll__client_ui_inspect` 和 `roll__client_ui_update`。请求默认最多等待 15 秒，能力撤销会立即结束挂起请求。客户端返回的 `rejected` 和 `unavailable` 分别映射为 `invalid_input` 和 `tool_failed`。
  - **Companion** 连接 1.8 Runtime 时仍可读取已授权的 App 结果，并可通过 Relay Wire 1.4 读取和设置会话推理强度。桌面界面操作仅在本地连接开放。

## 0.14.0

### Minor Changes

- [#329](https://github.com/steveoon/roll-agent/pull/329) [`e71025f`](https://github.com/steveoon/roll-agent/commit/e71025f902a7b708835639255c87ddd9f60459f7) Thanks [@steveoon](https://github.com/steveoon)! - 支持在聊天会话内调整推理强度。`gpt-5-pro` 仅支持 `high`。用它启动且省略推理强度，或在会话中切到它并使用默认档位时，Roll 会自动选择 `high`。其他会话继续沿用各自的设置。
  
  - **Runtime Protocol 1.7 与 `@roll-agent/client-node`**：扩展 `runtime.models.list`、`thread.model.get` 与 `thread.model.set`（不新增额外事件通道），承载 `active` / `target` 会话推理强度状态、四态能力描述（`levels` / `toggle` / `fixed` / `unknown`）、`isThreadEffortToggleEnabled()` 及 `THREAD_MODEL_FAILURES_V17` 中的 `"effort-unsupported"` 失败原因（向 `1.6` 投影为 `"config-changed"`）；发布的 1.7 JSON Schema 严格拦截重复 `levels`、相同 `offLevel`/`onLevel` 及空 `thread.model.set` 请求，并对 `1.6` 客户端保持严格投影与本地写拦截兼容。
  - **Core 模型能力表与 Runtime 切档状态机**：按已支持的模型系列正向解析公共推理强度能力（未知自定义模型返回 `unknown`，`gemini-2.5-pro` 不公告公共 `off`，OpenAI Pro 系列 `gpt-5-pro` / `gpt-5.2-pro` / `gpt-5.4-pro` / `gpt-5.5-pro` 及有效日期别名取 Core 实际可发送档位交集并在请求前拒绝低档与 `off`）；保持旧版 `1.6` `ThreadModelHost` 类型与运行时兼容并在握手时如实降级协商至 `"1.6"`；同模型切档保留宿主 `prepareEffort` 的 `this` 绑定并走轻量 `providerOptions` 热更新路径，保留已初始化的自动压缩配置与请求预算校准状态；跨模型切换（含 `effort: { mode: "default" }` 继承档位）在接纳前完成原子校验，非法组合不消耗 `revision`、不覆盖已有合法 `pending`，并发双写取代时返回请求自身 `revision` 的受理快照。
  - **Relay Wire 1.4、Companion 与 `@roll-agent/relay-client`**：新增受限远端方法 `thread.effort.get`（query）与 `thread.effort.set`（mutation）（不暴露本地模型目录、`selection` 与 `contextWindow`，`active.provider`/`active.model` 长度上限与 Runtime 身份保持 128/512 对齐），在 `RELAY_ERROR_CODES_V14` 中新增窄公开错误码 `THREAD_EFFORT_STATE_STALE`（`retryable: true`）与 `THREAD_EFFORT_UNSUPPORTED`（`retryable: false`）；`roll companion enroll`、`roll companion enable`、`roll companion run` 新增 `--relay-protocol-version <1.2|1.3|1.4>` 与 `ROLL_COMPANION_RELAY_PROTOCOL_VERSION` 入口，默认保持 `"1.2"` 兼容旧版 Relay；`@roll-agent/relay-client` 在 `RelayThread` 上新增 `getEffort()` / `setEffort()` 并导出 `RELAY_ERROR_CODES_V14` 与 `isThreadEffortToggleEnabled()`，同时在初连与重连握手阶段严格校验对端返回的 `session.ready.relayProtocolVersion` 属于本次实际 offer 列表。

## 0.13.0

### Minor Changes

- [#313](https://github.com/steveoon/roll-agent/pull/313) [`84d80f9`](https://github.com/steveoon/roll-agent/commit/84d80f9d8c2a245915cabc7bba13e0256a21ac22) Thanks [@steveoon](https://github.com/steveoon)! - Persist optional workspace attribution in conversation history schema 12 and expose project filtering and advisory occupancy through the optional Protocol 1.6 `thread.browse` method and Node `browseThreads()` helper. Existing thread summaries and list payloads remain unchanged. Read-only inspection does not acquire ownership, migrate history or reap claims; writable sessions still require atomic ownership.
  
  Existing libraries require the existing explicit, verified-backup migration. Upgrade every CLI and Desktop bundled Runtime sharing the library before migration: schema-11 clients cannot open schema 12. Legacy conversations remain unclassified.

- [#313](https://github.com/steveoon/roll-agent/pull/313) [`d6b1a23`](https://github.com/steveoon/roll-agent/commit/d6b1a23a7f16019ef81b48be29f81de275bce9b2) Thanks [@steveoon](https://github.com/steveoon)! - Expose optional Protocol 1.6 model catalog and per-conversation get/set APIs through client-node. Selections are process-local, isolated from other conversations including MCP Sampling, and discarded on detach or restart. Clients decide whether to save and explicitly restore a choice. Selection does not modify configuration or history metadata and adds no database migration; CLI model selection and scheduler engine behavior remain unchanged.
  
  Reject model mutations for detached conversations without reopening or reacquiring them. Coordinate model preparation with opening, configuration reload and shutdown, report default-model application failures accurately, and build new sessions exclusively from the current model parameters.

## 0.12.0

### Minor Changes

- [#311](https://github.com/steveoon/roll-agent/pull/311) [`f68ffa7`](https://github.com/steveoon/roll-agent/commit/f68ffa7db015305127346161de9dd33ed4dd8b56) Thanks [@steveoon](https://github.com/steveoon)! - Add optional model configuration reload to the local Runtime protocol. A client can apply model and provider changes from the Runtime's bound configuration without reopening conversations. Active turns finish on their original model. The Runtime applies the latest configuration after those turns settle and exposes the application status to clients.

## 0.11.0

### Minor Changes

- [#304](https://github.com/steveoon/roll-agent/pull/304) [`a88b359`](https://github.com/steveoon/roll-agent/commit/a88b359523475d223514e913b7c2f43562eee1e0) Thanks [@steveoon](https://github.com/steveoon)! - 本地 Runtime 客户端可以实时展示 OpenAI Responses、Claude Messages、Gemini Generate Content 和 Grok 4.7 Responses 的公开推理摘要。连接 Relay 时，远端客户端也可收到公开摘要。DeepSeek 和 Qwen 的思考文本只交付给轮次开始时已订阅的本地连接。显示内容被截断时，客户端会收到省略提示。旧版 session 接口不再透出思考正文或 SDK 续轮选项。模型响应格式错误时，事件日志只保存错误类别。
  
  Grok 4.5、4.6 和 4.7 不支持关闭思考。配置 `runtime.thinking-level: off` 时，Core 会在请求前提示使用 `low` 或更高档位。

## 0.10.0

### Minor Changes

- [#293](https://github.com/steveoon/roll-agent/pull/293) [`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486) Thanks [@steveoon](https://github.com/steveoon)! - Upgrade Zod to 4.6.6 to address oversized-array validation denial of service
  (GHSA-mrhx-c7xc-m3w5). SDK tool schemas and the exported Core, Runtime, Browser,
  Companion, and Reply Authority Client schemas now use Zod 4; TypeScript consumers using
  Zod 3 must migrate their schema definitions and composition. See
  `docs/how-to-migrate-zod4.md` for the required changes.
  
  Preserve nested configuration defaults, YAML key mapping, configuration UI
  constraints, tool preprocessing/refinements, and application-output validation.
  Runtime and Relay wire versions and payload formats remain unchanged; Protocol
  1.6 envelopes retain strict validation and capability checks with Zod 4.6.
  Protocol now exports `uuidSchema` so Relay can share the frozen UUID validation;
  existing UUID and timestamp acceptance and Relay schema fingerprints are preserved.
  Standalone installer builds resolve subpath manifests to the owning package so
  that the bundled Zod license is included correctly.

## 0.9.0

### Minor Changes

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - Retain Runtime Protocol 1.6 recovery snapshot and durable event compatibility, with bounded projections for older clients and Node Client. New summary-based sessions report no active recovery gate; older persisted recovery events remain readable without restoring mandatory readback behavior.

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - Bind edit_file and write_file approvals to each call's original file version, preventing stale previews from authorizing writes after another call changes the file. Preserve the existing edit matching and all-or-fail planning behavior.
  
  Replace the handwritten diff implementation with bounded jsdiff rendering and retain complete approval review snapshots. Add CLI review navigation and the Runtime 1.6 approval.preview pagination method; render explicit before/after text when line diff generation exceeds its budget.
  
  Reuse the approved display snapshot after a successful write and calculate CLI review pages only when opened. Distinguish truncated previews from complete changes and preserve missing-final-newline markers in the full-text fallback.
  
  For third-party Runtime UIs, complete review is an optional local Runtime 1.6 integration: check the negotiated version and `preview.fullDiffAvailable`, then follow `nextOffset` to read the stable, redacted snapshot while the approval remains pending. Existing approval control flows for older negotiated versions remain unchanged. This method does not extend the Relay remote-access allowlist; remote Web clients do not gain full file-diff review through this release.
  
  File-tool operation displays carry `{ text, diff }` rather than only a string. Render `truncated` previews as incomplete, and treat `coarse: true` as a full-text comparison whose counts describe the whole before/after files rather than precise added/removed lines.

## 0.8.1

### Patch Changes

- [#280](https://github.com/steveoon/roll-agent/pull/280) [`1f7fcab`](https://github.com/steveoon/roll-agent/commit/1f7fcaba153c5be60519d8d1afb0b08c5606bf88) Thanks [@steveoon](https://github.com/steveoon)! - Update MCP SDK and affected transitive dependencies to address published OAuth credential disclosure, URI parsing, proxy trust, and HTTP client security advisories.

## 0.8.0

### Minor Changes

- [#275](https://github.com/steveoon/roll-agent/pull/275) [`ff9bebf`](https://github.com/steveoon/roll-agent/commit/ff9bebf35cdd08c1daac419a1de694a34d5a432d) Thanks [@steveoon](https://github.com/steveoon)! - Add opt-in browser observation retention metadata and bounded, read-only observation history recall. Roll now sends compact current AX observations and references older results while retaining canonical tool results and transcripts.

## 0.7.0

### Minor Changes

- [#273](https://github.com/steveoon/roll-agent/pull/273) [`25048bf`](https://github.com/steveoon/roll-agent/commit/25048bfe7568c0588a1ea93fda595cd2e9aaf716) Thanks [@steveoon](https://github.com/steveoon)! - Add opt-in structured App results so third-party clients can render their own UI from Subagent data.
  - Publish portable output contracts through MCP and store complete, validated results independently of lossy model/display projections.
  - Add Runtime Protocol 1.5 and Relay Wire 1.2 result queries, lightweight operation descriptors, and typed Node/Relay client APIs while preserving older wire projections.
  - Require both producer opt-in and an exact, live host tool grant for remote reads; avoid caching completed result responses across authorization changes.
  - Preserve completed execution in `roll run` and `roll ask` when an opted-in tool reports invalid or oversized App output, exposing `appOutputStatus` without automatically repeating the operation.
  - Distinguish credential-content rejection (`rejected`, with safe diagnostics) from access denial (`denied`), preserve ordinary business fields, and isolate invalid Roll output declarations from healthy tools.
  - Keep result reads free of retention writes and preserve original expiry across history recovery and forks.

## 0.6.1

### Patch Changes

- [#235](https://github.com/steveoon/roll-agent/pull/235) [`c84bc83`](https://github.com/steveoon/roll-agent/commit/c84bc833c3abc095540ebfbb2d27610b538778f1) Thanks [@steveoon](https://github.com/steveoon)! - Runtime Protocol 1.4 对齐修复
  - protocol：`projectRuntimeServerRequestCancelParams` / `projectRuntimeServerRequestParams` 改按 `RUNTIME_PROTOCOL_CAPABILITIES` 派生 wire 形状，修复 1.4 会话上 `runtime.serverRequest.cancel` 投影抛错、取消通知从未送达（待处理 `approval.request` / `userInput.request` 到期或取消后客户端得不到通知）；新增全版本矩阵回归测试
  - protocol：补齐 `@roll-agent/protocol/schema/1.4` 子路径导出（产物已存在但未导出）；新增 `fixtures/v1.4/*` 跨语言 golden fixture；新增 docs-sync 测试把协议文档钉到 `RUNTIME_PROTOCOL_VERSION`
  - runtime：`RuntimeClientRequestCoordinator` 取消通知投影失败时通过 `onDiagnostic` 上报而不再静默吞掉；补 1.4 取消通知回归测试
  - core：`roll runtime serve --stdio` / `roll chat --server` 构造 coordinator 时接上 `onDiagnostic` → stderr 告警；此前所有 coordinator 诊断（错 responder / 错 scope / 过期响应 / 无法投影的 interaction / 投影失败）在生产里都是静默的

## 0.6.0

### Minor Changes

- [#228](https://github.com/steveoon/roll-agent/pull/228) [`f5a9804`](https://github.com/steveoon/roll-agent/commit/f5a98040522d7b0adb5d39821e35e1f2fb8047a6) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 编辑文件时展示 diff 视图（审批前预览 + 应用后变更）
  - runtime：`edit_file` / `write_file` 在审批前对编辑做 dry-run，把「改前 vs 改后」的 unified diff（含 `+N −M`）随审批请求一起投影；`edit_file` 对输入本身无效的编辑（`old_string` 与 `new_string` 相同等）在弹审批前直接失败，`edit_file` / `write_file` 对工作目录外路径在策略 / 审批门之前不再触碰文件系统。执行阶段会重算 diff，若增删行与审批时预览的不一致（例如同批次里 `write_file` 先改写了同一文件）则拒绝写入。写入成功后的 `display` 变为 `{ text, diff }`，模型可见输出保持原快照文本不变（含原有 60k 截断）。diff 由内置行级 Myers 生成，正文按上限截断、超大文件只给统计，计算失败不影响写入。注意：工具台账对 `display` 的 32 KiB 上限现在把 diff 计入，超大编辑快照被整体省略的阈值相应前移。
  - protocol：新增 `fileChangeDiffSchema` / `fileChangeDisplaySchema` 与 `getApprovalDiffPreview()` / `getFileChangeDisplay()`；diff 放在 `approval.preview.diff` 与 `tool.completed.display` 既有 JSON 槽位内，1.0–1.4 顶层 strict schema 不变，旧客户端忽略即可。
  - core：Ink TUI 审批框内嵌 diff 预览（按行预算截断，替代原始 edits JSON），对话流在工具行下渲染着色 diff；超过 40 行默认折叠为一行摘要，`/diff [on|off]` 会话级切换；基础 REPL 在审批消息与结果后打印着色 unified diff，同样支持 `/diff`。
  - core（diff 呈现）：单列行号（上下文 / 新增取新行号，删除取旧行号）、不再显示 `@@` hunk 头（多 hunk 之间用淡色 `⋯`）、配对的删除 / 新增行做 token→字符级差异并以反色标出改动片段（差异过大时退回整行着色）；审批框、对话流、REPL 共用同一行模型；有 diff 的工具行不再重复 args JSON。
  - core（TUI 排版修复）：带前缀的行（markdown 列表 / 引用、用户输入、notice / error、推理头、活动工具行）不再因 Yoga 按比例收缩前缀而多出一列——此前长行末尾会溢出一个字符到下一终端行、`▌ ` 后的空格会丢失；diff 块长行换行后续行与正文列对齐；工具行 args 单行截断不再整体掉行；markdown 表格按可用宽度整数缩放列宽、分隔线随列宽、折行时保留列间距。

## 0.5.0

### Minor Changes

- [#211](https://github.com/steveoon/roll-agent/pull/211) [`38bb3c6`](https://github.com/steveoon/roll-agent/commit/38bb3c66dcd9090cf929b1eb6f85082839a2218f) Thanks [@steveoon](https://github.com/steveoon)! - Runtime Protocol 1.4：附件与二进制载荷引用（issue [#177](https://github.com/steveoon/roll-agent/issues/177)）
  - **protocol**：新增协议版本 1.4。`AttachmentDescriptor`（ID/文件名/安全展示名/MIME/字节数/sha256/来源）、`attachment.stage|chunk|commit|release` 四方法与 staging→committed→release 生命周期；`turn.start` 的 input 扩展 `attachments` 引用数组（纯附件可空文本）；八个稳定错误码（NOT_FOUND/NOT_COMMITTED/TOO_LARGE/TYPE_UNSUPPORTED/HASH_MISMATCH/QUOTA_EXCEEDED/UPLOAD_INCOMPLETE/PATH_REJECTED）；initialize limits 广播附件配额；`UiMessage` V14 新增 `attachment` 安全元数据 part，快照投影到 ≤1.3 时自动降级为 text-only；V13 及更早 schema 全部冻结不变，`turn.start` 携带 attachments 在 1.3 会话被 strict 拒绝
  - **runtime**：新增 `AttachmentStore`（staging 目录 + 内存状态机）：local-path 来源校验绝对路径/拒 symlink/大小与 sha256 匹配后一步 commit；chunks 来源按序追加（单 chunk ≤2MiB 原始字节，不突破 4MiB NDJSON 帧）、commit 时校验完整性与 hash，不匹配即回收；staged/committed 双 TTL 惰性回收、thread 删除联动清理、进程重启清扫孤儿文件；`RuntimeService` 注入 `attachmentStore` 后启用 attachments 能力，`turn.start` 解析附件引用为引擎 `SessionAttachment` 且客户端路径不落 thread；Thread Snapshot 返回附件安全元数据（mediaType/bytes），不含二进制与本地路径
  - **client-node**：协商版本联合扩展 1.4，事件重放与 recovery snapshot 在 1.4 会话可用；`request()` 通道从 Protocol 1.1 方法域升级到 latest 方法域——`attachment.stage|chunk|commit|release` 与带 `attachments` 的 `turn.start` 均可通过 `client.request(...)` 类型安全地调用（此前 V11 facade 会在类型层拒绝且 turnId 提取路径运行时崩溃）

## 0.4.1

### Patch Changes

- [#209](https://github.com/steveoon/roll-agent/pull/209) [`da6bf86`](https://github.com/steveoon/roll-agent/commit/da6bf862b208ca4bf04a0d8e4c274bfe51b3b37c) Thanks [@steveoon](https://github.com/steveoon)! - JSON Schema 产物的 `$id` 从未启用的占位域名改为 `urn:roll-agent:schema:…` URN 命名
  空间（runtime-protocol 与 relay-protocol/control 全线一致）。`$id` 仅作标识符，协议
  语义与校验行为不变；Wire 1.0/1.1 的冻结哈希已随本次变更显式更新。

## 0.4.0

### Minor Changes

- [#201](https://github.com/steveoon/roll-agent/pull/201) [`c9597e3`](https://github.com/steveoon/roll-agent/commit/c9597e3520059701640f3cc33cf7bf1be0bf0e8d) Thanks [@steveoon](https://github.com/steveoon)! - Add Runtime Protocol 1.3 durable event cursors, bounded per-Thread replay storage, a
  replay-to-live response barrier, and a Node client recovery manager with Snapshot fallback.

- [#203](https://github.com/steveoon/roll-agent/pull/203) [`df979d9`](https://github.com/steveoon/roll-agent/commit/df979d98dcf09250f6705a599b42c13bafba915a) Thanks [@steveoon](https://github.com/steveoon)! - Add `normalizeUserInputResultForForm(form, result)` for validating a user input result against
  a bare form without Interaction metadata; `normalizeUserInputResult(params, result)` now
  delegates to it. Document that clients must treat `acceptedServerRequestMethods` in the
  capability ACK as a set-semantics subset of the requested methods.

- [#197](https://github.com/steveoon/roll-agent/pull/197) [`e17ca19`](https://github.com/steveoon/roll-agent/commit/e17ca19259e5b8a263aa99bfa0979e475ab3c00d) Thanks [@steveoon](https://github.com/steveoon)! - Add the Runtime Protocol 1.2 `userInput.request` interaction, including five bounded control
  types, request-correlated result validation, safe pending projections, and a typed Node client
  handler. Expose the built-in `roll__user_input` Tool only after capability acknowledgement, wait
  in `waiting-for-user`, and settle cancellation, timeout, disconnect, or late responses exactly once.

- [#196](https://github.com/steveoon/roll-agent/pull/196) [`fda44ec`](https://github.com/steveoon/roll-agent/commit/fda44ec80bd87fae0492d4f41fbd7677f680e733) Thanks [@steveoon](https://github.com/steveoon)! - Add Runtime Protocol 1.2 with dynamic Server Request capability negotiation, branded interaction
  metadata, version-aware registries and parsers, and strict per-version JSON Schema exports while
  preserving the Protocol 1.1 compatibility facade.

## 0.3.0

### Minor Changes

- [#192](https://github.com/steveoon/roll-agent/pull/192) [`bc81138`](https://github.com/steveoon/roll-agent/commit/bc8113876972545039714f15dc451068c2e4b6dd) Thanks [@steveoon](https://github.com/steveoon)! - Show concise model-generated explanations in Shell approval prompts and expose them to Runtime
  Protocol GUI clients through the backward-compatible approval preview.

  Keep conservative Shell confirmation behavior while hiding misleading destructive labels for
  commands that were not actually classified as dangerous.

## 0.2.0

### Minor Changes

- [#191](https://github.com/steveoon/roll-agent/pull/191) [`7b6c586`](https://github.com/steveoon/roll-agent/commit/7b6c586e34d467b3089aed94f62528ebb2a6a494) Thanks [@steveoon](https://github.com/steveoon)! - Add Runtime Protocol 1.1 bidirectional approval requests, expose them through the
  `roll runtime serve --stdio` CLI, and provide typed Node handlers, connection-scoped
  correlation, AbortSignal cancellation, authoritative terminal approval events,
  Companion candidate brokering, observer/transport fail-closed boundaries, and a compatible
  Protocol 1.0 fallback.

## 0.1.0

### Minor Changes

- [#182](https://github.com/steveoon/roll-agent/pull/182) [`705bde7`](https://github.com/steveoon/roll-agent/commit/705bde7f9d35450eff777073f6026907084864cf) Thanks [@steveoon](https://github.com/steveoon)! - 新增版本化 Roll Runtime Protocol v1、正式的 `roll runtime serve --stdio` 入口与
  `RuntimeService` 安全 UI 投影，同时保留旧 `roll chat --server` / `session.*` RPC。

  发布 Node 客户端与本地 Companion/Relay 基础包，支持显式工作区、流式事件、审批与取消、
  有界进程内幂等、Snapshot 恢复、事件 ACK/gap 缓冲、工作区生命周期 lease、出站 Relay 重连
  以及可插拔的敏感工作区端到端加密。cipher-bound Workspace 会拒绝明文请求并只发送加密
  response/event；算法、密钥管理、生产 Cloud Relay 与本机确认 UI 仍由宿主实现。

  Node 客户端会协商并暴露初始化结果，提供请求超时与 Runtime 退出订阅，并在畸形帧、非法
  事件或响应 DTO 不匹配时关闭连接、拒绝挂起请求；同时提供可等待、幂等的分阶段
  `shutdown()`；显式关闭或协议失败都会等待真实进程退出，并依次关闭 stdin、发送 SIGTERM、
  必要时 SIGKILL，避免 GUI 宿主退出后遗留 Runtime 或 Agent 子进程。连接结果不明确时会把
  活动 Turn 标记为 `outcome unknown`，交由 UI 通过 Snapshot 收敛且不自动重放副作用。

  Companion 与 Runtime 在各自公布的有界窗口内缓存并校验 mutation `requestId`，活动项不会
  被容量淘汰，大型读取响应不会进入缓存；Companion 还会限制 ACK 不能越过当前连接已发送的
  事件，并隔离每次重连的发送队列。Browser/Shell lease 由宿主手动接线，Turn/Approval lease
  自动维护；缓存、ACK、sequence 与 lease 均为进程内状态。重复投递不会重复执行副作用，
  同时保留稳定的 Runtime `rollCode` 与 Relay `code` / `retryable`。

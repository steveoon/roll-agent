# @roll-agent/client-node

## 0.11.2

### Patch Changes

- Updated dependencies [[`a9ea807`](https://github.com/steveoon/roll-agent/commit/a9ea807bf6cb337ad81d2cc289ebbea911af949e)]:
  - @roll-agent/protocol@0.17.0

## 0.11.1

### Patch Changes

- Updated dependencies [[`fd38bca`](https://github.com/steveoon/roll-agent/commit/fd38bca450f909580dfb87832ae2e6b6385eb27a)]:
  - @roll-agent/protocol@0.16.0

## 0.11.0

### Minor Changes

- [#334](https://github.com/steveoon/roll-agent/pull/334) [`774c128`](https://github.com/steveoon/roll-agent/commit/774c1287017a3bfd6029de0ce4a9e3d1989d6c13) Thanks [@steveoon](https://github.com/steveoon)! - Runtime Protocol 1.8 支持桌面客户端按需向 Agent 开放界面查看、工作台修改和组件操作。
  
  - **Protocol** 新增本地可选请求 `clientUi.request`、特性标识 `client-ui` 和 `@roll-agent/protocol/schema/1.8`。客户端可查看或更新壳层主题、快捷指令和多个命名工作台，包括工作台顶栏动作及声明式或沙盒界面。`switch` 和 `delete` 必须显式提供非空白的 `workbenchId`。`patch` 和 `act` 可使用 `expectedRevision` 检查并发修改。旧客户端仍可协商 1.0–1.7。
  - **Client Node** 默认优先协商 1.8，支持在连接期间通过 `client.capabilities.set` 注册或撤销 `clientUi.request` 处理器。
  - **Runtime** 在客户端确认启用该能力或嵌入式宿主调用 `AgentSession.setClientUiHandler()` 后提供 `roll__client_ui_inspect` 和 `roll__client_ui_update`。请求默认最多等待 15 秒，能力撤销会立即结束挂起请求。客户端返回的 `rejected` 和 `unavailable` 分别映射为 `invalid_input` 和 `tool_failed`。
  - **Companion** 连接 1.8 Runtime 时仍可读取已授权的 App 结果，并可通过 Relay Wire 1.4 读取和设置会话推理强度。桌面界面操作仅在本地连接开放。

### Patch Changes

- Updated dependencies [[`774c128`](https://github.com/steveoon/roll-agent/commit/774c1287017a3bfd6029de0ce4a9e3d1989d6c13)]:
  - @roll-agent/protocol@0.15.0

## 0.10.0

### Minor Changes

- [#329](https://github.com/steveoon/roll-agent/pull/329) [`e71025f`](https://github.com/steveoon/roll-agent/commit/e71025f902a7b708835639255c87ddd9f60459f7) Thanks [@steveoon](https://github.com/steveoon)! - 支持在聊天会话内调整推理强度。`gpt-5-pro` 仅支持 `high`。用它启动且省略推理强度，或在会话中切到它并使用默认档位时，Roll 会自动选择 `high`。其他会话继续沿用各自的设置。
  
  - **Runtime Protocol 1.7 与 `@roll-agent/client-node`**：扩展 `runtime.models.list`、`thread.model.get` 与 `thread.model.set`（不新增额外事件通道），承载 `active` / `target` 会话推理强度状态、四态能力描述（`levels` / `toggle` / `fixed` / `unknown`）、`isThreadEffortToggleEnabled()` 及 `THREAD_MODEL_FAILURES_V17` 中的 `"effort-unsupported"` 失败原因（向 `1.6` 投影为 `"config-changed"`）；发布的 1.7 JSON Schema 严格拦截重复 `levels`、相同 `offLevel`/`onLevel` 及空 `thread.model.set` 请求，并对 `1.6` 客户端保持严格投影与本地写拦截兼容。
  - **Core 模型能力表与 Runtime 切档状态机**：按已支持的模型系列正向解析公共推理强度能力（未知自定义模型返回 `unknown`，`gemini-2.5-pro` 不公告公共 `off`，OpenAI Pro 系列 `gpt-5-pro` / `gpt-5.2-pro` / `gpt-5.4-pro` / `gpt-5.5-pro` 及有效日期别名取 Core 实际可发送档位交集并在请求前拒绝低档与 `off`）；保持旧版 `1.6` `ThreadModelHost` 类型与运行时兼容并在握手时如实降级协商至 `"1.6"`；同模型切档保留宿主 `prepareEffort` 的 `this` 绑定并走轻量 `providerOptions` 热更新路径，保留已初始化的自动压缩配置与请求预算校准状态；跨模型切换（含 `effort: { mode: "default" }` 继承档位）在接纳前完成原子校验，非法组合不消耗 `revision`、不覆盖已有合法 `pending`，并发双写取代时返回请求自身 `revision` 的受理快照。
  - **Relay Wire 1.4、Companion 与 `@roll-agent/relay-client`**：新增受限远端方法 `thread.effort.get`（query）与 `thread.effort.set`（mutation）（不暴露本地模型目录、`selection` 与 `contextWindow`，`active.provider`/`active.model` 长度上限与 Runtime 身份保持 128/512 对齐），在 `RELAY_ERROR_CODES_V14` 中新增窄公开错误码 `THREAD_EFFORT_STATE_STALE`（`retryable: true`）与 `THREAD_EFFORT_UNSUPPORTED`（`retryable: false`）；`roll companion enroll`、`roll companion enable`、`roll companion run` 新增 `--relay-protocol-version <1.2|1.3|1.4>` 与 `ROLL_COMPANION_RELAY_PROTOCOL_VERSION` 入口，默认保持 `"1.2"` 兼容旧版 Relay；`@roll-agent/relay-client` 在 `RelayThread` 上新增 `getEffort()` / `setEffort()` 并导出 `RELAY_ERROR_CODES_V14` 与 `isThreadEffortToggleEnabled()`，同时在初连与重连握手阶段严格校验对端返回的 `session.ready.relayProtocolVersion` 属于本次实际 offer 列表。

### Patch Changes

- Updated dependencies [[`e71025f`](https://github.com/steveoon/roll-agent/commit/e71025f902a7b708835639255c87ddd9f60459f7)]:
  - @roll-agent/protocol@0.14.0

## 0.9.0

### Minor Changes

- [#313](https://github.com/steveoon/roll-agent/pull/313) [`84d80f9`](https://github.com/steveoon/roll-agent/commit/84d80f9d8c2a245915cabc7bba13e0256a21ac22) Thanks [@steveoon](https://github.com/steveoon)! - Persist optional workspace attribution in conversation history schema 12 and expose project filtering and advisory occupancy through the optional Protocol 1.6 `thread.browse` method and Node `browseThreads()` helper. Existing thread summaries and list payloads remain unchanged. Read-only inspection does not acquire ownership, migrate history or reap claims; writable sessions still require atomic ownership.
  
  Existing libraries require the existing explicit, verified-backup migration. Upgrade every CLI and Desktop bundled Runtime sharing the library before migration: schema-11 clients cannot open schema 12. Legacy conversations remain unclassified.

- [#313](https://github.com/steveoon/roll-agent/pull/313) [`d6b1a23`](https://github.com/steveoon/roll-agent/commit/d6b1a23a7f16019ef81b48be29f81de275bce9b2) Thanks [@steveoon](https://github.com/steveoon)! - Expose optional Protocol 1.6 model catalog and per-conversation get/set APIs through client-node. Selections are process-local, isolated from other conversations including MCP Sampling, and discarded on detach or restart. Clients decide whether to save and explicitly restore a choice. Selection does not modify configuration or history metadata and adds no database migration; CLI model selection and scheduler engine behavior remain unchanged.
  
  Reject model mutations for detached conversations without reopening or reacquiring them. Coordinate model preparation with opening, configuration reload and shutdown, report default-model application failures accurately, and build new sessions exclusively from the current model parameters.

### Patch Changes

- Updated dependencies [[`84d80f9`](https://github.com/steveoon/roll-agent/commit/84d80f9d8c2a245915cabc7bba13e0256a21ac22), [`d6b1a23`](https://github.com/steveoon/roll-agent/commit/d6b1a23a7f16019ef81b48be29f81de275bce9b2)]:
  - @roll-agent/protocol@0.13.0

## 0.8.0

### Minor Changes

- [#311](https://github.com/steveoon/roll-agent/pull/311) [`f68ffa7`](https://github.com/steveoon/roll-agent/commit/f68ffa7db015305127346161de9dd33ed4dd8b56) Thanks [@steveoon](https://github.com/steveoon)! - Add optional model configuration reload to the local Runtime protocol. A client can apply model and provider changes from the Runtime's bound configuration without reopening conversations. Active turns finish on their original model. The Runtime applies the latest configuration after those turns settle and exposes the application status to clients.

### Patch Changes

- Updated dependencies [[`f68ffa7`](https://github.com/steveoon/roll-agent/commit/f68ffa7db015305127346161de9dd33ed4dd8b56)]:
  - @roll-agent/protocol@0.12.0

## 0.7.2

### Patch Changes

- Updated dependencies [[`a88b359`](https://github.com/steveoon/roll-agent/commit/a88b359523475d223514e913b7c2f43562eee1e0)]:
  - @roll-agent/protocol@0.11.0

## 0.7.1

### Patch Changes

- Updated dependencies [[`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486)]:
  - @roll-agent/protocol@0.10.0

## 0.7.0

### Minor Changes

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - Retain Runtime Protocol 1.6 recovery snapshot and durable event compatibility, with bounded projections for older clients and Node Client. New summary-based sessions report no active recovery gate; older persisted recovery events remain readable without restoring mandatory readback behavior.

### Patch Changes

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - Bind edit_file and write_file approvals to each call's original file version, preventing stale previews from authorizing writes after another call changes the file. Preserve the existing edit matching and all-or-fail planning behavior.
  
  Replace the handwritten diff implementation with bounded jsdiff rendering and retain complete approval review snapshots. Add CLI review navigation and the Runtime 1.6 approval.preview pagination method; render explicit before/after text when line diff generation exceeds its budget.
  
  Reuse the approved display snapshot after a successful write and calculate CLI review pages only when opened. Distinguish truncated previews from complete changes and preserve missing-final-newline markers in the full-text fallback.
  
  For third-party Runtime UIs, complete review is an optional local Runtime 1.6 integration: check the negotiated version and `preview.fullDiffAvailable`, then follow `nextOffset` to read the stable, redacted snapshot while the approval remains pending. Existing approval control flows for older negotiated versions remain unchanged. This method does not extend the Relay remote-access allowlist; remote Web clients do not gain full file-diff review through this release.
  
  File-tool operation displays carry `{ text, diff }` rather than only a string. Render `truncated` previews as incomplete, and treat `coarse: true` as a full-text comparison whose counts describe the whole before/after files rather than precise added/removed lines.
- Updated dependencies [[`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a), [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a)]:
  - @roll-agent/protocol@0.9.0

## 0.6.2

### Patch Changes

- Updated dependencies [[`1f7fcab`](https://github.com/steveoon/roll-agent/commit/1f7fcaba153c5be60519d8d1afb0b08c5606bf88)]:
  - @roll-agent/protocol@0.8.1

## 0.6.1

### Patch Changes

- [#275](https://github.com/steveoon/roll-agent/pull/275) [`bfbbe77`](https://github.com/steveoon/roll-agent/commit/bfbbe77e0265b0fd841da85205525d8e875fb026) Thanks [@steveoon](https://github.com/steveoon)! - 完善 Companion 后台运行环境诊断与配置引导。按实际服务环境和绑定 Workspace 定位未解析变量、不可读的后备文件及配置问题，区分启动阻断与其他能力提醒，并在管理页面、status 和 doctor 中展示安全的处理建议。

  保留原有环境变量解析优先级以及旧版 Companion status/stop 协议；未运行服务的检查明确标注为估算，Runtime 离线不再因基础检查通过而被误报为就绪。

  选中模型服务的地址等配置引用未解析时同样报告启动阻断。诊断执行或请求失败时继续提供后台真实状态，启动错误保留受控的系统错误码和协议错误类别，不回显原始错误内容。

  Node Client 在确认子进程创建成功后才发送初始化请求，保留进程创建失败的系统错误码，避免启动失败时产生未处理的请求拒绝。

- Updated dependencies [[`ff9bebf`](https://github.com/steveoon/roll-agent/commit/ff9bebf35cdd08c1daac419a1de694a34d5a432d)]:
  - @roll-agent/protocol@0.8.0

## 0.6.0

### Minor Changes

- [#273](https://github.com/steveoon/roll-agent/pull/273) [`25048bf`](https://github.com/steveoon/roll-agent/commit/25048bfe7568c0588a1ea93fda595cd2e9aaf716) Thanks [@steveoon](https://github.com/steveoon)! - Add opt-in structured App results so third-party clients can render their own UI from Subagent data.
  - Publish portable output contracts through MCP and store complete, validated results independently of lossy model/display projections.
  - Add Runtime Protocol 1.5 and Relay Wire 1.2 result queries, lightweight operation descriptors, and typed Node/Relay client APIs while preserving older wire projections.
  - Require both producer opt-in and an exact, live host tool grant for remote reads; avoid caching completed result responses across authorization changes.
  - Preserve completed execution in `roll run` and `roll ask` when an opted-in tool reports invalid or oversized App output, exposing `appOutputStatus` without automatically repeating the operation.
  - Distinguish credential-content rejection (`rejected`, with safe diagnostics) from access denial (`denied`), preserve ordinary business fields, and isolate invalid Roll output declarations from healthy tools.
  - Keep result reads free of retention writes and preserve original expiry across history recovery and forks.

### Patch Changes

- Updated dependencies [[`25048bf`](https://github.com/steveoon/roll-agent/commit/25048bfe7568c0588a1ea93fda595cd2e9aaf716)]:
  - @roll-agent/protocol@0.7.0

## 0.5.2

### Patch Changes

- Updated dependencies [[`c84bc83`](https://github.com/steveoon/roll-agent/commit/c84bc833c3abc095540ebfbb2d27610b538778f1)]:
  - @roll-agent/protocol@0.6.1

## 0.5.1

### Patch Changes

- Updated dependencies [[`f5a9804`](https://github.com/steveoon/roll-agent/commit/f5a98040522d7b0adb5d39821e35e1f2fb8047a6)]:
  - @roll-agent/protocol@0.6.0

## 0.5.0

### Minor Changes

- [#213](https://github.com/steveoon/roll-agent/pull/213) [`547f370`](https://github.com/steveoon/roll-agent/commit/547f3709d8d269c92a6d55258434ca912b13f7cc) Thanks [@steveoon](https://github.com/steveoon)! - RuntimeEventRecoveryManager 支持 Protocol 1.4 durable 事件恢复
  - `resumeThread` 在 1.4 会话走完整 durable replay（此前硬编码降级 snapshot-only），事件类型谓词与 StartResult 联合同步扩展 1.4
  - 修复 snapshot-only 分支的 context 与 payload 自相矛盾：`recoveryProjection` 如实反映快照是否为 recovery 投影，消费方不再可能把字节裁剪过的投影当全量快照使用

## 0.4.0

### Minor Changes

- [#211](https://github.com/steveoon/roll-agent/pull/211) [`38bb3c6`](https://github.com/steveoon/roll-agent/commit/38bb3c66dcd9090cf929b1eb6f85082839a2218f) Thanks [@steveoon](https://github.com/steveoon)! - Runtime Protocol 1.4：附件与二进制载荷引用（issue [#177](https://github.com/steveoon/roll-agent/issues/177)）
  - **protocol**：新增协议版本 1.4。`AttachmentDescriptor`（ID/文件名/安全展示名/MIME/字节数/sha256/来源）、`attachment.stage|chunk|commit|release` 四方法与 staging→committed→release 生命周期；`turn.start` 的 input 扩展 `attachments` 引用数组（纯附件可空文本）；八个稳定错误码（NOT_FOUND/NOT_COMMITTED/TOO_LARGE/TYPE_UNSUPPORTED/HASH_MISMATCH/QUOTA_EXCEEDED/UPLOAD_INCOMPLETE/PATH_REJECTED）；initialize limits 广播附件配额；`UiMessage` V14 新增 `attachment` 安全元数据 part，快照投影到 ≤1.3 时自动降级为 text-only；V13 及更早 schema 全部冻结不变，`turn.start` 携带 attachments 在 1.3 会话被 strict 拒绝
  - **runtime**：新增 `AttachmentStore`（staging 目录 + 内存状态机）：local-path 来源校验绝对路径/拒 symlink/大小与 sha256 匹配后一步 commit；chunks 来源按序追加（单 chunk ≤2MiB 原始字节，不突破 4MiB NDJSON 帧）、commit 时校验完整性与 hash，不匹配即回收；staged/committed 双 TTL 惰性回收、thread 删除联动清理、进程重启清扫孤儿文件；`RuntimeService` 注入 `attachmentStore` 后启用 attachments 能力，`turn.start` 解析附件引用为引擎 `SessionAttachment` 且客户端路径不落 thread；Thread Snapshot 返回附件安全元数据（mediaType/bytes），不含二进制与本地路径
  - **client-node**：协商版本联合扩展 1.4，事件重放与 recovery snapshot 在 1.4 会话可用；`request()` 通道从 Protocol 1.1 方法域升级到 latest 方法域——`attachment.stage|chunk|commit|release` 与带 `attachments` 的 `turn.start` 均可通过 `client.request(...)` 类型安全地调用（此前 V11 facade 会在类型层拒绝且 turnId 提取路径运行时崩溃）

### Patch Changes

- Updated dependencies [[`38bb3c6`](https://github.com/steveoon/roll-agent/commit/38bb3c66dcd9090cf929b1eb6f85082839a2218f)]:
  - @roll-agent/protocol@0.5.0

## 0.3.1

### Patch Changes

- Updated dependencies [[`da6bf86`](https://github.com/steveoon/roll-agent/commit/da6bf862b208ca4bf04a0d8e4c274bfe51b3b37c)]:
  - @roll-agent/protocol@0.4.1

## 0.3.0

### Minor Changes

- [#201](https://github.com/steveoon/roll-agent/pull/201) [`c9597e3`](https://github.com/steveoon/roll-agent/commit/c9597e3520059701640f3cc33cf7bf1be0bf0e8d) Thanks [@steveoon](https://github.com/steveoon)! - Add Runtime Protocol 1.3 durable event cursors, bounded per-Thread replay storage, a
  replay-to-live response barrier, and a Node client recovery manager with Snapshot fallback.

- [#196](https://github.com/steveoon/roll-agent/pull/196) [`fda44ec`](https://github.com/steveoon/roll-agent/commit/fda44ec80bd87fae0492d4f41fbd7677f680e733) Thanks [@steveoon](https://github.com/steveoon)! - Negotiate Runtime Protocol 1.2 Server Request capabilities before delivery, carry branded
  Interaction metadata on Approval requests, cancel 1.2 requests by InteractionId, and keep the
  Protocol 1.1 and 1.0 control paths wire-compatible.
  Freeze Relay Wire 1.0 against Runtime 1.2 schema drift and project newer Runtime snapshots and
  events to its existing Runtime 1.1-compatible envelope before remote delivery.

- [#197](https://github.com/steveoon/roll-agent/pull/197) [`e17ca19`](https://github.com/steveoon/roll-agent/commit/e17ca19259e5b8a263aa99bfa0979e475ab3c00d) Thanks [@steveoon](https://github.com/steveoon)! - Add the Runtime Protocol 1.2 `userInput.request` interaction, including five bounded control
  types, request-correlated result validation, safe pending projections, and a typed Node client
  handler. Expose the built-in `roll__user_input` Tool only after capability acknowledgement, wait
  in `waiting-for-user`, and settle cancellation, timeout, disconnect, or late responses exactly once.

### Patch Changes

- [#203](https://github.com/steveoon/roll-agent/pull/203) [`df979d9`](https://github.com/steveoon/roll-agent/commit/df979d98dcf09250f6705a599b42c13bafba915a) Thanks [@steveoon](https://github.com/steveoon)! - Accept Runtime capability ACKs that return the registry-ordered intersection of the requested
  Server Request methods, as the protocol contract specifies. The client previously demanded an
  element-and-order-exact echo and failed the connection on any legal subset, so a client-node
  newer than its Runtime could never negotiate. Unrequested methods and revision mismatches are
  still rejected, dropped methods answer -32601, and the redundant internal handler mirror map
  was folded into the single handler registry.
- Updated dependencies [[`c9597e3`](https://github.com/steveoon/roll-agent/commit/c9597e3520059701640f3cc33cf7bf1be0bf0e8d), [`df979d9`](https://github.com/steveoon/roll-agent/commit/df979d98dcf09250f6705a599b42c13bafba915a), [`e17ca19`](https://github.com/steveoon/roll-agent/commit/e17ca19259e5b8a263aa99bfa0979e475ab3c00d), [`fda44ec`](https://github.com/steveoon/roll-agent/commit/fda44ec80bd87fae0492d4f41fbd7677f680e733)]:
  - @roll-agent/protocol@0.4.0

## 0.2.1

### Patch Changes

- Updated dependencies [[`bc81138`](https://github.com/steveoon/roll-agent/commit/bc8113876972545039714f15dc451068c2e4b6dd)]:
  - @roll-agent/protocol@0.3.0

## 0.2.0

### Minor Changes

- [#191](https://github.com/steveoon/roll-agent/pull/191) [`7b6c586`](https://github.com/steveoon/roll-agent/commit/7b6c586e34d467b3089aed94f62528ebb2a6a494) Thanks [@steveoon](https://github.com/steveoon)! - Add Runtime Protocol 1.1 bidirectional approval requests, expose them through the
  `roll runtime serve --stdio` CLI, and provide typed Node handlers, connection-scoped
  correlation, AbortSignal cancellation, authoritative terminal approval events,
  Companion candidate brokering, observer/transport fail-closed boundaries, and a compatible
  Protocol 1.0 fallback.

### Patch Changes

- Updated dependencies [[`7b6c586`](https://github.com/steveoon/roll-agent/commit/7b6c586e34d467b3089aed94f62528ebb2a6a494)]:
  - @roll-agent/protocol@0.2.0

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

### Patch Changes

- Updated dependencies [[`705bde7`](https://github.com/steveoon/roll-agent/commit/705bde7f9d35450eff777073f6026907084864cf)]:
  - @roll-agent/protocol@0.1.0

# @roll-agent/companion

## 1.1.3

### Patch Changes

- Updated dependencies [[`a9ea807`](https://github.com/steveoon/roll-agent/commit/a9ea807bf6cb337ad81d2cc289ebbea911af949e)]:
  - @roll-agent/protocol@0.17.0
  - @roll-agent/client-node@0.11.2
  - @roll-agent/relay-protocol@0.6.3

## 1.1.2

### Patch Changes

- Updated dependencies [[`fd38bca`](https://github.com/steveoon/roll-agent/commit/fd38bca450f909580dfb87832ae2e6b6385eb27a)]:
  - @roll-agent/protocol@0.16.0
  - @roll-agent/client-node@0.11.1
  - @roll-agent/relay-protocol@0.6.2

## 1.1.1

### Patch Changes

- [#334](https://github.com/steveoon/roll-agent/pull/334) [`774c128`](https://github.com/steveoon/roll-agent/commit/774c1287017a3bfd6029de0ce4a9e3d1989d6c13) Thanks [@steveoon](https://github.com/steveoon)! - Runtime Protocol 1.8 支持桌面客户端按需向 Agent 开放界面查看、工作台修改和组件操作。
  
  - **Protocol** 新增本地可选请求 `clientUi.request`、特性标识 `client-ui` 和 `@roll-agent/protocol/schema/1.8`。客户端可查看或更新壳层主题、快捷指令和多个命名工作台，包括工作台顶栏动作及声明式或沙盒界面。`switch` 和 `delete` 必须显式提供非空白的 `workbenchId`。`patch` 和 `act` 可使用 `expectedRevision` 检查并发修改。旧客户端仍可协商 1.0–1.7。
  - **Client Node** 默认优先协商 1.8，支持在连接期间通过 `client.capabilities.set` 注册或撤销 `clientUi.request` 处理器。
  - **Runtime** 在客户端确认启用该能力或嵌入式宿主调用 `AgentSession.setClientUiHandler()` 后提供 `roll__client_ui_inspect` 和 `roll__client_ui_update`。请求默认最多等待 15 秒，能力撤销会立即结束挂起请求。客户端返回的 `rejected` 和 `unavailable` 分别映射为 `invalid_input` 和 `tool_failed`。
  - **Companion** 连接 1.8 Runtime 时仍可读取已授权的 App 结果，并可通过 Relay Wire 1.4 读取和设置会话推理强度。桌面界面操作仅在本地连接开放。
- Updated dependencies [[`774c128`](https://github.com/steveoon/roll-agent/commit/774c1287017a3bfd6029de0ce4a9e3d1989d6c13)]:
  - @roll-agent/protocol@0.15.0
  - @roll-agent/client-node@0.11.0
  - @roll-agent/relay-protocol@0.6.1

## 1.1.0

### Minor Changes

- [#329](https://github.com/steveoon/roll-agent/pull/329) [`e71025f`](https://github.com/steveoon/roll-agent/commit/e71025f902a7b708835639255c87ddd9f60459f7) Thanks [@steveoon](https://github.com/steveoon)! - 支持在聊天会话内调整推理强度。`gpt-5-pro` 仅支持 `high`。用它启动且省略推理强度，或在会话中切到它并使用默认档位时，Roll 会自动选择 `high`。其他会话继续沿用各自的设置。
  
  - **Runtime Protocol 1.7 与 `@roll-agent/client-node`**：扩展 `runtime.models.list`、`thread.model.get` 与 `thread.model.set`（不新增额外事件通道），承载 `active` / `target` 会话推理强度状态、四态能力描述（`levels` / `toggle` / `fixed` / `unknown`）、`isThreadEffortToggleEnabled()` 及 `THREAD_MODEL_FAILURES_V17` 中的 `"effort-unsupported"` 失败原因（向 `1.6` 投影为 `"config-changed"`）；发布的 1.7 JSON Schema 严格拦截重复 `levels`、相同 `offLevel`/`onLevel` 及空 `thread.model.set` 请求，并对 `1.6` 客户端保持严格投影与本地写拦截兼容。
  - **Core 模型能力表与 Runtime 切档状态机**：按已支持的模型系列正向解析公共推理强度能力（未知自定义模型返回 `unknown`，`gemini-2.5-pro` 不公告公共 `off`，OpenAI Pro 系列 `gpt-5-pro` / `gpt-5.2-pro` / `gpt-5.4-pro` / `gpt-5.5-pro` 及有效日期别名取 Core 实际可发送档位交集并在请求前拒绝低档与 `off`）；保持旧版 `1.6` `ThreadModelHost` 类型与运行时兼容并在握手时如实降级协商至 `"1.6"`；同模型切档保留宿主 `prepareEffort` 的 `this` 绑定并走轻量 `providerOptions` 热更新路径，保留已初始化的自动压缩配置与请求预算校准状态；跨模型切换（含 `effort: { mode: "default" }` 继承档位）在接纳前完成原子校验，非法组合不消耗 `revision`、不覆盖已有合法 `pending`，并发双写取代时返回请求自身 `revision` 的受理快照。
  - **Relay Wire 1.4、Companion 与 `@roll-agent/relay-client`**：新增受限远端方法 `thread.effort.get`（query）与 `thread.effort.set`（mutation）（不暴露本地模型目录、`selection` 与 `contextWindow`，`active.provider`/`active.model` 长度上限与 Runtime 身份保持 128/512 对齐），在 `RELAY_ERROR_CODES_V14` 中新增窄公开错误码 `THREAD_EFFORT_STATE_STALE`（`retryable: true`）与 `THREAD_EFFORT_UNSUPPORTED`（`retryable: false`）；`roll companion enroll`、`roll companion enable`、`roll companion run` 新增 `--relay-protocol-version <1.2|1.3|1.4>` 与 `ROLL_COMPANION_RELAY_PROTOCOL_VERSION` 入口，默认保持 `"1.2"` 兼容旧版 Relay；`@roll-agent/relay-client` 在 `RelayThread` 上新增 `getEffort()` / `setEffort()` 并导出 `RELAY_ERROR_CODES_V14` 与 `isThreadEffortToggleEnabled()`，同时在初连与重连握手阶段严格校验对端返回的 `session.ready.relayProtocolVersion` 属于本次实际 offer 列表。

### Patch Changes

- Updated dependencies [[`e71025f`](https://github.com/steveoon/roll-agent/commit/e71025f902a7b708835639255c87ddd9f60459f7)]:
  - @roll-agent/protocol@0.14.0
  - @roll-agent/client-node@0.10.0
  - @roll-agent/relay-protocol@0.6.0

## 1.0.3

### Patch Changes

- Updated dependencies [[`84d80f9`](https://github.com/steveoon/roll-agent/commit/84d80f9d8c2a245915cabc7bba13e0256a21ac22), [`d6b1a23`](https://github.com/steveoon/roll-agent/commit/d6b1a23a7f16019ef81b48be29f81de275bce9b2)]:
  - @roll-agent/protocol@0.13.0
  - @roll-agent/client-node@0.9.0
  - @roll-agent/relay-protocol@0.5.4

## 1.0.2

### Patch Changes

- Updated dependencies [[`f68ffa7`](https://github.com/steveoon/roll-agent/commit/f68ffa7db015305127346161de9dd33ed4dd8b56)]:
  - @roll-agent/protocol@0.12.0
  - @roll-agent/client-node@0.8.0
  - @roll-agent/relay-protocol@0.5.3

## 1.0.1

### Patch Changes

- Updated dependencies [[`a88b359`](https://github.com/steveoon/roll-agent/commit/a88b359523475d223514e913b7c2f43562eee1e0)]:
  - @roll-agent/protocol@0.11.0
  - @roll-agent/relay-protocol@0.5.2
  - @roll-agent/client-node@0.7.2

## 1.0.0

### Major Changes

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

### Patch Changes

- Updated dependencies [[`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486)]:
  - @roll-agent/protocol@0.10.0
  - @roll-agent/relay-protocol@0.5.1
  - @roll-agent/client-node@0.7.1

## 0.6.0

### Minor Changes

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - Preserve bounded legacy context recovery event transport through opt-in Relay Wire 1.3. New summary-based sessions have no active recovery gate. Companion continues to use Wire 1.2 by default, and the browser Relay Client continues to advertise Wire 1.2 and 1.1 by default. Enable Wire 1.3 explicitly only after the Relay service, Companion and browser client all support it; upgrading Roll alone does not enable Wire 1.3.
  
  Keep remote App-result queries and capability reporting available when Companion negotiates Runtime 1.6, with the existing producer and host permission checks. Runtime Protocol and Relay Wire versions remain independent: the updated Companion projects Runtime 1.6 data to the existing Wire 1.2 contract without requiring a Relay 1.3 rollout.
  
  Upgrade and restart the official Companion together with its bundled Runtime. The official host requires the bundled Runtime to negotiate its matching protocol version; mixing releases is not supported, even though ordinary Runtime clients retain older-version negotiation.

### Patch Changes

- Updated dependencies [[`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a), [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a), [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a)]:
  - @roll-agent/protocol@0.9.0
  - @roll-agent/client-node@0.7.0
  - @roll-agent/relay-protocol@0.5.0

## 0.5.2

### Patch Changes

- Updated dependencies [[`1f7fcab`](https://github.com/steveoon/roll-agent/commit/1f7fcaba153c5be60519d8d1afb0b08c5606bf88)]:
  - @roll-agent/protocol@0.8.1
  - @roll-agent/relay-protocol@0.4.2
  - @roll-agent/client-node@0.6.2

## 0.5.1

### Patch Changes

- Updated dependencies [[`ff9bebf`](https://github.com/steveoon/roll-agent/commit/ff9bebf35cdd08c1daac419a1de694a34d5a432d), [`bfbbe77`](https://github.com/steveoon/roll-agent/commit/bfbbe77e0265b0fd841da85205525d8e875fb026)]:
  - @roll-agent/protocol@0.8.0
  - @roll-agent/client-node@0.6.1
  - @roll-agent/relay-protocol@0.4.1

## 0.5.0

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
  - @roll-agent/client-node@0.6.0
  - @roll-agent/relay-protocol@0.4.0

## 0.4.4

### Patch Changes

- Updated dependencies [[`c84bc83`](https://github.com/steveoon/roll-agent/commit/c84bc833c3abc095540ebfbb2d27610b538778f1)]:
  - @roll-agent/protocol@0.6.1
  - @roll-agent/client-node@0.5.2
  - @roll-agent/relay-protocol@0.3.3

## 0.4.3

### Patch Changes

- Updated dependencies [[`f5a9804`](https://github.com/steveoon/roll-agent/commit/f5a98040522d7b0adb5d39821e35e1f2fb8047a6)]:
  - @roll-agent/protocol@0.6.0
  - @roll-agent/client-node@0.5.1
  - @roll-agent/relay-protocol@0.3.2

## 0.4.2

### Patch Changes

- Updated dependencies [[`547f370`](https://github.com/steveoon/roll-agent/commit/547f3709d8d269c92a6d55258434ca912b13f7cc)]:
  - @roll-agent/client-node@0.5.0

## 0.4.1

### Patch Changes

- Updated dependencies [[`38bb3c6`](https://github.com/steveoon/roll-agent/commit/38bb3c66dcd9090cf929b1eb6f85082839a2218f)]:
  - @roll-agent/protocol@0.5.0
  - @roll-agent/client-node@0.4.0
  - @roll-agent/relay-protocol@0.3.1

## 0.4.0

### Minor Changes

- [#209](https://github.com/steveoon/roll-agent/pull/209) [`4393302`](https://github.com/steveoon/roll-agent/commit/4393302ed4407ee5abeff7f23e57066d0ac146b6) Thanks [@steveoon](https://github.com/steveoon)! - 新增官方 `roll companion` 本机服务入口，由它管理受信官方 Relay、设备凭据、单一
  Workspace 和 `roll runtime serve --stdio` 子进程；远程请求在缓存与 Runtime dispatch
  之前统一经过 Host 提供的 allowlist policy。`roll ui` 配置台同步新增「Companion 管理」
  板块：状态审查、设备绑定、启停与服务安装、环境体检和实时日志都可以在浏览器里完成，
  不再要求使用 CLI。

  官方 Relay 的域名尚未最终确定，本版本将 `OFFICIAL_RELAY_PROFILE.host` 显式置为
  `null` 并整体 fail-closed：enroll 与出站连接会立刻返回「端点尚未确定」的明确错误
  （不发起任何网络请求、不消耗配对码），daemon 干净退出，`roll companion doctor` 新增
  `relay-endpoint` 检查项报告此状态。域名确定后由后续版本填入，仍不开放用户配置。

  发布 Browser-safe `@roll-agent/relay-client`，封装 Browser session、Relay request
  correlation、Chat/Interaction 状态、ACK/gap、重连与 Snapshot 收敛；普通 Web App 不再需要
  直接处理 raw Relay frame。

  在 `@roll-agent/relay-protocol/control` 增加 Browser Control 1.0、session descriptor、
  方向 allowlist、JSON Schema 与 fixtures，同时保持 Relay Wire 1.1 数据面 union 不变。
  `@roll-agent/companion` 的 Wire 1.1 connection options 现在必须显式提供全请求
  `requestPolicy`；拒绝统一返回不泄漏本机原因的 `REMOTE_REQUEST_DENIED`。

### Patch Changes

- Updated dependencies [[`4393302`](https://github.com/steveoon/roll-agent/commit/4393302ed4407ee5abeff7f23e57066d0ac146b6), [`da6bf86`](https://github.com/steveoon/roll-agent/commit/da6bf862b208ca4bf04a0d8e4c274bfe51b3b37c)]:
  - @roll-agent/relay-protocol@0.3.0
  - @roll-agent/protocol@0.4.1
  - @roll-agent/client-node@0.3.1

## 0.3.0

### Minor Changes

- [#200](https://github.com/steveoon/roll-agent/pull/200) [`a86c3f7`](https://github.com/steveoon/roll-agent/commit/a86c3f7f6cf433e3f8a5a32116547a8e7245d770) Thanks [@steveoon](https://github.com/steveoon)! - Add the Relay Wire 1.1 Companion interaction broker, safe remote projections, generation-scoped
  candidate policy, and an explicitly non-production in-memory testing transport.

### Patch Changes

- [#201](https://github.com/steveoon/roll-agent/pull/201) [`c9597e3`](https://github.com/steveoon/roll-agent/commit/c9597e3520059701640f3cc33cf7bf1be0bf0e8d) Thanks [@steveoon](https://github.com/steveoon)! - Add Runtime Protocol 1.3 durable event cursors, bounded per-Thread replay storage, a
  replay-to-live response barrier, and a Node client recovery manager with Snapshot fallback.

- [#196](https://github.com/steveoon/roll-agent/pull/196) [`fda44ec`](https://github.com/steveoon/roll-agent/commit/fda44ec80bd87fae0492d4f41fbd7677f680e733) Thanks [@steveoon](https://github.com/steveoon)! - Negotiate Runtime Protocol 1.2 Server Request capabilities before delivery, carry branded
  Interaction metadata on Approval requests, cancel 1.2 requests by InteractionId, and keep the
  Protocol 1.1 and 1.0 control paths wire-compatible.
  Freeze Relay Wire 1.0 against Runtime 1.2 schema drift and project newer Runtime snapshots and
  events to its existing Runtime 1.1-compatible envelope before remote delivery.

- [#204](https://github.com/steveoon/roll-agent/pull/204) [`90afb81`](https://github.com/steveoon/roll-agent/commit/90afb819604dd718a59e5d0065b80f6a9b8ded23) Thanks [@steveoon](https://github.com/steveoon)! - Add explicit Relay Wire 1.1 query projectors for snapshots and operations, apply them in the
  Companion bridge, and prevent Runtime or local policy error details from crossing the Relay wire.
- Updated dependencies [[`c9597e3`](https://github.com/steveoon/roll-agent/commit/c9597e3520059701640f3cc33cf7bf1be0bf0e8d), [`df979d9`](https://github.com/steveoon/roll-agent/commit/df979d98dcf09250f6705a599b42c13bafba915a), [`cc19da9`](https://github.com/steveoon/roll-agent/commit/cc19da92533320cf4ebff9ba665001f1194f2776), [`fda44ec`](https://github.com/steveoon/roll-agent/commit/fda44ec80bd87fae0492d4f41fbd7677f680e733), [`e17ca19`](https://github.com/steveoon/roll-agent/commit/e17ca19259e5b8a263aa99bfa0979e475ab3c00d), [`90afb81`](https://github.com/steveoon/roll-agent/commit/90afb819604dd718a59e5d0065b80f6a9b8ded23), [`df979d9`](https://github.com/steveoon/roll-agent/commit/df979d98dcf09250f6705a599b42c13bafba915a), [`fda44ec`](https://github.com/steveoon/roll-agent/commit/fda44ec80bd87fae0492d4f41fbd7677f680e733)]:
  - @roll-agent/protocol@0.4.0
  - @roll-agent/client-node@0.3.0
  - @roll-agent/relay-protocol@0.2.0

## 0.2.1

### Patch Changes

- Updated dependencies [[`bc81138`](https://github.com/steveoon/roll-agent/commit/bc8113876972545039714f15dc451068c2e4b6dd)]:
  - @roll-agent/protocol@0.3.0
  - @roll-agent/client-node@0.2.1
  - @roll-agent/relay-protocol@0.1.1

## 0.2.0

### Minor Changes

- [#191](https://github.com/steveoon/roll-agent/pull/191) [`7b6c586`](https://github.com/steveoon/roll-agent/commit/7b6c586e34d467b3089aed94f62528ebb2a6a494) Thanks [@steveoon](https://github.com/steveoon)! - Add Runtime Protocol 1.1 bidirectional approval requests, expose them through the
  `roll runtime serve --stdio` CLI, and provide typed Node handlers, connection-scoped
  correlation, AbortSignal cancellation, authoritative terminal approval events,
  Companion candidate brokering, observer/transport fail-closed boundaries, and a compatible
  Protocol 1.0 fallback.

- [#191](https://github.com/steveoon/roll-agent/pull/191) [`7b6c586`](https://github.com/steveoon/roll-agent/commit/7b6c586e34d467b3089aed94f62528ebb2a6a494) Thanks [@steveoon](https://github.com/steveoon)! - Extract the versioned, Browser-safe Relay Protocol and conformance suite into a
  standalone package while keeping Companion compatibility exports. Make replay
  classification request-identity aware, expose exact method dispositions to
  cross-language consumers, and fail a Relay transport generation on ordered-send
  errors so events and cached mutation responses recover without duplicate Runtime
  execution or ACK gaps.

### Patch Changes

- Updated dependencies [[`7b6c586`](https://github.com/steveoon/roll-agent/commit/7b6c586e34d467b3089aed94f62528ebb2a6a494), [`7b6c586`](https://github.com/steveoon/roll-agent/commit/7b6c586e34d467b3089aed94f62528ebb2a6a494)]:
  - @roll-agent/protocol@0.2.0
  - @roll-agent/client-node@0.2.0
  - @roll-agent/relay-protocol@0.1.0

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
  - @roll-agent/client-node@0.1.0

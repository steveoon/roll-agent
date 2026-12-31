# @roll-agent/core

## 5.0.0

### Major Changes

- [#387](https://github.com/steveoon/roll-agent/pull/387) [`366101b`](https://github.com/steveoon/roll-agent/commit/366101b20223e838ae617c72bd525fa7f1f1c1a8) Thanks [@steveoon](https://github.com/steveoon)! - 将 `roll chat` 全屏终端界面从 Ink + React 全面迁移至 `vercel-labs/tui`（纯 JS 内联打包、零外部 `tui`/`scriptc` 运行时依赖），并下线旧版 `ink` 实现与依赖：
  
  - **破坏性变更**：`@roll-agent/core` 最低 Node.js 运行环境要求升级至 `>=24.0.0`，低版本启动时前置输出清晰的升级提示并退出；`roll doctor` 同步检测 Node.js `>=24.0.0`。
  - 推荐使用自带 Node.js 的官方独立发行包。npm 版 `roll update` 和 `roll update --check` 新增目标版本的 Node.js 预检，不满足或无法确认要求时跳过本体升级。旧版更新器没有这项预检，从 4.x 升级前请先检查 Node.js 版本。
  - **原生鼠标滚轮与直接拖选复制**：全屏模式全程启用鼠标支持，支持输入框聚焦时滚轮翻阅历史不改草稿、对话区与浏览器详情页直接鼠标左键拖选高亮并自动复制（OSC 52 + macOS 剪贴板回退），不再需要旧版 `Ctrl+T` 释放/恢复鼠标的折中模式。
  - 回复中的 Markdown 链接支持悬停预览和单击打开：网页交给默认浏览器，本地文件在文件管理器中定位，拖选只复制。
  - `Ctrl+K` 打开命令中心，可搜索内置命令和 Skill。执行 `/status` 等本地命令不会把草稿或图片作为消息发送。`/model` 优先展示缓存列表并在后台刷新。
  - 使用 `chat.theme` 设置默认主题（`dark`、`light` 或 `terminal`），或通过 `/theme` 在当前会话切换。宽屏默认显示会话概览，可按 `Ctrl+\` 收起或展开，点击历史提问跳转。
  - `/tools` 切换连续工具调用的摘要和展开模式。支持点击展开单条工具、推理和文件变更详情，以及复制 Markdown 代码块。
  - `roll agent install` 和 `roll update` 按阶段显示进度；输出重定向到文件或管道时使用普通日志。
  - 工具审批默认拒绝，可翻页核对完整变更或长参数。`/approvals` 保留二次确认，只有符合条件的操作才提供任务永久授权。
  - 回复和取消期间保留下一条消息及附件，浏览历史时保持阅读位置。支持 Windows 图片路径粘贴、命令补全、推理档位调整、会话归类及模型切换。ChatGPT 重连失败后可在原会话继续重试。

## 4.2.3

### Patch Changes

- [#385](https://github.com/steveoon/roll-agent/pull/385) [`64cc338`](https://github.com/steveoon/roll-agent/commit/64cc338c652ae80b8db61d8839727be8dcb59940) Thanks [@steveoon](https://github.com/steveoon)! - 修复 macOS 定时任务服务因 Roll Server 缺少执行权限而在安装或升级时启动超时的问题。安装和重启会修复已有宿主副本的执行权限。若此前升级失败，请在更新后运行 `roll schedule service restart --installed-settings`，保留原服务设置并恢复调度。

## 4.2.2

### Patch Changes

- [#383](https://github.com/steveoon/roll-agent/pull/383) [`c386589`](https://github.com/steveoon/roll-agent/commit/c38658953fa9d89b119138a11c7792c2f96986bf) Thanks [@steveoon](https://github.com/steveoon)! - 修复 macOS 26 及以下定时任务授权「录屏与系统录音」时列表不显示且「+」弹窗默认位于 `/Applications` 难以找到 `Roll Server.app` 的问题：在原生 `Roll Server.app` 中增强 LaunchServices 与 ScreenCaptureKit TCC 自动注册，在 Roll UI 与 `roll schedule setup` 补齐应用路径展示与一键复制、一键在访达中定位 `Roll Server.app`（支持直接拖入或 `⌘⇧G` 粘贴路径）以及分版本操作指引。

## 4.2.1

### Patch Changes

- [#381](https://github.com/steveoon/roll-agent/pull/381) [`034ae04`](https://github.com/steveoon/roll-agent/commit/034ae040e8f9829873c2cdc9e92b91527c04ba49) Thanks [@steveoon](https://github.com/steveoon)! - 修复多个项目共用同一账号时，独立 Chrome 可能误用其他项目默认实例或同名浏览器目录的问题。配置不一致时，对话和定时任务会按当前项目配置重启空闲的浏览器 Agent。若其他会话仍在使用该进程，本次操作会提示冲突并保留原会话。

- [#381](https://github.com/steveoon/roll-agent/pull/381) [`b75c3d8`](https://github.com/steveoon/roll-agent/commit/b75c3d842effac39351bd5e44432e2103d2c99a1) Thanks [@steveoon](https://github.com/steveoon)! - 修复 `roll ui` 定时任务管理页「后台系统权限」卡片因类名缺失导致的排版错乱，并统一状态卡视觉语言（已就绪默认收起为单行摘要并支持按需展开详情，未就绪时自动高亮展开引导与操作按钮）。

- [#381](https://github.com/steveoon/roll-agent/pull/381) [`19fc172`](https://github.com/steveoon/roll-agent/commit/19fc17254c8a522b159c0ca0e6423190cafef07e) Thanks [@steveoon](https://github.com/steveoon)! - 修复 Windows 定时服务登录后常驻黑窗、重启时旧进程尚未退出导致重装失败的问题。宿主改为从独立的用户目录启动，避免锁住包内 EXE，并将启动错误追加到调度日志。`schedule setup` 和服务状态会提示宿主缺失及修复方式。Windows 上搜索和文件校验时也会隐藏子进程窗口。
  
  Windows 和 macOS 上的 `roll update` 自动重启定时服务时会保留原任务目录、并发上限和历史保留策略。
- Updated dependencies [[`19fc172`](https://github.com/steveoon/roll-agent/commit/19fc17254c8a522b159c0ca0e6423190cafef07e)]:
  - @roll-agent/runtime@3.1.1

## 4.2.0

### Minor Changes

- [#379](https://github.com/steveoon/roll-agent/pull/379) [`90a2de4`](https://github.com/steveoon/roll-agent/commit/90a2de4e01d8ae6305b36ecbdb3e8105aa288549) Thanks [@steveoon](https://github.com/steveoon)! - 为 macOS 定时任务新增独立的原生后台宿主 `Roll Server.app`（`com.roll-agent.server`）与一次性系统权限引导（`roll schedule setup`、`roll chat` 提醒与 `roll ui` 后台权限卡片），替代直接对裸 `node` 进程授权，升级 Node / Roll / Agent 不再丢失辅助功能与录屏权限；运行时若遭遇未恢复的系统权限阻断会自动暂停任务并发送修复告警。
  
  新增任务级能力预授权白名单（`toolGrants`）与审批收件箱「放行并加入本任务永久允许」闭环（支持 `roll__schedule_create`、`roll schedule add --grant-*`、`roll schedule approve --remember`、Chat `/approvals` 快捷键 `P` 与 Roll UI 按钮），并统一收口只读外路径检查进 `ToolPolicy`，在保持日常聊天默认安全策略与破坏性/`deny` 红线的前提下消除定时任务重复审批打扰；调度账本 `schedules.db` 自动迁移至 v13（只读保持兼容 v5–v13）。
  
  修复 `@roll-agent/ruyi-agent` 在仅传 `windowId` 时回退全局窗口扫描的问题，并在 macOS `desktop_status` 中区分完整辅助功能授权与部分 App 覆盖授权。

### Patch Changes

- Updated dependencies [[`90a2de4`](https://github.com/steveoon/roll-agent/commit/90a2de4e01d8ae6305b36ecbdb3e8105aa288549)]:
  - @roll-agent/runtime@3.1.0

## 4.1.1

### Patch Changes

- [#377](https://github.com/steveoon/roll-agent/pull/377) [`189b396`](https://github.com/steveoon/roll-agent/commit/189b39605d4e657d732d1350230d95920d5c935f) Thanks [@steveoon](https://github.com/steveoon)! - 修正 Smart Reply 安装和配置时仍提示必填静态回复凭据的问题。Roll 登录后可使用自动续期的短期票据。配置台将 Smart Reply 和 Browser Use 的回复授权选项归入高级设置，配置向导不再询问由宿主注入的只读可选项。原地升级这两个 Agent 后，配置与诊断会读取安装目录中的最新环境变量声明，无需重新注册。已有静态配置及其优先级保持不变。Smart Reply 单独使用静态 Bearer 时仍检查服务地址；自动换票失败时，`roll doctor` 会明确告警。

## 4.1.0

### Minor Changes

- [#375](https://github.com/steveoon/roll-agent/pull/375) [`8a766e5`](https://github.com/steveoon/roll-agent/commit/8a766e5ab3f213bc6bff5608fdd9b447cb41e783) Thanks [@steveoon](https://github.com/steveoon)! - 让 `browser-use-agent` 同步接入 Roll 统一账号的 Reply Authority 动态短期票据体系，无需再手工配置 `REPLY_AUTHORITY_URL`、`REPLY_AUTHORITY_BEARER_TOKEN` 或 `REPLY_AUTHORITY_KEYS_URL`。
  
  - `@roll-agent/reply-authority-client`：新增并导出 `resolveReplyAuthorityKeysUrl`，按 `REPLY_AUTHORITY_KEYS_URL` → `REPLY_AUTHORITY_URL` → `REPLY_AUTHORITY_TOKEN_FILE` 的顺序推导公钥端点（含普通文件校验、大小限制与协议校验）。
  - `@roll-agent/browser-use-agent`：公钥加载支持从 `REPLY_AUTHORITY_URL` 或 `REPLY_AUTHORITY_TOKEN_FILE` 自动推导 `/.well-known/reply-authority-keys`，发送签名回复支持按需懒加载公钥并保持未登录/零配置通用网页浏览零开销启动；诊断环境声明新增 `REPLY_AUTHORITY_TOKEN_FILE`。
  - `@roll-agent/core`：常驻 `browser-use-agent` 启动统一注入默认 `REPLY_AUTHORITY_TOKEN_FILE`（静态配置优先不覆盖），工具调用前按招聘工具分级保鲜票据文件且不重启常驻进程；`roll doctor` / `roll agent info` 比对运行态环境变量时纳入 Core 自动注入项，消除误报漂移警告。

- [#376](https://github.com/steveoon/roll-agent/pull/376) [`61f918c`](https://github.com/steveoon/roll-agent/commit/61f918cbbccf6c28b21bd18e81c4cf5e773b82b2) Thanks [@steveoon](https://github.com/steveoon)! - Support host-managed loopback auth bridge (`ROLL_HOST_AUTH_BRIDGE_*`) for Desktop Reply Authority token exchange and enforce `authScope` isolation on core-managed `browser-use-agent` runtimes.

- [#373](https://github.com/steveoon/roll-agent/pull/373) [`0d0dbd1`](https://github.com/steveoon/roll-agent/commit/0d0dbd103c025b5dab1491b842b5b0a6db1dd739) Thanks [@steveoon](https://github.com/steveoon)! - 升级后，请先以运行 CLI 或自动化脚本的系统用户执行 `roll login`。未登录时，非交互的 `chat`、`ask`、`run` 和 `schedule add/run-now/resume` 会以状态码 1 退出。
  
  - `@roll-agent/core`：新增 `roll login` / `roll logout` / `roll whoami` 统一账号认证（OAuth2 PKCE + Ed25519 JWKS）；打通 Companion Relay 免 `--code-stdin` 一键绑定与双端吊销闭环；为 `smart-reply-agent` 自动供给 Reply Authority 动态短期票据并支持长会话/长批次无感续期；为 `chat` / `ask` / `run` 及主动调度命令增加登录门禁（`roll chat` 交互式终端支持一键引导登录，`runtime serve --stdio` 保持由上层宿主独立鉴权），并在 `roll doctor` 中增加只读账号状态检查。
  - `@roll-agent/reply-authority-client`：每次请求从 `REPLY_AUTHORITY_TOKEN_FILE` 读取短期票据和可选的服务地址（含普通文件校验、体积上限与过期校验），保持既有显式与环境变量 Token 行为完全向后兼容。
  - `@roll-agent/smart-reply-agent`：声明诊断环境变量列表新增 `REPLY_AUTHORITY_TOKEN_FILE`。

## 4.0.0

### Major Changes

- [#367](https://github.com/steveoon/roll-agent/pull/367) [`a9ea807`](https://github.com/steveoon/roll-agent/commit/a9ea807bf6cb337ad81d2cc289ebbea911af949e) Thanks [@steveoon](https://github.com/steveoon)! - Desktop Bridge 宿主请同步升级请求校验。Core 从 browser-use-agent 的 MCP 工具声明读取能力，Runtime 在每次 `POST /v1/browser-calls` 授权请求中附带已校验的 `capability`。使用 `@roll-agent/protocol@0.16.0` 严格校验的宿主会拒绝新字段。请按 [Desktop Bridge 接入说明](https://github.com/steveoon/roll-agent/blob/main/agents/browser-use/references/desktop-bridge.md) 升级并拒绝缺少有效支持声明的内嵌调用。普通 CLI 无需调整配置，模型可见工具和 Runtime JSON-RPC 保持不变。

### Patch Changes

- Updated dependencies [[`a9ea807`](https://github.com/steveoon/roll-agent/commit/a9ea807bf6cb337ad81d2cc289ebbea911af949e)]:
  - @roll-agent/protocol@0.17.0
  - @roll-agent/runtime@3.0.0
  - @roll-agent/client-node@0.11.2
  - @roll-agent/companion@1.1.3
  - @roll-agent/relay-protocol@0.6.3

## 3.0.0

### Major Changes

- [#365](https://github.com/steveoon/roll-agent/pull/365) [`ee2e640`](https://github.com/steveoon/roll-agent/commit/ee2e6407f6e160f37b8ed5b4396673655f5ae1f2) Thanks [@steveoon](https://github.com/steveoon)! - 通过 `roll runtime serve --stdio` 接入 Desktop Browser Bridge 的宿主需要升级。Runtime 在每次浏览器工具调用前通过 `POST /v1/browser-calls` 申请授权，已移除旧的 `GET /v1/browser-mode` 探测。请将宿主、Roll 和 browser-use-agent 配套升级，按 [Desktop Bridge 接入说明](https://github.com/steveoon/roll-agent/blob/main/agents/browser-use/references/desktop-bridge.md) 实现授权、查询与撤销。未配置 Bridge 的普通 CLI 和外部 Chrome 无需调整配置。

### Patch Changes

- Updated dependencies [[`fd38bca`](https://github.com/steveoon/roll-agent/commit/fd38bca450f909580dfb87832ae2e6b6385eb27a)]:
  - @roll-agent/protocol@0.16.0
  - @roll-agent/runtime@2.0.0
  - @roll-agent/client-node@0.11.1
  - @roll-agent/companion@1.1.2
  - @roll-agent/relay-protocol@0.6.2

## 2.8.0

### Minor Changes

- [#361](https://github.com/steveoon/roll-agent/pull/361) [`d4330f4`](https://github.com/steveoon/roll-agent/commit/d4330f4d94605c11bee359e283dffb8657f1a67a) Thanks [@steveoon](https://github.com/steveoon)! - 在全屏 `roll chat` 中新增 `/share` 本机分享工作台，支持将单轮或多轮对话导出为 2x 高清完整长图。提供 Paper、Studio、Amber Mist、Terminal 四套风格与三档画布宽度，完整渲染 Markdown 富文本、表格、语法高亮代码与 diff，支持段落显隐/精修编辑、外框/品牌/模型开关以及复制图片、保存 PNG 与复制 Markdown。

- [#359](https://github.com/steveoon/roll-agent/pull/359) [`74a9767`](https://github.com/steveoon/roll-agent/commit/74a9767438054267839e083c513c75935597a5ee) Thanks [@steveoon](https://github.com/steveoon)! - 新增如意桌面操控 Agent，可用 `roll agent install ruyi` 安装。macOS 内置双架构原生助手，无需现场编译即可使用本地 OCR 和操作提示。

### Patch Changes

- [#361](https://github.com/steveoon/roll-agent/pull/361) [`c3d5852`](https://github.com/steveoon/roll-agent/commit/c3d5852da1d49a2cb509b2d4c0ac065c65b70723) Thanks [@steveoon](https://github.com/steveoon)! - 修复 `roll chat` 按 Ctrl+Y 复制对话时附加推广署名和安装命令的问题。现在只复制本轮问答，并将助手回复中的 Markdown 排成易读的纯文本。

## 2.7.2

### Patch Changes

- Updated dependencies [[`0bbcb86`](https://github.com/steveoon/roll-agent/commit/0bbcb864145f0e215976da28548bf76539c205ad), [`6ecab74`](https://github.com/steveoon/roll-agent/commit/6ecab74cab7f447ed92ea526af9fa5a00a25f7be)]:
  - @roll-agent/runtime@1.14.0

## 2.7.1

### Patch Changes

- Updated dependencies [[`12d5a7a`](https://github.com/steveoon/roll-agent/commit/12d5a7a73dfda9df3f4819bcd492dca8e704c02c)]:
  - @roll-agent/runtime@1.13.1

## 2.7.0

### Minor Changes

- [#351](https://github.com/steveoon/roll-agent/pull/351) [`3c05943`](https://github.com/steveoon/roll-agent/commit/3c05943b3673c3a07d4c562041f08b3bb9c4af69) Thanks [@steveoon](https://github.com/steveoon)! - Connect `roll chat`, scheduled runs, and `roll runtime serve` to loaded LM Studio instances without changing the default model used by `roll ask` and `roll run`. Use `/model` to refresh loaded instances and their context windows. The configuration console can test a loopback connection before saving, with or without an API token; save changes to LAN connections before testing them.
  
  Runtime hosts can provide instance context limits through `ModelCatalog.lookupHostWindow`. Local models use their loaded window instead of a cloud model-name estimate, and LM Studio context-limit errors are recognized for automatic compaction.

### Patch Changes

- Updated dependencies [[`3c05943`](https://github.com/steveoon/roll-agent/commit/3c05943b3673c3a07d4c562041f08b3bb9c4af69)]:
  - @roll-agent/runtime@1.13.0

## 2.6.1

### Patch Changes

- [#349](https://github.com/steveoon/roll-agent/pull/349) [`4bee244`](https://github.com/steveoon/roll-agent/commit/4bee2445d6a2d2c6eb67e40c37d3bfa5a1b9a97f) Thanks [@steveoon](https://github.com/steveoon)! - 修复用户服务模式下未固化安装时 `scheduler.retention` 配置导致项目级保留期回退为默认 30 天的问题（旧版未固化定义跳过自动清理以防误删），并避免在所属 `invocation` 仍存活时提前拆散删除同轮已终结审批记录以保证完成通知判定一致。
- Updated dependencies [[`4bee244`](https://github.com/steveoon/roll-agent/commit/4bee2445d6a2d2c6eb67e40c37d3bfa5a1b9a97f)]:
  - @roll-agent/runtime@1.12.1

## 2.6.0

### Minor Changes

- [#347](https://github.com/steveoon/roll-agent/pull/347) [`2839469`](https://github.com/steveoon/roll-agent/commit/28394697092c74249d98760b1e49fd56020cebeb) Thanks [@steveoon](https://github.com/steveoon)! - 定时任务审批放行后改为在当次运行的原 `scheduled` 会话上原地续跑（不再克隆出新的普通交互会话污染对话列表，持锁后再刷新防重放快照，并兼容升级过渡期遗留的旧派生续跑线程）；新增 `scheduled` 会话生命周期清理与磁盘压缩能力（默认保留 30 天 / 每任务 100 条，支持 `scheduler.retention` 配置、账本与定时会话统一审批保护、daemon 每小时自动巡检与空闲补压），以及手动清理子命令 `roll schedule prune`。

### Patch Changes

- Updated dependencies [[`2839469`](https://github.com/steveoon/roll-agent/commit/28394697092c74249d98760b1e49fd56020cebeb)]:
  - @roll-agent/runtime@1.12.0

## 2.5.0

### Minor Changes

- [#344](https://github.com/steveoon/roll-agent/pull/344) [`e9cf664`](https://github.com/steveoon/roll-agent/commit/e9cf664bf6ff23ef3c5ff41bb15b0eb9246bab1f) Thanks [@steveoon](https://github.com/steveoon)! - 支持 Desktop 内置浏览器受控桥接协同、按对话动态选择内置/外部 Chrome（`GET /v1/browser-mode`，无协议版本变更）、Issue [#339](https://github.com/steveoon/roll-agent/issues/339) `existing-session` Playwright 按需懒连与 `browser_status` 状态区分、Runtime 宿主桥接凭据内存隔离与请求级 `_meta["roll/desktopBrowser"]` 透传、跨轮次绑定主目标页签锁定与后台不抢焦点，以及通用网页浏览工具与招聘必填配置门禁解耦。

### Patch Changes

- Updated dependencies [[`e9cf664`](https://github.com/steveoon/roll-agent/commit/e9cf664bf6ff23ef3c5ff41bb15b0eb9246bab1f)]:
  - @roll-agent/runtime@1.11.0

## 2.4.1

### Patch Changes

- [#341](https://github.com/steveoon/roll-agent/pull/341) [`646d508`](https://github.com/steveoon/roll-agent/commit/646d508420e2d0df186006965eaf11dfef632b85) Thanks [@steveoon](https://github.com/steveoon)! - 将独立发行安装脚本与 `roll update` 的默认下载源切换至 CDN 域名 `https://roll-dist.duliday.com`，保留 `https://roll.duliday.com/install.sh` 与 `/install.ps1` 作为对外兼容入口，并使 OSS 发布同步脚本兼容新旧安装脚本来源声明。

## 2.4.0

### Minor Changes

- [#337](https://github.com/steveoon/roll-agent/pull/337) [`37bdebf`](https://github.com/steveoon/roll-agent/commit/37bdebfccea32c6074cfe37c0aab16eb7eb46b0e) Thanks [@steveoon](https://github.com/steveoon)! - 大幅缩短 `roll runtime serve --stdio` 与会话首发冷启动耗时，新增 Windows 原生进程身份校验并修复新库并发预检竞态：
  
  - **Runtime 启动与预检优化（`@roll-agent/runtime`）**：新增零重依赖只读预检导出 `@roll-agent/runtime/preflight`（`inspectThreadLibrary`）与默认关闭的分段追踪导出 `@roll-agent/runtime/perf-trace`（`ROLL_PERF_TRACE=1` 时向 `stderr` 输出 JSONL）；精简启动链模块依赖，非 Git 工作区跳过 `git status` 子进程，增加 Skill 目录缓存与 bash profile 路径探测优化；同时修复 `ThreadStore` 首次建库与并发只读预检竞态——新库先在同目录暂存文件中完成 schema 初始化与 `user_version` 提交后再原子 `rename` 发布，避免新建空库被误判为 `v0 → v12` 需要迁移，且不放宽真实旧库的迁移保护。
  - **Core 快速启动与 Windows 原生进程身份（`@roll-agent/core`）**：为 `roll runtime serve --stdio` 新增 esbuild 打包快速入口（`dist/runtime-serve/entry.mjs`，按需拆分 `mcp/client-manager` chunk 并生成 `THIRD_PARTY_NOTICES.txt`，支持 `ROLL_DISABLE_RUNTIME_BUNDLE=1` 回退）；新增 Windows `x64`/`arm64` 纯 C N-API v3 原生进程身份模块（`dist/native/win32-{x64,arm64}/process-identity.node`），进程内调用 `GetProcessTimes` 与 `WaitForSingleObject` 输出与 PowerShell `.NET` 一致的 `pst-v2`/`pst-v1` token，并在缺失、加载失败或设置 `ROLL_DISABLE_WIN32_NATIVE_IDENTITY=1` 时自动回退；同步瘦身 CLI/Runtime 懒加载链路并接入 `ROLL_PERF_TRACE=1` 分段埋点。

### Patch Changes

- Updated dependencies [[`37bdebf`](https://github.com/steveoon/roll-agent/commit/37bdebfccea32c6074cfe37c0aab16eb7eb46b0e)]:
  - @roll-agent/runtime@1.10.0

## 2.3.0

### Minor Changes

- [#334](https://github.com/steveoon/roll-agent/pull/334) [`e4c66d5`](https://github.com/steveoon/roll-agent/commit/e4c66d5fbe4d1072b876079a57545bd8620ae45a) Thanks [@steveoon](https://github.com/steveoon)! - 新增定时任务待确认与自动完成脱敏 Push 通知及一键确定性放行续跑闭环（含 CLI、Roll UI 与 `roll chat` 交互入口）：
  
  - **结构化待确认账本、完成通知原子认领与确定性工具执行（`@roll-agent/runtime`）**：`UnattendedToolPolicy` 完整捕获被拦截的工具入参，文件写操作在无人值守拦截期仍遵循原有前置校验并持久化审批瞬间的字节摘要与路径准入基线；`schedules.db` 升级至 `v12`（只读兼容 `v5–v12`）新增 `schedule_approvals` 表、任务级完成通知策略 `schedules.notify_on_complete`（`inherit`/`on`/`off`）与 `invocations.completion_notified_attempt` 原子去重列，将审批决定、工具执行与续跑收尾三段独立记账，并通过 `ScheduleStore.claimInvocationCompletionNotification` 在 `BEGIN IMMEDIATE` 事务内保证并发多审批收尾时每轮至多发一次完成通知；`roll__schedule_create` / `roll__schedule_list` 支持任务级 `notifyOnComplete`；新增 `AgentSession.executeApprovedTool`（遵守显式 `deny` 红线，长跑 `exec_command` 持续轮询至终态退出，`roll.edit_file` 与 `roll.write_file` 严格复核审批基线并在等待期文件变更时 fail-closed 保留用户内容）与 `ConversationEngine` 可选 `workdir` 支持；进程崩溃重启时区分动作中断（fail-closed 标为 `uncertain` 绝不重试）与续跑中断（保留动作成功并标续跑 `failed`）；多代 `forkSnapshot` 保留定时任务 `scheduled` 来源血统；同时修正工作区内绝对路径在 `path-audit` 中被误判为 `outside-workspace` 的问题。
  - **脱敏 Push 通知（待确认 + 完成提醒）、CLI 审批、Roll UI 收件箱与 `roll chat` `/approvals` 面板（`@roll-agent/core`）**：定时任务进入 `needs_confirmation` 时默认发送本机原生桌面通知，新增全局默认关闭的自动定时完成通知开关 `scheduler.notifications.on-complete`（支持任务级 `on`/`off`/`inherit` 覆盖，覆盖直接完成与放行后真正续跑收尾，不误报手动 `run-now`、仅执行不续跑或多项未决审批，复用现有桌面、普通 JSON `schedule.run_completed` 与飞书 Card 2.0 脱敏完成卡片，严禁外发模型正文 `outputExcerpt`）；支持 `scheduler.notifications` 配置可选 Webhook（`json` / `feishu`；其中 `feishu` 发送面向群聊阅读的 Card 2.0 脱敏消息卡片，支持 `webhook-secret` HMAC-SHA256 签名校验、严格飞书成功回执白名单检测、`${ENV_VAR}` 占位符兼容与同指纹冷却去重）；新增 `roll schedule add --notify-on-complete`、`roll schedule approvals` / `approve`（含本机原样参数预览）/ `reject` / `test-notification`（支持 `--config` 显式绑定配置）子命令、`roll ui`「定时任务管理」顶部「待确认操作」卡片化收件箱、「测试通知」入口、任务级完成通知策略切换器与侧边栏计数徽标（`roll ui --config` 严格绑定目标配置），以及 `roll chat`（Ink 全屏与基础 REPL）启动待确认提醒、状态栏待确认徽标与 `/approvals` 交互审批面板；放行前实时校验显式 `deny` 与默认 `deny` 策略，续跑阶段通过 `ContinuationReplayGuardPolicy` 对原线程及同一运行尝试内全部已成功放行动作（含 `path` / `file_path` 路径归一化）做运行时防重放保护。

- [#334](https://github.com/steveoon/roll-agent/pull/334) [`0576fbf`](https://github.com/steveoon/roll-agent/commit/0576fbf5438b37b861f45395982324c3480be058) Thanks [@steveoon](https://github.com/steveoon)! - 对齐 `runtime.approval.default: auto` 的常规 Shell 命令放行与越界拦截契约，并新增 `chat.auto-approve` 会话自动批准开关：
  
  - **策略层放行工作区常规 Shell 并贯穿越界与破坏性拦截（`@roll-agent/runtime`）**：将工作区内普通未归类命令注解调整为非只读，使 `runtime.approval.default: auto` 在前台与无人值守中统一自动放行普通工作区操作（默认 `guarded` 策略保持逐条确认）；同时区分路径审计明确拒绝的越界风险（`workspace-escape` / `escapesWorkspaceHint`）与破坏性操作（`rm` / 管道解释器 / 高危 Git 覆写等），覆盖 `roll.bash`、`roll.powershell` 与 `roll.exec_command`，确保越界与高危目标在前台要求确认、在无人值守留下待确认记录。
  - **支持 `roll chat` 启动默认开启 `⚡ auto` 并按线程来源隔离（`@roll-agent/core`）**：新增 `chat.auto-approve`（默认 `false`），开启后普通交互式 `roll chat`（Ink TUI 与基础 REPL）自动进入会话自动批准模式，并按线程来源（`origin` / `derivedFrom`）对原定时任务线程及源自定时任务的讨论会话（覆盖启动、`--from-run`、`--session`、`--last`、`/resume` 与 `/schedule`）统一保持关闭；同时在 `roll ui` 配置台的 `runtime.approval.overrides` 输入框提供内置工具名下拉补全建议。

### Patch Changes

- [#334](https://github.com/steveoon/roll-agent/pull/334) [`ad9dc20`](https://github.com/steveoon/roll-agent/commit/ad9dc20da1be6d22a74ac5433f0fe29508159234) Thanks [@steveoon](https://github.com/steveoon)! - 修复终端聊天中连续提交斜杠命令时，后一条命令可能拼接到前一条的问题。将 Ink 使用的 `ws` 更新至 8.23.0，修复 GHSA-37g9-w4hg-h9qr。

- [#334](https://github.com/steveoon/roll-agent/pull/334) [`4eef789`](https://github.com/steveoon/roll-agent/commit/4eef7899750d47a53be1dc17bef513e366db00fc) Thanks [@steveoon](https://github.com/steveoon)! - 修复 `qwen4-max` 等模型在会话中缺少推理档位的问题。Runtime 使用动态模型目录查询上下文窗口和推理能力，Core 按模型能力和 Provider 支持的参数提供可选档位。
  
  - **Runtime** 的 v2 模型目录保留推理开关、档位和预算信息，新增可在浏览器使用的 `@roll-agent/runtime/model-catalog` 导出，以及 `ModelCatalog.lookupEntry()` 和 `lookupCatalogModelEntry()`。启动时遇到 v1 缓存会先使用内置 v2 快照，后台刷新成功后再替换旧缓存。
  - **已打开的会话** 在目录刷新后，通过 `thread.model.get` 即可看到当前模型和目标模型的新档位。已选强度、挂起的模型切换和会话模型修订号均保留。
  - **Core** 的 `roll chat` 首次启动、会话内切模、配置台和 `roll runtime serve` 使用同一目录校验推理强度。`gemini-3-pro-image` 只接受 `low` 和 `high`。`qwen-max` 省略推理字段，只有开关能力的 `qwen3-omni-flash` 仅发送开关。未知自定义模型的能力仍标记为 `unknown`。

- [#334](https://github.com/steveoon/roll-agent/pull/334) [`3a4b4da`](https://github.com/steveoon/roll-agent/commit/3a4b4da372944a2225da6403ac77db4e98453544) Thanks [@steveoon](https://github.com/steveoon)! - 更新 `cross-spawn` 至 7.1.2，修复 Windows 启动批处理 Agent 时的命令注入漏洞（GHSA-ghv9-86vm-4v8m）。
- Updated dependencies [[`4eef789`](https://github.com/steveoon/roll-agent/commit/4eef7899750d47a53be1dc17bef513e366db00fc), [`774c128`](https://github.com/steveoon/roll-agent/commit/774c1287017a3bfd6029de0ce4a9e3d1989d6c13), [`e4c66d5`](https://github.com/steveoon/roll-agent/commit/e4c66d5fbe4d1072b876079a57545bd8620ae45a), [`0576fbf`](https://github.com/steveoon/roll-agent/commit/0576fbf5438b37b861f45395982324c3480be058)]:
  - @roll-agent/runtime@1.9.0
  - @roll-agent/protocol@0.15.0
  - @roll-agent/client-node@0.11.0
  - @roll-agent/companion@1.1.1
  - @roll-agent/relay-protocol@0.6.1

## 2.2.1

### Patch Changes

- [#332](https://github.com/steveoon/roll-agent/pull/332) [`9e887aa`](https://github.com/steveoon/roll-agent/commit/9e887aa621dda6e97ee1862a1ac0320f55e8eaaa) Thanks [@steveoon](https://github.com/steveoon)! - 修复 Windows 上通过 Microsoft Store 安装 PowerShell 7 后，Roll 可能跳过注册 Shell 工具的问题。`roll update` 遇到托管 Agent 占用时会区分服务进程和持有会话的 PID，生命周期锁冲突和停止超时也会显示已知的进程 PID。
- Updated dependencies [[`9e887aa`](https://github.com/steveoon/roll-agent/commit/9e887aa621dda6e97ee1862a1ac0320f55e8eaaa)]:
  - @roll-agent/runtime@1.8.1

## 2.2.0

### Minor Changes

- [#329](https://github.com/steveoon/roll-agent/pull/329) [`02a0bdf`](https://github.com/steveoon/roll-agent/commit/02a0bdf626965f11054354229f954d278eddfb32) Thanks [@steveoon](https://github.com/steveoon)! - 对齐 Google Gemini 4 模型推理强度能力与 `@ai-sdk/google`：
  
  - `gemini-4-neon`、`gemini-4-hydrogen` 开放 `low` / `medium` / `high` / `xhigh` 原生 `thinkingLevel`（支持 chat、MCP Sampling、structured-output 压缩及配置台/CLI 交互），请求前拒绝 `off` 与 `max`
  - `gemini-4-carbon`、`gemini-4-argon` 独立限定为 `low` / `medium` / `high`，请求前拒绝 `off`、`xhigh` 与 `max`；旧代 Gemini（3.x / 2.5）行为保持原契约
  - 统一在共享能力入口按末段模型标识规范化匹配，修复 `models/` 前缀与完整资源名（`projects/.../models/<model>`）在自定义 `baseURL` 下的误判；前后端对未解析 `provider/model` 环境变量占位符一致推迟依赖未知身份的判定
  - `roll ask` 和 `roll run` 使用独立 API 模型时，如果聊天档位合法但目标模型不支持，仅独立采样降为 `medium`，并通过 stderr 提示。例如，Gemini Neon 的 `xhigh` 可以搭配 OpenAI API，ChatGPT 订阅的 `off` 可以搭配 Grok 4.5。
  - 独立采样也会校验聊天源模型的档位。若将 Grok 4.5、4.6 或 4.7 的聊天档位配置为 `off`，即使独立 API 支持 `off`，命令也会在调用工具前报告配置错误。
  - `/model` 切模型先校验未知模型再判定档位选择，遇显式 `runtime.compaction.thinking-level` 不兼容时明确指出压缩配置字段并保留旧模型、会话与原档位

- [#329](https://github.com/steveoon/roll-agent/pull/329) [`e71025f`](https://github.com/steveoon/roll-agent/commit/e71025f902a7b708835639255c87ddd9f60459f7) Thanks [@steveoon](https://github.com/steveoon)! - 支持在聊天会话内调整推理强度。`gpt-5-pro` 仅支持 `high`。用它启动且省略推理强度，或在会话中切到它并使用默认档位时，Roll 会自动选择 `high`。其他会话继续沿用各自的设置。
  
  - **Runtime Protocol 1.7 与 `@roll-agent/client-node`**：扩展 `runtime.models.list`、`thread.model.get` 与 `thread.model.set`（不新增额外事件通道），承载 `active` / `target` 会话推理强度状态、四态能力描述（`levels` / `toggle` / `fixed` / `unknown`）、`isThreadEffortToggleEnabled()` 及 `THREAD_MODEL_FAILURES_V17` 中的 `"effort-unsupported"` 失败原因（向 `1.6` 投影为 `"config-changed"`）；发布的 1.7 JSON Schema 严格拦截重复 `levels`、相同 `offLevel`/`onLevel` 及空 `thread.model.set` 请求，并对 `1.6` 客户端保持严格投影与本地写拦截兼容。
  - **Core 模型能力表与 Runtime 切档状态机**：按已支持的模型系列正向解析公共推理强度能力（未知自定义模型返回 `unknown`，`gemini-2.5-pro` 不公告公共 `off`，OpenAI Pro 系列 `gpt-5-pro` / `gpt-5.2-pro` / `gpt-5.4-pro` / `gpt-5.5-pro` 及有效日期别名取 Core 实际可发送档位交集并在请求前拒绝低档与 `off`）；保持旧版 `1.6` `ThreadModelHost` 类型与运行时兼容并在握手时如实降级协商至 `"1.6"`；同模型切档保留宿主 `prepareEffort` 的 `this` 绑定并走轻量 `providerOptions` 热更新路径，保留已初始化的自动压缩配置与请求预算校准状态；跨模型切换（含 `effort: { mode: "default" }` 继承档位）在接纳前完成原子校验，非法组合不消耗 `revision`、不覆盖已有合法 `pending`，并发双写取代时返回请求自身 `revision` 的受理快照。
  - **Relay Wire 1.4、Companion 与 `@roll-agent/relay-client`**：新增受限远端方法 `thread.effort.get`（query）与 `thread.effort.set`（mutation）（不暴露本地模型目录、`selection` 与 `contextWindow`，`active.provider`/`active.model` 长度上限与 Runtime 身份保持 128/512 对齐），在 `RELAY_ERROR_CODES_V14` 中新增窄公开错误码 `THREAD_EFFORT_STATE_STALE`（`retryable: true`）与 `THREAD_EFFORT_UNSUPPORTED`（`retryable: false`）；`roll companion enroll`、`roll companion enable`、`roll companion run` 新增 `--relay-protocol-version <1.2|1.3|1.4>` 与 `ROLL_COMPANION_RELAY_PROTOCOL_VERSION` 入口，默认保持 `"1.2"` 兼容旧版 Relay；`@roll-agent/relay-client` 在 `RelayThread` 上新增 `getEffort()` / `setEffort()` 并导出 `RELAY_ERROR_CODES_V14` 与 `isThreadEffortToggleEnabled()`，同时在初连与重连握手阶段严格校验对端返回的 `session.ready.relayProtocolVersion` 属于本次实际 offer 列表。

### Patch Changes

- [#329](https://github.com/steveoon/roll-agent/pull/329) [`f50f593`](https://github.com/steveoon/roll-agent/commit/f50f593fba8bedfb00884fd3f0236be2bd489e04) Thanks [@steveoon](https://github.com/steveoon)! - 升级 AI SDK 生态依赖（`ai`、`@ai-sdk/provider` 及全部内置 provider），并补齐 Google `thoughtSignature` 与流式中断适配：
  
  - 跳过空文本/空推理签名载体流帧对思维摘要认证与文本流事件的干扰，并在持久化与重开后原位保留不透明空推理签名供原模型回放
  - 切换至 DeepSeek（含 `/beta`）、OpenAI、ChatGPT 订阅、xAI、Anthropic、Qwen 等其他 provider 时剥离外源空签名载体，避免发送空 assistant 消息
  - 在模型流因 `interrupted` 或遗留未配对工具调用中断时如实结束，保留已完成步骤与部分正文，以 `not_executed` 记账，不杜撰工具结果或重放副作用
- Updated dependencies [[`e71025f`](https://github.com/steveoon/roll-agent/commit/e71025f902a7b708835639255c87ddd9f60459f7), [`f50f593`](https://github.com/steveoon/roll-agent/commit/f50f593fba8bedfb00884fd3f0236be2bd489e04)]:
  - @roll-agent/protocol@0.14.0
  - @roll-agent/client-node@0.10.0
  - @roll-agent/runtime@1.8.0
  - @roll-agent/relay-protocol@0.6.0
  - @roll-agent/companion@1.1.0

## 2.1.1

### Patch Changes

- [#326](https://github.com/steveoon/roll-agent/pull/326) [`dbc2ebe`](https://github.com/steveoon/roll-agent/commit/dbc2ebecca790141c6b8b724ca314c4ea29f94f0) Thanks [@steveoon](https://github.com/steveoon)! - 在 OpenAI Responses 与 ChatGPT 订阅模型适配入口中将未显式声明 `strict` 的 function 工具默认设为 `strict: false`，保留显式 `true`/`false`、provider 工具与既有 `roll` 命名空间行为，避免服务端隐式 strict 归一化把可选工具参数收紧为必填；同时增强 `roll__transcript` 的最小分页/分块调用说明与互斥参数冲突时的省略字段恢复指引。
- Updated dependencies [[`dbc2ebe`](https://github.com/steveoon/roll-agent/commit/dbc2ebecca790141c6b8b724ca314c4ea29f94f0)]:
  - @roll-agent/runtime@1.7.2

## 2.1.0

### Minor Changes

- [#324](https://github.com/steveoon/roll-agent/pull/324) [`1662bda`](https://github.com/steveoon/roll-agent/commit/1662bdac5599d914a15efab975c197015fe5da1f) Thanks [@steveoon](https://github.com/steveoon)! - 为 Herdr 终端中的交互式 roll chat 增加 OSC 7501 Agent 状态集成，覆盖 Ink 和基础 REPL 的工作、审批/表单等待、完成、取消、错误与退出清理；区分用户取消与超时/运行时异常中止，并让双前端审批等待遵守截止期，防止过期后继续授权或滞留等待；普通终端、管道、单次和 JSON-RPC 模式不输出状态控制序列。

## 2.0.2

### Patch Changes

- Updated dependencies [[`3fbba46`](https://github.com/steveoon/roll-agent/commit/3fbba46e536958a64ea9f30b3f9aef6f7c9e38bf)]:
  - @roll-agent/runtime@1.7.1

## 2.0.1

### Patch Changes

- [#319](https://github.com/steveoon/roll-agent/pull/319) [`185c6ca`](https://github.com/steveoon/roll-agent/commit/185c6ca6bfe3ae4074cbd2bdafd5e9f0a9739ee7) Thanks [@steveoon](https://github.com/steveoon)! - Short-circuit process identity probes when the target PID has already exited, and reuse the current process start token across session ownership and Agent usage leases to avoid redundant PowerShell startups on Windows.

- [#319](https://github.com/steveoon/roll-agent/pull/319) [`82dc0d0`](https://github.com/steveoon/roll-agent/commit/82dc0d02f383e6c2beca1c0708ab52be9550b5a4) Thanks [@steveoon](https://github.com/steveoon)! - Fix nested Roll commands on Windows when the current Node executable uses an extended path. Preserve equivalent ordinary drive and UNC paths, and use a native launch bridge for namespace-dependent, Unicode or genuinely long launch paths. Keep arguments, raw standard streams, exit codes and existing process ownership while continuing to run the current Node and Roll entrypoint.

## 2.0.0

### Major Changes

- [#317](https://github.com/steveoon/roll-agent/pull/317) [`2cccf63`](https://github.com/steveoon/roll-agent/commit/2cccf63afffbb35759fb80da1f3d7167fb8dc3dc) Thanks [@steveoon](https://github.com/steveoon)! - Remove the partial `/reload` command from ordinary interactive `roll chat`. After editing `roll.config.yaml`, restart and resume with `--last` (or `--session <id>`) to apply the complete configuration while preserving conversation history. `/status` remains read-only; `/model`, effort and Fast switching retain their existing behavior. Runtime configuration reload and per-thread model APIs used by third-party apps, including the legacy `--server` entry point, are unchanged.

### Minor Changes

- [#317](https://github.com/steveoon/roll-agent/pull/317) [`7d4553b`](https://github.com/steveoon/roll-agent/commit/7d4553b817983461900c4f016e33b01cc48d16e5) Thanks [@steveoon](https://github.com/steveoon)! - Show current-project conversations and unclassified old history together in `/resume`, including the visibly marked currently open conversation. Provide an explicit action to assign old conversations to the current project, including assigning the active conversation in place. Preserve history and existing session ownership; reject assignment while another client owns the conversation.
  
  Clarify history groups with counts and separators, align metadata in responsive columns, distinguish the open conversation from the cursor selection, and combine navigation hints into one action bar.

### Patch Changes

- Updated dependencies [[`03dd2a3`](https://github.com/steveoon/roll-agent/commit/03dd2a3b907603a4b45f3f95402c75b088a88ed7)]:
  - @roll-agent/runtime@1.7.0

## 1.6.1

### Patch Changes

- [#315](https://github.com/steveoon/roll-agent/pull/315) [`2a0da7d`](https://github.com/steveoon/roll-agent/commit/2a0da7da49feb16a0b2b708f6074d8249a435087) Thanks [@steveoon](https://github.com/steveoon)! - Restore automatic history upgrades during normal writable startup. Roll Chat, Runtime service and scheduled execution back up and verify known older libraries before migrating, without requiring a separate command or scheduler service uninstall. Idle schedulers keep running; live or unverifiable session claims still block migration.
  
  Successful upgrades report the verified backup path on stderr without changing JSON/stdio output. Read-only operations never migrate. Older clients that do not support the new schema must be upgraded before reopening the shared library.
- Updated dependencies [[`b6d8afe`](https://github.com/steveoon/roll-agent/commit/b6d8afe6896a42c859e09f91eb08b9e86be6ccf7)]:
  - @roll-agent/runtime@1.6.0

## 1.6.0

### Minor Changes

- [#313](https://github.com/steveoon/roll-agent/pull/313) [`1284751`](https://github.com/steveoon/roll-agent/commit/128475161e87afd66238c1f795d8866ad344c146) Thanks [@steveoon](https://github.com/steveoon)! - Make terminal chat history project-scoped: `roll chat --last`, `--list` and `/resume` select the current Git worktree or non-Git directory; explicit all-projects browsing includes unclassified legacy history. Add read-only history views and occupancy labels without taking over another client's session.
  
  Normal chat accepts explicit configuration sources/resource workspaces, binds new scheduled tasks to the selected source, and supports `/status` and `/reload` in both terminal interfaces. Onboarding reads and writes the selected source, and an unbound default-config session reports reload unavailable while remaining usable. A shared Runtime controller waits for admitted turns and maintenance to settle, blocks admission while updates are pending or failed, preserves active state on failure, and validates ChatGPT model capabilities before application.

- [#313](https://github.com/steveoon/roll-agent/pull/313) [`84d80f9`](https://github.com/steveoon/roll-agent/commit/84d80f9d8c2a245915cabc7bba13e0256a21ac22) Thanks [@steveoon](https://github.com/steveoon)! - Persist optional workspace attribution in conversation history schema 12 and expose project filtering and advisory occupancy through the optional Protocol 1.6 `thread.browse` method and Node `browseThreads()` helper. Existing thread summaries and list payloads remain unchanged. Read-only inspection does not acquire ownership, migrate history or reap claims; writable sessions still require atomic ownership.
  
  Existing libraries require the existing explicit, verified-backup migration. Upgrade every CLI and Desktop bundled Runtime sharing the library before migration: schema-11 clients cannot open schema 12. Legacy conversations remain unclassified.

- [#313](https://github.com/steveoon/roll-agent/pull/313) [`d6b1a23`](https://github.com/steveoon/roll-agent/commit/d6b1a23a7f16019ef81b48be29f81de275bce9b2) Thanks [@steveoon](https://github.com/steveoon)! - Expose optional Protocol 1.6 model catalog and per-conversation get/set APIs through client-node. Selections are process-local, isolated from other conversations including MCP Sampling, and discarded on detach or restart. Clients decide whether to save and explicitly restore a choice. Selection does not modify configuration or history metadata and adds no database migration; CLI model selection and scheduler engine behavior remain unchanged.
  
  Reject model mutations for detached conversations without reopening or reacquiring them. Coordinate model preparation with opening, configuration reload and shutdown, report default-model application failures accurately, and build new sessions exclusively from the current model parameters.

### Patch Changes

- Updated dependencies [[`1284751`](https://github.com/steveoon/roll-agent/commit/128475161e87afd66238c1f795d8866ad344c146), [`84d80f9`](https://github.com/steveoon/roll-agent/commit/84d80f9d8c2a245915cabc7bba13e0256a21ac22), [`d6b1a23`](https://github.com/steveoon/roll-agent/commit/d6b1a23a7f16019ef81b48be29f81de275bce9b2)]:
  - @roll-agent/runtime@1.5.0
  - @roll-agent/protocol@0.13.0
  - @roll-agent/client-node@0.9.0
  - @roll-agent/companion@1.0.3
  - @roll-agent/relay-protocol@0.5.4

## 1.5.0

### Minor Changes

- [#311](https://github.com/steveoon/roll-agent/pull/311) [`f68ffa7`](https://github.com/steveoon/roll-agent/commit/f68ffa7db015305127346161de9dd33ed4dd8b56) Thanks [@steveoon](https://github.com/steveoon)! - Add optional model configuration reload to the local Runtime protocol. A client can apply model and provider changes from the Runtime's bound configuration without reopening conversations. Active turns finish on their original model. The Runtime applies the latest configuration after those turns settle and exposes the application status to clients.

### Patch Changes

- Updated dependencies [[`f68ffa7`](https://github.com/steveoon/roll-agent/commit/f68ffa7db015305127346161de9dd33ed4dd8b56)]:
  - @roll-agent/runtime@1.4.0
  - @roll-agent/protocol@0.12.0
  - @roll-agent/client-node@0.8.0
  - @roll-agent/companion@1.0.2
  - @roll-agent/relay-protocol@0.5.3

## 1.4.0

### Minor Changes

- [#309](https://github.com/steveoon/roll-agent/pull/309) [`b70e3aa`](https://github.com/steveoon/roll-agent/commit/b70e3aac6bda61b9f7055da960f211911c170fd1) Thanks [@steveoon](https://github.com/steveoon)! - Let Runtime hosts select an explicit configuration source and resource workspace independently of the task working directory. Reject missing or empty explicit sources, preserve ordinary CLI discovery, and keep history, Agent, skill and browser resources bound to the chosen workspace.
  
  Persist an optional opaque host context with scheduled tasks so create/list/extend, CLI/UI reauthorization and daemon execution keep the chosen source across restarts. Configuration and authority changes during confirmation are rejected; missing or corrupt sources fail without cwd fallback. Existing unbound jobs retain their original behavior. Scheduler schema 10 migrates existing rows and fences older writers; restart older scheduler daemons. Chat history schema and Runtime Protocol are unchanged.
  
  Serialize first session-library initialization with writable preflight so concurrent hosts do not mistake a freshly created v0 database for legacy history. Existing old libraries still require explicit backed-up migration.

### Patch Changes

- Updated dependencies [[`b70e3aa`](https://github.com/steveoon/roll-agent/commit/b70e3aac6bda61b9f7055da960f211911c170fd1)]:
  - @roll-agent/runtime@1.3.0

## 1.3.0

### Minor Changes

- [#307](https://github.com/steveoon/roll-agent/pull/307) [`74fe470`](https://github.com/steveoon/roll-agent/commit/74fe47006c4904759faa5ae891c59d9668581eb3) Thanks [@steveoon](https://github.com/steveoon)! - Coordinate writable sessions across Roll CLI and Runtime hosts using process-identity-verified SQLite sidecar claims. Keep ownership during idle input, fence metadata, transcript, tool ledger, compaction, event and attachment writes, and settle execution plus terminal projection before releasing a session. Conflicts use existing THREAD_BUSY details with guidance to choose one client.
  
  Expose read-only schema preflight and explicitly confirmed, exclusively gated history migration with a verified SQLite backup. Preserve primary history schema 11; old clients remain unverified and must be used sequentially. Reject writable hardlink aliases with ambiguous SQLite journal identity. Stop deleting other attachment instances solely because their directories are old.
  
  Coordinated hosts prune retained tool evidence and Runtime events only for the thread they own when opening or writing it. Cold unopened threads are physically pruned lazily; unrelated startup and read-only replay never prune another owner’s history. Expired event replay requires a snapshot instead of silently skipping events.

### Patch Changes

- [#307](https://github.com/steveoon/roll-agent/pull/307) [`74fe470`](https://github.com/steveoon/roll-agent/commit/74fe47006c4904759faa5ae891c59d9668581eb3) Thanks [@steveoon](https://github.com/steveoon)! - Let the stdio Runtime exit naturally after releasing sessions, agent connections and the thread store. This avoids a Windows private Node crash when forcing process exit after HTTP provider requests, while preserving signal exit codes and client shutdown escalation.

- [#307](https://github.com/steveoon/roll-agent/pull/307) [`74fe470`](https://github.com/steveoon/roll-agent/commit/74fe47006c4904759faa5ae891c59d9668581eb3) Thanks [@steveoon](https://github.com/steveoon)! - Provide `roll runtime migrate` to explicitly confirm, back up and upgrade an older session library without configuring an LLM. Old-schema CLI errors now point to this recovery command; active claims and unsupported future schemas remain protected.
  
  Release a thread deletion's temporary claim and closing state when database deletion fails after session cleanup has completed. Preserve fail-closed ownership when cleanup itself fails, and allow retry or another client to reopen surviving history after a recoverable write failure.
- Updated dependencies [[`74fe470`](https://github.com/steveoon/roll-agent/commit/74fe47006c4904759faa5ae891c59d9668581eb3), [`74fe470`](https://github.com/steveoon/roll-agent/commit/74fe47006c4904759faa5ae891c59d9668581eb3), [`74fe470`](https://github.com/steveoon/roll-agent/commit/74fe47006c4904759faa5ae891c59d9668581eb3)]:
  - @roll-agent/runtime@1.2.0

## 1.2.0

### Minor Changes

- [#304](https://github.com/steveoon/roll-agent/pull/304) [`a88b359`](https://github.com/steveoon/roll-agent/commit/a88b359523475d223514e913b7c2f43562eee1e0) Thanks [@steveoon](https://github.com/steveoon)! - 本地 Runtime 客户端可以实时展示 OpenAI Responses、Claude Messages、Gemini Generate Content 和 Grok 4.7 Responses 的公开推理摘要。连接 Relay 时，远端客户端也可收到公开摘要。DeepSeek 和 Qwen 的思考文本只交付给轮次开始时已订阅的本地连接。显示内容被截断时，客户端会收到省略提示。旧版 session 接口不再透出思考正文或 SDK 续轮选项。模型响应格式错误时，事件日志只保存错误类别。
  
  Grok 4.5、4.6 和 4.7 不支持关闭思考。配置 `runtime.thinking-level: off` 时，Core 会在请求前提示使用 `low` 或更高档位。

### Patch Changes

- Updated dependencies [[`a88b359`](https://github.com/steveoon/roll-agent/commit/a88b359523475d223514e913b7c2f43562eee1e0)]:
  - @roll-agent/protocol@0.11.0
  - @roll-agent/runtime@1.1.0
  - @roll-agent/relay-protocol@0.5.2
  - @roll-agent/client-node@0.7.2
  - @roll-agent/companion@1.0.1

## 1.1.2

### Patch Changes

- [#300](https://github.com/steveoon/roll-agent/pull/300) [`99200c9`](https://github.com/steveoon/roll-agent/commit/99200c989b584e7bd21a3ec63636140d2c66009f) Thanks [@steveoon](https://github.com/steveoon)! - 将 roll chat 的 skill 名称约束为当前完整目录的枚举，并启用严格工具调用。模型请求前刷新目录，目录变化时同步更新工具 schema 与 Skills 描述，工具调用复用本次请求的目录快照。
  
  改进未知 skill 名称的错误反馈，包括模型未遵循枚举时的前置校验错误：明确指出错误字段和精确匹配要求，并返回按标准化名称编辑距离排序的完整可用名称列表，同分保持目录顺序。错误名称仍需由模型修正后重新调用，不自动选择或加载相似 skill。
- Updated dependencies [[`99200c9`](https://github.com/steveoon/roll-agent/commit/99200c989b584e7bd21a3ec63636140d2c66009f)]:
  - @roll-agent/runtime@1.0.2

## 1.1.1

### Patch Changes

- [#297](https://github.com/steveoon/roll-agent/pull/297) [`00d01f9`](https://github.com/steveoon/roll-agent/commit/00d01f9f78c919423747587158f1e93f15423e5e) Thanks [@steveoon](https://github.com/steveoon)! - 区分上下文压缩超时、调用失败与未产生缩减。自动和手动压缩超时会显示实际等待上限、保留原上下文的说明及调整建议；普通模式也能看到失败提示，不再把摘要失败误报为保留策略或安全检查限制。
- Updated dependencies [[`00d01f9`](https://github.com/steveoon/roll-agent/commit/00d01f9f78c919423747587158f1e93f15423e5e)]:
  - @roll-agent/runtime@1.0.1

## 1.1.0

### Minor Changes

- [#295](https://github.com/steveoon/roll-agent/pull/295) [`3626d5f`](https://github.com/steveoon/roll-agent/commit/3626d5f88b3372501c8636965f1c42f8215d3b88) Thanks [@steveoon](https://github.com/steveoon)! - 为 ChatGPT 订阅模型新增默认关闭的 Fast 模式，可通过 `runtime.fast-mode`、配置台、`roll chat --fast/--no-fast` 和会话内 `/fast on|off` 控制。根据账号模型目录校验能力，为聊天、Sampling 和压缩发送 priority 请求；切换推理强度及重连保留 Fast 偏好，其他提供商不受影响。Fast 可能增加订阅额度消耗，实际加速由服务端决定；界面标记仅表示请求偏好，不确认服务端加速或计费档位。开启时输入框显示紫色边框和闪电标记，不支持 Unicode 的终端降级为 ASCII 标记；模型切换等成功提示使用低强调样式。
  
  全屏聊天支持 Ctrl+G 快捷切换并保留草稿，仅在当前使用 ChatGPT 订阅模型时显示提示并响应按键；快捷键被终端拦截时仍可使用 `/fast`。快捷键与 `/fast` 共用切换状态，快速连续切换以最后一次选择为准，迟到的连接结果不会重新开启 Fast；异步模型切换在提交时重新应用最新 Fast 偏好，保持界面、聊天、Sampling 和压缩参数一致。目录支持的非标准模型 slug 也会在最终请求中保留 priority 参数。重复设置相同 Fast 状态在完成能力校验后不再重切模型，避免无谓重置上下文预算校准，同时保留后续操作取消待完成切换的行为。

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

- [#293](https://github.com/steveoon/roll-agent/pull/293) [`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486) Thanks [@steveoon](https://github.com/steveoon)! - Update AI SDK to 7.0.146 and refresh the OpenAI, Anthropic, Google, DeepSeek,
  Alibaba, and xAI providers. Core and Runtime use provider types 4.0.31. The xAI
  upgrade retains Roll's existing Responses API integration; configuration keys
  and model selection remain unchanged.
  
  Pin OpenAI to 4.0.59: newer versions filter reasoning efforts using a fixed model
  list, which would silently drop `none` even when the ChatGPT model catalog
  advertises it. Preserve catalog-driven thinking settings without changing the
  subscription transport.
  
  Preserve same-turn ChatGPT recovery when the SDK wraps an interrupted response
  body in a successful-HTTP-status error. Recovery still requires typed transport
  evidence; parser, authorization, and quota failures remain terminal.
  
  Update the shared AI SDK HTTP dependency, undici, to 7.30.1 to include its
  security fixes. All selected versions satisfy the existing seven-day release
  cooldown.

- [#293](https://github.com/steveoon/roll-agent/pull/293) [`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486) Thanks [@steveoon](https://github.com/steveoon)! - 修复 Anthropic 严格工具模式拒绝定时任务 schema 中的数组数量、字符串长度和数值范围等约束，导致普通聊天请求失败的问题。仅在发送严格工具定义时将不支持的值约束移到字段描述，保留类型、必填字段和判别分支；Runtime 继续使用原始 schema 完整校验参数，其他 provider 不受影响。

- [#293](https://github.com/steveoon/roll-agent/pull/293) [`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486) Thanks [@steveoon](https://github.com/steveoon)! - 开启 Anthropic 自适应推理时显式请求可展示的推理摘要，修复 Sonnet 5.5、Opus 5.5 等默认省略推理文本的模型在聊天中不显示推理进度的问题。聊天初始化、模型切换与推理等级调整统一使用该配置，保留既有推理强度和界面折叠设置。

- [#293](https://github.com/steveoon/roll-agent/pull/293) [`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486) Thanks [@steveoon](https://github.com/steveoon)! - Update the resolved body-parser dependency to 2.4.0 to fix GHSA-27r3-jxmh-p828, a denial-of-service vulnerability in compressed HTTP request parsing.

- [#293](https://github.com/steveoon/roll-agent/pull/293) [`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486) Thanks [@steveoon](https://github.com/steveoon)! - ChatGPT 授权服务配置请求失败时显示 HTTP 状态码，并提示检查 Roll 进程的网络/代理设置。

- [#293](https://github.com/steveoon/roll-agent/pull/293) [`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486) Thanks [@steveoon](https://github.com/steveoon)! - Make Runtime independently consumable by removing its reverse dependency on Core. `ConversationEngine` now requires execution-only `RuntimeSettings`, an injected model and its provider/model identity; dynamic Agent integration uses an `AgentHost` instead of Core registries and MCP managers. Static tool sources remain caller-owned. Skills, tool validation and host contracts are available through dedicated leaf exports.
  
  Core assembles the existing chat, Runtime service, Companion and scheduler entry points through the new host boundary, preserving CLI configuration, approval, recovery, persistence and wire behavior. Direct Runtime TypeScript consumers must migrate their engine construction and model-switch integration to the new contracts.
- Updated dependencies [[`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486), [`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486), [`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486), [`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486), [`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486), [`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486)]:
  - @roll-agent/runtime@1.0.0
  - @roll-agent/protocol@0.10.0
  - @roll-agent/relay-protocol@0.5.1
  - @roll-agent/companion@1.0.0
  - @roll-agent/client-node@0.7.1

## 0.44.0

### Minor Changes

- [#291](https://github.com/steveoon/roll-agent/pull/291) [`dd747a8`](https://github.com/steveoon/roll-agent/commit/dd747a84fe68f6e9b5ca8846e1316e575097d27b) Thanks [@steveoon](https://github.com/steveoon)! - 为交互式 ChatGPT 会话增加同一轮内的有界断网恢复：默认最多恢复五次，依次等待 1、2、4、8、16 秒，保留原输入、截止时间、步数与已完成的工具结果，只重新生成未完成的模型步骤。恢复期间显示低调的“恢复连接中”，丢弃失败步骤的临时文本与推理，不重复添加用户消息或重启后台命令。
  
  Runtime 通过显式可选策略启用恢复；存储失败、权限/额度/协议错误、用户拒绝、取消以及结果未结算的工具均不自动重试。重新生成的工具调用仍需校验和审批，非交互入口、其它 provider 和公开 Runtime 协议维持原行为。

### Patch Changes

- [#291](https://github.com/steveoon/roll-agent/pull/291) [`dd747a8`](https://github.com/steveoon/roll-agent/commit/dd747a84fe68f6e9b5ca8846e1316e575097d27b) Thanks [@steveoon](https://github.com/steveoon)! - 修复 ChatGPT 工具参数生成途中 EOF 未进入同轮恢复的问题；收到完成事件后的不完整工具调用仍作为协议错误终止，不放宽审批和副作用结算边界。
  
  按结构化错误码区分额度、授权、模型、推理强度与网络问题，提供脱敏后的处理指引，不再把额度或模型错误缓存成连接故障。
  
  本轮 token 用量跨网络恢复及上下文维护续跑累计，保留会话用量逐段结算和最近一次请求上下文占用的原有口径。

- [#291](https://github.com/steveoon/roll-agent/pull/291) [`dd747a8`](https://github.com/steveoon/roll-agent/commit/dd747a84fe68f6e9b5ca8846e1316e575097d27b) Thanks [@steveoon](https://github.com/steveoon)! - 修复 ChatGPT 网络恢复因工具结算或持久化失败而停止后，连接状态错误回到未连接的问题；保留已确认的连接故障，恢复成功或用户取消时正常清理。
  
  工具取消结果写入账本后同步通知界面，保留“未执行”或“结果待确认”的记录；修复基础 REPL 报错后工具仍转圈的问题，避免中断后丢失工具状态。

- [#291](https://github.com/steveoon/roll-agent/pull/291) [`dd747a8`](https://github.com/steveoon/roll-agent/commit/dd747a84fe68f6e9b5ca8846e1316e575097d27b) Thanks [@steveoon](https://github.com/steveoon)! - 将配置台 ChatGPT 登录按钮改为中文，统一订阅设置的界面语言。

- [#291](https://github.com/steveoon/roll-agent/pull/291) [`dd747a8`](https://github.com/steveoon/roll-agent/commit/dd747a84fe68f6e9b5ca8846e1316e575097d27b) Thanks [@steveoon](https://github.com/steveoon)! - 更新 MCP SDK 至 1.32.0，并更新配置台开发依赖 Vite 与 launch-editor，以通过高危依赖审计。MCP HTTP 连接现在默认只跟随同源重定向；使用跨源跳转的服务请直接配置最终 MCP 地址。

- [#291](https://github.com/steveoon/roll-agent/pull/291) [`dd747a8`](https://github.com/steveoon/roll-agent/commit/dd747a84fe68f6e9b5ca8846e1316e575097d27b) Thanks [@steveoon](https://github.com/steveoon)! - 将终端 ChatGPT 连接状态改为模型旁的低调实时标记，不再将准备、连接和成功状态追加为黄色历史警告。仅连接失败时展示可恢复的提示，重连或恢复后自动撤下；基础终端模式同步减少正常播报和重复报错，保留草稿及不自动重放消息的行为。
- Updated dependencies [[`dd747a8`](https://github.com/steveoon/roll-agent/commit/dd747a84fe68f6e9b5ca8846e1316e575097d27b), [`dd747a8`](https://github.com/steveoon/roll-agent/commit/dd747a84fe68f6e9b5ca8846e1316e575097d27b), [`dd747a8`](https://github.com/steveoon/roll-agent/commit/dd747a84fe68f6e9b5ca8846e1316e575097d27b), [`dd747a8`](https://github.com/steveoon/roll-agent/commit/dd747a84fe68f6e9b5ca8846e1316e575097d27b)]:
  - @roll-agent/runtime@0.27.0

## 0.43.0

### Minor Changes

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - Expose account-supported ChatGPT subscription xhigh/max reasoning efforts through runtime configuration, chat commands and model-aware configuration controls. Preserve existing API four-level mappings, reject unsupported efforts before inference, and require an explicit effort selection when switching to an incompatible model.

### Patch Changes

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - Restore chat display history from the persistent transcript after compaction. Load older records when scrolling up, preserve the reading position and tool outcomes across pages, and keep displayed history separate from model context.

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - Keep interactive ChatGPT chat available during network and authorization failures. Preserve local history and input, recover credentials and the account model catalog in the background or on send, and add `/reconnect` without restarting chat. Retry transient read failures with bounded timeouts while avoiding automatic replay of rotating token exchanges or uncertain inference requests.
  
  Finish saving dispatched token rotations independently of chat cancellation, cancel account-lock waits promptly, synchronize recovered context limits before turns, and retain connection recovery across model switches.

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - 修复 ChatGPT 基础聊天模式未配置模型时无法继续的问题：进入聊天前完成选模，非交互入口明确提示提供模型，保留已配置模型的离线启动能力。
  
  修复配置台推理档位校验：环境变量与模型资料未解析时保留待验证状态；预览和保存按实际生效的 provider、model、默认及继承档位校验，保留原始环境变量引用。

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - Add experimental ChatGPT subscription sign-in for roll chat and scheduled tasks, with shared CLI/configuration UI account management, dynamic subscription models, streaming Responses, local tools, Sampling and compaction. Map reasoning controls to supported subscription parameters and load subscription model choices on demand. Keep API-key routing available.
  
  ChatGPT subscriptions are not yet supported by Runtime service, Companion or the legacy `roll chat --server` entry point. Saving ChatGPT as the shared `runtime.provider` / `runtime.model` default also affects those entry points on their next startup; use an API-key provider in their configuration. The configuration UI explains this limitation before saving subscription defaults.

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - Simplify context compaction to one bounded task summary plus recent original messages, with optional chunked transcript lookup for older details. Keep finalized request budgets, accepted-input persistence, settled-tool accounting and atomic checkpoint commits. Failed or non-shrinking summaries retain history; remove semantic coverage scheduling, archive fallback and the context recovery gate.
  
  Write V3 summary checkpoints while preserving legacy session data and protocol events. Reopen V1/V2 sessions with their existing bounded reminders and use the normal summary path for their first V3 compaction. Read old checkpoints, ledgers and recovery notes through paginated transcript lookup; archive only removed legacy summary fragments missing from the transcript. Retention gaps affect the requested historical read without blocking the chat. Keep explicit truncate configuration compatible and preserve existing tool approval behavior.
  
  Upgrade the thread database schema to v11. Older Roll versions cannot open the upgraded database; back it up before upgrading and restore that pre-upgrade backup when downgrading Roll.
  
  Include retained user instructions as budgeted summary context, so compaction within a long turn can see the current request and authorization. Give recent original user messages precedence over conflicting historical summaries.

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - Correct compatible request token overestimates without reusing calibration across changed opaque payloads. Recheck finalized requests after settled tool work, update CLI context usage after each completed model step, and include numeric budget details when dispatch remains blocked.

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - Retain Runtime Protocol 1.6 recovery snapshot and durable event compatibility, with bounded projections for older clients and Node Client. New summary-based sessions report no active recovery gate; older persisted recovery events remain readable without restoring mandatory readback behavior.

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - Bind edit_file and write_file approvals to each call's original file version, preventing stale previews from authorizing writes after another call changes the file. Preserve the existing edit matching and all-or-fail planning behavior.
  
  Replace the handwritten diff implementation with bounded jsdiff rendering and retain complete approval review snapshots. Add CLI review navigation and the Runtime 1.6 approval.preview pagination method; render explicit before/after text when line diff generation exceeds its budget.
  
  Reuse the approved display snapshot after a successful write and calculate CLI review pages only when opened. Distinguish truncated previews from complete changes and preserve missing-final-newline markers in the full-text fallback.
  
  For third-party Runtime UIs, complete review is an optional local Runtime 1.6 integration: check the negotiated version and `preview.fullDiffAvailable`, then follow `nextOffset` to read the stable, redacted snapshot while the approval remains pending. Existing approval control flows for older negotiated versions remain unchanged. This method does not extend the Relay remote-access allowlist; remote Web clients do not gain full file-diff review through this release.
  
  File-tool operation displays carry `{ text, diff }` rather than only a string. Render `truncated` previews as incomplete, and treat `coarse: true` as a full-text comparison whose counts describe the whole before/after files rather than precise added/removed lines.

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - Preserve bounded legacy context recovery event transport through opt-in Relay Wire 1.3. New summary-based sessions have no active recovery gate. Companion continues to use Wire 1.2 by default, and the browser Relay Client continues to advertise Wire 1.2 and 1.1 by default. Enable Wire 1.3 explicitly only after the Relay service, Companion and browser client all support it; upgrading Roll alone does not enable Wire 1.3.
  
  Keep remote App-result queries and capability reporting available when Companion negotiates Runtime 1.6, with the existing producer and host permission checks. Runtime Protocol and Relay Wire versions remain independent: the updated Companion projects Runtime 1.6 data to the existing Wire 1.2 contract without requiring a Relay 1.3 rollout.
  
  Upgrade and restart the official Companion together with its bundled Runtime. The official host requires the bundled Runtime to negotiate its matching protocol version; mixing releases is not supported, even though ordinary Runtime clients retain older-version negotiation.

- [#288](https://github.com/steveoon/roll-agent/pull/288) [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a) Thanks [@steveoon](https://github.com/steveoon)! - Expose body-free, ephemeral tool-argument generation activity from the model stream and show it in normal chat status. Track concurrent calls independently, coalesce UI metadata updates, and clear generation state at terminal boundaries without approving or executing incomplete calls. Runtime wire events and durable history remain unchanged.
- Updated dependencies [[`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a), [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a), [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a), [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a), [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a), [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a), [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a), [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a), [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a), [`e029235`](https://github.com/steveoon/roll-agent/commit/e029235d500347477bf9214310106cf1ab7c0c5a)]:
  - @roll-agent/runtime@0.26.0
  - @roll-agent/protocol@0.9.0
  - @roll-agent/client-node@0.7.0
  - @roll-agent/relay-protocol@0.5.0
  - @roll-agent/companion@0.6.0

## 0.42.4

### Patch Changes

- [#286](https://github.com/steveoon/roll-agent/pull/286) [`3982a66`](https://github.com/steveoon/roll-agent/commit/3982a66e2170a7ba5301ddf0e0432ca0de1242e3) Thanks [@steveoon](https://github.com/steveoon)! - 修复脚本安装的 Roll 在慢速网络下升级时，发行包下载被 npm 安装的 120 秒超时提前中断的问题。独立发行包下载默认允许 15 分钟，并可通过 `install.distribution-download-timeout-ms` 单独调整。升级增加下载量、百分比、速度、预计剩余时间及校验、解压、启动验证提示；超时和连接失败说明已下载大小、耗时及重试建议，网络错误保留底层原因，失败仍清理临时文件并保留当前版本。
- Updated dependencies []:
  - @roll-agent/runtime@0.25.2

## 0.42.3

### Patch Changes

- [#284](https://github.com/steveoon/roll-agent/pull/284) [`f42243a`](https://github.com/steveoon/roll-agent/commit/f42243af70f24311a1e2bcf7da46639b0f160464) Thanks [@steveoon](https://github.com/steveoon)! - Simplify browser task operation settings to two plainly named model choices, removing the duplicate default option and showing friendly names in the effective-value summary. Keep restoring defaults available as a separate action.

- [#284](https://github.com/steveoon/roll-agent/pull/284) [`f42243a`](https://github.com/steveoon/roll-agent/commit/f42243af70f24311a1e2bcf7da46639b0f160464) Thanks [@steveoon](https://github.com/steveoon)! - 将复制对话的安装尾注更新为 macOS/Linux 与 Windows 的官方安装脚本命令，替换原 npm 全局安装提示。
- Updated dependencies []:
  - @roll-agent/runtime@0.25.2

## 0.42.2

### Patch Changes

- Updated dependencies [[`94ce2a9`](https://github.com/steveoon/roll-agent/commit/94ce2a9c85ffc25f21d7ca0521087d99a2dc444b)]:
  - @roll-agent/runtime@0.25.2

## 0.42.1

### Patch Changes

- [#279](https://github.com/steveoon/roll-agent/pull/279) [`aa981de`](https://github.com/steveoon/roll-agent/commit/aa981de6072873ef7ac8bc85c9be47f8e13cba0b) Thanks [@steveoon](https://github.com/steveoon)! - Fix context compaction stalling when an earlier long turn exceeds the semantic evidence batch. Compact completed steps within the evidence boundary while preserving later turns, tool pairs, and durable checkpoints. Apply the context budget to manual compaction and report attempts that do not reduce context without claiming compression is unnecessary.

- [#280](https://github.com/steveoon/roll-agent/pull/280) [`1f7fcab`](https://github.com/steveoon/roll-agent/commit/1f7fcaba153c5be60519d8d1afb0b08c5606bf88) Thanks [@steveoon](https://github.com/steveoon)! - Update MCP SDK and affected transitive dependencies to address published OAuth credential disclosure, URI parsing, proxy trust, and HTTP client security advisories.
- Updated dependencies [[`aa981de`](https://github.com/steveoon/roll-agent/commit/aa981de6072873ef7ac8bc85c9be47f8e13cba0b), [`1f7fcab`](https://github.com/steveoon/roll-agent/commit/1f7fcaba153c5be60519d8d1afb0b08c5606bf88)]:
  - @roll-agent/runtime@0.25.1
  - @roll-agent/protocol@0.8.1
  - @roll-agent/relay-protocol@0.4.2
  - @roll-agent/client-node@0.6.2
  - @roll-agent/companion@0.5.2

## 0.42.0

### Minor Changes

- [#275](https://github.com/steveoon/roll-agent/pull/275) [`746f61e`](https://github.com/steveoon/roll-agent/commit/746f61e9975e7fbda222010dbb32e55acd47ec25) Thanks [@steveoon](https://github.com/steveoon)! - Add an experimental bounded browser_operate loop with Roll MCP Sampling as its default decision engine. Roll's new `browser.operate.engine: jev` setting explicitly enables the fast TypeSafe Jev mode; configure `TYPESAFE_API_KEY` through `agents.env.browser-use-agent` in roll.config or the UI Agent environment editor. The tool's legacy `engine` input cannot override Roll configuration, and fast mode fails before browser access when the key is missing. Both engines share the same task loop, which selects observed actions, targets and caller-source values without a secondary model for preparation, per-field checking, generation or recovery. The fields strategy retains ordered supplied-value execution.

  Copy full supplied values or bounded verbatim goal spans; return unmatched inputs to Roll for missing facts or prepared content. Open editors before discovering their inputs. Preserve native policy, origin, ref, target-freshness, exact input readback and uncertain-action guards. Stop on stagnation without hidden host fallback.

  Return final observations, source records and choice distributions with verified:false. Roll verifies the whole original goal after interaction and corrects only mismatches; model_done is not certified success. Legacy helper-budget inputs remain accepted but unused; task-mode textCalls is empty and recoveryDecisions is zero.

  Provide generic picker ownership, trigger/option distinctions and provenance-tagged labels to browser decision models. Separate query, display and committed values, preserve explicit expanded state during asynchronous loading, and describe actions by their field relationship. Menu text matches no longer imply completed fields; ambiguous ownership and backing values remain unknown.

  Bound model-facing request previews while preserving all action IDs and full execution text. Deduplicate repeated descriptions and input tables. Evaluate whole-goal completion in the same primary request, distinguishing unresolved requirements from open panels, and preserve verbatim user goals/text through Roll preparation. Surface recognized token-limit errors without exposing upstream bodies.

### Patch Changes

- [#275](https://github.com/steveoon/roll-agent/pull/275) [`746f61e`](https://github.com/steveoon/roll-agent/commit/746f61e9975e7fbda222010dbb32e55acd47ec25) Thanks [@steveoon](https://github.com/steveoon)! - Honor explicit, bounded MCP tool metadata `roll/executionTimeoutMs` in Runtime, `roll run`, and `roll ask`, while preserving Runtime's turn cancellation signal. Tools without a valid declaration keep the existing MCP timeout. This allows agent-local browser loops to complete without being interrupted by the default per-request deadline.

- [#275](https://github.com/steveoon/roll-agent/pull/275) [`bfbbe77`](https://github.com/steveoon/roll-agent/commit/bfbbe77e0265b0fd841da85205525d8e875fb026) Thanks [@steveoon](https://github.com/steveoon)! - 完善 Companion 后台运行环境诊断与配置引导。按实际服务环境和绑定 Workspace 定位未解析变量、不可读的后备文件及配置问题，区分启动阻断与其他能力提醒，并在管理页面、status 和 doctor 中展示安全的处理建议。

  保留原有环境变量解析优先级以及旧版 Companion status/stop 协议；未运行服务的检查明确标注为估算，Runtime 离线不再因基础检查通过而被误报为就绪。

  选中模型服务的地址等配置引用未解析时同样报告启动阻断。诊断执行或请求失败时继续提供后台真实状态，启动错误保留受控的系统错误码和协议错误类别，不回显原始错误内容。

  Node Client 在确认子进程创建成功后才发送初始化请求，保留进程创建失败的系统错误码，避免启动失败时产生未处理的请求拒绝。

- [#278](https://github.com/steveoon/roll-agent/pull/278) [`39d4f69`](https://github.com/steveoon/roll-agent/commit/39d4f6990883feaf16855e3f55380547e9642867) Thanks [@steveoon](https://github.com/steveoon)! - Read Windows process creation times without loading PowerShell management cmdlets, avoiding ARM64 timeouts that blocked Agent lifecycle locks and installation or upgrade checks. Reserve time for a trusted fallback when the first PowerShell candidate stalls, while preserving the overall deadline, process identity tokens, trusted executable paths, and fail-closed verification.

  Query Windows Companion and scheduler task state without depending on PowerShell utility cmdlets, preventing the same class of stall during post-upgrade service inspection.

- Updated dependencies [[`746f61e`](https://github.com/steveoon/roll-agent/commit/746f61e9975e7fbda222010dbb32e55acd47ec25), [`ff9bebf`](https://github.com/steveoon/roll-agent/commit/ff9bebf35cdd08c1daac419a1de694a34d5a432d), [`bfbbe77`](https://github.com/steveoon/roll-agent/commit/bfbbe77e0265b0fd841da85205525d8e875fb026), [`9d3f6d9`](https://github.com/steveoon/roll-agent/commit/9d3f6d98d7ea1c7e091cfc6b908e2cd4e3e55623)]:
  - @roll-agent/runtime@0.25.0
  - @roll-agent/protocol@0.8.0
  - @roll-agent/client-node@0.6.1
  - @roll-agent/companion@0.5.1
  - @roll-agent/relay-protocol@0.4.1

## 0.41.0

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
  - @roll-agent/runtime@0.24.0
  - @roll-agent/protocol@0.7.0
  - @roll-agent/client-node@0.6.0
  - @roll-agent/companion@0.5.0
  - @roll-agent/relay-protocol@0.4.0

## 0.40.1

### Patch Changes

- [#271](https://github.com/steveoon/roll-agent/pull/271) [`58259fa`](https://github.com/steveoon/roll-agent/commit/58259fa6f5eeb8b15cb2a00d3ac9204da7a84c5a) Thanks [@steveoon](https://github.com/steveoon)! - Upgrade the DeepSeek provider to preserve reasoning history for `deepseek-flash` in multi-turn tool calls. Adapt strict tool generation hints to DeepSeek standard endpoints while retaining local schema validation and explicit beta strict mode, and recognize the model's 1M context window when no catalog entry is available.

- Updated dependencies [[`58259fa`](https://github.com/steveoon/roll-agent/commit/58259fa6f5eeb8b15cb2a00d3ac9204da7a84c5a)]:
  - @roll-agent/runtime@0.23.1

## 0.40.0

### Minor Changes

- [#268](https://github.com/steveoon/roll-agent/pull/268) [`f05c994`](https://github.com/steveoon/roll-agent/commit/f05c994089ef06d4fc67352606af2160915482fe) Thanks [@steveoon](https://github.com/steveoon)! - 支持指定未来开始时间的间隔任务，以及每天/每周的日历任务。默认使用运行 Roll 的机器时区，创建时保存日历时区；CLI 与聊天创建、确认、列表和追加轮数沿用同一规则。保留自动轮数、重试、单例和最多一次补跑语义，明确处理夏令时跳时/重复钟点。调度账本升级至 v9 并保留旧任务与历史，升级后需重启调度服务。

  规范化时区别名，区分创建输入与严格持久化规则。为已打开的旧连接增加写入版本隔离，旧 daemon 在登记／迁移前被识别并要求重启，服务维护只读检查占用。终端确认支持完整参数翻页，配置台按任务时区显示执行时间。

  查询连接优先使用原生 readOnly，并启用 query_only SQL 写保护，兼容 Node 22.6–22.11 的历史、更新和服务维护查询；快照读取显式结束事务，避免旧 Node 延迟关闭连接而残留读锁。list/show/status/runs 不再触发迁移或被旧 daemon 阻断。写入守卫仅在缺失或定义变化时安装，避免重复打开引起 schema 抖动；Windows teardown 复用已持有的 daemon fence，星期名错误直接指出非法输入。

  同步 OpenClaw Roll Core skill 模板中的日历参数、时区、有限轮数和升级诊断说明；明确手动测试会提前产生真实执行，不能替代用户指定的未来开始时间。

  聊天创建工具改用单一 recurrence 分支表达间隔／每天／每周规则，显式 strict Schema 和 nullable 缺省值避免与执行端互斥约束冲突；CLI 和账本格式不变。区分开始时间、重复频率和总轮数，缺少间隔时先澄清，确认展示预计第二轮及实际领取后重算语义。重复相同的无效创建参数时停止自动重试并显示原因。

  修复 Roll UI 定时任务查询误用写连接的问题：旧 daemon 下仍可读取任务、运行历史和状态，写操作继续受版本守卫保护。页面加载失败后停止骨架动画，区分失败与空数据；刷新失败保留并标记旧数据，恢复读取前禁用写操作。补充 UI 管理 HTTP 端到端回归，以及真实两轮自动执行和手动运行不扣额度验证。

### Patch Changes

- Updated dependencies [[`f05c994`](https://github.com/steveoon/roll-agent/commit/f05c994089ef06d4fc67352606af2160915482fe)]:
  - @roll-agent/runtime@0.23.0

## 0.39.1

### Patch Changes

- Updated dependencies [[`1e906e7`](https://github.com/steveoon/roll-agent/commit/1e906e77dd5628fc9aeb0b2b70d059f5d3a23723)]:
  - @roll-agent/runtime@0.22.1

## 0.39.0

### Minor Changes

- [#262](https://github.com/steveoon/roll-agent/pull/262) [`af3fa4f`](https://github.com/steveoon/roll-agent/commit/af3fa4f03b5bc054b9472d3b27ba22dd92412ff8) Thanks [@steveoon](https://github.com/steveoon)! - 支持定时任务自动执行有限轮数：CLI 使用 `--rounds`，聊天可直接指定执行次数。轮数持久化计数，重试和手动运行不额外占用自动额度；最后一轮结算后任务自动结束并保留历史。CLI、聊天历史和配置台展示进度及已结束状态。

  已结束的有限任务可通过 CLI、聊天工具或配置台显式追加轮数，保留计数和历史，按当前配置重新授权并等待一个周期后继续。追加请求持久幂等，重复请求不增加额度。

  配置台使用页面内居中弹窗确认追加额度，支持取消与 Esc，避免原生浏览器确认框的位置差异。

  修复墙钟回拨后追加任务可能撞上历史触发时间、导致调度停滞的问题：跳过已存在的运行时继续推进下次触发时间，不重复执行或扣除轮数。

  账本升级至 v8 并保留既有数据；v7 任务保留上限和已累计轮数，v7 以前的任务继续不限轮数。升级前停止旧调度进程并完成活跃执行清场，再迁移并启动新版服务。

### Patch Changes

- Updated dependencies [[`af3fa4f`](https://github.com/steveoon/roll-agent/commit/af3fa4f03b5bc054b9472d3b27ba22dd92412ff8)]:
  - @roll-agent/runtime@0.22.0

## 0.38.3

### Patch Changes

- Updated dependencies [[`bd256ff`](https://github.com/steveoon/roll-agent/commit/bd256ff241517015aa08636c0159c3d5a20b8076)]:
  - @roll-agent/runtime@0.21.0

## 0.38.2

### Patch Changes

- [#258](https://github.com/steveoon/roll-agent/pull/258) [`b16143a`](https://github.com/steveoon/roll-agent/commit/b16143ae808b610fd6e60d1371e01e194c36a67c) Thanks [@steveoon](https://github.com/steveoon)! - Allow chat to exit cleanly after a managed local HTTP Agent crashes while preserving errors for live or unverifiable servers. Cancel background model catalog refresh on chat exit so pending network activity does not delay returning control to the shell. Stabilize the crashed-Agent lifecycle test by waiting for chat readiness and cover shell input recovery in Windows CI.

- [#257](https://github.com/steveoon/roll-agent/pull/257) [`3881d47`](https://github.com/steveoon/roll-agent/commit/3881d477ed25ec1ff960ebcdf371517c5bda5925) Thanks [@steveoon](https://github.com/steveoon)! - Show download progress and installation stages in the macOS and Linux standalone installer, including piped URL installation. Redirected logs retain concise stage messages without terminal progress updates.

- [#258](https://github.com/steveoon/roll-agent/pull/258) [`a6181e4`](https://github.com/steveoon/roll-agent/commit/a6181e45d47c9a71cc85e52c9e5316dca923c0d0) Thanks [@steveoon](https://github.com/steveoon)! - Update transitive js-yaml dependencies to 3.15.2 and 4.3.2 to fix excessive CPU consumption when merging empty mappings (GHSA-2883-xcg3-v3hh). Both versions satisfy the existing seven-day release age policy, so the old version-specific exceptions are removed.

- Updated dependencies [[`b16143a`](https://github.com/steveoon/roll-agent/commit/b16143ae808b610fd6e60d1371e01e194c36a67c)]:
  - @roll-agent/runtime@0.20.1

## 0.38.1

### Patch Changes

- [#255](https://github.com/steveoon/roll-agent/pull/255) [`1e81814`](https://github.com/steveoon/roll-agent/commit/1e818149ba98d52d76da9fd78c21a1d1f3dd6be9) Thanks [@steveoon](https://github.com/steveoon)! - Fix Windows standalone installation and updates for deeply nested package paths without requiring system long-path policy changes or a preinstalled Node.js. The PowerShell installer bootstraps the bundled Node and a self-contained installation helper; installation and updates share bounded ZIP validation and extraction, including CRC checks and Windows path collision protection.

  Allow existing standalone users to upgrade through the online installer while preserving Agent usage locks, scheduler admission and target-runtime service coordination. Older Windows installations whose updater hits the legacy path limit can use the updated stable installer once, then resume using `roll update`.

- Updated dependencies []:
  - @roll-agent/runtime@0.20.0

## 0.38.0

### Minor Changes

- [#251](https://github.com/steveoon/roll-agent/pull/251) [`f44b772`](https://github.com/steveoon/roll-agent/commit/f44b77211e7939c568398a7dfeb3d8309c972568) Thanks [@steveoon](https://github.com/steveoon)! - Add standalone installations with a private Node/npm execution environment, install.sh/install.ps1 installers, channel-aware updates, and installation diagnostics. Bare node/npm/npx commands and npm lifecycle scripts use the selected execution environment while explicit interpreter paths and other commands retain their existing environment. Background services use pinned absolute launch paths; busy or unverifiable services defer switching versions rather than interrupting active work.

  Preserve npm installations and refuse self-updates when the running installation cannot be matched to npm's target directory. Users of other global package managers can continue to update through their original manager. Standalone installation and update URLs become available after verified platform assets are deployed.

  Clean up interrupted standalone downloads and preflight operations on SIGINT/SIGTERM, and retain lock ownership details for uncatchable termination. Treat unavailable version checks consistently as a skipped self-update for npm and standalone installations, while keeping actual installation failures nonzero. Allow doctor to diagnose damaged installations when global flags precede the command.

  Retry transient Windows sharing errors during version activation within a bounded budget, retaining the active version when activation fails. Avoid redundant file-content hashing after extraction while preserving archive checksums, extracted file-type checks, and immutable-version comparisons.

  Reduce duplicated files in standalone distributions by sharing dependencies resolvable from the same parent directory, while preserving nested versions and distinct pnpm peer contexts.

### Patch Changes

- Updated dependencies []:
  - @roll-agent/runtime@0.20.0

## 0.37.0

### Minor Changes

- [#249](https://github.com/steveoon/roll-agent/pull/249) [`937dc42`](https://github.com/steveoon/roll-agent/commit/937dc423fc47cc5ea5bc69fb0e6382c849695467) Thanks [@steveoon](https://github.com/steveoon)! - `roll chat` 新增 `/model`，在配置里声明的 provider/model 间实时切换
  - 配置新增 `llm.providers.<provider>.models`（可选）；`/model` 列出所有已配置 key 的 provider：默认模型、`models` 列表、以及无列表时的内置默认模型；支持 `/model provider/model` 直达
  - 切换作用于本次 roll chat 进程（含 `/resume` 切到的会话），同步 thinking providerOptions、compaction 结构化输出参数、context window、子 Agent sampling 模型与线程 `model` 字段；任一会话正在生成回复时整体拒绝切换，不会留下半切换状态
  - 切换后可选「同时设为默认 LLM」写回 `roll.config.yaml`：写入 `llm.default-provider` / `llm.default-model`，并清除会覆盖它们的 `runtime.provider` / `runtime.model`，保证下次 `roll chat` 与定时任务真的用上新默认
  - 定时任务与 `roll ask` 等不受影响，始终使用配置默认值
  - runtime 新增 `AgentSession.switchModel()` / `canSwitchModel()`、`ConversationEngine.switchModel()`、`ThreadStore.updateModel()`；core 的 `McpClientManager.setSamplingModel()`
  - 基础 REPL（非全屏）暂不支持 `/model`，会给出提示

- [#249](https://github.com/steveoon/roll-agent/pull/249) [`e196dd4`](https://github.com/steveoon/roll-agent/commit/e196dd44d987084dba2710a729f6943cf0a97e75) Thanks [@steveoon](https://github.com/steveoon)! - 新增 Google Gemini LLM provider（`google`）
  - `llm.default-provider: google` 即可使用 Gemini，API key 走 `llm.providers.google.api-key`（`roll setup` / `roll config init` 默认引用 `GOOGLE_GENERATIVE_AI_API_KEY`），支持 `base-url` 自定义端点；默认模型 `gemini-3.8-flash`
  - thinking-level 映射：Gemini 3 及以上按 `thinkingLevel`（low/medium/high）下发并开启 `includeThoughts` 以在 chat 中显示思考摘要，`off` 退到该模型允许的最低档（3.7+ Flash 与 `gemini-flash-latest` 为 `low`，其余为 `minimal`）；Gemini 2.5 按 `thinkingBudget`（2048/8192/16384）下发，`off` 为 0，`gemini-2.5-pro` 不可关闭思考故退到最低预算 128
  - structured output（`roll ask` 提参、compaction）沿用 AI SDK 统一 `reasoning` 语义；`gemini-2.5-pro` 在 `thinking-level: off` 下会像 OpenAI/xAI 一样直接报错提示改为 low 及以上
  - 依赖新增 `@ai-sdk/google` 4.0.54

- [#249](https://github.com/steveoon/roll-agent/pull/249) [`c1dcf28`](https://github.com/steveoon/roll-agent/commit/c1dcf28584b76879be53e6831f723b14fbe64b3c) Thanks [@steveoon](https://github.com/steveoon)! - 模型 context window 改为按 models.dev 官方目录解析，不再依赖内置子串表
  - runtime 新增 `ModelCatalog` / `resolveModelContextWindow()`：`runtime.context-window` 覆盖 → 目录官方 provider 条目（`limit.input ?? limit.context`，随包内置快照 + `~/.roll-agent/cache/model-catalog.json` 每日后台刷新）→ 内置家族规则；`ConversationEngine.switchModel()` 需要 `provider` 并返回解析结果与来源
  - `/model` 切换提示显示 `ctx` 与来源（模型目录 / 内置规则 / 配置覆盖）；gpt-5.6 系列、gemini-3.8 等新模型不再被识别成 400k
  - 新增 `pnpm catalog:refresh` 重新生成内置快照

- [#249](https://github.com/steveoon/roll-agent/pull/249) [`25561ef`](https://github.com/steveoon/roll-agent/commit/25561efb115c3b3897246f9f3ec0de45650d7750) Thanks [@steveoon](https://github.com/steveoon)! - Separate scheduled execution conversations from ordinary chat history. Add `/schedule` browsing,
  `roll schedule inspect`, and `roll chat --from-run` to inspect execution records and start a separate
  discussion from a committed snapshot using the current workspace configuration. Preserve run-to-thread
  associations across retries, task removal, and ledger retention, and conservatively classify legacy
  conversations with verified ledger links. Runtime conversation lists now exclude scheduled originals,
  which remain readable by ID and reject interactive continuation.

  Make snapshot continuation a prominent, labeled keyboard action that remains visible while scrolling
  and in narrow terminals, with explicit progress and unavailable states.

  Keep chat initialization read-only toward the scheduler and other workspaces. Scheduler-owned
  entrypoints backfill durable references; chat only classifies threads in its own store. Rebuild snapshot
  provenance as model-only system context, preserving genuine user history. Return raw status/mode enums
  from inspection JSON, with null and explicit reason codes when historical state is unavailable.

- [#249](https://github.com/steveoon/roll-agent/pull/249) [`dd0d530`](https://github.com/steveoon/roll-agent/commit/dd0d53078a143f93ea6f53e9126e02ccf4de1713) Thanks [@steveoon](https://github.com/steveoon)! - `roll ui` 与 `roll setup` 添加 LLM provider 时改为从内置清单预选
  - 配置台 `llm.providers` 新增条目改为下拉，只列出 core 支持的 provider（anthropic / openai / qwen / deepseek / xai / google），并显示厂商名与默认模型，避免手输 `grok`、`gemini` 这类运行时不识别的 key
  - `llm.default-provider`、`runtime.provider` 在配置台改为下拉；配置文件里已存在的非清单值仍可原样编辑
  - `roll setup` 的 provider 选项显示厂商名（如 `xai · xAI Grok`）

### Patch Changes

- [#249](https://github.com/steveoon/roll-agent/pull/249) [`b07f134`](https://github.com/steveoon/roll-agent/commit/b07f1348c86a809d7ec9105d5724e85607206a29) Thanks [@steveoon](https://github.com/steveoon)! - MCP 工具 schema 的本地 `$ref` 在消费边界统一内联，修复 Gemini 报「only supports references to direct children of root-level $defs」以及 preflight / `roll ask` 提参对 `$ref` 字段静默放行、丢类型的问题
  - `normalizeListedTools()`（chat / ask / run 共用）把非递归本地引用内联成语义等价的完整 schema：只遍历承载子 schema 的标准关键字，`const` / `enum` / `default` / `examples` 与扩展字段中的 ref-shaped 数据保持不透明；只合并注解型及 `$defs` / `definitions` 容器兄弟键，`$ref` 旁带校验关键字时不内联；递归、外部、目标不存在、带校验兄弟键、展开超限的引用保留原样并告警，挂在 `AgentTool.schemaIssues`；限额只针对引用展开，无 `$ref` 的 schema 不受影响
  - 会话层按 provider 判断残留引用能否接受（google 只接受根级 `#/$defs/<名>` 的递归引用，其余 provider 直接透传），不可接受的工具对模型不可见并告警；该判断在建会话、`/model` 切换 provider、会话中动态安装 Agent 三处统一重算
  - `buildAgentToolset()` 对直接构造的 `AgentToolSource` 做幂等防御内联，并保留 `schemaIssues` 供策略使用
  - `roll agent tools --json` 现在输出内联后的 schema（即模型与 preflight 实际看到的版本），不再原样透出 wire schema 里的 `$ref`
  - 新增公开 API：core `tool-runtime/json-schema-refs`（`inlineAcyclicLocalJsonSchemaReferences()`、`isRootDefinitionReference()`、`JSON_SCHEMA_REF_ISSUE_REASONS`）、`AgentTool.schemaIssues`、`normalizeListedTools(tools, { onSchemaIssue })` 与 `formatToolSchemaIssue()`、`providerAcceptsToolSchemaIssues()`；runtime `AgentSessionOptions.toolSchemaPolicy` / `onToolExcluded`、`SessionModelSwitch.toolSchemaPolicy`、`BuiltToolset.schemaIssuesByToolId`，以及导出的 `ToolSchemaPolicy`、`SessionToolExclusion` 类型

- Updated dependencies [[`937dc42`](https://github.com/steveoon/roll-agent/commit/937dc423fc47cc5ea5bc69fb0e6382c849695467), [`b07f134`](https://github.com/steveoon/roll-agent/commit/b07f1348c86a809d7ec9105d5724e85607206a29), [`c1dcf28`](https://github.com/steveoon/roll-agent/commit/c1dcf28584b76879be53e6831f723b14fbe64b3c), [`25561ef`](https://github.com/steveoon/roll-agent/commit/25561efb115c3b3897246f9f3ec0de45650d7750), [`15c8e59`](https://github.com/steveoon/roll-agent/commit/15c8e596f358130a4b55a41c4f5bf303f8c5d724)]:
  - @roll-agent/runtime@0.20.0

## 0.36.1

### Patch Changes

- [#246](https://github.com/steveoon/roll-agent/pull/246) [`bf24b63`](https://github.com/steveoon/roll-agent/commit/bf24b636f1c3144fa0adbf09de4a1cea6d1568a8) Thanks [@steveoon](https://github.com/steveoon)! - fix(chat): 修复长会话内存无界增长导致 V8 堆 OOM（[#242](https://github.com/steveoon/roll-agent/issues/242)）

  CLI 入口现在默认 `NODE_ENV=production`（已显式设置时保持不变）。此前 React / Ink 一直以 development 构建运行，React 19.2 开发版的 Performance Tracks 会在每次组件渲染时调用 `performance.measure()`，并把变更前后的 `children` 文本放进 `detail`；Node 会把所有 measure 条目永久留在 user-timing 缓冲区。流式 thinking/reasoning 每 32ms 刷新一次预览，每个 reasoning 块的滞留量与「长度 × 刷新次数」成正比，连续工具调用几十分钟即可撞上 V8 堆上限。

  修复后剩余的少量增长（本机约 14 MB/min）来自 Ink 7 的 `measureText` / `wrapText` 无界缓存，上游已在 master 修复（vadimdemedes/ink#986，commit ad9e3ea）但尚未发版，待下一个 ink 版本发布后升级即可归零。

  新增 `pnpm bench:chat-heap`：在 tmux 里驱动真实 Ink REPL 对接本地假 DashScope SSE 服务，采样 GC 后堆增长斜率并给出 PASS/FAIL；`--mode baseline` 可复现修复前的增长曲线。

- Updated dependencies []:
  - @roll-agent/runtime@0.19.1

## 0.36.0

### Minor Changes

- [#244](https://github.com/steveoon/roll-agent/pull/244) [`ad2a96a`](https://github.com/steveoon/roll-agent/commit/ad2a96a80c0e403aede0a24ca12f86266444c475) Thanks [@steveoon](https://github.com/steveoon)! - 为后台任务增加 `~/.roll-agent/secrets.env` 配置占位符回退，并在 doctor、service install、Roll UI 与 chat schedule tool 中统一报告无法解析的变量。诊断不会携带 secret 明文；即使调度服务本身已经运行，任务创建结果仍会保留配置 readiness warning。

- [#244](https://github.com/steveoon/roll-agent/pull/244) [`424b408`](https://github.com/steveoon/roll-agent/commit/424b40898ad2a943c72a3656538f7639d4ba2e7a) Thanks [@steveoon](https://github.com/steveoon)! - 调度执行环境显式化：修复定时任务中 stdio Agent「spawn node ENOENT」。exec 子进程启动时自动把自身 node 目录前置进 PATH（launchd/schtasks 最小环境下裸 `node` 命令可解析，Shell 工具与 dev-spawn 同步受益）；新增 `scheduler.env` 配置段，为定时任务运行环境声明代理、额外 PATH 等变量（值支持 `${ENV_VAR}` 占位符与 secrets.env 回退，每次运行前合入、同名覆盖）；`roll doctor` 新增「定时任务 Agent 命令可达性」检查，在模拟修复后调度环境的有效 PATH 下审计已注册 stdio Agent 的启动命令。

### Patch Changes

- Updated dependencies [[`ad2a96a`](https://github.com/steveoon/roll-agent/commit/ad2a96a80c0e403aede0a24ca12f86266444c475)]:
  - @roll-agent/runtime@0.19.1

## 0.35.0

### Minor Changes

- [#239](https://github.com/steveoon/roll-agent/pull/239) [`63be2a8`](https://github.com/steveoon/roll-agent/commit/63be2a8c26d94aa0d200b6cbcb49fb4a0258649b) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 新增内建定时任务工具，自然语言即可创建定时任务：
  - `roll__schedule_create`：登记按固定间隔运行的任务；创建前以规范化对象展示完整参数与权限边界确认（批准一次只授权这一个任务），确认到创建之间配置 / 权限漂移则 fail-closed 放弃；相同定义（按有效单次上限比较）的 active 任务幂等返回既有记录，权限摘要不同时按新摘要重新授权并明示
  - `roll__schedule_list`：只读列出任务（分页、prompt 有界摘要、附调度服务就绪状态）；账本以真正只读方式打开（`readScheduleLedger`：不存在返回空、schema 不符拒读且绝不自动迁移）
  - 无人值守（定时任务触发的）轮次只注册 list、不注册 create——定时任务不能繁殖定时任务；system prompt 新增 `# 定时任务` 段与无人值守说明
  - `ScheduleStore` 新增 `createScheduleIdempotent`（事务内语义查重）；core 新增 `scheduler-host/schedule-tool-binding.ts` 端口——账本随会话配置、authority digest 按任务目录配置（与 `roll schedule add` 语义一致）、daemon/service 就绪探测——engine-factory 一处接线覆盖 chat / server / schedule-exec 三入口；core exports 仅新增 `./scheduler-host/schedule-tool-binding` 单条子路径

- [#239](https://github.com/steveoon/roll-agent/pull/239) [`185e363`](https://github.com/steveoon/roll-agent/commit/185e3634500c9c8c0313f11542be1354c3593a39) Thanks [@steveoon](https://github.com/steveoon)! - 新增 `roll schedule` 定时任务：按周期无人值守地运行一轮 chat。
  - runtime：`ScheduleStore`（SQLite，claim/lease/重试账本）、间隔触发解析、`UnattendedToolPolicy`（无人值守时 confirm 一律 deny）、`background` host mode 与来源标记（只进推理副本，不进历史）
  - core：`roll schedule add|list|show|remove|pause|resume|run-now|runs|cancel|status|daemon|service`；daemon 按触发 spawn `roll schedule exec` 子进程，每次触发最多尝试 3 次（首次 + 2 次重试），耗尽后自动 PAUSE 并在列表显示原因
  - 配置新增 `scheduler.data-dir` / `max-schedules` / `max-concurrent-runs`
  - 安全边界：exec 子进程记录 PID + OS 启动身份，lease 过期只在证实旧进程已退出后才重跑；登记时记录 `runtime.approval` / `runtime.shell` 权限摘要，漂移即暂停并要求 `resume` 重新授权；ownership token 与账本路径读取后立即从子进程 env 清除
  - 运维：daemon / service 显式固化 `--data-dir` 与 `--max-concurrent-runs`；停止时 10 秒 grace 后 SIGKILL（Windows 关闭控制台窗口时跳过 grace 立即强制终止）；单次运行超过 1 小时强制终止；运行记录按每任务 100 条 / 30 天保留；`--every` 上限 365 天；`run-now --inline` 单次尝试、失败退出码 1；`bin/roll` 对 `schedule` 自动启用 `node:sqlite`
  - 单例约束：同一任务同一时刻只运行一次（scheduled 与 manual 触发共用账本事务内门禁）；`roll schedule cancel <invocation-id>` 提供人工终态出口（运行中的记录必须 `--kill` 并确认 exec 进程退出后才释放单例，不可验证时只能显式 `--abandon`）；exec 以进程组运行，强制终止覆盖其后代进程（POSIX）
  - Windows：服务改为 XML 注册（不受 `schtasks /TR` 261 字符限制，无 72 小时运行上限，失败后自动重启，电池供电不影响），进程身份只走 SystemRoot / ProgramFiles 下的 PowerShell 绝对路径且超时放宽到 8 秒，daemon 停止时不再发送对控制台进程无效的 `taskkill /T`，exec 子进程在 Windows 也脱离 daemon 控制台；安装把实际 `data-dir` 以 `installing → installed` 两阶段写入用户目录下的稳定 service metadata，安装/卸载由跨 data-dir 文件锁串行化，设置未变化的重复 install 只刷新定义不卸载重装也不重启 daemon（任务处于 disabled 时先完成上次收尾），partial install 会 Disable/Stop；显式 `service uninstall` 先禁用 Scheduled Task，再持有 daemon lifecycle lock，按账本中的 daemon generation 原子作废未 begin 的 claim，并以 PID + 启动身份校验后 `taskkill /T /F` 收尾 running exec，任何未确认退出都保留 disabled 服务与 running 单例，inline worker 不受影响；权威账本必须含受支持 schema（空文件、无关 SQLite、更高版本都拒绝，热 journal 正常回滚），metadata 为 installed 但账本文件从未生成时直接删除任务，无 metadata 且无任务时 uninstall 幂等，metadata 缺失但任务仍在时错误里附人工恢复步骤；`run-now --inline` 在进程树终止未确认或后代仍存活时保留 `running` 而不释放单例；账本每个 claim 事务最多探活 1 个过期 running 行（名额按「最久未探活」轮转，探活时间持久化在账本列 `executor_probed_at` 里（schema 升到 v3，打开旧账本时就地补列），daemon 重启不丢；其余按 15 s 轮询间隔续租、下一轮再探），避免探活超时撑破 SQLite busy_timeout
  - POSIX：scheduled exec 收到取消、超时或 daemon 停止时先取消 active turn，让 Bash 自己清理独立进程组；grace 内未退出才升级 SIGKILL，避免遗留 shell 命令与重试并行；PID 启动身份不匹配时不会把新进程组误判为旧后代并终止；exec 被停止信号中断后不再自行写入失败结果，终态由 cancel / daemon / inline 发起方决定，`cancel --kill` 不会把最后一次 attempt 记成失败并暂停任务；macOS / Linux 没有 service metadata 时 install 会先 bootout 已加载的 LaunchAgent 再按当前配置重装、uninstall 按固定 label 卸载不依赖配置，macOS `service stop` / `uninstall` 在 `bootout` 后等待 launchd 真正卸载（最长 30 s）；`service status` 在 metadata 有效时容忍配置加载失败（附 `configError`，退出 0）；账本 schema 升到 v4（`tree_tracked_pgids` 存 `{ pgid, leaderState, startToken? }`，内部数字数组读成 `unknown`，旧 `{ leaderExited }` 对象与损坏 JSON 直接 fail-closed / `tree_unsettled` / `tree_survivor_pids`）；scheduled exec 在运行前与写入结果前会清理自己拉起的整棵进程树（Linux environ 标记 `ROLL_SCHEDULE_INVOCATION`、exec 进程组、内建 shell 每条命令的进程组，含 `&` / `nohup` 后台进程），SIGTERM 2 秒后升级 SIGKILL，清不干净则不写结果并保持 `running`，登记组写入账本随 retry 带走；macOS 的 `ps` 只取 pid / pgid / stat（不带 `-E`、不取 command），不读其他进程的 env 与 argv，已 setsid 离开进程组的进程是文档化边界（[#238](https://github.com/steveoon/roll-agent/issues/238)）；`cancel --kill` 会再清持久化树并以 attempt CAS 写账本，避免 stale cancel 覆盖新 owner；组外 survivor 不会因重试耗尽而 pause 并释放单例；`retry` + 未清树占同 schedule 单例；`pause` 不清空未清树的 invocation；`remove` 拒绝 live/未清树任务除非 `--abandon`；core-managed Agent 启动 env 剔离调度标记；从账本恢复的进程组必须用 start token 正向匹配才能发信号，token 缺失、验证不可用、或数字 PGID 的未知身份在 live leader 时不清场、不写终态；清场轮询中途身份不可验证时立即停止、不升级 SIGKILL，token mismatch 的 PGID 在整次 teardown 内保持隔离（首领恰在枚举瞬间退出不算复用，孤儿照常清理）；被未清进程树 hold 的运行在 `roll schedule runs` 带 `tree=unsettled(pid …)` 与原因、`roll schedule list` 行尾提示 `cancel --kill`；`cancel --kill` 对 pending 记录直接取消；账本树元数据损坏的错误点名 invocation id，survivors 列损坏只当空；Windows 不再为每条 shell 命令读取 OS 启动身份
  - 单次运行上限按任务设置：`roll schedule add --max-run <时长>`（60 秒 ～ 24 小时，缺省仍为 1 小时）写入账本 `schedules.max_run_ms`（schema 升到 v5，旧账本就地补列），daemon 的超时定时器与孤儿清理阈值都按任务上限判断；`list` 行尾与 `show / --json` 的 `maxRun` / `maxRunMs` 显示该值，触发日志带 `max-run=… ms`
  - 服务二进制过期检测：service metadata 记录安装时的 node 路径、roll CLI 入口与 roll 版本；`roll schedule service status` 新增 `binary` 段并在 node / 入口不存在（nvm 切换后常见）或版本不一致时告警；`roll doctor` 新增「Scheduler service」检查（路径失效 fail、版本过期 warn、未安装 ok）；`roll schedule status` 在已装服务但 daemon 未运行时提示去看 `service status`；旧 metadata 没有 `binary` 时报 unknown，重装后开始检测
  - `roll schedule service restart`：用用户级 admission lock 原子阻止新 claim、复核 `claimed` / `running` 与持树 retry，再按当前 roll 与配置重装；`--force` 中断 daemon-owned、允许 inline 继续。daemon 被 admission 拒绝领取时记一条可操作日志（恢复时再记一条，不逐 tick 重复），foreground 启动被拒的提示指向 `service status` / `service restart`。admission 拒绝区分「service metadata 阻塞」与「锁短暂忙」，后者不记日志也不算阻塞；`installing` 恢复路径同样尊重 live 门禁（只有 `--force` 才中断在跑任务）；`restart --force` 在旧服务停止后发现残留占用时改为告警并继续安装（非 force 时报错附 invocation id 与 cancel 命令）；`restart --json` 输出 `{ action, liveInvocations, reason? }`；POSIX 上 readiness 失败直接卸载半安装的 LaunchAgent；全新 install 不再被 inline 运行挡住；握手超时错误附 daemon 日志路径；`roll schedule status` 对 `installing` 也提示；`roll doctor` 对无法解析的 metadata 记 fail 并给出 uninstall/install 恢复步骤。替换意图持久化 old/target data-dir，claim 在拿锁后再次复核，metadata 损坏时 fail-closed；foreground daemon 启动与 replacement 使用同一锁顺序。新服务只有携带匹配 generation、取得 daemon lifecycle lock 并回写就绪记录后，metadata 才从 `installing` 进入 `installed`，OS 注册成功但进程未启动不再误报成功
  - `roll update` 更新 Agent 期间持有 scheduler admission lock（拿锁最多重试 10 次 × 250 ms，避免与 daemon 一次 tick 撞上就整个中止）；自更新后的服务重启改为 spawn 一个新进程执行 `roll schedule service restart --installed-settings --json`（沿用已安装 metadata 的设置、不读取当前配置，配置损坏也不影响自更新；`restart` 未安装时不再读取配置），避免旧进程内新旧模块混跑；自更新后释放 Agent maintenance guards，再保留已安装 metadata 中的 data-dir / 并发设置重启服务，不会按当前 cwd 配置改绑；有效的 `installing` intent 即使 OS service 已缺失也会继续恢复。重启失败计入 update 失败与退出码；有任务运行时只提示；`roll update --check` 报告服务固化的版本 / 路径漂移。Node 22.6–22.12 的 `doctor` / `update` 由启动器自动补 `--experimental-sqlite`

- [#239](https://github.com/steveoon/roll-agent/pull/239) [`af2dd3f`](https://github.com/steveoon/roll-agent/commit/af2dd3f021d2f8efaaf3745e7487db9fb833e6d0) Thanks [@steveoon](https://github.com/steveoon)! - roll ui 新增「定时任务管理」面板（与 Companion 分区平级）：
  - 服务卡片：安装 / 重启 / 卸载开机自启调度服务，显示 daemon 存活、数据目录、下次唤醒与固化二进制是否过期；未安装但有 active 任务、上次安装未完成（fail-closed）、binary 过期等状态给出警示
  - 任务列表：间隔、下次运行、上次错误、运行中标记；逐任务暂停 / 恢复（恢复按当前配置重新授权）
  - 最近运行：跨任务合并的运行记录，含状态、尝试次数、耗时与可展开的失败原因；排队中可取消，运行中提供「终止并取消」（等价 `cancel --kill`，需确认）；`--force` / `--abandon` 只在 CLI 提供
  - 新增 `/api/schedule/*` 路由（session + CSRF 约束与其余 API 一致）与 `RollUiScheduleController` 契约；`roll schedule cancel` 的核心取消逻辑提炼为 `scheduler-host/cancel-invocation.ts` 供 CLI 与 Web 共用，CLI 行为不变
  - 已安装 service 固化的 data-dir 与当前配置不一致时，面板顶部给出阻断性警告（旧目录任务仍会执行、下方列表与操作不涉及它们）
  - `ScheduleStore` 新增事务化 `resumeSchedule(id, digest)`；Web 与 CLI 的恢复操作改用它，任务被并发删除时如实报错而非假成功
  - 取消/恢复的结果提示保留 CLI 同款警告：Windows 后代进程无法验证时提示人工检查，恢复时提示权限已重新授权

- [#239](https://github.com/steveoon/roll-agent/pull/239) [`d069ce0`](https://github.com/steveoon/roll-agent/commit/d069ce064629db6bff5653e44b820b9a01e92420) Thanks [@steveoon](https://github.com/steveoon)! - stdio Agent 可声明单条 MCP 消息的读缓冲上限 `maxBufferSize`（字节）。

  `@modelcontextprotocol/sdk` 1.30.0 起 stdio 传输默认最多缓冲 10 MiB，单条 tool 结果超过即断开连接。需要返回更大 payload 的 stdio Agent 现在可以在 `package.json#rollAgent.start.maxBufferSize` 或 SKILL.md metadata `roll-max-buffer-size` 里声明上限，roll 会原样透传给 `StdioClientTransport`。未声明时沿用 SDK 默认值；非正整数在 `roll agent add` 阶段直接报错；streamable-http 传输忽略该字段。

### Patch Changes

- [#239](https://github.com/steveoon/roll-agent/pull/239) [`af2dd3f`](https://github.com/steveoon/roll-agent/commit/af2dd3f021d2f8efaaf3745e7487db9fb833e6d0) Thanks [@steveoon](https://github.com/steveoon)! - roll ui 的定时任务配置语义补全：
  - `scheduler.data-dir` 在 Web 表单中只读（新增 `config/edit-policy.ts` overlay），展示当前值并引导使用 `roll config set`；账本不搬迁的迁移提示由生效说明兜底
  - 保存 `scheduler.max-concurrent-runs` 时，变更审阅对话框明确提示需要 `roll schedule service restart` 及重启代价（不重置间隔计时、窗口内到期任务补跑一次、有任务执行时 restart 会拒绝）
  - 保存 `scheduler.data-dir`（YAML 模式或 CLI）标记为人工迁移步骤并要求确认

- [#239](https://github.com/steveoon/roll-agent/pull/239) [`90abbe5`](https://github.com/steveoon/roll-agent/commit/90abbe5dce3928202d62ece03a68661254d7c947) Thanks [@steveoon](https://github.com/steveoon)! - 升级 AI SDK 生态依赖到当前 7.x 线的最新 patch 版本，并同步 MCP SDK。
  - `ai` ^7.0.9→^7.0.65、`@ai-sdk/provider` ^4.0.1→^4.0.7、`@ai-sdk/anthropic` ^4.0.4→^4.0.38、`@ai-sdk/openai` ^4.0.4→^4.0.41、`@ai-sdk/deepseek` ^3.0.2→^3.0.31、`@ai-sdk/alibaba` ^2.0.3→^2.0.32、`@ai-sdk/xai` 4.0.12→4.0.38
  - `@modelcontextprotocol/sdk` ^1.12.0→^1.30.0（core / runtime / sdk 三包同步）
  - lockfile 中 `@ai-sdk/provider` / `provider-utils` / `openai-compatible` 的重复传递版本收敛为单一版本；`zod` 保持 v3 不变
  - 随依赖带来的行为变化：`@ai-sdk/anthropic` 4.0.8 起 thinking-level=off 发送的 `thinking: { type: "disabled" }` 会真正下发给 API（旧版静默丢弃）；4.0.21 起 Anthropic 的 thinking tokens 计入 `reasoningTokens` 用量；`@ai-sdk/deepseek` 3.0.30 起支持 DeepSeek V4 Flash Vision Exp 的图片输入；`@modelcontextprotocol/sdk` 1.30.0 起 stdio 传输单条消息默认上限 10 MiB，超限会断开连接（streamable-http 不受影响）

- Updated dependencies [[`63be2a8`](https://github.com/steveoon/roll-agent/commit/63be2a8c26d94aa0d200b6cbcb49fb4a0258649b), [`185e363`](https://github.com/steveoon/roll-agent/commit/185e3634500c9c8c0313f11542be1354c3593a39), [`af2dd3f`](https://github.com/steveoon/roll-agent/commit/af2dd3f021d2f8efaaf3745e7487db9fb833e6d0), [`90abbe5`](https://github.com/steveoon/roll-agent/commit/90abbe5dce3928202d62ece03a68661254d7c947)]:
  - @roll-agent/runtime@0.19.0

## 0.34.1

### Patch Changes

- [#235](https://github.com/steveoon/roll-agent/pull/235) [`c84bc83`](https://github.com/steveoon/roll-agent/commit/c84bc833c3abc095540ebfbb2d27610b538778f1) Thanks [@steveoon](https://github.com/steveoon)! - Runtime Protocol 1.4 对齐修复
  - protocol：`projectRuntimeServerRequestCancelParams` / `projectRuntimeServerRequestParams` 改按 `RUNTIME_PROTOCOL_CAPABILITIES` 派生 wire 形状，修复 1.4 会话上 `runtime.serverRequest.cancel` 投影抛错、取消通知从未送达（待处理 `approval.request` / `userInput.request` 到期或取消后客户端得不到通知）；新增全版本矩阵回归测试
  - protocol：补齐 `@roll-agent/protocol/schema/1.4` 子路径导出（产物已存在但未导出）；新增 `fixtures/v1.4/*` 跨语言 golden fixture；新增 docs-sync 测试把协议文档钉到 `RUNTIME_PROTOCOL_VERSION`
  - runtime：`RuntimeClientRequestCoordinator` 取消通知投影失败时通过 `onDiagnostic` 上报而不再静默吞掉；补 1.4 取消通知回归测试
  - core：`roll runtime serve --stdio` / `roll chat --server` 构造 coordinator 时接上 `onDiagnostic` → stderr 告警；此前所有 coordinator 诊断（错 responder / 错 scope / 过期响应 / 无法投影的 interaction / 投影失败）在生产里都是静默的

- Updated dependencies [[`c84bc83`](https://github.com/steveoon/roll-agent/commit/c84bc833c3abc095540ebfbb2d27610b538778f1)]:
  - @roll-agent/protocol@0.6.1
  - @roll-agent/runtime@0.18.1
  - @roll-agent/client-node@0.5.2
  - @roll-agent/companion@0.4.4
  - @roll-agent/relay-protocol@0.3.3

## 0.34.0

### Minor Changes

- [#233](https://github.com/steveoon/roll-agent/pull/233) [`db03699`](https://github.com/steveoon/roll-agent/commit/db03699343acaa8efcb5d08488eb2e0ea83a384a) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 新增 Ctrl+Y 一键复制最后一轮对话（用户消息 + 助手回复）
  - 复制内容为最近一条用户消息与其后的助手回复正文（不含 thinking 与工具输出），格式 `用户: ...\n\n助手: ...`
  - 双通道写入：OSC 52（tmux 下自动包 DCS passthrough，SSH 场景可用）+ macOS `pbcopy` 兜底
  - 复制成功/无可复制内容均有提示；`/help` 增加快捷键说明
  - 复制内容末尾附一行推广签名（`对话来自 roll-agent · npm i -g @roll-agent/core`）

- [#233](https://github.com/steveoon/roll-agent/pull/233) [`fc65ada`](https://github.com/steveoon/roll-agent/commit/fc65ada57a7e9c22d29842732b171b93999db9c3) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 新增 Ctrl+T 鼠标上报开关，释放后可用终端原生选择复制文本
  - Ctrl+T 在 Ink TUI 中随时关闭/恢复鼠标上报：关闭后终端原生拖选/复制可用（代价是滚轮翻历史暂停，可用 PgUp/PgDn），输入框提示行常驻黄色提示「鼠标已释放:选中即可复制 · Ctrl+T 恢复滚轮」
  - 鼠标上报关闭序列升级为全 5 模式 reset（1000/1002/1003/1015/1006），覆盖上一轮异常退出可能残留的模式；退出 TUI 时追加一次兜底 reset

- [#233](https://github.com/steveoon/roll-agent/pull/233) [`6168dfb`](https://github.com/steveoon/roll-agent/commit/6168dfba1f84da516428f6c9e7f740ce67f75fbf) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 快捷键发现性三层改造
  - 输入框为空时按 `?` 弹出/收起快捷键面板（Ctrl+Y/Ctrl+T/Ctrl+V/Shift+Tab/翻页/历史等全集，一处维护）
  - 情境提示各一次：首轮回复完成后提示「Ctrl+Y 复制本轮对话」；首次滚轮滚动时提示「Ctrl+T 释放鼠标后可直接选中复制」，下次发送时消失；「已提示过」持久化在 `~/.roll-agent/chat-hints.json`，跨会话真正只出现一次
  - banner 提示行瘦身为「/exit 退出 · Esc 中断 · / 命令 · ? 快捷键」，不再在窄终端截断；底部提示行加 `? 快捷键` 入口

### Patch Changes

- [#233](https://github.com/steveoon/roll-agent/pull/233) [`a842b51`](https://github.com/steveoon/roll-agent/commit/a842b51e1e5b5a51b21fd0a81f484ad2c319f236) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 输入解析修复：以文件路径等非命令形状开头的消息不再被误判为 slash 命令
  - 只有命令形状的首 token（`/` + 字母/数字/连字符）才进入 slash 命令/skill 解析；`/Users/...` 这类路径开头的输入按普通消息发送，TUI 层与会话层（explicit skill context）行为一致
  - skill 前缀后跟路径参数（如 `/some-skill /path/to/file 请求`）不再误报「未知 skill」，路径正确归入 prompt
  - `/` 弹窗过滤支持子串命中（如 `/zhipin` 命中 `/roll-zhipin-unread-reply`），前缀命中优先排序
  - 未知命令提示后保留输入草稿，便于修正拼写；输入命令参数时不再渲染空的「无匹配命令」弹窗

- Updated dependencies [[`badfaa0`](https://github.com/steveoon/roll-agent/commit/badfaa0dcd51a4355418a6e0684c4e7be5e2b0d7), [`a842b51`](https://github.com/steveoon/roll-agent/commit/a842b51e1e5b5a51b21fd0a81f484ad2c319f236)]:
  - @roll-agent/runtime@0.18.0

## 0.33.0

### Minor Changes

- [#230](https://github.com/steveoon/roll-agent/pull/230) [`24d0139`](https://github.com/steveoon/roll-agent/commit/24d0139c39d2c8811805c0dc7cbca690b4601e15) Thanks [@steveoon](https://github.com/steveoon)! - Companion 接通官方生产 Relay host，enroll 与出站长连接可用
  - 官方 Relay host 定为 `sponge-mcp.duliday.com`（此前为未决 `null`，enroll / 出站长连接全部 fail-closed 不可用）。`isOfficialRelayEndpointDecided()` 与未决文案保留。
  - 端点解析收敛为 `resolveRelayEndpoint()` 单一数据源：新增 `ROLL_COMPANION_RELAY_HOST` 环境变量覆盖（联调用），仅 loopback 覆盖允许降级 `ws://`/`http://`，非 loopback 一律 `wss://`/`https://`，非法覆盖值（带 scheme / 路径 / 空格 / 凭据）继续 fail-closed 抛错。
  - Runtime Protocol 校验从硬钉字面量 `"1.3"` 改为跟随 `@roll-agent/protocol` 的 `RUNTIME_PROTOCOL_VERSION`，消除 protocol 升到 1.4 后 companion 会话必然抛错的问题；错误信息带上期望与实际版本。
  - supervisor 会话失败的 `lastError` 与日志保留底层原因（原先一律折叠为 `Companion session failed`，无法定位根因）。
  - `roll companion doctor` 的 `relay-endpoint` 检查与前台启动日志区分官方 host 与 `ROLL_COMPANION_RELAY_HOST` 开发覆盖。

### Patch Changes

- [#230](https://github.com/steveoon/roll-agent/pull/230) [`399a36a`](https://github.com/steveoon/roll-agent/commit/399a36a532a2f792aa9b9ee1a8cc78083cc6bb1a) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 滚动时把 hide/show cursor 收进同一帧同步输出，避免输入框光标闪烁，并保持 IME 光标仍锚在输入框

- [#230](https://github.com/steveoon/roll-agent/pull/230) [`1b0936d`](https://github.com/steveoon/roll-agent/commit/1b0936dcf2725bc0909989f4672a886c11f25050) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 状态行左右各留一列 gutter，model 标识与输入框左缘对齐，不再顶到终端边缘

- [#230](https://github.com/steveoon/roll-agent/pull/230) [`f11d50a`](https://github.com/steveoon/roll-agent/commit/f11d50af1fc3a42da8e95c623ced56c5b7efa6d4) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 滚动光标闪烁的真正修复：Ink 的滚动重绘 span 只含隐藏光标（光标恢复在下一个独立 span），此前两个同步块之间光标有一帧隐藏态，每滚一次闪一下。托管输出层现在扣住 hide-only span 的 `?2026l` 关闭符，让终端同步块保持打开直到光标 span 关闭整体，重绘与光标恢复原子应用；100ms 兜底释放避免无光标场景卡帧。附带 `ROLL_CHAT_WRITE_TRACE` 环境变量可抓取 chunk 级写入轨迹用于诊断

- Updated dependencies [[`3327d20`](https://github.com/steveoon/roll-agent/commit/3327d20ff7e1fdedde3e037cb4fc60a1b89c6292), [`d95e872`](https://github.com/steveoon/roll-agent/commit/d95e87230ea77bfd881acefc24496d31df6d89b8)]:
  - @roll-agent/runtime@0.17.1

## 0.32.0

### Minor Changes

- [#228](https://github.com/steveoon/roll-agent/pull/228) [`f5a9804`](https://github.com/steveoon/roll-agent/commit/f5a98040522d7b0adb5d39821e35e1f2fb8047a6) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 编辑文件时展示 diff 视图（审批前预览 + 应用后变更）
  - runtime：`edit_file` / `write_file` 在审批前对编辑做 dry-run，把「改前 vs 改后」的 unified diff（含 `+N −M`）随审批请求一起投影；`edit_file` 对输入本身无效的编辑（`old_string` 与 `new_string` 相同等）在弹审批前直接失败，`edit_file` / `write_file` 对工作目录外路径在策略 / 审批门之前不再触碰文件系统。执行阶段会重算 diff，若增删行与审批时预览的不一致（例如同批次里 `write_file` 先改写了同一文件）则拒绝写入。写入成功后的 `display` 变为 `{ text, diff }`，模型可见输出保持原快照文本不变（含原有 60k 截断）。diff 由内置行级 Myers 生成，正文按上限截断、超大文件只给统计，计算失败不影响写入。注意：工具台账对 `display` 的 32 KiB 上限现在把 diff 计入，超大编辑快照被整体省略的阈值相应前移。
  - protocol：新增 `fileChangeDiffSchema` / `fileChangeDisplaySchema` 与 `getApprovalDiffPreview()` / `getFileChangeDisplay()`；diff 放在 `approval.preview.diff` 与 `tool.completed.display` 既有 JSON 槽位内，1.0–1.4 顶层 strict schema 不变，旧客户端忽略即可。
  - core：Ink TUI 审批框内嵌 diff 预览（按行预算截断，替代原始 edits JSON），对话流在工具行下渲染着色 diff；超过 40 行默认折叠为一行摘要，`/diff [on|off]` 会话级切换；基础 REPL 在审批消息与结果后打印着色 unified diff，同样支持 `/diff`。
  - core（diff 呈现）：单列行号（上下文 / 新增取新行号，删除取旧行号）、不再显示 `@@` hunk 头（多 hunk 之间用淡色 `⋯`）、配对的删除 / 新增行做 token→字符级差异并以反色标出改动片段（差异过大时退回整行着色）；审批框、对话流、REPL 共用同一行模型；有 diff 的工具行不再重复 args JSON。
  - core（TUI 排版修复）：带前缀的行（markdown 列表 / 引用、用户输入、notice / error、推理头、活动工具行）不再因 Yoga 按比例收缩前缀而多出一列——此前长行末尾会溢出一个字符到下一终端行、`▌ ` 后的空格会丢失；diff 块长行换行后续行与正文列对齐；工具行 args 单行截断不再整体掉行；markdown 表格按可用宽度整数缩放列宽、分隔线随列宽、折行时保留列间距。

- [#228](https://github.com/steveoon/roll-agent/pull/228) [`5ba685c`](https://github.com/steveoon/roll-agent/commit/5ba685cce832687b60c5abc49d6304e74352165c) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 自动注入工作区 AGENTS.md / CLAUDE.md 作为工程约定（[#222](https://github.com/steveoon/roll-agent/issues/222)）
  - runtime：新增 `workspace-instructions.ts`，从工作目录逐级向上找最近一层 `AGENTS.md`（优先）/ `CLAUDE.md`，`AgentSession` 每轮按 mtime/size 检查变化并重编译 system prompt；内容以 `# 工作区工程约定` 段注入（标注来源路径），不在消息历史里、不受 compaction 影响；超过 32 000 字符截断并通过 issue 回调告警一次
  - runtime：`ConversationEngine` 新增 `workspaceInstructions`（显式 source 或 `null` 关闭）与 `onWorkspaceInstructionsIssue` 选项，`getContextSummary()` 暴露 `instructionsPath`
  - core：新增配置 `chat.instructions: auto | off | <path>`（默认 `auto`，路径支持 `~`）；`roll chat` 把截断 / 缺失告警写到 stderr，banner 显示已加载的约定文件名；README 与 config guidance 同步

### Patch Changes

- Updated dependencies [[`f5a9804`](https://github.com/steveoon/roll-agent/commit/f5a98040522d7b0adb5d39821e35e1f2fb8047a6), [`5ba685c`](https://github.com/steveoon/roll-agent/commit/5ba685cce832687b60c5abc49d6304e74352165c), [`3e4e06b`](https://github.com/steveoon/roll-agent/commit/3e4e06b12b145c3ca29691904ff55ad591e39f90), [`e7d2b15`](https://github.com/steveoon/roll-agent/commit/e7d2b157efd3c5f87226852991e35c77aea9a91f)]:
  - @roll-agent/runtime@0.17.0
  - @roll-agent/client-node@0.5.1
  - @roll-agent/companion@0.4.3
  - @roll-agent/relay-protocol@0.3.2

## 0.31.0

### Minor Changes

- [#225](https://github.com/steveoon/roll-agent/pull/225) [`b9c457e`](https://github.com/steveoon/roll-agent/commit/b9c457e32feb17c1cfa1061cf587ff21026bfbc6) Thanks [@steveoon](https://github.com/steveoon)! - `roll chat` 全屏 TUI 默认把已完成的思考内容折叠为一行痕迹（思考时长与字数），模型开始正式回复后不再让思维链霸占对话记录；思考进行中仍实时展示。新增 `chat.thinking-display`（`collapsed` | `expanded`，默认 `collapsed`）配置控制默认行为，会话内可用 `/show-think [on|off]` 临时切换。基础 REPL 本来就不渲染思考内容，`--json` / `--server` 路径不下发原始 reasoning，均不受影响。

### Patch Changes

- [#221](https://github.com/steveoon/roll-agent/pull/221) [`d614672`](https://github.com/steveoon/roll-agent/commit/d614672efe38b27e4c7d04b0c5fc6361c43ee6ca) Thanks [@steveoon](https://github.com/steveoon)! - roll chat coding 工具扩展：roll**grep / roll**glob（ripgrep 后端，输出与 read/edit 契约耦合，全角标点归一化提示）、roll\_\_verify_file（多语言验证器注册表，fast/project 分级，fail-honest；会执行项目本地代码的验证器如 eslint 需确认一次）、会话级批准记忆（确认弹窗在可记忆时提供「允许并本会话不再询问」，仅进程内 Ink TUI；不改 wire 协议）、write_file 缩水防护与 edit→write 导流。

- Updated dependencies [[`470e4fc`](https://github.com/steveoon/roll-agent/commit/470e4fcffffb4ed21c0f849cee7c011e7b0b715d), [`470e4fc`](https://github.com/steveoon/roll-agent/commit/470e4fcffffb4ed21c0f849cee7c011e7b0b715d), [`3857487`](https://github.com/steveoon/roll-agent/commit/3857487489b741e822f0f8b2892b4d8446f049e0), [`d614672`](https://github.com/steveoon/roll-agent/commit/d614672efe38b27e4c7d04b0c5fc6361c43ee6ca), [`aa14d16`](https://github.com/steveoon/roll-agent/commit/aa14d16f1c1f5c494f2d8f7a88d5f6b05c290175), [`05d8090`](https://github.com/steveoon/roll-agent/commit/05d80905cb2df6afd56fef70c093cdd1ba8537d3), [`bfc7468`](https://github.com/steveoon/roll-agent/commit/bfc746845439284f652fbde04e8179d71e21c46c), [`60d16c4`](https://github.com/steveoon/roll-agent/commit/60d16c419158ed50bf1e64035d6f85ff1f3d6fb3)]:
  - @roll-agent/runtime@0.16.0

## 0.30.1

### Patch Changes

- Updated dependencies [[`6841eb5`](https://github.com/steveoon/roll-agent/commit/6841eb5b30694b36cb97863507aa9e0f61f00366), [`547f370`](https://github.com/steveoon/roll-agent/commit/547f3709d8d269c92a6d55258434ca912b13f7cc)]:
  - @roll-agent/runtime@0.15.1
  - @roll-agent/client-node@0.5.0
  - @roll-agent/companion@0.4.2

## 0.30.0

### Minor Changes

- [#211](https://github.com/steveoon/roll-agent/pull/211) [`b048f0e`](https://github.com/steveoon/roll-agent/commit/b048f0ec02fcd38722ba88aa9c08c2e87e696e9e) Thanks [@steveoon](https://github.com/steveoon)! - `roll chat --server` 注入 `AttachmentStore`（`<threadsDir>/attachments`），启用 Runtime Protocol 1.4 attachments 能力——GUI 客户端协商 1.4 后即可 stage 附件并在 `turn.start` 中引用

- [#211](https://github.com/steveoon/roll-agent/pull/211) [`540f530`](https://github.com/steveoon/roll-agent/commit/540f530cff10975736c4a66669fad59b6020b4cb) Thanks [@steveoon](https://github.com/steveoon)! - `roll chat` Ink TUI 支持拖拽/粘贴图片文件与 Ctrl+V 剪贴板图像作为消息附件
  - 拖拽文件进终端或粘贴图片路径（裸路径、shell 转义空格、引号包裹、`file://` URL、`~` 前缀、多文件混合）自动识别为附件，不再以路径文本插入输入框
  - Ctrl+V 读取 macOS 剪贴板：Finder 复制的图片文件（`«class furl»`，经 `clipboard info` 精确判定避免纯文本被 furl coercion 误吞）与位图数据（`«class PNGf»`，截图场景）均可入附件；读取期间 chip 行显示「读取剪贴板…」，无图/超限/失败以 notice 提示，非 macOS 平台提示暂不支持
  - 输入框上方渲染附件 chip 行（`📎 文件名 大小`），空输入时退格移除最后一个附件
  - 支持 png/jpg/jpeg/gif/webp，单文件 8MB 上限；文件不存在或含非图像 token 时按普通文本粘贴放行，读取失败以 notice 提示
  - 发送走 `AgentSession.send({ text, attachments })`，支持纯图无文本消息；用户历史项与 `/resume` 水合均显示 `📎` 附件标注

### Patch Changes

- Updated dependencies [[`8549330`](https://github.com/steveoon/roll-agent/commit/85493304ac978f99889029f725e8f35ddf6a3301), [`5218a94`](https://github.com/steveoon/roll-agent/commit/5218a94269afc3a94fdbf341a7533c9fcd86c652), [`38bb3c6`](https://github.com/steveoon/roll-agent/commit/38bb3c66dcd9090cf929b1eb6f85082839a2218f), [`540f530`](https://github.com/steveoon/roll-agent/commit/540f530cff10975736c4a66669fad59b6020b4cb)]:
  - @roll-agent/runtime@0.15.0
  - @roll-agent/client-node@0.4.0
  - @roll-agent/companion@0.4.1
  - @roll-agent/relay-protocol@0.3.1

## 0.29.0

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

- Updated dependencies [[`4393302`](https://github.com/steveoon/roll-agent/commit/4393302ed4407ee5abeff7f23e57066d0ac146b6)]:
  - @roll-agent/companion@0.4.0
  - @roll-agent/relay-protocol@0.3.0
  - @roll-agent/runtime@0.14.1
  - @roll-agent/client-node@0.3.1

## 0.28.1

### Patch Changes

- [#207](https://github.com/steveoon/roll-agent/pull/207) [`f4846d1`](https://github.com/steveoon/roll-agent/commit/f4846d1d82946209c216890726ba7b7fb9d938f4) Thanks [@steveoon](https://github.com/steveoon)! - Prevent fullscreen `roll chat` from crashing with a React maximum update depth error after terminal resize and continued output.

- Updated dependencies []:
  - @roll-agent/runtime@0.14.0

## 0.28.0

### Minor Changes

- [#205](https://github.com/steveoon/roll-agent/pull/205) [`fd93237`](https://github.com/steveoon/roll-agent/commit/fd9323769a19095368ce7d25715f3b80c636de26) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 新增 /resume 命令：Ink TUI 与基础 REPL 均可在对话中列出已有会话并切换。切换先恢复目标会话成功后才关闭当前会话，失败时当前会话不受影响；切走的零消息新会话自动清理；Ink 侧切换后完整重建 transcript 历史。

### Patch Changes

- [#205](https://github.com/steveoon/roll-agent/pull/205) [`a18c22f`](https://github.com/steveoon/roll-agent/commit/a18c22f80cdad7a6a0fec5d962232f3e87d0a628) Thanks [@steveoon](https://github.com/steveoon)! - Fix the Ink user-input form's text controls anchoring the real terminal cursor one or two rows
  below the input line (the embedded TextPrompt assumed it sat flush with the viewport bottom, so
  IME preedit text rendered outside the box and typing looked dead until the form timed out).
  TextPrompt now accepts a bottomOffset for rows rendered beneath it, and the form layout gains a
  consistent one-column indent, spacing between the header and the active control, and a yellow
  required marker.

- [#205](https://github.com/steveoon/roll-agent/pull/205) [`3484ccc`](https://github.com/steveoon/roll-agent/commit/3484cccd1b7106e17d25625a609436d1cdefa288) Thanks [@steveoon](https://github.com/steveoon)! - Rework the Ink user-input form interaction: Esc now steps back to the previous control with its
  confirmed value restored (cancelling only from the first control), confirming the last control
  opens a review summary where any answer can be revisited before an explicit submit, and boolean
  controls default to 否 in both the Ink form and the clack REPL. Optional boolean controls in the
  clack REPL gain the same skip capability as the Ink form via a skippable 是/否 select.
- Updated dependencies []:
  - @roll-agent/runtime@0.14.0

## 0.27.0

### Minor Changes

- [#198](https://github.com/steveoon/roll-agent/pull/198) [`bc0e758`](https://github.com/steveoon/roll-agent/commit/bc0e75860c7e53ed04b15b27cafd3931098efc6e) Thanks [@steveoon](https://github.com/steveoon)! - Add typed `roll__user_input` forms to the Ink and basic REPL chat surfaces, and document a
  generation-bound Electron reference handler for Runtime Protocol 1.2 user input requests.

### Patch Changes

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
- Updated dependencies [[`df979d9`](https://github.com/steveoon/roll-agent/commit/df979d98dcf09250f6705a599b42c13bafba915a), [`c9597e3`](https://github.com/steveoon/roll-agent/commit/c9597e3520059701640f3cc33cf7bf1be0bf0e8d), [`fda44ec`](https://github.com/steveoon/roll-agent/commit/fda44ec80bd87fae0492d4f41fbd7677f680e733), [`e17ca19`](https://github.com/steveoon/roll-agent/commit/e17ca19259e5b8a263aa99bfa0979e475ab3c00d)]:
  - @roll-agent/runtime@0.14.0

## 0.26.0

### Minor Changes

- [#192](https://github.com/steveoon/roll-agent/pull/192) [`bc81138`](https://github.com/steveoon/roll-agent/commit/bc8113876972545039714f15dc451068c2e4b6dd) Thanks [@steveoon](https://github.com/steveoon)! - Show concise model-generated explanations in Shell approval prompts and expose them to Runtime
  Protocol GUI clients through the backward-compatible approval preview.

  Keep conservative Shell confirmation behavior while hiding misleading destructive labels for
  commands that were not actually classified as dangerous.

### Patch Changes

- Updated dependencies [[`bc81138`](https://github.com/steveoon/roll-agent/commit/bc8113876972545039714f15dc451068c2e4b6dd)]:
  - @roll-agent/runtime@0.13.0

## 0.25.0

### Minor Changes

- [#191](https://github.com/steveoon/roll-agent/pull/191) [`7b6c586`](https://github.com/steveoon/roll-agent/commit/7b6c586e34d467b3089aed94f62528ebb2a6a494) Thanks [@steveoon](https://github.com/steveoon)! - Add Runtime Protocol 1.1 bidirectional approval requests, expose them through the
  `roll runtime serve --stdio` CLI, and provide typed Node handlers, connection-scoped
  correlation, AbortSignal cancellation, authoritative terminal approval events,
  Companion candidate brokering, observer/transport fail-closed boundaries, and a compatible
  Protocol 1.0 fallback.

### Patch Changes

- Updated dependencies [[`7b6c586`](https://github.com/steveoon/roll-agent/commit/7b6c586e34d467b3089aed94f62528ebb2a6a494), [`86f6777`](https://github.com/steveoon/roll-agent/commit/86f677784542e5c9eb803ce8dbbe5017eda18a37)]:
  - @roll-agent/runtime@0.12.0

## 0.24.0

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

- [#182](https://github.com/steveoon/roll-agent/pull/182) [`aebf351`](https://github.com/steveoon/roll-agent/commit/aebf3518bc8b0d5dde25bfcb5061cd59906d16af) Thanks [@steveoon](https://github.com/steveoon)! - 为 core-managed HTTP Agent 增加中断租约释放的产品级恢复：`roll agent health` 与
  `roll doctor` 会识别并报告可恢复状态，`roll agent stop <name>` 在交互确认后完成恢复，
  非交互环境可显式使用 `--recover`。

  恢复流程会重新获取 lifecycle lock，并再次验证租约 owner、Runtime 进程身份、其他活动
  租约及文件身份；任何状态无法证明安全时继续拒绝停止和清理。

### Patch Changes

- Updated dependencies [[`705bde7`](https://github.com/steveoon/roll-agent/commit/705bde7f9d35450eff777073f6026907084864cf)]:
  - @roll-agent/runtime@0.11.0

## 0.23.0

### Minor Changes

- [#172](https://github.com/steveoon/roll-agent/pull/172) [`9743f0b`](https://github.com/steveoon/roll-agent/commit/9743f0bdce77cff3fe10b79278d66193c86cefae) Thanks [@steveoon](https://github.com/steveoon)! - 为 `roll chat` Agent bootstrap 增加可配置的全局超时和端到端取消，确保超时或 Engine
  关闭时停止排队任务、取消在飞连接，并在返回部分 catalog 前释放新建连接与使用租约。

### Patch Changes

- Updated dependencies [[`9743f0b`](https://github.com/steveoon/roll-agent/commit/9743f0bdce77cff3fe10b79278d66193c86cefae), [`78150ab`](https://github.com/steveoon/roll-agent/commit/78150aba296181536017a14a9b172a2484202f2c)]:
  - @roll-agent/runtime@0.10.0

## 0.22.0

### Minor Changes

- [#168](https://github.com/steveoon/roll-agent/pull/168) [`7dc5e1a`](https://github.com/steveoon/roll-agent/commit/7dc5e1afb2e0b939866d4bc0f1dbda87bf45ac71) Thanks [@steveoon](https://github.com/steveoon)! - Add cross-process usage leases for core-managed HTTP Agents so `roll chat`, `roll run`, and
  `roll ask` can share one runtime without one client shutting it down underneath another. Explicit
  `roll agent start` creates persistent runtimes, while lease-started runtimes stop after the final
  holder exits; `agent stop`, install, remove, and update now respect active usage and lifecycle locks.

  Persist stable process identity and runtime retention in sidecar schema v3 while continuing to read
  legacy v2 sidecars. Invalid Roll configuration no longer falls back to and mutates the default Agent
  registry during update. Agent updates reject in-place name changes and can recreate a missing npm
  install directory without losing rollback semantics.

  Expose the optional `ConversationEngineOptions.acquireAgentUsage` integration hook so runtime hosts
  can provide their own usage-lease acquisition policy.

### Patch Changes

- [#168](https://github.com/steveoon/roll-agent/pull/168) [`9aee8b2`](https://github.com/steveoon/roll-agent/commit/9aee8b2872fd9dbaaa74262a8bb20e470835e337) Thanks [@steveoon](https://github.com/steveoon)! - Make the `roll chat` confirmation panel shrink to its content while preserving the terminal row
  budget, returning unused space to the conversation transcript.

  Render assistant Markdown through the same preview component during streaming and after completion,
  while preserving the dimmed presentation of thinking segments.

- Updated dependencies [[`7dc5e1a`](https://github.com/steveoon/roll-agent/commit/7dc5e1afb2e0b939866d4bc0f1dbda87bf45ac71)]:
  - @roll-agent/runtime@0.9.0

## 0.21.0

### Minor Changes

- [#166](https://github.com/steveoon/roll-agent/pull/166) [`d31f24a`](https://github.com/steveoon/roll-agent/commit/d31f24aea007487c57bbb20374f62ac68290fff3) Thanks [@steveoon](https://github.com/steveoon)! - Systematically stabilize `roll chat` during terminal resizing with a bounded fullscreen viewport,
  coalesced full-frame resize rendering, scrollable windowed history, responsive input and popup
  layout, terminal-safe fallback modes, IME-aware real cursor placement, and main-screen restoration on
  exit. Add
  `chat.screen-mode` and `--screen-mode` with `auto`, `fullscreen`, and `inline` options.

### Patch Changes

- Updated dependencies []:
  - @roll-agent/runtime@0.8.0

## 0.20.0

### Minor Changes

- [#163](https://github.com/steveoon/roll-agent/pull/163) [`7a14d26`](https://github.com/steveoon/roll-agent/commit/7a14d2667e2bc92297279ea64d415f61e8c68236) Thanks [@steveoon](https://github.com/steveoon)! - Add native xAI Grok model support, including configuration setup, the `grok-4.5` 500k context window, reasoning effort, and visible reasoning summaries in `roll chat`.

  Keep nested `roll` commands on the same CLI instance that launched Chat, so development sessions no longer cross over to an older globally installed release. Preserve completed steps and redacted tool progress when a turn is interrupted, and replace technical cancellation notices with user-facing status copy.

- [#163](https://github.com/steveoon/roll-agent/pull/163) [`70f941d`](https://github.com/steveoon/roll-agent/commit/70f941d7bdee83635ac4d9d5f2947ec748331ad4) Thanks [@steveoon](https://github.com/steveoon)! - Improve `roll chat` prompt editing: use the full row before wrapping mixed-width drafts, keep the caret layout stable, navigate soft-wrapped rows with up/down, and recall up to 50 recent inputs from an empty prompt.

- [#163](https://github.com/steveoon/roll-agent/pull/163) [`692b351`](https://github.com/steveoon/roll-agent/commit/692b351d91dad93909971cff8c1bcf641db562a5) Thanks [@steveoon](https://github.com/steveoon)! - Strengthen `roll chat` with resource-aware batch tool scheduling, typed three-layer tool results, bounded context-overflow replay, and direct explicit Skill preloading scoped to the active Turn with reference-only persistence. Durable Tool evidence now uses bounded write-time-redacted projections, automatic per-thread retention, and explicit Raw RPC authorization. Add atomic V2 compaction checkpoints with V1 compatibility, transcript recovery, provider-portable schema-constrained semantic drafts, user-only destructive transitions, structured constraint revocation, exact model-facing evidence excerpts, bounded evidence batches and watermarks, and deterministic hard-bounded checkpoint reminders. Semantic state is the validated V2 recovery fact source; compatibility goal/constraint projections must match it, and the state is injected once per Turn instead of duplicating derived summaries in active history. Legacy V1 active snapshots migrate only as low-confidence uncertainties, are atomically archived as redacted paginated transcript evidence, and remain untouched when the first V2 reminder cannot expose every migrated fragment. Also add a fail-closed capability manifest, safe debug snapshots, and a real Ink PTY performance harness with optional fail-closed baseline comparison.

  Without a durable transcript store, legacy V1 checkpoints now remain active instead of being upgraded into V2 state whose source evidence could not be recovered.

  Keep explicit Skill bodies scoped to the active turn, and persist only lightweight Skill references. Bound and redact durable Tool evidence, prune it by age and per-thread quota, and require explicit host authorization before JSON-RPC clients can request the retained raw/input projection.

  Stream provider reasoning into a separate, non-persisted Ink thinking block and show responsive per-phase turn status above the prompt without conflating model wait, reasoning, reply, or tool activity.

  Make schema-constrained compaction configurable through `runtime.compaction.timeout-ms`, `runtime.compaction.max-output-tokens`, and an optional `runtime.compaction.thinking-level` override. Compaction now defaults to a 120-second provider budget and 8192 output tokens, inherits the runtime thinking level through AI SDK's unified reasoning semantics where supported, keeps Qwen's required structured-output thinking override, reports phase timings in verbose mode, and recognizes xAI's non-streaming output-limit response without weakening fail-closed history and checkpoint semantics.

### Patch Changes

- [#163](https://github.com/steveoon/roll-agent/pull/163) [`b89325c`](https://github.com/steveoon/roll-agent/commit/b89325c373f1b62b21b089e0a358d244acd33730) Thanks [@steveoon](https://github.com/steveoon)! - Serialize concurrent `roll agent install` calls with an owned sibling lock while keeping npm's final prefix stable, and clean up only directories owned by a failed invocation.

- Updated dependencies [[`7a14d26`](https://github.com/steveoon/roll-agent/commit/7a14d2667e2bc92297279ea64d415f61e8c68236), [`692b351`](https://github.com/steveoon/roll-agent/commit/692b351d91dad93909971cff8c1bcf641db562a5), [`ade7265`](https://github.com/steveoon/roll-agent/commit/ade7265993a3755795e7c46f86119818aa5c9874)]:
  - @roll-agent/runtime@0.8.0

## 0.19.0

### Minor Changes

- [#146](https://github.com/steveoon/roll-agent/pull/146) [`d5cfdd0`](https://github.com/steveoon/roll-agent/commit/d5cfdd051110b58d4ab46ea0656ceb6316f9b3bf) Thanks [@steveoon](https://github.com/steveoon)! - Add the on-demand `roll ui` local configuration console with schema-derived forms, safe YAML editing, secret redaction, revision checks, and runtime activation planning.

  Expose typed Agent environment metadata so both the CLI and configuration UI can reuse the same declarations.

  Agent env declarations now fail closed: omitting `secret` is equivalent to `secret: true`, so authors must mark non-sensitive fields explicitly with `secret: false`.

  Harden managed Agent activation with OS process-start identities so stale or legacy PID metadata fails closed instead of signaling a reused PID.

### Patch Changes

- [#145](https://github.com/steveoon/roll-agent/pull/145) [`66dec47`](https://github.com/steveoon/roll-agent/commit/66dec47b70c6576877352bc6b498851863913e04) Thanks [@steveoon](https://github.com/steveoon)! - `roll chat` Ink 欢迎 banner 增加一次性 logo 入场揭示动画（缓动 + 光刃前沿），播完定格进 Static，不影响长会话流式输出重绘。

- [#146](https://github.com/steveoon/roll-agent/pull/146) [`a8f68d2`](https://github.com/steveoon/roll-agent/commit/a8f68d2f9ca2d51a9aa417752982d0e2d9621fc3) Thanks [@steveoon](https://github.com/steveoon)! - Fix multi-turn `roll chat` failures against OpenAI-compatible Responses endpoints by replaying
  conversation history instead of relying on server-stored response item IDs.
- Updated dependencies [[`d5cfdd0`](https://github.com/steveoon/roll-agent/commit/d5cfdd051110b58d4ab46ea0656ceb6316f9b3bf)]:
  - @roll-agent/runtime@0.7.1

## 0.18.0

### Minor Changes

- [#142](https://github.com/steveoon/roll-agent/pull/142) [`99bab1b`](https://github.com/steveoon/roll-agent/commit/99bab1b2f4ec3f1ade87a3024abd3197d7a4d05a) Thanks [@steveoon](https://github.com/steveoon)! - 在 Windows PowerShell 7+ 上启用 `roll chat` 会话式长命令执行，新增有界的 `exec_list`
  恢复入口，并补全跨轮轮询、本轮 Esc 中断、轮超时保活与可等待的关闭清理语义。
  无法确认进程树已清理的会话会显式返回 `cleanup-failed`，并在读取该终态前继续占用会话名额。

### Patch Changes

- Updated dependencies [[`99bab1b`](https://github.com/steveoon/roll-agent/commit/99bab1b2f4ec3f1ade87a3024abd3197d7a4d05a)]:
  - @roll-agent/runtime@0.7.0

## 0.17.0

### Minor Changes

- [#140](https://github.com/steveoon/roll-agent/pull/140) [`103ab9d`](https://github.com/steveoon/roll-agent/commit/103ab9d8aa76954fc23727fb8fea67dd013b5970) Thanks [@steveoon](https://github.com/steveoon)! - `roll chat` 新增可恢复上下文的 Esc 中断协议，并让已安装 skill 的脚本路径与进程退出状态可判定。
  - Ink 执行态支持 legacy VT 与 kitty keyboard 编码的 Esc 中断；工具确认框中的 Esc 仍只拒绝当前工具。
  - 取消事件区分 user / timeout / runtime，保留已经完成的 AI SDK steps 与取消标记，避免 UI 历史存在但下一轮模型上下文丢失。
  - 用户取消会在模型两次后台任务轮询之间 interrupt 当前会话的 exec 进程；若进程在 grace window 内未退出，会升级为 terminate，避免管理器清空后遗留失联进程；服务端另提供 `session.close` 做完整资源释放。
  - turn timeout 使用 Roll 自有 abort reason，provider 网络超时仍按真实错误上报，不再被误判成整轮 300000ms 超时。
  - `roll__skill` 返回 canonical `SKILL_ROOT`，相对脚本与 reference 统一从该目录解析，不再猜测 `.roll`、`.claude` 或其它安装位置。
  - reference 加载不再为取得根路径重复读取 `SKILL.md`，并区分“skill 不存在”和“reference 不存在”。
  - `roll__skill` 列出的 references 相对路径在 Windows 上也统一为正斜杠 canonical 形式，模型回传两种分隔符均可解析。
  - shell 结果显式标记 abort / timeout；后台 exec 仅在用户主动取消时中断当前会话，运行时总超时不会误杀已后台化任务。

- [#140](https://github.com/steveoon/roll-agent/pull/140) [`103ab9d`](https://github.com/steveoon/roll-agent/commit/103ab9d8aa76954fc23727fb8fea67dd013b5970) Thanks [@steveoon](https://github.com/steveoon)! - `roll chat` Ink 输入框支持完整光标编辑（readline-lite），Windows 与 macOS 键位同时生效。
  - 新增 grapheme-aware 纯函数编辑模型 `line-buffer`（基于 `Intl.Segmenter`），所有插入与删除在文本拼接后重新归一光标边界，汉字、emoji ZWJ 序列、组合字符不会被劈半；显式多行草稿支持行间 ↑/↓ 移动并按终端显示宽度列记忆 goal column。
  - 新增数据驱动键位绑定表 `editor-keymap`：←/→ 移动、Home/End 与 Ctrl+A/E 行首行尾、Ctrl+←→（Windows 习惯）与 Option+←→（macOS 双编码 ESC b/f 与 CSI 1;3）词跳转、Ctrl+W/Option+Backspace 删词、Ctrl+U/K 删到行首/行尾。平台差异是同一语义命令的多条绑定数据，无平台探测分支。
  - 光标以反色渲染于所在字符，替换原行尾装饰性假光标；普通输入、IME 多字符与粘贴均插入在光标处。
  - 行为变化：Delete 键（`ESC[3~`）从等价退格改为正向删除（光标在末尾时为 no-op）；启用 bracketed paste（Ink `usePaste`）后粘贴含换行的文本会整段插入光标处，不再触发提交。不支持 bracketed paste 的终端维持原行为。
  - slash 弹窗激活时 ↑/↓/Tab 仍优先服务候选选择；Shift+Tab、Alt+./,、Ctrl+J 换行与 kitty 协议残留过滤等既有行为不变。
  - `displayWidth` 从 `markdown.ts` 抽至独立 `display-width.ts`，统一使用与 Ink 相同的 grapheme-aware terminal width 语义，修正 emoji modifier、ZWJ、旗帜与 emoji presentation 的列宽；Markdown 表格、状态栏、命令列表截断和纵向光标共享同一算法。
  - CI `windows-shell-smoke` 新增 display-width / line-buffer / editor-keymap / text-prompt 四个测试文件，宽度与键位测试（legacy VT 与 kitty 双编码）在 windows-latest 真实运行。
  - ↑/↓ 以草稿中的显式换行为行边界；终端自动软折行不参与光标行模型。

- [#140](https://github.com/steveoon/roll-agent/pull/140) [`62ff3f9`](https://github.com/steveoon/roll-agent/commit/62ff3f9e00115f93bb0a2becf0f214636932decb) Thanks [@steveoon](https://github.com/steveoon)! - MCP Sampling 复用 `runtime.thinking-level` 全局配置：子 Agent 借用指挥官 LLM 推理时（`roll ask` / `roll run` / `roll chat`），reasoning/thinking effort 使用同一档位映射。
  - `resolveLLMCall` 对 `sampling` purpose 注入与 `chat` 相同的 `thinkingProviderOptions`；`ask` / `run` 构造 sampling model 改走统一解析入口。
  - `ConversationEngine` 把初始档位传给子 Agent Sampling；Ink TUI 的 `/think`、`/effort` 与快捷键切档后，主会话和已缓存 MCP 连接的后续 Sampling 请求同步更新，新接入 Agent 也使用最新档位。
  - Sampling 严格保留子 Agent 请求的 MCP `maxTokens` 上限，不会为了 provider thinking budget 静默扩大答案长度。
  - 行为变化：Sampling 此前不带 thinking 配置（走 provider 默认），现在默认跟随配置档位（默认 `medium`；Qwen 为 `enableThinking + 8192 thinkingBudget`）。如需关闭，设 `runtime.thinking-level: off` 或在交互会话中执行 `/think off`。

### Patch Changes

- Updated dependencies [[`103ab9d`](https://github.com/steveoon/roll-agent/commit/103ab9d8aa76954fc23727fb8fea67dd013b5970), [`62ff3f9`](https://github.com/steveoon/roll-agent/commit/62ff3f9e00115f93bb0a2becf0f214636932decb)]:
  - @roll-agent/runtime@0.6.0

## 0.16.0

### Minor Changes

- [#136](https://github.com/steveoon/roll-agent/pull/136) [`ea76679`](https://github.com/steveoon/roll-agent/commit/ea76679d8c390570b7baffef507579bda2058eb5) Thanks [@steveoon](https://github.com/steveoon)! - `roll agent install` 同名冲突改为显式授权替换，防止静默覆盖本地/Git 来源的 Agent 注册。
  - 同名 Agent 已通过 `local-path` / `git` 等非 npm 来源注册时，安装默认失败并给出两条出路：`roll agent remove <name>` 或新增的 `--force` 标志（确认风险后替换为 npm 安装）
  - catalog 短名安装在 npm download 前预检冲突，零副作用提前失败；非 catalog 包在 discover 后拦截，并清理本次新建的安装目录，不留孤儿目录（既有目录如 npm 升级场景不受影响）
  - `roll setup` 向导对「已通过其他来源注册」的官方 Agent 维持替换语义（选项文案已明示），自动授权替换；chat 会话内 `roll__agent_install` 不授权替换，冲突时如实返回失败原因与终端处理指引
  - 替换在线 core-managed 旧 Agent 且新版本未随即启动（缺必填 env 或 `--no-start`）时，优雅停止旧进程并将注册状态归位 idle，不再遗留运行旧代码的孤儿进程；setup 阶段失败同样停止旧进程
  - 修正 `roll agent install --start` 帮助文案与默认语义相反的问题（默认自动启动，`--no-start` 跳过）

- [#136](https://github.com/steveoon/roll-agent/pull/136) [`cf271e4`](https://github.com/steveoon/roll-agent/commit/cf271e45b7cb6a57c2ee66e97f73600440835491) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 支持新设备 onboarding：启动引导 + 会话内安装官方 Agent。

  **启动引导（core）**：TTY 下 `roll chat` 检测到 LLM 未配置完成（provider 缺失、apiKey 为空或仍是未解析的 `${ENV_VAR}` 占位符）时，询问是否进入初始化向导（配置 LLM + 可选多选安装官方 Agent），完成后重新加载配置直接进入对话；拒绝、非 TTY、`--json`、`--server` 不进向导，直接报错并区分「provider 未配置」「apiKey 未配置」「apiKey 占位符未解析」三类原因（`--server` 与交互模式共用同一就绪判定）。

  **会话内安装（runtime + core）**：
  - 新增内建 `roll__agent_install` 工具，输入 schema 从官方 catalog 短名派生（`z.enum`，不接受任意 npm 包名）；catalog 为空时不注册
  - **强制确认门**：policy `deny` 可拒绝，但任何放行配置（含 `auto`）都仍需用户界面确认——安装会执行 npm install，policy 只能收紧不能绕过；确认 UI 复用现有 confirmation-required 事件链，`--json` 模式自动拒绝
  - chat 内安装固定 `skipBrowserSetup`（规避 turn 超时），结果附终端补装命令与缺失 env 清单；启动走与 CLI 安装同一状态机（`installAgent` autoStart：starting → online/error + 失败清理），不经引擎隐式保活路径
  - **会话内热刷新**（仅限新安装的 Agent）：安装成功后引擎连接新 Agent（`prepareAgentRefresh`）、会话合并新工具集 + 重建 skill library + 更新 system prompt（`applyAgentRefresh`），新工具从下一轮对话可用，无需重启会话
  - system prompt 新增条件段：无已注册 Agent 时向模型注入官方可装清单与"须经用户同意才安装"的纪律；有 Agent 后该段自动消失
  - 已知限制：会话内重装**已接入**的同名 Agent 时不热替换旧连接（MCP client 按名缓存），注册层仍幂等（store replace），工具结果如实提示"更新需重启 roll chat 生效"；Ink banner 的 agent 计数与 slash 补全列表为会话挂载时快照，重开会话后一致

  引擎测试封闭性不变：`explicitSources` / `explicitAgents` 路径不启用安装工具，现有测试行为零变化。

- [#136](https://github.com/steveoon/roll-agent/pull/136) [`cf271e4`](https://github.com/steveoon/roll-agent/commit/cf271e45b7cb6a57c2ee66e97f73600440835491) Thanks [@steveoon](https://github.com/steveoon)! - 配置发现与写入逻辑统一到 `~/roll.config.yaml` 全局兜底，修复"配置目录级 vs 数据全局级"的旅程错位。
  - **发现链**：cwd 向上查找不变（项目级配置仍优先），新增最终兜底 `~/roll.config.yaml`——在 home 之外的目录也能找到全局配置
  - **写入**：`roll config init` / `roll config setup` / `roll setup` / chat 启动向导在未发现任何已有配置时，统一写入 `~/roll.config.yaml`（原为写入当前目录，导致换目录后"配置丢失"、agent 全局注册但 env 随目录失效）；已发现配置时仍写回原位置
  - 测试基建：config 相关测试全部隔离 `$HOME`，避免读写开发机真实全局配置

- [#136](https://github.com/steveoon/roll-agent/pull/136) [`cf271e4`](https://github.com/steveoon/roll-agent/commit/cf271e45b7cb6a57c2ee66e97f73600440835491) Thanks [@steveoon](https://github.com/steveoon)! - 新增官方 Agent Catalog 声明层，解决新设备"不知道有什么可装"的发现断裂。
  - `registry/catalog.ts`：内置官方 agent 清单（browser-use、smart-reply、reply-policy-tuner、octopus），单一数据源供 CLI 短名安装 / `roll setup` / chat onboarding 后续消费；`getAgentCatalog(config?)` 预留企业私有 catalog 合并点（本期不实现 schema）
  - `registry/catalog-discovery.ts`：**动态 catalog 发现**——`npm search` 扫描 `@roll-agent` scope，按 `package.json#rollAgent` manifest 判定"可安装 agent"（sdk/core 等非 agent 包自动排除），`npm view` 补齐描述；短名从包名派生（去 scope 与 `-agent` 后缀，冲突回退完整名）；结果缓存 `~/.roll-agent/catalog-cache.json`（TTL 24h，按 `install.registry` 隔离——registry 变更后缓存视为 miss，私有 registry 发现的条目不会泄漏到其他 registry 环境），与内置清单合并（内置元数据优先），离线/失败降级缓存→内置。CLI 命令（`agent install`/`list --available`/`setup`）走缓存优先并可联网刷新；chat 引擎只读缓存，启动不被网络阻塞
  - `roll agent install <短名>`：支持 `browser-use` / `browser-use@0.21.1` 等短名与短名带版本解析为完整 npm spec，命中时 stderr 明示解析结果；非 catalog 输入行为不变
  - `roll agent list --available`：列出 catalog 中可安装 agent 及安装状态（未装 / 已装版本 / 其他来源已装）、npm latest 版本（复用 update-check 24h 缓存，离线降级 unknown）与必需环境变量摘要；`--json` 输出结构化数组

- [#136](https://github.com/steveoon/roll-agent/pull/136) [`3044cab`](https://github.com/steveoon/roll-agent/commit/3044cabc6d35729d06ef434724a34121fc139d01) Thanks [@steveoon](https://github.com/steveoon)! - 新增内建 shell 工具，让 roll chat 能在本机执行 shell 命令，解锁"脚本编排型 skill"（如 roll-zhipin-unread-reply）在会话中的执行。macOS/Linux 注册 `roll__bash`，Windows 原生在检测到 PowerShell 7+ 时注册 `roll__powershell`。

  设计借鉴 codex 的 shell 工具：单字符串 `command` + `workdir`（禁 cd）+ `timeout_ms` 参数；两阶段输出截断（捕获期硬字节帽 + 排干防死锁，模型侧保头尾中间截断）；超时/中止杀整个进程组并归一 exit 124；`tool-output-delta` 流式事件（限流）在 Ink TUI 与基础 REPL 实时渲染输出尾行。

  **安全姿态（默认关闭，`runtime.shell.enabled`）**：
  - shell 命令一律标记 `destructiveHint`，因此无论 `runtime.approval.default` 是 `guarded` 还是 `auto` 都需人工确认；只有显式配置 `runtime.approval.overrides: { "roll.bash": "auto" }` 或 `{ "roll.powershell": "auto" }` 才允许无确认执行。无策略时 fail-closed 强制确认。
  - 审批 UI（Ink + 基础 REPL）完整展示 `command`（不截断）/ `workdir`（解析为绝对路径）/ `timeout_ms`，用户能看清将要执行的完整命令再决定。
  - 命令继承 roll 进程的全部环境变量（含 API key），等同于用户本人开 shell；风险由审批门控制，工具描述已注明。
  - 单条命令有效超时取 `min(timeout_ms, maxTimeoutMs, turnTimeoutMs)`，保证不会因超过整轮预算被 turn abort 突兀杀掉。

  Windows session exec 暂不支持；审批记忆、沙箱、跨会话持久化审批规则留作后续版本。

- [#136](https://github.com/steveoon/roll-agent/pull/136) [`3044cab`](https://github.com/steveoon/roll-agent/commit/3044cabc6d35729d06ef434724a34121fc139d01) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 的内建 POSIX shell 能力新增两项（在 T0 `roll__bash` 基础上）：

  **T1a — 命令分类器（`runtime.shell.auto-approve-safe`，默认开启）**

  纯 JS 规则分类器把 POSIX 命令分为 known-safe / dangerous / unknown。known-safe 只读命令（`ls`/`cat README.md`/`git status`/`grep -r TODO src` 等）自动免确认执行，dangerous（`rm -rf`、`sudo`）与 unknown 仍需人工确认。设计借鉴 codex 的白名单 + 逐命令 flag 审计（`find` 拒 `-exec`/`-delete`、`git` 只放行只读子命令并拦全局 `-c`/`--git-dir`、`sed` 仅 `-n Np`、`base64` 拒写文件等），复合命令用保守词法方案（含 `$`/反引号/重定向/子 shell 等危险元字符即降级为 unknown）替代 tree-sitter，误判方向永远偏向"更保守 → 走确认"。Windows PowerShell 本批不启用安全白名单，命令全部按 unknown 走确认门。

  免确认有**工作区边界**：吃路径的命令出现绝对路径、`~` 或 `..` 参数（如 `cat ~/.ssh/id_rsa`、`find / -name x`、`rg secret /Users/x`）即降级 unknown 走确认，`grep`/`rg` 的 pattern 参数与 `echo` 等非文件命令豁免以避免误报；`workdir` 参数逃出会话根目录同样强制确认。分类器经 config→engine→session 注入，one-shot 与 session exec 显式共用同一个 effective classifier，避免两处 toolset 的兜底差异改变审批行为；gate/policy 零改动。关掉 `auto-approve-safe` 回归 T0 的默认逐条确认，显式 approval override 仍优先。

  **T2 — 会话式执行（`runtime.shell.session`，默认关闭）**

  新增两个 POSIX 内建工具 `roll__exec_command` + `roll__exec_poll`，解决长脚本（如 zhipin `reply-unread-safely.sh`，几十秒到几十分钟）被单轮 `turnTimeout` 杀掉的问题。`exec_command` 后台启动命令、等待一个 yield 窗口后返回：进程结束则给退出码，未结束则返回 `session_id`；`exec_poll` 用该 id 空轮询续查进度、读退出码，或发送 Ctrl-C 哨兵（U+0003）中断。借鉴 codex `unified_exec` 的 yield-then-return-partial 与后台隐式化，采精简版：pipe 会话（不引 node-pty native 依赖）、会话池只回收已退出槽（满则拒绝，不杀活进程）、head+tail 缓冲、机器可读干净环境（`NO_COLOR`/`TERM=dumb`/`PAGER=cat`）。

  **关键安全与生命周期**：会话进程绝不绑 turn 的 abortSignal，得以跨轮存活突破 `turnTimeout`；`exec_command` 走与 bash 同一套 gate（`--server` 下需 `runtime.approval.overrides: { "roll.exec_command": "auto" }` 显式授权），`exec_poll` 只轮询/中断不过 gate；session exec 只在交互 REPL 与 `--server` 长驻模式注册——单条消息 / `--json` 单轮的会话随进程结束，不提供该工具，避免返回一个立即失效的 running session id；`AgentSession.abort()` 与 `roll chat` 退出的 finally 都会 `terminateAll()`（SIGTERM→SIGKILL 升级）杀掉背景进程组，杜绝 detached 进程残留。Windows 原生暂不注册 session exec，避免给出当前无法可靠维护的后台 PowerShell 会话语义。

  审批记忆（本会话记住此命令）、沙箱、跨会话持久化审批规则列为后续阶段。

- [#136](https://github.com/steveoon/roll-agent/pull/136) [`cf271e4`](https://github.com/steveoon/roll-agent/commit/cf271e45b7cb6a57c2ee66e97f73600440835491) Thanks [@steveoon](https://github.com/steveoon)! - 新增 `roll setup` 一键初始化命令，串起新设备 onboarding 全流程：LLM 配置 → 安装网络（可选）→ 官方 Agent 多选安装（来自 catalog，标注已装/可更新状态）→ 缺失环境变量引导 → `roll doctor` 检查摘要。
  - 全程 clack 交互（stderr），已有配置时询问是否重配；任一环节取消即退出，agent 安装失败不阻断后续环节
  - `installAgent()` 在启动前检查必填环境变量：core-managed Agent 缺 env 时跳过自动启动（不再硬启动失败），返回 envReport 交由调用方引导配置，setup 配置后提示 `roll agent start`；chat onboarding 对缺 env 的已装 Agent 输出配置提示，结束语引导 `roll setup` / `roll doctor` 补全检查
  - `setupLlm` / `setupInstall` / `setupAgentEnv` 成功消息明示配置写入路径（新设备通常为 `~/roll.config.yaml`）
  - 所有 setup 入口在消费交互输入前检查已知 breaking config migration，并引导先运行 `roll config migrate`；无迁移时仍允许向导修复不完整的目标配置段。`config migrate` 会先校验迁移结果，再创建 `.bak` 和写回原文件
  - 修复 clack text 输入 `required + defaultValue` 组合下默认值不可用的问题：此前直接回车报「此项不能为空」且看不到默认值；现在空输入回退 defaultValue，且默认值兜底显示为 placeholder（影响 setup 的 model、fetch-retries 等所有带默认值的必填输入）
  - 新增 `roll config setup shell` 模块：交互式配置 `runtime.shell`（chat 内建 shell 工具开关、POSIX 安全命令自动放行、session exec），并挂入 `roll setup` 编排为可选步骤；`roll config setup bash` 保留为兼容 alias，但写入新字段。所有默认值保持「关」，开启必须显式选择。同步把 `runtime.shell` 段补进 config key-codec，修复 `config set/get` 对该段 kebab-case 键名不转换的问题
  - 复用既有模块：`roll config setup` 的 llm/install/agent-env 向导函数（本次导出）、catalog 可用性检查、doctor 命令
  - 前置重构：`roll agent install` 的安装编排抽为 `registry/install.ts` 的 `installAgent()`——纯函数化（不写 exitCode、不直接打日志），进度经 reporter 事件回调（step/info/warn/success/retry），失败返回 `{ ok: false, step, message, retryCommand? }` 六阶段状态机（resolve/download/discover/setup/register/start），协作函数全部可注入测试；CLI 命令变薄壳，行为与输出保持不变
  - `roll agent add` / `roll agent install` 的安装后 env 引导抽为共享 `agent-env-guidance.ts`

- [#136](https://github.com/steveoon/roll-agent/pull/136) [`cf271e4`](https://github.com/steveoon/roll-agent/commit/cf271e45b7cb6a57c2ee66e97f73600440835491) Thanks [@steveoon](https://github.com/steveoon)! - 新增 `roll skills install <source>`：把 skill 安装到 orchestrator（Claude Code / Codex / 通用 `.agents`）的 skills 目录，打通新设备上外部编排器获取 roll-core 等 skill 的路径（企业内部 repo 分发，不经公开 npm）。
  - source 支持本地目录（直含 SKILL.md 或多 skill 子目录集合）与 Git 仓库 URL（克隆到 `<dataDir>/skill-repos/`，重复安装自动 pull）
  - 目标解析：`--dir` 自定义目录 > `--target claude-code,codex,agents|all` > TTY 交互多选（默认勾选检测到使用痕迹的 orchestrator）> 非交互报错；`--project` 切换到项目级目录（如 `.claude/skills`）
  - 安装即托管：重复安装先删目标目录再整目录复制（覆盖前警告列出将被覆盖项），`--skill` 可只装集合中的指定项，`--json` 输出结构化安装结果
  - SKILL.md frontmatter 校验 name/description 非空，无效项跳过并告警
  - 配套重构：git clone/pull 抽为共享 `cli/utils/git-source.ts`（`roll agent add` 改用，行为不变）；`ConfigPromptAdapter` 新增 `multiselect`；`expandTilde` 从 config loader 导出

- [#136](https://github.com/steveoon/roll-agent/pull/136) [`cd499cd`](https://github.com/steveoon/roll-agent/commit/cd499cdbf88124b6a7460ab1ff93e7805ddd6b7c) Thanks [@steveoon](https://github.com/steveoon)! - 新增 `ShellProfile` 抽象并落地 Windows 原生 PowerShell 7 one-shot 支持。
  - macOS/Linux 继续使用 POSIX profile，工具名保持 `roll__bash`，审批 key 保持 `roll.bash`，session exec 继续只在 POSIX 注册。
  - Windows 只在检测到 `pwsh` 主版本 >= 7 时注册 `roll__powershell`，审批 key 为 `roll.powershell`；探测会把 PATH 与标准 Program Files 中完整限定的候选解析并缓存为绝对 `pwsh.exe`，拒绝 cwd/相对 PATH 候选。候选按顺序惰性检查，首个通过即停止，版本探测共享 5 秒总预算。未检测到或版本过低时跳过注册并提示安装 `Microsoft.PowerShell`。
  - PowerShell 命令通过 `-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand` 执行，`EncodedCommand` 使用 UTF-16LE base64，审批 UI、分类器和日志仍展示编码前明文命令；wrapper 显式设置 UTF-8 输出，并把 cmdlet 错误与 native `$LASTEXITCODE` 传播为真实退出码。
  - Windows one-shot 不启用 detached 进程组，超时/中止使用 `SystemRoot\\System32\\taskkill.exe /PID <pid> /T /F` 清理进程树；`taskkill` 启动失败、非预期退出或超时会触发根进程强制终止兜底（退出码 128 视为目标进程已退出的正常竞速，不触发兜底），清理仍无法确认时会返回明确错误且不无限等待。PowerShell 命令本批全部分类为 `unknown`，默认过确认门；显式 `roll.powershell` approval override 仍优先。
  - 过长的 PowerShell `EncodedCommand` 会在 spawn 前返回清晰错误，避免落到含糊的 Windows 命令行长度失败。
  - 配置 canonical 字段从 `runtime.bash` 迁移为 `runtime.shell`，迁移器支持自动改名、camelCase/kebab-case 语义等值双写删除 legacy、冲突双写阻塞，段内等值别名会在迁移时去重为单一键；`roll config setup shell` 成为新命令，`roll config setup bash` 保留兼容 alias。所有 setup 入口会在读取业务输入前提示先完成已知 breaking migration，避免输入到最后一步才被丢弃。
  - Windows 下 `roll config setup shell` 只引导 one-shot 开关，不再询问当前不会生效的安全命令自动放行和 session exec 选项。
  - CI 新增 `windows-latest` shell smoke，覆盖 profile 选择、PowerShell one-shot、配置迁移和 engine 注册。

### Patch Changes

- [#136](https://github.com/steveoon/roll-agent/pull/136) [`078922f`](https://github.com/steveoon/roll-agent/commit/078922fabef77703378079b1abe45cf5d3436b61) Thanks [@steveoon](https://github.com/steveoon)! - Fix official `octopus-agent` handling by supporting legacy mapped `roll-env-file` declarations in `roll doctor` and resolving catalog installs by skill name such as `octopus-agent`.

- [#136](https://github.com/steveoon/roll-agent/pull/136) [`cf271e4`](https://github.com/steveoon/roll-agent/commit/cf271e45b7cb6a57c2ee66e97f73600440835491) Thanks [@steveoon](https://github.com/steveoon)! - 统一 stdio 子 Agent 的环境变量继承口径：`buildStdioChildEnv` 现在始终继承宿主 `process.env`（config `agents.env` 同名项优先覆盖），与 core-managed spawn 行为一致。

  此前 stdio 子进程仅在 config 配置了至少一个 env 时才继承宿主环境，导致三处口径互相矛盾：env 检测（`inspectAgentEnvRequirements`）认可 shell 环境变量、`roll doctor` 运行态实测却报「运行态缺失」、且给 Agent 配置任意一个变量会隐式改变其他宿主变量的可见性（非单调）。统一后 shell 中已 export 的必填变量在运行态真实可用，doctor 对此类变量的结论从误报 fail（运行态缺失）修正为 warn（运行态漂移，提示尚未持久化到 YAML）；真实缺失仍照常报错。

- Updated dependencies [[`ea76679`](https://github.com/steveoon/roll-agent/commit/ea76679d8c390570b7baffef507579bda2058eb5), [`cf271e4`](https://github.com/steveoon/roll-agent/commit/cf271e45b7cb6a57c2ee66e97f73600440835491), [`3044cab`](https://github.com/steveoon/roll-agent/commit/3044cabc6d35729d06ef434724a34121fc139d01), [`3044cab`](https://github.com/steveoon/roll-agent/commit/3044cabc6d35729d06ef434724a34121fc139d01), [`cd499cd`](https://github.com/steveoon/roll-agent/commit/cd499cdbf88124b6a7460ab1ff93e7805ddd6b7c)]:
  - @roll-agent/runtime@0.5.0

## 0.15.0

### Minor Changes

- [#134](https://github.com/steveoon/roll-agent/pull/134) [`e50b434`](https://github.com/steveoon/roll-agent/commit/e50b434e82af9bea96018340feab1000ebb7fc69) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 接入 Agent Skills 标准生态 + 重写 system prompt 工具接地纪律（修复模型不调用工具却谎报完成）。

  **Skills 接入（对齐 `npx skills add` 标准范式）**
  - 零配置自动发现 canonical 路径：项目级 `.agents/skills/*/SKILL.md`（从 cwd 向上查找）与用户级 `~/.agents/skills/`，与 Claude Code / Codex / Cursor 等共享同一批已安装 skill；`skills.dirs` 配置可追加额外目录（支持"目录即 skill"与"skill 集合目录"两种布局）
  - 已注册 Agent 的 SKILL.md 一并纳入目录（agent > project > user > config 优先级去重），chat 模型首次能看到子 Agent 的业务流程指导
  - 渐进式披露：system prompt 只注入 name + description 目录，模型按需调用内建只读工具 `roll__skill` 加载完整 SKILL.md 正文；`reference` 参数可加载 `references/` 下的引用文件（含路径逃逸防护）
  - 手动指定：Ink TUI 的 `/` 弹窗合并展示内置命令与可加载 skill；`/skills` 列出全部 skill；`/<skill-name> [/<skill-name> ...] 用户请求` 会隐藏注入加载对应 skill 的接地指令。基础 REPL 同样支持 `/skills` 和 skill 前缀
  - 新增 `@roll-agent/core/skills/library`（`createSkillLibrary`）与 config `skills.dirs` 段（含 `roll config explain skills.dirs` 指引）

  **System prompt 重写（借鉴 Codex CLI 的 prompt 结构）**
  - 新增工具接地纪律：禁止虚构工具调用或其结果、没有成功工具结果不得声称操作完成、批量任务逐项真实执行并如实汇报成败、工具失败不得掩盖
  - 新增任务推进指导：持续推进直到完成或阻塞、默认实际执行而非只给分析
  - 保留原输出通道规则（thinking/text 分离、不复述输入）；`AgentSessionOptions` 支持 `systemPrompt` / `skillLibrary` 注入，`ConversationEngine` 自动组装

  **上下文压缩接地**
  - 压缩摘要的转写不再把工具结果渲染为 `[工具结果]` 占位符，改为携带成功/失败状态与截断摘录；摘要指令明确"只把有成功工具结果佐证的操作记为已完成"，防止编造的完成声明经压缩固化为事实

- [#134](https://github.com/steveoon/roll-agent/pull/134) [`e50b434`](https://github.com/steveoon/roll-agent/commit/e50b434e82af9bea96018340feab1000ebb7fc69) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 启动 banner（Roll Agent logo）。
  - 交互式 REPL 启动时显示 ROLL 块字符 logo（cyan→magenta 六档渐变），信息行以品红 `Roll Agent` 开头，跟随版本/模型/agent 数/skill 数与按键提示
  - 降级链：非 Unicode 终端（如 PowerShell 5.1 conhost）换 slant 斜体 ASCII 渐变版；窄于 28 列省略 logo 只保留单行信息；`--json`、单条消息与 `--server` 模式不显示
  - ink TUI 中 banner 作为首条 `<Static>` 历史项渲染一次即沉入滚动缓冲区；readline 回退模式输出到 stderr
  - 修复启动时 `^[[?0u` 字符泄漏（kitty 键盘协议查询响应在 raw mode 生效前被终端回显，且会破坏 ink 首帧渲染）：render 前预开 raw mode
  - 新增 `ConversationEngine.getContextSummary()` 公开 API，返回已连接 agent/tool/skill 计数

### Patch Changes

- Updated dependencies [[`e50b434`](https://github.com/steveoon/roll-agent/commit/e50b434e82af9bea96018340feab1000ebb7fc69), [`e50b434`](https://github.com/steveoon/roll-agent/commit/e50b434e82af9bea96018340feab1000ebb7fc69)]:
  - @roll-agent/runtime@0.4.0

## 0.14.1

### Patch Changes

- [#132](https://github.com/steveoon/roll-agent/pull/132) [`f0f1f68`](https://github.com/steveoon/roll-agent/commit/f0f1f6875a80743dac3bb8f31d1dffdfcd0d1ea8) Thanks [@steveoon](https://github.com/steveoon)! - chat TUI 渲染性能与 Windows legacy 终端体验修复（实测反馈：PowerShell 5.1 流式输出闪烁、emoji 方块）。
  - **历史区改用 ink `<Static>`**：已提交的对话历史只渲染一次并沉入滚动缓冲区，动态重绘区缩小到流式区 + 状态栏 + 输入框。修复 legacy conhost（PowerShell 5.1/cmd）上对话变长后触发 ink 整屏清除路径导致的持续闪烁；所有终端上长对话的重绘开销也大幅下降（含键击热路径的历史数组复制消除）
  - **emoji 字形降级**：`🧠`/`⏵⏵`/`🗜` 在不支持 Unicode 的终端（legacy conhost）降级为 `think`/`>>`/`*`，消除方块乱码；Windows Terminal 与 macOS 不受影响
  - **转写区内边距**：历史与流式内容统一 1 列水平缩进（工具行 3 列，流式活跃工具行对齐），输入框/确认框内边距由 1 列加宽到 2 列，hint 行随缩进对齐
  - **终端宽度为 0 的防御**：`stdout.columns` 报 0（conhost 窗口调整瞬间、部分 CI PTY）时不再逐字符竖排折行，回退 80 列
  - **流式提交零跳变**：live 区流式文本补上与历史 assistant 条目一致的上边距，提交瞬间文本不再垂直位移

- Updated dependencies []:
  - @roll-agent/runtime@0.3.0

## 0.14.0

### Minor Changes

- [#130](https://github.com/steveoon/roll-agent/pull/130) [`4025eb2`](https://github.com/steveoon/roll-agent/commit/4025eb23fa98ef5b9d5d8fee031c65598c656de9) Thanks [@steveoon](https://github.com/steveoon)! - chat 模式新增 Auto Mode，并重设计工具确认框。
  - **Auto Mode**：Shift+Tab 随时开关自动批准工具调用（backtab 与 kitty 协议编码均支持）。开启后确认（Yes/No）被自动批准不再打断执行；正在等待确认时按 Shift+Tab 会立即批准当前待决项并对后续生效（对齐 Claude Code 交互）。新增 `/auto` 命令（`on` / `off` / 无参切换）兜底部分终端拦截 backtab 的场景。开启时输入框 hint 与状态栏显示黄色 `⏵⏵ auto` 徽标（状态栏窄屏不丢弃该段）；每会话默认关闭，不持久化
  - **确认框重设计**：黄色圆角边框（延续输入框形状语言，避免确认时 footer 布局塌陷）；显示工具入参（经脱敏与 80 字符截断），不再盲批；新增快捷键提示行（含 Esc 取消与 Shift+Tab 说明）；`Y`/`N` 大写输入同样生效
  - 纯 UI 层实现：runtime 的 ToolPolicy 与 approve/reject 协议不变，policy `deny` 仍然直接拒绝

### Patch Changes

- [#130](https://github.com/steveoon/roll-agent/pull/130) [`ae1f7d5`](https://github.com/steveoon/roll-agent/commit/ae1f7d5f6f44db8b02a831e77f6e3a319e8fc838) Thanks [@steveoon](https://github.com/steveoon)! - Windows 兼容性加固（基于全库静态审计，报告见 docs/windows-compatibility.md）。
  - **stdio 子进程编码**：`buildStdioChildEnv` 注入 `PYTHONUTF8=1` / `PYTHONIOENCODING=utf-8`（可被 agent env 显式覆盖），消除 Windows 上 Python 子 Agent 按 locale 编码写 stdout 导致的中文乱码；非 Node Agent 接入文档补充 UTF-8 编码要求
  - **BOM 容忍**：registry 层读取 `package.json` / sidecar / agents.json 统一经 `readJsonFile`（strip UTF-8 BOM），修复 Windows 工具写入 BOM 后 `roll agent add` 报 `Invalid package.json` 的问题
  - **托管进程 spawn**：`process-manager` 切换 cross-spawn（Windows 上可解析 `.cmd`/`.bat` 启动命令，与 MCP SDK 行为对齐）并设置 `windowsHide`；`roll agent stop` 在 Windows 提示强制终止语义
  - **home 解析统一**：config 的 `~` 展开改用 `os.homedir()`（与 ThreadStore 一致，避免 Git Bash 下 `HOME`/`USERPROFILE` 不一致导致数据目录分裂），并支持 `~\` 前缀
  - **agents.json 原子写**：临时文件 + rename，避免崩溃时半截写入被静默清空
  - **chat spinner 降级**：不支持 Unicode 的终端（legacy conhost 等）自动从 braille 降级为 ASCII 帧

- Updated dependencies []:
  - @roll-agent/runtime@0.3.0

## 0.13.0

### Minor Changes

- [#128](https://github.com/steveoon/roll-agent/pull/128) [`2089a38`](https://github.com/steveoon/roll-agent/commit/2089a3878096b366f75e25f55b4c9f342bb50ed8) Thanks [@steveoon](https://github.com/steveoon)! - 升级 AI SDK 至 v7 线，新增 claude-sonnet-5 支持。
  - **依赖升级**：`ai` ^6.0.154→^7.0.9、`@ai-sdk/provider` ^3.0.8→^4.0.1、`@ai-sdk/anthropic` ^3.0.68→^4.0.4、`@ai-sdk/openai` ^3.0.52→^4.0.4、`@ai-sdk/deepseek` ^2.0.29→^3.0.2、`@ai-sdk/alibaba` ^1.0.17→^2.0.3。zod 保持 v3 不变。
  - **claude-sonnet-5**：新版 `@ai-sdk/anthropic` 完整识别 `claude-sonnet-5` / `claude-opus-4-8` / `claude-fable-5`（128k maxOutputTokens、结构化输出、adaptive thinking）；旧版会将其降级为未知模型（4096 tokens、无结构化输出）。
  - **类型跟随**：provider 接口 `LanguageModelV3`→`LanguageModelV4`、`SharedV3ProviderOptions`→`SharedV4ProviderOptions`；`ToolCallOptions`（已移除）→`ToolExecutionOptions<unknown>`。均为类型层面机械迁移，运行时行为不变。
  - **adaptive thinking 识别修复**：`claude-sonnet-5` / `claude-fable-5` 等无 minor 版本号的 model id 此前匹配不上版本正则，误走 `thinking: enabled + budgetTokens` 导致 API 400（该系模型仅接受 adaptive）；现已兼容无 minor 及带日期后缀的 id，日期段不再被误判为 minor 版本。

### Patch Changes

- [#128](https://github.com/steveoon/roll-agent/pull/128) [`2089a38`](https://github.com/steveoon/roll-agent/commit/2089a3878096b366f75e25f55b4c9f342bb50ed8) Thanks [@steveoon](https://github.com/steveoon)! - roll chat TUI 可读性优化（表格对齐、状态栏语义、取消痕迹）。
  - **表格对齐修复**：宽度计算改用 East Asian Width 近似（CJK/全角=2，`·`「」等窄符号=1，零宽字符=0），并按渲染后的 inline 文本测宽（不再把 `` ` ``/`**` 等 markdown 语法算进宽度）；分隔线与单元格等宽。CJK 表格从此不再错位。
  - **块级间距**：markdown 块之间加 1 行垂直间距，表格/段落/列表不再挤成一团。
  - **状态栏**：上下文段改为 `ctx 187.3k/200.0k (7% left)`，并按余量升级颜色（≤25% 黄、≤10% 红）；本轮用量明确标注 `turn in … out …`，不再与 session 累计混淆。非 TTY 的 usage line 同步此格式。
  - **取消/策略拒绝痕迹**：工具被用户取消或策略拒绝时，历史中记录 dim 的 `⊘ agent.tool 已取消/策略拒绝` 行（替代红色 ✗ 失败行），«已取消执行»正文降为 dim 系统样式，不再像模型回复。
  - **工具历史行带参数**：完成的工具行在名称后 dim 显示入参（沿用 80 字符截断与脱敏）。
  - **error/notice 悬挂缩进**：`✗`/`⚠` 消息换行后与正文对齐，不再顶格回绕。

- [#128](https://github.com/steveoon/roll-agent/pull/128) [`2089a38`](https://github.com/steveoon/roll-agent/commit/2089a3878096b366f75e25f55b4c9f342bb50ed8) Thanks [@steveoon](https://github.com/steveoon)! - 用量统计精度提升与 qwen think 标签泄漏修复。
  - **context window 表**：补 `claude-sonnet-5` / `claude-opus-4-7` / `claude-opus-4-6` 条目（均 1M，依据官方模型文档）。此前 `claude-sonnet-5` 落到通用 `claude` 兜底 200k，状态栏余量低报 5 倍。
  - **SessionTokenUsage** 新增 `cacheWriteTokens`（映射 AI SDK v7 `inputTokenDetails.cacheWriteTokens`，session 累计同步）；`message-finish` 事件新增 `outputTokensPerSecond`（取自 v7 finish-step performance stats）。
  - **状态栏**：`in` 段显示 cache write（`(+800 cached, +200 cache-write)`）；新增 `· N tok/s` 输出吞吐段。
  - **状态栏响应式两档**：按终端宽度自适应——宽度足够显示完整标签（`turn in … (+cached) out …`、`session …`、`(90% left)`）；不足时切紧凑档（`↑215.2k ↓307`、`Σ374.5k`、`43t/s`、ctx 去掉百分比括号）；仍不足按 tok/s → session → turn → think 优先级丢段，model 与 ctx 永远保留，不再出现中段截断。`formatTokens` 支持 M 单位并去除尾零（`1000.0k`→`1M`、`200.0k`→`200k`）。
  - **think 标签泄漏修复**：qwen 等模型将 `<think>` 推理内联在文本流中，当 thinking 跨越工具调用时开/闭标签被分到不同历史段，导致 `</think>` 字面量泄漏、推理文本按正文亮色渲染。`parseThinking` 兜底处理无开标签的闭标签；流式状态机跨段携带 think 开闭状态（提交时补 `<think>` 前缀，live 区同步）。

- Updated dependencies [[`2089a38`](https://github.com/steveoon/roll-agent/commit/2089a3878096b366f75e25f55b4c9f342bb50ed8), [`2089a38`](https://github.com/steveoon/roll-agent/commit/2089a3878096b366f75e25f55b4c9f342bb50ed8)]:
  - @roll-agent/runtime@0.3.0

## 0.12.0

### Minor Changes

- [#126](https://github.com/steveoon/roll-agent/pull/126) [`6dca5da`](https://github.com/steveoon/roll-agent/commit/6dca5da95d6e4cba20d8eeb8665127a0be3b9afd) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 交互式 TUI 改用 Ink 重写,并升级压缩保留与 token 用量展示(借鉴 codex CLI）。
  - **Ink TUI**：交互式 `roll chat`（TTY）改用 Ink 渲染——`<Static>` 承载已提交历史（进终端原生 scrollback，可上滚/选中），底部活区含常驻状态栏（model · % left · in/out/session · cached）、输入框与方向键工具确认。Ink 独占 stdin，消除了此前 readline↔clack 抢占 stdin 的问题。非 TTY、`--json`、one-shot `roll chat "<msg>"` 与 `--server` daemon 不加载 Ink，沿用既有顺序渲染与 readline 回退。
  - **压缩保留改 token 预算制**：新增 `runtime.compaction.keepRecentTokens`（默认 32000），从最新轮向旧累计保留——这是 soft budget，`keepRecentTurns` 作为**硬下限**：预算不足时仍至少保留 keepRecentTurns 轮（其中的超大工具结果由截断兜底）。摘要 prompt 改为「交接给另一个 LLM」的 checkpoint 框架。
  - **codex 风格 token 展示**：上下文占用显示「N% left」+ baseline headroom（小窗口自适应封顶），并透出 AI SDK 的 cached / reasoning token（`SessionTokenUsage` 新增 `cachedInputTokens` / `reasoningTokens`）。token 计算/格式化抽到共享 `token-format.ts`，TUI 状态栏与既有渲染器共用。

- [#126](https://github.com/steveoon/roll-agent/pull/126) [`e133e74`](https://github.com/steveoon/roll-agent/commit/e133e742cda9f2bca525c89ccd889af105aa1a00) Thanks [@steveoon](https://github.com/steveoon)! - roll chat 交互式 TUI 深化:resume 历史、带框输入、Shift+Enter 换行、thinking 控制、slash 自动补全。
  - **resume 显示历史**：`roll chat --last` / `--session` 现在把已存消息转换成历史渲染（user / assistant / 工具行带 ✓✗ / 压缩摘要折叠），不再空白进入会话。
  - **带框输入**：输入区改为圆角边框的多行 input，带常驻提示行（Enter 发送 · Shift+Enter/Ctrl+J 换行 · / 命令），随终端宽度自适应。
  - **换行键**：Enter 始终发送；Shift+Enter（kitty 键盘协议，支持的终端）/ Ctrl+J 换行 —— 用 Ink 原生 kitty 支持（`render` 的 `kittyKeyboard`），不支持的终端静默降级到 Ctrl+J。
  - **thinking/reasoning 控制**：`/think on|off`、`/effort low|medium|high` 与 Alt+./Alt+, 调级，状态栏常驻 `🧠 <level>`，默认 medium。按 provider 映射 `providerOptions`（anthropic thinking / openai reasoningEffort / qwen enableThinking / deepseek thinking），运行时可切换（新增 additive `AgentSession.setProviderOptions`）。新增 `runtime.thinkingLevel` 配置。
  - **slash 自动补全**：输入 `/` 弹出命令列表（`/compact`、`/think`、`/effort`、`/help`、`/exit`；↑↓ 选择 · Tab 补全 · Enter 执行 · Esc 取消）。退出改为 `/exit`（或 Ctrl+C），裸 `exit` / `quit` 不再触发退出而是作为普通消息发送，避免误退。
  - 非 TTY / `--json` / `--server` 路径不加载 Ink，也不会启用 kitty 键盘协议；但 chat runtime 仍会按 `runtime.thinkingLevel` 注入 provider thinking/reasoning 选项。

  说明：thinking 默认开（medium）是有意的产品决策（chat 场景推理通常带来更好回复）。若使用**非推理模型**或希望省 token，设 `runtime.thinking-level: off`。effort 在 Anthropic 4.6+ 映射为 adaptive thinking + effort，旧 Claude / qwen 映射为思考预算，openai 映射为 reasoningEffort（`off` 仅对支持 `none` 的模型发送），**deepseek 仅支持开/关**，effort 级别对其等价于「开」。

- [#126](https://github.com/steveoon/roll-agent/pull/126) [`6dca5da`](https://github.com/steveoon/roll-agent/commit/6dca5da95d6e4cba20d8eeb8665127a0be3b9afd) Thanks [@steveoon](https://github.com/steveoon)! - `roll chat` 增加 token 用量可见性与上下文自动压缩。
  - 每轮对话结束后默认显示 token 用量(本轮 in/out、session 累计、context 占用 %),不再需要 `--verbose`;`--json` 输出新增 `sessionUsage` 与 `contextWindow`。
  - 上下文接近模型 context window 时自动压缩(reactive:依据上一轮 provider 实测的 input tokens 判断,无需 tokenizer):默认把最早若干轮经 LLM 摘要折叠成一条 summary 并保留最近 N 轮原文,`runtime.compaction.strategy: truncate` 可改为零成本滑动窗口截断。
  - 压缩同时对保留轮内的超大工具结果(如 `browser_snapshot` 的完整 a11y 树)做内容截断,使含巨型工具输出的会话在压缩后真正回落到窗口内,而不是仅折叠最早几轮却仍然撑满。
  - 压缩进行中显示「压缩上下文中…」spinner,完成后汇报移除/保留条数与精简的工具结果数,避免长压缩看起来像卡死。
  - 若 provider 报 context 长度错误,当前轮会回滚用户输入并立即尝试压缩已持久化历史;摘要压缩失败时自动降级为 `truncate`,避免继续用未压缩历史重试。
  - REPL 支持 `/compact` 手动压缩,工具确认恢复为方向键选择(clack);runtime server 新增 `session.compact`;`runtime.compaction.enabled: false` 可关闭自动压缩。
  - context window 经 `runtime.context-window` 显式声明,未声明时回落内置模型表;无法识别时阈值自动压缩不可用,但明确的 context 长度错误仍会触发恢复性压缩。

  已知限制:压缩是 reactive 的(超阈值后下一轮才触发),单轮超大输入瞬时撑爆 context window 仍可能先触发一次 provider 报错,再由恢复性压缩在下一轮收敛。

### Patch Changes

- 静默 `roll chat` 自动启用 `node:sqlite` 时的实验特性提示,并在 `roll update` 遇到 `@roll-agent/*` 新包 registry metadata 短暂 `E404` 时重试安装。

  SDK：`defineAgent` 的 `logLevel` 现在支持从 `ROLL_AGENT_LOG_LEVEL` 环境变量读取(显式传入 > 环境变量 > 默认 `info`),便于在不改代码的情况下静默/调高子 Agent 日志。

- Updated dependencies [[`6dca5da`](https://github.com/steveoon/roll-agent/commit/6dca5da95d6e4cba20d8eeb8665127a0be3b9afd), [`e133e74`](https://github.com/steveoon/roll-agent/commit/e133e742cda9f2bca525c89ccd889af105aa1a00), [`6dca5da`](https://github.com/steveoon/roll-agent/commit/6dca5da95d6e4cba20d8eeb8665127a0be3b9afd)]:
  - @roll-agent/runtime@0.2.0

## 0.11.0

### Minor Changes

- [#124](https://github.com/steveoon/roll-agent/pull/124) [`9ec548f`](https://github.com/steveoon/roll-agent/commit/9ec548f3c909519175efdae9e4faa117246e4cc6) Thanks [@steveoon](https://github.com/steveoon)! - `roll chat` 从骨架填充为可用的多轮会话助手,并接入新增的 `@roll-agent/runtime` 对话引擎(首次发布 `0.1.0`)。

  新增 `@roll-agent/runtime`:
  - `ConversationEngine` + `AgentSession`:基于 AI SDK v6 `streamText` 的 agentic tool-calling loop,常驻 `McpClientManager` 连接池跨会话复用,流式 `SessionEvent`(含 token usage)
  - `ThreadStore`:`node:sqlite` 会话持久化(标题、消息历史、resume、级联删除)
  - `ToolPolicy` / `DefaultToolPolicy` / `ConfigurableToolPolicy` + `ApprovalGate`:写/发送类工具的人在环确认(token 扫描判定,可经 config 覆盖)
  - `RuntimeServer`:JSON-RPC over stdio daemon,供 GUI/前端接入

  `@roll-agent/core`:
  - `roll chat` 现已可用:多轮 REPL、`--session`/`--last` 续聊、`--list` 列出会话、`--json`、`--server` daemon;新会话自动以首条消息为标题
  - `exports` 扩展引擎层子路径供 runtime 复用;config 新增 `runtime` 段(`provider`/`model`/`maxSteps`/`threadsDir`/`approval`)
  - `bin/roll.js` 在本地源码树下自动补 `--experimental-sqlite` / `--experimental-strip-types`

### Patch Changes

- Updated dependencies [[`9ec548f`](https://github.com/steveoon/roll-agent/commit/9ec548f3c909519175efdae9e4faa117246e4cc6)]:
  - @roll-agent/runtime@0.1.0

## 0.10.1

### Patch Changes

- [#120](https://github.com/steveoon/roll-agent/pull/120) [`fa22c1e`](https://github.com/steveoon/roll-agent/commit/fa22c1e49ba9bd56166c5a53e2e9945794d53b08) Thanks [@steveoon](https://github.com/steveoon)! - Fix `roll update` for installed agents registered with a bare npm package name so it resolves the latest published version instead of reusing an old saved npm dependency range.

## 0.10.0

### Minor Changes

- [#109](https://github.com/steveoon/roll-agent/pull/109) [`4a57ae8`](https://github.com/steveoon/roll-agent/commit/4a57ae83fead389bf670099f1d11bc13c35f7a8f) Thanks [@steveoon](https://github.com/steveoon)! - 新增配置体验入口：
  - `roll config setup [llm|install|agent] [agent-name]`：使用交互式问答配置 LLM、npm install/update 网络参数和 Agent 环境变量，并在写入 `roll.config.yaml` 前创建备份。
  - `roll config explain [path]`：解释常用全局配置项和 `agents.env.<agent-name>`，Agent env 说明优先来自 Agent 的 `references/env.yaml` 声明。
  - `roll agent add` / `roll agent install` 在发现必填环境变量缺失时，会提示使用 `roll config setup agent <agent-name>` 和 `roll config explain agents.env.<agent-name>`。
  - `roll config setup` 在非交互式终端下直接报错并给出 `roll config set` / 手动编辑指引，不再进入会挂起的交互流程。
  - 配置 Agent 环境变量后，按 runtime ownership 提示生效方式（core-managed 需重启、external-managed 自行重启、on-demand 下次调用自动生效）。
  - LLM / Agent 的密钥若以明文（非 `${ENV_VAR}` 引用）写入，会提示改用环境变量引用并避免提交配置文件。
  - 已持久化的密钥类 Agent env 在重新运行 `roll config setup agent <agent-name>` 时支持回车保留当前值；用户取消向导时会返回非 0 退出码。
  - 默认模型 ID 更新为 `anthropic` -> `claude-sonnet-4-6`、`openai` -> `gpt-5.5`、`qwen` -> `qwen3.6-plus`、`deepseek` -> `deepseek-v4-flash`，并让 `setup` / `explain` / `init` 的默认值从同一份 `DEFAULT_CONFIG` 派生，降低说明文案和真实默认值漂移风险。

- [#109](https://github.com/steveoon/roll-agent/pull/109) [`91346ab`](https://github.com/steveoon/roll-agent/commit/91346abc74cec65b8b89b72f9cc1d713f3c18bbd) Thanks [@steveoon](https://github.com/steveoon)! - 增强 `roll agent install` / `roll update` 的网络韧性与跨平台（win-x64 / win-arm64 / macOS / Linux）兼容性，解决无 VPN、npm 官方源不稳定环境下的更新失败问题。
  - 新增 `install` 配置段（`roll.config.yaml`）：`registry`（显式 opt-in 镜像源，默认仍走 npm 官方源，不做隐式自动 fallback）、`fetchRetries`、`preferOffline`（默认关闭，避免更新时复用过期 npm 元数据）、`networkTimeoutMs`。通过独立的韧性 partial loader 加载，即使全局配置处于待迁移状态，安装/更新链路也保持可用；若 `install` 段自身非法，则中止安装/更新，避免静默换源。
  - 修复 `roll update` 在整体配置 YAML 不可读时无法 self-update 的回归：此时使用默认 `install` 配置继续更新；若配置文件可读但 `install` 段自身非法，仍中止更新并提示具体字段。
  - `core-managed` Agent readiness 等待默认值保持不变，同时支持通过 `ROLL_AGENT_READY_STARTUP_TIMEOUT_MS` / `ROLL_AGENT_READY_PROBE_TIMEOUT_MS` / `ROLL_AGENT_READY_INTERVAL_MS` 覆盖，便于测试和故障诊断场景缩短等待。
  - npm install / view 透传 `--registry`/`--fetch-retries`/`--prefer-offline`/`--no-audit`/`--no-fund`；安装命令在网络/超时类错误上做整体重试（次数随 `fetchRetries` 增长，上限 3 次，带退避）。
  - 网络错误友好化：识别 `ETIMEDOUT`/`ECONNRESET`/`ENOTFOUND` 等错误码与超时被 kill 的进程，给出中文提示并引导配置 `install.registry` 镜像源；配置自定义 registry 时在日志高可见提示当前源。
  - 修复 `execFile` 默认 1MB `maxBuffer` 隐患：弱网下 npm/Playwright 大量日志可能超限导致“安装其实成功却被误判失败”，统一放大缓冲上限。
  - Windows 子进程封装改用 `process.env.ComSpec` 解析 shell（兼容 win-x64 / win-arm64 及定制 shell 路径），回退 `cmd.exe`。

  不触碰发布供应链防护（`pnpm-workspace.yaml` 的 `minimumReleaseAge`/`blockExoticSubdeps`、release workflow、tarball 审计），镜像源切换仅作用于终端用户安装侧且为显式 opt-in。

## 0.9.0

### Minor Changes

- [#102](https://github.com/steveoon/roll-agent/pull/102) [`ba1c045`](https://github.com/steveoon/roll-agent/commit/ba1c045008316a33e6f482efcedeaa6991fda3ea) Thanks [@steveoon](https://github.com/steveoon)! - Add per-instance browser profile colors for managed multi-browser runtimes.

- [#102](https://github.com/steveoon/roll-agent/pull/102) [`ba1c045`](https://github.com/steveoon/roll-agent/commit/ba1c045008316a33e6f482efcedeaa6991fda3ea) Thanks [@steveoon](https://github.com/steveoon)! - Add instance-level browser stop commands that close managed browser runtimes without stopping browser-use-agent.

## 0.8.0

### Minor Changes

- [#100](https://github.com/steveoon/roll-agent/pull/100) [`4ed7e58`](https://github.com/steveoon/roll-agent/commit/4ed7e584d6a0c12586cb5e0783005d9823c36a2e) Thanks [@steveoon](https://github.com/steveoon)! - Add `roll browser clear-data` to dry-run or remove configured browser profile and session data.

- [#100](https://github.com/steveoon/roll-agent/pull/100) [`fd4917d`](https://github.com/steveoon/roll-agent/commit/fd4917d6720fd76a4b8a4f1e466ca3fa6d7ecc26) Thanks [@steveoon](https://github.com/steveoon)! - Add managed multi-browser instance support with per-instance runtime config, status reporting, profile labeling, and adaptive visible window tiling for browser-use workflows.

## 0.7.1

### Patch Changes

- [#98](https://github.com/steveoon/roll-agent/pull/98) [`1431557`](https://github.com/steveoon/roll-agent/commit/14315578effb9f8f2f035b5225b9f4904ffd7fe7) Thanks [@steveoon](https://github.com/steveoon)! - Add browser foreground policy control for native CDP interactions.

  Browser security config now supports `foregroundPolicy` with a default of `when-minimized`, so native browser actions only call `Page.bringToFront` when the target Chrome window is minimized. `browser-use-agent` applies the policy across generic ref actions and Zhipin native tools, and browser diagnostics now report the effective policy.

## 0.7.0

### Minor Changes

- [#91](https://github.com/steveoon/roll-agent/pull/91) [`e84cba2`](https://github.com/steveoon/roll-agent/commit/e84cba281b5f5a999577175db296a48e843eeff9) Thanks [@steveoon](https://github.com/steveoon)! - Add browser security policy and browser-use tool confirmation policy.
  - Add env-driven browser hard boundaries for domain allowlists, action policy decisions, and output caps.
  - Add browser-use tool-level policy with one-time approval tokens for confirm-gated tools.
  - Gate `zhipin_send_prepared_reply` with non-consuming prepared reply inspection and approval retry support.
  - Add structured tool errors in the SDK and expose them through `roll run --json`.
  - Surface browser security and tool policy summaries in `browser_status` and `roll doctor`.

## 0.6.7

### Patch Changes

- [#82](https://github.com/steveoon/roll-agent/pull/82) [`bff87f0`](https://github.com/steveoon/roll-agent/commit/bff87f022ef0411f5e97397f13d59d163ea0a2fe) Thanks [@steveoon](https://github.com/steveoon)! - Add orchestrator-focused runtime improvements across Roll and browser-use.

  Core now serves registered agent skill documents through `roll skills list|get|path`, including an opt-in `roll skills get <agent> --include-references` mode that returns referenced local `references/*` documents. `roll run` also supports `--batch-json`, `--batch-file`, and `--batch-stdin` for multiple explicit tool calls in one CLI process; `--bail` stops on first failure. `roll doctor` adds `--fix-plan` and safe `--fix` handling for config migration, missing agent data directories, and orphan core-managed runtime metadata. `roll agent health` also surfaces runtime sidecar issues (version mismatch, orphan sidecar, PID mismatch) before probing the endpoint.

  The browser-use agent now emits and accepts BOSS recommend-list `candidateRef` handles so orchestrators can pass stable tool-facing references to `zhipin_say_hello` and `zhipin_open_resume` instead of relying only on raw DOM indices.

## 0.6.6

### Patch Changes

- [#80](https://github.com/steveoon/roll-agent/pull/80) [`60f9fea`](https://github.com/steveoon/roll-agent/commit/60f9feaa027950c21e8c3cc80ce41a5aaffb85d4) Thanks [@steveoon](https://github.com/steveoon)! - Clarify CLI help text for config keys, Agent registration/update commands, and multi-word options. Multi-word flags now render as kebab-case, including `--skip-browser-setup` and `--no-start`.

## 0.6.5

### Patch Changes

- [#78](https://github.com/steveoon/roll-agent/pull/78) [`bf52fc7`](https://github.com/steveoon/roll-agent/commit/bf52fc720626db9dda77087cfd608e58ef69b6ec) Thanks [@steveoon](https://github.com/steveoon)! - Improve `roll agent list` and `roll agent tools` terminal output with width-aware tables, compact locations, and readable tool schema sections.

## 0.6.4

### Patch Changes

- [#75](https://github.com/steveoon/roll-agent/pull/75) [`5ebc424`](https://github.com/steveoon/roll-agent/commit/5ebc424f330790bf34e5d84b87a017a52d5980da) Thanks [@steveoon](https://github.com/steveoon)! - Force `roll update --check` to refresh npm-installed Agent versions instead of reusing the 24h update reminder cache.

- [#75](https://github.com/steveoon/roll-agent/pull/75) [`5ebc424`](https://github.com/steveoon/roll-agent/commit/5ebc424f330790bf34e5d84b87a017a52d5980da) Thanks [@steveoon](https://github.com/steveoon)! - Improve Windows compatibility for npm and pnpm calls used by Agent install, add, update, and update checks.

## 0.6.3

### Patch Changes

- [#69](https://github.com/steveoon/roll-agent/pull/69) [`2da5f7f`](https://github.com/steveoon/roll-agent/commit/2da5f7f3a1c0bf3a473260c22297ff0e9d2acbcd) Thanks [@steveoon](https://github.com/steveoon)! - Add native CDP primitives and migrate the BOSS Zhipin main workflow to the native backend.

  `@roll-agent/browser` now exposes native CDP controller utilities for page inspection,
  DOM evaluation, mouse input, keyboard input, text insertion, and native locators without
  requiring a Playwright page attach.

  `browser-use-agent` now routes the BOSS Zhipin chat, reply sending, WeChat exchange,
  recommend-list reading, filtering, scrolling, and greet flows through the native backend.
  The remaining resume popup tools stay Playwright-backed and share their DOM contract through
  `resume-dom-contract.ts`.

  `roll ask` preflight validation now catches array `minItems` constraints before dispatching
  tool calls, so underspecified semantic requests can return `needs_input` instead of reaching
  MCP tool validation.

## 0.6.2

### Patch Changes

- [#67](https://github.com/steveoon/roll-agent/pull/67) [`4d11426`](https://github.com/steveoon/roll-agent/commit/4d11426060071f4c1dfceaa5019f4a397d332677) Thanks [@steveoon](https://github.com/steveoon)! - Fix `roll run` JSON object input handling and add browser-use diagnostics for BOSS page attach state.

  `roll run` now accepts a third positional JSON object as explicit tool input while keeping
  `--input-json` as the recommended orchestration-safe form. `browser-use-agent` also adds
  `zhipin_diagnose_browser_state` for inspecting BOSS native page selection, attach state, page
  readiness, and automation fingerprint exposure.

## 0.6.1

### Patch Changes

- [#61](https://github.com/steveoon/roll-agent/pull/61) [`3bbaa8e`](https://github.com/steveoon/roll-agent/commit/3bbaa8efd08a8971bce84e5b9bdb8c1cc711773d) Thanks [@steveoon](https://github.com/steveoon)! - feat(core/cli): add --verbose flag and improve --json output
  - `roll run` 和 `roll ask` 新增 `--verbose` / `-v` 选项，启用后将调用参数输出到 debug 日志；默认 info 级别仅显示 agent.tool 名称
  - 敏感参数（signedEnvelope、token、secret、password、cookie、authorization、api-key）在 debug 日志中自动脱敏为 `[redacted,len=N]`
  - `roll run --json` 输出优化：MCP tool 返回单条 text block 且内容为合法 JSON 时，自动解包为对象而非嵌套的 MCP result 结构

## 0.6.0

### Minor Changes

- [#54](https://github.com/steveoon/roll-agent/pull/54) [`edded04`](https://github.com/steveoon/roll-agent/commit/edded043c69b9e83af25b3f6e6dbb49c22332b08) Thanks [@steveoon](https://github.com/steveoon)! - feat: external-agent friendly discoverability, drift detection and error context

  面向 orchestrator / 外部 agent 的一轮可用性优化，覆盖最常踩的 4 个坑：
  - **Tool discoverability**
    - core 新增 `roll agent tools <agent-name>` 命令（含 `--json`），代理 MCP `tools/list`，输出每个 tool 的 name / description / inputSchema
    - `roll run` / `roll ask` 调到不存在的 tool 时，输出 Levenshtein + token overlap 融合评分的 "Did you mean: ..." 候选 + 指向 `roll agent tools` 的提示
  - **Unified preflight output**
    - core 新增 `packages/core/src/tool-runtime/preflight.ts` 模块，一次性聚合缺失字段（递归展开父对象 → 叶子字段）
    - 错误输出分 A（输入缺失）/ B（运行条件缺失）双 section，不再按 zod 首错截断
    - `roll ask` 的 `needs_input` 响应新增 `runtimeIssues` 字段
  - **Config drift detection**
    - browser-use 新增 `diagnostic_status` 诊断能力（经 `browser_status.effectiveEnvSources` 暴露），smart-reply 新增 `diagnostic_status` tool；两者返回声明过的 env key 的 `{present, fingerprint}`（SHA256 前 8 位，不泄漏 value）
    - core 的 `roll doctor` / `roll agent info` 调用诊断 tool，对比 yaml 声明与 agent 运行态指纹，展示 `✓ from yaml (stable)` / `⚠ differs from yaml (ephemeral)` / `⚠ from shell (ephemeral)` / `✗ missing` 等六态
  - **Fail-fast on preload + error context**
    - browser-use 启动期 preload Reply Authority 公钥失败时写入 `replyAuthorityKeysLoaded=false`，`browser_status` 输出该字段，`zhipin_send_reply` 在验签前就前置拒绝并返回结构化错误
    - smart-reply 的 Reply Authority 调用统一走 `ReplyAuthorityRequestError`（携带 `meta: {url, timeoutMs, requestId}` + `Error.cause` 链 + `x-request-id` 透传）

## 0.5.2

### Patch Changes

- [#50](https://github.com/steveoon/roll-agent/pull/50) [`ac7bf45`](https://github.com/steveoon/roll-agent/commit/ac7bf45386ef74768a53f611c6821a58fa5b2f2b) Thanks [@steveoon](https://github.com/steveoon)! - refactor(core): 引入统一的 config key codec 消除 kebab↔camel 反复打补丁

  **根因**：loader 过去用递归 deep-transform 把 YAML 所有键统一转 camelCase，对 `agents.env` / `llm.providers` 这类 dynamic record 的用户键（agent 名、provider 名）也做了错误改写，导致 `roll config get` 输出与 YAML 原文不一致，`helpers.ts` 需要 camelCase 兜底，`config set` 需要 SCREAMING*SNAKE_CASE 特判绕开把 `REPLY_AUTHORITY_URL` 打成 `-r-e-p-l-y*-...`。过去两次都是下游打补丁，没修到病灶。

  **改动**：
  - 新增 `config/key-codec.ts`：显式 codec tree 声明哪些节点是 schema 固定字段（kebab↔camel 转换），哪些是 dynamic record（键原样保留）。导出 `decodeFromYaml` / `encodePathToYaml` / `normalizeUserPath` 供 loader / `config set` / `config get` 使用。
  - `loader.ts` 的 `kebabToCamelDeep` 改走 `decodeFromYaml`，删除 `DYNAMIC_RECORD_PATHS` 硬编码白名单。
  - `config set` 的 `camelToKebab` 替换为 `encodePathToYaml`，删除 SCREAMING_SNAKE_CASE 特判。
  - `config get` 接入 `normalizeUserPath`，用户输 kebab 或 camel 路径均可命中 schema 字段；record 键保持原样查找。
  - `helpers.ts` 的 `getAgentEnvFromMap` 删除 camelCase 兜底，只保留 exact match。
  - `migration.ts` 新增 `legacy-agent-env-keys` 规则：存量 non-canonical agent 名（`smartReplyAgent`、`smart-Reply-agent`、`smart_reply_agent` 等）在 `loadConfig` 阶段报错并引导 `roll config migrate`；可安全 `camelToKebab` 的自动改名，mixed-case / 含非法字符 / 与 kebab 版本同存的情况视为 blocking 要求手动处理。
  - `migration.ts` 引入 `ConfigMigrationScope`（`"llm" | "ask" | "agents"`），每条规则标注 scopes；`detectKnownConfigMigrations` 支持按 scope 过滤。`loadAgentsConfig` 只跑 `scope=agents` 规则，避免 router-to-ask 误伤 `agent list` / `doctor` 等命令在仅 router 段 legacy 时的降级可用性；`loadConfig` 跑全量规则。两者共用 `parseAndCheckMigrations` helper，补上此前 `loadAgentsConfig` 绕过 migration 检测的旁路。

  所有 read / write / lookup 路径现在都经过同一个 codec 作为唯一真相源；`roll config init` / `get` / `set` / `migrate` 四个子命令语义对齐。

## 0.5.1

### Patch Changes

- [#47](https://github.com/steveoon/roll-agent/pull/47) [`289dc16`](https://github.com/steveoon/roll-agent/commit/289dc1660ec2d1c2973e024454a3192cef6f812e) Thanks [@steveoon](https://github.com/steveoon)! - feat(smart-reply): generate_reply 全切 Reply Authority Service 云端签发

  smart-reply-agent 不再本地执行回复管线，改为向 Reply Authority Service 转发请求。
  输入新增必填 target（platform/tenantId/conversationId/candidateId），
  输出新增 signedEnvelope 和 envelopeExp。
  环境变量：REPLY_AUTHORITY_URL + REPLY_AUTHORITY_BEARER_TOKEN。

  feat(browser-use): zhipin_send_reply 实现本地 Ed25519 信封验签

  输入从 message 改为 signedEnvelope，发送前执行完整验证链路：
  Ed25519 签名校验 → iss/aud/platform 校验 → exp/iat 时间戳校验 →
  jti 防重放 → conversationId/candidateId 目标绑定校验。
  zhipin_read_messages 和 zhipin_get_candidate_info 输出补充 conversationId/candidateId。

  fix(core): agent-start 未注入 agents.env 到 core-managed 进程

  roll agent start 启动 core-managed agent 时未传递 agents.env 配置的环境变量，
  改为通过 getAgentEnv() 查找并注入。

  fix(core): config set 错误转换 SCREAMING_SNAKE_CASE 键名

  camelToKebab 对全大写+下划线格式的环境变量名（如 REPLY_AUTHORITY_KEYS_URL）
  逐字符插入连字符，现跳过此类键名。

## 0.5.0

### Minor Changes

- [#41](https://github.com/steveoon/roll-agent/pull/41) [`c52f598`](https://github.com/steveoon/roll-agent/commit/c52f59849b1f26731c28ce1af261779741f3b671) Thanks [@steveoon](https://github.com/steveoon)! - feat(core): qwen provider structured output 兼容性增强
  - 新增 resolveLLMCall()，qwen + structured-output 场景自动注入 enableThinking: false
  - LLM 路由新增 text fallback，模型不遵循 json_schema 时降级为纯文本 + JSON.parse
  - 升级 AI SDK 全线依赖至最新版本

## 0.4.0

### Minor Changes

- [#39](https://github.com/steveoon/roll-agent/pull/39) [`69c0cec`](https://github.com/steveoon/roll-agent/commit/69c0cec9096cc4c5d43e2959fb6f9a6265d42d6e) Thanks [@steveoon](https://github.com/steveoon)! - feat: installed-package subagent 真实版本检测
  - `roll update --check` 对 installed-package 类型 Agent 做真实 npm 版本比较，不再固定显示 ⬆ 图标
  - 五分类版本状态：up-to-date(✅) / update-available(⬆) / pinned-behind(📌) / unsupported-spec(?) / unknown(?)
  - `InstalledAgentSource` 新增 `installedVersion` 字段，install/update 后自动记录
  - 版本查询结果按包名缓存（TTL 24h），不阻塞 CLI 命令
  - installed-package + core-managed Agent 升级顺序修正为 stop → install → restart

## 0.3.3

### Patch Changes

- [#30](https://github.com/steveoon/roll-agent/pull/30) [`d4409be`](https://github.com/steveoon/roll-agent/commit/d4409bec1ad398a28dcaac1edc481f4d89da317d) Thanks [@steveoon](https://github.com/steveoon)! - feat: auto-detect local dev agents and fallback to type-stripping

  When spawning on-demand stdio agents registered via `local-path` or `git`,
  automatically fall back from `node dist/index.js` to
  `node --experimental-strip-types src/index.ts` if the source file exists.
  This unifies the dev fallback behavior already available for `core-managed`
  agents (like browser-use) to also cover `on-demand` agents (like smart-reply).

## 0.3.2

### Patch Changes

- [#26](https://github.com/steveoon/roll-agent/pull/26) [`fd6f899`](https://github.com/steveoon/roll-agent/commit/fd6f89959e12be71469977d22ec525d02dad5e9c) Thanks [@steveoon](https://github.com/steveoon)! - build: add terser minification and remove source maps from published packages
  - Add shared `scripts/obfuscate.mjs` for post-tsc minification (compress + mangle with `keep_classnames`)
  - Disable `sourceMap` and `declarationMap` in root `tsconfig.build.json`
  - Add `scripts/verify-published-packages.mjs` for tarball-level publish verification
  - `.d.ts` files remain intact for TypeScript consumers

## 0.3.1

### Patch Changes

- [#21](https://github.com/steveoon/roll-agent/pull/21) [`6e92776`](https://github.com/steveoon/roll-agent/commit/6e9277676a9c9a654906f5d75f998de7033765ac) Thanks [@steveoon](https://github.com/steveoon)! - fix(deps): upgrade zod from ^3.25.0 to ^3.25.76

  zod@3.25.0 缺少 dist/ 目录，导致 tsc 和运行时均无法解析模块。锁定下限到 3.25.76 修复此问题。

## 0.3.0

### Minor Changes

- [#17](https://github.com/steveoon/roll-agent/pull/17) [`dd6fee8`](https://github.com/steveoon/roll-agent/commit/dd6fee846ca32421457b5c7c44b8f0370e7a52eb) Thanks [@steveoon](https://github.com/steveoon)! - Agent env declaration system, install safety, and config migration detection
  - Fix env placeholder detection: `${FOO}` values in agents.env are now
    correctly reported as "missing" instead of falsely passing checks
  - Fix tgz/tarball install: resolveInstalledPackageRoot 3-level fallback
    for non-standard package specs
  - Fix symlink safety: roll-env-file path check uses realpathSync
  - Add agent env declaration system: SKILL.md roll-env-file + env.yaml
    contract, inspectAgentEnvRequirements in doctor/add/install/info
  - agent-install rejects git URLs and local directories with guidance
  - doctor reports per-agent env status (ok/warn/fail)
  - Config migration detection in roll update and roll doctor

## 0.2.2

### Patch Changes

- [#15](https://github.com/steveoon/roll-agent/pull/15) [`04a1f9a`](https://github.com/steveoon/roll-agent/commit/04a1f9a17f18722ec958af89e0085714f10e8097) Thanks [@steveoon](https://github.com/steveoon)! - Switch the qwen provider integration to the official `@ai-sdk/alibaba` provider.
  This fixes `roll ask` / `roll run` compatibility when using DashScope Qwen models through the core LLM layer.

## 0.2.1

### Patch Changes

- [#10](https://github.com/steveoon/roll-agent/pull/10) [`0d86a7c`](https://github.com/steveoon/roll-agent/commit/0d86a7cafc515be6d240377fdf21894ea072c4f3) Thanks [@steveoon](https://github.com/steveoon)! - Improve breaking config schema handling by adding `roll config migrate`, stronger `roll update` migration reminders, `roll doctor` config compatibility reporting, and by ensuring deprecated `router` config does not block agent management commands that only need the local agent registry.

## 0.2.0

### Minor Changes

- [#5](https://github.com/steveoon/roll-agent/pull/5) [`4b55128`](https://github.com/steveoon/roll-agent/commit/4b551281215d1848ca87c5da86866e3831189b3e) Thanks [@steveoon](https://github.com/steveoon)! - Agent runtime management v1 and browser-use tools migration

  **@roll-agent/core**
  - Three-layer agent model: source / transport / runtime ownership
  - Store schema v2 with backward-compatible migration
  - package.json#rollAgent manifest support for agent discovery
  - PID-based process management for core-managed agents
  - CLI lifecycle commands: install/start/stop/health/update/remove
  - Argument extractor and extraction schema improvements
  - LLM router tool description fix

  **@roll-agent/browser-use-agent**
  - Migrate all 11 zhipin tools from ai-sdk-computer-use
  - Add chat-navigation helper with ensureChatOpen for single-shot mode
  - Anti-detection: randomDelay, humanDelay, scroll patterns
  - Fix DOM selectors for exchange-wechat, say-hello, get-candidate-list
  - Add navigate_active_tab tool
  - Publish as @roll-agent/browser-use-agent with rollAgent manifest

  **@roll-agent/browser**
  - Add page listing, selection, and navigation APIs to context-manager

  **@roll-agent/sdk**
  - HTTP transport shutdown order fix

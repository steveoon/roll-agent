# @roll-agent/browser

## 2.0.1

### Patch Changes

- Updated dependencies [[`a9ea807`](https://github.com/steveoon/roll-agent/commit/a9ea807bf6cb337ad81d2cc289ebbea911af949e)]:
  - @roll-agent/protocol@0.17.0

## 2.0.0

### Major Changes

- [#364](https://github.com/steveoon/roll-agent/pull/364) [`fd38bca`](https://github.com/steveoon/roll-agent/commit/fd38bca450f909580dfb87832ae2e6b6385eb27a) Thanks [@steveoon](https://github.com/steveoon)! - Desktop Bridge 改为强制按次授权。旧宿主须与 Runtime、SDK、Browser 和 browser-use-agent 一起升级。移除单实例模式探测与相关 Runtime 导出。仅向 Runtime 提供桥接地址和宿主凭证。SDK 和 DesktopBridgeAdapter 要求短期凭证、对话 ID 和轮次 ID。直接调用适配器时先用 `resolveCallGrant()` 核实授权，再用 `bindThreadState()` 绑定会话。未配置 Bridge 的 CLI 和外部 Chrome 保持原有行为。
  
  可通过 `browser_status` 发现获准实例，用 `browserInstance` 在同一对话中切换实例并返回原页面。不同实例可并行，同一资源串行。首次打开 BOSS 沟通页会检查导航策略。宿主在实例授权中提供 `trackingAgentId` 后，同一 MCP 连接可按账号分别上报事件。缺少映射时跳过上报并告警。使用独立主目录的进程可通过 `BROWSER_WORKFLOW_ROOT` 共享同一用户的工作流版本和启停状态。

### Patch Changes

- Updated dependencies [[`fd38bca`](https://github.com/steveoon/roll-agent/commit/fd38bca450f909580dfb87832ae2e6b6385eb27a)]:
  - @roll-agent/protocol@0.16.0

## 1.1.0

### Minor Changes

- [#344](https://github.com/steveoon/roll-agent/pull/344) [`e9cf664`](https://github.com/steveoon/roll-agent/commit/e9cf664bf6ff23ef3c5ff41bb15b0eb9246bab1f) Thanks [@steveoon](https://github.com/steveoon)! - 支持 Desktop 内置浏览器受控桥接协同、按对话动态选择内置/外部 Chrome（`GET /v1/browser-mode`，无协议版本变更）、Issue [#339](https://github.com/steveoon/roll-agent/issues/339) `existing-session` Playwright 按需懒连与 `browser_status` 状态区分、Runtime 宿主桥接凭据内存隔离与请求级 `_meta["roll/desktopBrowser"]` 透传、跨轮次绑定主目标页签锁定与后台不抢焦点，以及通用网页浏览工具与招聘必填配置门禁解耦。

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

## 0.12.0

### Minor Changes

- [#275](https://github.com/steveoon/roll-agent/pull/275) [`584ffe6`](https://github.com/steveoon/roll-agent/commit/584ffe62ce4d449cca1408d07d21568ac7b7471c) Thanks [@steveoon](https://github.com/steveoon)! - Show a bounded, page-local execution card during `browser_execute` and `browser_operate` with the current observation, decision, action, and verification stage. Name uniquely matched authorized form fields and editor entries, outline the native target rectangle, and keep the card away from it. Mirror native mouse dispatches with the existing visual cursor without adding animation sleeps, and distinguish completed interaction from verified business success. Card and cursor switches work independently while sharing an execution lifecycle. Keep card content out of browser observations and hide input values, selectors, refs, and model diagnostics. Reject late visual callbacks from older or completed executions.

  Expose optional, best-effort native pointer and resolved-target feedback callbacks on `BrowserScriptPageDriver` for execution hosts.

### Patch Changes

- [#275](https://github.com/steveoon/roll-agent/pull/275) [`746f61e`](https://github.com/steveoon/roll-agent/commit/746f61e9975e7fbda222010dbb32e55acd47ec25) Thanks [@steveoon](https://github.com/steveoon)! - Allow clicking ordinary form inputs without requiring navigation capability, while retaining navigation checks for Enter submission, submit controls and links. Preserve native option values derived from their text when no explicit value attribute exists, so selection by value works consistently.

- [#275](https://github.com/steveoon/roll-agent/pull/275) [`746f61e`](https://github.com/steveoon/roll-agent/commit/746f61e9975e7fbda222010dbb32e55acd47ec25) Thanks [@steveoon](https://github.com/steveoon)! - Treat blank optional browser snapshot scopes as an unscoped observation. Clarify the supported script helper signatures and provide safe recovery guidance for script failures, depth-limited observations and iframe forms while preserving existing origin and execution guards.

- [#275](https://github.com/steveoon/roll-agent/pull/275) [`9d3f6d9`](https://github.com/steveoon/roll-agent/commit/9d3f6d98d7ea1c7e091cfc6b908e2cd4e3e55623) Thanks [@steveoon](https://github.com/steveoon)! - Fix false snapshot projection truncation warnings for absent optional metadata. Return safe, actionable browser helper argument errors without replaying completed actions. Detect repeated form option states and provide bounded, unverified field handoffs instead of oversized internal decision traces; clarify helper and recovery guidance.

  Prefer goal delegation for dynamic multi-field forms with complete inputs and explicit scope; align browser tool descriptions and Skill guidance while preserving explicit user tool choice and local recovery.

- [#275](https://github.com/steveoon/roll-agent/pull/275) [`746f61e`](https://github.com/steveoon/roll-agent/commit/746f61e9975e7fbda222010dbb32e55acd47ec25) Thanks [@steveoon](https://github.com/steveoon)! - Send Chromium's selectAll editing command with Meta+A on macOS so clear-before-type replaces existing text instead of deleting only the last character and appending. Preserve the existing input policy checks and omit editing commands from key-up events.

## 0.11.0

### Minor Changes

- [#260](https://github.com/steveoon/roll-agent/pull/260) [`bd256ff`](https://github.com/steveoon/roll-agent/commit/bd256ff241517015aa08636c0159c3d5a20b8076) Thanks [@steveoon](https://github.com/steveoon)! - 新增通用页面受控 JavaScript 组合执行、结果断言、严格 Snapshot/ref 绑定和有界观察。脚本仅通过受控浏览器 helpers 执行，支持整段审批、取消和资源限制；已有 BOSS 预编排保持独立。

  新增版本化站点经验草稿、显式验证/启用、按 URL 发现及执行入口。草稿不自动执行或启用，失效版本暂停推荐。

  Runtime 对明确标记未执行的工具审批请求使用现有客户端确认通道，批准后仅携带绑定凭据续接一次；取消或部分完成不会自动重放。

- [#260](https://github.com/steveoon/roll-agent/pull/260) [`bd256ff`](https://github.com/steveoon/roll-agent/commit/bd256ff241517015aa08636c0159c3d5a20b8076) Thanks [@steveoon](https://github.com/steveoon)! - 改进通用 Snapshot 的结构化选项识别，避免短下拉被父容器吞并，并保留已有 AX 语义角色。

  新增受控 page.inspectControl / page.choose helpers，支持字段与面板关联、明确作用域、原生及自定义单选控件和结果验证；关联不明、重复选项或未产生预期状态时停止。已有 BOSS 预编排不增加执行步骤。

  通用输入增加同源 iframe 祖先遮挡与焦点检查；跨源或无法可靠检查的坐标变换停止输入，并返回域名边界或覆盖缺口信息。

## 0.10.0

### Minor Changes

- [#211](https://github.com/steveoon/roll-agent/pull/211) [`cbe4b0d`](https://github.com/steveoon/roll-agent/commit/cbe4b0d6e5da685148931c02796c5d50ad49f916) Thanks [@steveoon](https://github.com/steveoon)! - feat: 简历详情弹窗全链路 native CDP 化，新增 zhipin_capture_resume 长图截取工具
  - `@roll-agent/browser`：`NativeCdpController` 新增 `Page.captureScreenshot` allowlist 与 `captureScreenshot()` 方法（支持 clip/scale）
  - `zhipin_open_resume` / `zhipin_locate_resume_canvas` / `zhipin_close_resume` 摆脱 Playwright attach，全部改走 native CDP（isolated world + Input dispatch），修复 attach 掉线与页面异常刷新问题
  - 新增 `zhipin_capture_resume`：滚动分段 + 浏览器内离屏 canvas 拼接，输出完整简历 PNG 长图（实测 7448px 全量）；适配 smooth-scrolling 滚动容器、canvas 视口窗口重绘机制与 getImageData 读取防御（drawImage 指纹确认）；canvas 空白（DOM 文本渲染版式）时回退弹窗区域截图（captureMode: dom-screenshot）
  - 编排器读取 `imagePath` 用自身多模态能力理解简历内容（方案 B：工具只产图，不做内容理解）

## 0.9.1

### Patch Changes

- [#142](https://github.com/steveoon/roll-agent/pull/142) [`308af83`](https://github.com/steveoon/roll-agent/commit/308af83f74274598d527959a3cdea728b9b75892) Thanks [@steveoon](https://github.com/steveoon)! - Keep managed CDP pages active when browser windows are occluded. Wait for the BOSS chat list after force reloads, restore the unread filter before subsequent batch reads, and include page visibility plus selected-chat diagnostics when synchronization times out.

## 0.9.0

### Minor Changes

- [#105](https://github.com/steveoon/roll-agent/pull/105) [`45563de`](https://github.com/steveoon/roll-agent/commit/45563de4523c50592b3b8a074676146b1d2a9eae) Thanks [@steveoon](https://github.com/steveoon)! - 新增 native CDP `Page.reload` 恢复能力，用于长跑 BOSS tab 的周期性恢复。
  - `@roll-agent/browser`：`NativeCdpController` 新增 `reload({ url?, ignoreCache?, timeoutMs? })`，并将 `Page.reload` 加入 native CDP 方法 allowlist；走现有 `preflightAction`（actionPolicy / domainAllowlist）边界，不触发 Playwright attach。
  - `@roll-agent/browser-use-agent`：
    - 新增通用 tool `browser_reload_active_tab`，对当前 tracked native page 执行 reload，采用 document 身份哨兵检测换页完成（规避同 URL 下 readyState 假阳性）。
    - `zhipin_open_chat_page` 新增 `forceReload` 入参与 `usedReload` / `reloadSkippedReason` 输出；仅在当前确为可恢复的 BOSS 沟通页时 reload，否则返回结构化 `not_chat_page`，并支持 `browserActionApproval` 回环。
    - reload 后所有 `@eN` / `candidateRef` / `jobRef` 失效，须重新 snapshot / 读列表（SKILL.md 与 references/zhipin-workflows.md 已补充能力边界）。

## 0.8.0

### Minor Changes

- [#102](https://github.com/steveoon/roll-agent/pull/102) [`ba1c045`](https://github.com/steveoon/roll-agent/commit/ba1c045008316a33e6f482efcedeaa6991fda3ea) Thanks [@steveoon](https://github.com/steveoon)! - Add per-instance browser profile colors for managed multi-browser runtimes.

- [#102](https://github.com/steveoon/roll-agent/pull/102) [`ba1c045`](https://github.com/steveoon/roll-agent/commit/ba1c045008316a33e6f482efcedeaa6991fda3ea) Thanks [@steveoon](https://github.com/steveoon)! - Add instance-level browser stop commands that close managed browser runtimes without stopping browser-use-agent.

## 0.7.0

### Minor Changes

- [#100](https://github.com/steveoon/roll-agent/pull/100) [`fd4917d`](https://github.com/steveoon/roll-agent/commit/fd4917d6720fd76a4b8a4f1e466ca3fa6d7ecc26) Thanks [@steveoon](https://github.com/steveoon)! - Add managed multi-browser instance support with per-instance runtime config, status reporting, profile labeling, and adaptive visible window tiling for browser-use workflows.

## 0.6.0

### Minor Changes

- [#98](https://github.com/steveoon/roll-agent/pull/98) [`1431557`](https://github.com/steveoon/roll-agent/commit/14315578effb9f8f2f035b5225b9f4904ffd7fe7) Thanks [@steveoon](https://github.com/steveoon)! - Add browser foreground policy control for native CDP interactions.

  Browser security config now supports `foregroundPolicy` with a default of `when-minimized`, so native browser actions only call `Page.bringToFront` when the target Chrome window is minimized. `browser-use-agent` applies the policy across generic ref actions and Zhipin native tools, and browser diagnostics now report the effective policy.

## 0.5.0

### Minor Changes

- [#94](https://github.com/steveoon/roll-agent/pull/94) [`2013aea`](https://github.com/steveoon/roll-agent/commit/2013aeada6d7269826133ed0e6c1e765d06a70b7) Thanks [@steveoon](https://github.com/steveoon)! - Add generic browser Accessibility snapshots and stable `@eN` element refs.
  - Add AX snapshot schemas, `Accessibility.getFullAXTree` support, and `@eN` ref generation in `@roll-agent/browser`.
  - Add backendNodeId-first element ref actions with role/name/nth fallback for stale refs, including recursive same-target iframe refs that carry `frameId`.
  - Promote non-semantic DOM-action controls inside same-target iframes, such as visible `div`/`span` buttons with `cursor:pointer` or button-like class hints.
  - Promote composite dropdown option rows by reading visible descendant text in dropdown/menu/select contexts.
  - Expose `browser_snapshot`, `click_ref`, and `type_ref` in `browser-use-agent`, capped by `security.maxSnapshotNodes` and gated by browser action policy.

## 0.4.0

### Minor Changes

- [#91](https://github.com/steveoon/roll-agent/pull/91) [`e84cba2`](https://github.com/steveoon/roll-agent/commit/e84cba281b5f5a999577175db296a48e843eeff9) Thanks [@steveoon](https://github.com/steveoon)! - Add browser security policy and browser-use tool confirmation policy.
  - Add env-driven browser hard boundaries for domain allowlists, action policy decisions, and output caps.
  - Add browser-use tool-level policy with one-time approval tokens for confirm-gated tools.
  - Gate `zhipin_send_prepared_reply` with non-consuming prepared reply inspection and approval retry support.
  - Add structured tool errors in the SDK and expose them through `roll run --json`.
  - Surface browser security and tool policy summaries in `browser_status` and `roll doctor`.

## 0.3.1

### Patch Changes

- [#82](https://github.com/steveoon/roll-agent/pull/82) [`2003604`](https://github.com/steveoon/roll-agent/commit/20036040a3a29cabc9022d6a34d092f4f908d4a7) Thanks [@steveoon](https://github.com/steveoon)! - Add native CDP page navigation support and move `navigate_active_tab` onto the native CDP path. The tool now avoids Playwright attach, reuses native platform tabs, opens non-platform URLs in a native page, and blocks direct BOSS `/web/chat/*` backend navigation in favor of semantic BOSS navigation tools.

## 0.3.0

### Minor Changes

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

## 0.2.0

### Minor Changes

- [#41](https://github.com/steveoon/roll-agent/pull/41) [`1e317e0`](https://github.com/steveoon/roll-agent/commit/1e317e0807bdbbbc241e9f40632c7797fab1773c) Thanks [@steveoon](https://github.com/steveoon)! - feat(browser): lazy Playwright attach + 原生 CDP 页面管理

  解决 Boss 直聘反自动化检测问题。根因：Playwright 在登录前持续 attach 整个浏览器 + newPage/goto 开页被 Boss 风控识别为自动化行为。

  **@roll-agent/browser 改动：**
  - BrowserRuntime 启动后不再立即 connectOverCDP()，改为首次 getBrowser() 时 lazy attach
  - 新增 NativeCdpPageClient，通过原生 CDP HTTP 接口（/json/list、/json/new、/json/activate）管理页面，全程不触发 Playwright
  - ContextManager 支持双轨状态：登录前 nativeSelection + 登录后 Playwright Page，attach 时启发式匹配回之前选中的 tab
  - 新增 profile 装饰（名称/颜色/clean exit 标记），Chrome 启动参数对齐 OpenClaw
  - DI 模式支持测试注入 spawn/connectOverCDP/fetch

  **@roll-agent/browser-use-agent 改动：**
  - open_platform / list_pages / select_page 全部切到原生 CDP 路径，登录前零 Playwright attach
  - 新增 attach_browser_session 调试工具，显式触发 connectOverCDP
  - 聊天页进入策略重构为四级 fallback：已是聊天页 → 复用已有聊天 tab → UI 点击消息按钮 → goto 兜底（软失败）
  - 所有 zhipin\_\* 工具内联的 page.goto 已清除，统一到 chat-navigation 辅助函数

## 0.1.5

### Patch Changes

- [#33](https://github.com/steveoon/roll-agent/pull/33) [`5661430`](https://github.com/steveoon/roll-agent/commit/5661430138b6e86d6025d209702271ad3d3cd793) Thanks [@steveoon](https://github.com/steveoon)! - build: bundle published packages into single JS files via esbuild

  Replace multi-file tsc output with esbuild single-file bundles to eliminate
  internal file structure from dist/. Build pipeline is now
  tsc --emitDeclarationOnly → esbuild bundle → terser minification.
  .d.ts files preserved as-is for TypeScript consumers.

## 0.1.4

### Patch Changes

- [#26](https://github.com/steveoon/roll-agent/pull/26) [`fd6f899`](https://github.com/steveoon/roll-agent/commit/fd6f89959e12be71469977d22ec525d02dad5e9c) Thanks [@steveoon](https://github.com/steveoon)! - build: add terser minification and remove source maps from published packages
  - Add shared `scripts/obfuscate.mjs` for post-tsc minification (compress + mangle with `keep_classnames`)
  - Disable `sourceMap` and `declarationMap` in root `tsconfig.build.json`
  - Add `scripts/verify-published-packages.mjs` for tarball-level publish verification
  - `.d.ts` files remain intact for TypeScript consumers

## 0.1.3

### Patch Changes

- [#21](https://github.com/steveoon/roll-agent/pull/21) [`6e92776`](https://github.com/steveoon/roll-agent/commit/6e9277676a9c9a654906f5d75f998de7033765ac) Thanks [@steveoon](https://github.com/steveoon)! - fix(deps): upgrade zod from ^3.25.0 to ^3.25.76

  zod@3.25.0 缺少 dist/ 目录，导致 tsc 和运行时均无法解析模块。锁定下限到 3.25.76 修复此问题。

## 0.1.2

### Patch Changes

- [#13](https://github.com/steveoon/roll-agent/pull/13) [`55e3417`](https://github.com/steveoon/roll-agent/commit/55e34178bcd18063ecc63b5fd7dc456d79e6baed) Thanks [@steveoon](https://github.com/steveoon)! - Fix the published `@roll-agent/browser` npm manifest to export `dist` files instead of `src` files, and republish `@roll-agent/browser-use-agent` against the fixed browser package.

## 0.1.1

### Patch Changes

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

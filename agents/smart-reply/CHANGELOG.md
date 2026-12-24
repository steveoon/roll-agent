# smart-reply-agent

## 1.3.27

### Patch Changes

- [#377](https://github.com/steveoon/roll-agent/pull/377) [`189b396`](https://github.com/steveoon/roll-agent/commit/189b39605d4e657d732d1350230d95920d5c935f) Thanks [@steveoon](https://github.com/steveoon)! - 修正 Smart Reply 安装和配置时仍提示必填静态回复凭据的问题。Roll 登录后可使用自动续期的短期票据。配置台将 Smart Reply 和 Browser Use 的回复授权选项归入高级设置，配置向导不再询问由宿主注入的只读可选项。原地升级这两个 Agent 后，配置与诊断会读取安装目录中的最新环境变量声明，无需重新注册。已有静态配置及其优先级保持不变。Smart Reply 单独使用静态 Bearer 时仍检查服务地址；自动换票失败时，`roll doctor` 会明确告警。

## 1.3.26

### Patch Changes

- [#373](https://github.com/steveoon/roll-agent/pull/373) [`0d0dbd1`](https://github.com/steveoon/roll-agent/commit/0d0dbd103c025b5dab1491b842b5b0a6db1dd739) Thanks [@steveoon](https://github.com/steveoon)! - 升级后，请先以运行 CLI 或自动化脚本的系统用户执行 `roll login`。未登录时，非交互的 `chat`、`ask`、`run` 和 `schedule add/run-now/resume` 会以状态码 1 退出。
  
  - `@roll-agent/core`：新增 `roll login` / `roll logout` / `roll whoami` 统一账号认证（OAuth2 PKCE + Ed25519 JWKS）；打通 Companion Relay 免 `--code-stdin` 一键绑定与双端吊销闭环；为 `smart-reply-agent` 自动供给 Reply Authority 动态短期票据并支持长会话/长批次无感续期；为 `chat` / `ask` / `run` 及主动调度命令增加登录门禁（`roll chat` 交互式终端支持一键引导登录，`runtime serve --stdio` 保持由上层宿主独立鉴权），并在 `roll doctor` 中增加只读账号状态检查。
  - `@roll-agent/reply-authority-client`：每次请求从 `REPLY_AUTHORITY_TOKEN_FILE` 读取短期票据和可选的服务地址（含普通文件校验、体积上限与过期校验），保持既有显式与环境变量 Token 行为完全向后兼容。
  - `@roll-agent/smart-reply-agent`：声明诊断环境变量列表新增 `REPLY_AUTHORITY_TOKEN_FILE`。
- Updated dependencies [[`8a766e5`](https://github.com/steveoon/roll-agent/commit/8a766e5ab3f213bc6bff5608fdd9b447cb41e783), [`0d0dbd1`](https://github.com/steveoon/roll-agent/commit/0d0dbd103c025b5dab1491b842b5b0a6db1dd739)]:
  - @roll-agent/reply-authority-client@1.1.0

## 1.3.25

### Patch Changes

- Updated dependencies []:
  - @roll-agent/sdk@2.0.1

## 1.3.24

### Patch Changes

- Updated dependencies [[`fd38bca`](https://github.com/steveoon/roll-agent/commit/fd38bca450f909580dfb87832ae2e6b6385eb27a)]:
  - @roll-agent/sdk@2.0.0

## 1.3.23

### Patch Changes

- Updated dependencies [[`e9cf664`](https://github.com/steveoon/roll-agent/commit/e9cf664bf6ff23ef3c5ff41bb15b0eb9246bab1f)]:
  - @roll-agent/sdk@1.1.0

## 1.3.22

### Patch Changes

- Updated dependencies []:
  - @roll-agent/sdk@1.0.5

## 1.3.21

### Patch Changes

- Updated dependencies []:
  - @roll-agent/sdk@1.0.4

## 1.3.20

### Patch Changes

- Updated dependencies []:
  - @roll-agent/sdk@1.0.3

## 1.3.19

### Patch Changes

- Updated dependencies []:
  - @roll-agent/sdk@1.0.2

## 1.3.18

### Patch Changes

- Updated dependencies []:
  - @roll-agent/sdk@1.0.1

## 1.3.17

### Patch Changes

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
- Updated dependencies [[`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486), [`635a993`](https://github.com/steveoon/roll-agent/commit/635a993221f4e5364d278676754b388f09209486)]:
  - @roll-agent/sdk@1.0.0
  - @roll-agent/reply-authority-client@1.0.0

## 1.3.16

### Patch Changes

- Updated dependencies [[`dd747a8`](https://github.com/steveoon/roll-agent/commit/dd747a84fe68f6e9b5ca8846e1316e575097d27b)]:
  - @roll-agent/sdk@0.7.3

## 1.3.15

### Patch Changes

- Updated dependencies []:
  - @roll-agent/sdk@0.7.2

## 1.3.14

### Patch Changes

- Updated dependencies [[`1f7fcab`](https://github.com/steveoon/roll-agent/commit/1f7fcaba153c5be60519d8d1afb0b08c5606bf88)]:
  - @roll-agent/sdk@0.7.1

## 1.3.13

### Patch Changes

- Updated dependencies [[`ff9bebf`](https://github.com/steveoon/roll-agent/commit/ff9bebf35cdd08c1daac419a1de694a34d5a432d), [`746f61e`](https://github.com/steveoon/roll-agent/commit/746f61e9975e7fbda222010dbb32e55acd47ec25)]:
  - @roll-agent/sdk@0.7.0

## 1.3.12

### Patch Changes

- Updated dependencies [[`25048bf`](https://github.com/steveoon/roll-agent/commit/25048bfe7568c0588a1ea93fda595cd2e9aaf716)]:
  - @roll-agent/sdk@0.6.0

## 1.3.11

### Patch Changes

- Updated dependencies [[`90abbe5`](https://github.com/steveoon/roll-agent/commit/90abbe5dce3928202d62ece03a68661254d7c947)]:
  - @roll-agent/sdk@0.5.1

## 1.3.10

### Patch Changes

- Updated dependencies [[`8549330`](https://github.com/steveoon/roll-agent/commit/85493304ac978f99889029f725e8f35ddf6a3301)]:
  - @roll-agent/sdk@0.5.0

## 1.3.9

### Patch Changes

- Updated dependencies [[`692b351`](https://github.com/steveoon/roll-agent/commit/692b351d91dad93909971cff8c1bcf641db562a5)]:
  - @roll-agent/sdk@0.4.0

## 1.3.8

### Patch Changes

- [#152](https://github.com/steveoon/roll-agent/pull/152) [`63cba26`](https://github.com/steveoon/roll-agent/commit/63cba264d29978662461cd6c3be3dec7af333318) Thanks [@steveoon](https://github.com/steveoon)! - Align smart-reply docs and `references/env.yaml` with the shared 60-second Reply Authority caller timeout default so deployments keep the client wall-clock above the service complete-request deadline.

- Updated dependencies [[`63cba26`](https://github.com/steveoon/roll-agent/commit/63cba264d29978662461cd6c3be3dec7af333318)]:
  - @roll-agent/reply-authority-client@0.7.0

## 1.3.7

### Patch Changes

- [#150](https://github.com/steveoon/roll-agent/pull/150) [`6515fc2`](https://github.com/steveoon/roll-agent/commit/6515fc24aaddfb866a60b0ed3275d814467cc989) Thanks [@steveoon](https://github.com/steveoon)! - Clarify that smart-reply only relays Reply Authority protocol data (including optional replyVariants) and does not own dual-draft Judge, `/reply-feedback`, or BOSS send; point Roll BOSS closed-loop callers to browser-use prepared-reply tools.

- Updated dependencies [[`6515fc2`](https://github.com/steveoon/roll-agent/commit/6515fc24aaddfb866a60b0ed3275d814467cc989)]:
  - @roll-agent/reply-authority-client@0.6.0

## 1.3.6

### Patch Changes

- [#146](https://github.com/steveoon/roll-agent/pull/146) [`d5cfdd0`](https://github.com/steveoon/roll-agent/commit/d5cfdd051110b58d4ab46ea0656ceb6316f9b3bf) Thanks [@steveoon](https://github.com/steveoon)! - Add the on-demand `roll ui` local configuration console with schema-derived forms, safe YAML editing, secret redaction, revision checks, and runtime activation planning.

  Expose typed Agent environment metadata so both the CLI and configuration UI can reuse the same declarations.

  Agent env declarations now fail closed: omitting `secret` is equivalent to `secret: true`, so authors must mark non-sensitive fields explicitly with `secret: false`.

  Harden managed Agent activation with OS process-start identities so stale or legacy PID metadata fails closed instead of signaling a reused PID.

## 1.3.5

### Patch Changes

- Updated dependencies [[`8e592b3`](https://github.com/steveoon/roll-agent/commit/8e592b3d24716b9bcb624eb29fddf3c1040a451a)]:
  - @roll-agent/sdk@0.3.0

## 1.3.4

### Patch Changes

- Updated dependencies []:
  - @roll-agent/sdk@0.2.1

## 1.3.3

### Patch Changes

- [#118](https://github.com/steveoon/roll-agent/pull/118) [`becaaeb`](https://github.com/steveoon/roll-agent/commit/becaaeb479a65a96b93d62cc8b2326ea9aaa000e) Thanks [@steveoon](https://github.com/steveoon)! - Adapt Reply Authority dual-draft `replyVariants` feedback loop.
  - `@roll-agent/reply-authority-client` adds `replyVariants`, reply feedback body/response/rubric schemas, `fetchReplyFeedbackRubric()`, and `postReplyFeedback()`.
  - `@roll-agent/browser-use-agent` stores dual-draft prepared replies behind neutral `option_1` / `option_2`, adds `zhipin_judge_prepared_reply`, supports `variantDecision` in `zhipin_send_prepared_reply`, and posts `/reply-feedback` after successful sends.
  - `@roll-agent/browser-use-agent` also renders neutral dual-draft options side-by-side in the in-page reply preview so operators can compare the two safe alternatives before sending.
  - `@roll-agent/browser-use-agent` normalizes Zhipin profile experience tokens: graduation labels such as `25年应届生` become `应届生`, graduation years such as `06年毕业` are excluded from work experience, implausible bare year values are dropped, and bare year labels strip leading zeros; Reply Authority `422` / `504` / `5xx` preview failures are classified as rejection, timeout, or server errors.
  - `@roll-agent/smart-reply-agent` re-exports the new protocol schemas/types and documents that the primary browser send loop should use `browser-use`.
  - Roll/OpenClaw orchestration docs now describe prepared artifacts, neutral variant choices, optional judge/decision stages, and confirmation retries without exposing signed envelopes.

- Updated dependencies [[`becaaeb`](https://github.com/steveoon/roll-agent/commit/becaaeb479a65a96b93d62cc8b2326ea9aaa000e)]:
  - @roll-agent/reply-authority-client@0.5.0

## 1.3.2

### Patch Changes

- [#116](https://github.com/steveoon/roll-agent/pull/116) [`a806ae7`](https://github.com/steveoon/roll-agent/commit/a806ae756b61f38912d0ce3dc4764dd3b9dfb8ba) Thanks [@steveoon](https://github.com/steveoon)! - SKILL.md 适配沟通职位品牌 ID 尾缀规范：`generate_reply` 签名补充 `preferredBrandId?`；编排约束改为只原样透传 `zhipin_get_candidate_info` 输出的品牌字段（新命名给 `preferredBrandId`、老命名给 `preferredBrand`，互斥），禁止编排器自行解析 `communicationPosition`。

- Updated dependencies [[`a806ae7`](https://github.com/steveoon/roll-agent/commit/a806ae756b61f38912d0ce3dc4764dd3b9dfb8ba)]:
  - @roll-agent/reply-authority-client@0.4.0

## 1.3.1

### Patch Changes

- Updated dependencies [[`d40bc83`](https://github.com/steveoon/roll-agent/commit/d40bc835be0defdfa0068623534c7831c16c5ee6)]:
  - @roll-agent/reply-authority-client@0.3.0

## 1.3.0

### Minor Changes

- [#112](https://github.com/steveoon/roll-agent/pull/112) [`1fe17c6`](https://github.com/steveoon/roll-agent/commit/1fe17c6f0fb342c5487d4e1e797e0e37c9392530) Thanks [@steveoon](https://github.com/steveoon)! - 新增候选人地点信号（`locationSignals`）管道，供 Reply Authority 生成更贴近门店/区域的回复（Issue [#111](https://github.com/steveoon/roll-agent/issues/111)）。
  - `@roll-agent/reply-authority-client`：新增 `CandidateLocationSignalSchema`，`GenerateReplyToolInput` 支持可选 `locationSignals`。
  - `@roll-agent/browser-use-agent`：`job-signals` 通过 LLM 明确区分地点咨询与非地点咨询，地点咨询时抽取原文地点证据，非地点咨询时返回空信号；LLM 失败时仅返回资料城市/区域弱信号；`zhipin_get_candidate_info` 与 `zhipin_generate_reply_preview` 透传 `locationSignals`，并在浏览器内展示地点分析/生成进度。
  - `@roll-agent/smart-reply-agent`：re-export 地点信号 schema，保持与 Reply Authority 契约一致。

### Patch Changes

- Updated dependencies [[`1fe17c6`](https://github.com/steveoon/roll-agent/commit/1fe17c6f0fb342c5487d4e1e797e0e37c9392530)]:
  - @roll-agent/reply-authority-client@0.2.0

## 1.2.5

### Patch Changes

- [#91](https://github.com/steveoon/roll-agent/pull/91) [`7ba7324`](https://github.com/steveoon/roll-agent/commit/7ba73245068d1340424ff5e27438201c560c4a2b) Thanks [@steveoon](https://github.com/steveoon)! - Add Reply Authority shared client, browser-use streaming reply preview, and prepared reply sending.

  Browser-use now streams Reply Authority progress into an in-page preview panel, stores signed replies
  behind opaque `preparedReplyId` values, and sends via `zhipin_send_prepared_reply` without exposing
  signed envelopes to callers. Sending reuses the currently selected chat when it already matches the
  prepared reply target, while still reopening and validating stale targets as a fallback. The preview
  panel also shows a lightweight loading spinner during generation.

  Smart-reply now reuses the shared Reply Authority client for the existing non-streaming
  `generate_reply` flow. The shared Reply Authority schema now accepts `modelConfig.reasoning`, so
  orchestrators can explicitly request reasoning/thinking mode for smart replies. Browser-use exposes
  the same choice as a narrow `reasoning` option on `zhipin_generate_reply_preview`, while preserving
  opaque prepared reply artifacts instead of passing signed envelopes through orchestrators.

- Updated dependencies [[`e84cba2`](https://github.com/steveoon/roll-agent/commit/e84cba281b5f5a999577175db296a48e843eeff9), [`7ba7324`](https://github.com/steveoon/roll-agent/commit/7ba73245068d1340424ff5e27438201c560c4a2b)]:
  - @roll-agent/sdk@0.2.0
  - @roll-agent/reply-authority-client@0.1.2

## 1.2.4

### Patch Changes

- [#89](https://github.com/steveoon/roll-agent/pull/89) [`a600efb`](https://github.com/steveoon/roll-agent/commit/a600efb3f3db513801fac22555e7abbc4342e936) Thanks [@steveoon](https://github.com/steveoon)! - Add Reply Authority shared client, browser-use streaming reply preview, and prepared reply sending.

  Browser-use now streams Reply Authority progress into an in-page preview panel, stores signed replies
  behind opaque `preparedReplyId` values, and sends via `zhipin_send_prepared_reply` without exposing
  signed envelopes to callers. Sending reuses the currently selected chat when it already matches the
  prepared reply target, while still reopening and validating stale targets as a fallback. The preview
  panel also shows a lightweight loading spinner during generation.

  Smart-reply now reuses the shared Reply Authority client for the existing non-streaming
  `generate_reply` flow. Roll/OpenClaw orchestration docs were updated to describe opaque prepared
  reply artifacts instead of passing signed envelopes through orchestrators.

- Updated dependencies [[`a600efb`](https://github.com/steveoon/roll-agent/commit/a600efb3f3db513801fac22555e7abbc4342e936)]:
  - @roll-agent/reply-authority-client@0.1.1

## 1.2.3

### Patch Changes

- Updated dependencies [[`256d676`](https://github.com/steveoon/roll-agent/commit/256d6765dfb451e7aca57121e304bfba54e56752)]:
  - @roll-agent/sdk@0.1.6

## 1.2.2

### Patch Changes

- [#60](https://github.com/steveoon/roll-agent/pull/60) [`1ed08f8`](https://github.com/steveoon/roll-agent/commit/1ed08f80de0dfdd5bb6d04622dbdd756b8df0a05) Thanks [@steveoon](https://github.com/steveoon)! - docs(smart-reply): clarify preferredBrand passthrough rules and diagnostics contract
  - SKILL.md 补充招聘场景调用约束：`preferredBrand` 仅在 `communicationPosition` 含连字符类分隔符时透传第一段，禁止用通用岗位名或候选人公司名填充
  - 明确 `diagnostics.brandResolutionSource="none"`、`resolvedBrand=""`、`ageGate.status="unknown"` 均为合法服务端结果，不是 tool 调用失败
  - 工作流步骤补充"调用前补齐页面信号"阶段，序号从 4 步更新为 6 步
  - 新增 reply-authority-client 测试：验证 preferredBrand 信号原样透传、通用岗位名不伪造品牌

## 1.2.1

### Patch Changes

- [#56](https://github.com/steveoon/roll-agent/pull/56) [`51a83d6`](https://github.com/steveoon/roll-agent/commit/51a83d62863d6f4a6eb7f0d142240b603065a6a0) Thanks [@steveoon](https://github.com/steveoon)! - feat(smart-reply): make Reply Authority HTTP timeout configurable via `REPLY_AUTHORITY_TIMEOUT_MS`
  - 新增可选环境变量 `REPLY_AUTHORITY_TIMEOUT_MS`，支持通过 `agents.env.smart-reply-agent` 注入，覆盖默认超时
  - 默认超时从 20_000ms 调整为 30_000ms（更贴近真实网络波动下 Reply Authority Service 的响应分布）
  - 严格解析：非正整数、含空白或科学记数法等非规范值会静默回落到默认，避免意外的短超时
  - `diagnostic_status` 诊断 tool 会返回该 env 的 `{present, fingerprint}`，`roll agent info` 据此展示 `未设置（使用默认值）` / `✓ from yaml (stable)` / `⚠ from shell (ephemeral)` 等漂移标签

## 1.2.0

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

## 1.1.0

### Minor Changes

- [#52](https://github.com/steveoon/roll-agent/pull/52) [`a73f10a`](https://github.com/steveoon/roll-agent/commit/a73f10ae62a591a4e8c66aef8336b211af0db68e) Thanks [@steveoon](https://github.com/steveoon)! - feat: add recruiter binding resolution and v2 envelope verification
  - smart-reply agent now accepts direct `recruiterBinding` or proxy `recruiterUsername`, resolving recruiter bindings before calling Reply Authority Service when needed
  - browser-use agent now expects v2 signed envelopes and validates recruiter binding before sending replies

## 1.0.0

### Major Changes

- [#47](https://github.com/steveoon/roll-agent/pull/47) [`3b47ef0`](https://github.com/steveoon/roll-agent/commit/3b47ef041d8361621300e28ac69d619bd3164edb) Thanks [@steveoon](https://github.com/steveoon)! - refactor(smart-reply): 移除本地回复管线和 sync_brand_data

  generate_reply 已全切 Reply Authority Service 云端签发，本地 pipeline 不再需要。

  BREAKING CHANGES:
  - 移除 `sync_brand_data` tool，品牌数据同步改由 reply-authority-service admin API 负责
  - 移除 `./pipeline` 公开导出（package.json#exports）
  - 移除 DULIDAY_TOKEN / DULIDAY_BRAND_LIST_URL / DULIDAY_JOB_LIST_URL 环境变量需求
  - 删除本地 pipeline/、ai/、errors/ 模块和 data/ 目录
  - 类型层收缩为最小 schema（CandidateInfoSchema、ModelConfigSchema、FunnelStageSchema）

### Minor Changes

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

## 0.4.0

### Minor Changes

- [#41](https://github.com/steveoon/roll-agent/pull/41) [`521c7c5`](https://github.com/steveoon/roll-agent/commit/521c7c5e138512f2c999d5563d372ddd0f07be8e) Thanks [@steveoon](https://github.com/steveoon)! - feat(smart-reply): generate_reply 输出新增 replyPolicySource 字段，透传回复策略来源（file/default）

## 0.3.0

### Minor Changes

- [#37](https://github.com/steveoon/roll-agent/pull/37) [`d273c16`](https://github.com/steveoon/roll-agent/commit/d273c1690b613fff76e53beadfdae0447e124c95) Thanks [@steveoon](https://github.com/steveoon)! - refactor: 重构 `age-eligibility` 为 source chain + 纯评估器

  Breaking change:
  - `evaluateAgeEligibility()` 不再读取 `process.env` 或直接请求 Duliday API
  - `evaluateAgeEligibility()` 改为同步纯评估函数，输入从旧的
    `{ age, brandAlias, cityName, regionName, strategy }`
    变为
    `{ age, evidence, matchedCount?, total?, isComplete?, strategy }`
  - 如需默认取证链，请改用
    `createDefaultAgeEligibilitySources()` + `collectAgeEvidenceFromSources()`

  兼容行为：
  - `generateSmartReply()` 未传 `ageEligibilitySources` 时，默认优先使用 `configData`
  - 仅当 `DULIDAY_TOKEN` 与 `DULIDAY_JOB_LIST_URL` 都存在时，才追加 Duliday API fallback
  - `summary.matchedCount/total` 保留为“过滤后命中数 / source 总数”语义

## 0.2.0

### Minor Changes

- [#35](https://github.com/steveoon/roll-agent/pull/35) [`8719dc6`](https://github.com/steveoon/roll-agent/commit/8719dc6dcc0c0d8ae3963afd063ee22ebdb58c03) Thanks [@steveoon](https://github.com/steveoon)! - refactor: 重构岗位数据同步，消除捏造兜底，透传接口原值

  Position Schema breaking change:
  - 删除 scheduleType/urgent/attendancePolicy/schedulingFlexibility/requirements 5 个推断字段
  - 新增 jobCategory/laborForm/employmentForm/trainingRequired/probationRequired/
    perMonthMinWorkTime/perMonthMinWorkTimeUnit/sourceJobName 等接口直出字段
  - 新增 socialIdentity（社会身份，来自 hiringRequirement.figure）
  - Benefits 改为直接透传接口原值，不再做语义判断
  - HiringRequirements 扩展 languages/certificatesRaw/recruitmentRemark/socialIdentity
  - salary.base/memo 改为 nullable，context-builder 使用 salary.unit 替代硬编码单位
  - combinedArrangement 解析兼容小写驼峰字符串时间格式
  - context-builder: schedule 消费 employmentForm，requirements 消费 socialIdentity

  变更后需重新执行 sync_brand_data 同步岗位数据。

## 0.1.3

### Patch Changes

- [#33](https://github.com/steveoon/roll-agent/pull/33) [`5661430`](https://github.com/steveoon/roll-agent/commit/5661430138b6e86d6025d209702271ad3d3cd793) Thanks [@steveoon](https://github.com/steveoon)! - build: bundle published packages into single JS files via esbuild

  Replace multi-file tsc output with esbuild single-file bundles to eliminate
  internal file structure from dist/. Build pipeline is now
  tsc --emitDeclarationOnly → esbuild bundle → terser minification.
  .d.ts files preserved as-is for TypeScript consumers.

- Updated dependencies [[`5661430`](https://github.com/steveoon/roll-agent/commit/5661430138b6e86d6025d209702271ad3d3cd793)]:
  - @roll-agent/sdk@0.1.5

## 0.1.2

### Patch Changes

- [#28](https://github.com/steveoon/roll-agent/pull/28) [`5bbcc8e`](https://github.com/steveoon/roll-agent/commit/5bbcc8e5a5dee102dab477bf5654281359ca9aba) Thanks [@steveoon](https://github.com/steveoon)! - fix: Anthropic structured output compatibility for planTurn
  - Strip unsupported JSON Schema keywords (`maxItems`, `maximum`, `minimum`, `exclusiveMaximum`, `exclusiveMinimum`) from output schema sent to Anthropic models
  - Add `normalizeGeneratedTurnPlanOutput` to clip over-limit arrays before strict Zod validation
  - Only triggered when `classifyModel` starts with `anthropic/`; other providers unaffected
  - Original strict schema remains the internal contract — compatibility layer only affects what is sent to the LLM

## 0.1.1

### Patch Changes

- [#26](https://github.com/steveoon/roll-agent/pull/26) [`fd6f899`](https://github.com/steveoon/roll-agent/commit/fd6f89959e12be71469977d22ec525d02dad5e9c) Thanks [@steveoon](https://github.com/steveoon)! - build: add terser minification and remove source maps from published packages
  - Add shared `scripts/obfuscate.mjs` for post-tsc minification (compress + mangle with `keep_classnames`)
  - Disable `sourceMap` and `declarationMap` in root `tsconfig.build.json`
  - Add `scripts/verify-published-packages.mjs` for tarball-level publish verification
  - `.d.ts` files remain intact for TypeScript consumers

- Updated dependencies [[`fd6f899`](https://github.com/steveoon/roll-agent/commit/fd6f89959e12be71469977d22ec525d02dad5e9c)]:
  - @roll-agent/sdk@0.1.4

## 0.1.0

### Minor Changes

- [#23](https://github.com/steveoon/roll-agent/pull/23) [`3f30c29`](https://github.com/steveoon/roll-agent/commit/3f30c2903017576c4fcc627e366b9e9253296760) Thanks [@steveoon](https://github.com/steveoon)! - feat(smart-reply): publish as public npm package with pipeline sub-path export
  - Rename from `smart-reply-agent` (private) to `@roll-agent/smart-reply-agent` (public)
  - Add `./pipeline` sub-path export exposing `generateSmartReply` and all related types
  - Add `rollAgent` manifest for stdio on-demand agent registration
  - Exclude test files from build output
  - Update SKILL.md with capability boundary, routing signals, and cross-agent workflow
  - Add `references/reply-policy-schema.md` documenting all configurable policy fields

## 0.0.2

### Patch Changes

- Updated dependencies [[`4b55128`](https://github.com/steveoon/roll-agent/commit/4b551281215d1848ca87c5da86866e3831189b3e)]:
  - @roll-agent/sdk@0.1.2

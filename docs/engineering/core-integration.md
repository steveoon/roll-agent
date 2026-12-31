# Core 配置、CLI 与开发态接线

修改配置发现/迁移、ask 路由与提参、CLI 交互/懒加载、Agent 启动或 workspace 依赖解析时读取。

本文承接根 [AGENTS.md](../../AGENTS.md) 的专项工程约定。下文源码路径均相对于仓库根目录。

## CLI 命令树（citty，懒加载子命令）

```
roll agent add|install|remove|list|start|stop|info|health   Agent 管理
roll run <agent> <tool> [args]               声明式调用
roll ask "<message>"                         LLM 智能路由
roll chat [message]                          会话式入口（全屏 TUI；--server 为旧兼容入口）
roll login|logout|whoami                     Roll 统一产品账号登录、登出与状态查看（logout 支持 --unenroll-companion；chat/ask/run 及 schedule add/run-now/resume 需先登录，chat 交互式终端支持引导登录；runtime serve --stdio 由上层宿主自行鉴权）
roll auth chatgpt <login|status|...>         外部模型订阅账号授权
roll runtime serve --stdio                   Runtime Protocol stdio 服务
roll skills list|get|path|install            Skill 发现、读取与安装
roll browser stop|clear-data                 Browser Runtime 运维
roll companion <enroll|unenroll|enable|...>  Companion daemon / relay 管理（已登录账号时 enroll 免 --code-stdin 一键绑定）
roll config set|get|init|migrate             配置管理
roll setup                                   交互式初始配置
roll ui                                      React 配置台
roll update [--check]                        更新 roll 及已注册 Agent
roll schedule add|list|show|remove|pause|resume|run-now|runs|cancel|prune|status|daemon     定时任务
roll schedule service install|uninstall|restart|status                                      用户级调度服务
roll doctor                                  系统诊断
```

## CLI 交互约定

- 登录检查未通过时，`roll ask --json` 返回 `status=failed`、`stage=auth` 和 `message`，`roll run --json`（含批量模式）返回 `ok=false`、`code` 和 `error`。两者都向 stderr 提示登录并以状态码 1 退出。
- `roll logout` 默认保留 Companion 绑定。指定 `--unenroll-companion` 时，`companionUnenrolled` 表示本机绑定已清除，`companionRemoteRevocationConfirmed` 表示已确认远端撤销。解绑失败或无法确认远端撤销时，账号仍会退出，命令返回状态码 1。

- 不要随意改变已有 CLI 交互方式；交互形态也是产品契约的一部分。修改全屏工作台的布局、渲染或输入分派时，同时遵守[全屏 TUI 工程约定](chat-tui.md)。
- `roll chat` 基础 REPL 保留 `clack` 选择式提示。全屏 TUI 每次工具审批默认选中拒绝，方向键选择、回车确认。详情翻页不得改变选项。文件变更优先展示 Runtime 提供的 `fullDiff`，其他工具展示脱敏后的参数。
- 全屏 TUI 只在空闲时提交消息或执行输入框命令。回复和取消期间保留新草稿与附件，状态通知不得清空输入。发送准备失败或取消时，仅在输入框和附件都为空时一起恢复原文与图片。快捷键回归通过真实 TUI 键盘分派验证。
- 如果为了 REPL/stdin 复用重构确认逻辑，必须保持用户可见交互不变，并补充测试覆盖确认后输入流仍可继续使用。

## 配置文件发现链

`loadConfig()` 按以下优先级查找配置：
1. `--config` 显式路径
2. 从 `cwd` 向上逐级查找 `roll.config.yaml` / `roll.config.yml`
3. 回退到内置默认配置

加载管线：YAML 解析 → kebab-case→camelCase → `${ENV_VAR}` 替换 → 迁移检测（命中则提示 `roll config migrate`）→ 深度合并默认值 → Zod 校验 → `~/` 路径展开。

Agent 管理命令（start/stop/health/list 等）使用 `loadAgentsConfig()` 只解析 `agents` 段，不应被无关的全局 schema breaking change 误伤。

## 配置迁移（Breaking Schema Change）

- breaking config schema change 不恢复旧字段兼容，而是通过 `config/migration.ts` 注册迁移规则
- `roll config migrate` 负责备份原文件并应用最小自动迁移
- `roll doctor` 与 `roll update --check` 会报告“配置需要迁移”状态
- `roll update` 不隐式改写用户配置，只在升级前后输出高可见提醒
- `roll agent install` 和 `roll update` 在 stderr 分阶段报告进度。非交互终端输出普通日志，不刷新屏幕；交互终端在结束或失败时恢复光标。

## `roll ask` 两阶段调用与 Tool Schema 语义不可篡改原则

`roll ask` 将自然语言转为 tool 调用，分两阶段：

1. **路由阶段**（`llm-router.ts`）— LLM 只选择 agent + tool，不提取参数
2. **提参阶段**（`extraction-schema.ts` / `argument-extractor.ts`）— LLM 按 tool `inputSchema` 提取参数，preflight 校验后再调用

**核心原则：extraction schema 不得改写原始 tool `inputSchema` 的类型语义。**

- 原始 `inputSchema` 是 MCP tool 的契约，preflight 和 `callTool()` 始终以它为准
- extraction schema 只做“适配 LLM structured output”的变换，例如 `additionalProperties: false`、provider 兼容的 `required` 处理
- **不可提取的字段必须剔除，不得降级类型**。例如 `z.record()` 这类开放 object 无法从自然语言可靠提取，应从 extraction schema 中移除，让 preflight 返回 `needs_input` / `requires_explicit_input`
- 这类参数由 `roll run --input-json` 或上层编排器显式提供

**禁止的反模式：** 为兼容某个 provider 的 structured output 限制，把合法 tool 输入的 schema 类型从 `object` 改成 `string`。这会导致 extraction 产出的类型与 preflight 期望的类型前后不一致，让一整类合法 MCP tool 在 `roll ask` 下不可用。

## CLI 懒加载

citty 子命令通过动态 `import()` 懒加载，CLI 启动不会加载所有命令模块。

### CLI 懒加载发布坑（必读）

- 历史问题：全局安装后执行 `roll agent health` 报错 `Cannot find module .../agent-health.ts`
- 本质原因：`tsc` 的 `rewriteRelativeImportExtensions` 对动态 `import()` 的改写并不总是可靠，某些懒加载写法会在 `dist` 中残留 `.ts` specifier，运行时（只存在 `.js`）直接崩溃
- 编码规则：不要在懒加载点直接写死 `import("./xxx.ts")`；统一用 helper 根据 `import.meta.url` 推断当前后缀（`.ts/.js`），再拼接并 `import()`
- 发布前校验：必须执行 `pnpm --filter @roll-agent/core build && node packages/core/dist/cli/index.js agent health`，无已注册 agent 时输出“暂无已注册 Agent”即通过

### 启动与会话分段性能追踪（`ROLL_PERF_TRACE=1`）

- 设置环境变量 `ROLL_PERF_TRACE=1` 后，CLI 启动链（`bin/roll.js` → `cli/index.ts` → `runtime-serve` → `runtime-server-host`）与 Runtime 会话热路径会向 `stderr` 输出 `{"type":"roll.perf",...}` JSONL 分段耗时记录，绝不污染 `stdout`。
- 未设置该环境变量时仅做一次环境变量判断，零额外 I/O 开销。

### `runtime serve --stdio` 打包快速入口

- `packages/core` 构建会通过 `scripts/build-runtime-serve-bundle.mjs` 生成 `dist/runtime-serve/entry.mjs`（esbuild ESM + `splitting: true` 按需拆分 `mcp/client-manager` chunk，并自动生成 `dist/runtime-serve/THIRD_PARTY_NOTICES.txt`）。
- `bin/roll.js` 仅在参数严格匹配 `runtime serve --stdio`（白名单参数，不含 `--help`/`-h`/`--version`）且产物存在时短路加载该入口；设置 `ROLL_DISABLE_RUNTIME_BUNDLE=1` 可强制回退至标准 `dist/cli/index.js` 做对照或紧急回退。

### 宿主认证桥接（`ROLL_HOST_AUTH_BRIDGE_*`）与 `authScope` 隔离

- 宿主应用（如 Roll Desktop）启动 `roll runtime serve --stdio` 时，可通过 `ROLL_HOST_AUTH_BRIDGE_URL`（仅限 loopback `127.0.0.1` / `localhost` / `::1`）与随机进程秘钥 `ROLL_HOST_AUTH_BRIDGE_TOKEN` 提供本机私有认证桥接（`GET /v1/auth/status`、`POST /v1/auth/reply-authority/exchange`）。
- Core 在启动最早阶段将桥接凭据捕获至私有内存并立即擦除所有 `ROLL_HOST_AUTH_BRIDGE_*` 环境变量，同时在 spawn 子 Agent 与 shell 子进程前再次 strip，避免凭据泄露。
- 宿主认证桥接启用（含配置非法锁定错误态）时，Core 严禁回退读取 CLI 的 `~/.roll-agent/auth/roll/session.json`；显式静态 `REPLY_AUTHORITY_BEARER_TOKEN` / `REPLY_AUTHORITY_TOKEN_FILE` 配置仍保持最高优先级。
- `core-managed` 的动态票据 Agent（如 `browser-use-agent`）在 `runtime.json` sidecar 中记录脱敏的 `authScope`（如 `cli:<hash>`、`desktop:<hash>`、`static`），并在已登录宿主模式下按 `authScope` 隔离 `REPLY_FEEDBACK_OUTBOX_DB_PATH`。身份不同时，交互式会话可重启空闲进程来切换身份。有活跃租约时拒绝复用，防止跨账号串票与内存草稿泄露。

### 浏览器 Agent 跨项目复用

- 同一账号的不同项目可以共用 `browser-use-agent`，前提是浏览器实例配置一致。Core 根据启动环境中的 `BROWSER_INSTANCES_JSON` 计算 SHA-256 摘要，保留默认实例、实例顺序和各实例配置。实例表为空时使用旧版单浏览器的身份配置。`runtime.json` 只记录摘要 `browserConfigDigest`，不写入 CDP 地址或浏览器目录。
- 配置不一致或旧进程缺少摘要时，对话、定时任务和 `roll agent start browser-use-agent` 可重启空闲进程。同一身份下原有的常驻设置会保留。如仍有会话或任务占用，先结束占用再重试。
- `roll run`、`roll ask` 和 `roll browser stop` 不自动切换进程。遇到配置冲突时，在目标项目目录运行 `roll agent start browser-use-agent` 后重试。只读诊断和 `roll agent tools` 仍可查看现有进程。

### Windows 原生进程身份模块与调度宿主

- `packages/core` 构建会通过 `scripts/build-win32-native.mjs` 将纯 C Win32 N-API v3 模块复制到 `dist/native/win32-{x64,arm64}/process-identity.node`（进程内直接调用 `GetProcessTimes`，输出与 PowerShell `.NET` 逐位一致的 `pst-v2`/`pst-v1` token）。
- 仅从 `@roll-agent/core` 包内信任路径加载；缺失、加载失败或设置 `ROLL_DISABLE_WIN32_NATIVE_IDENTITY=1` 时静默回退到可信 `SystemRoot` PowerShell `.NET` 链路。
- 同目录的 `Roll Server.exe` 是 Windows 宿主的安装来源。`execution-environment/windows-server-host.ts` 负责解析、同步独立副本和构造启动参数。计划任务仅注册用户目录中的副本。安装来源缺失时保留原服务。

## 本地开发态启动回退（Dev Spawn Fallback）

`pnpm dev` 下 roll-core spawn 子 Agent 时读 `package.json#rollAgent.start`（`node dist/index.js`），但 workspace 内 SDK exports 指向 `.ts` 源码，裸 `node` 无法处理。`registry/dev-spawn.ts` 在 spawn 前自动检测并回退：

- 仅 `local-path` / `git` source 生效；`installed-package` / `remote-manifest` 跳过
- 仅 `node` + 单参数 `dist/*.js` + 对应 `src/*.ts` 存在时触发
- 覆盖 on-demand stdio（run/ask/update）和 core-managed（process-manager）两条路径

## Workspace 依赖解析

SDK 的 `exports` 在开发时指向 `./src/index.ts`（直接引用源码），发布时通过 `publishConfig.exports` 指向 `./dist/`。这样 workspace 内其他包（如 `smart-reply-agent`）无需先构建 SDK 即可获得类型。

## Configuration

`roll.config.yaml` — YAML 格式，支持 `${ENV_VAR}` 环境变量引用。Zod schema 定义在 `packages/core/src/config/schema.ts`。

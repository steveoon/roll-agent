# AGENTS.md

本文件提供仓库级工程约定。先遵守核心规则，再按当前任务读取相关专题；详细契约见下方入口。

## Project Overview

**花卷 Agent (Roll)** — 轻量级 Agent 编排系统。CLI 命令：`roll`，npm 组织：`@roll-agent`。

`@roll-agent/core` 负责 CLI、配置、Agent/MCP 接线与宿主集成；
`@roll-agent/runtime` 负责 ConversationEngine、ThreadStore、策略、Tool Bridge 与 scheduler 账本。
子 Agent 通过 MCP 协议接入。

## 核心架构与行为约束

- 依赖方向为 **Core → Runtime → Protocol / 第三方基础库**；Runtime 的源码、类型、测试与包依赖不得反向依赖 Core。
- 通用执行、取消、预算、压缩、审批及持久化归 Runtime；配置、认证、Provider 适配、Registry/MCP 和 OS 进程管理归 Core。宿主能力由 Runtime 定义中立接口，Core 实现并注入。
- 跨进程契约归 Protocol；Node/Electron 消费者优先使用 client-node。不得把完整配置、认证服务、Registry 或具体 MCP manager 重新传入 Runtime。
- 参数透传不等于功能生效：Provider 变化验证最终请求，执行规则验证 Runtime 状态与实际副作用；边界改动保留默认值、资源所有权和生命周期验证。
- 保持现有 CLI 交互契约。`roll chat` 基础 REPL 使用 clack 选择式提示，全屏 TUI 工具确认默认选中拒绝。交互方式变化需用户明确要求或方案先确认。
- `roll chat` 全屏 TUI 是现代终端工作台。用终端原生能力提供 GUI 级的直接操作与流畅反馈，跨终端保持视觉层级和操作语义一致。鼠标与键盘并用，滚动、悬停、点击、拖选复制无需手动切换鼠标模式。
- 新增或修改公开行为时同步相关文档；发布型变更按 changeset-workflow 判断版本与 changeset 覆盖。
- 如意 macOS 原生助手的 Swift 源码在仓库外私有维护。公开仓库和 npm 包仅接收已签名、公证并核对摘要的双架构原生程序，用户安装时不编译。推送前核查全部待推送提交，不得推送含私有源码的历史；签名配置、本机路径和私有仓库信息不得写入公开文档。详见[原生助手发布约束](docs/engineering/release.md#如意-macos-原生助手)。

## 按任务读取

下面的条件指任务实际涉及的行为或契约。修改或审查命中项时，先读取对应文档；跨模块工作读取相关项，范围扩大时补读。纯文字修正按实际需要查阅。

| 任务涉及 | 文档入口 |
| --- | --- |
| 包职责、宿主边界、Agent 注册/集成、SDK 公开契约 | [架构与宿主集成](docs/engineering/architecture.md) |
| 调度状态机、claim/lease、重试/超时、进程树、daemon/service、schedule 命令 | [Scheduler 工程约定](docs/engineering/scheduler.md) |
| 压缩预算、摘要、checkpoint、历史回查、旧会话与协议兼容 | [上下文压缩契约](docs/engineering/context-compaction.md) |
| 长任务上下文、摘要、提示词或工具裁剪改动的 A/B 效果回归评估 | [长任务 Harness 评测标准](benchmarks/long-context/README.md) |
| Sampling、Skills、system prompt、工作区指令、Tool Batch、资源锁 | [Chat 与工具执行](docs/engineering/chat-and-tools.md) |
| 全屏 Chat TUI、主题与布局、动效、键鼠交互、Markdown 渲染、终端兼容与渲染性能 | [全屏 TUI 工程约定](docs/engineering/chat-tui.md) |
| Chat 启动、输入延迟、流式渲染、窗口缩放的 PTY 正确性与性能回归 | [Chat PTY 评测标准](benchmarks/chat-pty/README.md) |
| 配置发现/迁移、ask 提参、CLI 交互/懒加载、Agent 启动、workspace 依赖 | [Core 接线](docs/engineering/core-integration.md) |
| 发布、打包、workflow 权限、依赖供应链策略或 npm 发布清单 | [发布供应链约束](docs/engineering/release.md) |

涉及 Changesets、semver、版本 PR 或发布验证时，使用 [changeset-workflow](.agents/skills/changeset-workflow/SKILL.md)。

## Development Commands

```bash
# 开发（零编译，Node.js Type Stripping 直接运行 .ts）
pnpm dev                          # 运行 CLI 入口
pnpm dev -- agent list            # 运行子命令

# 构建与检查
pnpm build                        # 构建/混淆各包，并构建 Core React 配置台（输出 dist/）
pnpm typecheck                    # tsc --noEmit 类型检查
pnpm lint                         # ESLint 9 + neostandard
pnpm format                       # Prettier 格式化
pnpm format:check                 # 检查格式

# 测试（node:test + node:assert/strict）
pnpm test                         # 运行所有包的测试
pnpm test:scripts                 # 根级发布/供应链脚本测试
pnpm test:e2e                     # Core E2E
node --experimental-strip-types --experimental-sqlite --test packages/core/src/config/schema.test.ts  # 单文件

# 单包操作
pnpm --filter @roll-agent/core typecheck
pnpm --filter @roll-agent/sdk build
pnpm --filter @roll-agent/smart-reply-agent dev
```

**仓库开发环境**：Node.js 下限以根 `package.json#engines`（`>=24.0.0`）为准，pnpm 版本以 `package.json#packageManager` 为准；运行命令前核对当前声明与本地工具链。
`@roll-agent/core` 要求 Node.js ≥24.0.0（入口前置版本守卫），其余库与子 Agent 包保持各自 `engines.node`（≥22.6.0 / ≥22.13.0）。

## TypeScript 约束

### Type Stripping 兼容（erasableSyntaxOnly）

- 使用 `import type` 分离类型导入（`verbatimModuleSyntax`）
- 禁止 `enum`、`namespace`、构造函数参数属性 — 用 `as const` 对象替代
- 导入路径**必须**使用 `.ts` 扩展名（`allowImportingTsExtensions`）
- 构建时 `rewriteRelativeImportExtensions` 自动将 `.ts` 重写为 `.js`

### 严格模式

- 零 `any` — 使用 `unknown` + 类型收窄
- `exactOptionalPropertyTypes`、`noUncheckedIndexedAccess` 均开启
- 所有 strict 标志启用

### 类型设计

- 公共类型、复杂泛型、推断问题和难解编译错误可用 `typescript-magician`。普通改动核对受影响的调用点和包级类型检查。
- 优先从运行时常量或 Zod schema 派生类型，避免同一契约重复声明。泛型只约束实际使用的属性。异构集合可用基础接口承载各具体泛型实现。
- 需要区分同形值时考虑品牌类型及校验工厂。优先用类型收窄验证边界输入。按穷尽性和可读性选择 `Record` 映射、`switch` 或条件分支。

### tsconfig 策略

- `tsconfig.base.json` — 开发/IDE 用（noEmit，`"types": ["node"]`）
- `tsconfig.build.json` — 发布构建用（输出 .js + .d.ts，无 source map）
- 各包 `tsconfig.json` extends base，`tsconfig.build.json` extends root build

## 日志输出约定

- **stdout** — 仅输出数据（供管道和 `--json` 结构化输出）
- **stderr** — 所有日志、状态信息、彩色输出（chalk/ora）

这是为了避免 stdio 模式下日志干扰 MCP 协议通信。SDK 的 `AgentLogger` 也遵循此规则。

全屏 TUI 运行期间由渲染器独占终端画面。业务代码通过 TUI 状态和通知展示反馈，不直接写 stdout/stderr，也不通过 `console`、进度条或手写 ANSI 绕过渲染器。

## Testing

使用 Node.js 内置 `node:test` + `node:assert/strict`，零外部测试依赖。测试文件与源码同目录，命名 `*.test.ts`。

## Code Style

- ESLint 9 flat config + neostandard（`noStyle: true` 避免与 Prettier 冲突）
- 格式以仓库 Prettier 配置和 `pnpm format:check` 为准。
- ESM Only：`"type": "module"`，使用 `import.meta.dirname` 替代 `__dirname`
- CLI 参数命名一律使用 `kebab-case`（如 `--input-json`、`--input-file`），citty 内部自动转为 camelCase 访问。`--help` 输出中呈现的参数名必须是 kebab-case

## 维护这些约定

- 根文件保留稳定的核心规则、常用命令和任务入口；实现细节与完整示例维护在对应专题。
- 新增或搬移约定时同步入口与相对链接，核对规则没有遗漏，并检查根文件字节数，为加载预算留余量。
- 专题是按需读取的完整契约；不要把同一份详细清单复制到多处。可自动检查的规则优先由现有 lint、测试或 CI 执行。

## Vercel AI SDK

Apply [ai-sdk](.agents/skills/ai-sdk/SKILL.md) to work on the Vercel AI SDK. Resolve the package that imports `ai` and check its installed version, documentation, types and source. If local documentation is unavailable, use the matching official version.

Preserve the existing provider, authentication, gateway, model ID and agent loop unless the task calls for changing them. The skill’s setup, model selection, DevTools and migration advice applies only to the corresponding requested work. Questions and reviews require no installs, network model discovery, credentials or dependency edits. Verify provider changes at the final request and run the affected package checks.

<!-- gitnexus:start -->
## GitNexus

Resolve the repository by checkout path before relying on the index (expected name `roll-agent`). Confirm the worktree, target commit and freshness. For public contracts, cross-module refactors and critical state changes, inspect affected callers and execution paths. Use `context` or `impact` when the graph adds evidence. Local edits that preserve contracts need no per-symbol graph pass.

- Warn about HIGH or CRITICAL before editing. Check direct callers against actual contracts. Resolve UNKNOWN, missing, partial or truncated results using current source and focused tests. An empty result cannot establish safety.
- For renames, prefer a semantic preview and verify references afterward. Before committing, inspect the actual diff and relevant checks. Use `detect_changes` where useful, with the correct worktree and verified PR merge-base.
- Continue from source if the graph is stale or missing. A read-only review does not authorize reindexing or installing tools. For an authorized refresh use the existing runner or installed CLI with `analyze --index-only` to preserve project guidance.
<!-- gitnexus:end -->

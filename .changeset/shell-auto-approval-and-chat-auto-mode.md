---
"@roll-agent/runtime": minor
"@roll-agent/core": minor
---

对齐 `runtime.approval.default: auto` 的常规 Shell 命令放行与越界拦截契约，并新增 `chat.auto-approve` 会话自动批准开关：

- **策略层放行工作区常规 Shell 并贯穿越界与破坏性拦截（`@roll-agent/runtime`）**：将工作区内普通未归类命令注解调整为非只读，使 `runtime.approval.default: auto` 在前台与无人值守中统一自动放行普通工作区操作（默认 `guarded` 策略保持逐条确认）；同时区分路径审计明确拒绝的越界风险（`workspace-escape` / `escapesWorkspaceHint`）与破坏性操作（`rm` / 管道解释器 / 高危 Git 覆写等），覆盖 `roll.bash`、`roll.powershell` 与 `roll.exec_command`，确保越界与高危目标在前台要求确认、在无人值守留下待确认记录。
- **支持 `roll chat` 启动默认开启 `⚡ auto` 并按线程来源隔离（`@roll-agent/core`）**：新增 `chat.auto-approve`（默认 `false`），开启后普通交互式 `roll chat`（Ink TUI 与基础 REPL）自动进入会话自动批准模式，并按线程来源（`origin` / `derivedFrom`）对原定时任务线程及源自定时任务的讨论会话（覆盖启动、`--from-run`、`--session`、`--last`、`/resume` 与 `/schedule`）统一保持关闭；同时在 `roll ui` 配置台的 `runtime.approval.overrides` 输入框提供内置工具名下拉补全建议。

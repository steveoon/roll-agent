---
"@roll-agent/runtime": minor
"@roll-agent/core": minor
---

对齐 `runtime.approval.default: auto` 的常规 Shell 命令放行语义，并新增 `chat.auto-approve` 会话自动批准开关：

- **策略层放行常规 Shell 并精准拦截破坏性操作（`@roll-agent/runtime`）**：将未归入只读白名单的常规 Shell 命令注解调整为非只读而非一律视为破坏性操作，使 `runtime.approval.default: auto` 在 `roll chat` 与后台定时任务中均可自动放行工作区内的常规命令（默认 `guarded` 策略仍保持逐条确认）；同时补强任意文件删除（`rm` / `rmdir` / `unlink` / `find -delete` / PowerShell `Remove-Item` 等）、管道执行解释器（`| sh`）、高危 Git 覆写命令及越出工作区根目录命令的破坏性拦截保护。
- **支持 `roll chat` 启动默认开启 `⚡ auto` 与配置台工具建议（`@roll-agent/core`）**：新增 `chat.auto-approve`（默认 `false`），开启后交互式 `roll chat`（全屏 TUI 与基础 REPL，不含 `--from-run` 或定时任务续聊快照）自动进入会话自动批准模式，仍可随时用 `Shift+Tab` 或 `/auto` 切换；同时在 `roll ui` 配置台的 `runtime.approval.overrides` 输入框提供内置工具名下拉补全建议。

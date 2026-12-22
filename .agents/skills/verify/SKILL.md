---
name: verify
description: 使用隔离的 HOME 和 expect PTY 端到端验证 Roll CLI 的 clack 向导及 Ink 界面。适用于检查 roll setup、roll chat、roll agent install 和 roll config 的交互、配置写入与错误处理。
---

# roll CLI 端到端验证配方

## 启动 CLI（开发模式，零构建）

```bash
node --experimental-strip-types /path/to/repo/packages/core/src/cli/index.ts <command>
```

- 开发环境按根 `package.json` 的 Node 版本要求运行。只有在验证 Node 22.6–22.12 的兼容性时，直接运行使用 SQLite 的命令才需要手动加 `--experimental-sqlite`。发布版 `packages/core/bin/roll.js` 会自动补上。
- 加 `--disable-warning=ExperimentalWarning` 减噪。

## 环境隔离（必做）

- 在子 shell 中用 `export HOME=$(mktemp -d)` 隔离 `~/.roll-agent`（registry/缓存/agents）与 `~/roll.config.yaml`。
- **cwd 必须在 repo 外**（如 `$HOME/work`），否则配置发现链会命中 repo 根的 `roll.config.yaml`。
- 宿主 shell 可能带着 `REPLY_AUTHORITY_*` / `RECRUITMENT_EVENTS_*` 等真实 env——env 检测（`inspectAgentEnvRequirements`）认 `process.env`，要驱动「缺 env」分支必须 `env -u VAR1 -u VAR2 ...` 显式清除。

## expect 驱动交互式界面（clack 向导 / Ink TUI）

在仓库根目录用 `expect` 执行下面的 Tcl 示例。它创建隔离目录，确认向导进入 provider 选择页，然后取消。检查日志后清理该临时目录。

```tcl
set cli [file normalize packages/core/src/cli/index.ts]
set vhome [exec mktemp -d]
puts $vhome
file mkdir $vhome/work
cd $vhome/work
set stty_init "rows 40 columns 120"
log_file -noappend $vhome/log
spawn env -i PATH=$env(PATH) HOME=$vhome TERM=xterm-256color node --experimental-strip-types $cli config setup llm
expect {
    "provider" { sleep 1 }
    timeout { exit 1 }
    eof { exit 1 }
}
send "\x03"
expect {
    eof {}
    timeout { exit 1 }
}
```

- 匹配点选 **ASCII 片段**（"provider"、"API key"、"npmmirror"）；中文匹配不稳定。
- clack 确认框使用 `y` 或 `n`。选择时用 `\033\[B` 下移，多选用空格切换，按 `\r` 确认。先核对当前选项、顺序和默认勾选状态，等界面渲染完成再发送按键。
- 事后分析：`perl -pe 's/\e\[[0-9;?]*[a-zA-Z]//g' log | grep -v '^\s*$'`。

## 值得驱动的流程

- `roll config setup llm`：假 key `sk-fake-verify-key`，观察成功消息与 `~/roll.config.yaml` 写入。
- `roll agent install browser-use --skip-browser-setup` 会通过 npm 实际安装包。只在需要验证安装流程时执行，并检查隔离 HOME 中的安装结果。
- 用 `roll setup` 或 `roll chat` 验证首次使用流程，按需选择 Agent，npm 安装步骤可设置 300s 超时。
- catalog 缓存：`roll agent list --available` 触发发现，检查 `$HOME/.roll-agent/catalog-cache.json`。

## 坑

- expect 默认 timeout 10s，npm 安装/doctor 步骤要单独调大。
- Ink TUI 的提示符是 `›`（UTF-8）不是 ASCII `>`，匹配 banner 文本更稳（如 "Roll Agent v"）。
- 假 API key 能进 TUI 但无法对话；退出发 `\x03`。

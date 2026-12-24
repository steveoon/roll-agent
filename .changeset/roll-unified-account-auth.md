---
"@roll-agent/core": minor
"@roll-agent/reply-authority-client": minor
"@roll-agent/smart-reply-agent": patch
---

升级后，请先以运行 CLI 或自动化脚本的系统用户执行 `roll login`。未登录时，非交互的 `chat`、`ask`、`run` 和 `schedule add/run-now/resume` 会以状态码 1 退出。

- `@roll-agent/core`：新增 `roll login` / `roll logout` / `roll whoami` 统一账号认证（OAuth2 PKCE + Ed25519 JWKS）；打通 Companion Relay 免 `--code-stdin` 一键绑定与双端吊销闭环；为 `smart-reply-agent` 自动供给 Reply Authority 动态短期票据并支持长会话/长批次无感续期；为 `chat` / `ask` / `run` 及主动调度命令增加登录门禁（`roll chat` 交互式终端支持一键引导登录，`runtime serve --stdio` 保持由上层宿主独立鉴权），并在 `roll doctor` 中增加只读账号状态检查。
- `@roll-agent/reply-authority-client`：每次请求从 `REPLY_AUTHORITY_TOKEN_FILE` 读取短期票据和可选的服务地址（含普通文件校验、体积上限与过期校验），保持既有显式与环境变量 Token 行为完全向后兼容。
- `@roll-agent/smart-reply-agent`：声明诊断环境变量列表新增 `REPLY_AUTHORITY_TOKEN_FILE`。

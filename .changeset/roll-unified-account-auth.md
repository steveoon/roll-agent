---
"@roll-agent/core": minor
"@roll-agent/reply-authority-client": minor
"@roll-agent/smart-reply-agent": patch
---

Roll 统一账号认证与全链路打通：

- `@roll-agent/core`：新增 `roll login` / `roll logout` / `roll whoami` 统一账号认证（OAuth2 PKCE + Ed25519 JWKS）；打通 Companion Relay 免 `--code-stdin` 一键绑定与双端吊销闭环；为 `smart-reply-agent` 自动供给 Reply Authority 动态短期票据并支持长会话/长批次无感续期；为 `chat` / `ask` / `run` 及主动调度命令增加登录门禁（`roll chat` 交互式终端支持一键引导登录，`runtime serve --stdio` 保持由上层宿主独立鉴权），并在 `roll doctor` 中增加只读账号状态检查。
- `@roll-agent/reply-authority-client`：新增 `REPLY_AUTHORITY_TOKEN_FILE` 热读支持（含普通文件校验、体积上限与过期校验），保持既有显式与环境变量 Token 行为完全向后兼容。
- `@roll-agent/smart-reply-agent`：声明诊断环境变量列表新增 `REPLY_AUTHORITY_TOKEN_FILE`。

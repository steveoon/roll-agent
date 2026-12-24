---
"@roll-agent/core": minor
"@roll-agent/reply-authority-client": minor
"@roll-agent/browser-use-agent": minor
---

让 `browser-use-agent` 同步接入 Roll 统一账号的 Reply Authority 动态短期票据体系，无需再手工配置 `REPLY_AUTHORITY_URL`、`REPLY_AUTHORITY_BEARER_TOKEN` 或 `REPLY_AUTHORITY_KEYS_URL`。

- `@roll-agent/reply-authority-client`：新增并导出 `resolveReplyAuthorityKeysUrl`，按 `REPLY_AUTHORITY_KEYS_URL` → `REPLY_AUTHORITY_URL` → `REPLY_AUTHORITY_TOKEN_FILE` 的顺序推导公钥端点（含普通文件校验、大小限制与协议校验）。
- `@roll-agent/browser-use-agent`：公钥加载支持从 `REPLY_AUTHORITY_URL` 或 `REPLY_AUTHORITY_TOKEN_FILE` 自动推导 `/.well-known/reply-authority-keys`，发送签名回复支持按需懒加载公钥并保持未登录/零配置通用网页浏览零开销启动；诊断环境声明新增 `REPLY_AUTHORITY_TOKEN_FILE`。
- `@roll-agent/core`：常驻 `browser-use-agent` 启动统一注入默认 `REPLY_AUTHORITY_TOKEN_FILE`（静态配置优先不覆盖），工具调用前按招聘工具分级保鲜票据文件且不重启常驻进程；`roll doctor` / `roll agent info` 比对运行态环境变量时纳入 Core 自动注入项，消除误报漂移警告。

---
"@roll-agent/core": major
---

通过 `roll runtime serve --stdio` 接入 Desktop Browser Bridge 的宿主需要升级。Runtime 在每次浏览器工具调用前通过 `POST /v1/browser-calls` 申请授权，已移除旧的 `GET /v1/browser-mode` 探测。请将宿主、Roll 和 browser-use-agent 配套升级，按 [Desktop Bridge 接入说明](https://github.com/steveoon/roll-agent/blob/main/agents/browser-use/references/desktop-bridge.md) 实现授权、查询与撤销。未配置 Bridge 的普通 CLI 和外部 Chrome 无需调整配置。

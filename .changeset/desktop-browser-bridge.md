---
"@roll-agent/browser": minor
"@roll-agent/sdk": minor
"@roll-agent/runtime": minor
"@roll-agent/core": minor
"@roll-agent/browser-use-agent": minor
---

支持 Desktop 内置浏览器受控桥接协同、按对话动态选择内置/外部 Chrome（`GET /v1/browser-mode`，无协议版本变更）、Issue #339 `existing-session` Playwright 按需懒连与 `browser_status` 状态区分、Runtime 宿主桥接凭据内存隔离与请求级 `_meta["roll/desktopBrowser"]` 透传、跨轮次绑定主目标页签锁定与后台不抢焦点，以及通用网页浏览工具与招聘必填配置门禁解耦。

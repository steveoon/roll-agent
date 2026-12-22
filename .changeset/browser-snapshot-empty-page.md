---
"@roll-agent/browser-use-agent": patch
---

修复 `browser_snapshot` 在没有可用页面时误报已打开多个页面的问题。现在会提示先打开目标网页，快照操作不会自动建页。

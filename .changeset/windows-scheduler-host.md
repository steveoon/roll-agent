---
"@roll-agent/core": patch
"@roll-agent/runtime": patch
---

修复 Windows 定时服务登录后常驻黑窗、重启时旧进程尚未退出导致重装失败的问题。宿主改为从独立的用户目录启动，避免锁住包内 EXE，并将启动错误追加到调度日志。`schedule setup` 和服务状态会提示宿主缺失及修复方式。Windows 上搜索和文件校验时也会隐藏子进程窗口。

Windows 和 macOS 上的 `roll update` 自动重启定时服务时会保留原任务目录、并发上限和历史保留策略。

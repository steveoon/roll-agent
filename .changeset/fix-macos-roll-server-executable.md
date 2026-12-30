---
"@roll-agent/core": patch
---

修复 macOS 定时任务服务因 Roll Server 缺少执行权限而在安装或升级时启动超时的问题。安装和重启会修复已有宿主副本的执行权限。若此前升级失败，请在更新后运行 `roll schedule service restart --installed-settings`，保留原服务设置并恢复调度。

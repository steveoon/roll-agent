---
"@roll-agent/core": patch
"@roll-agent/runtime": patch
---

修复用户服务模式下未固化安装时 `scheduler.retention` 配置导致项目级保留期回退为默认 30 天的问题（旧版未固化定义跳过自动清理以防误删），并避免在所属 `invocation` 仍存活时提前拆散删除同轮已终结审批记录以保证完成通知判定一致。

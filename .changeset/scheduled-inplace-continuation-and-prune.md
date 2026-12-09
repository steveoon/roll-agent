---
"@roll-agent/runtime": minor
"@roll-agent/core": minor
---

定时任务审批放行后改为在当次运行的原 `scheduled` 会话上原地续跑（不再克隆出新的普通交互会话污染对话列表，持锁后再刷新防重放快照，并兼容升级过渡期遗留的旧派生续跑线程）；新增 `scheduled` 会话生命周期清理与磁盘压缩能力（默认保留 30 天 / 每任务 100 条，支持 `scheduler.retention` 配置、账本与定时会话统一审批保护、daemon 每小时自动巡检与空闲补压），以及手动清理子命令 `roll schedule prune`。

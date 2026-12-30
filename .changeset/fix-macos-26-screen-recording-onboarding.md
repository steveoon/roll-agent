---
"@roll-agent/core": patch
---

修复 macOS 26 及以下定时任务授权「录屏与系统录音」时列表不显示且「+」弹窗默认位于 `/Applications` 难以找到 `Roll Server.app` 的问题：在原生 `Roll Server.app` 中增强 LaunchServices 与 ScreenCaptureKit TCC 自动注册，在 Roll UI 与 `roll schedule setup` 补齐应用路径展示与一键复制、一键在访达中定位 `Roll Server.app`（支持直接拖入或 `⌘⇧G` 粘贴路径）以及分版本操作指引。

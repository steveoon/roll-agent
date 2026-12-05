---
"@roll-agent/core": minor
"@roll-agent/runtime": minor
---

大幅缩短 `roll runtime serve --stdio` 与会话首发冷启动耗时，新增 Windows 原生进程身份校验并修复新库并发预检竞态：

- **Runtime 启动与预检优化（`@roll-agent/runtime`）**：新增零重依赖只读预检导出 `@roll-agent/runtime/preflight`（`inspectThreadLibrary`）与默认关闭的分段追踪导出 `@roll-agent/runtime/perf-trace`（`ROLL_PERF_TRACE=1` 时向 `stderr` 输出 JSONL）；精简启动链模块依赖，非 Git 工作区跳过 `git status` 子进程，增加 Skill 目录缓存与 bash profile 路径探测优化；同时修复 `ThreadStore` 首次建库与并发只读预检竞态——新库先在同目录暂存文件中完成 schema 初始化与 `user_version` 提交后再原子 `rename` 发布，避免新建空库被误判为 `v0 → v12` 需要迁移，且不放宽真实旧库的迁移保护。
- **Core 快速启动与 Windows 原生进程身份（`@roll-agent/core`）**：为 `roll runtime serve --stdio` 新增 esbuild 打包快速入口（`dist/runtime-serve/entry.mjs`，按需拆分 `mcp/client-manager` chunk 并生成 `THIRD_PARTY_NOTICES.txt`，支持 `ROLL_DISABLE_RUNTIME_BUNDLE=1` 回退）；新增 Windows `x64`/`arm64` 纯 C N-API v3 原生进程身份模块（`dist/native/win32-{x64,arm64}/process-identity.node`），进程内调用 `GetProcessTimes` 与 `WaitForSingleObject` 输出与 PowerShell `.NET` 一致的 `pst-v2`/`pst-v1` token，并在缺失、加载失败或设置 `ROLL_DISABLE_WIN32_NATIVE_IDENTITY=1` 时自动回退；同步瘦身 CLI/Runtime 懒加载链路并接入 `ROLL_PERF_TRACE=1` 分段埋点。

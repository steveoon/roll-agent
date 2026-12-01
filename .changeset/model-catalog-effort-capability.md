---
"@roll-agent/runtime": minor
"@roll-agent/core": patch
---

推理强度能力与模型上下文窗口统一收敛至动态 `ModelCatalog` 单一事实源，修复 `qwen4-max` 等新代际模型在会话内未识别推理强度的问题。

- **`@roll-agent/runtime`**：扩展 `ModelCatalog`（schema v2）保留 `models.dev` 的 `reasoning` 与结构化 `reasoningOptions` 元数据，新增 browser-safe 子路径导出 `@roll-agent/runtime/model-catalog` 与 `ModelCatalog.lookupEntry()` / `lookupCatalogModelEntry()`，支持旧版 v1 缓存自动升级并刷新随包内置快照。
- **`@roll-agent/core`**：`resolveThreadEffortCapability` 与思考强度校验改由 `ModelCatalog` 规格与当前 Provider 适配器可发送能力求交集推导（未知自定义模型保守返回 `unknown`），删除按代际硬编码的模型白名单正则；为 `roll runtime serve` 补齐磁盘 `ModelCatalog` 缓存加载与后台刷新，`ThreadModelHost` 按 `ModelCatalog` 数据引用惰性派生最新能力且保持 `configRevision` 稳定。

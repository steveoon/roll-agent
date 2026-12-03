---
"@roll-agent/runtime": minor
"@roll-agent/core": patch
---

修复 `qwen4-max` 等模型在会话中缺少推理档位的问题。Runtime 使用动态模型目录查询上下文窗口和推理能力，Core 按模型能力和 Provider 支持的参数提供可选档位。

- **Runtime** 的 v2 模型目录保留推理开关、档位和预算信息，新增可在浏览器使用的 `@roll-agent/runtime/model-catalog` 导出，以及 `ModelCatalog.lookupEntry()` 和 `lookupCatalogModelEntry()`。启动时遇到 v1 缓存会先使用内置 v2 快照，后台刷新成功后再替换旧缓存。
- **已打开的会话** 在目录刷新后，通过 `thread.model.get` 即可看到当前模型和目标模型的新档位。已选强度、挂起的模型切换和会话模型修订号均保留。
- **Core** 的 `roll chat` 首次启动、会话内切模、配置台和 `roll runtime serve` 使用同一目录校验推理强度。`gemini-3-pro-image` 只接受 `low` 和 `high`。`qwen-max` 省略推理字段，只有开关能力的 `qwen3-omni-flash` 仅发送开关。未知自定义模型的能力仍标记为 `unknown`。

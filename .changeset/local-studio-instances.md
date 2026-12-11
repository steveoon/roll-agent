---
"@roll-agent/core": minor
"@roll-agent/runtime": minor
---

Connect `roll chat`, scheduled runs, and `roll runtime serve` to loaded LM Studio instances without changing the default model used by `roll ask` and `roll run`. Use `/model` to refresh loaded instances and their context windows. The configuration console can test a loopback connection before saving, with or without an API token; save changes to LAN connections before testing them.

Runtime hosts can provide instance context limits through `ModelCatalog.lookupHostWindow`. Local models use their loaded window instead of a cloud model-name estimate, and LM Studio context-limit errors are recognized for automatic compaction.

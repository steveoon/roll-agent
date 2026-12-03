---
"@roll-agent/core": patch
---

修复终端聊天中连续提交斜杠命令时，后一条命令可能拼接到前一条的问题。将 Ink 使用的 `ws` 更新至 8.23.0，修复 GHSA-37g9-w4hg-h9qr。

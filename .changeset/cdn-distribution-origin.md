---
"@roll-agent/core": patch
---

将独立发行安装脚本与 `roll update` 的默认下载源切换至 CDN 域名 `https://roll-dist.duliday.com`，保留 `https://roll.duliday.com/install.sh` 与 `/install.ps1` 作为对外兼容入口，并使 OSS 发布同步脚本兼容新旧安装脚本来源声明。

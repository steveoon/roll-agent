---
"@roll-agent/core": patch
"@roll-agent/smart-reply-agent": patch
"@roll-agent/browser-use-agent": patch
---

修正 Smart Reply 安装和配置时仍提示必填静态回复凭据的问题。Roll 登录后可使用自动续期的短期票据。配置台将 Smart Reply 和 Browser Use 的回复授权选项归入高级设置，配置向导不再询问由宿主注入的只读可选项。原地升级这两个 Agent 后，配置与诊断会读取安装目录中的最新环境变量声明，无需重新注册。已有静态配置及其优先级保持不变。Smart Reply 单独使用静态 Bearer 时仍检查服务地址；自动换票失败时，`roll doctor` 会明确告警。

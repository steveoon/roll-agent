# 如意 · @roll-agent/ruyi-agent

使用带有如意官方目录条目的 Roll 安装：

```sh
roll agent install ruyi
```

安装后自动注册为按需启动的 stdio Agent，不需要另开服务、设置环境变量或安装 Xcode。可以直接在新会话中说「用如意列出文本编辑的窗口」。

## macOS 首次使用

原生助手面向 macOS 13 及以上，包含 Apple Silicon 和 Intel 两种架构。若系统提示授权，请在「系统设置 → 隐私与安全性」为运行 Roll 的宿主允许辅助功能（键鼠和控件访问）以及录屏（截图和 OCR）。操作系统可能要求重启宿主。安装不会自动授予权限。

如需诊断，运行 `roll run ruyi-agent desktop_status`。`binarySource: bundled` 表示使用随依赖安装的桌面程序，`visionOcrReady: true` 表示原生助手已响应。权限状态单独列在 `permissions` 中。Windows 和 Linux 使用 agent-desktop 的平台能力，不提供 macOS Vision 和浮层。

## 可用工具

- 状态与窗口：`desktop_status`、`desktop_list_windows`、`desktop_focus`
- 观察：`desktop_observe`（控件树、局部截图和本地 OCR）
- 交互：`desktop_click`、`desktop_type`、`desktop_press_key`、`desktop_scroll`
- 连续操作：`desktop_batch`

仅在已授权的窗口内操作。截图与识别结果可能包含敏感信息并进入模型上下文，优先限定观察区域。涉及发送、删除、付款等操作时先确认对象与内容。

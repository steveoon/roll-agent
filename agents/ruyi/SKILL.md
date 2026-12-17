---
name: ruyi-agent
description: 如意 (Ruyi) — 通用桌面操控 Agent，融合 OS 无障碍树（AX）、常驻本地 Vision OCR、批量动作管线与多模态视觉闭环，可高速查看并操作任意桌面应用（微信、访达、系统设置、浏览器、飞书等）。
license: FSL-1.1-ALv2
compatibility: macOS (AX + Vision OCR + ScreenCapture), Windows (UI Automation), Linux (AT-SPI)
---

# 如意 (Ruyi) — 通用桌面操控 Agent

如意用于高速、稳健地操作本机任意桌面应用。底层具备常驻 Vision OCR、原生极速激活/剪贴板与批量执行管线。**最大瓶颈在 LLM 往返次数——优先用 `desktop_batch` 合并连续步骤，目标在 2–3 次工具调用内完成常见任务！**

## 工具速览

- `desktop_batch`：**高速主力工具（优先使用）**。一次调用按顺序执行多步 `focus / click / type / press_key / scroll / wait`，默认在结尾自动执行一次 `desktop_observe` 返回最新 OCR 与截图。
- `desktop_observe`：融合观察指定窗口、局部区域（`region`）或屏幕；返回 AX 树（`@snap:eN`）、本地 Vision OCR（`ocr_...`）与多模态截图。已确认的稀疏 AX 应用（如微信）会自动跳过无效 AX 扫描。
- `desktop_focus`：启动或前置目标应用/窗口（支持中英文名如 `微信`/`WeChat`、`访达`/`Finder`；已在前台时零等待返回；若 macOS 常驻应用已运行但 `hasVisibleWindow: false`，说明无打开窗口，直接发 `cmd+n` 即可新建窗口）。
- `desktop_click`：单步点击（AX `@snap:eN`、OCR `ocr_...` 或逻辑坐标 `x, y`）。
- `desktop_type`：输入任意中英文与 emoji（macOS 原生高速剪贴板粘贴并自动恢复原剪贴板，默认 `submit: false`）。
- `desktop_press_key`：发送按键与快捷键（`cmd+f`、`return`、`escape`、`up`/`down` 等）。
- `desktop_scroll`：在指定引用/坐标或窗口中心滚动。
- `desktop_list_windows`：列出窗口与显示器（仅在不确定窗口名/是否存在时使用）。
- `desktop_status`：诊断权限与本地 Vision OCR 状态（仅在权限报错时调用）。

## 高速执行黄金法则（将 20+ 步压到 2–3 步）

1. **合并连续动作，杜绝碎步调用，并传简短 `intent`**：
   - 凡是**确定性的连续步骤**（如聚焦 → `cmd+f` → 输入搜索词 → 等 300ms → 回车进会话 → 观察结果），**必须合并进一次 `desktop_batch`**，而不是拆成 6 次单步工具调用。
   - 调用 `desktop_batch` 时请顺手传入一句简短中文 `intent`（例如 `"搜索文件传输助手"`、`"输入测试报告并核验"`），桌面顶部悬浮胶囊会实时向用户展示你的意图、进度和下一步预告。
2. **禁止对自绘/稀疏 AX 应用反复深扫 AX**：
   - 微信等 Qt/自绘应用仅暴露极少 AX 节点，不要显式传 `includeAx: true` 或 `maxDepth: 20` 反复试探；保持默认（自动缓存跳过 AX，直走常驻 Vision OCR + 截图）最快最准。
3. **善用 `region` 局部观察与统一坐标系**：
   - 当只需确认聊天记录底部、输入框草稿或弹窗内容时，可对 `desktop_observe` 或 `desktop_batch.observeOptions` 传入 `region`（完整窗口相对逻辑坐标 `x, y, width, height`），OCR 更快且图片更清晰。
   - **坐标系始终统一**：无论之前是否用了 `region` 裁剪，`coordinateSpace="window"`（默认）、`ocr[].bounds` 与 `region` 入参**全部以完整窗口左上角 `(0, 0)` 为原点**；仅当明确按局部裁剪图左上角量取像素时才传 `coordinateSpace="region"`。
   - 重叠窗口场景下，如意会在物理点击/滚动前自动抬升被遮挡的目标窗口，并在粘贴/按键前核对窗口焦点归属，避免串窗误输入。
4. **定位优先级（不抢占用户鼠标）**：
   - **原生/富 AX 应用（系统设置、访达、文本编辑、计算器、活动监视器等）必须优先传 AX 引用 `@snap:eN`**：默认走后台无头 AX 通道（`AXPress` / `AXSetValue`），**完全不移动用户物理鼠标，也不抢窗口焦点**，同时由虚拟光标在视觉上优雅演示；
   - **自绘/稀疏 AX 应用（微信、有道翻译等）优先 OCR 文本引用 `ocr_...`**，底层自动礼让用户鼠标并在 8ms 原子点击后瞬归用户原位；
   - 纯图标或空白区域再使用窗口相对逻辑坐标 `x, y`（以 `coordinateSpace.width × height` 为准）。
5. **中文输入直接用 `type`**：无需切换输入法，直接把中文/标点/emoji 传给 `type` 动作即可。

## 微信与即时通讯高效闭环范例

例如任务「打开微信，找到文件传输助手，读最后一条消息并在输入框填草稿但不发送」，**理想流程仅需 2–3 次工具调用**：

1. **第 1 次调用 `desktop_batch`**：
   - `app: "微信"`
   - `steps`:
     1. `{ action: "press_key", combo: "cmd+f" }`
     2. `{ action: "wait", ms: 200 }`
     3. `{ action: "type", text: "文件传输助手", clearFirst: true }`
     4. `{ action: "wait", ms: 400 }`
     5. `{ action: "press_key", combo: "return" }`
     6. `{ action: "wait", ms: 300 }`
   - `observeAfter: true`
   - 一次调用即可完成「前置微信 → 搜索 → 进入文件传输助手 → 拿到当前聊天记录 OCR 与截图」！
   - （若搜索后未直接进聊天而是停在下拉列表，再点击结果项即可。）
2. **第 2 次调用 `desktop_batch`（核验顶部会话名确认为「文件传输助手」后填草稿）**：
   - `app: "微信"`
   - `steps`:
     1. `{ action: "click", x: <输入框内安全位置>, y: <输入框内安全位置> }`（或定位输入框位置后直接输入）
     2. `{ action: "type", text: "如意测试通过", submit: false }`
   - `observeAfter: true`（可配 `region` 只截取右下角输入框核验草稿）
3. 核验截图确认草稿已在输入框且未发送，直接向用户汇报最后一条消息与草稿状态！

## 安全与异常处理护栏

- **用户点击悬浮栏「停止」按钮时立即收手**：
  - 一旦工具返回 `stoppedByUser: true` 或错误码 `user_stopped`，说明用户在屏幕顶部悬浮栏主动叫停了桌面操作，**严禁继续重试或发送任何桌面工具调用**，应立即停止并礼貌询问用户下一步指示。
- **遇到账号安全 / 重新登录弹窗立即停手**：
  - 一旦观察结果包含 `securityAlert`，或画面出现「为了你的账号安全，请重新登录」「扫码登录」「安全验证」等提示，**严禁继续盲目点击、按键或重试**，必须立即停止操作并如实告知用户手动处理。
- **防误发外部消息**：
  - 填草稿阶段一律使用 `submit: false`；
  - 向外部联系人发送真实消息、删除数据、修改系统设置或付款确认前，必须核对收件人名称与内容无误；若用户未明确要求发送，停在草稿态汇报即可。

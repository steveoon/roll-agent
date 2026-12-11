# 如何连接 LM Studio 本地模型

本文说明如何将本机（或局域网）LM Studio 已加载的语言模型接入 Roll，用于 `roll chat`、`roll schedule` 定时任务以及 Desktop / Companion 运行时服务。

## 前提条件

1. 在 LM Studio 中加载至少一个语言模型（LLM）。
2. 在 LM Studio **Developer** 页面启动 **Local Server**（默认地址 `http://127.0.0.1:1234`）。

## 方式一：通过 Web 配置台一键启用（推荐）

1. 运行 `roll ui` 打开本地配置台，进入 **LLM**（或 **Runtime**）页面。
2. 在 **LM Studio（本地模型）** 卡片点击 **配置本地模型** 展开连接表单：本机默认免鉴权地址会自动检测连通并拉取实例；若开启了鉴权，直接在卡片右侧 **API Token（可选）** 填写密钥或点击 **填入 `${LM_API_TOKEN}`**（本机回环地址可直接点 **↻** 测试连通，局域网地址保存后检测）。
3. 在 **聊天模型** 下拉框中选择 **自动跟随已加载模型（单模型推荐）** 或具体的 **固定实例**，随后点击右上角 **审阅并保存** 一次完成。

该方式只会设置 `runtime.provider` 与 `runtime.model`，不会覆盖 `llm.default-provider` / `llm.default-model` 中的云端默认模型（供 `roll ask` / `roll run` 继续使用）。

## 方式二：在配置文件中声明

默认免鉴权服务可直接省略 `api-key`（`base-url` 填写 `http://127.0.0.1:1234` 或 `http://127.0.0.1:1234/v1` 均可自动识别）：

```yaml
llm:
  default-provider: openai
  default-model: gpt-5.5
  providers:
    openai:
      api-key: "${OPENAI_API_KEY}"
    lmstudio:
      base-url: http://127.0.0.1:1234/v1

runtime:
  provider: lmstudio
  model: auto
```

若在 LM Studio 中开启了 API Token 鉴权，在启动 Roll 的终端环境（或 `~/.roll-agent/secrets.env`）中提供环境变量并引用：

```yaml
llm:
  providers:
    lmstudio:
      base-url: http://127.0.0.1:1234/v1
      api-key: "${LM_API_TOKEN}"
```

也可通过交互向导 `roll config setup llm` 选择 `lmstudio` 完成配置。

## 运行期行为与调优建议

- **动态实例发现与 `/model` 热刷新**：`roll chat`、`roll schedule` 与 `roll runtime serve` 均从同源 `GET /api/v1/models` 读取已加载 LLM 的实例 ID。会话中途在 LM Studio 切换模型或调整窗口重新加载后，直接在 `roll chat` 输入 `/model` 即可动态刷新列表与窗口大小，无需重启聊天。在 `/model` 中将本地实例「设为默认」同样只更新 `runtime.*`，不会覆盖云端默认模型。
- **推理预算跟随服务端**：推理请求走 `/v1/chat/completions`，Thinking 开关与 Reasoning Budget 完全遵循 LM Studio 服务端预设；状态栏显示 `🧠 跟随 LM Studio`。`/show-think on|off` 仅切换已返回思考文本的展开或折叠。
- **真实实例窗口与小窗口项目调优**：会话上下文预算与自动压缩依据实例实际加载的 `loaded_instances[].config.context_length`（而非模型理论最大窗口），手动 `runtime.context-window` 只能缩小不能放大已知实例窗口。若在包含大型 `AGENTS.md`、大量 Skills 或 MCP 工具的仓库中使用 `16384` 等较小实例窗口，首轮固定上下文可能超出窗口上限；此时请在 LM Studio 调大实例的 **Context Length**，或在配置中将 `chat.instructions` 设为 `off`。
- **`roll ask` / `roll run` 注意事项**：`auto` 仅用于运行时会话（`runtime.model`）；若要将 `lmstudio` 同时作为 `llm.default-provider` 供 `roll ask` 或 `roll run` 使用，`llm.default-model` 必须填写具体的已加载实例 ID。

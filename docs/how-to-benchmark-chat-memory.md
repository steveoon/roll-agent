# How to benchmark `roll chat` memory growth

`pnpm bench:chat-heap` 使用真实的 `roll chat` 全屏 TUI，连续生成长推理文本并调用工具。默认模式下，脚本采样 GC 后的堆占用，计算堆增长斜率并给出 PASS/FAIL，用于检查长会话内存增长（issue #242）。

## 前置条件

- macOS / Linux，已安装 `tmux`，用它提供全屏 TUI 所需的伪终端
- Node.js ≥ 24.0.0，仓库依赖已安装

benchmark 不访问网络、不读写真实 `~/.roll-agent`：它在临时目录里生成独立的 `HOME`、`roll.config.yaml` 与 `threads-dir`，并启动一个本地假 DashScope 兼容 SSE 服务作为模型后端。

## 运行

```bash
pnpm bench:chat-heap                      # CLI 默认环境，采样 180s
pnpm bench:chat-heap --mode baseline      # 使用 NODE_ENV=development 对照
pnpm bench:chat-heap --entry dist         # 跑 packages/core/dist 构建产物（需先 build）
pnpm bench:chat-heap --duration 600 --keep --json
```

以下是旧版 Ink 界面的历史输出，供识别各字段。

```
模式            fixed（NODE_ENV=production，entry=src）
采样窗口        150s / 31 个点（跳过前 30s）
完成步数        8
堆占用(GC 后)   76MB → 112MB（RSS 409MB，堆上限 4288MB）
堆增长斜率      13.9 MB/min（阈值 30）
撞上限预计      299 分钟
perf measure    0 条滞留（production 构建应为 0）
结论            PASS
```

退出码：`0` PASS，`1` FAIL（斜率超过 `--max-slope`），`2` 环境或驱动错误（如缺少 tmux、`roll chat` 未进入输入状态）。

## 它在测什么

假服务每一步先以约 400 字/秒流式输出 8000 字中文 reasoning（长段落、偶有换行，贴近真实 thinking 输出），再返回一个只读工具调用 `roll__read_file`；引擎执行工具后继续下一步，形成不间断的「思考 → 工具」循环。`heap-sampler.mjs` 通过 `--import` 注入 chat 进程，每 5 秒先 `gc()` 再记录 `heapUsed`、RSS、`performance.getEntriesByType("measure")` 条目数。

跳过 `--warmup` 秒后，对剩余采样点做最小二乘拟合得到 MB/min 斜率；「撞上限预计」= (堆上限 − 当前堆) ÷ 斜率。

## 解读

当前全屏 TUI 已移除 Ink 和 React。`--mode baseline` 仅切换 `NODE_ENV`，不会加载旧界面。比较不同版本时，保持终端尺寸、输出速率与采样时长一致，可用 `--target-root` 指定待测仓库目录。

作为历史参考，旧版 Ink 界面在 React 开发模式下因 `performance.measure()` 累积，曾测得约 150 MB/min。改用生产模式后，测得约 14 MB/min，`perf measure` 为 0。当前版本的斜率需重新实测。

## 参数调整

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--reasoning-chars` | 8000 | 每步 reasoning 字数 |
| `--delta-ms` | 25 | 每 10 字的 SSE 间隔，越小流速越快 |
| `--columns` / `--rows` | 170 / 45 | tmux 窗口尺寸，影响换行与每帧文本量 |
| `--max-slope` | 30 | 斜率阈值（MB/min）。使用 `--workload-steps` 固定工作量时仅报告斜率 |
| `--keep` | 关 | 保留临时目录（含 `logs/trace.jsonl`、`logs/chat-stderr.log`、`logs/fake-llm.log`） |

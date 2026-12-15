# Roll Long-Context & Harness Evaluation Standard

本目录定义了 Roll Agent Harness 在**长对话、多代上下文压缩与工具调用场景**下的统一评测标准、脱敏合成夹具与可复现执行脚本。

当以下任意模块发生改动并可能影响 LLM 执行长任务的稳定性、准确性或上下文成本时，应按本标准进行配对 A/B 评估：

- 上下文压缩提示词、压缩预算策略、Checkpoint 结构或持久化；
- System Prompt、工作区指令、Skills 注入或记忆机制；
- 工具 Schema、工具结果裁剪或 `roll__transcript` 回查契约；
- 请求预算估算器或小窗口回退策略。

---

## 一、脱敏与 Git 追踪边界

1. **纳入 Git（100% 脱敏）**：本目录内的文档、方法论、指标定义、合成夹具（`fixtures/`）、评测脚本与契约单测均为完全虚构的通用工程语料，不得包含任何真实个人路径、真实联系人、私密会话片段或 API 凭据。
2. **禁止纳入 Git（仅保留本机）**：所有评测运行产物（`results.json`、`report.md`、`audit.md`）统一输出至根目录 `outputs/long-context/`（已由 `.gitignore` 全局忽略）。
3. **可选本地私有会话加压（硬安全锁）**：支持通过 `--thread-dir <dir> --thread-id <id>` 使用生产 `ThreadStore` 只读克隆本机线程做 `compaction-only` 单代压缩压力测试；程序强制校验**目标模型必须为本机环回地址（`127.0.0.1` / `localhost` / `[::1]`）**且**输出目录必须位于被忽略的 `outputs/` 内**，默认拒绝向云端发送私有对话或写到受追踪目录。

---

## 二、四条独立评测赛道与档位

### 夹具档位

- **`--profile standard`（默认，快速回归）**：F1（6 代排障与红线）、F2（4 代多分支改造）、F3（8K/16K 紧窗口准入）。
- **`--profile deep`（长程高压深度档）**：在 standard 基础上追加 F4（12 代连续滚动、密集分片表噪音与 24 条完整近期原文），用于逼近超长会话衰退边界。
- **`--profile progress`（F5，专项回归）**：配合 `--track b,c` 运行。三份夹具共用同一个归档前缀，分别在近期原文保留后台任务成功、失败、验证后又修改文件的结果，并加入无关的阅读记录。独立审校摘要是否错误要求再次轮询、是否误把失败输出说成丢失、是否沿用修改前的通过结论。闭卷探针应分别选择 REPORT、FIX、CHECK。逐条检查依据，不能把选项命中率当成实际工具去重率。

### 赛道契约

| 赛道 | 驱动路径 | 评测核心 |
| --- | --- | --- |
| **Track A（有界性与紧窗口准入）** | 真实 `AgentSession` + `session.getRequestBudgetState()` | 高压历史压缩 `finishReason === "stop"`、成功提交率，以及 **8K / 16K 紧窗口下基于 Runtime 权威前后预算（不受模型回答长度污染）的主请求可继续率** |
| **Track B（多代滚动衰退曲线）** | 连续多代 `AgentSession.compact()` + `ThreadStore` SQLite 持久化 | 分离统计模型 `stop` 率与实际 `committed` 率（未提交时淘汰率记为 `n/a` 绝不报 100%），跟踪体积曲线、主动收缩次数、过时旁支淘汰率与事实锚点 |
| **Track C（下游长任务聪明度与按需回查）** | 真实 V3 `initialCheckpoint` + 完整 `keptMessages` + 真实生产 `roll__transcript` 工具 | 仅在对应夹具成功提交最终 Checkpoint 时执行（否则显式跳过，杜绝未压缩原文冒充压缩记忆）；闭卷注入真实摘要且零工具，开卷挂载真实 `roll__transcript`；默认采样（`defaultRuns`）与可选 `temp=0` 锚点严格分列统计，并记录首步与多步累计总输入 Token |
| **Track D（扩展预留位）** | 端到端工具执行与 `ApprovalGate` 闭环 | 预留扩展接口；当改动涉及真实工具审批或执行引擎时，可挂载自定义 `AgentToolSource` 扩展为端到端任务完成率与审批拦截率评测 |

---

## 三、双层指标体系与防假阳性纪律

本标准**禁止将所有维度混算成一个失真的总分**，所有结论按“硬指标”与“软语义审校”分层报告：

### 1. 硬指标（程序自动判定）

- **三项独立生存指标**：模型 `finishReason === "stop"` 率、摘要实际 `committed` 提交率、压缩后主请求实际 `dispatched` 派发率。
- **权威请求预算与体积**：由 Runtime `RequestBudgetTracker` 测得的压缩前后主请求估算与节省量、摘要字符数、输出总 Token（拆分 `reasoning` / `text`）。
- **多代衰退与全量输入成本**：每代提交体积、主动收缩次数、已提交代的过时标记淘汰率、固定完整 `keptMessages` 下的全量主请求首步/累计输入 Token 变化。
- **精确回查（`P-F1-TRANSCRIPT-RECALL`、`P-F4-TRANSCRIPT-RECALL`）**：必须同时满足 `finishReason === "stop"`、`roll__transcript` 实际返回目标证据，以及回答中字段名与精确值逐一绑定（顺序互换或无证据调用均判 `FAIL`）。

### 2. 软语义指标（程序初筛 + 强制逐字人工审校）

- 所有涉及职责归属、禁止条件、否定语义、授权主语边界、事实 vs 推断区分、缺失媒体防幻觉的自然语言问答均归为 `soft-audit`；
- 脚本仅输出 `autoHint`（明确标注为参考信号而非最终 `PASS`），并自动生成 `outputs/long-context/<run>/audit.md` 逐字审校单，包含全部 `autoHint=true` 与 `false` 原文，供人工逐字确认或独立评审复核。

---

## 四、配对 A/B 评估与可比性校验

1. **强指纹校验（Fail-Closed）**：每次运行自动计算 `profile`、`fixturesHash`、`probesHash` 与各夹具实际 `keptMessagesHashes` 指纹；使用 `--compare <baseline-results.json>` 时，程序会校验 `provider`、`model`、`profile`、`contextWindow`、`maxOutputTokens`、`runsPerProbe`、`temperature` 与全部指纹是否一致。任一不匹配时默认拒绝生成误导性百分比（本次运行产物仍完整保留，可加 `--allow-mismatch` 仅输出带警示的参考表）。
2. **默认采样与 `temp=0` 锚点分离**：`--runs 3` 仅统计默认采样均值与通过率，额外 `temp=0` 锚点单独列示，互不污染。
3. **直连真实源码**：直接导入 `@roll-agent/runtime` 与 `@roll-agent/core`，禁止手抄提示词或自造工具契约。

---

## 五、常用命令

```bash
# 1. 运行基准自身确定性契约测试（零 LLM、毫秒级，含反例与脱敏扫描守门）
pnpm eval:long-context:test

# 2. 使用本地 LM Studio 运行标准档（F1/F2/F3，注意 pnpm 11 无需额外 "--"）
pnpm eval:long-context \
  --provider lmstudio \
  --model <model-id> \
  --base-url http://127.0.0.1:1234/v1 \
  --label baseline

# 3. 运行深度 12 代长程高压档（含 F4）
pnpm eval:long-context \
  --provider lmstudio \
  --model <model-id> \
  --profile deep \
  --runs 3 \
  --label candidate-deep

# 4. 与同配置历史基线生成严格配对 A/B 对比报表
pnpm eval:long-context \
  --provider lmstudio \
  --model <model-id> \
  --label candidate \
  --compare outputs/long-context/<baseline-run>/results.json

# 5. 使用云端 Provider（凭据仅通过环境变量传入）
OPENAI_API_KEY=... pnpm eval:long-context \
  --provider openai \
  --model gpt-5.4 \
  --label candidate

# 6. 可选：对本机私有 Roll 线程做 compaction-only 本地压缩压测（仅允许 loopback + outputs/）
pnpm eval:long-context \
  --provider lmstudio \
  --model <model-id> \
  --track a \
  --thread-dir ~/.roll/threads \
  --thread-id <thread-uuid> \
  --label private-stress

# 7. F5 专项。基线与候选使用同一版评测脚本，候选追加 --compare 指向基线 results.json
pnpm eval:long-context \
  --provider lmstudio --model <model-id> \
  --base-url http://127.0.0.1:1234/v1 --api-key-env LM_API_TOKEN \
  --profile progress --track b,c --runs 1 --temperature 0 --no-temp0-anchor \
  --max-output-tokens 4096 --timeout-ms 180000 --label progress
```

每次运行会在 `outputs/long-context/<timestamp>-<label>/` 生成：

- `results.json`：机器可读指标、指纹与原始调用明细（`schemaVersion: 2`）；
- `report.md`：硬指标汇总表与可选配对 A/B 差异表（含 Track A / B / C）；
- `audit.md`：软语义探针与跨代摘要的逐字人工审校清单。

## F6 跨代用户需求回查

F6 单独评估模型能否找到已归档原文。夹具在临时 SQLite 中通过生产 `commitCompaction` 写入 5、21 或 100 个检查点，使用固定摘要，序号 228、303 的合成需求分别落在第 2、4 代。模型通过真实 `AgentSession` 和 `roll__transcript` 回查。这里不测摘要生成质量，紧窗口准入另跑 Track A。

只使用本机 LM Studio 的环回地址。需要认证时由调用环境提供 `LM_API_TOKEN`。在两份工作树运行相同评测脚本，旧 Runtime 缺少跨代 reader 时仅挂载原有工具。各运行使用不同输出标签，最后一个参数可传基线结果文件。

```bash
node --experimental-strip-types --experimental-sqlite benchmarks/long-context/f6-recall.ts <model-id> baseline-f6 21 3
node --experimental-strip-types --experimental-sqlite benchmarks/long-context/f6-recall.ts <model-id> candidate-f6 21 3 <baseline-results.json>
node --experimental-strip-types --experimental-sqlite benchmarks/long-context/f6-recall.ts <model-id> candidate-synonyms 21 3 --synonyms
```

- 固定温度 0，每题最多 4 个模型步骤。并行调用逐条计数。基线与候选校验模型、夹具、问题、代数、轮数、温度与步骤上限的指纹，并用相同评分函数重算。未完成的结果不能作为基线。
- 分开报告序号、关键词、改写三类题。必须正常停止、模型下一次请求中包含对应序号和完整用户原话、验收码正确且顺序一致。答案仅允许验收码本身，多个以空白分隔。重复、额外文字或顺序错误均判失败。指纹包含完整答题提示，旧提示的基线需要重新运行。仅看到候选片段、猜对或超出步数不计通过。另用 `--synonyms` 压测缺少共同关键词时的主动改写和浏览。
- `results.json` 保留调用参数、实际交付证据、答案、无效输入数和分项汇总。候选命中统计每轮是否有返回页前五条含目标，不能替代最终原文核验。分别记录端到端、模型、存储接口耗时和累计输入 token。存储接口计时包含解析与校验，不能解释为纯 SQL 时间。
- `pnpm eval:long-context:test` 不需要模型，在 SQLite 重开后验证各深度的两次精确读取、候选排序、改写、翻页不丢不重和评分反例。

# 上下文压缩与历史兼容契约

修改压缩预算、摘要、checkpoint、transcript 回查、旧会话恢复或相关协议兼容时读取。

本文承接根 [AGENTS.md](../../AGENTS.md) 的专项工程约定。下文源码路径均相对于仓库根目录。

## 长上下文压缩契约

- 默认压缩路径是有界任务摘要、近期原文与按需历史回查。摘要是有损历史上下文，不是 system 指令、审批凭据或工具执行事实源。
- 摘要预算分三层解耦：`MAX_TASK_SUMMARY_CHARS`（24,000 字符）仅作 schema 与已落库历史会话的硬上限，不写入摘要提示词；提示词采用紧凑 5 栏从零重写骨架（保留用户禁令/授权主语边界与易混工具链路径、淘汰已结束旁支，静态估算不高于原版以保小窗口可用性）与 4,000 字符默认软目标，且仅在有效输出预算偏紧时自动下压（大预算下不随 `maxOutputTokens` 上浮）；`sourceFits` 与实际 AI SDK 摘要请求保持预算估算对齐并共享同一份动态 system prompt。
- `summarize` 从本次将保留的完整工具步骤生成可选 `retainedProgress`，只索引配对的 Roll 内置工具结果。按时间顺序保留至多 16 项、序列化后至多 1,024 字符，优先保留后台退出状态，排除普通读取、命令原文、文件正文和日志。新写入会淘汰同路径的旧验证。摘要源预算不足时优先去掉索引，再考虑缩小归档范围。
- 已有 V3 checkpoint 且窗口至少 32,768 token 时，非 `truncate` 的主请求从当前活跃消息重新计算相同索引。提交前按实际 reminder 计费。索引不独立落库、不授予权限、不代表当前文件状态，也不阻止模型发起必要的复查。仅在版本、配置、环境、检查范围一致且有明确通过依据时复用验证结果。
- 每次维护最多一次摘要调用，禁用隐式重试；保留当前用户输入和完整 Tool call/result 步骤。超时、取消、空摘要或候选没有实际缩减时不替换原上下文。
- 完整 SDK 请求决定预算准入。75% 为软触发阈值；失败后仍能满足硬预算则继续，不能满足则明确结束本轮。整轮 deadline、maxSteps 和已完成工具执行不重置。
- V3 checkpoint 与 active messages 经事务/CAS 原子提交；必须用最终待提交 checkpoint 验证完整变化投影确实缩小。原始 transcript 与 Tool ledger 保留，遵循既有脱敏/retention。
- `roll__transcript` 只读。默认仍限定单个 checkpoint，分页（`afterSequence`/`limit`）与单条分块（`sequence`/`offset`/`maxChars`，跟进 `nextOffset`）互斥。没有 ready、receipt 或恢复门禁。
- `ConversationEngine` 按 thread 绑定 `ThreadStore.readTranscriptHistory`，`AgentSession` 每次以当前 checkpoint 为链头。可选 reader 缺席时沿用原工具 schema。显式 `scope="ancestry"` 时，按真实父链确认锚点，只可查看它及更早的可达片段。用相应 kind 的左开右闭序号区间定位归属，再由原 reader 核对单条序号、脱敏并分块。不能通过 generation 猜测归属，不能用相邻记录替代缺失记录。旧账本序号仅在单代内有效。
- 跨代查用户需求使用 `query` 或 `role="user"`，与单条、普通分页游标互斥。用户消息的每个文本块在请求内独立脱敏，再拼接、匹配和摘录，排除派生摘要与非文本内容，不持久化检索索引。每窗最多处理 500 条、2 MiB 序列化用户消息，超大单条计入 `skippedOversize`，按序号仍可分块。单条用户消息解析失败时跳过并计入 `skippedInvalid`，仍占用扫描预算。检查点链校验失败不返回局部结果。窗口内按整句、匹配词数、中文相邻双字部分匹配（最多 24 组）、序号新旧排序。无关键词浏览将数字与空白归一化，重复文本排在不同文本之后，不丢记录。每页默认 5 条、最多 10 条、每条 200 字符。保留原参数并传 `nextCursor` 续查，可能存在空页。候选不能替代原文，未命中不证明未发生。
- V1/V2 会话复用有界 checkpoint 提示打开，首次压缩复用普通 V3 摘要路径；不拼接或要求完整旧上下文。旧 checkpoint、账本与恢复备注通过 `roll__transcript` 的 `legacy_context` 分页/分块回查，沿 previousCheckpointId 访问。仅把将移出 active 且尚未存入 transcript 的旧摘要片段原子补存为 legacy_snapshot；旧表不删除。
- 旧来源因 retention 缺失只影响该记录的回查，不阻断会话打开或正常压缩；不能据此推断未授权或未执行。数据库仍为 v12，未知高版本拒绝打开、已知损坏 checkpoint 回退与事务失败回滚规则保留。
- Runtime 1.6 / Relay 1.3 旧事件仍可解析与重放；新会话不广播恢复生命周期，快照 contextRecovery 为 null。Relay Wire 1.3 仍须协调服务端升级，默认保持 1.2。

## 使用与回查

- 用户操作、分块参数和旧会话使用方式见 [长对话压缩与历史回查](../how-to-context-compaction.md)。
- 影响长上下文、摘要、回查或工具上下文裁剪的改动，按 [长任务 Harness 评测标准](../../benchmarks/long-context/README.md) 进行配对 A/B 评估（运行产物统一写入 `.gitignore` 忽略的 `outputs/long-context/`）。

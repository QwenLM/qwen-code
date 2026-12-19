# Dream 压缩优先级调度、安全归档与结果上报设计

[English](2026-12-18-dream-compaction-priority-reporting.md) | [简体中文](2026-12-18-dream-compaction-priority-reporting.zh-CN.md)

## 问题陈述

当项目或用户记忆库增长到数百个 Markdown 主题文件时，冗长的排查记录会在正文中不断堆积，活跃主题也会超出生成的 `MEMORY.md` 索引预算。尽管现有 Dream 提示词已经建议审视约 1,200 字符以上的正文并对 2,400 字符以上的正文进行强力压缩或拆分，但运行时既没有将最大或被索引省略的文件优先排给代理，也没有在运行后上报正文体积是否真实缩小或索引覆盖率是否改善。

## 现状

- `dreamAgentPlanner.ts` 与 `user-dream-agent-planner.ts` 目前仅扫描活跃主题文件以生成关键词词表快照，并未向代理提供按体积与索引省略排序的有界工作列表。
- `indexer.ts` 在生成 `MEMORY.md` 时执行行数与字符预算裁剪，但没有向 Dream 暴露被省略的主题路径以及运行前后的索引指标。
- `dream-operations.ts` 支持 `delete`、`dedupe` 与 `split`，但缺少写入 `archive/` 的独占安全归档操作。
- `dream.ts` 与 `user-dream.ts` 会在执行操作前拒绝非法改写，但会把失败的非法改写留在磁盘上，且仅上报原始条目计数与截断后的模型文本。
- `MemoryManager.scheduleDream` 仅按会话数与冷却时间触发自动 Project Dream，未将超大正文、活跃主题增长或索引省略纳入调度信号，且缺少项目级失败退避与连续重试上限。

## 目标与范围

### 范围内

1. **优先处理需要关注的文件**：计算记忆库压缩指标（`activeTopics`、`totalBodyChars`、`indexChars`、`omittedTopics`、`oversizedTopics`、`hardOversizedTopics`），并向 Project Dream 与 User Dream 代理提供有界优先级批次（`DREAM_PRIORITY_BATCH_LIMIT = 12`）。
2. **具备防抖动的压缩感知调度**：允许自动 Project Dream 与 User Dream 在出现 `index_omissions`、`oversized_bodies` 或 `topic_growth` 时调度有界后台任务，同时严格遵守用户的 Dream 开关设置、冷却时间、失败退避（`1h`）、连续重试上限（`3`），以及防止未变更超大文件反复触发的记忆库内容指纹。
3. **安全压缩与可恢复保障**：
   - 强化 Dream 提示词约束：去除重复解释与附带排查日志，保留当前结论、适用范围、例外、证据与待验证冲突，绝不单纯因年代或长度丢弃事实。
   - 在 `.dream-operations.json` 中新增可选的 `archive` 字段，向 `archive/` 写入防冲突、无符号链接的独占备份，并在删除原文件前二次校验源文件与备份内容；若删除前任意检查失败，则清理本次新建备份并保留全部原文件。
   - 保护 `pinned/` 不被修改、选入、删除或归档；若 Dream 改写产生非法文档或中途失败，在确认磁盘内容仍等于失败快照的前提下恢复原文件（含本次运行删除的受保护文件），不覆盖失败快照之后落盘的外部写入。`archive/` 不参与候选选入、也不能作为归档清单目标，但内存扫描器从不枚举该目录，因此快照比对无法发现智能体在此处的未上报写入，这条路径依赖 Dream 智能体被拒绝的写权限兜底。
4. **仅聚合计数的结果上报**：计算并返回结构化的 `DreamCompactionReport` 与确定性的 `systemMessage`，展示压缩前后的活跃主题数、正文字符数、索引大小、被省略主题数，以及缩短、合并、归档与延后计数——不暴露任何文件名或记忆正文。运行后扫描失败时上报「指标不可用」，而不是上报一个零主题的记忆库；来自失败度量的指纹与主题数一律不落盘。

### 范围外

- 替换全目录安全快照或引入 SQLite/Git 增量基线（由 #21233 单独跟踪）。
- 修改私有索引使用频次排序或冷数据读取账本（由 #21231 与 #21232 单独跟踪）。
- 修改对话历史中的目录快照差异比对逻辑（由 #21247 单独跟踪）。
- 为 `archive/` 增加一份独立的运行前后快照，使回滚也能管控该目录下的未上报写入；这需要先区分「清单创建的备份」与「智能体自建的文件」，因此留作后续跟进。

## 拟议方案

### 1. 复用索引预算度量（`index-budget.ts`、`indexer.ts`）

在 `index-budget.ts` 中新增 `trimIndexToBudgetWithIndices`，在 `indexer.ts` 中新增 `buildManagedAutoMemoryIndexDetailed`，使 Dream 直接复用生成 `MEMORY.md` 的同一套拼装与预算裁剪逻辑，精确获取 `indexChars` 与 `omittedPaths`（扫描上限省略 + 预算裁剪省略），避免重复维护预算计算。

### 2. 压缩分析、优先级排序与报告（`dream-compaction.ts`）

- `analyzeDreamCompaction` 扫描活跃文档、度量生成后的索引、计算活跃文档与省略状态的确定性 SHA-256 `fingerprint`，将 `pinned/` 与 `archive/` 排除在可写压缩候选之外，并按优先级（`hard_oversized` > 2,400 字符、`oversized` > 1,200 字符、`omitted_from_index`）排序，按 `DREAM_PRIORITY_BATCH_LIMIT = 12` 截断。
- `evaluateDreamCompactionPressure` 在 `plan.fingerprint === lastDreamLibraryFingerprint` 时抑制触发；否则按 `index_omissions`、`oversized_bodies`（至少 1 篇超硬阈值或至少 3 篇超软阈值）或 `topic_growth`（较上次 Dream 增长至少 10 篇活跃主题）返回调度原因。
- `renderDreamPriorityPromptSection` 将有界候选列表及延后数量格式化注入 Dream 代理提示词。
- `buildDreamCompactionReport` 与 `formatDreamCompactionSummary` 生成仅包含聚合计数的前后指标与动作统计（`shortened`、`merged`、`archived`、`deferred`）。

### 3. 可恢复归档与改写回滚（`dream-operations.ts`、`dream.ts`、`user-dream.ts`）

- `.dream-operations.json` 支持可选的 `archive?: string[]`。所有路径均经标准化并校验非 `pinned/`、非 `archive/`、非 `MEMORY.md`、无路径穿越、无符号链接且存在于运行前快照中。
- 每个待归档文件以独占模式（`wx` + `fsync`）写入 `archive/`；如目标文件名已存在，则追加时间戳与随机后缀，绝不覆盖已有归档文件；写入或 `fsync` 失败时删除该半成品文件，避免 `archive/` 残留看似可恢复的损坏条目。
- 在等待删除前回调结束之后、执行任何 `unlink` 之前，二次校验所有待删除源文件及归档备份的路径安全性与字节内容一致性；任意失败都会保留全部原文件，且只清理本次创建、其源文件仍然存在的备份——源文件已消失时绝不删除备份。
- 当 Dream 改写产生非法文档、试图修改或删除 `pinned/` 文件，或在写入损坏内容后中途异常时，`restoreFailedDreamChanges` 会在确认磁盘内容仍等于失败快照的前提下恢复原文件（重建被删除的受保护文件，或删除新建的非法文件），不覆盖该快照之后落盘的写入。快照经 `listTrustedMemoryMarkdownFiles` 枚举，该函数会跳过顶层 `archive/` 目录，因此这层回滚只覆盖 `pinned/` 与可写主题。运行期间被改动的受保护文件即使无法确认改动者也会回滚：运行时自身的写入路径不允许触碰 `pinned/`，而回滚是保留「会影响后续会话的规则」运行前字节的唯一方式。
- `analyzeDreamCompactionSafe` 为需要计划对象的调用方（提示词与调度）保留空记忆库兜底；而运行后上报及其落盘元数据改用 `measureDreamCompaction`，扫描失败时不返回任何度量，避免把「未能度量」记成真实的零。

### 4. 调度集成（`types.ts`、`manager.ts`、`user-dream.ts`）

- 在 `AutoMemoryMetadata` 与 `UserAutoMemoryMetadata` 中新增向后兼容的可选字段（`lastDreamLibraryFingerprint`、`lastDreamActiveTopicCount`、失败时间/次数/指纹字段，以及 `UserAutoMemoryMetadata.compactionReason`）。将压缩压力触发原因独立存放在 `compactionReason` 中、保持 `pendingReason` 仅写入原有枚举值，可确保旧版本实例读取共享的 `~/.qwen/user-memory-meta.json` 时不会误判为损坏而清空重置冷却与计数状态。
- `MemoryManager.scheduleDream` 严格执行 Dream 开关、`same_session`、`min_hours` 冷却、`failure_backoff`（`1h`）与 `retry_limit`（同一指纹连续失败 `3` 次），同时允许在未达 `minSessions` 时由压缩压力触发有界后台运行。由压缩压力触发的运行会跳过 `dream-baseline` 空增量早退，确保升级后的老实例中存量超大或索引省略文件也能被正常压缩并写入指纹。
- `MemoryManager.scheduleUserDream` 与 `user-dream.ts` 接入相同的压缩压力触发、防抖动指纹检查与重试上限。

## 设计决策与权衡

- **精确复用索引构建而非近似估算**：通过 `buildManagedAutoMemoryIndexDetailed` 度量索引省略，确保上报的 `indexChars` 与 `omittedTopics` 始终与重建后的 `MEMORY.md` 一致。
- **基于内容指纹防抖动而非仅依赖 mtime**：对活跃文档内容与省略状态做哈希，避免未变化的超大文件在后续轮次或冷却结束后反复触发后台运行。
- **确定性聚合 `systemMessage` 替代原始模型自由文本**：直接由 `DreamCompactionReport` 格式化输出，确保前后计数准确且绝不向 UI/ACP 泄露文件名或记忆正文。
- **`deferredEntries` 对应运行后剩余的待关注候选数**：以 `afterPlan.totalCandidates` 作为延后计数，无论候选是因批次上限延后还是被代理刻意保留，摘要都与最终磁盘文件和重建索引保持一致。

## 约束与风险

- **与同系列记忆 PR（#21232、#21233）及旧版本的兼容性**：所有新增元数据字段（`compactionReason`、指纹、重试计数）与 manifest 字段（`archive`）均为向后兼容的可选字段，无需数据结构迁移，也不会触发旧版本对共享元数据的重置。需注意顶层 `archive/` 目录忽略逻辑合入于 #20362（v0.30.3+），若在归档后使用早于 v0.30.3 的旧二进制混读同一记忆目录，旧版本仍会扫描 `archive/` 下的文件。
- **单元测试不调用真实大模型**：提示词遵循度通过提示词契约测试与模拟分叉代理的确定性运行时测试验证；真实大模型的压缩质量取决于所配置的模型。

## 验证计划与验收标准

- `packages/core` 定向单元测试：
  - `src/memory/dream-compaction.test.ts`：优先级排序、有界批次、排除 `pinned/` 与 `archive/`、索引省略检测、内容指纹防重复触发、仅聚合计数摘要格式化。
  - `src/memory/dream-operations.test.ts`：可恢复 `archive` 备份、防冲突命名后缀、符号链接与受保护路径拒绝、删除前失败时的备份清理。
  - `src/memory/dream.compaction.test.ts`：端到端验收场景（冗长排查笔记、近似重复主题、待验证冲突、pinned 规则）、摘要与重建 `MEMORY.md` 对齐、未变更二次运行无多余改写，以及非法改写与受保护路径回滚。
  - `src/memory/manager.dream-compaction.test.ts`：Project Dream 与 User Dream 的压缩压力调度、冷却、未变更文件抑制、失败退避与重试上限。
  - 既有 dream、indexer、budget、planner 与 CLI `/dream` 命令测试全部通过。
- 工作区 `npm run build`、`npm run typecheck`、`npm run lint` 与 Prettier 格式检查全部通过。

# Dream 压缩优先级与结果上报设计

[English](2026-12-19-dream-compaction-priority-reporting.md) | [简体中文](2026-12-19-dream-compaction-priority-reporting.zh-CN.md)

## 问题陈述

当项目或用户记忆库增长到数百个 Markdown 主题文件时，冗长的排查记录会在正文中不断堆积，活跃主题也会超出生成的 `MEMORY.md` 索引预算。现有 Dream 提示词已经鼓励压缩超过 1,200 / 2,400 字符的正文，但运行时既没有将最大或被索引省略的文件优先排给代理，也没有在运行后上报活跃正文是否真实缩小或索引覆盖率是否改善。

## 目标与范围

### 范围内

1. **优先处理超大与索引省略文件**：直接复用 `MEMORY.md` 索引构建逻辑（`index-budget.ts` / `indexer.ts`）精确度量活跃主题数、正文总字符数、索引大小与被省略路径，并向 Project Dream 与 User Dream 代理注入有界 Top-12 优先批次（`DREAM_PRIORITY_BATCH_LIMIT = 12`），同时排除受保护的 `pinned/` 与 `archive/` 目录。
2. **强化压缩指令，不引入自动归档目录**：
   - 指示 Dream 去除重复解释与附带排查日志，保留当前结论、适用范围、例外、证据与待验证冲突，绝不单纯因年代或长度丢弃事实。
   - 对齐 Claude Code 的删除模型，继续使用现有经过运行时目标校验的 `.dream-operations.json`（`delete` / `dedupe` / `split`），不再由 Dream 自动创建或写入 `archive/`（同时保留 #20362 对用户手工 `archive/` 的只读隔离语义）。
3. **改写安全保护**：拦截 Dream 对 `pinned/` 的修改或删除；当改写产生非法文档时，在确认磁盘字节仍等于失败快照的前提下恢复原文件（或清理新建的非法文件），并在失败运行连同 `pinned/` 目录一起删除时重建该目录，保证其原始文件仍被恢复。回滚字节或删除新建文件都必须具备代理自报的写入集合：字节等于失败快照只能证明快照之后未被改动，无法证明是谁写入的，因此无归因的改动（并发编辑或尚未写完的新建主题，无论是否位于 `pinned/`）会保留在磁盘上、本次运行直接失败，而不会被覆盖。中途异常时代理不会给出写入集合，因此该路径只恢复被删除的受保护文件——它只在路径为空处写入，不需要归因。
4. **仅聚合计数的结果上报**：返回结构化的 `DreamCompactionReport` 与确定性的 `systemMessage`（`topics X->Y, body A->B chars, index C->D chars, omitted E->F (shortened S, merged M, deleted D, deferred R).`），不暴露任何文件名或记忆正文；`deferred` 统计本次运行受限批次之外未能处理的关注候选数，与优先级提示中延后到后续运行的数字一致，不把仅因已处理文件仍然超长或被索引省略而剩余的候选计入。扫描失败时上报指标不可用，绝不伪造零计数。

### 范围外

- 不向 `meta.json` 或 `user-memory-meta.json` 新增持久化元数据字段或压缩压力调度状态机（沿用现有冷却与会话/变更门禁，确保跨版本元数据零兼容风险）。
- 不由 Dream 自动写入 `archive/`（避免只增不减的归档目录堆积以及早于 #20362 版本的混跑重扫问题）。

上述两项排除使 #21271 的部分需求尚未实现，因此本设计是收窄而非关闭该 issue：优先级信号只在一次已被调度的 Dream 运行内部排序工作，本身不会触发新的运行；被淘汰的内容仍然经由经过校验的删除清单离开，因此上报计数为 `deleted` 而非 `archived`。两者都作为 #21271 的后续工作继续保持开放。

## 设计概要

- **`index-budget.ts` / `indexer.ts`**：新增 `trimIndexToBudgetWithIndices` 与 `buildManagedAutoMemoryIndexDetailed`，使 Dream 直接从构建 `MEMORY.md` 的同一预算裁剪流程中获取精确的 `indexChars` 与 `omittedPaths`。
- **`dream-compaction.ts`**：计算 `DreamCompactionPlan`（指标、按优先级排序的 Top-12 可写候选与延后数），格式化优先级提示段落，统计真实缩短的已解析正文数，并生成仅含聚合计数的摘要。
- **`dream.ts` / `user-dream.ts` / planner / `manager.ts`**：将 `compactionPlan` 接入 Project/User Dream 规划器，在同时存在增量 `delta` 与优先目标时对齐提示词，通过 `restoreFailedDreamChanges` 保障 `pinned/` 与非法改写回滚，并将 `compactionReport` 与确定性 `systemMessage` 写入完成结果。

## 验证计划

- `packages/core/src/memory/dream-compaction.test.ts`：优先级排序、`pinned/` 与 `archive/` 排除、批次上限、索引省略识别、缩短正文计数与聚合摘要格式化。
- `packages/core/src/memory/dream.compaction.test.ts`：端到端验收场景（超大排查主题、经安全 `delete` 合并去重且不生成 `archive/`、待验证冲突与 `pinned/` 保留、无变更二次运行、非法/受保护改写回滚、中途异常不改动无归因字节、并发 pinned 写入保留、并发可写主题编辑与新建保留、整个 `pinned/` 目录被删除后的恢复、扫描失败降级）。
- 既有 `dream.test.ts`、`dreamAgentPlanner.test.ts`、`indexer.test.ts`、`index-budget.test.ts`，以及覆盖 User Dream 同一回滚归因规则的 `user-dream.test.ts`。

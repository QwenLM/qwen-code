# Stack 的 Watch and Fix 建议（A7）

[English](stack-watch-advice.md) | [简体中文](stack-watch-advice.zh-CN.md)

## 问题与范围

Session Overview 统计上游阻塞，PR 看守检测单个合并冲突。两者都不能证明下游冲突来自根节点。A7 提供只读纯策略，并在现有 Watch/Fleet 对话框中显示保守建议，不改变看守执行、调度、暂停、合并或 Git 状态。

## 决策

`packages/web-shell/client/components/autofixPr/stack-watch-advice.ts` 接收单个活跃成员的归一化事实。A4 负责聚合。调用方须确认受影响链根节点的当前冲突，并基于同一快照判定成员冲突。只有 `confirmed-inherited` 表示冲突全部来自该根节点。混合、过期或不确定的归因均不满足条件。`DIRTY`、同时冲突、路径重叠都不是证明。

- 根节点确认冲突时先核查根节点。只有证实继承的下游成员才可收到针对该冲突的等待建议。否则，如有自身冲突，仍须核查。
- 确认上游更新时，另行建议由原维护会话复核。仅与创建时的 SHA 不同不足以判定更新。不查找或调度会话。
- 两类提示均不限制 CI、Review 或看守调度。不操作 Git、不合并、不转移维护权、不持久化。

### Watch/Fleet 展示接入

`packages/web-shell/client/components/autofixPr/watch-stack-conflict.ts` 基于当前会话目录与合并后的 PR activity，为具体 Watch/Fleet 卡片派生只读提示。它调用现有策略，但不提供任何继承证据；不会生成或渲染 `wait-for-root`。

- 查询限定同一运行时、精确 `workspaceCwd`、卡片所属会话与规范化 PR 身份。上下游均要求显式 `create` / `worktree` 交付来源，并排除 `review` 来源及 `review` / `verify` 角色。目标 PR 的已发布 A2 `dependsOnPrs` 字段按防御式可选读取，不打包 A2 或 A4 代码；若存在，必须恰好声明一个不同于自身的 HTTPS 规范化引，否则不展示提示。A2/A4 固定提交仅用于隔离联测。
- 仅在目标会话只有一个交付 PR，且每个声明的上游会话在同工作区、同仓库均解析为唯一所有者下的唯一定交付 PR 时，回退到现有 `dependsOnSessionIds`。已存储的 PR URL 变体（包括 `/files`、`.diff` 及带查询参数的形式）按规范身份归一；精确依赖声明仍要求规范 HTTPS URL。同会话多 PR 必须依赖精确 PR 声明；缺失、重复、跨工作区、跨仓库、混合或自引用身份均不展示提示。
- 冲突事实仅来自新鲜 activity：`observedAt` 必须存在且在 10 分钟内（对应两个默认 5 分钟 PR 刷新周期）。打开的对话框每分钟重算新鲜度时钟，使过期建议无需等待新 PR 数据即可消失。只有 `mergeable === "conflicting"` 是已知冲突，`mergeable === "mergeable"` 表示无已知冲突；PR state 快照缺失不会覆盖新鲜 activity 的判定。`unknown`、缺失、过期 activity，以及单独 `mergeStateStatus === "dirty"` 均视为未确认。
- 分别以只读标签展示已知上游冲突与本 PR 冲突状态。存在已知上游冲突时建议先核查上游 PR 并保留独立检查；没有已知上游冲突但本 PR 已知冲突时建议独立检查。提示不包含操作控件，不会暂停、合并或推断继承。

## 验收与后续

策略 Vitest 覆盖根优先、证据不完整、独立冲突和并发更新。传入 A5 使用的当前 A4 汇总 `dependencies`，并将与已证实上游冲突精确对应的 `StackDependencySummary.edges` 条目作为 `conflictEdge` 传入。要求汇总为阻塞且边对象属于此汇总：会话 ID 可重复，复制或过期的边不能证明归属。刷新汇总后须重新绑定证据。只有 `blocked` / `open` 且两项证明齐全时才可建议等待。已关闭、未知、缺失或已满足的边均不足以建议等待。满足依赖只表示已交付，不代表可合并。根冲突核查与已证实的更新保持独立。使用混合 A4 边验证。

接入测试覆盖同会话多 PR 精确依赖、来源/角色过滤、跨仓库/工作区拒绝、新鲜/过期/混合/未知 activity、双语文案、窄屏与桌面布局及零写入行为。managed-host 构建隔离单独验证：入口不得包含 Watch/Fleet 对话框、推导模块或 DOM 钩子，但共享 i18n 目录可以保留文案。生产看守执行与后续传输接线不在本次范围内。

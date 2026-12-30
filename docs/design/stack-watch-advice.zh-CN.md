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

`packages/web-shell/client/components/autofixPr/watch-stack-conflict.ts` 基于当前会话目录与各次 PR 观测结果，为具体 Watch/Fleet 卡片派生只读提示。它调用现有策略，但不提供任何继承证据；不会生成或渲染 `wait-for-root`。

- 查询限定同一运行时、精确 `workspaceCwd`、当前显示 watch 行的已确认 owner 与规范化 PR 身份；即使筛选隐藏同 PR 的另一个克隆，每张卡片仍使用自身 owner/工作区，并排除 `review` 来源及 `review` / `verify` 角色。
- 显式 A2 `dependsOnPrs` 声明要求声明 PR 具有 `create` / `worktree` 交付来源，且声明 URL 与引用均为规范 HTTPS，符合 A2/A4 声明格式；HTTP、大写 host、尾斜杠、查询参数、后缀、前导零或畸形声明均不展示提示。精确声明可在同一工作区内跨仓库。已存储的精确 owner 接受无 `source` 的 legacy 绑定，并归一化等价的 HTTP/HTTPS、路径大小写、`/files`、`.diff`/`.patch` 与查询参数写法，同时拒绝任意路径后缀；host 身份保留，不折叠 `www` 别名。按可选字段读取，不打包 A2 或 A4 代码；两者的固定提交仅用于隔离联测。
- 仅在目标会话只有一个交付 PR，且每个声明的上游会话在同工作区、同仓库均解析为唯一所有者下的唯一定交付 PR 时，回退到 `dependsOnSessionIds`。会话级交付计数包含无 `source` 的 legacy 绑定；畸形会话依赖元数据按 A1/A4 忽略。会话级边按 A1 规则跨 HTTP/HTTPS 比较仓库，仅接受小写 `/pull/` 路径以及 `/files` 或 `/commits` 后缀；`.diff`/`.patch`、大写后缀或不同的 `www` host 不匹配。缺失、重复、跨工作区、跨仓库、混合或自引用身份均不展示提示。
- 跨 partial 与 full 刷新保留每个 PR 的有界原始观测历史（最多 8 条，按 head 与 mergeable 状态去重）。选择最新一个定义了 `mergeable` 的快照，并用该快照自身的 `observedAt` 判断 10 分钟时限；更新的仅 checks 响应不得刷新旧 mergeable 值。最新观测给出 `headSha` 时，忽略其他 head 上记录的 mergeability。打开的对话框每分钟重算新鲜度时钟，使过期建议无需等待新 PR 数据即可消失。只有 `mergeable === "conflicting"` 确认冲突，`mergeable === "mergeable"` 确认无冲突；PR 生命周期 state 快照缺失不影响有效的观测结果。未知、缺失、过期的观测及单独的 `mergeStateStatus === "dirty"` 均视为未确认。
- 分别以只读标签展示已知上游冲突与本 PR 冲突状态。存在已知上游冲突时建议先核查上游 PR 并保留独立检查；没有已知上游冲突但本 PR 已知冲突时建议独立检查。单个 polite `role="status"` live region 播报状态与建议变化；提示不包含操作控件，不会暂停、合并或推断继承。

在 A4 仍可能保留图/会话边的情况下，A7 有意保持 fail-closed：畸形或自引用精确声明、会话级 PR 存在第二个 owner、身份或冲突状态缺失/歧义时不给出建议。畸形会话依赖字段按 A1/A4 忽略。这些是刻意保守的差异，并不表示 A4 的会话边无效。

## 验收与后续

策略 Vitest 覆盖根优先、证据不完整、独立冲突和并发更新。传入 A5 使用的当前 A4 汇总 `dependencies`，并将与已证实上游冲突精确对应的 `StackDependencySummary.edges` 条目作为 `conflictEdge` 传入。要求汇总为阻塞且边对象属于此汇总：会话 ID 可重复，复制或过期的边不能证明归属。刷新汇总后须重新绑定证据。只有 `blocked` / `open` 且两项证明齐全时才可建议等待。已关闭、未知、缺失或已满足的边均不足以建议等待。满足依赖只表示已交付，不代表可合并。根冲突核查与已证实的更新保持独立。使用混合 A4 边验证。

接入测试覆盖同会话多 PR 精确依赖、来源/角色过滤、仓库和工作区边界、克隆筛选、A4 声明/已存储 owner URL 变体、legacy 交付计数、畸形元数据、跨 partial/full 的 head 配对观测历史、新鲜/过期/混合/未知 activity、双语文案、窄屏与桌面布局及零写入行为。managed-host 构建隔离单独验证：入口不得包含 Watch/Fleet 对话框、推导模块或 DOM 钩子，但共享 i18n 目录可以保留文案。生产看守执行与后续传输接线不在本次范围内。

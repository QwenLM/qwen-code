# Web Shell Session Overview 的 Stack 上游阻塞与下游影响

[English](2026-12-17-session-overview-stack-impact.md) | [简体中文](2026-12-17-session-overview-stack-impact.zh-CN.md)

状态：已在 `feat/web-shell-overview-stack` 的 S3 分组进度提交
`1eb261e0ed51` 之上实现；已通过模型、组件与 i18n 定向测试本地验证。

## 问题

Session Overview 已显示 Stack 位置与分组级阻塞计数，但没有把上游阻塞与等待它的
下游会话关联起来。平铺队列里，一个底层 Stack 成员出错和三条等待它的下游会话会
像四个独立问题，用户看不出应该先修哪一行，也看不出影响范围有多大。

## 当前状态

- `SessionCard.stack` 已携带 `upstreamSessionIds`、`downstreamSessionIds`、
  `stackPosition`、`stackSize` 与自底向上的 `stackChain`。
- S3 为 `OverviewChildAggregate` 增加了 `blocked`（等待用户、回合报错或 PR 需
  处理的唯一会话）、`queued`、`merged` 与 `mergeReady`。
- 卡片上没有字段说明某个下游成员正被上游阻塞，行与分组徽标也没有报告阻塞成员的
  下游影响数量。

## 目标

1. 在过滤前基于完整卡片集合、沿 `upstreamSessionIds` / `downstreamSessionIds`
   传递性遍历，推导每张卡片的 `stackImpact`（`blockedUpstreamCount`、
   `downstreamCount`）。
2. 上游 Stack 成员存在活跃阻塞时，在 Stack 行标出 `等待上游`；阻塞成员存在未
   合并的下游时，标出 `影响 N 下游`。
3. `OverviewChildAggregate` 增加 `downstreamAffected`（被纳入聚合且存在阻塞上游
   的可见成员数），并显示为分组徽标。
4. 已合并的 Stack 成员既不再等待上游也不作为阻塞源，已合并的下游成员也不计入
   `downstreamCount`。
5. 既有 Stack 胶囊、依赖链弹层、分组模式与阻塞详情徽标保持不变。

## 非目标

- 不实现自动重排、优先级评分、自动解除阻塞或跨 Stack 依赖分析。
- 不新增 daemon 字段、接口或轮询；所有计数只来自已加载会话卡片与现有 Stack
  元数据。
- 新徽标不提供交互下钻。
- 分组聚合仍只统计可见且被纳入的成员；被隐藏成员只影响过滤前的单卡
  `stackImpact` 计数。
- 不改变 S3 的 `blocked` 计数口径。

## 方案

- `overview-model.ts`：
  - 导出 `SessionStackImpact`，在 `deriveSessionCards()` 构建卡片之后、排序之前
    为 `SessionCard` 挂上可选 `stackImpact`。
  - 抽出 `hasBlockingCondition()` 并导出 `isStackBlockingCard()`：会话处于
    `needsApproval`、`askUserQuestion`、`error` 或具有 `hasPrNeedsAction`，
    且 `prSummary.kind` 不为 `merged` 时，才是 Stack 阻塞源。
  - 对每张卡片沿 `upstreamSessionIds` 与 `downstreamSessionIds` 做传递性遍历
    （`collectStackRelatives`）：`blockedUpstreamCount` 统计阻塞的上游祖先
    （卡片自身已合并且无后续开放 PR 时归零）；`downstreamCount` 统计未合并的
    下游后代数。
  - `OverviewChildAggregate` 增加 `downstreamAffected`，每个被纳入聚合且
    `stackImpact.blockedUpstreamCount > 0` 的成员加一。
- `OverviewProgressBadges.tsx`：`downstreamAffected > 0` 时渲染分组级
  `影响 N 下游` 警示胶囊，桌面端暴露
  `data-web-shell-overview-child-downstream` 钩子；移动端复用可换行进度条。
- `SessionOverviewPanel.tsx`：`blockedUpstreamCount > 0` 时渲染
  `等待上游` 轮廓徽标（`data-web-shell-overview-waiting-upstream`）；阻塞卡片
  且 `downstreamCount > 0` 时渲染 `影响 N 下游` 轮廓徽标
  （`data-web-shell-overview-downstream-impact`），但 Stack 分组根行不渲染该
  行级徽标，避免与分组级聚合徽标重复。
- `overview-messages.ts`：在 EN、ZH、ZH-TW、RU、AR 中加入 `waitingUpstream`
  与 `downstreamImpactCount`。

## 设计决策

- “上游阻塞”指上游存在活跃阻塞，而不是仅仅存在未合并的开放 PR；否则任何进行中
  的 Stack 都会把所有下游标成等待。只有祖先存在活跃阻塞时，下游成员才显示
  `等待上游`。
- `stackImpact` 在总览过滤之前的完整卡片集合上计算，因此搜索/状态过滤隐藏上游
  成员时，可见下游成员仍能正确显示正在等待。分组聚合继续只统计可见且被纳入的
  成员，与 S2/S3 保持一致。
- `等待上游` 与 `影响 N 下游` 都沿 Stack 的直接 `upstreamSessionIds` /
  `downstreamSessionIds` 边传递性遍历，而不是使用线性的 `stackChain` 下标，
  因此基于同一基线的并行兄弟不会被互相当作上游或下游。
- 已合并卡片既被排除为阻塞源，自身也不再等待上游；已合并的下游成员不计入
  `downstreamCount`，因此影响范围只统计仍可能受影响的未完成工作。
- Stack 分组根行不渲染行级下游徽标，由分组级 `影响 N 下游` 胶囊汇总可见受影响
  成员；平铺行与展开后的 Stack 子行保留行级徽标。
- 新信号使用只读的 `Badge` 轮廓样式；本切片不新增点击行为或弹层。

## 约束与风险

- `stackImpact` 依赖 `deriveSessionStacks()` 产出的 `upstreamSessionIds` /
  `downstreamSessionIds` 边；若边指向的会话不在已加载卡片集合中，计数时跳过。
- 已合并判定沿用现有最优 PR 摘要，因此存在后续开放 PR 的已合并 PR 不会被当作
  已合并进度。
- 阻塞成员的部分下游已经合并时，显示的影响下游数会相应减少。
- 不引入新的网络请求、daemon 状态或持久化。

## 验证

- `overview-model.test.ts`：四成员链断言传递性的
  `blockedUpstreamCount`/`downstreamCount`、聚合 `downstreamAffected`、已合并
  成员不作为阻塞源/等待者，以及已合并下游不计入下游数；分支 Stack（基于同一
  基线的并行 PR 兄弟按两种页序，以及显式 `dependsOnSessionIds` 兄弟）断言兄弟
  之间不会互相计入上游/下游；既有聚合全等夹具已更新。
- `overview-controls-and-filters.test.tsx`：平铺行在阻塞行显示 `2 downstream`、
  两个下游行显示 `Waiting upstream`；Stack 归组显示分组级 `2 downstream` 并
  抑制根行行级徽标；zh-CN 组件用例覆盖 `影响 N 下游` 与 `等待上游`。
- `overview-i18n.test.ts`：五种语言的键集合与占位符校验。
- 定向单测/组件测试，以及 web-shell 构建、类型检查与改动文件 lint。

## 验收标准

- 上游存在活跃阻塞的 Stack 卡片显示 `Waiting upstream`；存在未合并下游的阻塞
  卡片显示 `N downstream`。
- 存在等待上游成员的 Stack 分组显示分组级 `N downstream` 徽标。
- 已合并成员既不是等待者也不是阻塞源，也不计入下游影响数。
- 既有 Stack 胶囊、依赖链弹层、分组模式与 S3 进度/阻塞摘要保持不变，且不新增
  daemon 请求。

## 后续工作

- S5：已在
  [2026-12-17-session-overview-side-stack-navigation.zh-CN.md](2026-12-17-session-overview-side-stack-navigation.zh-CN.md)
  实现。

# Web Shell Session Overview 的分组进度与阻塞摘要

[English](2026-12-17-session-overview-group-progress.md) | [简体中文](2026-12-17-session-overview-group-progress.zh-CN.md)

状态：已在 `feat/web-shell-overview-stack` 的 S2 Stack 归组提交
`07a808fcba58` 之上实现；已通过模型、组件与 i18n 定向测试本地验证。

## 问题

Session Overview 的分组根行只显示分类计数（待处理、报错、运行中、后台、PR
告警），看不出父子组或 Stack 整体已推进到什么程度、还有多少工作排队，或有多少
个不同会话被阻塞。分组较大时，用户需要自己把多个徽标相加并逐个核对成员。

## 当前状态

- `OverviewChildAggregate` 为父子组（仅子会话）和 Stack 组（全部可见成员）保存
  `total`、`attention`、`error`、`running`、`background` 与 `prAttention`。
- 每张 `SessionCard` 已经有 `prSummary`（包含 `merged` 与 `mergeReady`）、
  `hasPrNeedsAction`、`pendingPromptCount` 与会话状态。
- `OverviewGroupBadges` 在桌面端与移动端进度条中渲染分类计数；没有任何摘要呈现
  合并进度、排队提示或去重后的阻塞会话总数。

## 目标

1. `OverviewChildAggregate` 增加合并进度（`merged`、`mergeReady`）、排队提示数
   （`queued`）与去重阻塞会话数（`blocked`）。
2. 分组根行用一个正向进度胶囊组合显示 `已合并/总数 已合并`，并在存在时追加
   `· N 可合并`。
3. 存在需要介入的可见成员时，在既有分类胶囊旁显示顶层 `N 阻塞` 胶囊。
4. 可见成员有排队提示时显示 `+N 排队`，复用现有单卡排队文案。
5. 保持父子组（仅子会话）与 Stack 组（全部可见成员）既有的聚合范围语义，并同时
   支持桌面端与移动端徽标。

## 非目标

- 不实现上游等待或下游影响逻辑；该部分仍属 S4。
- 不新增单卡状态、daemon 字段、接口或轮询。
- 不改变既有待处理/报错/运行中/后台/PR 告警详情胶囊、过滤器、计数或归组行为。
- 新摘要胶囊不提供交互弹层或下钻。
- 进度基于 PR，不代表没有 PR 的会话已经“完成”。

## 方案

- `overview-model.ts`：`OverviewChildAggregate` 增加 `queued`、`merged`、
  `mergeReady`、`blocked`。在 `accumulateAggregate()` 中：
  - 把 `pendingPromptCount` 累加到 `queued`；
  - 把 `prSummary.kind === 'merged'` 的成员计入 `merged`；
  - 把 `prSummary.kind === 'mergeReady'` 的成员计入 `mergeReady`；
  - 成员满足等待用户、回合报错或 `hasPrNeedsAction` 任一条件时，在 `blocked`
    中只计一次。
- `OverviewProgressBadges.tsx`：当 `merged > 0 || mergeReady > 0` 时用成功色与
  合并图标渲染组合进度胶囊；随后在 `blocked > 0` 时渲染阻塞胶囊，在
  `queued > 0` 时渲染排队胶囊。桌面端暴露
  `data-web-shell-overview-child-progress`、`-ready`、`-blocked`、`-queued`
  钩子；移动端在可换行的进度条中渲染相同文本。
- `overview-messages.ts`：在 EN、ZH、ZH-TW、RU、AR 中加入
  `groupMergedCount`、`groupMergeReadyCount`、`groupBlockedCount` 文案；排队提示
  复用既有 `sessionsOverview.progress.queued` 键。

## 设计决策

- `merged` 复用现有最优开放/已合并 PR 摘要：统计绑定 PR 已合并且没有后续开放 PR
  的会话，分母 `total` 仍是分组可见成员数（父子组为子会话，Stack 组为全部可见
  成员）。
- `mergeReady` 单独统计最优开放 PR 已可合并的会话，与已合并进度区分；两者合并
  在一个胶囊中显示，控制行宽。
- `merged` 与 `mergeReady` 都为零时不渲染进度胶囊，避免没有合并进度的分组常驻
  `0/N 已合并` 徽标。
- `blocked` 统计唯一会话而不是阻塞类别数；同一会话同时报错且 PR 需处理时只贡献
  一个阻塞会话，既有详情胶囊仍分别显示类别计数。
- `queued` 累加 `pendingPromptCount`，与现有单卡 `+N 排队` 文案及底层“已准入但
  未完成”的含义一致。
- 保留既有详情胶囊，让新摘要只提供顶层判断而不移除原有拆分信息。

## 约束与风险

- 被过滤或折叠隐藏的成员仍不参与分组聚合（与 S2 一致）；分组 Stack 胶囊仍显示
  完整 Stack 的位置。
- `mergeReady` 继承 `derivePrAttention` 的保守新鲜度规则（要求新鲜的评论观察），
  未知 PR 状态不会被误读为可合并。
- `merged` 表示 PR 已合并且待收尾，不代表会话一定已归档。
- 不引入新的网络请求、daemon 状态或持久化。

## 验证

- `overview-model.test.ts`：Stack 组进度/排队/阻塞聚合值，以及一个子会话同时
  报错且 PR 告警时的父子聚合去重；既有父子聚合全等夹具已补充新字段。
- `overview-controls-and-filters.test.tsx`：Stack 根行渲染组合
  `1/3 已合并 · 1 可合并` 胶囊、`1 阻塞`、`+2 排队`，并保留 PR 告警详情胶囊；
  zh-CN 组件用例覆盖本地化摘要文案。
- `overview-i18n.test.ts`：五种语言的键集合与占位符校验。
- 定向单测/组件测试，以及 web-shell 构建、类型检查与改动文件 lint。

## 验收标准

- 父子与 Stack 分组聚合均包含 `queued`、`merged`、`mergeReady` 与去重后的
  `blocked` 计数。
- 有已合并或可合并 PR 的分组显示一个进度胶囊；有排队提示的分组显示 `+N 排队`；
  有阻塞会话的分组显示 `N 阻塞`。
- 既有分类详情胶囊与 Stack/父子徽标行为保持存在。
- 五个语言都定义新文案，且不新增 daemon 请求。

## 后续工作

- S4：已在
  [2026-12-17-session-overview-stack-impact.zh-CN.md](2026-12-17-session-overview-stack-impact.zh-CN.md)
  实现。
- S5：在右侧会话面板中展示 Stack 上下文与导航。

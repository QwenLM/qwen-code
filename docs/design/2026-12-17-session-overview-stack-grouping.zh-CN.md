# Web Shell Session Overview 的 Stack 归组

[English](2026-12-17-session-overview-stack-grouping.md) | [简体中文](2026-12-17-session-overview-stack-grouping.zh-CN.md)

状态：已在 `feat/web-shell-overview-stack` 的 S1 Stack 可见性提交
`32c068ed45e8` 之上实现；已通过模型、组件与 i18n 定向测试本地验证。

## 问题

Session Overview 可以按父子关系归组，也可以筛选仅堆叠会话，但同一个 Stack
仍会渲染成独立的平铺行。多条 Stack 同时推进时，用户只能通过 `1/4`、`2/4`、
`3/4` 胶囊自己在脑中重建依赖链，也看不到整条 Stack 包含多少会话、整体需要
多少关注。

## 当前状态

- S1 已在 `deriveSessionCards()` 中、视图过滤之前给每张 `SessionCard` 挂上
  `SessionStackInfo`，渲染 `序号/总数` 胶囊及依赖链弹层，并加入临时的「仅堆叠」
  过滤。
- `buildOverviewDisplayRows()` 目前只支持平铺行与父子归组；父子归组会把子会话的
  待处理、报错、运行中、后台任务与 PR 告警计数聚合到父行。
- 现有分组偏好键 `qwen-web-shell-session-overview-group-by-parent` 用 `'1'`
  表示父子归组，其余为 `'0'`。

## 目标

1. 把二态父子归组开关扩展为三种互斥的总览模式：平铺、父子归组、Stack 归组。
2. Stack 归组时，将每条 Stack 的可见成员折叠到最靠底层的可见成员下；展开后按
   Stack 链顺序显示成员，并提供带 Stack 文案的展开/折叠控件。
3. 在 Stack 根行显示 Stack 组数量胶囊和整组状态聚合（待处理、报错、运行中、
   后台任务、PR 告警），聚合覆盖根行与所有可见成员。
4. 保留现有父子归组行为和已保存偏好，同时持久化新的 Stack 模式。

## 非目标

- 不增加虚拟分组标题行、不调整 Stack 级选择顺序、不新增表格列；最底层成员就是
  分组的根行。
- 不改变跨工作区的 Stack 分组口径，也不新增服务端/daemon 工作；分组只使用可见
  卡片上已有的推导结果。
- Stack 归组不改变 S1 的「仅堆叠」过滤口径与依赖链弹层。
- 不实现阻塞/影响评分、优先级队列或右侧面板 Stack 导航；这些属于后续切片。

## 方案

- `overview-model.ts`：
  - `OverviewDisplayRow` 增加 `groupKind?: 'parent' | 'stack'`。
  - `buildOverviewDisplayRows()` 增加 `groupByStack?: boolean`。两个标志都为关
    时返回平铺行；Stack 归组只使用带 `stack` 且 `stackSize >= 2` 的可见卡片
    构建分组。
  - Stack 成员按 `stackChain` 分组；第一个可见链成员成为根，其余成员在展开时
    以深度 1、按链顺序显示。只有一个可见成员的 Stack 保持不成组。
  - Stack 聚合统计全部可见成员（包含根行）。分组排序使用成员中的最小状态优先级，
    再按最新更新时间、根 session id 排序；时间排序降序使用组内最新时间、升序使用
    组内最早时间。
  - 增加 `OverviewGrouping = 'flat' | 'parent' | 'stack'` 偏好辅助函数。旧键现在
    存储 `'1'`（父子）、`'stack'`、`'0'`（平铺），因此之前保存的父子偏好继续
    有效。
- `OverviewProgressBadges.tsx`：`OverviewGroupBadges` 与
  `OverviewMobileProgressStrip` 接收 `groupKind`。Stack 组使用 Stack 图标和新的
  堆叠会话数量文案，告警胶囊保持不变；父子组行为不变。
- `SessionOverviewPanel.tsx`：持有三态分组状态；工具栏增加「Stack 归组」开关并与
  父子归组互斥；把 `groupByStack` 传入行构建与 `manualSorting`；使用 Stack 专属
  展开/折叠无障碍文案；把 `groupKind` 传给桌面端与移动端徽标。
- `overview-messages.ts`：在 EN、ZH、ZH-TW、RU、AR 中加入 Stack 归组开关、
  展开/折叠、组数量和提示文案。

## 设计决策

- 复用真实的底层成员作为分组根行，而不是引入虚拟标题行。这样无需改动行标识、
  选择、操作、模型切换、侧栏导航和表格排序语义，改动范围小且局部。
- 只对可见成员分组，让「仅堆叠」、状态与搜索过滤保持真实；S1 胶囊仍显示完整
  Stack 的序号/总数，依赖链弹层仍列出被隐藏成员。
- Stack 组聚合全部可见成员，而父子组延续只统计子会话的口径。根行自己的状态仍
  可见，Stack 徽标回答的是「整条 Stack 需要什么」。
- 展开后的 Stack 成员始终按链顺序显示，不受状态/时间排序影响；链是依赖顺序，
  不是优先级顺序。显式时间排序只影响分组与未分组行的位置。
- 复用现有偏好键，用 `'stack'` 表示 Stack 模式，而不是新增第二个键造成两者漂移。

## 约束与风险

- 若过滤隐藏了原底层成员，下一个可见链成员成为根，组数量只反映可见成员；位置
  胶囊仍显示完整 Stack 的 `序号/总数`。
- 面板内父子与 Stack 模式互斥；若模型调用方同时传入两个标志，Stack 归组优先。
- Stack 归组忽略 `parentSessionId`；切回父子归组会恢复既有父子树，不修改数据。
- 不新增网络请求或轮询。

## 验证

- `overview-model.test.ts`：Stack 聚合、链顺序展开、底层隐藏后的重新定根、仅一个
  可见成员时退化，以及平铺/父子/Stack 模式偏好往返。
- `overview-controls-and-filters.test.tsx`：父子与 Stack 开关互斥、Stack 根行
  聚合徽标与无障碍文案、展开链顺序、与「仅堆叠」的组合、重挂载后的 Stack 模式
  持久化；zh-CN 组件用例覆盖新文案。
- `overview-i18n.test.ts`：五种语言的键集合与占位符校验。
- 定向单测/组件测试，以及 web-shell 构建、类型检查与改动文件 lint。

## 验收标准

- 工具栏提供平铺（两个开关均未激活）、父子归组、Stack 归组，且任一时刻最多只有
  一个分组开关激活。
- Stack 归组将至少两个可见成员的 Stack 折叠到最靠底层的可见成员下；展开后其余
  成员按链顺序显示。
- Stack 根行显示堆叠会话数量徽标以及整组待处理/报错/运行中/后台/PR 告警胶囊；
  Stack 展开/折叠的无障碍名称使用 Stack 文案。
- Stack 模式跨刷新持久化，已保存的父子偏好在打开时仍进入父子模式。
- 既有父子归组、S1 Stack 胶囊/依赖链弹层与「仅堆叠」过滤行为保持不变，且不新增
  daemon 请求。

## 后续工作

- S3：已在
  [2026-12-17-session-overview-group-progress.zh-CN.md](2026-12-17-session-overview-group-progress.zh-CN.md)
  实现。
- S4：为分诊呈现上游阻塞与下游影响计数。
- S5：在右侧会话面板中展示 Stack 上下文与导航。

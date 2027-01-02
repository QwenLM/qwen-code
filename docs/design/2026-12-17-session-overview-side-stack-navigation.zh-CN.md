# Web Shell Session Overview 侧边面板的 Stack 上下文与导航

[English](2026-12-17-session-overview-side-stack-navigation.md) | [简体中文](2026-12-17-session-overview-side-stack-navigation.zh-CN.md)

状态：已在 `feat/web-shell-overview-stack` 的 S4 Stack 影响提交
`76bc1c2f7850` 之上实现；已通过模型、组件与侧边会话定向测试本地验证。

## 问题

Session Overview 的右侧面板可以在队列旁打开会话，但不带任何 Stack 上下文：
面板头部只显示标题、PR 标记、工作区/分支与队列位置。窄屏覆盖模式下总览列表被
面板遮住，用户看不到当前会话位于 Stack 的什么位置、依赖哪些上下游成员，也不能
不关闭面板回到列表就跳到其他成员。

## 当前状态

- `OverviewSideSessionPane` 头部渲染标题、PR 标记、工作区、分支、队列位置与
  上/下翻页、全屏、新标签页和关闭操作，下方是聊天主体。
- `OverviewWithSideSession` 从 `displayRows` 推导队列导航，并把 `onNavigate`
  （`useOverviewSideSession.navigateToCard`）传给面板。
- 总览行已有 `OverviewStackBadge`（位置胶囊 + 依赖链弹层）与 S4 影响徽标
  （`Waiting upstream`、`N downstream`），但侧边面板不消费
  `SessionCard.stack` 或 `stackImpact`。
- `SessionOverviewPanel` 已持有过滤前的完整卡片映射 `cardsById`，供总览自身的
  依赖链弹层使用。

## 目标

1. 当活动卡片属于 Stack 时，在侧边面板头部下方显示一条紧凑的 Stack 上下文条，
   包含既有 `Stack 2/3` 位置标签和自底向上的完整依赖链。
2. 高亮当前成员为 `(current)`，其他 Stack 成员作为一键跳转目标，通过既有
   `onNavigate` 路径就地切换侧边面板。
3. 在同一栏显示活动卡片既有的 S4 影响上下文（`Waiting upstream`、
   `N downstream`），使总览列表被遮住时仍保持可见。
4. 复用既有 Stack/影响文案键与会话卡片数据；不新增 daemon 请求、接口或轮询。

## 非目标

- 保留总览、侧栏和会话头部已有的导航操作。
- 不重排队列导航，也不新增键盘快捷键；该栏不替代队列上一项/下一项控制。
- 侧边面板不增加新的交互弹层；完整依赖链内联渲染，过长时横向滚动。
- 不改变 `canOpenCardInSidePane` 资格或未受信任工作区的导航规则。

## 方案

- `overview-model.ts`：总览弹层与侧边栏共用 `getStackMemberLabel`。先按 PR 编号和规范化 URL
  保留各自最新的快照。优先选最新的活跃交付 PR，
  再依次回退到最新终态交付 PR、显示名称和短 id。编号和状态来自同一绑定，避免已合入 PR 遮蔽活跃阻塞项。
- 只有一个上游且它被阻塞时，会话头部用警示图标替换堆叠图标，窄屏也保留警示。点按仍直接打开上游。
  按钮只在无障碍名称中提供摘要。如需悬停提示，将其放在对辅助技术隐藏的可见标签上。
- 验证头部菜单使用相同优先级，刷新 PR 后详情与堆叠项同步更新，确认评论后无需重开视图即可清除提示。
  只读项为屏幕阅读器提供摘要，按钮只播报一次。
- `OverviewStackBadge.tsx`：移除本地标签函数，改用共享的
  `getStackMemberLabel`。
- `OverviewSideStackBar.tsx`：仅当 `card.stack` 存在时渲染的紧凑栏。显示带树
  图标的 `Stack 2/3`、以箭头分隔的链成员，以及尾部的 S4 影响胶囊。当前成员为
  高亮只读文本；可导航成员为按钮并调用 `onNavigate(member)`；不可打开或缺失
  成员保持只读标签。
- `OverviewSideSessionPane.tsx`：接收 `cardsById`，在归档提示条与聊天主体之间
  渲染 `OverviewSideStackBar`。
- `OverviewSplitShell.tsx` / `SessionOverviewPanel.tsx`：把既有 `cardsById`
  映射透传到 `OverviewWithSideSession` 与侧边面板。
- `OverviewSideSessionPane.module.css`：新增栏布局、可横向滚动的依赖链、成员/
  当前项样式、影响胶囊样式，以及粗指针下成员按钮的最小触控高度。
- 复用既有总览文案键：`stackPosition`、`stackCurrent`、`stackMember`、
  `waitingUpstream` 与 `downstreamImpactCount`。

## 设计决策

- 使用头部下方的专用紧凑栏，而不是把按钮塞进拥挤的标题/元信息行或操作按钮组。
  该栏只为 Stack 会话增加一行，保持既有标题截断、队列计数与头部控件触控尺寸不变。
- 依赖链内联渲染，而不是在侧边面板再次使用总览弹层触发器，让上下游成员直接可见
  且一键可达；成员标签通过共享 `getStackMemberLabel` 与总览弹层保持一致。
- 当前成员不可点击并标记 `(current)`；缺少已加载卡片或不满足
  `canOpenCardInSidePane` 的成员渲染为只读标签；有效成员委托给
  `navigateToCard`，从而复用既有的面板生命周期、provider 挂载与队列计数更新路径。
- 传入过滤前的完整 `cardsById` 映射，而不是只传可见行，使被过滤隐藏的 Stack
  成员也能从该栏打开且不改变总览过滤状态。
- 影响胶囊与 S4 完全同口径（`blockedUpstreamCount > 0` 显示等待上游；
  `downstreamCount > 0 && isStackBlockingCard(card)` 显示下游影响），避免侧边栏
  与总览行不一致。

## 约束与风险

- 非 Stack 会话完全不渲染该栏，保持原有头部/主体布局。
- 长依赖链在链容器内横向滚动，而不是撑宽面板或在桌面端折成多行。
- 粗指针下，成员按钮获得与其他面板控件一致的 44px 最小触控高度；该栏仅在
  Stack 会话中相应变高。
- 缺失成员回退为短 id 只读标签；导航不会关闭或重排总览列表。

## 验证

- `overview-side-session.test.tsx`：三成员 Stack 打开中间成员时显示 `2/3`、
  标记 `#702 (current)` 并显示 `Waiting upstream`；点击上游成员后侧边面板切到
  底层成员，栏更新为 `1/3` 并显示 `2 downstream`；再点击顶层成员可再次切换。
- 既有总览模型、控件与 i18n 套件覆盖共享 `getStackMemberLabel`、Stack 影响
  字段及五语复用文案。
- 定向单测/组件测试，以及 web-shell 构建、类型检查与改动文件 lint。

## 验收标准

- 在侧边面板打开 Stack 会话时显示带有位置、完整依赖链与当前成员高亮的 Stack
  栏；非 Stack 会话不显示该栏。
- 点击栏内可导航成员会就地切换侧边面板到该成员，并更新当前高亮与影响胶囊，
  不关闭面板。
- 同一活动卡片的 S4 影响上下文与总览行一致。
- 既有面板头部控件、队列导航与焦点/Escape 行为保持不变，且不新增 daemon 请求。

## 后续工作

本 Session Overview Stack 系列无更多计划切片。可选后续：侧边面板依赖链弹层
对齐、队列优先级重排，以及成员级产物/PR 快捷链接。

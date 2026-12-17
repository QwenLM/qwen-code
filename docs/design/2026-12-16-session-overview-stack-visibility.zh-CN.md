# Web Shell Session Overview 的 Stack 可见性

[English](2026-12-16-session-overview-stack-visibility.md) | [简体中文](2026-12-16-session-overview-stack-visibility.zh-CN.md)

状态：已在 `feat/web-shell-overview-stack` 实现，基线 `8c7e1097e5f7`；已通过
模型、组件与 i18n 定向测试本地验证。

## 问题

Session Overview 通过默认关闭的「父子归组」开关处理父子会话关系，但没有呈现
Stack 依赖关系。用户在处理几十路并行会话与堆叠 PR 时，无法从总览行看出哪些
会话属于同一条依赖链、当前处在链路什么位置，也不能把队列筛到只包含堆叠会话。

## 当前状态

- `packages/web-shell/client/components/sidebar/session-stack.ts` 的
  `deriveSessionStacks()` 按优先级从三种来源推导堆叠关系：同仓库下游 PR 的
  `baseRefName` 匹配上游 PR 的 `headRefName`、同工作区 worktree/branch 的
  `baseBranch` 匹配另一个会话的分支、以及同工作区显式声明的
  `dependsOnSessionIds`。只有至少两个会话的组才会成为 Stack。
- 侧栏与 `SessionStackHeaderEntry` 已消费这套推导，Session Overview 尚未消费。
- `deriveSessionCards()` 从合并后的会话目录构建总览卡片；工作区、搜索、模型/
  渠道与状态过滤在其后执行；`buildOverviewDisplayRows()` 再处理可选的父子归组、
  排序与分页。

## 目标

1. 在 Session Overview 中，为每个属于 Stack 的会话行显示与侧栏一致的
   `序号/总数` 胶囊标记。
2. 点击胶囊打开 Stack 依赖链弹层，按从底层到顶层排列；成员优先显示最新非
   review 的 PR 编号，否则显示会话名称；标记当前成员，其余成员通过总览现有
   打开路径跳转。
3. 增加「仅堆叠」分诊开关，只保留堆叠会话，并让状态筛选计数与该子集一致。
4. 在总览过滤之前基于完整合并会话集合推导 Stack，确保搜索、状态过滤或分页
   隐藏兄弟成员时，剩余成员的序号不会变化。

## 非目标

- 不增加新的 Stack 归组模式、Stack 整体聚合或 Stack 排序；这些属于后续切片。
- 不新增 Stack 推导算法或后端接口；复用 `deriveSessionStacks()` 与已有的会话
  摘要字段。
- 不把 Stack 接入独立的 Managed 机群分区，也不在折叠的父会话行增加 Stack
  汇总。
- 「仅堆叠」开关不跨刷新持久化。

## 方案

- `overview-model.ts`：`SessionCard` 增加可选的 `stack`（`SessionStackInfo`）。
  `deriveSessionCards()` 对输入会话列表调用一次 `deriveSessionStacks()`，并按
  会话挂到卡片上；这一步发生在所有总览视图过滤之前。
- `overview/OverviewStackBadge.tsx`：渲染显示 `序号/总数` 的紧凑胶囊，以及基于
  Radix Popover 的依赖链弹层。触发器与弹层点击都会阻止事件冒泡，避免打开原
  行。依赖链成员沿用侧栏的最新非 review PR 标签规则；当前成员不可点击，其他已
  加载成员调用总览的 `openSession` 回调，缺失成员保留为只读标签。
- `SessionOverviewPanel.tsx`：按 session id 为全部卡片建立索引，供依赖链标签与
  跳转使用；在标题单元格渲染胶囊；新增 `stackOnly` 视图过滤，放在
  `searchedCards` 与 `countOverviewFilters`/状态过滤之间。切换该开关时与其他
  视图过滤一样重置分页、详情与行选择。工具栏加入开关，并把仅堆叠无结果视为
  「过滤后为空」而不是首次使用空态。
- `SessionOverviewPanel.module.css`：使用现有语义 token 与弱化前景色添加胶囊
  样式。
- `overview-messages.ts`：在 EN、ZH、ZH-TW、RU、AR 五种语言中加入 Stack 位置、
  成员操作、当前标记与仅堆叠开关文案。

## 设计决策

- Stack 在 `deriveSessionCards()` 内推导，因为这里仍持有携带 `branch` 与
  `dependsOnSessionIds` 的原始 `DaemonSessionSummary[]`；UI 只需要卡片上的可选
  结果字段。在这里推导也保证序号不受任何后续视图过滤影响。
- 「仅堆叠」位于模型、工作区与搜索过滤之后、状态过滤与计数之前。这样每个状态
  筛选 chip 的计数，都等于在当前仅堆叠结果中点击它后用户会看到的数量。
- 该开关是临时的分诊控制且默认关闭，与其余不持久化的视图控制一致；只有既有的
  父子归组偏好继续持久化。
- 依赖链顺序取自既有推导结果的自底向上顺序，不代表优先级或执行顺序。Stack
  可能分叉，因此以编号链条加可点击成员呈现，而不是调度队列。
- 成员标签优先使用最新非 review PR，与侧栏保持一致；仅有 review 绑定的会话
  回退到显示名称。

## 约束与风险

- Stack 识别依赖 daemon 已发布的字段（`headRefName`、`baseRefName`、
  `worktree.baseBranch`、`branch.baseBranch`、`dependsOnSessionIds`）。旧载荷
  缺少这些字段时退化为无 Stack，不会产生错误边。
- 被搜索、状态或模型过滤隐藏的成员仍会出现在依赖链弹层中，并因面板持有完整
  卡片集合而可打开；其胶囊仍显示完整 Stack 的位置与总数。
- 开启父子归组时，折叠的父行若自身属于 Stack 会显示自己的胶囊；被折叠的堆叠
  子会话仍可从依赖链弹层到达。Stack 与父级汇总的合并刻意留待后续。
- 这是对现有目录数据的纯客户端推导：不新增网络请求、轮询或 daemon 状态。
- 胶囊只在标题行增加一个紧凑内联项，不新增行或换行，保持移动端行密度。粗指针
  下胶囊触发器与依赖链成员按钮的触控热区会扩展到至少 44px，不改变桌面胶囊或
  行高。

## 验证

- `overview-model.test.ts`：验证从堆叠 PR 链、worktree 基线与显式
  `dependsOnSessionIds` 推导卡片 Stack；单独会话不带 Stack。
- `overview-controls-and-filters.test.tsx`：断言胶囊文本/位置、状态过滤隐藏兄弟
  后序号稳定、仅堆叠过滤、依赖链弹层标签与当前标记，以及通过总览既有回调打开
  上游成员。
- `overview-i18n.test.ts`：验证新键在五个语言目录中存在且结构与占位符一致。
- 定向单测/组件测试，以及工作区构建与类型检查。

## 验收标准

- 至少两个会话的 Stack 中，每一行显示与侧栏一致的 `序号/总数`；单独会话不变。
- 隐藏兄弟成员的状态或搜索过滤不会改变已显示 Stack 的序号或总数。
- 点击胶囊打开完整依赖链且不打开原行；点击其他链成员通过总览既有打开路径跳转；
  当前成员有标记且不可点击。
- 启用「仅堆叠」后只显示推导出 Stack 的会话，状态筛选计数与该子集一致。
- 五个已发布语言都定义新文案，且不新增 daemon 请求或轮询。

## 后续工作

- S2：已在
  [2026-12-17-session-overview-stack-grouping.zh-CN.md](2026-12-17-session-overview-stack-grouping.zh-CN.md)
  实现。
- S3：为父子与 Stack 聚合增加进度与阻塞摘要。
- S4：为分诊呈现上游阻塞与下游影响计数。
- S5：在右侧会话面板中展示 Stack 上下文与导航。

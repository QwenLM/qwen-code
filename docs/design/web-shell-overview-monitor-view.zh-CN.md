# Web Shell 总览监控卡片视图设计

[English](web-shell-overview-monitor-view.md) | [简体中文](web-shell-overview-monitor-view.zh-CN.md)

状态：已实现
日期：2026-12-16

## 问题陈述

#20440 中交付的实时监控墙（`LiveMonitorGrid`）曾作为独立顶层页面存在，并在
`WebShellSidebar` 一级导航中单独占用一个入口。对于通常只运行 1~2 个会话的普通
用户，该入口与「会话总览」概念重叠，使桌面侧栏和手机端导航菜单都更拥挤。同时，
#20576 已让会话总览支持在右侧分栏直接打开交互会话，不再跳出总览；总览自身也已
持有共享会话目录、独立会话列表与 live-state 接线。

保留两个独立的会话巡检入口也让数据归属变得模糊：独立监控页自己挂载会话查询与独立
会话轮询，而会话总览又挂载了同一份目录的第二份副本。

## 目标

- 下线独立的 `liveMonitor` 页面及其侧栏一级导航入口，包括公共类型
  `WebShellSidebarPrimaryNavItem` 中的成员、App 的 `BuiltinActivePanel` 分支、
  `LazyPages` 导出以及应用级 live-state 的 monitor 判定。
- 将监控墙收敛进 `SessionOverviewPanel`，在既有顶部工具栏内提供紧凑的「列表 /
  监控卡片」视图切换（不新占一整行纵向空间）。
- 默认保持原有列表视图；切换结果持久化到 `localStorage`，并对拒绝访问或配额满等
  异常使用安全的 `try/catch` 回退。
- 诚实处理 Managed-only 提供方边界：禁用视图切换并给出翻译提示，自动回退到列表
  形态的托管区，离开 Managed-only 后恢复先前持久化的卡片视图。
- 复用会话总览已加载的会话、live-state 更新、独立会话、工作区目录与搜索词，确保
  监控卡片视图不产生任何额外目录请求或 SSE 订阅。
- 卡片点击复用列表行打开逻辑：桌面宽屏直接联动 #20576 右侧 `OverviewSideSessionPane`
  就地分栏打开，窄屏保留覆盖层会话窗，已移除工作树沿用既有恢复流程。
- 保留监控墙核心能力：活跃 / 异常 / 按工作区 / 按父子聚合视角、空闲会话开关、搜索、
  卡片快捷停止与最多 6 项进入 SplitView。
- 完全保留 `SubSessionFleetPanel` 及其提示条行为。

## 非目标与边界约束

- 纯 `packages/web-shell` 前端改动：不触碰 `packages/cli/**`、
  `packages/sdk-typescript/**` 与 `SplitView.tsx`。
- 不新增轮询间隔、目录 hook 或逐会话 SSE 订阅。
- 不为托管机群会话提供监控卡片：Managed-only 下明确禁用并自动回退，绝不静默空屏。
- 不修改监控纯聚合模型、分组算法、卡片视觉形态或子会话集群面板行为。

## 方案设计

### 1. 下线顶层监控入口

- `WebShellSidebar.tsx` 从 `WebShellSidebarPrimaryNavItem` 与
  `DEFAULT_PRIMARY_NAV_ITEMS` 移除 `'liveMonitor'`，移除 `onOpenLiveMonitor` 属性、
  可滚动主导航判定分支与主导航项渲染；sidebar-core 手机导航壳不再取 `'monitor'`
  项。`App.tsx` 与 `WebShellSidebar.tsx` 最终均为净减行数。
- `App.tsx` 移除 `BuiltinActivePanel` 的 `monitor` 成员、`onOpenLiveMonitor` 接线、
  面板标题/可访问名称分支以及独立 `LiveMonitorGrid` 渲染分支；`LazyPages.tsx`
  删除监控墙懒加载导出。
- `useAppWorkspaceLiveState` 的 `overviewOpen` 只保留 `sessions` 与 `event-inbox`。
  监控卡片在会话总览内打开，天然由 `sessions` 分支覆盖；并针对已退役的
  `'monitor'` 面板 id 增加回归断言，确认其不再启用应用级 live-state。

### 2. 顶部工具栏视图切换与持久化

- 新增 `OverviewViewSwitch` 组件，使用 `components/ui` 共享 `ToggleGroup` 基元提供
  「列表 / 监控卡片」两项。控件位于会话总览既有顶部工具栏中搜索与工作区筛选之后、
  刷新按钮之前；窄屏移动工具栏在其首行携带相同的纯图标切换。窄视口下两项带
  `min-h-11 min-w-11`（桌面缩减为 `sm:min-h-7 sm:min-w-7`），在不占新行的前提下满足
  44px 触屏热区。
- `overview-view-mode.ts` 定义 `'list' | 'cards'` 类型与 `localStorage` 键
  `qwen-web-shell-session-overview-view-mode`。缺失或未知值默认 `list`；读写异常
  安全退化且不抛错。
- 监控卡片视图下隐藏仅属于列表的状态筛选、模型/渠道筛选与按父子分组（避免出现
  点了无反应的失效控件）；隐藏后的列表筛选既不裁剪监控卡片，也不过滤 Managed 舰队
  分区；合入上游 Sessions / Sub-sessions 标签后，桌面端右侧会话开关以紧凑形态位于该
  标签行（窄屏按移动总览设计隐藏），切到 Sub-sessions 时隐藏视图切换。视图切换在 `sm` 以下
  同样收成 44px 图标按钮（更宽视口保留文字标签，并始终保留 `aria-label`/`title`），
  使 390px 顶部工具栏即使带工作区筛选也保持两行。总览搜索框成为唯一搜索入口，监控
  卡片被限定为通过总览搜索谓词的会话卡片，使本地分区计数、提供方标签计数、网格与侧栏
  导航对任意查询保持一致。
- 提供方为 `all` 时，本地分区头部计数在卡片视图下使用搜索后的本地卡片数；卡片视图
  下右侧会话窗的上/下一项导航按签名去重上报的网格实际渲染顺序构建（活跃/关注筛选后的
  卡片、工作区分组，或谱系簇按父会话 + 子会话 + 独立卡片展平，包含被拉入的已结束子会话
  与聚焦谱系），忽略已隐藏的列表状态筛选，保证导航序列与渲染出的卡片一致。监控网格的
  视角标签、空闲开关与聚焦谱系状态上提到 `SessionOverviewPanel`，避免打开侧栏会话窗时
  因分栏外壳重挂载而重置。
- 监控卡片将未过滤的完整派生目录与按总览搜索/工作区排除后的展示列表分开传入：分栏
  勾选、聚焦谱系根与谱系父级解析在搜索隐藏卡片后仍保持有效，而可见卡片仍遵守总览搜索
  谓词。空态与加载骨架按该目录信号判定，搜索无匹配保持筛选空态而不会误判为未加载；
  失败横幅只报告确实抓取失败的工作区，卡片视图只渲染单个加载错误告警。live-state
  请求与对账失败会按工作区记录，因此即使 daemon 声明
  `workspace_session_live_state`，失败的次级工作区仍能触达该告警，且这些工作区在分栏
  清理判定中视为未就绪。若 live-state 失败时先经由另一个已订阅条目回退、而总览的旧版
  目录查询稍后才订阅，则在该 live-state 仍处于失败期时，稍后的订阅仍会拉取自己的目录页
  （成功的目录页会清除该工作区错误），因此工作区既不会静默消失，也无需等待重试定时器。

### 3. Managed-only 边界

- 当 `managed.enabled && managed.providerFilter === 'managed'` 时，有效视图强制为
  `list`：托管分区正常渲染，不会出现空监控网格或错路由。
- 视图切换以禁用态呈现，并通过 `sessionsOverview.viewCardsManagedHint` 提供
  `title` 与可访问名称提示；同一译文同时作为可见行内提示渲染在既有控制行中，让无法
  悬停的触屏用户也能理解卡片不可用的原因。持久化偏好保持不变，切回 All 或 Local
  后若此前选择过卡片视图则自动恢复。

### 4. 嵌入监控网格与共享数据

- `LiveMonitorGrid` 变为受控展示组件：接收 `cards`、`loading`、`error`、
  `notReadyCwds`、宿主持有的 `searchQuery`、`compact`、`headerAction` 与动作回调
  （`onOpenCard`、`onStopCard`、`canStopCard`、`onOpenSplit`），以及
  `onVisibleCardsChange`。原先的自行取数 hook、独立会话分页、刷新按钮与内置搜索框
  全部移除；可见卡片通知按身份序列签名去重，避免宿主重渲染造成更新回环。
- `OverviewMonitorCards` 复用会话总览已持有的 `mergedSessions`、
  `standaloneSessions`、可见/已注册工作区与当前会话上下文来派生卡片，并只保留与
  总览搜索后会话卡片匹配的卡片；同时把总览聚合后的加载态（`scoped || other`）、
  `notReadyCwds`、错误与搜索词透传给网格。整个切换过程不新增数据 hook 或请求。
- `useOverviewMonitorActions` 将监控卡片适配回总览既有会话卡片：
  - 打开卡片调用与列表行相同的 `openSession(card)`：桌面宽屏联动 #20576
    `OverviewSideSessionPane` 分栏就地打开；窄屏沿用覆盖层；已移除工作树走既有
    恢复流程；独立会话保留 standalone 上下文。
  - 卡片停止复用 `canCancelCard` 的安全判定（受信任属主、Live 语音与歧义态守卫），
    调用当前会话动作或工作区客户端的取消接口并携带 `{ cancelReason: 'user' }`，
    随后刷新共享目录。
  - 被 `canCancelCard` 拒绝的卡片隐藏停止按钮，避免渲染可点但静默失败的按钮。
- 卡片视图将 `compact={sideSession.sideBySideActive}` 传入网格：右侧会话窗打开时
  网格切换为两列紧凑布局，避免在变窄的列表列中按桌面断点挤出过窄的多列卡片。

### 5. 消息目录与 Transcript 预算

- 视图切换新增文案落在 `overview-messages.ts`，补齐全部 5 个 locale（`en`、
  `zh-CN`、`zh-TW`、`ru`、`ar`）。
- 清理不再使用的孤儿键（`sidebar.liveMonitor`、`monitor.subtitle`、
  `monitor.searchPlaceholder`、`monitor.searchClear`、`monitor.refresh`），五语言
  同步删除。
- 两个消息模块仍注册在 `TRANSCRIPT_STUBS`，新增文案不进入只读文档导出渲染器；
  transcript 产物中确认不含任何新增键。

## 设计决策与权衡

1. **侧栏只保留一个会话入口，卡片作为总览的视图选项**：普通用户保持默认列表零感知
   变化；高强度用户无需切换界面即可在原本查找会话的位置使用全部监控能力。
2. **以受控网格替代自取数的嵌入组件**：让 `LiveMonitorGrid` 纯展示化从结构上杜绝
   第二套轮询或 SSE，同时让总览的搜索、刷新、独立会话与工作区过滤保持统一口径。
3. **复用 `openSession` 而非复制导航逻辑**：卡片直接继承 #20576 侧栏会话窗路由、
   窄屏覆盖层语义与工作树恢复流程，不维护平行路径。
4. **Managed-only 诚实回退**：禁用切换并强制显示托管列表，避免空屏，同时保留用户
   的本地视图偏好以待后续恢复。

## 风险与缓解

- **卡片视图下的隐藏失效控件**：卡片视图期间列表状态筛选、模型/渠道筛选与按父子
  分组直接从 DOM 移除，其残留状态不再过滤卡片或 Managed 舰队分区；总览搜索与刷新
  保持对嵌入网格有效并共用重载。
- **侧栏会话导航序列陈旧**：卡片视图按网格实际渲染顺序使用签名去重上报的卡片计算侧栏
  导航行（含谱系/聚焦谱系簇与已结束子会话），并把监控网格视图状态提升到分栏重挂载之外，
  使隐藏状态筛选、视角标签、空闲开关与打开侧栏后的序列都与渲染卡片一致。
- **存储访问异常**：读写均包在 `try/catch` 中，读取失败默认列表，写入失败仍允许
  本次会话内切换。
- **测试文件体积门**：新用例落在聚焦的兄弟套件与共享夹具中
  （`overview-monitor-view.test.tsx`、`overview-monitor-view.managed.test.tsx`、
  `overview-monitor-view.harness.tsx`、`overview-view-mode.test.ts`、
  `use-overview-monitor-actions.test.tsx`，以及 `overview-side-session.test.tsx`
  的有界追加）；`LiveMonitorGrid.test.tsx` 保持在 1000 行以内，未向既有
  `SessionOverviewPanel.test.tsx` 追加用例。
- **生产文件体积告警**：监控视图逻辑外提到 `OverviewMonitorCards`、
  `OverviewViewSwitch`、`useOverviewMonitorActions` 与 `overview-view-mode`，避免
  继续向 `SessionOverviewPanel` 堆叠派生逻辑。

## 验证计划与验收标准

1. **单元与组件 DOM 测试（Node 22）**：
   - `WebShellSidebar` 默认主导航不再包含 `liveMonitor`，单栏/rail 布局与中文界面
     均不再渲染实时监控入口。
   - 会话总览默认列表并带工具栏紧凑切换，可切到监控卡片、持久化并在重新挂载后恢复，
     且 `localStorage` 抛错时安全退化。
   - 切卡片复用已加载的本地、跨工作区与独立会话，重载/独立会话分页调用次数不变，
     `subscribeEvents` 零调用；总览搜索与工作区排除（含独立会话所用的
     Conversations / 无工作区选项）以与计数、标签、侧栏导航一致的谓词过滤卡片。
   - 卡片视图期间隐藏的列表筛选（状态、模型/渠道）不再过滤监控卡片或 Managed 舰队
     分区，本地分区头部计数使用搜索后的卡片数，且模型/渠道控件从 DOM 移除。
   - 分栏勾选与谱系父级解析在总览搜索隐藏卡片后仍使用未过滤目录；筛选后无结果显示
     空态而非骨架屏/空白网格，加载中或未就绪工作区不显示失败横幅。
   - 卡片模式侧栏上/下一项按渲染顺序跟随网格实际卡片：忽略隐藏列表状态筛选，非谱系
     视图跳过默认隐藏的空闲卡片，打开空闲开关后扩展序列，谱系视图包含渲染出的已结束
     子会话与聚焦簇，打开侧栏后保持监控网格视图状态；停止 hook 在 `canCancelCard`
     竞态下拒绝且不调用取消/重载。
   - 宽屏点击卡片以分栏模式打开 #20576 右侧会话窗且不触发整页跳转；窄屏进入覆盖层；
     已移除工作树调用恢复流程。
   - 卡片停止调用工作区取消或当前会话 `actions.cancel` 并刷新数据；SplitView 选择
     将最多 6 个 id 交给 `onOpenSplit`。
   - Managed-only 禁用切换并在控制行显示可见译文提示，正常显示托管列表；离开后恢复
     持久化卡片视图。
   - `zh-CN` 文案与卡片渲染正常，切换项保持 44px 级触屏热区，卡片视图 390px 工具栏
     保持两行。
   - `i18n.test.ts`、`monitor-messages.test.ts`、`overview-i18n.test.ts`、
     `AppLiveMonitorPanel.test.tsx` 与 live-state 判定测试通过。
2. **构建、类型检查与仓库门禁**：
   - `web-shell` 构建与 typecheck、`web-templates` 构建（文档导出渲染器体积门）、
     Prettier、lint、`scripts/tests/ts-file-size-ratchet.test.js` 以及 diff 级
     生产/测试文件体积检查。
3. **真实浏览器验证**：
   - 在桌面与 390px 手机宽度下对生产预览包做改前/改后对照：侧栏不再有冗余实时监控
     入口；总览顶部紧凑切换控件；卡片监控墙；点击卡片联动右侧分栏会话窗。

# Web Shell 会话总览移动端适配——第二批（S5–S8）

[English](2026-12-17-web-shell-overview-mobile-batch2.md) | [简体中文](2026-12-17-web-shell-overview-mobile-batch2.zh-CN.md)

状态：已实现，2026-12-17。

## 1. 基线与剩余缺口

第一批（S1–S4）已把窄屏总览表格换成紧凑纵向列表与行操作抽屉，把移动工具栏压缩为两排并统一进底部筛选面板，使平铺模式排序与队列导航一致、处理后的会话离开筛选时按锚点续接，并精简了覆盖层顶栏与按身份返回定位。

第二批处理 iPhone 评审中的下一优先级缺口：

- 没有统一的“需要我处理”视图：审批、提问、报错与 PR 需干预分散在状态筛选中，没有去重计数与原因拆分。
- 移动端每行常驻选择框，底部批量按钮换行占高；批量切换模型在列表上方，其它批量动作在页脚，入口分散。
- 父子分组行的展开控件过小，聚合徽标会折成多行，“选择整组”还被模型切换开关门控。
- live 状态更新可能在手指或滚动期间重排行，切回前台或 BFCache 恢复缺少面板级刷新路径，旧数据提示也未覆盖。

当前基线没有 Stack 分组模型（Stack 分组在独立本地分支）；本批只适配现有父子分组，不伪造 Stack 字段或选项。

## 2. 目标与非目标

### 目标

- 新增仅移动端的统一待处理摘要条，按原因给出去重计数、支持按原因筛选，并与具体状态筛选互斥。
- 用显式选择模式替换常驻选择框：紧凑选择栏 + 单个 sticky 底部批量栏，整合停止、模型切换与次级批量动作。
- 适配父子分组移动端呈现：44×44px 展开目标、单行横滑聚合信号条、无条件的“选择整组”入口。
- 触摸/滚动交互期间保持移动列表顺序稳定且内容实时更新；在现有可见性唤醒之外补足 BFCache/online/长隐藏恢复刷新与非阻断陈旧数据提示。
- 保持桌面端（`>= 768px`）行为、既有 daemon API 与五种语言一致。

### 非目标

- 修改 daemon API、会话数据模型，或在当前基线无可靠字段时编造重试耗尽/Watch and Fix 看守状态。
- Stack 分组 UI 或合入独立 Stack 分支。
- S9 分页/加载更多/长列表虚拟化。
- 真实 iPhone Safari/PWA 原生行为验证（动态工具栏、原生键盘）。

## 3. 设计

### 3.1 S5：统一待处理视图

- 纯逻辑模块 `overview/overview-triage.ts` 定义按优先级排列的 `OverviewTriageReason = 'question' | 'approval' | 'error' | 'prAttention'`（`OVERVIEW_TRIAGE_REASON_ORDER`）。每个会话最多归入一类：`askUserQuestion` → `question`，`needsApproval` → `approval`，`error` → `error`，`hasPrNeedsAction` → `prAttention`；正常 running、background、idle 与仅 merged pending cleanup 的会话被排除。
- `deriveOverviewTriage(cards)` 返回 `total`（唯一待处理会话数）、各原因 `counts` 与 `items`；`matchesOverviewTriage` 与 `sortCardsForTriage`（稳定、不修改入参）驱动筛选与默认排序。待处理模式激活且用户未选时间排序时，可处理行按原因优先级排序；显式选择最新/最旧排序时仍尊重时间排序。
- `OverviewTriageSummary` 在移动端（`<768px`、本地 provider 视图）列表上方渲染单行横向可滑摘要条，仅在 `total > 0` 或已有待处理筛选激活时显示，无待办时不占纵向空间。按钮最小 44×44px、`touch-action: manipulation`，字号经 `--web-shell-font-scale` 缩放且 ≥12px。
- “待处理 N”胶囊切换全部可处理会话；原因胶囊仅显示非零计数并切换对应原因，但当前激活的原因在计数归零后仍保留显示以便取消。进入待处理模式会把 `statusFilter` 设为 `all`；更改任意状态筛选会清空 `triageFilter`，视口恢复桌面宽度或离开本地 Sessions 视图时同样清空。移动端筛选面板把 `triageFilter` 计入活动筛选徽标、在重置时清空它并展示实时筛选结果数。`triageFilter` 纳入用户驱动筛选重置（分页、详情、选择），且 `filteredCards` 流入显示行与侧边会话队列导航，处理后的会话自然离开待处理队列。

### 3.2 S6：显式选择模式与紧凑批量栏

- 移动端行默认不渲染复选框。`OverviewMobileToolbar` 新增 44×44px 选择模式按钮；进入选择模式会清空旧选择；离开移动布局或取消会清空选择并退出模式。若变为移动端视口时已有选中项（例如从桌面缩窄），面板会携带这些选中项进入选择模式，缩回桌面后仍保留这些选中项。
- 选择模式下工具栏槽位被 `OverviewMobileSelectionBar` 替换（不叠高）：取消按钮、已选计数、已选会话不在 `displayRows` 中时的折叠隐藏提示（如“含 1 个折叠项”）、以及作用于 `filteredCards` 的全选/取消全选。行显示复选框，点击整行/标题切换选中且不打开会话，隐藏行操作 `⋯`，分组展开按钮仍只展开/折叠。
- `OverviewMobileBatchBar` 为带底部安全区留白的 sticky 底栏，提供停止（沿用既有可取消资格与部分计数语义）、模型切换（复用 `OverviewModelControls` 的 `switchOnly` 节点，从列表上方移动到批量栏；桌面内联控件不变）、以及更多 `⋯` 打开的底部抽屉（释放资源、归档、删除、新标签打开、分屏打开，均沿用资格与 `batchBusy` 禁用）。
- 批量抽屉中会打开确认框的动作使用 pending action 交接：先关闭抽屉（关闭动画中降低 z-index 与 pointer-events）并在下一 tick 触发确认动作，避免关闭中的抽屉挡住对话框。移动端选择期间隐藏旧页脚（含分页与批量按钮）；退出选择后恢复。

### 3.3 S7：父子分组移动端适配

- 分组展开按钮通过 `size-11` 与 CSS 达到 44×44px 渲染盒，并以块级负 margin 尽量保持普通行密度，同时标题仍可独立点击。
- 移动端聚合徽标与信号行采用 `flex-wrap: nowrap` + 横向溢出滚动，使含多类聚合信号的组行不会折出多行；桌面 `OverviewGroupBadges` 渲染保持不变。
- “选择整组”不再依赖 `modelEnabled`，只要存在 `groupMembers` 就渲染，仍合并选择全部组员；移动端在未处于选择模式时点击它会直接携带该组进入选择模式。子会话缩进上限保持第 1/2 层 12px/20px。
- Stack 分组不在本基线范围；筛选面板的分组选项保持数组结构，便于后续追加 Stack 选项。

### 3.4 S8：移动列表顺序稳定、恢复刷新与陈旧提示

- `useStableMobileRowOrder`（`use-stable-mobile-row-order.ts`）与纯函数 `stabilizeRowOrder` 在用户触摸/指针按住列表或滚动可滚祖先期间冻结行身份顺序：保留仍存在的行并使用最新 row 对象（内容实时更新），新行追加末尾，消失行立即移除；最后一次交互后 `600ms` 解除冻结并应用最新顺序；分组展开/折叠会先解除冻结，使新插入的子行立即出现在父行下方；在已加载页边界展开分组会扩充 `loadedPages` 以覆盖其子行，超出已加载窗口的展开分组不会触发自动加载；卸载时清理监听与计时器。
- `useOverviewResumeRefresh` 在文档隐藏至少 `30s` 后恢复可见、BFCache `pageshow` 且 `persisted === true`、以及 `online` 时触发面板既有 `refresh()`（文档隐藏时的 `online` 会延迟到文档恢复可见后处理，因忙碌被拒绝的刷新不消耗节流窗口）；调用按 `15s` 节流，纯可见 visibilitychange 与首次挂载不触发，最新回调通过 ref 读取。既有 catalog store/live-state 可见性唤醒保持不动。
- 面板合并 `useScopedSessions()`、其他工作区 catalog 快照与保留的 standalone 会话的陈旧状态，在任一保留来源陈旧且无进行中请求/错误时（本地视图中 `stale && cards.length > 0 && !loading && !refreshing && !error`）显示紧凑 `role="status"` 提示（`data-web-shell-overview-stale-notice`），不与既有 `loadFailed` 提示堆叠，也不新增常驻更新时间计数。
- 为保持在仓库生产文件体积告警预算内，将 `OverviewDesktopToolbar`、`OverviewEmptyMessage` 与 `OverviewStaleNotice` 从 `SessionOverviewPanel.tsx` 抽出（DOM/行为不变），使其相对 `6da4f8700606` 的净增降到 +72 行（低于 +80 告警线；文件仍在 5,000 行硬上限之下）。

## 4. 约束与兼容性

- 窄屏行为仅由既有 `(max-width: 767px)` 视口断点与 `useIsLargeScreen` 驱动，不做设备/UA 嗅探。
- 桌面端（`>= 768px`）总览表格、工具栏、批量页脚、模型控件与父子分组 DOM 保持不变；jsdom 测试默认走桌面行为。
- React 18/19 兼容：仅复用既有 `ui/` 基元与 `useWebShellPortalRoot()` portal 容器。
- 所有新增文案集中在 `overview-messages.ts`，覆盖 EN、ZH、ZH_TW、RU、AR；繁体不含仅简体字形；非英语均不同于英语。
- 非输入字号经 `--web-shell-font-scale` 缩放且 ≥12px；移动搜索框与下拉框保持 16px 下限。Managed-host 产物保持零 daemon 运行时导入。

## 5. 验证

在集成分支上执行（Node 22.23.4）：

- 单测：`client/components/overview`、`SessionOverviewPanel.test.tsx`、`SessionOverviewPanel.resource-headroom.test.tsx` 与 `secondary-typography.test.ts` 共 22 个文件、350 条用例全部通过。
- 类型检查：`npm run typecheck --workspace=@qwen-code/web-shell` 通过（app、e2e、type-tests）。
- 格式与 Lint：所有改动/新增文件的 Prettier、Oxlint（0 warning/0 error）、ESLint 均通过。
- 构建：`npm run build --workspace=@qwen-code/web-shell` 通过。
- E2E：
  - Vite dev server：`web-shell.session-overview.mobile.spec.ts` mobile-chromium 8/8、mobile-webkit 8/8；`web-shell.session-overview.spec.ts` Chromium 桌面/窄屏 18/18（含 shadow portal 与 499px 窄屏路径）。
  - 生产预览（`vite preview`）：`web-shell.session-overview.mobile.spec.ts` mobile-chromium 8/8。
- WebKit 容器说明：此前缓存的 `hooks19964-wk:r6` 镜像已不存在且 registry 拉取超时；使用 `node:22-bookworm` 兜底，以 root 运行 `playwright install-deps webkit` 安装系统依赖后，用宿主机 uid 与既有 `/tmp/pw-webkit-bookworm` 的 `webkit-2311` 缓存运行用例。
- 已知边界：Linux Playwright WebKit 模拟报告 `maxTouchPoints: 0` 且无 `-webkit-touch-callout`；未验证真实 iPhone Safari/主屏幕 PWA 原生行为。

## 6. 验收标准

- 390px 下待处理摘要条单行显示唯一待处理总数与非零原因计数（不换行），可按原因筛选，与状态筛选互斥，无待办时隐藏。
- 移动端普通模式不显示复选框；选择模式替换工具栏，点击整行/标题切换选中且不打开会话，隐藏行操作，显示已选计数与折叠隐藏警告，支持全选/取消全选，并在取消/resize 时干净退出。
- 底部批量栏提供停止、模型切换（启用时）与更多（释放/归档/删除/新标签/分屏），沿用资格判断且确认交接可用；退出选择后旧页脚恢复。
- 父子分组展开按钮渲染盒至少 44×44px，聚合信号保持单行可横滑，“选择整组”在未启用模型切换时仍可用，子行缩进保持上限。
- 滚动/触摸期间 live 更新只改内容不重排行，交互后约 600ms 内恢复最新顺序；pageshow persisted/online 恢复经面板刷新，15s 内重复恢复事件被节流；保留的陈旧数据显示非阻断提示且不挤掉错误提示。
- 桌面表格、筛选、页脚与模型控件保持不变。

## 7. 后续工作

本批未包含：S9 分页/加载更多与长列表性能优化；Stack 分支合入后的 Stack 分组移动端适配；真实 iPhone Safari/PWA 验证；以及基础分支具备可靠数据源后的重试耗尽 / 排除 Watch and Fix 自动处理 PR 等更丰富待处理原因。

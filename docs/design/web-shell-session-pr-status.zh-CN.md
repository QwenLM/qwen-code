# Web Shell 会话内 PR 状态

[English](web-shell-session-pr-status.md) | [简体中文](web-shell-session-pr-status.zh-CN.md)

状态：已于 2026-12-12 通过 [PR #19800](https://github.com/QwenLM/qwen-code/pull/19800)（`4db8fe06ff3`）实现并合入 `main`；合并前评审跟进项（低于上限的溢出淘汰、standalone 状态拉取去重、core 权威阶梯漂移测试及回归见证）在 [PR #20103](https://github.com/QwenLM/qwen-code/pull/20103) 中实现。剩余平台验证边界（Linux WebKit 不等于真实 iOS，未测 macOS/Windows）记录在 `.qwen/e2e-tests/web-shell-session-pr-status.md`。

## 问题与现状

会话侧栏已经通过紧凑徽章和 hover/点击详情展示绑定的 PR。详情包含生命周期、合并与检查信号、评审状态、评论、远端更新和快照时间。然而，普通会话头部只渲染会话标题，没有使用 `currentSessionSummary.prs`。

因此，在窄屏触摸设备上进入会话后，PR 状态就被收进了侧栏抽屉。用户如果打开 daemon Web UI 判断 PR 是否需要处理，就必须离开当前会话并重新展开会话列表。daemon 已经持有快照时，把打开 GitHub 当作主要兜底并不可取。

所需数据和大部分展示已经存在：

- `DaemonSessionSummary.prs` 携带绑定及其 activity 快照。
- `derivePrAttention` 和 `describePrAttention` 提供共享状态语义。
- `SessionPrStateIcon`、`PrAttentionSignals` 和 `PrAttentionDetailList` 提供现有视觉语言。
- `SessionDetailsContent` 按最新在前列出全部可打开绑定，并同时支持 `popover` 与 `sheet` 变体。
- `SessionDetailsTooltip openOnClick` 提供可键盘操作的桌面 Popover。
- `SessionActionSheet` 已经以 `variant="sheet"` 嵌入 `SessionDetailsContent`，具备 `85dvh`、safe-area padding、纵向触摸滚动、明确关闭按钮、portal 层级和焦点恢复。

## 目标

1. 仅在会话侧栏不可见时（移动端/窄屏、桌面侧栏折叠、或无侧栏嵌入模式）在会话顶部展示 PR 入口；桌面左侧 Home 会话栏展开时不重复展示，避免冗余。
2. 移动端保持 100% 屏幕垂直利用率：将紧凑 PR 图标按钮收进现有顶栏右侧动作区（新增高度 `0 px`），点按弹出既有底部抽屉（`variant="sheet"`），且打开时保持 `scrollTop === 0`。
3. 不打开 GitHub 也能清晰判断：移动端单图标按钮通过 PR 生命周期图标 + 最高优先级语义色点一眼传递状态，桌面折叠侧栏后顶栏胶囊直读主结论，点开均可查看完整 PR 详情。
4. 让会话内 PR 状态与会话目录保持同步，避免进入会话或折叠侧栏时闪烁，也避免打开详情时附带重扫 200 条 legacy 目录。
5. 复用既有状态派生和详情，不建立第二套 PR 状态合同。

## 非目标

- 不做 rerun、approve、merge 或其他 GitHub 写操作。
- 不新增全局轮询，也不加快全局 PR-watch 周期。
- 本切片不重构 Change Overview，也不整合 PR 文件差异。
- 不在聊天消息、composer/status row、额外第二行顶栏或转录正文里增加 PR 信息流。
- 不改变绑定来源、绑定上限或「最新一条加溢出数量」的摘要约定。
- 不新增 daemon 或 SDK 响应字段。

## 方案

### 显示门控与头部布局

当且仅当用户处于活跃对话视图（`mainView === 'chat' && !isChatEmptyState`）、宿主在 `header.items` 中启用了 `'sessionPr'`（`DEFAULT_CHAT_HEADER_ITEMS` 与内置独立入口默认开启，独立入口的清单由经 `tsc` 穷尽校验的 `ALL_CHAT_HEADER_ITEMS` 记录生成）、当前会话有至少一个可打开 PR 绑定，且会话列表**不在屏上**时，`App.tsx` 才在内置顶栏渲染 `SessionPrHeaderStatus`。该判断由 `isSessionSidebarVisible` 统一负责：rail 布局下 Home 与 Channels 分区都保留带 PR 徽章的会话行（Channels 亦算在屏，与 `WebShellSidebar` 的 `statusSurfaceHidden` 注释一致），Live 不列项目会话、整页面板在 rail 下隐藏 Home 列；single 布局下只要展开 Home 列恒在屏。cockpit 视图、分屏视图、无可打开 PR 的会话、在 `header.items` 中省略 `'sessionPr'` 的宿主，以及会话列表已在屏的桌面会话，不在内置会话头部增加任何控件。自定义 `renderChatHeader` 宿主在同样的视图与绑定门控下、**无论会话列表是否在屏**，都能从 `ChatHeaderRenderInfo` 获取 `sessionPrs`（可打开的绑定）与 `onRefreshSessionPrs`——自定义头部整体替换了内置头部。两个字段都是可选且同时缺省：`undefined` 表示「无内容可展示」（`'sessionPr'` 未启用、无活跃对话会话，或无可打开绑定），绝不表示「绑定数为零」，宿主须按「缺省」而非空列表处理。`useHeaderPrSession` 在摘要变化时才解析该会话及其可打开列表，流式回答的逐 token 渲染不会重复推导。

- **桌面端侧栏折叠 / 无侧栏 / 切离 Home 时（`!compactShell`）**：`ChatContextHeader` 在现有单行标题旁通过 `secondaryContent` 渲染 PR 摘要胶囊（`#N`、可选 `+M`、生命周期/draft 图标、与移动端圆点共享优先级的主结论文字，以及 `PrAttentionSignals`）。
- **移动端 / 窄屏（`compactShell`）**：`App.tsx` 通过 `ChatContextHeader` 既有的 `renderLeadingAction` 槽位，在右侧动作区放入一枚 `30 × 30 px` 的紧凑 PR 图标按钮。`.chatHeaderRow` 与 `App.module.css` 保持完全不变，在 `390 px` 与 `320 px` 下严格维持原本的 `52 px` 单行顶栏高度（`0 px` 垂直空间损耗）与 3 层 DOM 祖先结构。在 `<= 420 px` 下，`ChatContextHeader` 收紧外层左右内边距（`4px 8px`）与动作按钮间距（`2px`），保留全部按钮 `30 × 30 px` 触摸热区的同时，保证 `320 px` 极窄屏下会话标题仍可读（`>= 30 px`）。

两端状态呈现共用同一优先级顺序（即 `SessionPrBadge.tsx` 中的共享 `PRIMARY_ATTENTION_PRIORITY`，头部、侧栏徽标与详情面板共用同一条链：`conflict` > `ci` > `changes_requested` > `unresolved_threads` > `behind` > `merge_blocked` > `ci_pending` > `review_required` > `ready_to_merge` > `approved` > `comment` > `remote`）：

- **移动端紧凑单图标按钮**：复用 `SessionPrStateIcon`（`15 × 15 px`，按 open/draft/merged/closed 着色），并在右上角叠加一枚 `6 × 6 px` 语义状态点，由上述优先级选出（`ci_pending` 带轻脉冲；`review_required`/`behind`/`merge_blocked` 为静态灰点；终态或无待办时不显示圆点）。完整的本地化 PR 编号、数量、生命周期和去重 attention 标签保留在 `aria-label` 与 `title` 上。
- **桌面折叠态摘要胶囊**：显示 `#N`（额外绑定显示 `+M`）、生命周期/draft 图标、由完全相同的优先级选出的主结论文字（或生命周期回退标签）与 `PrAttentionSignals`。
- 仅剩终态 PR（`merged` 或 `closed` 且无开放 attention 项）时在两端均降低视觉权重，同时仍可点开查看历史详情。
- 两端按钮均不挂侧栏专用的 `data-web-shell-pr-badge` 标记，也不因摘要或详情打开就确认评论或远端更新；既有 acknowledgement 仍只在实际打开外部 PR 后发生。

该控件是打开详情的按钮，不是把既有外链徽章再包进另一个交互控件。

### 自适应详情展示

- **桌面端（`!compactShell`，侧栏折叠/不可见时）**使用 `SessionDetailsTooltip`（`openOnClick`、`side="bottom"`），以 Popover 变体渲染 `SessionDetailsContent`。
- **移动端（`compactShell`）**使用 `SessionActionSheet`（`showDetails`、空动作列表、通过 callback ref 指向当前已连接按钮的 `returnFocusEl`）。它以 `variant="sheet"` 渲染 `SessionDetailsContent`，天然继承移动端决策增强，打开时保持 `scrollTop === 0`，并保留 `85dvh`、safe-area padding、`touch-action: pan-y`、下滑关闭与明确关闭按钮。

跨越 `compactShell` 断点或重新展开桌面侧栏时会关闭旧弹层，绝不同时出现 Popover 和 Sheet，也不会在往返缩放后复活已关闭弹层。抽屉挂载在 compact 分支之外、由 `open={compact && detailsOpen}` 驱动，使在同一组件实例上切换 `compact` prop 的调用方能走真实的 open→false 关闭过渡（vaul 随后把焦点还给仍连接的触发按钮）；在 `App.tsx` 中桌面与移动端触发器分属不同的顶栏槽位（`secondaryContent` 与 `renderLeadingAction`），跨断点与切换会话、绑定消失一样会卸载旧实例，由 `presentationOpenRef` 卸载清理把焦点交给仍连接的顶栏控件（同时覆盖移动抽屉与桌面 Popover）。

### 目录同步与轻量刷新

守护进程按 PR 编号和规范化 URL 匹配目录中的绑定。只要任一列表中有多个仓库使用同一编号，各个 PR 就分别保留自己的状态、活动和关联议题。发生一对一改绑时，工作区目录沿用持久化 URL，独立会话详情沿用内存中的 URL。目录的 sidecar 达到上限后，仍不追加仅存在于内存的绑定。

`SessionCatalogStore` 提供同步缓存读取（`peekSessionSummary`，**提交序号优先**排序：保留页即使最近一次刷新失败或被在途刷新标为 `stale` 仍是 last-known-good，健康态与 `updatedAt` 只在同序号内兜底决胜）与工作区页提交订阅（`subscribeWorkspacePages`，排除 `applyLiveState` 心跳，其节奏由可配置的 `SESSION_LIVE_STATE_POLL_MS` 决定——默认 5 秒、下限 1 秒，与 daemon 在 `/capabilities` 上公布的默认值/下限一致），不额外调度网络请求。`useSessionPrHeaderSync` 统一协调三件事：

1. **首帧同步预读（workspace 会话）**：切换逻辑会话时，在与标题预读相同的 layout pass 里从目录缓存预填 `currentSessionSummary`，让移动端按钮和刚折叠的桌面侧栏零延迟呈现 PR 状态。
2. **后台目录实时同步（workspace 会话）**：订阅工作区目录页提交，用户停留在会话内时，后台 PR watch 刷新结果会自动反映到顶部入口。目录合并在 `next.prs` 缺省（sidecar 不可读/绑定未知）时保留 `prev.prs`，在显式 `prs: []` 时权威解绑清空，同时保留 `worktree`、`branch` 和 `displayName` 回退值。standalone 会话没有工作区目录，直接通过 `getStandaloneSession(sid)` 拉取与刷新。
3. **打开详情轻量单会话刷新（无倒退）**：打开详情时仅在共享的请求代际、逻辑会话键和 owner 守卫下调用 `sessionStatus(sid)`（standalone 会话调用 `getStandaloneSession(sid)` 并权威替换非 `undefined` 的 `prs`），绝不再触发 200 条 legacy 目录重扫。workspace 状态合并按 `(number, canonicalUrl)` 复合键匹配——来自不同仓库的同号绑定互不冲突、不重复也不丢失——同时在两侧该编号都只有单条记录时保留同号跨仓库 rebind 规则。未见过的 `/status` 绑定完全按 daemon 自身 `mergeSummaryPrs` 的口径、以权威列表长度门控——达到 10 条上限时不再重新采纳，因为服务端按来源权威淘汰（`capSessionPrListByAuthority`），上限处未见过的 `/status` 条目与已被服务端淘汰的条目在线上不可区分；绑定路由会失效目录缓存，由权威页送达新编号。低于上限时未见过条目确为新绑定并追加；当并集超过 10 条时，溢出淘汰先淘汰 `/status` 已不再携带的条目，再按来源权威从低到高（`review` < 缺省 < `create` < `worktree`，与 `capSessionPrListByAuthority` 一致），最后按最旧位置淘汰——绝不按位置截掉仍被保留或会话自建的绑定。状态合并采信 `/status` 清空的 `worktree`/`branch`、将 `observedAt` 与 `commentsObservedAt` 分开合并，并把 `latestComment`、`unresolvedReviewThreads`、`unresolvedReviewThreadsTruncated` 与较新的 `commentsObservedAt` 一起移植（daemon 仅在同时取得有效线程数观测时才推进该时间戳）、`merged` 在双向均不可逆（`open` 与 `closed` 都不能覆盖 `merged`，而 `merged` 响应始终胜出）、当 `prev` 携带有效 `observedAt` 且 `/status` 严格更旧或不含观测戳时保留 `prev.state`（防止绑定态冻结的 `closed` 活条目覆盖更新的目录 `open`），且仅当双侧均有有效 `observedAt` 且新值严格更新时才允许重新打开 `closed`。刷新失败保留最后一份有效快照，先前会话的迟到响应会被丢弃。

## 涉及文件

- `packages/web-shell/client/session-catalog/session-catalog-store.ts` 及其测试：新增按提交序号排序的 `peekSessionSummary` 和 `subscribeWorkspacePages`。
- `packages/web-shell/client/hooks/use-session-pr-header-sync.ts` 及其测试：实现 workspace 目录预读、后台订阅、无倒退状态合并、standalone 刷新与轻量单会话刷新。同时承载 `restoreSessionStatusSummary`——`App.tsx` 的状态 effect 调用它完成会话载入时的恢复，使请求代际、逻辑会话键与 owner 守卫与它们保护的合并规则同处一个模块。
- `packages/web-shell/client/customization.tsx`、`packages/web-shell/client/main.tsx` 与 `packages/web-shell/client/App.tsx`：在 `WebShellChatHeaderItem` 与 `ChatHeaderRenderInfo` 中纳入 `'sessionPr'`，接入 `useSessionPrHeaderSync`，按 `mainView === 'chat'`、`'sessionPr'` 与侧栏可见性门控内置顶栏 PR 展示，桌面折叠态走 `secondaryContent`，移动端走 `renderLeadingAction`（`App.module.css` 零改动）。
- `packages/web-shell/client/components/ChatContextHeader.tsx` 及其 CSS/测试：支持宽布局标题旁的 `secondaryContent` 且不裁切焦点环，并在窄屏（`<= 420 px`）收紧水平内边距与按钮间距以保证 `320 px` 标题可读。
- `packages/web-shell/client/components/SessionPrBadge.tsx`：向共享 `PRIMARY_ATTENTION_PRIORITY` 链末尾追加 `'comment'` 与 `'remote'`，使顶栏与侧栏徽标共用同一张优先级表，同时不改变更高优先级信号的相对顺序。
- `packages/web-shell/client/components/SessionPrHeaderStatus.tsx` 及其 CSS/测试：实现移动端单图标按钮与优先级状态点、桌面折叠态共享优先级摘要胶囊（含与 `.parentBreadcrumb` 对齐的粗指针尺寸抬升）、终态降噪样式、桌面 Popover 与紧凑底部 Sheet。同时导出 `isSessionSidebarVisible` / `isHeaderPrEligible` 可见性谓词与 `useHeaderPrSession`，使每个门控子句与记忆化边界都可直接测试。
- `packages/web-shell/client/e2e/web-shell.session-pr-status.spec.ts`、`.mobile.spec.ts` 及 `mockDaemon.ts`：覆盖桌面侧栏展开/折叠门控及 Chromium/WebKit 真实触摸链路。

现有 PR 派生（`prAttention.ts`）、`SessionDetailsContent`、`SessionActionSheet` 与 daemon/SDK 实现只做复用，不改变既有行为。

## 约束与风险

- 在 `320 px` 与 `390 px` 下，单行顶栏（汉堡菜单、workspace 图标、可读标题、紧凑 PR 动作按钮及兄弟按钮）必须保持单行垂直居中对齐（`<= 56 px`，与无 PR 会话高度一致）且无横向溢出。
- 桌面左侧 Home 侧栏展开时，顶栏不得重复渲染 PR 胶囊；折叠侧栏后应立即出现，重新展开后立即消失并关闭已打开的 Popover。
- 打开详情不得触发额外的 200 条 legacy 目录扫描。
- 会话目录列表行对合法的空 sidecar 下发 `prs: []`（权威清空，与上文第 2 条一致），仅在 sidecar 缺失或不可读时省略 `prs`（目录行不发出 `prsUnreadable`，该标记仅由单会话 `GET /session/:id/status` 在 sidecar 损坏且无 live 绑定时设置），因此在目录页上无法区分的只有「sidecar 缺失」与「sidecar 不可读」。当 live bridge entry 仍冻结在绑定时刻时，其 `/status` 响应（及合并了 live 条目的目录行）会在 sidecar 被清空后继续提供这些绑定；待 live entry 自身观测到解绑后顶栏才会清空。
- 多 PR 触发器只反映**主绑定**，其选取与其它所有摘要界面共用 `orderSessionPrsForDisplay` 规则（活跃绑定优先于终态绑定，组内最新在前），因此最新绑定已合并时不会遮住仍需处理的旧 PR。详情列出全部绑定，不得把主绑定的状态暗示为聚合状态。
- 过期、部分、待完成（pending CI）或合并阻塞 activity 继续保持保守语义，绝不误报绿色可合并结论或圆点。
- 桌面 Chromium 的窄视口测试不是 iOS 触摸证据；验收必须运行 `mobile-webkit` 并目检 WebKit 截图。

## 验证与验收标准

1. 桌面左侧 Home 侧栏展开时不渲染顶栏 PR 胶囊；折叠侧栏后立即显示 PR 摘要胶囊，重新展开后再次隐藏。宿主在 `header.items` 中省略 `'sessionPr'` 时不显示该入口，自定义 `renderChatHeader` 在启用 `'sessionPr'` 时可获得 `sessionPrs` 与 `onRefreshSessionPrs`。
2. 移动端（`390 px` 与 `320 px`）有绑定 PR 时，在现有动作行内渲染 `30 × 30 px` PR 图标 + 优先级语义状态点，新增顶栏高度 `0 px`、`320 px` 标题可读（`>= 30 px`）且零横向溢出。
3. 移动端点击 PR 按钮打开底部抽屉（`variant="sheet"`），打开时 `scrollTop === 0`、按最新在前列出全部可打开绑定、带明确关闭按钮并在关闭后恢复焦点；桌面折叠态点击胶囊打开详情 Popover，并与移动端圆点共用主结论优先级。
4. 跨越紧凑/宽屏断点或重新展开桌面侧栏时，旧弹层干净关闭，绝不同时存在两个弹层或往返复活已关闭弹层。
5. 打开详情执行轻量单会话状态刷新，不重扫 200 条 legacy 目录；刷新失败保留有效快照，过期 `/status` 载荷不会倒退覆盖较新的目录快照（含无 activity 的 `merged`、同号跨仓改绑及 10 条上限），会话 A 的迟到响应不得覆盖会话 B。
6. 无可打开 PR 的会话不渲染 PR 按钮，且在移动端与有 PR 会话保持完全一致的单行顶栏高度与对齐。
7. 后台 workspace 目录更新会自动同步到当前打开的会话，无需切换会话；standalone 会话在点开详情时通过 `getStandaloneSession` 刷新。
8. 聚焦单测、既有 App 测试、`mobile-chromium` 与 `mobile-webkit` E2E、WebKit 截图目检、lint、格式、build、typecheck 和 bundle 全部通过。

## 待决问题

本切片没有。按需触发 daemon 侧单 PR GitHub 刷新与底部抽屉专用主结论卡片留待独立后续工作承接，可直接复用同一 `SessionActionSheet` / `SessionDetailsContent` `variant="sheet"` 接口。

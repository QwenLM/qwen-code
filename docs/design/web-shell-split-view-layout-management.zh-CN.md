# Web Shell 分屏视图切片 2：网格布局、拖拽调宽/重排、分屏内新建窗格、侧栏联动与链接分享

语言：[English](./web-shell-split-view-layout-management.md) | 简体中文

状态：已实现
日期：2026-12-10
相关文档：[侧栏会话分屏视图](./sidebar-session-split-view.zh-CN.md)

## 1. 背景与目标

当前 Web Shell 分屏视图仅将所有已打开窗格放在单行均分横向 flex 容器中（`display: flex; overflow-x: auto; min-width: 340px`）。在 2 个窗格时可用，但在 3–6 个并行会话的多 Agent 工作流下存在多处体验瓶颈：

1. **3–6 窗格必然横向溢出**：单行并排迫使用户左右滚动，浪费桌面端的纵向屏幕空间。
2. **列宽固定均分**：用户无法拉宽正在编码的主窗格、同时收窄监控型窗格。
3. **窗格顺序不可调整**：窗格锁定在添加顺序上，想把两个会话并排对比只能关闭后重加。
4. **分屏内无法直接新建会话**：想在分屏中开新并行任务必须先退出分屏。
5. **侧栏联动较弱**：侧栏仅在二级溢出菜单里置灰「添加到分屏」，用户无法一眼看出哪些会话已在右侧分屏中，也缺少一键联动操作。
6. **工具栏缺少分屏链接分享**：虽然已有 `buildSplitUrl` 支持 `?split=...`，但分屏内没有直接复制安全分享链接或在新标签页打开当前分屏的入口。

## 2. 范围与明确非目标

### 本切片范围（切片 2）

1. **Columns / Grid 网格布局切换**与按标签页 `sessionStorage` 记忆（默认保持 `columns` 向后兼容；`grid` 下 3–4 窗格自动 2×2、5–6 窗格自动 3×2；最大化单窗格时仍占满整个视口）。
2. **Columns 模式可拖拽垂直分割线**（未最大化时）：具备 `role="separator"`、键盘微调（`ArrowLeft`/`ArrowRight`、`Home`/`End` 跳至该对最窄/最宽、`Enter`/双击恢复均分）、RTL 方向适配、多指 `pointerId` 隔离，遵守窗格最小宽度下限且不产生 NaN、比例塌缩或死锁。
3. **窗格顺序重排**：同时支持独立的标题栏拖拽抓手（不干扰标题 hover tooltip、文本选择与头部按钮）以及键盘友好的前移/后移控制；受控与非受控模式统一通过 `onPanesChange` 同步并持久化，且依托稳定 `key` 不重新挂载 `DaemonSessionProvider`。
4. **分屏内直接「新建会话窗格」**：单工作区一键创建并追加；多工作区允许选定受信任工作区创建并追加；新建窗格的 `DaemonSessionProvider` 复用创建时的 `clientId` 避免冗余附着泄漏或冷重启，并在卸载/满额竞态下通过 `detachSession` 立即回滚。
5. **侧栏分屏视觉标记与快捷联动**：分屏打开时对已在分屏中的侧栏会话行展示紧凑窗格序号角标（`1`..`6`，点击直接聚焦右侧对应窗格，不破坏点击行进入单聊的既有语义），对未在分屏中且未满额的会话行提供一键加入分屏的快捷操作。
6. **分屏链接分享 / 在新标签页打开分屏**：复制分享链接**绝不**包含 daemon bearer token；新标签页打开沿用 `SessionOverviewPanel` 既有的受控安全方式（`buildSplitUrl(..., getDaemonToken())` + `noopener,noreferrer`）。

### 明确非目标

- **切片 1 负责项**（不改动）：`LocalControlQrButton` 位置、`handleSplitExit` 返回目标、`Cmd/Ctrl+\` 快捷键切换、最大化 Tab Strip、选择器搜索。
- **切片 3 负责项**（不改动）：SSE 传输层与外层 `DaemonSessionProvider` 连接生命周期。
- **可选增强第 7 项——宽屏/最大化态右侧 Artifact 面板停靠（审慎取舍，延后独立切片）**：
  - `packages/web-shell/client/App.tsx`（31,376 → 31,406 行；净增 +30，刚好达到硬上限）与 `packages/web-shell/client/components/artifacts/ArtifactPanel.tsx`（5,498 行，未变，零余量）均受 `scripts/ts-file-size-ratchet.mjs` 严格约束。
  - 既有测试（`AppRuntimeAndPanels.test.tsx`）明确断言分屏态下打开的右面板以浮层抽屉 portal 形式渲染。
  - 在多窗格场景下正确停靠共享右侧面板，需要在 `ArtifactPanel` 内增加源会话归属标识，并先拆分降低 `ArtifactPanel.tsx` 行数。保持分屏下右面板沿用浮层抽屉，可将 `App.tsx` 改动压到最小、避免触及行数棘轮并减少与并行切片的合并冲突；停靠增强留待 `ArtifactPanel.tsx` 模块化之后以独立切片落地。

## 3. 架构与模块划分

为了最大限度减少与并行切片 1 在 `SplitView.tsx`、`App.tsx`、`WebShellSidebar.tsx` 中的合并冲突，同时守住 TypeScript 文件行数棘轮（`WebShellSidebar.tsx`：11,253 → 11,283 行，净增 +30，刚好达到上限且无剩余余量），新增逻辑全部下沉至独立、高内聚模块：

| 模块                                                                                     | 职责                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/web-shell/client/utils/splitUrl.ts`                                            | 扩展 `SplitLayoutMode`（`'columns' \| 'grid'`）、无 token 分享链接构造器 `buildShareableSplitUrl()` 与 `sessionStorage` 持久化读写 `loadSplitLayoutMode()` / `saveSplitLayoutMode()`（key `qwen-webshell-split-layout-mode`）。 |
| `packages/web-shell/client/hooks/useSplitLayout.ts`                                      | 纯布局/权重/重排计算（`resolveEffectiveLayoutMode`、`resolveGridColumns`、`reconcilePaneWeights`、`resizeAdjacentPanes`、`resizePairToExtreme`、`resetPaneWeights`、`reorderPaneIds`）与 `useSplitLayout` hook。                |
| `packages/web-shell/client/hooks/useSidebarSplitCoordination.ts`                         | 侧栏 split 协调：只订阅额外 pending intent 数、按实时 pane cwd 身份校验 pending focus、构建触摸 split 操作／菜单项并生成行内徽标／快捷添加；保持 `WebShellSidebar.tsx` 在体积棘轮预算内。                                       |
| `packages/web-shell/client/hooks/useSplitViewBridge.ts`                                  | App↔SplitView 控制桥：向宿主回报窗格列表（`onPanesChange`、`onPendingPanesChange`），以及侧栏角标发起的 `{ sessionId, nonce }` 命令式聚焦请求（仅在分屏已挂载时提供）。抽出该模块使 `App.tsx` 保持在行数棘轮上限内。           |
| `packages/web-shell/client/components/SplitViewDivider.tsx` + `.module.css`              | 无障碍垂直调宽分割线（`role="separator"`、`pointerId` 隔离拖拽 + window 兜底、键盘 `ArrowLeft`/`ArrowRight`/`Home`/`End`/`Enter`、`aria-keyshortcuts`/`aria-describedby`、RTL 适配、双击恢复均分）。                            |
| `packages/web-shell/client/components/SplitNewSessionControl.tsx` + `.module.css`        | 工具栏「新建会话」控件：≤1 个受信任工作区直接点击创建，≥2 个受信任工作区采用共享 Radix `DropdownMenu`（完整方向键/Home/End/Escape 与焦点归还），含忙碌态与过载保护。                                                            |
| `packages/web-shell/client/components/SplitShareControls.tsx` + `.module.css`            | 复制分屏分享链接（无 token，含 2 秒视觉与 `aria-live` 反馈）及在新标签页打开当前分屏。                                                                                                                                          |
| `packages/web-shell/client/components/SplitPaneOrderControls.tsx` + `.module.css`        | 放在 `ChatPane` 头部的紧凑拖拽抓手（含 `aria-keyshortcuts` 与 `aria-describedby` 键盘方向键重排）与前移/后移按钮。                                                                                                              |
| `packages/web-shell/client/components/sidebar/SidebarSplitIndicator.tsx` + `.module.css` | 侧栏会话行内的紧凑 `1..6` 窗格序号角标（粗指针下扩至 ≥24×24）、一键添加到分屏按钮（受 `!busy` 门控）及桌面/触摸共享分屏菜单辅助（含触摸操作表「聚焦窗格 N」）。                                                                 |
| `packages/web-shell/client/components/split-view-messages.ts` + `.transcript-stub.ts`    | 交互专属的 5 语言 Split View 文案模块，在 `vite.lib.config.ts` 的 transcript 构建中替换为空 stub，保证导出 HTML 渲染器不超过字节上限。                                                                                          |

### 3.1 网格布局语义

- 默认模式为 `'columns'`，完全向后兼容。
- 当 `paneIds.length >= 3 && maximizedPaneId === null` 时，工具栏显示 Columns / Grid 布局切换控件。
- 实际生效布局规则：
  - 当 `maximizedPaneId !== null`：最大化单窗格占满整个视口（`flex: 1; min-height: 0; min-width: 0`），其余窗格通过 CSS 隐藏（`display: none`）但保持挂载以维持 SSE 流与输入草稿。
  - 当 `layoutMode === 'grid'` 且 `paneIds.length >= 3`：采用 CSS Grid，3–4 窗格为 `repeat(2, minmax(0, 1fr))`，5–6 窗格为 `repeat(3, minmax(0, 1fr))`，`grid-auto-rows: minmax(0, 1fr)`，`overflow: hidden`。每个格子设 `min-height: 0; min-width: 0`，确保转录区独立滚动且不挤压底部输入框。
  - 当 `paneIds.length < 3` 且用户此前选过 `'grid'`：偏好仍保留在状态和 `sessionStorage` 中，视觉上等价为 1–2 列，一旦加回第 3 个窗格即自动恢复网格布局。

### 3.2 列宽拖拽计算与边界条件

- 在未最大化的 `columns` 模式下，每对相邻窗格 `paneIds[i]` 与 `paneIds[i + 1]` 之间渲染一个 `SplitViewDivider`。
- 每个窗格使用 `flex: <weight> 1 0%` 并设 `min-width: 300px`（最大化时 `min-width: 0`）。
- `reconcilePaneWeights`：
  - 移除已关闭窗格的权重，新加入窗格赋默认权重 `1`，将异常非有限或 `<= 0` 的值清洗为 `1`，并按平均值 `1`（总和等于 `paneIds.length`）平滑归一化，保持已有窗格之间的相对比例不变。
- `resizeAdjacentPanes`：
  - 仅在 `paneIds[leftIndex]` 与 `paneIds[leftIndex + 1]` 之间重新分配权重，保持二者权重之和不变（非相邻窗格宽度不发生跳动）。
  - 计算 `effectiveWidth = max(1, containerWidth - dividerCount * DIVIDER_WIDTH_PX)` 与 `minBound = max(MIN_WEIGHT_FLOOR, (MIN_PANE_WIDTH_PX / effectiveWidth) * totalWeight)`；当 `!(minBound < pairSum / 2)`（视口窄到无法同时满足双边最小宽）时直接保留现有权重，避免微拖将用户已调比例瞬间拉回 50/50。
  - 将 `nextLeft` 钳制在 `[minBound, pairSum - minBound]` 内，杜绝 0、负数、NaN 或极窄容器下的拖拽死锁。
- 聚焦分割线上按 `Home` / `End` 通过 `resizePairToExtreme` 将该对主（左）窗格推至合法最窄/最宽；双击或按 `Enter` 调用 `resetWeights()` 恢复全部均分。

### 3.3 不重新挂载的窗格重排

- `ChatPane` 新增可选重排属性（`paneOrderIndex`、`paneOrderCount`、`onMovePane`、`onPaneDragStart`、`onPaneDragEnd`），仅在 `paneIds.length > 1 && !isMaximized` 时生效。
- 拖拽抓手是标题栏起始处的独立控件，不包裹标题文本（`SessionDetailsTooltip`）、工作区徽章或其他动作按钮，避免手势冲突。
- 拖拽载荷使用私有 MIME（`application/x-qwen-split-pane`）而非 `text/plain`，且 `onDrop` 对任意窗格拖放（含释放回源窗格）无条件调用 `event.preventDefault()`，防止 CodeMirror 等内部编辑器把原始 session id 插入草稿。
- 拖放落点绑定在 `SplitView` 的 `paneSlot` 容器上：`onDragOver` 标记 `data-pane-drop-target` 视觉提示，`onDrop` 触发 `reorderPane(fromIndex, toIndex)`。
- 因为每个 `paneSlot` 维持稳定的 React `key`（`${sessionId}:${resolvedOwnerCwd}`：owner cwd 优先取自已解析目录，其次固定 `workspaceCwd` prop，最后继承自当前工作区 cwd），调整 `paneIds` 顺序仅重排 DOM 节点，绝不卸载重挂 `DaemonSessionProvider`，完整保留实时 SSE 流、滚动位置与未发送草稿。晚到的主工作区目录或启用多工作区作用域的能力刷新，只要 owner 未变化就不会重挂窗格；只有发现不同的 owner 才切换 key 以纠正绑定。

### 3.4 分屏内新建会话窗格生命周期

1. 目标工作区解析：
   - 若 `SplitView` 传入固定 `workspaceCwd`，直接在该工作区创建。
   - 否则通过 `(connection.capabilities?.workspaces ?? []).filter((ws) => ws.kind !== 'live' && ws.trusted)` 收集受信任的普通工作区。
   - 受信任工作区 ≤ 1 个时，点击工具栏按钮立即创建（当服务端显式声明 `capabilities.workspaces` 且无可用受信任普通工作区时禁用新建）；≥ 2 个时展开菜单由用户选择目标受信任工作区。
2. Client ID 交接与竞态防护：
   - 调用 `workspace.client.createOrAttachSession` 前分配专属 `paneClientId = split-pane:${instanceId}:new:${seq}`。
   - 调用 `createOrAttachSession({ sessionScope: 'thread', workspaceCwd: targetCwd }, paneClientId)` 在指定工作区创建会话。
   - 若请求返回时组件已卸载、`paneIdsRef.current` 已满 `MAX_SPLIT_PANES` 或会话已存在，立即调用 `workspace.client.detachSession(created.sessionId, created.clientId ?? paneClientId)` 释放附着引用。
   - 正常创建时同步登记三处元数据：
     - `createdPaneClientIdsRef`：记录 `sessionId -> created.clientId ?? paneClientId`，让随后挂载的 `<DaemonSessionProvider>` 复用同一个 `clientId`（零冗余附着、零冷重启）。
     - `createdPaneWorkspacesRef`：记录 `created.workspaceCwd ?? targetCwd`，使 `workspaceCwdById` 首帧即命中目标工作区（避免多工作区二次挂载或 409）。
     - `pendingCreatedPaneIdsRef`：在目录刷新尚未包含该会话前豁免列表缺席裁剪（目录收录后自动清除豁免；若收到权威 `terminalArchivedIds` 仍照常裁剪）。
   - 通过受控/非受控统一路径追加至 `paneIds`（受控调 `onPanesChange`，非受控更新内部 state），退出最大化、聚焦新窗格，并异步刷新会话目录（`reload()` / `reloadOther()`）。
   - 创建失败时经 `onError` 上报（由 `App.tsx` 弹出 toast），不破坏任何现有窗格。

### 3.5 侧栏视觉标记与快捷联动

- `App.tsx` 调用 `useSplitViewBridge`，把 `sidebarProps` 展开到 `WebShellSidebar`（`onFocusSplitPane`，仅在 `mainView === 'split'` 时提供），把 `paneProps` 展开到 `SplitView`（单调递增的 `{ sessionId, nonce }` `focusPaneRequest` 与过载守卫）。同一 hook 也持有窗格列表回报回调，宿主自身不再保留分屏胶水代码。
- `WebShellSidebar` 在分屏态（`splitSessionIds !== undefined`）且未处于批量多选模式（`!selectionMode`）时，于工作区会话行内渲染 `<SidebarSplitIndicator>`：
  - 已在分屏中的会话（索引 `idx`）：显示紧凑序号角标（`idx + 1`，在 `@media (pointer: coarse)` 下扩至 ≥24×24，带 `data-web-shell-split-pane-index`）。点击角标阻止冒泡并调用 `onFocusSplitPane(session.sessionId)`，滚动并聚焦右侧对应窗格（若当前最大化了其他窗格则切到目标窗格）；在触摸端使用 `SessionActionSheet` 时同步提供「聚焦窗格 N」操作项，避免误触退出分屏；点击会话行其他区域保持进入单聊的既有行为。
  - 未在分屏中、含待落定创建 intent 在内的分屏容量未满（`splitSessionIds.length + pendingPaneCount < MAX_SPLIT_PANES`）、该行非 `busy` 状态且提供 `onAddSessionToSplitView` 的会话：展示 hover/focus 显现的一键「添加到分屏」图标按钮，点击阻止冒泡并直接调用 `onAddSessionToSplitView(session.sessionId)`。
- 实际呈现的窗格序号徽标或桌面快捷添加按钮都计入 `reserveActionsWidth`，使 meta 槽在静止时即保留悬停操作宽度，避免目标在指针悬停时移位。没有呈现分屏控件的行不会仅因分屏已打开就多留宽度。
  - 溢出菜单的「添加到分屏」项保留，但与分屏控件共用 `getSidebarSplitMenuState`，因此禁用状态、容量（含待落定 intent）、已在分屏、当前会话等禁用提示与快捷添加路径一致；触摸端 ActionSheet 中，已打开窗格的该项可与专用「聚焦窗格 N」项同时出现。
- 明确选择工作区后，仅针对这次有意的焦点移交抑制 Radix 默认的触发器焦点还原，使新建窗格可以获得焦点；Escape 或取消操作仍正常将焦点还给触发器。

### 3.6 分屏链接分享安全边界

- **复制分屏链接**：调用 `buildShareableSplitUrl(paneIds, window.location.href)`，该函数在复用 `buildSplitUrl` 且不传 token 的基础上显式清除 query 与 hash 中的任意 `token` 参数，保证写入剪贴板的分享 URL 绝不泄露 daemon bearer token（即使当前地址栏曾带 token）；斜杠路由 hash 按其路由后 query 单独清理，详见 §3.8。
- **在新标签页打开分屏**：沿用 `SessionOverviewPanel` 既有受控方式 `buildSplitUrl(paneIds, window.location.href, getDaemonToken())`，以 `window.open(url, '_blank', 'noopener,noreferrer')` 打开，仅将 token 放入本地新标签页的 URL fragment（`#token=...`）。

### 3.7 工具栏 live region 与 Escape 分层

多工作区触发器在创建会话时会同步改变可访问名，并播报 sr-only `role="status"`（`split-new-session-status`），让用户选择工作区后能明确听到创建已开始。

分屏工具栏承载两个相互独立、常驻挂载的 `role="status"` live region，各自带专属 test id，使断言明确指向哪一个区域，而不依赖 DOM 顺序：

| 区域       | Test id                     | 播报内容                                                |
| ---------- | --------------------------- | ------------------------------------------------------- |
| 待输入计数 | `split-view-pending-status` | 有多少窗格在等待用户输入（无则为空）。                  |
| 分享确认   | `split-share-status`        | 复制后 2 秒窗口内播报「已复制分屏链接」，随后回落为空。 |

因此在分屏头部使用未限定作用域的 `role="status"` 定位器在 Playwright strict mode 下是二义的；smoke 用例与单测均按各自 test id 显式限定。

Escape 采用分层语义：单窗格最大化时，第一次 Escape 只关闭打开的工作区菜单（或会话选择器）并保持最大化，后续 Escape 才恢复平铺。工作区菜单是 Radix dismissable layer，会在 `SplitView` 的冒泡阶段监听器之前消费 Escape，因此无需为它额外维护打开态；`SplitView` 只对自建的会话选择器以及可编辑/对话框目标让位。该分层契约由真实浏览器用例 `web-shell.split-escape-layering.spec.ts`（`@smoke`）钉住。

### 3.8 后续加固（第二轮评审）

- **分享链接的斜杠路由 hash**：`buildShareableSplitUrl` 也会清除 `#/?token=x`、`#/session/s1?token=x` 这类斜杠路由 hash 中的 `token`（任意大小写及编码形式），只解析路由后的 query，而非把整个 fragment 交给 `URLSearchParams`（否则键名会变成 `/session/s1?token`）。不含 token 的良性路由链接不做重新序列化，逐字节保持不变。
- **窗格集合变化时重套下限**：仅按比例归一化会在增删窗格后把一个此前已拖到 300px 下限的窗格重新分到 CSS `min-width: 300px` 钳制线以下，而 `aria-valuenow` 仍报告旧模型。`enforcePaneWidthFloor` 复用拖拽路径的 `minBound` 推导并从高于下限的窗格按比例补回缺口。成员变化时由 SplitView 实时读取容器 `clientWidth`，避免缩放窗口后仍用旧宽度；宽度非法时保留现有比例，不静默退回等宽。只有计算出的 `minBound >= 1`、整行无法满足下限时才退回等宽。重置用例先给第三栏加偏移，pair-local reset 无法满足该断言。
- **断言真正承重**：transcript stub 对齐改为比较导出键集且逐值为空对象；待输入区域在 test id 之外保留 `role="status"` 选择器；分割线补两次后续 pointermove 累计位移；真实 ChatPane 手柄派发 `dragstart`/`dragend`；键盘微调补负方向用例。

### 3.9 后续重调时的下限持久化

上一版只在渲染期 `weights` memo 中调用 `enforcePaneWidthFloor`，没有持久化修正结果；随后另一根分割线的键盘微调、Home/End 极值跳转或同集合重渲染，会让权重回落到陈旧 raw，模型与 CSS 钳制再次背离。现改为由 `paneIds` 驱动的 effect 持久化修正后的权重，并让键盘微调与极值跳从 `weightsRef.current` 出发，与指针路径一致。永久用例覆盖「加窗格 → 动另一根分割线 → 同集合重挂」，删除持久化的负向变异已命中。若一对窗格已达下限，合法保留原比例仍然正确，不应与历史性的跌破下限混为一谈。

### 3.10 实时几何、稳定桥接与信任边界

- SplitView 向布局 hook 提供实时容器宽度读取。仅接受有效正数读数，使窗格集合变化时反映当前视口；非法读取不会覆盖最后一次有效几何，也不会强行重置为等宽。高于下限的窗格仍按原比例让出份额，不保留无人设置的宽度/分隔线覆盖参数。
- 受控父级追加与分屏内新建一样设置聚焦目标，因此行内溢出时也会滚动并聚焦新窗格；指针与键盘共享调整起点，RTL 累计拖拽量同样镜像。
- App 中 `closeUsageTabs` 之类会随语言变身份的函数通过 ref 调用，且不进入重建依赖；窗格列表只在实际集合变化时上报，不因语言切换重发。
- 锁定的 workspaceCwd 不在组件实际拥有的权威工作区列表内时禁用分屏内创建（失效关闭），绝不回退到 primary 或未知工作区。

### 3.11 合并列表信任与创建失败焦点

- `SplitView` 通过通用 `workspaces` 属性接收 App 已合并的普通工作区列表，并把同一列表传给每个窗格的语音控件。只有旧调用方没有提供该列表时，才回退到 daemon capability 快照；显式空列表不会放行未知 cwd。只有旧调用方完全不提供该属性且 daemon 未公布工作区目录时，才保留原有的单工作区回退语义。这样既允许尚未进入旧快照的动态注册或锁定受信任工作区，也保持对未知工作区的拒绝。
- 下限修正在列布局窗格集合变化（新增或移除，含等数量替换）以及任何回到列布局的转换（包括 grid 自动降两列与取消最大化）时按当前实测宽度进行。已高于下限的比例保持不变；低于下限的幸存者会被抬升，只有容器无法容纳每个窗格 300px 时才重置为等宽。`enforcePaneWidthFloor` 仍有具备判别力的纯 helper 用例，验证恢复低于下限的权重且不把调过的幸存窗格压平等宽。
- 每次成员变化都先持久化 `reconcilePaneWeights`，包括移除：`{0.5, 0.5, 2}` 删除异常比例窗格后，原始记录归一成 `{1, 1}`，下一次新增得到权重 `1` 而不是按旧缩放再归一成 `1.5`。随后再以该幸存者比例套用下限修正。

- 工作区创建返回布尔结果或其 Promise。仅在创建成功、焦点异步移交给新输入框时，保留选择工作区对 Radix 触发器焦点还原的抑制；拒绝或创建失败时恢复到触发按钮。Escape 与取消选择仍由 Radix 按正常语义恢复焦点。组件单测区别对待成功和失败，父组件测试则驱动真实拒绝的 daemon 请求。

### 3.12 评审几何与键盘收口

- 行宽按 content box 测量：`clientWidth` 减去左右 inline padding。分割线宽度仍由布局 hook 单独扣除，padding、分割线、窗格权重各自只有一个计算所有者。测试桩住正值横向 padding，不依赖 jsdom 的空 CSS 度量；期望有效宽度从共享分割线常量推导并保留小幅浮点容差。超宽行同时经相邻拖拽与极值 helper 钉住共享 `SPLIT_MIN_WEIGHT_FLOOR`。
- React 提交新顺序后，窗格重排把键盘焦点还给稳定的抓手；即使被点击的移动按钮在边界变成禁用，键盘抓手与按钮操作都遵循同一契约。带修饰符的方向键留给浏览器／操作系统。网格不再宣告会让窗格沿对角线移动的左右快捷键，仍保留有明确标签的前移／后移按钮。
- 工作区标签先在追加父目录后检查碰撞，再对完整 cwd 补全后的最终名称复核。后来的候选项若与已完整限定的标签同名，分别使用各自 cwd 作为区分后缀；已包含完整 cwd 的标签不再重复追加同一目录。最后还要检查追加后的候选名是否撞上了原本唯一的标签；若被占用，选择最小未占用的数字后缀进行区分，包括已有标签本身带同类数字后缀的情况。其他工作区选择器共享此方案，菜单项使用消歧后的唯一标签作为可访问名。
- 创建中 live region 保持挂载，仅让 `creating` 从 false 到 true 改变内容，而不是与文本一起首次插入。App 级用例分别验证本地与 managed provider 的过载传递。Escape 浏览器用例等待真实 Radix popper 卸载后只再按一次 Escape，不用重试掩盖被吞掉的按键。

### 3.13 重排被动副作用后焦点保持与切片 3 集成

- 列布局重排时，被挤开的兄弟窗格可能在提交的 layout effect 之后重放被动副作用（例如 React 19 `<StrictMode>` 对发生 `Placement` 位移的子树重跑 CodeMirror 挂载 `view.focus()`）。`SplitPaneDragHandle` 与 `SplitPaneMoveButtons` 共用 `useRestoreGripFocus`：先在 `useLayoutEffect` 同步聚焦被移动窗格的抓手，再在 `useEffect([focusTick])` 中调度可取消的 `queueMicrotask` 于同批被动副作用结束后复核聚焦，并立即消费 `pendingTickRef`，确保先前移动过的窗格在后续被动副作用重放时不再抢焦。该不变量已由永久 `@smoke` 浏览器规格（`web-shell.split-reorder-focus.spec.ts`）与 `<StrictMode>` 单测双重钉住。
- `enforcePaneWidthFloor` 同时执行像素下限与手势下限（`Math.max(SPLIT_MIN_WEIGHT_FLOOR, minWeightByPx)`）：调宽入口已强制 `SPLIT_MIN_WEIGHT_FLOOR`，但移除窗格时在超宽行上可能把幸存窗格归一化到该下限以下，因此共享包装仍可达且必要。
- `SplitView` 已与切片 3 的外层 SSE 去重（`PaneLiveReporter` 与 `useSuspendDaemonSessionEventStream`）完整融合，在保留外层流挂起与崩溃恢复的同时提供切片 2 的布局、调宽、重排、新建窗格与分享能力。

### 3.14 工具栏选择器几何与控件无障碍

- `.toolbarActions` 仅承担一份 `margin-inline-start: auto` 声明，不重复定义。`SplitViewSessionPicker` 位于该操作组内、紧跟在 `{toolbarActions}`（QR/打开聊天入口）左侧，使其按 `position:absolute; inset-inline-end:0` 展开的面板即使在窄桌面分屏下也不会被 `.fullPage { overflow:hidden }` 裁掉。真实 `@smoke` 在 1100px 视口使用长标题会话，断言面板及搜索框都完整位于分屏视口内。
- 网格中的拖拽抓手不再宣告水平 `aria-keyshortcuts`，也不拦截未修饰方向键；该不变量在完整 SplitView 层覆盖而非仅底层控件。`SplitNewSessionControl` 用 `useId` 给主工作区标签分配唯一 id，仅让对应主工作区菜单项通过 `aria-describedby` 引用它，因此名称消歧后的可访问标签不会把「主工作区」徽标对读屏隐藏。侧栏快速添加按钮用 `${addLabel} — ${sessionLabel}` 命名，使每行都能被读屏和语音控制区分，调用点传入该行本地化标题。
- 修饰方向键在 `preventDefault`/`stopPropagation` 之前返回；单测断言该事件未被阻止默认行为且可冒泡至祖先监听器。初次挂载时若未安排移动不得抢焦。移除窗格同样按当前实测宽度执行列下限修正：已高于下限的幸存比例保持不变，低于下限的会被抬升，只有容器无法容纳剩余每个窗格 300px 时才重置为等宽。

### 3.15 视口变化下的真实几何

- 在至少两个可见窗格、且没有最大化窗格的列布局中，通过 `ResizeObserver` 采样真实 pane-slot 边界。适用性变化时（列／网格／最大化或成员关系变化）会在清理中断开观察；仅把有效、为正的宽度作为可选 `renderedPaneWidths` 传给 `useSplitLayout`，空值或零值观测不会覆盖已有比例。
- 行容器通过 callback ref 同时更新既有宽度读取器与 React 状态，避免行被替换后仍观察已经脱离文档的旧节点。观察行及直接子节点可发现 `data-pane-session-id` 节点被替换或脱离；每次更新重新测量并观察当前窗格，确保下一次手势使用新几何。
- 实测宽度归一化为与拖拽调整、键盘手势和 ARIA 更新相同的权重结构。这包含 CSS 最小宽度夹紧后的真实尺寸，不再假定视口缩小前的权重比例仍对应实际边界。如果边界不变则抑制重复状态更新，避免渲染／观察循环，也不改变各窗格 provider 的身份。
- 成员变化先执行归一化，再按当前宽度执行下限分配，并先于实测快照落地；发生成员变化的首次尺寸观测会被跳过，因为下限修正已让模型对齐 300px 的 CSS 钳制。随后同一组窗格的边界变化仍根据真实几何更新。
- 永久 `@smoke` 见证在保持会话 id 的前提下替换 pane-slot 的真实 DOM 身份，随后改变视口，要求 ARIA 与实测份额一致。这只是 Placement 下的观察器绑定恢复证据，不声称克隆 DOM 子树能保留 provider 或草稿；后者由既有独立合同用例覆盖。
- 判别性旧失败是 `870 / 300` 缩到 `590 / 300`：真实左份额为 `66`，分割线却仍报 `74`，下一次左微调还不移动窗格。预期修复是缩口后 ARIA 为 `66`，随后真实左移 `45px` 得到 `545 / 345`，ARIA 为 `61`。移除遵循同一不变量：三个窗格在 1544px 调好比例后缩到 948px 并关闭一个窗格，幸存窗格会抬升为 `300 / 638`（权重 `0.6397 / 1.3603`）而非保留低于下限的比例；`900 / 300 / 700 → 300 / 300` 在 610px 的移除则重置为等宽 `1 / 1`；原本已高于下限的比例仍保持不变。

### 3.16 头部量测与嵌入宿主边界

- 头部溢出测量在每次布局更新时查询 `[data-testid="pane-drag-handle"]`，不使用首次 render 时尚未建立 DOM 的 `rootRef.current` 作为拖柄依据。只有拖柄实际占据布局空间时，才计入其 `offsetWidth` 和一份对应 flex 间距。观察器在更新回调声明之后创建，并通过直接子节点的 `MutationObserver` 覆盖拖柄出现／移除但宿主和操作按钮尺寸未变化的情况。所有观察器均在清理时断开。抓手替换／移除先于零尺寸提前返回完成注销和换绑，因此隐藏窗格即使宿主和元数据的量测宽度始终为零，也会解除对已脱离 DOM 把手的观察。
- 在 340px 头部、20px padding、64px 标题下限、100px trailing 控件及 8px/4px 间距下，无拖柄时宿主可用空间为 144px；实际 22px 拖柄及其 8px 间距使其只剩 114px，因此 120px 宿主操作区必须折叠。两个方向都有永久断言：有拖柄时展示溢出按钮并隐藏 inline 宿主，无拖柄时相同夹具仍保留 inline 操作。还以真实挂载的组件和 CSS 复核，避免只证明数值公式。
- 可选 `sessionAdapter` 从 `WorkspaceSessionProvider` 经过 `WebShellProps` 和 `App` 传入 `SplitView`。传入 adapter 表示嵌入宿主协议，而本切片没有实现其完整的创建／加载两阶段生命周期。为避免错误地向原生 daemon 创建会话，**这些宿主显式不支持新建分屏窗格**，不再乐观地透传一个部分兼容的 owner。普通 daemon 工作区的创建路径不变。
- 该边界在旧的「没有 workspace 声明」放行逻辑之前独立提前返回，旧分支不会重新为 adapter 开启创建。直接创建守卫同样返回 `false` 并禁用 `SplitNewSessionControl`，即使调用方强行删除 DOM 的 `disabled` 属性也不会发出原生创建请求。禁用原因 `disabledTitle` 在 5 种内置语言中均有翻译。已有窗格及已知会话的附加保持不变；不宣称本切片已经支持自定义 `adapter.create`/`load`、owner 的启动配置或其独立释放语义。
- 禁止新建还读取现有连接上的存在性标记 `hasSessionAdapter`。session provider 在自身或其外层 workspace provider 配置了 adapter 时发布该标记；原生路径完全不发布这个字段。低层共享 provider 组合即使没有额外向 App 重复传入 prop，也不能绕过守卫。创建资格、请求前守卫和禁用提示消费同一个有效标记，不透出 adapter 对象或新增宿主创建协议。
- 合并受信任工作区列表中新建的 pane，即使实时 capability 快照仍然只有 primary，也会把创建时解析的 cwd 传给 provider。归属来自受信任选择和 daemon 响应，而不是快照数量。缺少显式 cwd 的 legacy bare pane 继续在既有的继承／undefined 路径上处理，不为其伪造 primary 归属。

### 3.17 动态观察目标归属

- 根级的 `disconnect()` 仍负责卸载和适用性变化的清理，但不能代替对存活期间观察目标集合的维护。`SplitView` 跟踪当前观察的 pane-slot；直接子节点变化后，先对不再存在的旧目标调用 `unobserve`，再登记替代节点。`PaneHeaderActions` 对当前拖拽把手采用同一归属规则，不再无限累积地重复登记每次查询到的把手。
- 两条聚焦回归分别把已挂载的 pane-slot 或拖拽把手替换为保留同一标识属性的克隆节点，再由真实的 `MutationObserver` 驱动带跟踪能力的 `ResizeObserver`。断言同时要求新目标已登记、旧目标已卸载。没有这层协调时，两条用例都会把旧节点留在观察集合中；修复后，这两个组件文件的 25 项测试全部通过。
- 这些回归约束的是观察器存活期间的目标归属，不声称测得了堆内存下降；克隆 DOM 子树也不证明 provider 状态或输入草稿得以保留，后者仍由独立契约覆盖。

### 3.18 受控创建归属、焦点意图与新标签页凭据

- 发出受控列表通知只是一次提案，不是归属确认。直接受控的 `SplitView` 若缺少 `onPanesChange`，不允许创建原生 daemon 窗格。在 App 边界，`useSplitViewBridge` 将没有 `onSplitSessionIdsChange` 的外部受控宿主标记为无法接纳新窗格；工具栏显示本地化禁用原因，直接创建守卫也同样拒绝。App 的内部受控模式以及提供写入处理器的外部宿主仍可创建。
- 在受控父级真正纳入新 id 前，创建方保留 create-time attachment、clientId/工作区元数据以及最多 30 秒的接纳等待，不把「下一帧尚未出现」等同于拒绝；中间的受控更新或延迟分类完成后仍可接纳窗格。拒绝、超时、转入只读或卸载时，先同步且仅一次释放其 attachment，再把创建结果判为失败；宿主回调抛出异常也走同一释放路径。选择器不会以虚假成功关闭，合法延迟追加仍保留创建时的 clientId。
- 请求发起时记录窗格交互 epoch。焦点/指针操作、重排、侧栏命令聚焦、最大化选择与恢复、审批导航及窗格循环都会推进该 epoch。只有快照未变化时，成功创建才聚焦新窗格并取消最大化；延迟的受控追加使用相同守卫。因此用户后续的明确焦点与工作上下文选择不会被旧创建响应撤销，而正常成功时的焦点移交和草稿保留不变。触摸 ActionSheet 的窗格聚焦复用已有的关闭后执行路径，确保关闭面板的焦点恢复先完成，再把焦点交给目标窗格。
- 新标签页分屏链接一律不区分大小写地清除 query 中的 `token`，即使有可控的 fragment 凭据也不保留 query 副本。受控 bearer token 仅写入 fragment，不会进入新文档请求的 query。剪贴板分享保留既有 query、直接 fragment、斜杠路由内 hash-query 与编码 token 的删除。八个相关套件共 192 项测试通过，覆盖 30 秒边界及 29,999ms 下界、超时/卸载各仅释放一次、延迟追加，以及 ActionSheet 关闭后的真实最终焦点。

### 3.19 在途创建准入与分类中的窗格意图

- daemon 创建结果返回时，必须在登记元数据或调用宿主回调之前，重新核对当前受控列表的准入状态。宿主转为只读，或在请求途中移除处理器时，既不能收到追加提议，也不能接管该 attachment；返回的 attachment 应立即且仅一次释放。元数据只能删除本次创建拥有的记录；重复结果释放自己的 attachment 时，不得误删已被其他已挂载窗格使用的 create-time clientId 或工作区信息。
- 外部请求的窗格 id 是意图，而不是已经分类的窗格列表。较早创建返回时，不能以内部列表暂时未更新为理由丢弃仍在分类的较新 picker 选择。bridge 在无关重渲染之间保留最近发出的提案，只在宿主外部 id 实际变化时更替为新的权威状态，并在 6 个窗格上限内合并新增与移除。分类成功后，既反映该次请求的幸存成员，也保留更晚、尚未分类的提案。已被该次分类明确排除的成员不能借旧意图复活；晚到且尚未分类的提案仍参与准入，并可等待宿主之后接纳。App 仅在写入窗格状态前，将 reconcile 后的意图与该次请求所代表的宿主已接纳 ID 集合求交；完成分类本身不能把尚未接纳的新提案提升为已挂载窗格。分类纠正回调仍发布完整意图，让宿主随后显式接纳；即使当前已接纳的窗格集合暂时为空，只要仍保留待接纳意图，分屏也继续挂载。合并不绕过可信工作区发现、分类、attachment 归属和未知 cwd 的拒绝路径。
- 交互 epoch 的捕获位于 Split View 根容器，统一记录工具栏、分隔线、窗格及 React 树内弹层操作的焦点与指针输入，不再依赖不完整的 pane 子控件清单。侧栏命令聚焦、重排、最大化、恢复、审批导航和窗格循环也会推进 epoch。只有没有后续明确交互改变意图时，在途创建才允许把焦点移交给自己刚被接纳的窗格。
- 定向选择的 8 项回归在当前实现上通过。通过仅限测试配置的 pre-transform，将两个实现文件替换为 `70b0ba8afc64` 的 Git blob，工作树不发生修改，同样的 8 项用例全部失败：被拒绝的回调会复用、迟到响应夺焦、重复结果覆盖既有 clientId、待分类的 picker 意图丢失。该 A/B 用来说明测试区分力，不代表完整功能覆盖。

### 3.20 接纳完成与权威删除

- 宿主纳入与 attachment 归属转移是两个阶段。宿主纳入表示它愿意接受所创建的 id，并停止 30 秒放弃计时；但创建方仍保留该 id、释放钩子与 create-time 元数据，直到分类后的 id 真正出现在 `paneIds` 中、对应 provider 可以挂载。在此之前撤回、外部更新移除该 id，或组件卸载，仍由创建方恰好一次释放 attachment。分类剔除该 id 后会移除其意图，让这次撤回进入同一释放路径。
- bridge 在较旧的已分类列表仍渲染时保留权威删除 tombstone。宿主已经删除的已挂载 id，不能因下一次重排或新增而被当作新提案复活。只有实际 pane 列表收敛后才清除 tombstone；宿主之后显式重新纳入仍被允许。分类结果只作用于该次请求中的 id：被剔除的 id 消失，无关的更新提案继续保留，不会复活有意关闭的 pane。
- 每次放弃创建都发送按 id 限定的通知，只移除该待处理意图并发布回滚，不用已挂载列表覆盖其他等待分类的 id。宿主可写标志只表示宿主是否有写入处理器，不表示当前是否少于六个 id。待处理意图仍计入六窗格准入上限，但达到上限后，无关的父级重渲染不能把已经发起的第六个创建误判成只读失败。
- 合并后的共享侧栏 action builder 仍是普通会话菜单的唯一来源。只有 workspace 归属明确的行可以发出 Split 动作；触摸 Focus 使用 ActionSheet 关闭完成后的执行路径。Recent 行维持自己的动作，不伪造 workspace 窗格聚焦入口。悬停预留宽度同时覆盖已有的编号徽标与快速添加入口，即使它们位于标准会话操作槽之前。
- 六条定向复现在修复前分别失败：分类请求中的成员被剔除后仍保留、第六个待接纳创建被当作只读、已放弃 id 在后续关闭时再次发布、宿主删除的 id 被重排复活、父级容量重渲染放弃第六个创建，以及已接纳 id 撤回时没有任何 detach。在该增量阶段，所选的桥接与原生创建回归共 38 项通过，包含宿主纳入后的成功分类；后续增量阶段的测试计数另段记录。这些是确定性的单元／接纳契约；真实 daemon 传输清理及嵌入宿主时序仍需独立的真实环境验证。

### 3.21 接纳终止、重排与退出守卫

- 已分类列表为空与提案完成是不同状态。`SplitView` 只在最后一个实际 pane 消失且 `pendingPaneCount` 为零时退出。等待分类或新增创建／picker id 时，已挂载外壳继续保留，不触发 `onExit`、取消分类代际或放弃新 attachment。只有不再存在任何意图时，有意关闭全部 pane 才按原语义退出。
- 外部接纳投影是宿主提供的 id 与幸存意图的交集。即使宿主忽略纠正回调，App 的分类结果也能立即更新该交集，并用独立的渲染 revision 通知子组件。因此，宿主曾接纳、随后被分类剔除的创建会得到确定撤销的接纳信号并释放 attachment，不会无限等待宿主再次撤回。该投影不会在宿主真正纳入之前，把新提案当成已经接纳。
- 另一个 id 存在删除 tombstone 时，仍挂载的幸存 pane 保留调用方请求的重排顺序。较旧的待处理意图位于真正更新的追加之前；被排除的 id 继续保持排除。可选的放弃通知发生异常时，不能从计时器、effect 或卸载清理中逸出，也不能替换原始宿主提案错误的结果；attachment 释放保持幂等，既有本地化创建错误路径仍然可见。
- standalone/workspace 的 HTTP 分类在 App 的按 id 缓存与批量会话路由 helper 之间共享。无能力声明的行为、404 保留工作区会话、拒绝 standalone 与瞬时错误上报均保持原义。第二轮跟进前，四条定向检查分别失败：有待处理意图时空分屏退出、分类纠正被宿主忽略后接纳状态不变、回滚通知异常逃逸成未处理错误、删除相邻的重排丢失幸存顺序。修改后，桥接、原生创建、App 意图和共享路由套件共 48 项通过；Web Shell 类型检查和 9 项生产文件棘轮测试也通过。

### 3.22 放弃创建后的重绘与 Recent 身份边界

- 移除失败的原生创建时，先更新意图并推进本地接纳 revision，再通知宿主。宿主忽略或拒绝回滚通知、错误处理器只转发通知，都不会让投影数量冻结。30 秒拒绝后第六个名额恢复可用；最后一个待创建失败且没有实际 pane 时，空分屏仍可退出。两条流程都经过真实 bridge 与 Split View，不依赖宿主触发渲染。
- 外部受控 split 已挂载时，侧栏 quick-add、桌面菜单与触摸操作与原生创建共用同一份完整 intent 计数；尚未接纳的第六个 intent 已经占据最后一个名额。侧栏通过 bridge 原有的 intent ref／listener 订阅只计算额外占位，即使宿主尚未应用提案也可以更新；bridge 本身不增加新的状态源或刷新。未分类 ID 不成为可聚焦 pane。Split View 的 `pendingPaneCount` 保留原有完整 intent 数量的计算和更新时序，不变成新的即时侧栏计数；没有 pending-intent ref 时保持原有的零额外 pending 行为。
- 有歧义的 Recent scope 不提供可聚焦编号徽标。普通、无歧义的 workspace pane 保留自己的可点击编号和普通行行为；独立 Focus 项仍只通过 workspace 归属明确的触摸 ActionSheet 提供。回归用两条同 ID、不同工作区且带歧义标志的数据，驱动实际 `RecentSessions.renderSession` 回调，保留真实侧栏行装配及正常 workspace 对照；不冒充重新验证了 Recent 自己的分页收集测试。
- 没有 standalone 会话能力的 daemon 继续接纳 workspace id，但不保留按 id 分类的 Promise。共享分类 helper 的探测行为不变，App 同时恢复原有不写缓存的快路径。能力快照替换仍会清空普通分类缓存；不将外部宿主持有的能力对象原地改写视为合法的 provider 更新。
- 50 项聚焦 bridge、原生创建、App 意图及路由回归通过，3 个侧栏协同用例全部通过。两个只读 Vitest pre-transform 变异分别移除放弃创建后的 revision、放开歧义徽标；执行日志确认两处目标均实际加载，恰好三条预期用例失败（第六名额、空分屏退出、歧义徽标数量），该对照组另外 43 项仍然通过。

### 3.23 裸 ID 聚焦的窗格归属校验

- 侧栏不能仅凭裸 session ID 推断窗格工作区。Recent 部分收集可能只保留另一工作区的行，而其歧义谓词仍为 false；这种行不能为另一工作区中的同 ID 窗格伪造聚焦入口。普通工作区行遵循同一规则。
- 既有窗格工作区上报现在同时提供：供 live-state 协调使用的去重 cwd 集合，以及仅包含归属已知的已挂载窗格 ID 的 map。App 在接收前按 ID 与 cwd 比较稳定性，卸载时清空两类投影。这不增加工作区查询，保持侧栏启用时 live-state 轮询的既有边界，也不改变外部 `splitSessionIds` 协议。
- 只有行解析出的 cwd 与实际窗格 cwd 一致时才提供可聚焦编号；归属未知或不一致时不显示该徽标。归属确实匹配的另一工作区 Recent 行仍可以聚焦。触摸 ActionSheet 的 Focus 回调使用同一凭据。快速添加和普通行点击打开保持原语义。
- 明确为空的 workspace catalog 不等于缺少 legacy catalog。只有 workspace capability 列表或其 merged 替代值为 undefined 时，`SplitView` 才保留创建回退。空列表中不存在匹配的受信任 cwd 时禁止创建，直接使用组件也不例外；内嵌 sessionAdapter 仍不允许冒充原生 daemon 创建协议。

- 选中的触摸 Focus 在 ActionSheet 延迟关闭之后、实际执行之前，依据点击时行解析出的 cwd，复核最新窗格 ID 成员关系与实际 pane cwd。归属未知或已改变、pane 离开列表、Focus handler 被移除时，取消该动作并沿用正常关闭和触发按钮焦点恢复流程，不应用已经过期的授权。其它 deferred action 维持既有行为。被替换的新有效 handler 只执行最新一次。
- sheet 下一次关闭任务尚未执行时立即重开，会先用旧动作自己的焦点锚点恰好完成一次旧动作，再设置新 sheet 的焦点状态，不能把旧动作留到之后无关的关闭中。取消的 Focus 恢复仍连接在文档中的原触发按钮；普通 void 动作仍不强制恢复焦点。
- 上一次 sheet 延迟的 FocusScope 回调在最新提交的 sheet 仍打开时必须无效，不能清除新锚点或过早聚焦其触发按钮；真正关闭时仍恰好恢复当前 sheet 的触发按钮一次。仅在事件闭包里读取 `open` 不足以防卫，因为旧任务会调用最新的 handler。

### 3.24 有界的嵌套 URL 凭据清理

- 分享与新标签页链接在写入窗格 ID 之前共用同一条清理路径：query 不允许携带 token；存在受控 token 时只放在 fragment；未提供受控 token 时清理旧 fragment 中的凭据，而不是直接转发。部署目标、基础路径、分屏 ID 与非敏感路由保持可用。
- 对可识别的绝对、相对、协议相对及 slash-routed URL/query 做有限递归处理，覆盖额外 percent-encoding、大小写与编码后的 token key。未移除任何凭据时直接返回原引用而不重新序列化，因此良性 anchor 逐字节保持原样。清理必须为删除凭据重建 URL 时，安全参数会保留，但标准 query 序列化可能归一化等价编码（例如 `%20` 变为 `+`）；未改动的路径前缀与未变化的 fragment 仍逐字节保留。凭据按 key 识别，不按 token 子串删除普通值或合法 session ID。参数名的额外编码层也只在相同深度预算内解码；无法确定或超出支持的编码按不安全参数拒绝，而不是未检查就输出。
- 协议相对 URI 与包含内嵌 fragment 的相对 URI 先按 URI reference 处理，不直接落到 slash-router 快捷分支。daemon 自身还会把整个 hash 当作裸参数解析：即使没有常规 `?`，`&token=` 仍是凭据。裸参数与通用 URI reference 会共同校验；剩余 query/view/path 等安全部分不会丢失良性字段：未变化 fragment 逐字节保留，为删除凭据而重建时可能归一化等价 query 编码。两种语法解释都使 fragment 发生变化时，通用 URI 的结果也必须通过一次裸参数检查，否则拒绝整个 fragment。清掉后续 token 不能再触发早退而保留嵌套 URI 中的第一个 token。
- slash-routed hash 除解析第一个字面量 `?` 后的路由 query 外，也必须按 daemon 对整个 hash 的裸参数读法检查。这样，较早出现的 `&token=` 不能藏在后续 `?view=...` 之前而逃过清理。裸参数读法发现了路由 query 读法未删除的凭据时，整段 fragment 丢弃。普通路由 query 做仅删除凭据的重建后，结果还必须重新通过裸参数检查，方能保留安全的路由与 view 参数。嵌套 callback 解码后也遵守相同规则。
- 对含义不明的 slash/协议相对或绝对路径形式，把整串按普通 query 序列化会编码分隔符并改变 URI 语义。清理后仍有歧义的 fragment 应整段丢弃，不部分重建成可能携带凭据的 URL，也不生成地点已变形的新地址。普通的良性锚点、daemon/base path 与无需歧义重写的安全 `view` 值不会因此被删除。

- 发生变化的直接 URL/fragment 结果也会进入有界百分号解码，直接清理不等于豁免下一层检查。二次处理没有新的变化时保留原本的安全转义；如果部分结构化解释解码后仍继续变化，则删除所在参数，不让隐藏的编码 token 泄漏。fragment 自递归——包括不经过 `sanitizeNestedValue`、由普通 `#` 组成的长链——也消耗同一深度预算，超限后按不安全内容删除，不能依赖捕获栈溢出代替预算。
- 嵌套的 path-like 值（包括绝对、根相对、普通相对和协议相对形式）还必须在 `URL.pathname` 上复用既有 slash-route / bare-fragment 读取器。这种检查不要求输入以斜杠开头，也不要求出现字面 `?`；遇到歧义时优先整参删除，而不是把相对 callback 重序列化成表单数据。没有字面量 `?`，不代表 `/session/a&token=...` 就是无害路径：后续 callback 使用或有界解码时仍可应用 daemon 的裸参数凭据语法。若该读法判定整条路由不安全，就删除其所在的 callback 参数（例如 `next`），不让其进入外发 query。安全的 canonical 路由仍可在仅去除凭据后保留原始路径和良性查询语义（query 编码可能按上文归一化）；没有充分理由时也不把不透明良性值当作凭据序列化。此约束直接解决 URL／访问日志的泄漏，不声称识别所有自定义路由器或不透明值。
- 嵌套解析有明确上限。超出深度、编码畸形或无法确定的结构化值，删除所在的不安全参数，而不是原样输出。这里的 fail-closed 处理适用于可识别的 URI/query 嵌套，不声称能够绝对判定任意不透明字符串或所有自定义编码。

### 3.25 创建之前的即时意图 Admission

- bridge 现在内部提供同一个即时意图列表 `pendingIntentIdsRef`。Admission 读取当前意图快照，而不是等待父级应用宿主回调；选择第六个待处理 pane 后，即使 props 仍显示五格，也会同步禁止继续创建，不允许在这个窗口里产出第七个 daemon attachment。
- 同一个原始 ref 提供内部订阅，不新增第二份 ID 或计数来源。已提交的 imperative intent 变更即时通知，宿主 props/signature 变化只在 commit 后通知。因此容量被占满时可以即时取消当前等待而不依赖宿主 apply，同时 React render 本身绝不发出 detach。操作结束时按身份清除当前 preparation owner，卸载时清理监听器。迟到的回调因此不能取消更新的操作。
- 替换 intent-ref prop 时，在途创建仍必须通过 `pendingIntentRegistryRef` 读取当前 registry 的其他意图计数和同 ID 碰撞信息，不能继续闭包消费旧 registry。即时通知先复查当前 preparation 的准入，随后的 revision 即使宿主不再次渲染也重新计算 admission 与空外壳退出守卫。清理后不再接收已经撤下的 registry 的通知；revision 仅用于驱动重新计算，不是另一份 intent 状态，也不会移除较早提案的归属。
- 新返回的 attachment 此时尚未发布自己的 intent。如果它的 ID 已在 pending 集合中，该 ID 属于更早的提案。只立即释放这次返回的重复 attachment，不能撤销旧 intent、替换它的 clientId 或转移其归属。在这道碰撞检查后，再按其他 pending 计数判断是否超限，所以新的合法第六个创建仍可正常接纳。没有共享 ref 的直接组件调用仍回退到 `pendingPaneCount`。
- 初次与异步返回后的准入复查共用同一份即时 admission 快照。直接受控调用方没有共享 ref 而只提供 `pendingPaneCount` 时，仍通过 `paneAdmissionCountRef` 读取这份回退，包括它在 daemon 请求或宿主回调期间的更新。达到容量上限会撤回当前 preparation，并只释放该操作的 attachment。空分屏退出守卫使用同一回退，因此只有 ref 的 intent 不会在外壳仍需要时被提前丢弃；意图真正清空后才退出。
- 选择既有会话同样遵守受控只读和总 admission 约束。进入只读或容量已满时，picker 禁用并关闭；`addPane` 与程序化打开回调还会在修改选择、焦点或最大化前重新检查即时门禁。writer 撤销后不会伪造 pending intent，也不能让旧 picker 在宿主未接纳时改写受控列表。
- 锁定 workspace 从第一次渲染起就同时用于 attachment 范围与 pane key 的回退。目录随后确认相同 cwd 时，不再重挂 provider／ChatPane，也不重置 client 身份。真正未知的多工作区目标在确定真实归属后，仍保留用于路由修正的 key 变化和重挂载。
- 放弃、回滚、分类剔除与 tombstone 收敛的删除依旧更新同一个 intent，不引入第二份可能漂移的计数。writer handler 撤销仍是独立的只读禁止条件。发生溢出时不能通过丢弃重排或无关 pending pane 名额外放行，必须由本次创建或待接纳值承担拒绝与清理。
- 受控宿主通知先于试探性的 intent 顺序、tombstone 与选择标记改动及订阅者通知执行；同步抛错时原 intent 保持不变，任何监听器都不会针对尚未确认的提案动作。因此选择器添加、移除与重排在通知被拒绝后不会残留幽灵 pending 容量，也不会误取消在途创建。被移除窗格的用量标签页清理也只在容量检查与宿主通知成功之后执行，被拒绝或溢出的提案不会关闭实际仍保留窗格的面板。六个窗格占满分屏时，新建会话触发器给出容量原因，而不是受控只读说明。
- 新建 intent 被放弃时会留下负向 tombstone，即使 writer 回调已经撤销，较旧的分类响应仍保留该 ID，也不能将它重新附着。渲染窗格时，App 只写入 reconcile 结果中属于宿主本次请求接纳的集合，不能直接写回原始分类 IDs，也不能挂载宿主尚未接纳的提案。显式重新选择可以清除该 ID 的 tombstone 并推进接纳修订，允许合法的独立新提案，而不是永久封禁这个会话。
- 直接受控使用 `SplitView` 时，即使没有 App／bridge 提供的 pending 计数，也能识别自身的在途创建。`creatingPane` 与内部待接纳状态在宿主下发合法的空中间列表时同样阻止提前退出；只有这些意图都已结束、且外部没有 pending pane，才允许退出。用户显式移除尚未由 provider 接管的 pane 时，先释放创建方归属，不遗留无人负责的 attachment。

### 3.26 共享宿主创建生命周期

- App 通过稳定 ref 转发现有的公开 `onSessionCreated` 回调。原生窗格创建与首条 prompt 路径使用同一个 30 秒封装，所以这条路径只有一个截止时间，不叠加两层计时器。回调成功之前不能通过 `onPanesChange` 提议新 ID，也不能挂载 provider、接受 prompt。不新增宿主协议或独立的超时设置。
- 宿主回调开始前，为当前创建操作登记独立 preparation owner。卸载、只读切换或当前不可接纳的 intent 集合会结束本地等待，只将这次返回的 attachment 恰好释放一次，不发布 pane 提案，也不因取消产生 timeout 错误。迟到的宿主 resolve/reject 不得重新接纳 pane 或重复释放；宿主 Promise 的外部工作仍由宿主负责，因为公开回调没有取消协议。本地 `AbortSignal` 只改变共享封装的等待，不改变公开回调签名。
- 未被取消的回调拒绝或超时时通过既有本地化错误通路报错并只释放本次 attachment。异步回调前后都重新校验准入，所以迟到的容量变化或 ID 碰撞也不会把 attachment 泄漏到后续接纳。重新校验还读取最新的 adapter、过载、锁定 cwd 和请求目标 workspace 的可信快照：原生请求未决期间出现 adapter，或宿主回调期间所选 workspace 离开可信目录，都会释放本次创建而不发布 pane 提案。没有目录元数据时保留原兼容回退；primary 仍可信不能替代已经移除的 secondary 目标。preparation 与 controlled adoption 是独立的归属阶段；不支持的自定义 sessionAdapter 仍禁止原生 daemon 创建。
- 普通内部 bridge 状态在通知宿主成功之后才提交本地 pane state。宿主通知同步抛错因而进入创建失败和清理路径时，不会残留排队的插入更新，再用另一个 generic clientId 复活已经 detach 的会话，或触发第二次目录清理通知。外部受控宿主的投影与完整 intent 纠正流程保持不变。
- 只读切换或真正的 page hide 在恰好一次释放后产生静默的 `cancelled`，而不是错误的「宿主未接纳」提示。卸载还由组件已卸载状态抑制报错。真正的接纳超时、分类拒绝、提案异常、宿主回调拒绝或接纳后的撤回仍是真正的 rejection，沿用既有错误提示。
- pane 的 provider 同时把终止性的 409 `session_archived` 结果和权威的 `session_closed(client_close)` 事件视为终态，因此 SplitView 会立即裁剪该 pane，无需等待后续某次请求偶然返回 archived 错误或目录刷新。新的 session load 开始或会话状态被清除时会复位 terminal-close 标记；当前会话的 seed pane 仍保持既有豁免。
- 原生窗格创建同时归属一个 daemon 端点和 workspace。宿主回调之后仍会复查端点没有变化，handoff 的登记与认领以端点和 `sessionId`／`clientId` 为键（绝不以 bearer token 为键）。另一端点上的 provider 不能认领或继承原创建者的 attachment。切换端点会取消尚未认领的原生 handoff 与待接纳提案，并通过原始 client 恰好释放那次返回的 attachment；同一端点上的合法 token／client 轮换会更新取消凭据，并在 provider 登记自己的 attachment 后正常交接。归属一旦转移，之后的端点属性变化属于 provider 原有的会话生命周期，不会撤销它。
- daemon 在 provider 挂载前返回的 attachment 会在宿主创建回调等待之前立即登记到共享的 page-hide tracker，记录创建它的原 daemon 端点。真正离开页面（`persisted=false`）请求 `keepalive` 回收，之后立即的取消清理同样只释放一次。props 中出现 pane ID **不等于**归属交接：provider 仍在等待 attachment 时，创建方继续保留 owner 登记；显式按钮关闭、只读取消、卸载，以及宿主在新 props 中移除上一轮已经包含的 pane ID 时，都会取消该登记。先前未包含的 pending id 不会因一次合法的空态 props 更新而被顺带取消。只有 provider 把返回的 `DaemonSessionClient` 登记到自己的 in-flight 注册表后，才按匹配的 `sessionId`／`clientId` 认领并移除原记录，让 provider 的 page-hide 清理接续处理，避免异步加载窗口无人负责或重复 detach。身份未知或不匹配时不猜测交接。这里的 keepalive 是尽力而为，不保证每个关闭中的浏览器都返回 HTTP 204，后台 idle eviction 仍是最后的回收兜底。

## 4. 无障碍、i18n 与 CSS 规范

- 新增文案集中在 `split-view-messages.ts`，覆盖 Web Shell 全部 5 种内置语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），并在导出文档 transcript 构建中替换为空 stub 以守住字节预算，由 `i18n.test.ts` 与独立的 Split View 目录一致性套件共同验证。
- 所有样式使用 CSS Modules 与既有 Web Shell 语义变量（`--foreground`、`--background`、`--border`、`--muted`、`--muted-foreground`、`--primary`、`--status-done-fg`）及 `data-web-shell-*` 属性。
- 布局切换、列宽分割线（`ArrowLeft`/`ArrowRight`/`Home`/`End`/`Enter`）、窗格重排（抓手方向键与移动按钮）、共享 Radix `DropdownMenu` 工作区选择器、分享控件及侧栏分屏联动均支持完整键盘操作。

## 5. 验收标准

1. Columns / Grid 切换可将 3–4 窗格排为 2×2、5–6 窗格排为 3×2，各窗格转录区独立滚动且不挤压输入框，布局偏好按标签页写入 `sessionStorage`，单窗格最大化仍占满视口。分隔条不会把带 Ctrl/Alt/Meta 的快捷键当成布局调宽手势吞掉。
2. 垂直分割线支持 `pointerId` 隔离拖拽与键盘微调（`ArrowLeft`/`ArrowRight`、`Home`/`End` 跳至该对最窄/最宽），遵守最小宽度下限无 NaN 或极窄视口比例塌缩，增删窗格时平滑归一化权重，双击或按 `Enter` 恢复均分。
3. 拖拽标题栏抓手或点击前移/后移按钮可在受控与非受控模式下重排窗格、同步 `onPanesChange` 与 `sessionStorage`，且不重新挂载 `DaemonSessionProvider`（保留实时流与输入草稿）。
4. 分屏内「新建会话」在单/多受信任工作区下正确创建，等待宿主 `onSessionCreated` 生命周期成功后才暴露窗格，随后追加时不重挂已有窗格、不泄漏 `clientId` 附着引用，失败时弹出 toast 不破坏现有窗格。回调失败或超时只释放新 attachment，不发布 pane 提案。
5. 分屏打开时侧栏行显示 `1..6` 窗格角标（点击聚焦对应窗格）与一键加入分屏按钮，不破坏普通点击进入单聊语义及既有侧栏测试。
6. 复制分屏链接绝不包含 bearer token；新标签页打开使用 `noopener,noreferrer` 并与 `SessionOverviewPanel` 保持一致。
7. `npm run build`、`npm run typecheck`、`npm run lint`、`npm run format`、`scripts/tests/ts-file-size-ratchet.test.js` 及相关 `packages/web-shell` 单元测试全部通过。

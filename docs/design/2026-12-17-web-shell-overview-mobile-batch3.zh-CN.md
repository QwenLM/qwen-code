# Web Shell 会话总览移动端适配——第三批（S9）

[English](2026-12-17-web-shell-overview-mobile-batch3.md) | [简体中文](2026-12-17-web-shell-overview-mobile-batch3.zh-CN.md)

状态：已实现，2026-12-17。

## 1. 基线与问题

完成第一批（S1–S4）和第二批（S5–S8）后，窄屏（`< 768px`）已具备紧凑纵向列表、两排工具栏、底部筛选面板、待处理摘要条、显式多选与 sticky 批量栏、父子分组适配、行序稳定与恢复刷新。

但普通浏览态底部仍残留桌面端分页页脚（`data-web-shell-session-footer`），包含每页数量下拉框、页数和上一页/下一页按钮。在手机上，翻页打断纵向浏览节奏，且在未进入多选模式时长期占用底部区域。

## 2. 目标与非目标

### 目标

- 768px 以下在普通浏览态移除桌面分页页脚，改为列表尾部非 sticky 的紧凑「加载更多」按钮。
- 当所有行已全部显示（列表较短或已加载完最后一批）时，底部零分页占位。
- 将每批加载数量（`10 / 50 / 100`）放入移动端底部筛选面板作为持久化显示偏好（与桌面共用 `localStorage`），不计入活跃筛选角标，也不被「重置」清掉。
- live 更新或从覆盖层返回总览时保留已加载范围；若在覆盖层里通过上一条/下一条切到超出当前已加载数量的会话，自动扩展已加载范围，确保返回定位能命中该行。
- 桌面端（`>= 768px`）`DataTablePagination` 与页脚行为保持不变。

### 非目标

- 无限滚动观察器或 DOM 虚拟列表（待真实长列表性能数据证明有必要再评估）。
- 修改 daemon API 或服务端游标分页协议。
- 合入独立的 Stack 分组分支。

## 3. 设计

### 3.1 移动端渐进加载状态（`use-mobile-load-more.ts`）

- 共享分页常量与持久化工具（`OVERVIEW_DEFAULT_PAGE_SIZE = 50`、`OVERVIEW_PAGE_SIZES = [10, 50, 100]`、`readOverviewPageSize`、`writeOverviewPageSize`）统一抽至 `client/components/overview/use-mobile-load-more.ts`，由移动端「加载更多」与桌面端 `DataTablePagination` 共用。
- `computeMobileLoadedRange(totalRows, pageSize, loadedPages)` 纯函数计算 `{ visibleCount, remainingCount, nextBatchCount, maxPages }`，并在总行数缩小时自动 clamp `loadedPages`。
- `useMobileLoadMore` 管理 `loadedPages`（初始为 `1`）：
  - 仅在用户修改筛选、分组或 `pageSize` 时重置回 `1`。
  - live 更新导致 `displayRows.length` 缩小时只 clamp 不重置回 `1`，避免已展开的列表突然缩回首页。
  - 覆盖层打开期间监听 `sideSession.activeIdentity`：若当前激活会话的索引 `i` 超出已加载数量，按 `requiredPagesForRowIndex(i, pageSize)` 自动扩展 `loadedPages`，保证返回总览时目标行已在 DOM 中。
  - 重置与范围扩展在 layout effect 中完成，筛选变化或分组展开不会先绘制过度展开或被裁切的帧；在已加载窗口内展开分组会把 `loadedPages` 扩充到覆盖其子行，而超出已加载窗口的展开分组不会触发自动加载。

### 3.2 列表尾部控件与页脚分离

- `OverviewMobileList` 新增可选 `visibleLimit` 与 `footer`。传入 `visibleLimit` 时从 `table.getPrePaginationRowModel().rows` 切片（兼容轻量测试桩回退到 `table.getRowModel().rows`），使渐进批次与桌面共享同一 TanStack table 的排序、选择与行身份模型。
- `SessionOverviewPanel` 在移动端用同一切片计算 `visibleRows`，避免对第 1 页之后的行执行行内重命名时被离页清理副作用误取消。
- `OverviewMobileLoadMore` 渲染单个非 sticky 全宽按钮（`min-height: 44px`、`touch-action: manipulation`、缩放字号 ≥12px），同时展示剩余条数和 `已显示 X / Y` 进度；当 `remainingCount <= 0` 时返回 `null`。
- 桌面端分页页脚（`data-web-shell-session-footer`）门控改为 `!useMobileList`（仅桌面显示）；移动端多选态仍由专属 sticky `OverviewMobileBatchBar` 承担。

### 3.3 筛选面板每页数量设置

- `OverviewFilterSheet` 在 `showLocalViewSections` 下且传入 `pageSize`、`pageSizes`、`onPageSizeChange` 时，新增 `pageSize` 分段区（`10 / 50 / 100`）。
- 切换每批数量会调用 `writeOverviewPageSize(next)` 并把 `pagination` 置为 `{ pageIndex: 0, pageSize: next }`，同步重置移动端 `loadedPages` 为 `1` 且与桌面偏好一致。
- `pageSize` 不计入 `countActiveOverviewFilters`，点击「重置」时保持不变。
- 在 SubSessions 标签页，移动端筛选面板隐藏会话专属区段（状态、模型、分组、排序、每页数量），底部按钮显示「完成」；活动筛选徽标只统计适用的筛选。

### 3.4 文件体积控制

- 将分页持久化抽入 `use-mobile-load-more.ts`、将 `useMobileSelectionMode` 抽入 `OverviewMobileSelectionBar.tsx`，并将 standalone 会话加载抽入 `use-standalone-overview-sessions.ts`，使 `SessionOverviewPanel.tsx` 保持在仓库的 +80 行净增告警线之下。

## 4. 约束与兼容性

- 窄屏行为仅由 `(max-width: 767px)` 与 `useIsLargeScreen` 驱动，不做设备/UA 嗅探。
- 桌面端（`>= 768px`）保持 `DataTablePagination`、页脚计数与批量操作不变。
- React 18/19 兼容，保持 managed-host 零 daemon 运行时不变量，字号走 `--web-shell-font-scale` 且 ≥12px。
- 新增三个文案键（`sessionsOverview.mobile.sectionPageSize`、`loadMore`、`loadedProgress`）覆盖 EN、ZH、ZH_TW、RU、AR，zh-TW 已校验不含仅简体字形。

## 5. 验证

在分支 `feat/web-shell-overview-mobile-s9-load-more` 执行（Node 22.23.4）：

- 单测：23 个文件、360 条用例全部通过（含 `overview-mobile-load-more.test.tsx` 新增 10 条，覆盖纯函数范围计算、持久化、CSS 契约、筛选面板每页数量隔离、渐进加载、筛选重置、扩页后行内重命名及覆盖层跨页自动扩充）。
- 类型检查：`npm run typecheck --workspace=@qwen-code/web-shell` 通过。
- 格式与 Lint：Prettier、Oxlint（0 warning/0 error）、ESLint 通过。
- 构建：`npm run build --workspace=@qwen-code/web-shell` 通过。
- E2E：
  - 生产预览（`vite preview`）：`web-shell.session-overview.mobile.spec.ts` `mobile-chromium` 9/9 通过。
  - Vite dev server：`web-shell.session-overview.spec.ts` 桌面/窄屏 `chromium` 18/18 通过；`web-shell.session-overview.mobile.spec.ts` 在 `node:22-bookworm` 容器（`webkit-2311`）内 `mobile-webkit` 9/9 通过。

## 6. 验收标准

- 768px 以下普通浏览态不渲染 `data-web-shell-session-footer`。
- 当 `displayRows.length > pageSize` 时，列表尾部显示非 sticky、高度 ≥44px 的「加载更多」按钮及剩余/已显示进度；点击逐批累加，全部展示后按钮消失。
- 筛选面板提供 `10 / 50 / 100` 批量设置，持久化保存，不增加筛选角标数，且重置筛选不改写它。
- 对第 1 页之后的行打开覆盖层再返回，保留已加载范围且该行可见；覆盖层内继续切换到超出已加载范围的会话时自动扩展加载范围。
- 视口放大至 `>= 768px` 时恢复桌面端分页与页脚行为。

# Workspace 会话列表单页上限提升与侧边栏游标翻页

**语言:** [English](./workspace-session-list-pagination.md) | 中文

## 状态

已实现

## 问题背景

在高活跃度的 Daemon workspace（例如包含数千条持久化会话且频繁派发大量子会话的仓库）中，用户在 Web Shell 侧边栏即便将列表全部展开，仍无法看到所有关注的活跃会话：

1. **Daemon 单页硬上限为 100 条（`MAX_SESSION_PAGE_SIZE = 100`）**：`packages/cli/src/serve/server/session-list.ts` 对 `GET /workspace/:id/sessions`、`GET /workspaces/:workspace/sessions` 将 `size` 静默截断到 `100`，即使 Web Shell 前端已经请求 `SESSION_LIST_PAGE_SIZE = 1000`。
2. **子会话挤占第 1 页名额**：子会话（`parentSessionId != null`）与顶层会话共享这 100 条名额。一旦单日产生 50+ 个子会话，第 1 页中真正的顶层会话不足 50 条，一两天之前的活跃会话就会被挤出列表。
3. **侧边栏未实现真正的服务端 `nextCursor` 翻页**：二级 workspace（`WorkspaceSection.tsx`）和主 workspace（`WebShellSidebar.tsx`）都只通过 `useSessionCatalogQuery` / `useWebShellSessions` 拉取第 1 页。点击「再显示 N 个」仅扩大前端本地预览切片（`SIDEBAR_SESSION_PREVIEW_LIMIT = 5`、`SIDEBAR_SESSION_EXPAND_STEP = 10`），第 1 页全部展开后按钮便消失，即使服务端返回的 `nextCursor` 仍有后续页。

## 目标

- 提高单 workspace 会话列表接口（`GET /workspace/:id/sessions`、`GET /workspaces/:workspace/sessions`）的单页上限，让侧边栏与 Session Overview 首屏即可覆盖显著更多的会话，同时不破坏 `POST /sessions/catalog` 多 workspace 批量接口的 `MAX_MEMBER_BYTES = 512 KiB` 与 `1–100` 契约。
- 为主/二级 workspace 侧边栏补齐真正的服务端 `nextCursor` 翻页（「加载更多」），在本地预览全部展开后继续拉取下一页，覆盖平铺列表和分组视图。
- 避免大量连续子会话导致点击「加载更多」看起来无反应：当拉回的一整页全部属于已加载父会话的子会话时，自动有界前推游标。
- 保证第 2 页及以后会话的重命名、归档、删除、置顶、分组变更与实时状态更新保持一致，且不重复行、不破坏既有预览展开测试。

## 非目标

- 不修改 `POST /sessions/catalog` 的单成员 `size` 上限（`1–100`，受 `MAX_MEMBER_BYTES = 512 KiB` 约束）和 `GET /standalone/sessions`（`1–100`）。
- 不修改 `SIDEBAR_SESSION_PREVIEW_LIMIT`（`5`）和 `SIDEBAR_SESSION_EXPAND_STEP`（`10`），避免破坏既有 E2E 与单元测试契约。
- 不改变服务端游标编码协议，也不破坏 `sessions.length <= size` 的接口不变量。

## 设计方案

### 1. 提高单 workspace 单页上限（`100` → `500`）

- 在 `packages/cli/src/serve/server/session-list.ts` 中导出 `MAX_SESSION_PAGE_SIZE = 500`。
- `packages/cli/src/serve/server/session-list.ts` 中的 workspace 列表函数（含 `liveOnly` 回退路径）将解析后的页大小限制在 `1..500`；`parseSessionPageSizeQuery` 只解析 HTTP 查询值并原样透传（例如 `size=1000` 返回 `1000`），由列表函数负责截断。
- Web Shell 现有的 `SESSION_LIST_PAGE_SIZE = 1000` 无需改协议即可同时兼容旧版 Daemon（截断到 `100`）与新版 Daemon（截断到 `500`），侧边栏与 `SessionOverviewPanel` 同步受益。
- `POST /sessions/catalog` 保留 `1–100` 校验上限，确保批量响应安全低于 `MAX_MEMBER_BYTES = 512 KiB`。

### 2. 侧边栏共享游标翻页 Hook（`useWorkspaceSessionPages`）

新增 `packages/web-shell/client/components/sidebar/use-workspace-session-pages.ts`，供 `WorkspaceSection.tsx`（二级 workspace）与 `WebShellSidebar.tsx`（主 workspace）共用：

- **第 1 页够用时零开销**：未触发 `loadMore()` 前直接原样返回 `firstPageSessions`，`hasMore = Boolean(firstPageNextCursor)`。
- **合并与去重**：加载额外页后，以 `firstPageSessions` 为先（保留最新轮询、live-state 与乐观补丁），再按 `sessionId` 去重追加 `extraPages`。
- **子会话页有界自动前推**：点击 `loadMore()` 时，按第 1 页的路由类型（`qualified` 或 `legacy`）透传 `{ ...pageOptions, cursor }` 调用 `listWorkspaceSessionsPage`。若整页均为已知父会话的子会话（新增顶层行数为 0）且 `nextCursor` 向前推进（带已见游标防环保护），单次点击最多自动前推 `MAX_AUTO_ADVANCE_PAGES = 5` 页，防止被子会话墙挡住。
- **加载后即时展示**：`loadMore()` 追加新数据后，调用方按本次新增顶层行数把直列表的 `visibleSessionCount` 推进到原先可见/根会话数量之上，使所有新拉取的会话在同一次点击中即时显示，不受单页条数影响（包括旧版 100 条上限 Daemon 上仅 12 条的尾页）。分组视图中，新增了顶层会话的分区会自动展开以显示这些新行，未新增的分区保持原有预览展开状态。
- **失败恢复与部分进度保留**：若翻页请求失败（包括多页自动前推中途失败），保留已成功拉回的页，并把失败时的游标记为当前 `nextCursor`，再次点击「加载更多」即可从断点无缝重试。
- **生命周期与变更一致性**：
  - 当作用域（`workspaceCwd`、`sortBy`、`sourceType`、`organizationEnabled`、`client`）变化或折叠 workspace 时，递增代际计数器、忽略在途响应并清空 `extraPages`；作用域切换当帧的渲染就已经隐藏旧作用域的附加页，等待 reset effect 落定。
  - 当用户对会话执行重命名、归档、删除、置顶或分组修改导致 `reloadToken`（`workspaceSessionsReloadToken`）递增且已加载额外页时，等待第 1 页加载稳定（`!firstPageLoading`）后，从最新的 `firstPageNextCursor` 原地重走同等页数，既同步第 2 页以后的变更，又不会把列表弹回第 1 页。
  - 当变更重走正在进行（或等待第 1 页稳定）时，`loadMore` 会被延后且底部显示加载态，避免并发点击破坏游标链；重走失败会丢弃过期附加页并暴露 `loadMoreError`，重试从第 1 页的新游标重新开始。

### 3. 侧边栏交互与多语言隔离

- **平铺模式**：当 `previewLimited` 为真时保持原有的「再显示 N 个」本地展开按钮；本地全部展开后若仍有 `hasMore`（且不在搜索态），切换为「加载更多」（`sidebar.loadMoreSessions`，加载中禁用并显示「正在加载更多…」）。
- **分组模式**：当 `hasMore` 为真（且不在搜索态）时，在 workspace 列表底部渲染工作区级「加载更多」按钮，分组视图同样可翻阅更早的页；新增了顶层会话的分区会自动展开以显示这些新行。
- **错误提示**：翻页失败时在可重试的「加载更多」按钮上方展示行内状态提示（`sidebar.loadMoreFailed`）。
- **i18n 隔离**：新增的 3 个文案键（`sidebar.loadMoreSessions`、`sidebar.loadingMoreSessions`、`sidebar.loadMoreFailed`）放在 `workspace-pagination-messages.ts` 并配套 `.transcript-stub.ts` 接入 `vite.lib.config.ts`，覆盖全部 5 套语言目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）。导出构建会用空表替换这些新文案，使文档导出 renderer 保持在其体积上限内。

## 验收标准

1. workspace 列表函数在默认模式和 `view=organized` 模式下均支持单页最多返回 `500` 条（超出截断到 `500`），且 `nextCursor` 续页正确；`parseSessionPageSizeQuery` 只解析 HTTP 查询值，本身不做截断。
2. 二级 workspace（`WorkspaceSection`）与主 workspace（`WebShellSidebar`）在本地第 1 页全部展开后，只要 `nextCursor` 非空即显示「加载更多」按钮，点击后拉取下一页并在直列表与分组列表中于同一次点击内立即展示所有新拉取的顶层会话（新增了行的分组会自动展开以显示新行），翻到末页后按钮消失。
3. 当整页仅包含已加载父会话的子会话时，单次点击最多自动前推 5 页，并对不推进的游标做防死循环保护。
4. 翻页报错时保留此前已加载进度、显示错误提示，且再次点击可从断点重试成功。
5. 会话变更（`reloadToken` 递增）在第 1 页稳定后原地刷新已加载的额外页，重走失败会丢弃过期附加页并报告错误；作用域切换或折叠 workspace 会在作用域切换当帧隐藏并清空额外页，丢弃过期的在途响应。
6. 全部 5 套语言目录均提供非空译文，且文档导出 stub 把新文案排除在导出构建之外（实测 renderer 保持在其体积上限内）。

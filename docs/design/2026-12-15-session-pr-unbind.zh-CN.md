# 会话 PR 取消绑定

[English](2026-12-15-session-pr-unbind.md) | [简体中文](2026-12-15-session-pr-unbind.zh-CN.md)

日期：2026-12-15
状态：已实现

## 问题

Web Shell 与 CLI 允许用户通过 `BindSessionPrDialog` 和 `/pr <number | url>` 手动为会话绑定 Pull Request。当前所有写入路径都只做 upsert（追加/按号更新），没有 API、命令或界面控件用于移除误绑的 PR。

错绑 PR 不只是侧栏 badge 多一个编号，还会引发真实的后台副作用：

- **PR Watch 与 Autofix**：`pr-watch-observation` 与 `pr-watch-drain` 会把无关 PR 的 CI 失败、评审变更、冲突事件注入该会话，甚至唤醒休眠会话。
- **GitHub Channel 投递**：`GET /sessions/pr-bindings` 依赖 sidecar 绑定列表向目标会话投递 PR 事件。
- **搜索与 Stack PR 展示**：侧栏搜索与栈关系会持续匹配错误的 PR 编号。

## 目标

- 提供低频、明确的会话 PR 解绑方式，且不新增侧栏一级菜单项。
- 在 Web Shell 与 CLI 的 `/pr` 命令中同时支持显式与简写形式：`/pr ~<number | #number | url>`、`/pr unbind <number | url>`、`/pr remove <number | url>`。
- 移除最后一个 PR 时向 sidecar 写入空数组 tombstone（`{"prs": []}`），让下游 PR Watch 与 GitHub Channel 立即观测到解绑。
- 保持活跃会话内存、会话目录缓存、SSE 事件与持久化 sidecar 一致，覆盖 active、非活跃 persisted 与 archived 会话。
- 通过独立 capability（`session_pr_unbind`）门控客户端解绑能力，防止新客户端向旧 daemon 发出静默空操作请求。

## 范围边界

- **不引入持久化黑名单 / 屏蔽表**：手动绑定的 PR 移除后永久生效，且实时提示准入（`/review <其他>` / `/verify-pr <其他>`）会跳过 worktree 命名约定（`pr-<N>`）重发现，不会把用户刚解绑的约定 PR 静默加回；来自 worktree 命名约定（`pr-<N>`）或 transcript `/review <N>` 指令的绑定，仅在运维主动触发按需接口 `POST /sessions/backfill-prs` 时才会被重新扫描，这是可接受的边界，不为此扩展 sidecar schema。
- **不在 hover 悬浮卡片放删除按钮**：`SessionDetailsTooltip` 保持只读，避免悬浮预览时误触。
- **无 Managed Agent 对等能力**：`session_pr_unbind` 属于 daemon 本地能力（`NO_MANAGED_EQUIVALENT`），与 `workspace_session_metadata`、`session_pr_refresh` 保持一致。

## 设计方案

### Sidecar 持久化（`packages/core`）

在 `packages/core/src/services/session-pr-service.ts` 新增 `removeSessionPr(filePath, target)`，其中 `target` 为 `{ number: number; url?: string }`：

- 在既有 `enqueuePrMutation` 进程内队列与跨进程文件锁内执行。
- 通过 `readSessionPrsDetailed` 读取 sidecar：若状态为 `absent` 或 `invalid`，不写盘，返回 `{ prs: [], removed: false }`（fail-closed：绝不为从未绑定 PR 的会话凭空写空文件，也绝不覆盖损坏 JSON）。
- 按 `entry.number === target.number` 匹配；若提供了 `target.url`，还要求 `canonicalSessionPrUrl(entry.url) === canonicalSessionPrUrl(target.url)` 才命中。
- 未命中任何条目时不重写文件，返回 `{ prs: existing, removed: false }`。
- 命中并移除后调用 `writeSessionPrs(filePath, next)` 落盘——当 `next` 为空数组时显式写入 `{"prs": []}`，使 `session-pr-bindings.ts` 与 `pr-watch-drain.ts` 收到 observed-unbind tombstone。

扩展 `SessionService.emitSessionPrBound`，接受可选 `action?: 'bind' | 'unbind'`，便于子进程 CLI `/pr` 解绑后同步通知 daemon，同时完全兼容既有调用方。

### 协议、Capability 与 Bridge（`packages/sdk-protocol`、`packages/sdk-typescript`、`packages/acp-bridge`）

- **Capability**：在 `SERVE_CAPABILITY_REGISTRY` 注册 `session_pr_unbind: { since: 'v1' }`，作为本地 daemon 默认常开能力（不纳入 hosted persona，在 `capability-parity.ts` 标记 `NO_MANAGED_EQUIVALENT`，在 `chat-capabilities.ts` 映射为 `[]`）。
- **元数据输入**：新增 `SessionPrUnbindInput = { number: number; url?: string }`，并在 `SessionMetadataInput` 与 `SessionMetadataUpdate` 增加可选 `unbindPr?: SessionPrUnbindInput`。
- **互斥校验**：同一请求同时传 `pr` 与 `unbindPr` 时返回 `400 invalid_metadata`（`field: 'unbindPr'`）。
- **保留空 `prs` 数组与 `unboundPr`**：更新 `DaemonClient.updateSessionMetadata`，当响应显式返回空数组 `body.prs: []` 时保留 `result.prs = []`（若响应为非空数组但条目全被 `isDaemonSessionPrInfo` 拒绝，则依然不设置 `result.prs`），并保留经校验的 `unboundPr` 字段。
- **Bridge**：
  - `updateSessionMetadata` 在任何变更前先校验 `unbindPr`，命中后从 `entry.prs` 移除对应项、标记 catalog 变更、写 stderr 审计日志、广播 `session_metadata_updated`（携带剩余 `prs` 含 `[]`，并回显当前 `displayName`），并在命中时返回 `unboundPr`。
  - `bridgeClient` 在处理 `qwen/notify/session/title-update`（以及 `initializeSessionTitle`）时同步写入 `entry.displayName`，避免自动标题会话在解绑广播中缺失标题；同时处理 `qwen/notify/session/pr-binding` 的 `action: 'unbind'`，从 `entry.prs` 移除匹配项、标记 catalog 变更并广播 `session_metadata_updated`。

### Daemon 路由（`packages/cli`）

- `PATCH /session/:id/metadata`（live-session-owner 作用域）：解析 `unbindPr`、拒绝 `pr` + `unbindPr` 组合、不走 `initialDisplayName` 短路、先只读预检查 PR sidecar（损坏时在改动 bridge 前直接返回 `400 invalid_metadata`）、水合持久化 `prs`、调用 `bridge.updateSessionMetadata`、通过 `removeSessionPr` 写 active sidecar、经 `bridge.setSessionPrs` 对齐内存（依据本会话 live 是否移除了目标而非全局 catalog revision 决定是否 `forceNotify`）、失效 active 会话列表并返回 `{ sessionId, ...effective, prs: persistedPrs, unboundPr? }`。
- `PATCH /workspaces/:workspace/session/:id/metadata`（selected-runtime / persisted-workspace 作用域）：校验、损坏 sidecar 拒绝与活会话路径同上；非活会话 fallback 按 `getSessionLocation` 定位 active 或 archived sidecar 执行 `removeSessionPr`，推进 catalog revision 并失效 active 与 archived 会话列表。该路由走 `archiveCoordinator.runSharedMany`（而非 `runExclusiveMany`），因为元数据/PR 变更不搬移会话文件，既避免与并发活会话读路径发生误报 409，又与 archive/unarchive/delete 保持互斥。
- `GET /session/:id/status`：将持久化 sidecar 绑定与 live-only 绑定按编号合并返回，使外部写入的绑定（`gh pr create`、子 CLI `/pr`）即时可见，同时不覆盖刚绑定的 live 条目。
- ACP `_qwen/session/update_metadata`（`acp-http/dispatch.ts`）：执行同样的损坏 sidecar 预检查，调用 `removeSessionPr` 落盘，经 `bridge.setSessionPrs` 对齐并返回权威 `prs` 与 `unboundPr`。

### Web Shell 界面（`packages/web-shell`）

- 直接复用现有的 `BindSessionPrDialog`（沿用侧栏会话菜单与 `SessionOverviewPanel` 既有的「绑定 PR」入口），不增加任何一级菜单项。
- 当会话已有绑定 PR 且 daemon 支持 `session_pr_unbind` 时，在输入框下方渲染紧凑的「已绑定 PR」列表（最新在前），确保打开弹窗时初始键盘焦点仍落在输入框而非移除按钮上：每行展示 PR 状态图标、`#number`、仓库路径提示（从 URL 解析）与低存在感移除按钮（`aria-label` 标明 PR 编号）。
- 点击移除发送 `{ number, url }` 解绑请求，收到响应后立即刷新弹窗内列表并触发 workspace catalog 刷新；弹窗保持打开，便于用户顺手补绑正确 PR 或直接关闭。
- 会话无绑定 PR 或旧 daemon 未广播 `session_pr_unbind` 时，弹窗展示与原版完全一致。
- `i18n.tsx` 与 `i18n-zh-cn.ts` 新增的 live-only 文案置于 `import.meta.env.MODE === 'transcript'` 条件分支内，确保导出渲染器体积零增长。

### `/pr` 命令（`packages/web-shell` 与 `packages/cli`）

- Web Shell 直通快路径（`utils/pr-command.ts`）与 CLI `/pr` 命令（`ui/commands/pr-command.ts`）统一支持以下解绑语法：
  - 简写：`/pr ~123`、`/pr ~#123`、`/pr ~ 123`、`/pr ~https://...`
  - 动词形式：`/pr unbind 123`、`/pr unbind #123`、`/pr unbind https://...`，以及 `remove` 别名。
- 解绑完全不调用 `gh`：裸编号直接与会话当前绑定列表比对（离线与已合入/已关闭 PR 均可直接解绑）；URL 形式额外校验规范化 URL 一致。
- Web Shell 在发起解绑前检查 `session_pr_unbind`，直接发送 `unbindPr` 而不以可能陈旧的 live status 列表作为门禁，依据响应的 `unboundPr`/`prs` 判定权威结果，面对旧 daemon 返回明确的不支持提示。
- Web Shell 与 CLI 均区分解绑成功、同号 URL 不匹配（指明当前实际绑定 URL）、目标未绑定、sidecar 不可读、语法无效与写入失败提示。

## 验证计划与验收标准

1. **Core 单元测试**：覆盖 `removeSessionPr` 删除单条写入 `{"prs": []}` tombstone、多条删除保留其余项、URL 不匹配不删除、目标不存在不写盘（`absent` 不新建文件）、损坏 sidecar fail-closed。
2. **SDK 与 Bridge 单元测试**：验证 `DaemonClient.updateSessionMetadata` 保留 `prs: []`、拒绝畸形条目、发送 `unbindPr`；验证 bridge 校验、`pr` + `unbindPr` 互斥、`session_metadata_updated` 携带 `prs: []` 以及 `qwen/notify/session/pr-binding` 的 `action: 'unbind'`。
3. **CLI Daemon 与命令单元测试**：验证两条 REST metadata 路由（活会话、非活跃持久化、归档会话、异常入参）、ACP `_qwen/session/update_metadata`、capability 列表与 parity、CLI `/pr ~N` / `/pr unbind N` / `/pr ~url` 及 10 语言 i18n parity。
4. **Web Shell 单元测试**：验证 `BindSessionPrDialog` 已绑定列表与移除交互、`utils/pr-command.ts` 解析与执行、`actions.unbindSessionPr`、`WebShellSidebar` 与 `SessionOverviewPanel` 接线、5 语言 i18n parity。
5. **本机真实环境验证**：用隔离 `HOME` 启动真实打包的 `qwen serve`，验证 REST 与 ACP 解绑及磁盘 `{"prs": []}` tombstone，验证 `/sessions/pr-bindings` 观测到空列表 tombstone，并用 Playwright 在 Desktop / iPad / iPhone 三端实测 `BindSessionPrDialog` 与 `/pr ~N`。
6. **构建、类型与体积门检查**：`npm run build && npm run typecheck`、`node scripts/ts-file-size-ratchet.mjs` 及对应 lint / vitest 套件全部通过。

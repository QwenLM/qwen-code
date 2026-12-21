# Worktrees 多工作区与全量会话归属（切片 S1）

[English](2026-12-17-worktree-multi-workspace-ownership.md) | [简体中文](2026-12-17-worktree-multi-workspace-ownership.zh-CN.md)

**状态：** 已实现（切片 S1）  
**日期：** 2026-12-17

## 问题陈述

当 Qwen Code daemon 中有多个已注册工作区共享同一个 Git 仓库（例如主检出目录加上一个或多个注册为独立工作区的 linked worktree 或 monorepo 子目录）时，Worktrees 列表与 Web Shell 清理流程存在两类严重问题：

1. **跨工作区误删风险：** `GET /workspaces/:workspace/git/worktrees` 此前仅通过与当前请求的 `runtime.workspaceCwd` 比较来计算 `isWorkspace`。同一仓库下其他已注册的 sibling 工作区均返回 `isWorkspace: false`，导致 Web Shell 展示删除按钮，并在工作树干净时将其判定为 `isSafeToClean`。
2. **会话归属失明（约 84.8% 会话不可见）：** Web Shell 此前仅依赖前端单页拉取的当前工作区活跃会话（`listWorkspaceSessions({ pageSize: 100 })`）来推断会话归属、运行态、PR 合并/关闭状态以及 7 天未活跃判定。第 100 条之后的活跃会话、全部已归档会话以及 sibling 工作区的会话全部不可见，导致已有归属或运行中的工作树被误标为孤儿（`noSession`），并丢失已合并 PR 或运行中会话的保护信号。

## 现状

- `POST /workspaces/:workspace/git/worktrees/remove` 已通过 `workspaceRegistry.listAllEntries()` 拦截全部已注册工作区（返回 `409 worktree_is_workspace`），并通过 `countLiveSessionsIn()` 统计所有托管 runtime 的实时会话（`force` 为 false 时返回 `409 worktree_in_use`）。
- `GET /workspaces/:workspace/git/worktrees` 仅检查 `samePlace(entry.path, runtime.workspaceCwd)`，未返回任何工作区归属或会话摘要元数据。
- `GitWorktreesDialog` 仅用当前打开工作区最多 100 条活跃客户端会话与 `list.worktrees` 关联，并将整个仓库的全部工作树平铺在同一视图中。

## 目标与范围边界

### 目标（切片 S1）

- 在 `GET /workspaces/:workspace/git/worktrees` 中针对**全部**已注册工作区（经 `workspaceRegistry.listAllEntries()` 做规范化 realpath 与子目录包含匹配）正确返回 `isWorkspace: true`，与服务端删除门禁保持一致，同时不误标未注册的主工作树。
- 为每个返回的工作树条目提供 `ownerWorkspaceCwd` 以及轻量、权威的服务端 `sessionSummary`，聚合共享同一 Git 仓库的全部已注册工作区（涵盖活跃会话、已归档会话与实时 bridge 状态），且不执行慢速 `git status` 子进程。
- 在 Web Shell 中优先消费 `sessionSummary` 与 `ownerWorkspaceCwd`，在对接旧版 daemon 省略这些字段时保留前端会话列表回退路径。
- 绝不将任何 `isWorkspace: true`（当前工作区或 sibling 工作区）的工作树，或绑定运行中会话、其他工作区活跃会话的工作树标记为 `isSafeToClean`。
- 仅在多个工作区共享同一仓库时，于工具栏内提供紧凑的 `This workspace` / `All in repo`（当前工作区 / 整个仓库）范围切换（单工作区仓库零额外纵向占位）。
- 点击会话芯片打开主会话时，跨工作区会话透传其归属 `workspaceCwd`，同工作区会话保持单参数回调形态。

### 非目标（留待 S2 / S3）

- 修改 `POST /workspaces/:workspace/git/worktrees/remove` 的拒绝语义或新增跨工作区删除路由。
- 修改会话列表分页上限或新增按工作树展开全量会话抽屉（S2/S3 可直接叠加在 `DaemonGitWorktree.sessionSummary` 与 `ownerWorkspaceCwd` 契约之上）。

## 方案设计

### 线上传输与 SDK 类型契约

新增类型定义在 `packages/sdk-typescript/src/daemon/worktree-ownership-types.ts`，并经由 `git-worktree-types.ts`、`types.ts` 与 `index.ts` 重导出：

```ts
export type DaemonGitWorktreeTerminalPrState = 'merged' | 'closed';

export interface DaemonGitWorktreeSessionSummary {
  totalCount: number;
  activeCount: number;
  archivedCount: number;
  runningCount: number;
  activeWorkspaceCwds?: string[];
  primarySessionId?: string;
  primarySessionWorkspaceCwd?: string;
  primarySessionTitle?: string;
  latestActivityAt?: string;
  terminalPrState?: DaemonGitWorktreeTerminalPrState;
  hasOpenPr?: boolean;
}
```

`DaemonGitWorktree` 新增两个可选字段（完全向后兼容旧 daemon）：

- `ownerWorkspaceCwd?: string` — 已知时指向拥有该工作树的已注册工作区根目录（优先级：已注册工作区匹配 > 最深托管 worktree root 归属 > `sessionSummary.primarySessionWorkspaceCwd` > 嵌套阻塞工作区兜底）。
- `sessionSummary?: DaemonGitWorktreeSessionSummary` — 跨工作区且覆盖活跃+归档会话的权威服务端摘要；S1+ daemon 始终填充（含零值计数），便于前端明确区分“权威无会话”与“旧版 daemon 缺失字段”。

### 后端归属与会话聚合

实现在兄弟模块 `packages/cli/src/serve/routes/workspace-git-worktrees-ownership.ts` 中，并接入 `GET /workspaces/:workspace/git/worktrees`：

1. **规范化路径索引：** 在单次请求内缓存 `realpathOnDiskOrSelfAsync`，并将工作树按路径深度降序排列用于包含匹配。
2. **已注册工作区匹配：** 遍历 `workspaceRegistry.listAllEntries()` 并匹配全部已列出工作树。每个注册工作区绑定到其最深宿主工作树（`isWorkspace: true`）；内部嵌套了注册工作区的非主工作树也标记为 `isWorkspace: true`（与 `POST /remove` 保持一致），而未注册的主工作树不会因下方存在独立 linked worktree 被误标。
3. **同仓 sibling 工作区发现（零额外 `git` 子进程）：** 由于 `listGitWorktrees` 已列出共享同一 Git common dir 的所有检出目录，凡规范化 `workspaceCwd` 等于或位于任一列出工作树内的托管 runtime 即属同仓。同时纯内存遍历 `workspaceRegistry.listManaged()` 读取所有 live bridge 会话，覆盖跨工作区实时会话与 `enter_worktree` sidecar。
4. **轻量 sidecar 扫描：** 对每个同仓 runtime，通过 `workspaceChatsDirs(runtime)` 扫描 `active` 与 `archived` 对话目录，并发读取上限为 `16`。仅当 `*.worktree.json` 命中当前仓库列出的工作树（且存在对应 `.jsonl` 或处于 live 状态）时，才按目录索引按需读取确实存在的 `.pr.json`、`.title.json` 与 `.prompt-time.json`（无时间戳 sidecar 时回退 transcript 的 `stat.mtime`）。无 transcript 且非 live 的孤儿 `.worktree.json` 会被忽略。
5. **确定性聚合：** 在工作区内按 `active > archived` 去重，并合并实时 bridge 状态（`runningCount` 识别 `hasActivePrompt`、`pendingPromptCount`、`activeWorkState === 'active'`、`hasRunningBackgroundTasks`、`backgroundTurn`、`isWaitingForPermission`、`isWaitingForUserQuestion` 与 `pendingInteractionCount`）。`primarySessionId` 按 `running > active > archived`、最近活动时间、当前工作区优先、以及 `sessionId` 字典序确定性选取。存在自有 PR 时，PR 状态聚合自动忽略 `source: 'review'` 的评审绑定。

### Web Shell 治理模型与多工作区界面

- `worktree-cleanup/worktree-ownership-scope.ts`：集中维护路径比较、工作区短名提取、作用域归属判定（`belongsToWorkspaceScope`）、其他工作区活跃会话检测（`hasOtherWorkspaceActiveSession`）与行内会话芯片/计数投影（`buildWorktreeSessionDisplay`）。
- `worktree-cleanup/worktree-cleanup-model.ts`：为 `WorktreeSafetyBlockReason` 增加 `'other_workspace'` 与 `'other_workspace_session'`。当 `worktree.sessionSummary` 存在时，运行态、会话总数、终态 PR 与 7 天未活跃判定均直接消费服务端摘要；缺失时回退到客户端 `sessions`。
- `worktree-cleanup/WorktreeScopeToggle.tsx` + `GitWorktreesDialog.tsx`：**仅当**存在归属其他工作区的工作树时，在现有工具栏行内渲染紧凑的 `当前工作区 (N)` / `整个仓库 (M)` 分段切换（默认选中当前工作区）。治理计数、筛选芯片与一键安全清理严格作用域隔离。已注册 sibling 工作区显示 `工作区：<name>`（绝不显示“当前工作区”）、禁用复选框并隐藏删除按钮；其他工作区托管的工作树显示 `属于 <name>`。
- `GitDialog.tsx` + `App.tsx`：将 `onOpenSession` 扩展为 `(sessionId: string, workspaceCwd?: string) => void`，仅在跨工作区点击时传入归属 `workspaceCwd`，同工作区点击保持单参数调用形状。
- `worktree-cleanup/worktree-ownership-messages.ts` 合并至 `daemon-ops-messages.ts`：提供全部 5 种语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）完整译文，同时保持 `daemon-ops-messages.transcript-stub.ts` 零额外导出改动。

## 设计决策与权衡

- **S1+ daemon 始终输出 `sessionSummary`（含全零计数）：** 使 Web Shell 能明确区分“服务端确认无会话”与“旧版 daemon 未返回该字段”。
- **`isWorkspace` 对齐 `listAllEntries()`：** 让列表层保护与 `POST /remove` 的 `worktree_is_workspace` 门禁完全一致，同时覆盖 `active`、`draining`、`transitioning`、`blocked` 与 `internal` 工作区。
- **列表阶段零 transcript 正文解析、零 `git status`：** 仅扫描 `*.worktree.json` 并按目录索引按需读取辅助 sidecar，保证即使存在上百个归档会话，`GET /workspaces/:workspace/git/worktrees` 依然轻量快速。
- **控制超大文件净增行预算：** 将归属聚合、作用域逻辑、多语言文案与测试分别抽离至兄弟 `kebab-case` 模块，避免膨胀 `workspace-git-worktrees.ts`、`sdk-typescript/src/daemon/types.ts` 与 `GitWorktreesDialog.tsx`。

## 约束与风险

- **无 `.title.json` 的历史归档会话：** 早期未生成标题 sidecar 的归档会话将省略 `primarySessionTitle`，Web Shell 回退展示 8 位 `sessionId` 前缀，避免读取大体积 JSONL 全文。
- **主工作树内嵌套的独立子仓库：** 注册在主检出子目录中的独立 Git 仓库会被纳入同仓候选扫描，但其 `.worktree.json` 指向外部路径，不会命中 `entryByRealKey`，因此不会污染归属统计。
- **跨平台路径大小写：** macOS 与 Windows 上通过 `normalizePathKey` 折叠大小写做匹配，同时在响应载荷和 `slug` 中保留原始路径大小写。

## 验证计划与验收标准

- SDK 单测验证 `ownerWorkspaceCwd` 与 `sessionSummary` 的透传以及旧 daemon 省略字段时的向后兼容。
- CLI 路由测试（mock + 真实 Git）验证：
  - 全部已注册 sibling 工作区（含符号链接）返回 `isWorkspace: true` 与 `ownerWorkspaceCwd`，未注册的主工作树不被误标。
  - 活跃会话、已归档会话、超过 100 条会话、merged/closed/open/review PR、孤儿 sidecar 过滤以及跨工作区实时/`enter_worktree` 会话均准确聚合进 `sessionSummary`。
  - `POST /remove` 在**任何** force 级别都阻塞已注册 sibling 工作区（`409 worktree_is_workspace`）与跨全部托管 runtime 统计到的实时会话（`409 worktree_in_use`）：`force: true` 可覆盖 dirty/locked/unmerged/status 拒绝，但绝不覆盖实时会话；没有实时会话的工作树仍可强制移除。
- Web Shell 模型与组件测试验证：
  - 服务端 `sessionSummary` 彻底消除 100 条截断与归档失明；缺失时正确回退客户端会话。
  - 缺失 `sessionSummary` 时，当前工作区无法证明会话画像完整的工作树（无摘要、无当前工作区归属、桶内也没有当前工作区会话）标为 `sessions_unknown`，绝不进入强制清理；权威零摘要与 legacy 仅归档场景仍可强制清理。
  - Sibling 工作区与其他工作区活跃/运行中会话绝不标为 `isSafeToClean`，且绝不进入一键安全清理。
  - 单工作区仓库不渲染范围切换；多工作区仓库默认显示当前工作区，可切换至整个仓库并展示清晰归属徽标，跨工作区点击会话芯片透传 `workspaceCwd`。
  - 全部 5 种语言目录通过键一致性、非英文译文、繁简字形与 transcript stub 门禁。
- `@qwen-code/sdk`、`packages/cli` 与 `@qwen-code/web-shell` 全部 typecheck 零错误通过。

# 缺失 Worktree Checkout 的恢复路径类型化错误

[English](2026-12-15-worktree-restore-typed-errors.md) | [简体中文](2026-12-15-worktree-restore-typed-errors.zh-CN.md)

**状态**: 提案中（跟踪 Issue `#20646`）
**日期**: 2026-12-15

## 1. 问题陈述

当 worktree checkout 被带外删除（`git worktree remove --force`、手工 `rm -rf` 或清理任务），而持久化会话记录仍在时，`POST /session/:id/load` 会返回无类型的 HTTP `500`。恢复路径的严格 worktree 完整性校验直接抛出裸 `Error`，`sendBridgeError` 没有匹配的类型化分支，于是落入通用 `500` 兜底。Web Shell 只能显示通用加载失败，无法告诉用户该会话的 worktree 已不存在以及下一步该做什么。

只要会话记录还在，刷新页面就会稳定复现。之前之所以“自愈”，只是因为记录后来被回收后同一 URL 返回 `404 session_not_found`，UI 才恢复。

## 2. 当前状态

- `packages/cli/src/serve/server/session-restore.ts`（`reconcileRestoredSessionWorktree`）的严格（Part 4A）完整性校验全部抛裸 `Error`：无效 sidecar、sidecar 工作区缺失（`workspaceCwd` 或 `originalCwd`）、工作区不匹配、containment 失败、checkout 缺失、marker 归属无效。外层 catch 记录 `worktree integrity validation failed`，清理半恢复会话后原样重抛。模块注释明确约定类型化错误原样透传，让 HTTP 与进程内调用方以同一方式分类。
- `packages/cli/src/serve/server/error-response.ts`（`sendBridgeError`）已有 worktree 类型化错误到 `409` 的映射，但这些裸 `Error` 没有匹配分支，落到通用 `500`。
- `packages/web-shell/client/daemon/session/actions.ts` 已能为 `worktree_git_locked` 派发结构化 notice，但会话加载失败时没有可识别的 worktree 类型化 code。
- 先例 `#20593` 已在 worktree **创建**路径建立模式：类型化 `409`、脱敏后的仓库相对路径、服务端日志保留完整路径、Web Shell 在 `worktree-lock-messages.ts` 提供五语言本地化文案。

## 3. 目标与非目标

### 目标

1. **类型化恢复完整性错误**：把严格恢复完整性块中的所有裸抛改为携带稳定 `code` 的 `WorktreeRestoreIntegrityError` 子类。
2. **类型化 `409` HTTP 响应**：在 `sendBridgeError` 中映射为 `409`，响应体为 `{ error, code, sessionId, path? }`。`error` 可操作且不含宿主机绝对路径；`path` 为可选的工作区相对定位，不携带绝对前缀。
3. **路径脱敏**：新增 `formatSafeGitLockPath` 风格的 `formatSafeWorktreePath`，只有路径位于解析后的工作区根目录内时才返回相对路径，否则省略路径字段。
4. **Web Shell 本地化渲染**：在 `load`/`resume`/`attach` 失败时识别这些类型化 code，并在五种语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）下显示可操作的本地化文案（“该会话的 worktree 已不存在。请归档或删除该会话，或重建 worktree 后重试。”）。
5. **不收敛的投递分类**：Channel worker 将这些新的 `409` code 与既有 worktree 缺失冲突同等归类，避免在无法收敛的 Resume 重试上把事件拖到死信。
6. **明确退役路径决策**：记录用户应如何退役 checkout 已丢失的持久化会话。

### 非目标

1. **不自动重建或修复 worktree**：daemon 不会重建 checkout，也不会静默删除会话记录。
2. **不改变持久化数据格式**：sidecar、marker 与会话记录格式保持不变。
3. **不改变 legacy sidecar 语义**：无 workspace 记录的 legacy sidecar 保持原有的跳过并告警行为。
4. **不新增删除/归档接口**：现有归档与删除接口继续作为退役入口。
5. **不暴露绝对路径**：wire 响应不携带 checkout 或工作区的绝对路径，测试会钉住不外泄。

## 4. 方案设计

### 4.1 类型化错误类（`packages/cli/src/serve/server/worktree-restore-errors.ts`）

新增基类 `WorktreeRestoreIntegrityError`，共享 `sessionId` 与可选的安全 `path`，子类与严格完整性检查一一对应：

| Code                                 | 触发条件（严格 sidecar 块）                                            | Wire 字段                             |
| ------------------------------------ | ---------------------------------------------------------------------- | ------------------------------------- |
| `worktree_checkout_missing`          | `fs.realpathSync(sidecar.worktreePath)` 失败                           | `error`、`code`、`sessionId`、`path?` |
| `worktree_sidecar_missing`           | `sidecar.workspaceCwd` 或 `sidecar.originalCwd` 的 `realpathSync` 失败 | `error`、`code`、`sessionId`、`path?` |
| `worktree_sidecar_foreign_workspace` | `workspaceCwd` 与解析出的工作区不一致，或 `originalCwd` 不在工作区根内 | `error`、`code`、`sessionId`、`path?` |
| `worktree_sidecar_invalid`           | 严格 sidecar 读取结果不是 `valid`                                      | `error`、`code`、`sessionId`          |
| `worktree_sidecar_path_invalid`      | 解析后的 checkout 未通过受管根目录 containment 校验                    | `error`、`code`、`sessionId`、`path?` |
| `worktree_marker_invalid`            | marker 归属无效或属于其他会话                                          | `error`、`code`、`sessionId`、`path?` |

不属于该分类的内部不变量失败（`Active session is outside its worktree`、`Worktree relocation was rejected`、`Worktree sidecar changed during restore`）仍保持 `500`。

`formatSafeWorktreePath(rawPath, workspaceRoots)` 统一路径分隔符，按最长匹配根做 containment 校验，拒绝 `.`/`..` 片段，只在根目录内时返回相对路径，否则返回 `undefined`。`sendBridgeError` 在通用兜底之前增加分支：

```json
{
  "error": "The worktree checkout for session <id> is missing or inaccessible (.qwen/worktrees/<slug>). Archive or delete the session, or recreate the worktree and try again.",
  "code": "worktree_checkout_missing",
  "sessionId": "<id>",
  "path": ".qwen/worktrees/<slug>"
}
```

六个 code 均返回 `409`，与现有 `worktree_restore_unavailable`、`worktree_marker_missing`、`worktree_reset_interrupted` 保持一致。

### 4.2 Web Shell 渲染

- `packages/web-shell/client/daemon/session/httpErrors.ts` 新增 `WorktreeRestoreIntegrityCode`、解析 `409` `DaemonHttpError` 响应体的 `getWorktreeRestoreIntegrityError()` 与 code 守卫。
- `packages/web-shell/client/daemon/session/worktree-restore-error.ts` 将 code 映射为 notice 覆盖与本地化文案 key。
- `actions.ts` 在加载/恢复/附加失败携带恢复完整性 code 时，复用 `dispatchActionError` 派发结构化 `user_action` notice，并标记错误已派发，避免调用方通用 toast 重复提示。
- `DaemonSessionProvider.tsx` 将恢复完整性 `409` code 视为加载/恢复的终止错误，使 SSE 循环停留在可见错误上，而不是重试无法收敛的状态，并把类型化 code 留在连接状态上供持久化的输入框状态提示使用（覆盖不经过 action 层的深链首次加载）。
- `App.tsx` 渲染该持久提示，并在 notice 与 `reportError` 路径使用新增到 `worktree-lock-messages.ts` 的五语言文案。`worktree_checkout_missing` 文案为：“该会话的 worktree 已不存在。请归档或删除该会话，或重建 worktree 后重试。”其他 code 分别提供 sidecar 缺失、属于其他工作区、状态无效的文案。
- HTTP 响应保留机器可读的 `code`、`sessionId` 与安全 `path`，供需要更丰富 UI 的客户端使用；toast 只依赖 code。

### 4.3 Channel Worker

`packages/cli/src/commands/channel/daemon-worker.ts` 将六个新 code 加入归类为 `BoundSessionGoneError` 的 `409` 冲突列表。Resume 重试无法修复缺失 checkout 或损坏的 sidecar/marker，若按可重试背压处理，会在 horizon 时把绑定事件拖入死信，而不是回退。

### 4.4 如何退役损坏会话

**决定**：`DELETE /session/:id` **不是**文档化的退役路径。它只关闭活会话，持久化条目与 sidecar 仍然保留。对 checkout 已丢失的持久化会话：

- **归档**（`POST /sessions/archive` 或 `POST /workspaces/:workspace/sessions/archive`，Web Shell 侧栏归档动作）是非破坏性的默认选择，转录与记录仍可从归档恢复。
- **删除**（`POST /sessions/delete` 或 `POST /workspaces/:workspace/sessions/delete`，Web Shell 删除会话对话框）是移除记录的破坏性选择。
- **重建 worktree**（例如在记录路径重新 `git worktree add` 同一分支）是希望继续使用该会话时的替代方案；checkout 恢复后下次加载即可成功。

类型化错误文案与 Web Shell 文案统一指向“归档或删除该会话，或重建 worktree”，避免把用户引向 `DELETE /session/:id` 后损坏条目仍留在列表中。

## 5. 验证计划

- **服务端测试**（`packages/cli/src/serve/server.test.ts`）：把现有 worktree 恢复测试的 `500` 期望更新为类型化 `409`，断言 `code`、`sessionId`、可选相对 `path` 以及绝对工作区/checkout 路径不外泄。覆盖严格 `workspaceCwd` 与严格 `originalCwd` 的缺失/外来两组分支、严格 sidecar 损坏、marker 无效、containment 失败，以及带外删除 checkout 的复现场景。
- **辅助模块测试**（`packages/cli/src/serve/server/worktree-restore-errors.test.ts`）：脱敏 containment 规则、相对路径回退与错误字段/文案。
- **Channel worker 测试**（`packages/cli/src/commands/channel/daemon-worker.test.ts`）：六个新 `409` code 均归类为 `BoundSessionGoneError`。
- **Web Shell 测试**：
  - `daemon/session/worktree-restore-error.test.ts`：错误体解析、notice 覆盖、五语言文案对齐与 zh-TW 字形卫生。
  - `daemon/session/actions.worktree-restore.test.ts`：加载失败派发携带类型化 code 的结构化 notice。
  - `App.worktree-restore.test.tsx`：notice 副作用与 `reportError` 渲染本地化 toast 文案。
  - `client/e2e/web-shell.worktree-restore-error.spec.ts`：深链加载失败在 `en` 与 `zh-CN` 下显示本地化持久提示，且只发起一次加载请求。
- **回归验证**：`npm run build`、`npm run typecheck` 以及改动包的定向 Vitest 运行。

## 6. 验收标准

1. 在 `git worktree remove --force` 后加载持久化 worktree 会话返回 `409`，带 `code: 'worktree_checkout_missing'`、`sessionId`、工作区相对 `path`，且不含绝对路径。
2. `reconcileRestoredSessionWorktree` 的所有严格完整性失败均返回类型化 `409`，各自有明确 code 且不泄露宿主机绝对路径。
3. Web Shell 在全部支持语言下显示本地化恢复提示（包含归档或重建指导），而不是通用 `500` 错误。
4. 既有类型化恢复/重置行为（`worktree_restore_unavailable`、`worktree_marker_missing`、`worktree_reset_interrupted`、`worktree_session_superseded`）保持不变。
5. Channel 投递把新冲突视为不可重试的已失效会话，而非背压。

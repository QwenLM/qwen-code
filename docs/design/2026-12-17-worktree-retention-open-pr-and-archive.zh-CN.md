# Worktree 保留策略：开放 PR 保护与归档清理开关

[English](2026-12-17-worktree-retention-open-pr-and-archive.md) | [简体中文](2026-12-17-worktree-retention-open-pr-and-archive.zh-CN.md)

**状态**: 已实现
**日期**: 2026-12-17

## 1. 问题陈述

高并发使用 daemon 的用户会同时维护数十个 PR 会话。基于数量的 worktree 保留策略（`worktree.maxRetained`）目前会跳过活跃、置顶与 cron 绑定会话，但不会保护拥有开放 PR 的会话，因此配额用满后仍可能误删仍在使用的 PR checkout。把 `worktree.maxRetained` 设为 `0` 可以避免误删，但也会同时关闭已归档会话的 worktree 清理，导致 checkout 长期滞留。Web Shell 的删除确认弹窗目前也未说明 worktree 的处理方式，用户既不了解删除为何可能需要数秒，也不清楚脏 checkout 为何会留在磁盘上。

## 2. 当前状态

- `packages/cli/src/serve/server/worktree-retention.ts` 负责发现工作区保留作用域、收集未置顶/未绑定候选、交由 `worktree-retention-priority.ts` 排序，并在删除前抓取快照。`maxRetained === 0` 会在作用域发现前直接退出，并被当作无条件的关闭开关。
- `packages/cli/src/serve/server/worktree-retention-priority.ts` 已通过 `readSessionPrsDetailed` 读取持久化的 `<sessionId>.pr.json` sidecar，以降低干净且 PR 已终结会话的保留层级，但拥有开放 PR 的会话既未被排除出候选，也未被排除出活跃配额。
- 归档 worktree 仅在 `worktree.maxRetained > 0` 时回收；目前无法在冻结活跃配额的同时继续回收归档 checkout。
- Web Shell 的删除确认弹窗只渲染 `sidebar.deleteConfirmDescription` / `sidebar.bulkDeleteConfirmDescription`。

## 3. 目标与非目标

### 目标

1. 保护拥有开放非评审 PR（`source !== 'review'`、`state === 'open'`）的会话不被保留清扫驱逐，并且不占用 `maxRetained` 配额。
2. 通过可选的布尔设置 `worktree.cleanArchived`（默认 `false`），允许在 `maxRetained === 0` 时继续回收已归档 worktree。
3. 当删除目标中存在存活托管 worktree 时，在 Web Shell 单条及批量删除确认弹窗中用简洁文案说明 worktree 清理行为。

### 非目标

- 保留清扫期间不进行任何网络或 GitHub API 调用；PR 状态只来自持久化 sidecar。
- `worktree.cleanArchived` 未设置或为 `false` 时，`worktree.maxRetained: 0` 行为保持不变。
- 不新增删除或归档接口；现有清理归属校验与快照保护不变。

## 4. 方案设计

### 4.1 开放 PR 保护（`worktree-retention-pr-guard.ts`）

新增同级模块导出 `hasOpenOwnedSessionPr(worktreeSidecarPath, sessionId)`：在与会话 worktree sidecar 同目录推导 `<sessionId>.pr.json`，通过 `readSessionPrsDetailed` 读取（与 session-list 相同的本地 sidecar 读取器，零网络调用）。只要任一持久化绑定满足 `state === 'open'` 且 `source !== 'review'`，即视为受保护。sidecar 不存在视为不受保护；sidecar 存在但损坏或不可读时按保守策略保留，避免无法判定的绑定导致开放 PR checkout 被回收。

`worktree-retention-priority.ts` 在归档候选驱逐中过滤受保护会话；当活跃候选超过 `maxRetained` 时，将其排除出活跃排序与配额计数。活跃候选本身未超配额时不新增 PR sidecar 探测，维持既有的零探测约定。删除路径在持有归属锁时以及物理删除前都会重新检查该守卫，与置顶会话围栏保持一致。

### 4.2 `worktree.cleanArchived` 设置

`worktree.cleanArchived` 为布尔设置（默认 `false`，user 与 workspace 可写，设置面板可见），加入设置 schema、工作区设置服务（`WEB_SHELL_SETTINGS` 与客户端别名）及 Web Shell 全部设置语言表。`worktree-retention-settings.ts` 接管设置读取，并校验该值为布尔类型。

当 `maxRetained === 0 && cleanArchived === false` 时，保留清扫完全保持原有关闭行为。当 `maxRetained === 0 && cleanArchived === true` 时：

- 作用域发现与共享调度器将工作区视为已启用清扫，清扫周期照常运行；共享根协调接受通过正配额或 `cleanArchived` 选择加入的持有者。
- 排序只选择归档候选（绝不动活跃会话），仍应用开放 PR 保护、置顶/cron 保护、快照抓取与归属围栏。
- 每次删除都会在锁内重新读取设置；清扫途中关闭 `cleanArchived` 会返回 `disabled` 并终止清扫。

当 `maxRetained > 0` 时，归档驱逐行为不变，`cleanArchived` 不生效。

### 4.3 Web Shell 删除确认

新增同级辅助模块 `session-delete-worktree-hint.ts`，导出 `hasLiveManagedWorktree`（存在 `worktree.path` 且不存在 `worktree.worktreeRemoved`）与 `hasAnyLiveManagedWorktree`。单条删除弹窗在目标拥有存活 worktree 时展示次级说明行；批量删除弹窗在至少一个选中会话拥有存活 worktree 时展示。文案以 `sidebar.deleteConfirmWorktreeHint` 键加入 Web Shell 全部五种语言，说明干净的托管 worktree 会自动删除，而存在未提交改动的 worktree 会保留在磁盘上。

## 5. 验证计划

- `packages/cli/src/serve/server/worktree-retention-open-pr.test.ts`：开放自有 PR 的保护与配额排除、merged/closed 仍可驱逐、仅 review 开放绑定不阻挡、`maxRetained=0` 且 `cleanArchived=false` 保留归档 worktree、`maxRetained=0` 且 `cleanArchived=true` 驱逐合规归档 worktree 同时保留活跃/开放 PR/置顶/cron 会话、非法设置拒绝，以及包含缺失/终结/评审/损坏 sidecar 的守卫直测。
- 既有保留测试套件（`worktree-retention*.test.ts`）按新的保护语义更新，并保持旧 `maxRetained=0` 关闭行为用例不改断言。
- `packages/cli/src/serve/routes/workspace-settings.worktree-clean-archived.test.ts` 与 `workspace-settings-i18n.test.ts` 覆盖 schema 暴露、布尔校验、作用域与多语言完整性。
- Web Shell 测试：`settings.test.ts` 别名单与 `WebShellSidebar.worktree-lifecycle.test.tsx` 覆盖辅助函数以及单条/批量删除弹窗提示的展示与隐藏。

## 6. 验收标准

1. 拥有开放非评审 PR sidecar 的会话绝不会被选入保留驱逐，且不占用 `maxRetained` 名额。
2. 仅有 merged/closed 或仅 review 开放 PR 绑定的会话仍可被驱逐。
3. `worktree.maxRetained: 0` 且 `worktree.cleanArchived: false`（默认）时，保留清扫不驱逐任何 checkout。
4. `worktree.maxRetained: 0` 且 `worktree.cleanArchived: true` 时，合规归档 worktree 会被抓取快照并驱逐，同时活跃会话、置顶/cron 会话及开放 PR 会话得到保留。
5. Web Shell 删除确认仅在至少一个目标会话拥有存活托管 worktree 时展示简洁的 worktree 影响说明，并完成五种语言本地化。

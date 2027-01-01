# Swarm 离线 Dream 整合至 Git 团队记忆设计方案

> English version: [2026-12-31-swarm-offline-dream-consolidation.md](./2026-12-31-swarm-offline-dream-consolidation.md)

## 1. 背景与范围

Daemon-first Swarm 编排器（`packages/serve/src/swarm/`，由 #22615 合入，并由 PR #23379 与 PR #23391 扩展）目前仅将已结束的 Swarm 运行结果以原始 `board.jsonl` 与 `plan.json` 文件归档在会话运行时目录下，原始日志无法跨会话沉淀为共享的团队知识。

本设计覆盖 #23370 的 **Wave 3 — PR 3c**：

1. **Swarm 停止后的异步 Dream 整合**：在 `stopSwarm()` 完成后异步触发，不阻塞停止响应，将最终固化的 Swarm 产物（`board.jsonl`、`plan.json`、`meta.json`）提炼为结构化团队记忆条目（已解决的 `FAIL` 约束、带明确 `basis` 的已验证 `FACT` 帖子，以及 `verificationState: "passed"` 的已完成计划任务项）。
2. **隔离 Git Worktree 与 `--ff-only` 合并安全**：所有 Dream 写入、格式校验、密钥扫描、索引重建（`MEMORY.md`）与提交操作均严格在临时隔离的 Git worktree 内执行（`carryDirtyState: false`、`safeGitExecution: true`）。最终仅通过 `git merge --ff-only` 合并回主工作区；任何校验失败、主工作区团队记忆存在未提交改动、分支切换或分支分叉都会安全跳过或报告冲突，绝不破坏或篡改现有团队记忆。
3. **配置门控**：整合功能默认关闭（显式开启）。Swarm 停止时自动执行须同时满足 `experimental.swarm === true`、`memory.enableTeamMemory === true` 与 `experimental.swarmDreamConsolidation.enabled === true`（或在 `experimental.swarm` 与 `memory.enableTeamMemory` 均开启时通过激活参数 `dreamConsolidation.enabled` 显式开启）。

遵循 #23370 的 triage 建议，可选的薄层 `packages/qwen` `AppPlugin`（终端原生 `/swarm` 转发）不与本 PR 捆绑，以便 Dream 的 Git 合并安全改动可以独立评审和回滚。

## 2. 架构约束

1. **对 `packages/harness/` 零侵入** —— 不修改 Harness 内部任何文件。
2. **不修改 `packages/core/`、`packages/cli/` 或 `packages/acp-bridge/`** —— 直接复用 core 已有的记忆格式校验、密钥防泄漏扫描、确定性团队索引重建与安全无执行 Git worktree 工具。
3. **工作区配置隔离** —— `session-swarm.ts` 通过 `readSettingsSnapshot` 按工作区读取 `experimental.swarm`、`memory.enableTeamMemory` 与 `experimental.swarmDreamConsolidation`，不向 daemon 全局 `process.env` 泄漏工作区 `.env`。
4. **不静默推送远端** —— 后台 Swarm 停止触发的整合仅执行本地 `--ff-only` 合并提交；远端同步继续由显式的 `team-memory-sync` 生命周期流程控制。

## 3. 详细设计

### 3.1 产物提炼（`distillSwarmArtifacts`）

实现位于 `packages/serve/src/swarm/swarm-dream.ts`，按优先级从固化产物中提取已验证知识，受 `maxEntries` 上限控制（默认 `20`，范围 `1..50`）：

- **已解决的 `FAIL` 约束**：筛选 `messageType === "fail"` 且其 `seq` 被后续帖子通过 `resolvesFailSeqs` 标记为已解决的记录，输出 `type: feedback`、`category: common_pitfall`，在 `Why:` 中记录失败依据、在 `How to apply:` 中记录已验证的解决方式。未解决的 `FAIL` 不会被错误沉淀。
- **已验证的 `FACT` 帖子**：筛选带非空 `basis` 的 `messageType === "fact"` 帖子，输出 `type: project`、`category: important_decision`。
- **已验证的计划产出**：筛选 `status === "done"` 且 `verificationState === "passed"` 的计划工作项，输出 `type: project`、`category: task_summary`。

所有 frontmatter 通过 `yaml.stringify` 序列化并结合 `renderAutoMemoryBody` 渲染，同时暴露可选的 `SwarmDreamDistiller` 扩展钩子以便后续接入 LLM 提炼器并复用同一套校验与 `--ff-only` 安全管线。

### 3.2 校验、密钥扫描与符号链接防护

在创建任何 Git worktree 之前，先对每条候选记忆执行检查：

- 相对路径必须严格位于 `.qwen/team-memory/` 内，以 `.md` 结尾，禁止 `..` 或控制字符，且禁止覆盖 `MEMORY.md`。
- 文档必须通过 `validateStructuredAutoMemoryDocument` 结构化校验。
- 文档内容必须通过 `checkWorkspaceTeamMemorySecrets` 密钥扫描；命中敏感凭据的条目将被拒绝（计入 `rejectedSecretCount`），绝不落盘或提交。

在隔离 worktree 内写入时，逐级使用 `lstat` 检查目录链禁止符号链接穿越，使用 `atomicWriteFile(..., { noFollow: true })` 写入文件，通过 `rebuildTeamAutoMemoryIndex` 重建确定性 `MEMORY.md`（内置 `TeamMemoryRootSecurityError` 防符号链接逃逸），并在暂存前对已落盘文件执行二次校验。

### 3.3 隔离 Worktree 与 `--ff-only` 合并安全

1. 只读预检确认工作区为 Git 仓库、存在有效 `HEAD`、未处于 detached HEAD、`.qwen/team-memory/` 未被 `.gitignore` 忽略，且主工作区 `.qwen/team-memory/` 无未提交改动。
2. 基于 `baseSha` 通过 `GitWorktreeService` 创建临时隔离 worktree 与临时分支 `swarm-dream/<hash>-<nonce>`，固定开启 `carryDirtyState: false` 与 `safeGitExecution: true`（禁用仓库 hooks、filters 与非 file 协议）。
3. 仅暂存并提交 `.qwen/team-memory/`（`--no-gpg-sign`），并用 `git diff-tree` 校验提交内容不包含任何 `.qwen/team-memory/` 之外的文件。
4. 合并前再次确认主工作区当前分支未切换且 `.qwen/team-memory/` 干净，随后执行 `git merge --ff-only <branchName>`。
5. 若遇到并发提交导致分支分叉、主工作区团队记忆变脏、分支切换或中止信号，返回 `status: "conflict"` 或 `"skipped"`，主工作区团队记忆及无关未提交修改保持原样。
6. 在 `finally` 中始终清理临时 worktree、exclude 规则与临时分支。

### 3.4 异步生命周期与持久化

- `SwarmOrchestrator.stopSwarm()` 立即返回 `{ stopped: true }`，并在满足工作区配置策略时将 Dream 整合异步排入按工作区串行化的队列（`dreamQueue`）。
- 整合结果持久化到 `<swarmDir>/dream.json`，在持久化快照 `SwarmSnapshotResponse.dream` 中可读，并通过 SSE `swarm_updated` 广播 `reason: "dream_<status>"`。
- `SwarmOrchestrator.dispose()` 会中止进行中的整合任务并等待清理完成，确保 daemon 关闭时无残留 worktree 或临时分支。

## 4. 验收标准

- Swarm 停止后，Dream 整合在隔离 Git worktree 中异步执行且不阻塞停止响应。
- 提炼结果覆盖已验证 `FACT`、已解决 `FAIL` 约束与 `verificationState: "passed"` 工作项，通过结构化记忆校验与密钥扫描，并重建 `.qwen/team-memory/MEMORY.md`。
- 严格通过 `--ff-only` 合并回主仓库；分支分叉、主工作区团队记忆存在未提交修改、校验失败、密钥命中或符号链接逃逸均不改动主工作区团队记忆，并彻底清理临时 worktree 与分支。
- 严格遵守 `experimental.swarm`、`memory.enableTeamMemory` 与 `experimental.swarmDreamConsolidation` 配置且不泄漏工作区 `.env`，`packages/harness/` 改动文件数为 0。

## 5. 后续工作

- 可选的薄层 `packages/qwen` `AppPlugin`（经 ACP `extMethod` 转发终端原生 `/swarm` 命令，按 #23370 triage 建议独立拆分提交）。

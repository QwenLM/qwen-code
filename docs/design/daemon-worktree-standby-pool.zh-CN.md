# Daemon Worktree 后台预热池与快速路径配置

[English](daemon-worktree-standby-pool.md) | [简体中文](daemon-worktree-standby-pool.zh-CN.md)

状态：已实现（S1 切片）

## 问题背景

在大仓库及多工作树环境下（本机 daemon 实测 ~15,077 个 tracked files、~570 个 worktrees），Web Shell 93% 的 `POST /session` 请求携带 `worktree` 隔离参数。端到端会话创建耗时为 P50 6.18s / P90 9.47s / Max 24.16s，其中约 98% 耗在 `POST /session` 同步执行 `git worktree add`（而同仓库不建 worktree 的热创建仅 ~750–888ms）。此外，`GitWorktreeService.configureHooksPath` 每次建树都会调用 `git rev-parse --git-common-dir` 和 `git config --local core.hooksPath` 子进程，即使本地 git config 已明确配置 `core.hooksPath`。

## 目标与范围边界

### 本切片范围（S1）

- 为可信本地 git 工作区引入有界、惰性的后台 standby worktree 池（`WorktreeStandbyPool` / `WorktreeStandbyPoolManager`）。
- 为 `configureHooksPath` 增加本地 git config 文件快速路径，并保留 `.standby-` 目录前缀，确保 standby 工作树不暴露给用户界面且与用户 slug 互斥。
- 以最小增量接入 `POST /session` 与工作区/daemon 生命周期，领用失败时透明 fail-open 回退既有 `GitWorktreeService.createUserWorktree`。

### 范围之外

- ACP `session/new` / `session/cd` 协议侧改造（S2）。
- Web Shell 前端改动（S3/S4）。

## 架构与详细设计

### 1. 保留前缀与 `configureHooksPath` 快速路径

- `packages/core/src/services/git-worktree-hooks-fastpath.ts` 定义 `STANDBY_WORKTREE_PREFIX = '.standby-'` 与 `isStandbyWorktreeName(name)`。由于 `GitWorktreeService.validateUserWorktreeSlug` 本身拒绝所有 `.` 开头的名称，standby 目录与用户命名及临时 `agent-<7hex>` slug 严格互斥。
- `GitWorktreeService.listWorktrees` 跳过 `.standby-*` 目录；`GET /workspaces/:workspace/git/worktrees` 过滤托管目录下以 `.standby-` 开头的工作树，避免向前端暴露内部预热树。
- `readLocalGitHooksPathFast(worktreePath)` 直接读取 `.git` / `commondir` 定位并解析 `<commonDir>/config`（上限 256 KiB）：
  - 若 `[core]` 存在非空 `hooksPath`，且文件不含 `[include]`、`[includeIf]`、`[extensions] worktreeConfig`、反斜杠转义/续行或异常节头，`configureHooksPath` 零 `git config` 子进程直接返回。
  - 若在同样安全前提下确定未配置，跳过读取子进程直接写入。
  - 凡存在任何无法 100% 判定的指令或语法，透明回退原有 `git config --local core.hooksPath` 子进程逻辑。

### 2. Standby Worktree 池（`packages/cli/src/serve/worktree-standby-pool.ts`）

- **有界与惰性**：每个可信本地工作区默认容量 `1`（`DEFAULT_WORKTREE_STANDBY_POOL_SIZE = 1`），支持 `size: 0`（`worktreeStandbyPoolSize: 0`）关闭。daemon 启动阶段绝不执行 git 预热，仅在首次 `POST /session { worktree }` 完成后（或显式调用 `warm()`）异步后台补充。
- **预建门控与退避**：
  - `isOverloaded()`（CPU 负载 / 事件循环延迟准入监控）或 `isDiskConstrained()`（磁盘水位 `warning` / `critical`）为真时静默跳过。
  - 在路由边界跳过 SSH 工作区与不可信工作区。
  - 遇到非 git 仓库、无提交的 unborn HEAD、root containment 校验失败或 git 错误时静默放弃并指数退避（10s 起步，上限 5min），不刷屏报错。
- **Detached 预建方式**：
  - 在 `<worktreesDir>/.standby-<8hex>` 上执行 `git worktree add --detach <standbyPath> <headCommit>`，不占用任何用户分支名。
  - 调用 `ensureWorktreesGitignored(standbyName)`（并在迁移/清理时清除自定义 root 的逐条 exclude 规则），保证默认 `.qwen/worktrees` 与自定义 `worktree.root` 下主工作区 `git status` 始终干净。
- **领用不变量（`claim(...)`）**：
  - **并发互斥**：通过同步 `entries.shift()` 分配 standby，确保并发请求绝不会双领同一个 standby；`claimingSlugs` 防止同 slug 重入。
  - **绝不覆盖已有分支/目录**：在弹出 standby *之前*校验 slug、root containment、目标目录 `<worktreesDir>/<slug>` 尚不存在，以及命名分支模式下 `worktree-<slug>` 分支尚不存在，并在修改 ref / 移动前再次复检。
  - **活性与洁净校验**：检查 `isRegisteredLinkedWorktree` 及 `git status --porcelain --untracked-files=all` 为空。
  - **HEAD 同步与原子迁移**：
    - 命名分支模式：执行 `git checkout -b worktree-<slug> <targetCommit>`（绝不使用 `-B`）。
    - Detached 模式（`POST /session`）：若 standby HEAD 与 `<targetCommit>` 不一致或非 detached，执行 `git checkout --detach <targetCommit>`。
    - 使用 `git worktree move <standbyPath> <finalPath>` 原子迁移目录并更新双向 `.git` 指针。
  - **后置步骤**：best-effort 补跑 `configureHooksPath` 与可选 `symlinkConfiguredDirectories`；`carryDirtyState: true` 时复用 `GitWorktreeService.carryDirtyStateToWorktree`，保持与冷建一致的脏状态迁移与拒绝语义。
  - **Fail-open 回退**：任意步骤失败均尽力清理损坏的 standby（以及仅由本次 claim 新建的分支）并返回 `null`，由调用方无缝回退 `createUserWorktree`。
  - **自动补池**：领用成功后重置退避并异步触发下一轮 `warm()`。
- **生命周期清理**：
  - 首次 `warm()` 时自动清理上次 daemon 异常退出遗留的 `.standby-*` 目录。
  - `dispose()` / `disposeWorkspace()` / `disposeAll()` 中止在飞预热子进程、等待在飞领用完成，并以 `git worktree remove --force`（失败兜底 `fs.rm` + `git worktree prune`）清理全部 `.standby-*` 目录与自定义 exclude 规则。

### 3. Daemon 接入点

- `packages/cli/src/serve/routes/session.ts`：`POST /session` 对可信本地工作区优先调用 `worktreeStandbyPools.claimForWorkspace(...)`，miss 时回退 `createUserWorktree`，冷建成功后异步调用 `warmForWorkspace(...)`。
- `packages/cli/src/serve/server.ts` 与 `packages/cli/src/serve/run-qwen-serve.ts`：常驻 daemon（`manageScheduledTaskSessions: true`）默认容量 `1`；直接调用 `createServeApp` 的单测/嵌入式场景默认 `0`（可通过 `worktreeStandbyPoolSize` 或注入 `worktreeStandbyPools` 开启）。工作区移除（`onWorkspaceRemoved` + 运行时 drain 钩子）调用 `disposeWorkspace`，daemon 退出 drain 调用 `disposeAll`。

## 风险与应对

- **主仓 HEAD 推进导致 standby 过旧**：`claim()` 始终解析目标 `baseCommit` / `baseBranch` / `HEAD` 并检出同步到 `<targetCommit>`，确保内容完全一致且无脏残留。
- **进程崩溃遗留 `.standby-*`**：新池首次 `warm()` 与 `dispose()` 均会清扫遗留目录。
- **超大文件体积门禁**：将快速路径解析与 standby 池抽到独立模块，确保 `gitWorktreeService.ts`、`server.ts`、`session.ts` 与 `run-qwen-serve.ts` 的净增严格控制在 +30 行上限内。

## 验证与验收标准

- 新增独立专题单测 `packages/core/src/services/git-worktree-hooks-fastpath.test.ts` 与 `packages/cli/src/serve/worktree-standby-pool.test.ts`（基于真实 `git init` 仓库）：覆盖惰性预热、命名与 detached 领用及 HEAD 推进同步、已有分支/目录拒绝且不消耗健康 standby、并发领用互斥、损坏 standby 自动清理并回退冷建、过载/磁盘/非 git 门控、脏状态 carry 与符号链接、`dispose()` 与重启遗留清扫、worktree 列表路由过滤，以及 `configureHooksPath` 快速路径与 `[include]` 回退。
- `@qwen-code/qwen-code-core` 构建、相关包 `typecheck`、`node scripts/ts-file-size-ratchet.mjs` 及改动文件 `prettier --check` 全部通过。

# Worktree 会话跨 Workspace 搬迁与 Web Shell 搬迁体验增强

[English](2026-12-23-move-worktree-session-and-web-shell-ux.md) | [简体中文](2026-12-23-move-worktree-session-and-web-shell-ux.zh-CN.md)

状态：accepted

## 背景与问题

既有 `session_move_v1`（见 [2026-11-30-move-session-between-workspaces.zh-CN.md](2026-11-30-move-session-between-workspaces.zh-CN.md)）会拒绝所有存在 `<sessionId>.worktree.json` 的会话，Web Shell 也会对全部 worktree 绑定会话隐藏「移动到 workspace…」菜单项。在以 Git worktree 隔离为主的工作流下，几乎所有代码仓会话都绑定了 worktree，导致用户在实际使用中根本看不到搬迁入口——即便是在同一仓库的多个本地 checkout（linked worktree 或独立克隆）之间也无法搬迁。

同时，Web Shell 现有的搬迁体验在多 workspace 场景下存在三处明显缺口：

1. `MoveSessionDialog` 是平铺按钮列表，workspace 较多时缺少搜索过滤框。
2. 侧栏多选模式支持批量置顶、归档、删除，但不支持批量搬迁。
3. Sessions Overview（总览页的桌面端行操作、桌面端批量栏、移动端操作抽屉与移动端批量抽屉）完全没有搬迁入口。

## 目标

- 通过 `POST /session/:id/move` 支持搬迁空闲的 worktree 会话，由新增 capability `session_move_worktree_v1` 声明。
- **同仓库 workspace 之间**（包括共享 `--git-common-dir` 的 linked checkout，以及同一仓库的独立 clone）：在目标 workspace（包括作为仓库子目录的 workspace）下新建受管 worktree，完整迁移分支（无冲突时）、独占提交、分别保留暂存区与工作区改动、文件删改为目录的变更以及 untracked 文件，将会话（以及 cwd 位于该 worktree 内的后代会话）绑定到新 worktree，并在目标会话发布成功后清理源 worktree。目标 workspace 等于或位于源 worktree 内、源 worktree 存在迁移无法携带的状态（非一次性 ignored 文件、隐藏索引位、暂停中的 Git 操作、已初始化的 gitlink/submodule），或 untracked 条目枚举/复制失败或无法表示（例如嵌套 Git 仓库目录）时，拒绝并返回 `worktree_conflict`。复制前记录源 checkout 快照，复制后与清理前均复核；复制后任意改动都会保留源 worktree 并回报 `preservedWorktreePath`，删除分支时以预期旧 SHA 为条件。
- **跨不同仓库**（或目标不是 Git 仓库，或源 worktree 已删除/不存在）：退化为仅搬迁对话历史，会话落在**目标 workspace 根目录**（`cwd = target.projectRoot`）且不携带 `.worktree.json`。若源 worktree 干净（`worktreeHasWork` 判定无 tracked/untracked/ignored 条目、无隐藏索引位、无暂停操作、无 submodule 内容）、无未合入提交且内部没有其他已注册 workspace，则自动清理；否则仅移除 session marker、保留源目录不动，并在响应中返回 `worktreeOutcome: 'detached_kept_source'` 与 `preservedWorktreePath`。
- **Web Shell 体验增强**：
  - 当 daemon 广播 `session_move_worktree_v1` 时，对 worktree 会话放开「移动到 workspace…」。
  - 为 `MoveSessionDialog` 增加目标 workspace 搜索过滤框，并同时支持单会话与批量模式。
  - 在侧栏多选底部操作栏新增批量「移动」按钮。
  - 在 Sessions Overview 的桌面端与移动端补齐单会话与批量搬迁入口。

## 非目标

- 搬迁忙碌中、已归档、managed 引擎、虚拟 subagent、Channel 来源、绑定定时任务或带有源 workspace 上传附件的会话。
- 在独立克隆的目标仓库中覆盖已存在的同名冲突分支。
- 跨不同仓库搬迁时静默丢弃未提交改动或未合并提交。
- Managed 模式等价实现（`session_move_worktree_v1` 标记为 `NO_MANAGED_EQUIVALENT`）。

## 设计方案

### 1. 能力声明

- 在 `SERVE_CAPABILITY_REGISTRY`（`packages/sdk-typescript/src/daemon/capabilities.ts`）、`DAEMON_CHAT_CAPABILITY_MAP`（`packages/web-shell/client/daemon/chat-capabilities.ts`）和 `CAPABILITY_PARITY`（`NO_MANAGED_EQUIVALENT`）中新增 `session_move_worktree_v1`。
- 连接未广播 `session_move_worktree_v1` 的旧版 daemon 时，Web Shell 继续对 worktree 会话隐藏搬迁入口，保证前后端兼容。

### 2. Core 存储层支持（`packages/core`）

- 扩展 `SessionMoveRefusal`，新增 `'worktree_conflict'` 与 `'worktree_occupied'`。
- 为 `SessionMoveOptions`（`moveSessionToProject` 与多会话 `moveSessionsToProject` 共用）增加 `relocations?: ReadonlyMap<string, SessionMoveRelocation>`，每条为 `{ cwd: string; worktreeSession: WorktreeSession | null }`：
  - `cwd` 写入会话转录首条记录与 cwd sidecar（默认 `target.projectRoot`）；
  - `worktreeSession` 非空时在删除源文件前于目标端写入新的 `<sessionId>.worktree.json`；为 `null` 时不在目标端写 worktree sidecar，并在发布成功后删除源端 sidecar；当源/目标 chats 目录相同（共享存储）时原地改写或删除 sidecar；
  - map 中没有条目的会话维持原有 worktree 拒绝（`worktree`）并落在目标根目录。
- `assertSessionMoveSupported(..., { allowWorktree })` 允许跳过被 relocation 覆盖会话的 worktree sidecar 拒绝检查。
- 目标 worktree sidecar 在提交同步阶段写入；若目标发布回滚，则同步清理 sidecar，保证转录与 worktree 绑定原子一致。

### 3. Daemon worktree 搬迁协调（`packages/serve/src/server/session-move-worktree.ts`）

`moveDaemonSession` 已按会话组搬迁（`sessionIds`：请求根会话及其后代），并带逐会话忙碌/渠道守卫。worktree 搬迁对组内每个持有合法 `<sessionId>.worktree.json` 的会话执行：

1. **源 worktree 已删除或磁盘不存在**（`sidecar.worktreeRemoved !== undefined` 或 `worktreePath` 不存在）：
   - 仅搬迁对话到目标 workspace 根目录（`relocation.cwd = target.projectRoot`、`worktreeSession = null`），返回 `worktreeOutcome: 'detached_missing_source'`。
2. **活跃源 worktree**：
   - 使用 sidecar 路径前先做归属校验：存在 `sidecar.workspaceCwd` 时必须解析到源 workspace，`sidecar.originalCwd` 必须解析到源 workspace 或其仓库顶层，checkout 必须是严格位于托管 worktree 根（当前 `worktree.root` 或默认 `.qwen/worktrees`）内的 linked worktree（而非仓库主工作树），所有活跃的工作树都必须有属于本会话的合法 `.qwen-session` 标记，旧版 sidecar 也适用。删除工作树或释放标记前再次确认归属。任何不匹配均在任何破坏性操作前以 `worktree_conflict`（`409`）拒绝，marker 缺失或归属他人时返回 `worktree_occupied`。
   - 检查 worktree session marker（`readWorktreeSessionMarkerStrict`）：若被其他会话占用，拒绝并返回 `worktree_occupied`（`409`）。
   - 通过 `getRegisteredWorktreeBranch` 获取真实分支与 `headCommit`，并检查是否存在未解决合并冲突（`git ls-files -u`）：若存在 unmerged index，拒绝并返回 `worktree_conflict`（`409`）。
   - 在同仓库迁移前，检查源 worktree 是否存在脏状态迁移无法携带的状态（`worktreeHasWork(..., { uncarriedOnly: true })`：非一次性 ignored 条目、`assume-unchanged`/`skip-worktree` 等隐藏索引位、intent-to-add（`git add -N`）条目、暂停中的 merge/rebase/cherry-pick/revert/bisect 操作、已初始化 gitlink，以及被跟踪文件祖先目录中隐藏的嵌套 `.git` 条目），并拒绝真实路径等于源 worktree 或位于其内部的目标 workspace。若存在则以 `worktree_conflict`（`409`）拒绝，确保移除源 checkout 不会静默丢失这些状态。
   - 判定源 worktree 与目标 workspace 的仓库关系：
     - `shared_common_dir`：两者 `git rev-parse --git-common-dir` 的 realpath 相同。
     - `separate_clone`：两者都是 Git 仓库但 common dir 不同，且根提交（`rev-list --max-parents=0 HEAD`）存在交集，或在浅克隆场景下归一化 `origin` URL 一致。归一化键包含协议、用户、主机、有效端口（缺省时取协议默认端口）与路径，因此不同协议、用户或端口的远端保持为不同仓库。
     - 本地远端使用相对路径时，始终以 Git 工作树根目录为起点，即使工作区是其子目录。保留 POSIX 文件名中的反斜杠。
     - 若源分支名以短横线开头，拒绝独立克隆间的迁移并返回 `worktree_conflict`，防止 Git 将分支名解析为命令选项。
     - `different_repo`：目标不是 Git 仓库或属于不同仓库。
   - **同仓库（`shared_common_dir`）**：
     - 将目标 `GitWorktreeService` 锚定在目标 workspace 根目录（而不是仓库顶层目录），使作为仓库子目录的 workspace 在 `<workspace>/worktree.root` 下获得 worktree，并让搬迁后的 cwd 仍位于目标工程内。
     - 在目标 workspace 的 `worktree.root` 下分配不冲突的 slug（合法时优先复用 `sidecar.slug`，冲突时追加数字后缀）。
     - 复制前记录源 checkout 状态快照（HEAD、分支、暂存 diff、工作区 diff、untracked 条目身份），并在快照后立即核对 HEAD 与分支仍等于预检计划的 `headCommit`/`sourceBranch`，不一致即抛 `worktree_conflict`。快照与迁移 diff 统一固定 `--no-ext-diff --no-textconv -U3 --src-prefix=a/ --dst-prefix=b/`，避免 `diff.noprefix` 或 `diff.mnemonicPrefix` 等仓库配置改写路径前缀。
     - 基于 `headCommit` 创建 detached 目标 worktree，并复用统一的 fail-closed 携带路径（以 `git apply -p1` 分别恢复暂存与工作区 patch、处理文件删改为目录、复制 untracked）；复制后校验目标暂存改动路径、工作区改动路径与 untracked 集合均与源一致，不一致抛 `worktree_conflict` 并回滚目标。若创建或携带失败则源端毫发无损并回滚目标 worktree。
     - 复制后复核源快照仍一致，再写入独占 session marker。
     - 构造新的 `WorktreeSession` sidecar（`slug`、`worktreePath`、`worktreeBranch`、`originalCwd` 为目标 workspace 根目录、`workspaceCwd` 为目标 workspace 根目录、`originalBranch`、`originalHeadCommit`、`worktreeBase`）。
     - 通过 `source.moveSessionsToProject(persisted, target, { relocations })` 原子发布整组会话与 sidecar（组内所有 worktree 会话先全部 stage，再一起 finalize）。
     - 若 `sourceBranch` 非空：先将源 worktree detach 释放分支引用，核验 `refs/heads/<sourceBranch>` 仍指向 `headCommit`，再用 `git symbolic-ref HEAD refs/heads/<sourceBranch>` 原子挂到目标 worktree，完全保留工作区与暂存区。
     - 尽力移除源 worktree 目录（不删已迁移分支），返回 `worktree` 与 `worktreeOutcome: 'migrated'`。
   - **同仓库（`separate_clone`）**：
     - 在目标仓库执行 `git fetch --no-tags <sourceWorktreeReal> HEAD`，把 `headCommit` 与全部独占提交拉入目标对象库。
     - 目标分支选择：当 `sourceBranch` 非空且目标仓不存在同名分支时创建并挂载该分支；否则保持 detached HEAD（绝不覆盖目标仓已有同名分支）。
     - 在目标 workspace 创建 detached worktree，通过 `git diff --cached --binary -U3 --src-prefix=a/ --dst-prefix=b/ HEAD`（`git apply -p1 --index`）与 `git diff --binary -U3 --src-prefix=a/ --dst-prefix=b/`（`git apply -p1`）分别保真迁入暂存区与工作区改动，同时处理文件删改为目录以及受限路径内的 untracked 文件复制，并在清理前校验目标暂存/未暂存/untracked 路径集合与源一致；枚举失败、复制失败、路径不一致、嵌套 Git 仓库目录或不支持的条目类型会在发布前抛出 `worktree_conflict`。若需命名分支则通过 `git branch` + `git symbolic-ref` 挂载。
     - 写 marker、发布目标会话与 sidecar、尽力清理源 worktree 目录（不强删非托管用户分支），返回 `worktree` 与 `worktreeOutcome: 'migrated'`。
   - **跨不同仓库（`different_repo`）**：
     - 仅搬迁对话到目标 workspace 根目录（`relocation.cwd = target.projectRoot`、`worktreeSession = null`）。
     - 检查源 worktree 是否存在任意工作状态（`worktreeHasWork` 及工作区环境 `git status --ignored=matching` 扫描以覆盖 `GIT_CONFIG_GLOBAL` excludes）、基于 `sourceWorktreeReal` 实际 `HEAD`（要求 `HEAD === headCommit`）检查是否存在除待删 slug 分支外其他 ref 不可达的提交（`for-each-ref --contains <head>`，绝不按当前 `worktree.root` 用 slug 重新拼路径）、或内部包含其他已注册 workspace、嵌套 Git worktree（`git worktree list --porcelain -z`、worktree 容器目录下的 `.git`/`.qwen-session` 检查，以及被跟踪目录祖先中隐藏的嵌套 `.git` 条目）或其他会话标记。
     - 源 worktree 干净且未受保护：尽力移除源 worktree（仅当分支 ref 仍指向预期提交 SHA 时才删除 slug 托管分支），返回 `worktreeOutcome: 'detached_cleaned_source'`。
     - 源 worktree 有改动或独占提交（或状态无法确认）：仅移除 session marker、完整保留源目录，返回 `worktreeOutcome: 'detached_kept_source'` 与 `preservedWorktreePath`。
   - 转移分支或清理源目录前，检查 `git worktree list --porcelain -z` 中的源记录。若源工作树已锁定，保留原目录和分支并返回 `preservedWorktreePath`。清理或回滚时若 Git 拒绝删除工作树，则保留该目录。
   - **清理保护**：移除已迁移源 worktree 前复核已捕获的快照、不可携带状态检查与嵌套 worktree/会话标记检查；若复制后出现任何改动，或源 worktree 内含其他已注册 workspace 或嵌套 worktree，则保留源目录、移除其 session marker、回报 `preservedWorktreePath`，且共享分支留在保留源时目标保持 detached。删除分支始终以实际迁入目标的 `plan.headCommit` 作为 CAS 旧值（`update-ref -d refs/heads/<branch> <plan.headCommit>`），绝不用更晚的快照或分支当前位置。
   - **后代会话**：组内没有自身 sidecar、且转录首条记录 cwd 位于被迁移源 worktree 内的会话，会跟随父 worktree 重定位到目标 worktree 下对应路径，而不是落在目标 workspace 根目录。
   - 部分回滚后，保留目标会话记录仍引用的工作树和对应的新 sidecar。后代会话的工作目录位于 `..cache` 这类子目录时，仍需保留祖先工作树。按逆序清理不再被引用的目标工作树。仅当对应工作树已删除且分支仍指向迁移时的提交，才删除本次新建的目标分支。
   - **聚合响应**：组搬迁保留 `movedSessionIds`，并在任意会话存在 worktree 处置时补充请求根会话的 `worktree` / `worktreeOutcome` 及首个 `preservedWorktreePath`（优先根会话）。

### 4. Web Shell 体验增强（`packages/web-shell`）

- 抽离共享函数 `packages/web-shell/client/utils/session-move-targets.ts`，供 `WebShellSidebar` 与 `SessionOverviewPanel` 复用。
- 两个批量移动入口都在各自的工作区内优先移动已选中的祖先会话。即使中间会话未选中，也会沿已加载的父子关系查找祖先。跳过 `movedSessionIds` 中已移动的后代。若祖先移动失败，保留整组选择以便重试。切换 daemon 或客户端时停止后续请求。仅当迁移的会话仍是当前会话且导航未改变时，才跟随到目标工作区。
- 增强 `MoveSessionDialog`：
  - 顶部新增搜索输入框，按 workspace 显示名或路径实时过滤；
  - 支持单会话与批量会话标题/计数提示、运行中或其他不可移动已选会话的跳过数量说明，以及 worktree 搬迁行为说明。多源批量搬迁时，已位于所选目标 workspace 的已选会话按已就位跳过。
- 侧栏（`WebShellSidebar`）：
  - 在 `session_move_worktree_v1` 开启时对 worktree 会话放开「移动到 workspace…」，并保留 main 引入的拖拽搬迁与 `movedSessionIds` 跟踪；
  - 在多选底部栏新增批量「移动」按钮，串行执行搬迁、保留失败项、刷新受影响的源与目标 workspace，若当前会话被移走则自动切换并重载（单条与批量共享后代会话跟踪与 daemon 身份守卫）。
- 总览页（`SessionOverviewPanel`、`OverviewMobileList`、`OverviewMobileBatchBar`）：
  - 桌面端行操作与移动端行操作抽屉补齐单会话「移动到 workspace…」；
  - 桌面端批量栏与移动端批量抽屉补齐批量「移动到 workspace…」；
  - 搬迁后刷新总览数据与涉及 workspace 缓存，如当前会话被移走则同步切换。

## 验收标准

1. 在共享 `.git` 的两个 workspace（如 linked checkout）之间搬迁 worktree 会话时，分支、独占提交、staged/unstaged 改动和 untracked 文件完整迁入目标新 worktree，并清理源 worktree。
2. 在同一仓库的两个独立克隆之间搬迁 worktree 会话时，拉取提交并迁入无冲突分支、staged/unstaged 改动和 untracked 文件。
3. 搬迁 worktree 会话到不同仓库（或非 Git 目录）时，会话落在目标根目录；源 worktree 干净时自动清理，存在 tracked/untracked/ignored 改动、隐藏索引位、暂停操作、submodule 内容或独占提交时保留目录并回报 `preservedWorktreePath`。
4. 源 worktree 已删除的会话可平滑搬迁并落在目标 workspace 根目录。
5. 源 worktree 处于合并冲突、存在迁移无法携带的状态（ignored 文件、隐藏索引位、暂停中的 Git 操作、已初始化 gitlink、被跟踪目录内嵌套 `.git`）、sidecar 路径未通过归属校验（workspace 不匹配、主工作树或托管根之外）或被其他会话占用/缺少本会话 marker 时返回 `409` 且不改动两端状态；中途失败时完整回滚新建的目标 worktree。
6. 同仓库搬迁在 slug 可用时保留 `sidecar.slug`，支持目标是仓库子目录的 workspace（worktree 创建在该 workspace 下），分别保留暂存区与工作区改动，对无法复制/嵌套的 untracked 条目 fail-closed，并将 cwd 位于迁移 worktree 内的后代会话重定位到新 worktree 路径。
7. 目标 workspace 等于或位于源 worktree 内时拒绝搬迁；即使配置 `diff.noprefix=true` 脏补丁也写入原始精确路径；快照 HEAD/分支偏离计划时拒绝 stage；含嵌套 worktree 或会话标记（含被跟踪目录内嵌套 `.git` 条目）的源 worktree 被拒绝或保留（绝不连同嵌套 checkout 一并删除）；跨仓未合并提交检查基于会话记录的实际 worktree 路径而非按 slug 重拼路径；删除分支以 `plan.headCommit` 为条件。
8. 批量搬迁 UI 按 `movedSessionIds` 去重组响应：已随父会话搬走的选中子会话不再重复请求，其选中状态被清理；被搬迁的当前会话（包括随父会话搬走但未选中的已打开子会话）在侧栏与 Sessions Overview 中都会跟随到目标工作区。
9. `MoveSessionDialog` 支持按名称或路径筛选；侧栏多选支持批量搬迁；Sessions Overview 在桌面端与移动端均支持单会话和批量搬迁。
10. 全部语言包补齐新增 i18n key，单元测试、构建与类型检查通过。
11. worktree 搬迁的 git 调用禁用 hooks、fsmonitor、diff 驱动与 clean/smudge filter，并仅允许 file 协议，避免仓库本地配置执行命令；受跟踪文件命中仓库配置 filter 的迁移会 fail closed，而不是写入原始 blob；跨仓清理把未跟踪 symlink 视为工作内容；共享目录的 worktree sidecar 与会话发布事务一同交换与回滚，幸存的目标会话保留其 sidecar；shared common dir 的目标 sidecar 仅在 finalize 真正附加分支后记录分支；部分回滚仅清理已实际回滚 move 的目标 worktree（若幸存后代仍引用祖先目标 worktree 则保留祖先）；删除前立即重新校验源 checkout，晚到改动会被保留。

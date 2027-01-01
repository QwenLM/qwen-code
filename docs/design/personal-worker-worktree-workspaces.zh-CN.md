# Personal Worker Linked Worktree 只读 Git 兼容与隔离 Worktree 工作区设计（DW5 第一期）

[English](personal-worker-worktree-workspaces.md) | [简体中文](personal-worker-worktree-workspaces.zh-CN.md)

- **状态**：进行中（切片 1 已实现）
- **基线 HEAD**：`d31941359f294514cd119f197ce2d6aedbca1c34`
- **日期**：2027-01-01
- **关联设计**：[托管 EXTERNAL 工作区只读 Git 能力支持](managed-external-workspace-git.zh-CN.md)、[Personal Worker 工作区菜单](worker-workspace-menu.zh-CN.md)

## 1. 背景与源码核实后的现状

在远端 Personal Worker 节点（如 `orangepi5plus`、`orangepi6plus`）上进行多任务并行 Dogfooding 开发时，每个注册的 Personal Workspace（`pw_*`）默认采用 `isolationClass: "session"`（`packages/worker-gateway/src/worker-service.ts:1328-1329`），由控制面按工作区粒度实施独占运行态归属（`ma_storage_owner`）。为了在不放松 `isolationClass` 为 `"workspace"` 的前提下针对同一远程仓库并行推进多个任务，需要将远程主仓派生的独立 Git linked worktree 绑定为独立的 `pw_*` 工作区。

在当前 HEAD `d31941359f294514cd119f197ce2d6aedbca1c34` 逐行核查源码后，确认存在三个直接卡点及一个极易遗漏的双链路现状：

1. **Personal Worker 的两条只读 Git 链路目前均拒绝 linked worktree**：
   - **路径 A — 托管工作区 Git v1（`POST /api/agent/web-shell/v1/workspaces/git/read`）**：经 Java `WorkspaceFileStore` / `WorkspaceGitInspector` -> `ExternalWorkspaceGitService` -> `worker-gateway` `ExternalProviderService.workspaceGit`（`packages/worker-gateway/src/provider-service.ts:799`）-> `PersonalWorkerAgent.#handleWorkspaceGit`（`packages/cli/src/worker/personal-worker-agent.ts:867`，当 `typeof body['protocolVersion'] === 'number'`）-> `runPersonalWorkerWorkspaceGit`（`packages/cli/src/worker/personal-worker-git.ts:260`）。其 `checkoutIdentity(repoRoot)`（`packages/cli/src/worker/personal-worker-git.ts:151-210`）在第 155 行强制要求 `.git` 必须是真实目录（`gitInfo.isDirectory() && (await fs.realpath(gitDir)) === gitDir`），并在第 202–208 行直接禁止 `commondir`。即便下游 `readWorkspaceGit`（`packages/serve/src/workspace-git-read.ts:871-940`）已经内置兼容 `commondir` 的只读 overlay（`buildReadOverlay`）且将 `GIT_COMMON_DIR` 固定指向该 overlay（`workspace-git-read.ts:307`），任何 linked worktree 仍会直接 fail-closed 返回 `workspace_git_scope_invalid`。
   - **路径 B — Serve 托管的 Personal Worker Git（`POST /v1/personal-workers/workspaces/:id/git`）**：经 `packages/serve/src/managed-local-worker-management.ts` -> `worker-gateway` `WorkerService.workspaceGit`（`packages/worker-gateway/src/worker-service.ts:1180`）-> `PersonalWorkerAgent.#handleWorkspaceGit`（不带 `protocolVersion` 的旧分支）-> `handleWorkspaceGit`（`packages/cli/src/worker/personal-worker-git-legacy.ts:704`）。其 `checkedPersonalGitDir`（`packages/cli/src/worker/personal-worker-git-legacy.ts:177-282`）在第 184–185 行同样要求 `.git` 必须是目录，第 209–215 行同样禁止 `commondir`；同时 `inspect()`（`personal-worker-git-legacy.ts:371-540`）将 `objects`、`refs`、`packed-refs`、`shallow`、`info/exclude`、`reftable` 直接链接自 `dir`，尚未区分主仓 `commonDir` 与 worktree 私有的 `gitDir`。
   - **为何两条链路必须同步修复**：在 `d31941359f2` 上，Web Shell 侧栏工作区菜单（`PersonalWorkerWorkspaceMenu.tsx`，来自 `#23359`）**以及**刚合入 `#23608` 的会话级 Diff 弹窗（`use-managed-git-dialog.tsx:627-661` -> `PersonalWorkerDiffDialog.tsx`）都调用 `worker-gateway-client.ts:1499` 的 `readWorkspaceGit`，实际走的是**路径 B**（`/v1/personal-workers/workspaces/:id/git`）；同时 `use-managed-git-dialog.tsx:219`（`!getWorkspaceMeta(id)`）刻意跳过 Personal Worker 工作区的 `/workspaces/git/read` 探测。若只改 `personal-worker-git.ts` 而漏掉 `personal-worker-git-legacy.ts`，Web Shell 里所有 Personal Worker linked worktree 的分支、变更计数与 Diff 弹窗仍会全部报错。
2. **缺少远程一键创建 Worktree + 自动绑定 `pw_*` 与安全清理能力**：
   - 目前用户必须手动 SSH 登录远端节点执行 `git worktree add`，再回 Web Shell 通过 `PersonalWorkerDirectoryBrowser` 手动选择目录绑定，任务结束后再手动解绑并 SSH 执行 `git worktree remove`。
   - 实际上，`WorkerService.registerWorkspace`（`packages/worker-gateway/src/worker-service.ts:1308`）已经具备完整的确定性派生与注册链路：`computePhysicalKey(tenantId, actorId, nodeId, canonicalRoot)` 与 `deriveWorkspaceId(physicalKey, registrationRevision)`（`packages/worker-gateway/src/crypto-utils.ts:72-81, 137-146`）、Java `POST /internal/managed-workspaces/v1/storage:register-external` 与 `POST /internal/managed-workspaces/v1/workspace:materialize-external`（`packages/worker-gateway/src/java-workspace-client.ts:100-144`），以及 SQLite `personal_workspaces` 持久化（`packages/worker-gateway/src/store.ts:234-253`）。
   - 同时，`ExternalStorageRegistrationController.manage`（`packages/managed-agent-server/server/src/main/java/com/alibaba/qwen/code/managedagent/api/ExternalStorageRegistrationController.java:140`）与 `ExternalWorkspaceMaterializationStore.retire`（`packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/managedagent/persistence/ExternalWorkspaceMaterializationStore.java:301-317`）已提供原子 `FOR UPDATE` 退役围栏（`POST /internal/managed-workspaces/v1/workspace:manage-external`，`operation: "remove"`），会在存在任意活跃会话、运行态绑定、槽位、未结算工具执行、活跃定时任务或子工作区时拒绝退役。
3. **Web Shell 文件大小棘轮约束**：
   - `packages/web-shell/client/components/managed/ManagedSessionsPage.tsx` 当前已达 **5,351 行**，超过 `scripts/ts-file-size-ratchet.mjs:42` 定义的 `HARD_LIMIT_LINES = 5000` 硬上限。在该文件净增超过 `+30` 行会直接阻断 `Lint & Static` CI。因此所有新增 Web Shell UI 必须拆分到 `packages/web-shell/client/components/managed/compute-nodes/` 下的独立同级组件中，保证 **`ManagedSessionsPage.tsx` 净增 0 行**。

## 2. 目标、非目标及与 Java 托管 Git 写操作 / Push 的清晰边界

### 目标

- 通过抽离单一共享布局校验模块（`personal-worker-git-layout.ts`），同时为 Personal Worker 的**两条**只读 Git 链路（`personal-worker-git.ts` 与 `personal-worker-git-legacy.ts`）补齐标准 linked worktree（`<mainRepo>/.git/worktrees/<name>` -> `<mainRepo>/.git`）的安全只读支持。
- 100% 保持既有边界与防代码执行能力：`allowedRoots` 围栏、worktree 双向指针校验、禁止 `commondir` 级联、禁止 `alternates`/`http-alternates`、禁止 `.git` 内部符号链接与特殊文件逃逸、禁用 hooks/fsmonitor/filters/网络访问、兼容 Husky 与离线 partial clone，以及兼容超过 20,000 个松散对象的大型开发者仓库且不在多 worktree 并发提交时误报 `409`。
- 设计受 `allowedRoots` 约束的远程 `worktree:create` 协议，从已有 `pw_*` 远程仓库一键创建隔离 Git worktree，并复用现有 `worker-gateway` + Java 外部存储注册流程自动绑定为新的 `pw_*` Personal Workspace（默认 `isolationClass: "session"`）。
- 设计带原子围栏且防数据丢失的 `worktree:remove` 清理协议，默认禁止删除主仓、活跃绑定工作区、Git 忙碌状态、未提交修改或未推送提交，提供显式强制确认与幂等的部分失败恢复语义。
- 在 `PersonalWorkerWorkspaceMenu.tsx` 中提供克制、无障碍、支持六语言的 Web Shell 入口，且不增加 `ManagedSessionsPage.tsx` 行数。

### 非目标及与 Java 托管 Git 写操作 / Push 的边界

以下内容明确**排除在 DW5 第一期之外**，留待后续阶段按需推进：

- **Java 托管 Git 写操作 / Commit / 分支 / Remote / Push API（面向 `EXTERNAL` 工作区）**：
  - 在 `d31941359f2` 中，`WorkspaceGitAccess.resolve`（`packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/managedagent/persistence/WorkspaceGitAccess.java:89-92`）严格限定托管 Git 写操作（`preview`、`stage`、`unstage`、`commit`、`refs`、`createBranch`、`switchBranch`、`addRemote`、`setRemote`、`removeRemote`）仅对 `"LOCAL".equals(scope.kind())`、`binding.getStorageId().matches("created-[0-9a-f]{64}")`、`!registry.isExternal(binding)` 以及持有 `ma_storage_owner` 物理围栏（`requireHeld`，第 157–170 行）的托管存储开放；同时托管 Git 变更契约（`managed-agent-public-api.openapi.json:4347`）明确禁止网络 Git（`push`/`fetch`）。
  - 若把重型 Java 托管 Git 写/Push 能力扩展到 `EXTERNAL` 工作区，需要新增外部物理持锁协议、`ExternalRuntimeClient` 写操作 SPI、凭据与传输代理机制，并扩大接近 1 MiB 上限的 `managed-agent-public-api.openapi.json`。
- **Java 原生 `SessionWorktreeService`（`ma_session_worktree`）扩展到 `EXTERNAL` 工作区**：
  - 在 `d31941359f2` 中，`SessionWorktreeService`（`packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/workspace/SessionWorktreeService.java:88-104, 110-177`）与 `"local-process"`（`LOCAL`）和 `"ssh-process"`（`SSH_LOCAL`）深度绑定，依赖 Java 管理的 `.qwen-managed-worktrees/<uuid>` 容器、`ma_session_worktree` 数据库状态机以及 `SessionWorktreeGit` 宿主文件身份认证。
  - 而在 Personal Worker Dogfooding 场景下，Agent 与用户在每个隔离的 `pw_*` 会话内本身就拥有远端 Shell 与 Git 工具（可直接提交与推送）。将每个远端 worktree 注册为一等 `pw_*` 工作区，可以**零 Java 控制面改动、零 SQL 迁移、零 OpenAPI 变更**立刻获得并行 `isolationClass: "session"` 执行、只读 Git 视图、文件工具、Shell 和产物库支持。
- **将 Web Shell 路径 B（`/v1/personal-workers/workspaces/:id/git`）收敛到路径 A（`/api/agent/web-shell/v1/workspaces/git/read`）**：
  - 切片 1 后两条链路均原生支持 linked worktree；将 Web Shell Personal Worker Diff 弹窗统一到 `ManagedWorkspaceGitDialog` 留作独立后续 PR，待已部署 Worker 全面支持 `workspace/git/1` 后平滑迁移。

## 3. Linked Worktree 只读 Git 安全围栏

### 3.1 允许的拓扑文法

抽离纯校验共享模块 `packages/cli/src/worker/personal-worker-git-layout.ts`，同时服务于 `personal-worker-git.ts`（路径 A）与 `personal-worker-git-legacy.ts`（路径 B）。

给定已通过 `evaluateDirectoryAccess` 校验、位于 `canonicalAllowedRoots` 内的 `repoRoot`：

1. **情形 1 — 标准主仓库（`kind: "main-repo"`）**：
   - `<repoRoot>/.git` 必须是真实目录（`lstat.isDirectory() && realpath(marker) === marker`）。
   - `gitDir = commonDir = <repoRoot>/.git`，`mainRepoRoot = repoRoot`。
   - `commonDir/commondir`、`commonDir/objects/info/alternates`、`commonDir/objects/info/http-alternates` 必须不存在（`lstat` 返回 `ENOENT`）。
2. **情形 2 — 标准 Linked Worktree（`kind: "linked-worktree"`）**：
   - `<repoRoot>/.git` 必须是普通文件（`lstat.isFile()`，以 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 打开，大小 `1..8192` 字节，合法 UTF-8，单行匹配 `^gitdir: (.+)$`，不得包含内部 `\r`、`\n`、`\0` 或 `\`）。
   - 使用防穿越解析器解析指针（`resolveContainedPointer`，对齐 `packages/serve/src/managed-workspace-git.ts:113-132`，禁止普通路径段后出现 `..` 且要求 `realpath` 精确等于规范化路径），得到 `gitDir = realpath(rawGitDir)`。
   - `gitDir` 必须同时满足：
     - `lstat(gitDir).isDirectory() && realpath(gitDir) === gitDir`。
     - `isPathWithinRoots(gitDir, canonicalAllowedRoots) === true`。
     - `path.basename(gitDir)` 为非空合法单段目录名（不含 `.`、`..` 或控制字符）。
     - `path.basename(path.dirname(gitDir)) === 'worktrees'`。
   - `<gitDir>/commondir` 必须是普通文件（`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`，`1..8192` 字节，合法 UTF-8，单行无 `\r`/`\n`/`\0`/`\`），解析得到 `commonDir = realpath(resolve(gitDir, commondirRaw))`。
   - `commonDir` 必须同时满足：
     - `lstat(commonDir).isDirectory() && realpath(commonDir) === commonDir`。
     - `path.basename(commonDir) === '.git'`（严格拒绝 bare 仓库、`.git/modules/<name>` 子模块及任意自定义目录）。
     - `path.dirname(gitDir) === path.join(commonDir, 'worktrees')`（精确要求标准 `<mainRepo>/.git/worktrees/<name>` 拓扑）。
     - `mainRepoRoot = path.dirname(commonDir)` 为真实目录（`lstat.isDirectory() && realpath === mainRepoRoot`）。
     - `commonDir` 与 `mainRepoRoot` 两者均满足 `isPathWithinRoots(..., canonicalAllowedRoots) === true`。
     - `commonDir/commondir`、`commonDir/objects/info/alternates`、`commonDir/objects/info/http-alternates` 必须不存在。
   - **双向回指一致性校验**：
     - `<gitDir>/gitdir` 必须是普通文件（`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`，`1..8192` 字节，合法 UTF-8，单行），经 `resolveContainedPointer` 与 `realpath` 解析后必须**精确等于** `path.join(repoRoot, '.git')`。
     - 该校验彻底阻断攻击者伪造 `.git` 文件劫持其他合法兄弟 worktree 的 `<common>/worktrees/<other>` 目录。
   - `gitDir` 内部同样禁止 `objects/info/alternates` 与 `objects/info/http-alternates`。

任一规则不满足一律 fail-closed 拒绝（路径 A 返回 `workspace_git_scope_invalid`，路径 B 返回 `409 workspace_git_unavailable`）。同时，既有负向测试 `packages/cli/src/worker/personal-worker-git-legacy.test.ts:313-329`（在主仓 `.git` 目录中植入指向 `mirror.git` 的 `commondir` 文件）将继续保持 `409` 通过，无任何安全退化。

### 3.2 完整威胁与防御矩阵

| 威胁 / 逃逸类型                                         | 攻击示例                                                                                                                                                                                                                                             | 强制防御机制                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.git` 文件指向 `allowedRoots` 之外                     | `gitdir: /etc/secret/.git/worktrees/x` 或 `../../../outside/.git/worktrees/x`                                                                                                                                                                        | `resolveContainedPointer` + `realpath` + `isPathWithinRoots(gitDir, canonicalAllowedRoots)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `commondir` 指向 `allowedRoots` 之外                    | `<gitDir>/commondir` = `../../../../outside/.git`                                                                                                                                                                                                    | `resolveContainedPointer` + `realpath` + `isPathWithinRoots(commonDir, canonicalAllowedRoots)` + `isPathWithinRoots(mainRepoRoot, canonicalAllowedRoots)` + `path.dirname(gitDir) === path.join(commonDir, 'worktrees')`                                                                                                                                                                                                                                                                                                                                              |
| 非 worktree 的 gitdir（子模块 / bare 仓 / 兄弟 `.git`） | `gitdir: ../.git/modules/sub`、`gitdir: ../other/.git` 或指向 `mirror.git`                                                                                                                                                                           | 强制 `path.basename(commonDir) === '.git'`、`path.dirname(gitDir) === path.join(commonDir, 'worktrees')` 及 `<gitDir>/gitdir` 双向回指 `<repoRoot>/.git`                                                                                                                                                                                                                                                                                                                                                                                                              |
| `commondir` 二次级联                                    | 在 `commonDir` 中再放置 `commondir` 文件                                                                                                                                                                                                             | `lstatOptional(join(commonDir, 'commondir'))` 必须为 `undefined`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 通过 alternates 逃逸对象库                              | `commonDir/objects/info/alternates`、`http-alternates` 或 `gitDir` 内同类文件                                                                                                                                                                        | `commonDir` 与 `gitDir` 两侧均严格禁止（`lstatOptional` 必须为 `undefined`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `.git` 内部符号链接与特殊文件（FIFO/socket/设备节点）   | 在 `commonDir/info/exclude`、`commonDir/shallow`、`commonDir/logs/refs/stash`、`commonDir/config`、`gitDir/HEAD`、`gitDir/config.worktree`、`refs/**`、`objects/pack/*` 植入软链，或在 `.git`/`commondir` 放置 FIFO 导致阻塞                         | 所有指针/文本读取使用 `O_NOFOLLOW \| O_NONBLOCK`；对 `gitDir/**` 做全量有界无软链/无特殊文件遍历（`MAX_WORKTREE_GITDIR_ENTRIES = 2_000`，深度 `<= 16`）；对 `commonDir` 元数据子树（`config`、`packed-refs`、`shallow`、`info/**`、`refs/**`、`reftable/**`、`logs/refs/**`、`objects/info/**`、`objects/pack/**`，深度 `<= 32`，`MAX_METADATA_ENTRIES = 20_000`）做有界无软链/无特殊文件遍历；对 `commonDir/objects` 全部直接子项（`info`、`pack`、`[0-9a-f]{2}`）校验为真实非软链目录（`lstat.isDirectory() && realpath === dir`），无需遍历数十万松散对象文件      |
| Git config / hooks / filter / 网络注入                  | 在 `commonDir/config` 或 `gitDir/config.worktree` 注入 `core.fsmonitor`、`core.hooksPath`、`filter.*`、`include.*`、`includeIf.*`、`diff.external`、`diff.*.textconv`、`merge.*.driver`、`core.worktree`、`core.attributesfile`、`core.excludesfile` | 完整保留既有防线：`NO_EXEC_CONFIG`（`-c core.fsmonitor=`）、`-c core.hooksPath=<devNull>`、`GIT_CONFIG_NOSYSTEM=1`、`GIT_CONFIG_GLOBAL=<devNull>`、`GIT_ATTR_NOSYSTEM=1`、`GIT_NO_LAZY_FETCH=1`、`GIT_ALLOW_PROTOCOL=""`、`GIT_TERMINAL_PROMPT=0`、隔离临时 overlay 配合 `GIT_COMMON_DIR=<overlay>` + `overlay/info/attributes` 末尾追加 `* -filter` + `isUnsafeIndexPath` 索引扫描；此外显式用 `git config --file <path> --no-includes --name-only --list -z` 同时扫描 `commonDir/config` 与 `gitDir/config.worktree`，防止借 `extensions.worktreeConfig` 藏匿危险键 |
| Husky 与离线 partial clone 回归                         | 主仓配置合法 `core.hooksPath=.husky` 或 `extensions.partialClone=origin`                                                                                                                                                                             | 保留路径 A 只读选项（`allowOverriddenHooksPath: true`、`allowOfflinePartialClone: true`）以及路径 B 合成白名单 `config`（仅透传安全 `core.*` 与 `extensions.objectformat`/`extensions.refstorage`，同时靠 `-c core.hooksPath=<devNull>` 与 `GIT_NO_LAZY_FETCH=1` 彻底中和执行与网络访问）                                                                                                                                                                                                                                                                             |
| 读取期间 TOCTOU 替换指针或配置                          | 在 Git 执行窗口期替换 `.git`、`commondir`、`gitdir`、`config` 或 `config.worktree`                                                                                                                                                                   | 执行前后各调用一次 `resolvePersonalWorkerGitLayout(repoRoot, allowedRoots)`，强制 `afterLayout.identity === beforeLayout.identity`（同时保留路径 A 的 `verifyHeadAndIndex: true` 与路径 B 的 `markerId` 前后比对）                                                                                                                                                                                                                                                                                                                                                    |
| 多 Worktree 并发写引发 `409` 风暴                       | Worktree B 在共享 `commonDir` 执行 `git add`/`git commit` 时，Worktree A 刷新状态/差异                                                                                                                                                               | 对共享目录（`commonDir`、`commonDir/objects`、`commonDir/refs`、`commonDir/worktrees`、`gitDir`）仅钉住**结构 inode 身份**（`dev:ino:birthtimeNs`，不钉 `mtimeNs`/`ctimeNs`）；对安全关键文件（`<repoRoot>/.git`、`<gitDir>/commondir`、`<gitDir>/gitdir`、`<commonDir>/config`、`<gitDir>/config.worktree`、`<commonDir>/info/exclude`、`<commonDir>/info/attributes`、`<commonDir>/shallow`）钉住完整 `signature()`（`dev:ino:size:mtimeNs:ctimeNs`），彻底避免兄弟 worktree 并发提交误伤只读刷新                                                                   |
| 大型开发者仓库（>20,000 松散对象或 >10,000 松散分支）   | Orange Pi 上未 `git gc` 的大型 monorepo 含 80,000 个 `.git/objects/??/*` 文件，或 `refs/**` 与 `logs/refs/**` 下含 21,000+ 条松散引用/reflog                                                                                                         | `commonDir/objects` 校验直接子目录（`info`、`pack` 及 `[0-9a-f]{2}` 分桶目录）并完整遍历 `objects/info` 与 `objects/pack`；对每个 `[0-9a-f]{2}` 松散对象桶内逐项按 `Dirent.isFile()` 检查（仅当 `d_type` 为非普通/未知时回退 `lstat`）且不扣减 20k 预算，既可拦截指向 `allowedRoots` 外他仓对象的软链松散对象，又在 80k 松散对象下保持低延迟；`refs` 与 `logs/refs` 同样对普通文件走 `Dirent.isFile()` 快路径且仅对目录计入独立 100k 目录预算（仍对全部条目强制执行 32 层深度、截止时间与无软链/无特殊文件检查），确保大仓不会撞上 20k 条目硬上限                     |

### 3.3 路径 A 与路径 B 的集成细节

- **路径 A（`packages/cli/src/worker/personal-worker-git.ts`）**：
  - 将内联 `checkoutIdentity(repoRoot)` 与 `verifyReftable(gitDir)` 替换为共享函数 `resolvePersonalWorkerGitLayout(repoRoot, allowedRoots, deadline)`，并复用 `personal-worker-git-layout.ts` 导出的 `sanitizedGitEnv()`。
  - 在调用 `readWorkspaceGit` 前后传入 `allowedRoots` 进行双向拓扑和身份校验。对主仓库继续沿用 `readWorkspaceGit` 既有配置扫描（`isUnsafeGitKey`），保证主仓对已被命令行中和的键（`core.sshCommand`/`core.pager`/`core.askPass`/`core.gitProxy`）与基线行为完全一致且不增加额外 `git config` 子进程；对 linked worktree，在调用 `readWorkspaceGit` 前执行 `scanPersonalWorkerGitConfig(beforeLayout, deadline, undefined, { worktreeFilesOnly: true })`。
  - `packages/serve/src/workspace-git-read.ts` **无需修改**：其 `checkedGitDirectory` 已接受 `.git` 文件，`buildReadOverlay` 已从 `realGitDir` 复制 `HEAD`/`config.worktree` 并从 `commonDir` 链接 `objects`/`refs`/`packed-refs`/`shallow`/`info/exclude`/`config`/`info/attributes`，且 `reader()` 将 `GIT_COMMON_DIR` 锁定到临时 overlay。
  - `scanPersonalWorkerGitConfig` 通过 `openNoFollow(..., { nonBlocking: true })` + `git config --file=... --no-includes --name-only --list -z` 在路径 B 显式扫描 `commonDir/config`（允许 Husky `core.hooksPath` 与离线 partial clone，拒绝 `core.fsmonitor`/`core.sshCommand`/`core.pager`/`core.askPass`/`core.gitProxy`/`core.worktree`/`core.attributesfile`/`core.excludesfile`/`filter.*`/`include.*`/`includeIf.*`/`diff.external`/`diff.orderfile`/`diff.*.command`/`diff.*.textconv`/`merge.*.driver`），并对 `gitDir/config.worktree`、`commonDir/config.worktree`（当 `gitDir !== commonDir` 时）以及存在的 `gitDir/config` 以 `allowOverriddenHooksPath: false` 扫描，确保无论 `extensions.worktreeConfig` 是否开启都无法通过 linked worktree 或 `<commonDir>/config.worktree` 藏匿危险配置。所有指针与 reftable 文件读取均经由 `@qwen-code/qwen-code-core/noFollowOpen` 的 `openNoFollow(..., { nonBlocking: true })` 实现跨平台 `O_NOFOLLOW | O_NONBLOCK` 保障（Windows 下自动降级为 `lstat -> open -> fstat` 身份补偿）。
- **路径 B（`packages/cli/src/worker/personal-worker-git-legacy.ts`）**：
  - 将 `checkedPersonalGitDir` 替换为 `resolvePersonalWorkerGitLayout(root, allowedRoots, deadline)` + `scanPersonalWorkerGitConfig(layout, deadline, signal)` + `rev-parse --absolute-git-dir --git-common-dir`，同时校验 `realpath(resolvedGitDir) === layout.gitDir` 与 `realpath(resolve(root, resolvedCommonDir)) === layout.commonDir`。
  - 调整 `inspect()` 的临时 overlay 构建：
    - 对 `linked-worktree` 构建两层私有 overlay（`common` + `git`，写入 `git/commondir = "../common\n"`），使 `commonDir/reftable`（共享分支）与 `gitDir/reftable`（worktree `HEAD`）同时可达且绝不暴露真实 `commonDir/config`；对 `main-repo` 保持单目录 overlay（`common === git`）。
    - 将 `objects`、`refs`、`packed-refs`、`shallow`、`info/exclude` 以及（存在时的）`layout.commonReftableDir` 链接进私有 `common` 目录，并将合成白名单 `config` 与追加 `* -filter\n` 的 `info/attributes` 写入 `common`。
    - 从 `layout.gitDir` 读取 `HEAD`、复制 `index`，并在 `linked-worktree` 存在 `layout.worktreeReftableDir` 时链接至私有 `git/reftable`。
    - 在所有 `ls-files`/`status`/`diff` 调用的 `sanitizedGitEnv(...)` 中显式将 `GIT_COMMON_DIR` 固定指向私有 `common` 目录。
    - 透传白名单 `core.*` / `extensions.*` 时使用 `--git-dir=${layout.gitDir}`（而非 `--git-dir=.git`），避免重复解析 `.git` 并统一读取 `commonDir/config` 与 `gitDir/config.worktree`。
    - 读后校验 `afterRoot.markerId === identity.markerId` 以及 `(await resolvePersonalWorkerGitLayout(root, allowedRoots, deadline)).identity === layout.identity`。

## 4. 一键创建与安全清理隔离 Worktree 协议

### 4.1 端到端架构（零重复造轮子，完整复用既有注册与退役链路）

```text
Web Shell（PersonalWorkerWorkspaceMenu -> 创建 / 清理 Worktree 弹窗）
  │ POST /v1/personal-workers/workspaces/:id/worktree
  │   operation: "inspect" | "create" | "preflightRemove" | "remove"
  ▼
packages/serve（managed-local-worker-management.ts）
  │ - 回环校验 + 会话鉴权 + managementToken + 按 workspaceId 串行互斥锁
  │ - 核验 Gateway 归属与 Java active/removed 状态
  │ - "create"：转发 Gateway -> 成功后同步 foregroundShellSupported 到 Java
  │ - "remove"：
  │     第 1 步：转发 "preflightRemove"（只读预检；存在阻断项时零副作用中止）
  │     第 2 步：调用 Java POST /internal/managed-workspaces/v1/workspace:manage-external { operation: "remove" }
  │             （FOR UPDATE 原子围栏，拦截活跃会话/绑定/槽位/未结算工具）
  │     第 3 步：携带 X-Qwen-Workspace-Revision 转发 "remove" -> Gateway -> Worker
  ▼
packages/worker-gateway（gateway-server.ts -> WorkerService）
  │ - 能力门控：节点 ACTIVE + ONLINE + 宣告 "workspace/worktree/1"（否则 501 worktree_unsupported）
  │ - 经 WORKSPACE_WORKTREE（POST /workspace-worktree）中继至 PersonalWorkerAgent
  │ - "create"：Worker 返回 { canonicalPath, markerId, ... } 后，立即复用现有 WorkerService.registerWorkspace(...)
  │     -> Worker REGISTER_STORAGE + Java storage:register-external + Java workspace:materialize-external
  │     -> 写入 SQLite personal_workspaces（附可选 source_workspace_id）
  │     -> 若 registerWorkspace 失败，向 Worker 发起补偿 WORKTREE_REMOVE（deleteBranch: true）
  │ - "remove"：Worker 删除目录（或确认目录已不存在）后，删除 personal_workspaces 记录并写墓碑
  ▼
Personal Worker Agent（personal-worker-agent.ts -> personal-worker-worktree.ts）
  │ - 校验 allowedRoots + markerId + personal-worker-git-layout.ts + config 扫描
  │ - 无 shell 执行 git worktree add / status / rev-list / worktree remove
  │   （强制 NO_EXEC_CONFIG + -c core.hooksPath=<devNull> + GIT_ALLOW_PROTOCOL=""）
```

**零 Java 控制面改动**：创建流程复用现有 `POST /internal/managed-workspaces/v1/storage:register-external`、`POST /internal/managed-workspaces/v1/workspace:materialize-external` 与 `POST /internal/managed-workspaces/v1/storage:update-capabilities`；清理流程复用现有 `POST /internal/managed-workspaces/v1/workspace:manage-external`。

### 4.2 Worker 能力门控

- `PersonalWorkerAgent.capabilities()`（`packages/cli/src/worker/personal-worker-agent.ts:406-416`）新增宣告 `'workspace/worktree/1'`，且不依赖 `allowShell`（因为 worktree 操作仅执行固定参数、无 shell 的 `git` 子命令，通过命令行参数/环境变量禁用 hooks、fsmonitor 与网络协议，并通过执行前全量配置文件扫描阻止 filter/driver/include 执行，绝不执行任意 shell 脚本）。
- `worker-gateway` 在中继任何 `WORKSPACE_WORKTREE` 请求前先检查 `node.capabilities.includes('workspace/worktree/1')`；旧版 Worker 直接 fail-closed 返回 HTTP `501`（`code: "worktree_unsupported"`）。
- 离线节点 fail-closed 返回 HTTP `503`（`code: "personal_worker_offline"`）；吊销/非活跃节点 fail-closed 返回 HTTP `409`（`code: "personal_worker_inactive"`）。

### 4.3 线缆协议（`POST /v1/personal-workers/workspaces/:id/worktree`）

将 `packages/serve/src/managed-local-worker-management.ts:16` 的 `workspaceAction` 正则从 `/^\/workspaces\/(pw_[a-f0-9]{16})\/(git|manage)$/` 扩展为 `/^\/workspaces\/(pw_[a-f0-9]{16})\/(git|manage|worktree)$/`，并在 `packages/worker-gateway/src/gateway-server.ts` 对应路由；同时在 `packages/worker-gateway/src/types.ts:19-27` 增加单一新中继类型 `RelayKind = 'WORKSPACE_WORKTREE'`，映射到 Worker 内部路由 `POST /workspace-worktree`。

| 操作（`operation`） | 请求体（客户端 -> Serve -> Gateway）                                                                                                                                           | 成功响应关键字段（`200`）                                                                                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `inspect`           | `{ operation: "inspect" }`                                                                                                                                                     | `{ isGitRepo, isLinkedWorktree, mainRepoRoot, currentBranch, branches: string[], defaultTargetParent: string \| null, canCreate: boolean, createBlocker?: string, suggestedParents?: string[] }` |
| `create`            | `{ operation: "create", branchName: string, baseRef?: string, displayName?: string, isolationClass?: "session" \| "workspace", parentPath?: string, idempotencyKey?: string }` | `{ workspace: PersonalWorkspaceRecord, worktree: { canonicalPath, branch, baseCommit, sourceWorkspaceId } }`                                                                                     |
| `preflightRemove`   | `{ operation: "preflightRemove" }`                                                                                                                                             | `{ isLinkedWorktree, canonicalRoot, branch, canRemove, forceOverridable, blockers: WorktreeBlocker[], dirtyCount, untrackedCount, ignoredCount, unpushedCount }`                                 |
| `remove`            | `{ operation: "remove", force?: boolean, deleteBranch?: boolean }`                                                                                                             | `{ ok: true, workspaceId, workspaceUnbound: true, worktreeRemoved: true, branchDeleted: boolean, alreadyRemoved?: boolean }`                                                                     |

### 4.4 `allowedRoots` 内的目标目录策略

从源工作区 `S`（其解析出的主仓根目录为 `mainRepoRoot`）创建 worktree 时：

1. **默认放置路径（零主仓污染）**：
   - 计算 `parentDir = path.dirname(mainRepoRoot)`。
   - 若 `evaluateDirectoryAccess(parentDir, allowedRoots)` 允许访问，则分配：
     `<parentDir>/.qwen-worker-worktrees/<repoBasename>/<dirSlug>`
     其中 `<repoBasename>` 由 `path.basename(mainRepoRoot)` 净化而来，`<dirSlug>` 由 `branchName` 规范化为 `[A-Za-z0-9._-]`（最长 48 字符，必要时附加 6 位十六进制后缀避免冲突，严格匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`）。
   - 该目录完全位于 `mainRepoRoot` 工作树之外（既不会污染主仓 `git status` 或导致 `git add -A` 误暂存嵌套目录，也不会与 Java 独占的 `.qwen-managed-worktrees` 命名空间冲突）。
2. **可选显式 `parentPath` 覆盖**：
   - 仅当 `evaluateDirectoryAccess(parentPath, allowedRoots)` 允许，且 `parentPath` 不等于也不位于 `mainRepoRoot`、`commonDir`、任意已注册活跃工作区或已有 worktree 检出目录（含 `.qwen-worker-worktrees/<repoBasename>/*` 内部）或私有 `.qwen` 状态目录（`isPrivateQwenStatePath`）内时允许。
3. **当 `dirname(mainRepoRoot)` 不在 `allowedRoots` 内时 fail-closed（例如节点仅授权了 `--allow-root /home/user/git/qwen-code`）**：
   - 禁止静默在 `mainRepoRoot` 内部嵌套创建 worktree（对齐 `SessionWorktreeGit.java:346-350` 的 `requireSeparateRepository` 原则）。
   - Fail-closed 返回 HTTP `409`（`code: "worktree_parent_outside_allowed_roots"`），并在响应中附带 `suggestedParents`（该节点上位于 `mainRepoRoot` 之外的其他 `allowedRoots`），便于 UI 引导用户切换已有根目录或执行 `qwen worker roots add <parent-dir>`。
4. **规范路径长度与冲突保护**：
   - 校验规范化后的 `<targetPath>.length <= 1024`（对齐现有 Personal Worker 路径长度上限）。
   - 创建前要求 `lstat(targetPath)` 为 `ENOENT`（否则返回 `409 worktree_path_conflict`）。
   - 执行 `mkdir(..., { recursive: true })` 前校验 `targetParent` 最深已存在祖先位于 `allowedRoots` 且无软链逃逸。

### 4.5 创建安全防线与自动绑定原子性

1. **输入校验**：
   - `baseRef`（默认 `"HEAD"`）：非空、`<= 256` 字符、不得以 `-` 开头、不含 `..`、空白、控制字符或 `~^:@{\`；通过 `git rev-parse --verify --end-of-options "${baseRef}^{commit}"` 解析为 40 或 64 位十六进制 commit SHA（否则返回 `400 worktree_invalid_ref`）。
   - `branchName`：遵循 `git check-ref-format --branch` 规则（`1..128` 字符、不得以 `-` 开头、不含 `..`/`@{`/`\`/控制字符、不以 `.` 或 `.lock` 结尾）；校验 `git for-each-ref --format=%(refname) refs/heads/<branchName>` 为空（否则返回 `409 worktree_branch_conflict`）。
2. **受控执行**：
   - 并发上限：单 Worker `MAX_CONCURRENT_WORKTREE_OPS = 2`；超时 `45_000 ms`（适配 Orange Pi 等 ARM 节点大仓检出耗时）。
   - 执行前调用 `resolvePersonalWorkerGitLayout` 与 `scanPersonalWorkerGitConfig`，对命令可能读取的**每一个**配置文件（`commonDir/config`、`commonDir/config.worktree`、`gitDir/config.worktree` 与 `gitDir/config`）执行全量扫描；由于 `git worktree add` 没有只读 overlay `* -filter` 的等价参数，创建路径的 filter/driver 执行防线为扫描式，必须始终覆盖 `commonDir/config.worktree`（即便从 linked worktree 发起创建）。
   - 执行 `git --git-dir=<commonDir> --no-pager -c core.fsmonitor= -c core.hooksPath=<devNull> worktree add -b <branchName> -- <targetPath> <baseCommit>`，环境变量固定注入 `GIT_CONFIG_NOSYSTEM=1`、`GIT_CONFIG_GLOBAL=<devNull>`、`GIT_ATTR_NOSYSTEM=1`、`GIT_TERMINAL_PROMPT=0`、`GIT_ALLOW_PROTOCOL=""`、`GIT_NO_LAZY_FETCH=1`。
   - 创建后复验 `resolvePersonalWorkerGitLayout(canonicalTarget, allowedRoots)` 为指向 `commonDir` 的合法 `linked-worktree`，并计算 `markerId = workspaceIdentity(canonicalTarget).markerId`。
   - 若 `git worktree add` 中途失败，在确认目标目录并非预先存在的前提下，仅清理本次新建的半成品目录与分支后再返回错误。
3. **自动绑定为新 `pw_*`（默认 `isolationClass: "session"`）**：
   - `WorkerService.createWorkspaceWorktree` 立即调用现有 `this.registerWorkspace({ tenantId, actorId, nodeId, path: canonicalTarget, displayName, isolationClass: isolationClass ?? 'session', idempotencyKey })`。
   - 由于 `canonicalTarget` 与主仓 `canonicalRoot` 不同，`computePhysicalKey` 与 `deriveWorkspaceId` 会派生全新的 `pw_*` 与独立 `ma_storage_owner`，从而在保持 `isolationClass: "session"` 独占安全的同时实现真正并行开发。
   - 在 `packages/worker-gateway/src/store.ts` 的 `personal_workspaces` 表增量添加可空列 `source_workspace_id TEXT`（向后兼容的 SQLite `ALTER TABLE` 迁移，不改动 Java 数据库）。
   - **有条件的注册失败补偿回滚**：因为 `registerWorkspace` 会先落库 `personal_workspaces` 行（`worker-service.ts:1537`）并在 Java 物化工作区，之后才执行 `#confirmWorkspaceBinding`（`worker-service.ts:1544`，可能抛出 `502 capability_sync_failed`），Gateway **绝不能**在任意失败时无条件触发回滚。在下发补偿性 `WORKTREE_REMOVE`（`force: true, deleteBranch: true`）之前，Gateway 必须先核实**确实未落库且未物化**（`canonicalTarget` 不存在 `personal_workspaces` 行且 Java 未物化该工作区）。若工作区已落库/已物化（例如 `capability_sync_failed`），则跳过回滚并返回携带 `workspaceBound: true` 的可恢复错误，避免误删仍在活跃态的工作区目录与分支。仅当确认未落库且未物化时才执行补偿清理：补偿成功则返回上游注册错误（零残留）；若补偿失败（如 Worker 中途离线），则返回 `502` 并携带 `{ code: "worktree_registration_failed", worktreeCreated: true, canonicalPath, branch, cleanupSucceeded: false }`。

### 4.6 安全清理守卫与四步围栏提交顺序

#### 清理阻断项清单

| 阻断码                                                     | 触发条件                                                                                                                                                                                                                                                                                                      | 是否允许 `force: true` 覆盖？ |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `worktree_not_linked`                                      | 目标 `pw_*` 是主仓库（`.git` 目录）或非合法 linked worktree                                                                                                                                                                                                                                                   | **否（永不允许）**            |
| `worktree_scope_invalid`                                   | 越出 `allowedRoots`、`markerId` 不匹配、`commonDir` 越界或存在软链逃逸                                                                                                                                                                                                                                        | **否（永不允许）**            |
| `worktree_workspace_busy`                                  | Gateway `runtime_leases` 存在 `state = 'RUNNING'` 租约，或 Java `retire()` 检测到活跃会话/绑定/槽位/未结算工具/活跃定时任务/子工作区                                                                                                                                                                          | **否（永不允许）**            |
| `worktree_git_busy`                                        | `<gitDir>` 存在 `index.lock`、`HEAD.lock`、`MERGE_HEAD`、`CHERRY_PICK_HEAD`、`REVERT_HEAD`、`BISECT_LOG`、`rebase-merge`、`rebase-apply` 或 `sequencer`                                                                                                                                                       | **否（永不允许）**            |
| `worktree_nested_repository`                               | 工作树内部存在嵌套 `.git` 仓库                                                                                                                                                                                                                                                                                | **否（永不允许）**            |
| `worktree_submodule_unsupported`                           | 索引中存在子模块条目（`160000`）                                                                                                                                                                                                                                                                              | **否（永不允许）**            |
| `worktree_dirty`                                           | 存在已暂存、未暂存、未跟踪或被 `.gitignore` 忽略的文件（`git status --porcelain=v1 --untracked-files=all --ignored=matching --ignore-submodules=all` 非空，并通过 `ignoredCount` 单独上报被忽略文件数，避免 `.env`/本地 SQLite 被静默删除），或索引含 skip-worktree/assume-unchanged 标记（`ls-files -v -z`） | **是**（需用户显式二次确认）  |
| `worktree_unpushed_commits` / `worktree_unretained_commit` | 当前分支领先上游 `@{u}`，或无上游且 `HEAD` 不被 `refs/remotes`、`refs/tags` 或其他本地分支 `refs/heads/*` 包含（或游离 `HEAD` 无引用可达）                                                                                                                                                                    | **是**（需用户显式二次确认）  |

**分支默认保留策略**：`deleteBranch` 默认为 **`false`**，`git worktree remove` 仅删除检出目录与 `<commonDir>/worktrees/<name>`，已提交历史仍完整保留在主仓的 `refs/heads/<branch>`。仅当用户显式勾选 `deleteBranch: true` 时执行 `git branch -d <branch>`（仅删已合并分支）；仅当 **`force: true` 与 `deleteBranch: true` 同时显式确认**时，才在 worktree 删除成功后执行 `git branch -D <branch>`。

#### 四步围栏执行顺序与部分失败恢复语义

若先删远端目录再退役 Java 工作区，会引发严重 TOCTOU 竞态（活跃会话或并发新建会话会在运行中突然丢失目录）。因此 `operation: "remove"` 严格采用四步围栏顺序：

1. **第 1 步 — 只读预检（零副作用）**：
   - Serve 获取按 `workspaceId` 的 `managing` 互斥锁，核验 Gateway 归属及 Java 状态（`active`，或在断点重试时为 `removed`），随后执行 `preflightRemove`（检查 Gateway `RUNNING` 租约与 Worker 拓扑/忙碌/嵌套/脏文件/未推送提交）。
   - 存在任何不可覆盖阻断项，或未传 `force: true` 时存在脏文件/未推送提交，直接返回 `409` 及精确计数，**任何系统状态不变**。
2. **第 2 步 — Java 原子退役围栏（幂等）**：
   - 若 Java 状态为 `active`，Serve 调用现有 `POST /internal/managed-workspaces/v1/workspace:manage-external` `{ operation: "remove" }`。
   - `ExternalWorkspaceMaterializationStore.retire()` 在 `FOR UPDATE` 锁下原子核验无活跃会话、运行态绑定、槽位、未结算工具执行、活跃定时任务及子工作区；若存在则 Java 返回 `409`，**远端零文件被删**。
   - 一旦 Java 返回 `200`（`REMOVED` / `RETIRED`），后续任何新会话都无法再挂载该 `pw_*`。
   - 若 Java 状态已是 `removed`（前一次失败重试），幂等跳过第 2 步。
3. **第 3 步 — Worker `WORKTREE_REMOVE`（二次复验 + 缺席幂等）**：
   - Serve 携带 `X-Qwen-Workspace-Revision` 转发 `remove` 到 Gateway，中继给 Worker。
   - Worker 再次核验 `allowedRoots`、`markerId`、linked worktree 拓扑、`worktree_git_busy`、`worktree_nested_repository`，以及（非 `force: true` 时的）`worktree_dirty`/`worktree_unpushed_commits`，随后执行 `git --git-dir=<commonDir> --no-pager -c core.fsmonitor= -c core.hooksPath=<devNull> worktree remove [--force] -- <canonicalRoot>`。
   - **目录缺席幂等**：若 `<canonicalRoot>` 已为 `ENOENT`，Worker 确认无残留 worktree 注册项（如有残留管理元数据则执行 `git worktree prune`）并幂等返回 `{ ok: true, alreadyRemoved: true }`。
4. **第 4 步 — 删除 Gateway 记录与写入墓碑（幂等）**：
   - 仅在第 3 步成功后，Gateway 校验 `registrationRevision` 删除 `personal_workspaces` 记录并写入 `removed_workspaces` 墓碑。

| 失败阶段                                                                       | 系统状态                                           | HTTP 响应与恢复路径                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------ | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 第 1 步失败（脏文件 / 未推送 / 忙碌 / 主仓）                                   | Java `ACTIVE`、Gateway 完整、远端目录未动          | `409` 及结构化阻断项与计数。零副作用；用户处理或勾选 `force: true` 重试。                                                                                                                                                                                                                                                                                                                   |
| 第 2 步失败（Java 活跃会话 `409` 或 Java `503`）                               | Java `ACTIVE`、Gateway 完整、远端目录未动          | `409` / `502`。零副作用；用户关闭活跃会话后重试。                                                                                                                                                                                                                                                                                                                                           |
| 第 3 步失败（Worker 离线 `503`，或第 2 步后并发修改导致 `409 worktree_dirty`） | Java `REMOVED`、**Gateway 行仍保留**、远端目录保留 | 返回 `502` / `409`，附 `{ workspaceUnbound: true, worktreeRemoved: false, retryable: true, code, canonicalRoot }`。因 Gateway 仍保留 `workspaceId -> (nodeId, canonicalRoot, markerId)` 且第 2 步对 `REMOVED` 幂等，用户再次发起 `operation: "remove"`（或 `force: true`）即可直接从第 3 步续跑并完成第 4 步；若决定保留目录，调用现有 `manage` `operation: "remove"` 即可清理 Gateway 行。 |
| 第 4 步失败（目录已删但 Gateway 超时/重启）                                    | Java `REMOVED`、远端目录已删、Gateway 行残留       | 重试自动跳过第 2 步（已 `REMOVED`），第 3 步返回 `alreadyRemoved: true`，第 4 步完成删行。                                                                                                                                                                                                                                                                                                  |

## 5. Web Shell 体验与 `#23359` / `#23608` 衔接

### 5.1 当前 Web Shell 集成现状（`d31941359f2`）

- `PersonalWorkerWorkspaceMenu.tsx`（`475` 行）挂载于 `ManagedWorkspaceNavigation.tsx`（`1,125` 行，第 `577–591` 行），通过 `/v1/personal-workers/workspaces/:id/git` 懒轮询 `readWorkspaceGit(workspaceId, 'status')`，提供分支/变更数摘要、只读 Diff 弹窗（`WorkerDiff`）、复制路径、重命名与仅解绑删除。
- `use-managed-git-dialog.tsx`（`750` 行，第 `219` 及 `562–661` 行，合入于 `#23608`）在 `getWorkspaceMeta(id)` 命中时跳过 `/workspaces/git/read` 探测，并通过同一 `/v1/personal-workers/workspaces/:id/git` 客户端打开 `PersonalWorkerDiffDialog.tsx`（`271` 行）。
- `ManagedSessionsPage.tsx`（`5,351` 行）已超过 `scripts/ts-file-size-ratchet.mjs:42` 的 `5,000` 行硬棘轮。

**零前端回归收益**：切片 1 同步修复 `personal-worker-git.ts` 与 `personal-worker-git-legacy.ts` 后，`#23359`（侧栏状态与 Diff）与 `#23608`（会话 Diff 弹窗）无需改一行 Web Shell 代码即可在 linked worktree 上立即可用。

### 5.2 克制的 UI 入口设计（切片 3）

严格遵循 `packages/web-shell/AGENTS.md`（简约优先、无 hover 触控可达、`tabular-nums` 数字对齐、React 18/19 `React.forwardRef`、经 `client/components/ui/*` 原语统一接入 `useWebShellPortalRoot()`）：

1. **`PersonalWorkerWorkspaceMenu.tsx` 菜单项**（不在工作区标题行堆叠新图标按钮，保持侧栏清爽）：
   - **「创建隔离 Worktree…」**：在 `node.capabilities.includes('workspace/worktree/1')`、`nodeState === 'ONLINE'`、`!legacyBinding` 且当前目录为 Git 仓库时显示，打开 `PersonalWorkerWorktreeCreateDialog`。（节点在线但未宣告 `workspace/worktree/1` 时隐藏或展示与现有 `copy.upgradeWorker` 一致的禁用升级提示。）
   - **「删除 Worktree 并解绑…」**（危险操作样式，与仅解绑的「移除工作区」清晰区分）：**仅当** `isWorktree === true`（来自 `PersonalWorkspaceRecord.sourceWorkspaceId` 或 `status` 可选字段 `isWorktree: true`，覆盖手工绑定的 linked worktree）、`node.capabilities.includes('workspace/worktree/1')`、`nodeState === 'ONLINE'` 且 `!legacyBinding` 时显示；**绝不在主仓工作区上显示**。打开 `PersonalWorkerWorktreeRemoveDialog`。
   - 保留现有「移除工作区」语义不变（仅解绑，不删除任何远端文件）。
2. **`PersonalWorkerWorktreeCreateDialog.tsx`**（新增独立同级组件，约 220 行）：
   - 打开即调用 `inspect`（含加载态、错误重试态；遇 `worktree_parent_outside_allowed_roots` 时展示可执行 CLI 提示 `qwen worker roots add <parentDir>` 以及可选的 `suggestedParents`）。
   - 表单项：**基准引用（Base ref）**（从 `branches[]` 下拉选择，默认 `currentBranch`，支持自定义输入）、**新分支名**（实时前端格式校验）、**工作区显示名**（默认填充 `<repoLabel> · <branchName>`）以及只读响应式**目标路径预览**（`overflow-x-auto` 等宽显示，窄屏不裁切）。
   - 创建成功后刷新 `PersonalWorkerCatalogProvider`、触发 `notifyManagedWorkspaceRefresh`、关闭弹窗，并通过 `ManagedWorkspaceNavigation.tsx` 传入的 `onSelectWorkspace`（约 5 行改动）直接选中新建的 `pw_*` 工作区。
3. **`PersonalWorkerWorktreeRemoveDialog.tsx`**（新增独立同级组件，约 200 行）：
   - 打开即调用 `preflightRemove`，清晰展示远端 `canonicalRoot` 与当前 `branch`。
   - **干净状态**：主确认按钮执行解绑 `pw_*` 并删除远端 worktree 目录；提供默认**不勾选**的复选框「同时删除本地分支 `<branch>`（仅当已合并）」。
   - **不可覆盖阻断项**（`worktree_workspace_busy`、`worktree_git_busy`、`worktree_nested_repository`、`worktree_not_linked`）：确认按钮保持禁用并说明原因，同时提供次级操作「仅解绑（保留远端文件）」。
   - **脏工作树 / 未推送提交警告**：以 `tabular-nums` 展示精确计数（如 `3 个未提交文件 · 2 个未推送提交`）；危险按钮默认禁用，仅在用户勾选「我了解此操作会丢弃未提交修改 / 未推送提交」后启用，并将按钮文案切换为「强制删除 Worktree 并解绑」。
   - **部分失败恢复态**（`workspaceUnbound: true, worktreeRemoved: false`）：保持弹窗开启，明确告知工作区已解绑但远端目录已保留在 `<canonicalRoot>`，提供「重试删除目录」（或「强制重试」）与「关闭（保留文件）」。
4. **六语言完整覆盖**：全部新增文案统一收口至 `packages/web-shell/client/components/managed/compute-nodes/worker-workspace-messages.ts`，完整覆盖全部 6 种 `WebShellLanguage`（`en`、`zh-CN`、`zh-TW`、`ja`、`ru`、`ar`）。
5. **棘轮合规**：**`ManagedSessionsPage.tsx` 净增 0 行**。

## 6. 实施切片拆解与切片 1 详细计划

### 6.1 三切片落地路线

| 切片                 | 范围                                                           | 涉及包                                                      | Java / OpenAPI 改动    | 核心交付                                                                                                                                                                                                                                     |
| -------------------- | -------------------------------------------------------------- | ----------------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **切片 1**（已实现） | Linked worktree 只读 Git 安全围栏 + 全负向逃逸单测             | 仅 `packages/cli`                                           | 无                     | 抽离共享 `personal-worker-git-layout.ts`，同时接入 `personal-worker-git.ts`（路径 A）与 `personal-worker-git-legacy.ts`（路径 B）；零线缆协议变更；`#23359` 与 `#23608` 立刻兼容 linked worktree                                             |
| **切片 2**           | 受控 `worktree:*` 协议 + 自动绑定 `pw_*` + 四步围栏清理        | `packages/cli`、`packages/worker-gateway`、`packages/serve` | 无（复用既有内部接口） | `workspace/worktree/1` 能力、`personal-worker-worktree.ts`、`WORKSPACE_WORKTREE` 中继、`POST /v1/personal-workers/workspaces/:id/worktree`、SQLite 增量 `source_workspace_id`、`status` 可选 `isWorktree` 布尔字段、完整单测与回环集成测试   |
| **切片 3**           | Web Shell 创建/清理 Worktree 工作区 UI + 六语言 + 真实环境 E2E | 仅 `packages/web-shell`                                     | 无                     | `PersonalWorkerWorktreeCreateDialog.tsx`、`PersonalWorkerWorktreeRemoveDialog.tsx`、`PersonalWorkerWorkspaceMenu.tsx` 入口接入、`ManagedSessionsPage.tsx` 0 行改动、组件测试与真实浏览器/Worker 端到端验证（含桌面/移动端与浅/深色截图证据） |

### 6.2 切片 1 精确文件清单与实际规模

| 文件路径                                                     | 操作 | 实际净变更                  | 职责                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------ | ---- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/cli/src/worker/personal-worker-git-layout.ts`      | 新增 | `+503` 行                   | 共享 linked worktree 校验器：`resolvePersonalWorkerGitLayout`、`readGitPointerFile`（`O_NOFOLLOW \| O_NONBLOCK`）、`resolveContainedPointer`、有界无软链/无特殊文件元数据树遍历（含独立目录预算的引用/reflog 遍历）、`verifyReftable`、`scanGitConfigFile`、共享目录 inode + 关键文件 signature 混合身份生成器 |
| `packages/cli/src/worker/personal-worker-git.ts`             | 修改 | `+24 / -121`（净 `-97` 行） | 用 `resolvePersonalWorkerGitLayout(repoRoot, allowedRoots, deadline)` 替换内联 `checkoutIdentity` 与 `verifyReftable`，在 `readWorkspaceGit` 前后校验；对 linked worktree 扫描 worktree 局部配置文件                                                                                                           |
| `packages/cli/src/worker/personal-worker-git-legacy.ts`      | 修改 | `+98 / -181`（净 `-83` 行） | 用 `resolvePersonalWorkerGitLayout(root, allowedRoots, deadline)` 替换 `checkedPersonalGitDir`；分离 `commonDir` 与 `gitDir` 构建临时 overlay；改为 `--git-dir=${layout.gitDir}` 扫描 config 并在读后复验拓扑身份                                                                                              |
| `packages/cli/src/worker/personal-worker-git-layout.test.ts` | 新增 | `+640` 行                   | 基于真实临时 Git 主仓与 linked worktree 的全量正向与负向逃逸安全单测（含伪造非 `worktrees` 拓扑与 reftable）                                                                                                                                                                                                   |
| `packages/cli/src/worker/personal-worker-git.test.ts`        | 修改 | `+388 / -2` 行              | 协议 v1 `runPersonalWorkerWorkspaceGit` 的 linked worktree 测试、双路径 >20,000 refs 主仓兼容、路径 A 主仓已中和配置兼容、兄弟 worktree 并发提交及 TOCTOU/逃逸拒绝                                                                                                                                             |
| `packages/cli/src/worker/personal-worker-git-legacy.test.ts` | 修改 | `+163` 行                   | 旧路径 `handleWorkspaceGit` 的 linked worktree 测试（`status`/`diff`/`config.worktree`、逃逸拒绝）；保持第 `313–329` 行主仓 `commondir` 拒绝测试原样绿灯                                                                                                                                                       |

**切片 1 实际总规模**：生产代码净增 `+323` 行、测试代码净增 `+1,189` 行，零文件越出 `packages/cli/src/worker/`。

### 6.3 切片 1 验收与全负向逃逸测试矩阵

| 类别                                                        | 测试用例                                                                                                                                                                                                                                                                                                                                                            | 预期结果（路径 A / 路径 B）                                                                                                                         |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **正向 — 主仓库兼容**                                       | 既有主仓 `capabilities`/`status`/`diff`/`diffFile`/`log`、子目录 `cwdRelative`、reftable 仓库、Husky `core.hooksPath`、离线 partial clone                                                                                                                                                                                                                           | 全部既有测试保持 `200` 通过                                                                                                                         |
| **正向 — 同根 Linked Worktree**                             | `allowedRoots = [parent]`；主仓 `parent/main`，通过 `git worktree add` 创建 `parent/.qwen-worker-worktrees/main/wt-1`                                                                                                                                                                                                                                               | 路径 A：`capabilities`（`workspaceGit: 1`）、`status`、`diff`、`diffFile`、`log` 全 `200`；路径 B：`status` 与 `diff` 全 `200` 且分支/计数/补丁准确 |
| **正向 — 跨 `allowedRoots` Linked Worktree**                | `allowedRoots = [rootA, rootB]`；主仓在 `rootA/main`，linked worktree 在 `rootB/wt-1`                                                                                                                                                                                                                                                                               | `gitDir` 与 `commonDir` 均落在 `allowedRoots` 内 -> 双路径 `200`                                                                                    |
| **正向 — 兄弟 Worktree 并发写入**                           | 读取 `wt-1` 期间，在 `wt-2`（或 `main`）并发执行 `git add` + `git commit` 改动 `commonDir/objects`、`refs`、`packed-refs`                                                                                                                                                                                                                                           | `wt-1` 读取保持 `200`（不因共享目录 `mtimeNs` 变化误报 `409`）                                                                                      |
| **正向 — Worktree 子目录 `cwdRelative`**                    | 路径 A 对 linked worktree 内子目录 `cwdRelative: "packages/sub"` 发起查询                                                                                                                                                                                                                                                                                           | `200` 返回仓库级状态/差异/日志                                                                                                                      |
| **正向 — 合法 `config.worktree`**                           | 开启 `extensions.worktreeConfig = true` 且 `config.worktree` 仅含良性键 `core.autocrlf = false`                                                                                                                                                                                                                                                                     | 双路径 `200`                                                                                                                                        |
| **负向 — `.git` 文件逃出 `allowedRoots`**                   | `.git` 写入 `gitdir: /outside/repo/.git/worktrees/wt-1` 或相对路径 `../../../outside/...`                                                                                                                                                                                                                                                                           | 路径 A：`workspace_git_scope_invalid`；路径 B：`409 workspace_git_unavailable`                                                                      |
| **负向 — `commondir` 逃出 `allowedRoots`**                  | `gitDir` 在 `allowedRoots` 内，但 `<gitDir>/commondir` 指向 `/outside/repo/.git`                                                                                                                                                                                                                                                                                    | 拒绝（`workspace_git_scope_invalid` / `409`）                                                                                                       |
| **负向 — `mainRepoRoot` 在 `allowedRoots` 外**              | `.git` 目录直接落在未授权父目录下                                                                                                                                                                                                                                                                                                                                   | 拒绝（`workspace_git_scope_invalid` / `409`）                                                                                                       |
| **负向 — 双向回指伪造**                                     | 伪造 worktree 的 `.git` 指向兄弟 `<main>/.git/worktrees/real`，但后者 `<gitDir>/gitdir` 指向 `real/.git`                                                                                                                                                                                                                                                            | 拒绝（`workspace_git_scope_invalid` / `409`）                                                                                                       |
| **负向 — 非 worktree gitdir**                               | `.git` 文件指向 `<other>/.git`、`<main>/.git/modules/sub`（子模块）或 bare `mirror.git`                                                                                                                                                                                                                                                                             | 拒绝（`workspace_git_scope_invalid` / `409`）                                                                                                       |
| **负向 — 主仓 `.git` 内植入 `commondir`**                   | 既有 `personal-worker-git-legacy.test.ts:313-329` 用例及路径 A 对等用例                                                                                                                                                                                                                                                                                             | 拒绝（`workspace_git_scope_invalid` / `409`）                                                                                                       |
| **负向 — `alternates` / `http-alternates`**                 | 在 `commonDir/objects/info/` 或 `gitDir/objects/info/` 放置 `alternates` 或 `http-alternates`                                                                                                                                                                                                                                                                       | 拒绝（`workspace_git_scope_invalid` / `409`）                                                                                                       |
| **负向 — `.git` 内部符号链接穿越**                          | 在 `<repoRoot>/.git`、`<gitDir>`、`<gitDir>/commondir`、`<gitDir>/gitdir`、`<gitDir>/HEAD`、`<gitDir>/config.worktree`、`<commonDir>/config`、`<commonDir>/info/exclude`、`<commonDir>/info/attributes`、`<commonDir>/shallow`、`<commonDir>/logs/refs/stash`、`<commonDir>/refs/heads/evil`、`<commonDir>/objects/pack`、`<commonDir>/objects/ab` 任一位置植入软链 | 全部变体一律拒绝（`workspace_git_scope_invalid` / `409`）                                                                                           |
| **负向 — 特殊文件 / FIFO 阻塞攻击**                         | 在 `<repoRoot>/.git`、`<gitDir>/commondir` 或 `<commonDir>/config` 放置命名管道（FIFO，POSIX）                                                                                                                                                                                                                                                                      | 通过 `O_NONBLOCK \| O_NOFOLLOW` 立即拒绝，不阻塞超时                                                                                                |
| **负向 — `config.worktree` 或 `commonDir/config` 恶意配置** | 注入 `core.fsmonitor`、`filter.evil.clean`、`include.path`、`includeIf.*.path`、`diff.external`、`core.worktree`、`core.attributesfile`、`core.excludesfile`、`merge.evil.driver`                                                                                                                                                                                   | 拒绝且不触发任何外部命令执行（用哨兵标记文件验证）                                                                                                  |
| **负向 — 读中 TOCTOU 替换**                                 | 通过 mock `read` 钩子在执行中途替换 `<repoRoot>/.git`、`<gitDir>/commondir` 或 `<commonDir>/config`                                                                                                                                                                                                                                                                 | 读后身份复验捕获替换并 fail-closed                                                                                                                  |
| **负向 — 指针语法走私**                                     | 指针文件包含 `\n`、`\r`、`\0`、`\`、`a/../b` 或超过 `8192` 字节                                                                                                                                                                                                                                                                                                     | 拒绝（`workspace_git_scope_invalid` / `409`）                                                                                                       |

## 7. 风险、权衡与需拍板的决策项

| 编号   | 决策点                                                                                                 | 推荐默认方案                                                                                                                                                                                             | 备选方案与权衡                                                                                                                                                                                                                                                  |
| ------ | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D1** | **仅 `repoRoot` 自身在 `allowedRoots` 时的目标路径策略**（`dirname(repoRoot)` 不在 `allowedRoots` 内） | 默认 fail-closed 返回 `409 worktree_parent_outside_allowed_roots`，给出 CLI 提示 `qwen worker roots add <parent-dir>`（若有其他非嵌套 `allowedRoots` 则一并返回候选）。                                  | 仅当 `git check-ignore -q .qwen/worktrees` 通过时允许回退到 `<repoRoot>/.qwen/worktrees/<slug>`。权衡：方便单仓库 `--allow-root` 的 `qwen-code` 场景，但打破非嵌套隔离原则（`SessionWorktreeGit.requireSeparateRepository`），且会造成主仓 grep/glob 重复命中。 |
| **D2** | **`worktree:remove` 对本地分支的保留策略**                                                             | 默认保留本地分支（`deleteBranch: false`）；显式勾选时仅执行安全合并删除 `git branch -d`，仅在 `force: true` 与 `deleteBranch: true` 同时确认时执行 `git branch -D`。                                     | 删除 worktree 时总是同步删分支。权衡：用户在强制删目录后更容易误丢未合并提交。                                                                                                                                                                                  |
| **D3** | **切片 2/3 中手工绑定 linked worktree 的 UI 识别方式**                                                 | 在切片 2 让 `status` 额外返回可选布尔字段 `isWorktree?: boolean`（配合 `personal_workspaces.source_workspace_id`），使远端手工创建后绑定的 linked worktree 也能零额外请求显示「删除 Worktree 并解绑…」。 | 仅对经 DW5 创建的 worktree（`source_workspace_id != null`）显示清理入口。权衡：更保守，但手工在 `orangepi` 上创建的 worktree 只能解绑、无法从 UI 一键清理。                                                                                                     |
| **D4** | **路径 B（`personal-worker-git-legacy.ts`）向路径 A（`/workspaces/git/read`）的长期收敛**              | DW5 第一期保持双路径同时健壮（对现有 `#23359` / `#23608` 部署零冲击）；Web Shell 收敛至 `ManagedWorkspaceGitDialog` 留作独立后续 PR。                                                                    | 在 DW5 内一并将 Web Shell Personal Worker Git 迁移至 `/workspaces/git/read`。权衡：显著扩大切片 3 变更面，且要求 Java、Gateway 与 Worker 同步升级。                                                                                                             |

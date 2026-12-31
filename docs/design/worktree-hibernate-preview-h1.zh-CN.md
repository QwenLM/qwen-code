# 工作树休眠只读预览与资格诊断（H1）

[English](worktree-hibernate-preview-h1.md) | [简体中文](worktree-hibernate-preview-h1.zh-CN.md)

## 问题与边界

pnpm 工作区中的关联 Git 工作树在暂停开发后，往往仍保留体积可观的 `node_modules` 与可再生构建产物。在后续切片实现实际休眠执行或 Web Shell 界面之前，daemon 需要一个严格只读的诊断接口，用于判定单个关联工作树是否具备安全休眠资格、以稳定的机器可读原因码解释全部阻断项、给出有界的依赖/构建产物/快照字节估算，并声明后续恢复所需命令与元数据。

H1 堆叠在 R1（`POST /workspaces/:workspace/git/worktrees/artifacts/release/preview` 与 `/release`）之上，坚持以下硬边界：

- **严格只读**：绝不删除 `node_modules` 或任何文件，绝不对目标检出执行 `pnpm install` 或 `npm run build`，绝不在磁盘上创建快照归档或元数据文件。
- **不回归相邻能力**：不修改现有自动 retention、磁盘准入、C1 `GET /workspaces/:workspace/git/worktrees/storage-preview`、R1 `artifacts/release` 以及 `GET /workspaces/:workspace/git/worktrees` 列表行为；普通工作树列表绝不触发递归扫描。
- **Serve 与 SDK** 提供预览接口。Core 将现有元数据序列化逻辑与预览共用，保持快照格式不变。Web Shell UI 留待 H4 实现。

## 范围

H1 新增一条只读 HTTP 路由及其 TypeScript SDK 契约：

- Serve 路由：`POST /workspaces/:workspace/git/worktrees/hibernate/preview`，接收 `{ path: string }`，实现于独立模块 `packages/serve/src/routes/workspace-git-worktrees-hibernate-preview.ts`，并在 `packages/serve/src/routes/workspace-git-worktrees.ts` 中与现有 Git 工作树路由并列注册。
- TypeScript SDK：在 `packages/sdk-typescript/src/daemon/git-worktree-types.ts` 定义 H1 响应类型（并经 `src/daemon/types.ts`、`src/daemon/index.ts` 与 `src/index.ts` 导出），在 `packages/sdk-typescript/src/daemon/DaemonClient.ts` 的 `WorkspaceDaemonClient` 新增 `workspaceGitWorktreeHibernatePreview(path: string)`。

## 设计

### 作用域与运行时归属

该路由作用域为 `selected-runtime`：

- 通过 `resolveTrustedRuntime()` 解析目标工作区，对未知（`400`）、未信任（`403`）或未激活（`503`）工作区 fail-closed，绝不回退到主运行时。
- 在开始检查前与写出响应前校验 `runtime.generationGuard?.assertOpen()`，若代次在请求期间关闭则通过 `sendGenerationClosedError()` 返回 `503 workspace_runtime_unavailable`。
- 调用 `applyReadHeaders()` 设置只读响应头，并将 `AbortController` 绑定至响应提前断开事件，确保流式 Git 探测与目录遍历及时中止。
- 校验 `{ path }`（缺失或空值返回 `400 invalid_path`），并严格匹配 `listGitWorktrees(runtime.workspaceCwd, runtime.env.effectiveEnv)` 列表（未注册路径返回 `404 worktree_not_found`）。

### 跨平台支持矩阵

| 宿主平台                         | 支持状态 | 进程占用与挂载安全策略                                                                                                                                          | 失败 / 不支持语义                                                                                                                                                                                       |
| -------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Linux（`linux`）**             | 支持     | 通过 `/proc/<pid>/cwd` 探测活跃进程工作目录；通过 `/proc/self/mountinfo` + 逐条目 `stat.dev` 检查挂载边界                                                       | 若 `/proc` 或 `mountinfo` 无法读取，fail-closed 返回 `worktree_process_unknown` / `worktree_mount_unknown`                                                                                              |
| **macOS（`darwin`）**            | 支持     | 通过 `lsof -n -P -d cwd -F n`（`ENOENT` 时回退 `/usr/sbin/lsof`，带超时与缓冲上限，要求解析出非空结果）探测活跃进程工作目录；通过逐条目 `stat.dev` 检查挂载边界 | 若 `lsof` 缺失、受沙箱限制、超时或返回空输出，fail-closed 返回 `worktree_process_unknown`                                                                                                               |
| **Windows（`win32`）及其他平台** | 不支持   | 在完成路由与工作树注册校验后立即短路返回，不读取目标检出目录内容                                                                                                | 返回 HTTP `200`、`eligible: false`、`reasons: ['platform_unsupported']`、所有字节字段为 `null` 且零磁盘写入（仍执行 `400 invalid_path`、`404 worktree_not_found`、`503 workspace_runtime_unavailable`） |

H1 严格只读且不引入新的 daemon 能力标志；其独立维护 Linux + macOS 只读预览平台矩阵（`isHibernatePreviewPlatformSupported`），**不把** R1 的 Linux-only 变更删除能力（`worktreeArtifactRelease` / `isWorktreeArtifactReleaseSupported`）当作只读预览授权。

### 资格判定与 Fail-Closed 安全门禁

对于已注册工作树，路由返回 HTTP `200` 与 `v: 1` 结构化诊断对象。任何阻止安全休眠的条件都会向 `reasons` 追加稳定的 snake_case 原因码，且当且仅当 `reasons` 为空时 `eligible` 为 `true`。任一关键安全检查无法判定时必须 fail-closed。

1. **结构与边界门禁（提前返回，不读取越界目录内容）**：
   - 主工作树（`worktree_is_main`）、bare 条目（`worktree_is_bare`）、prunable 条目（`worktree_prunable`）。
   - 目标路径缺失、非目录、为符号链接或规范路径不一致（`worktree_path_missing`、`worktree_path_invalid`、`worktree_symlink_escape`、`worktree_path_unknown`）。
   - 复用 `resolveWorktreesOwnership()` 与 `workspaceRegistry.listAllEntries()`：拒绝本身为已注册工作区或包含嵌套工作区的检出（`worktree_is_workspace`）、归属兄弟工作区的检出（`worktree_owned_by_workspace`，且不泄露兄弟路径、不扫描其磁盘）以及归属未知情形（`worktree_ownership_unknown`、`worktree_workspace_check_unknown`）。
   - 校验 `<worktree>/.git` 为同设备普通文件，并调用 `verifiedWorktreeGitDir()` 核验 Git 身份（`worktree_git_identity_unknown`、`worktree_cross_mount`）。
   - 通过 Linux `/proc/self/mountinfo` 与逐条目 `stat.dev` 检查挂载边界（`worktree_cross_mount`、`worktree_mount_unknown`）：一旦发现跨挂载或挂载信息未知即提前停止，不再读取目标依赖、构建产物或快照元数据，所有字节字段返回 `null`。
2. **活跃度、锁与嵌套门禁**：
   - 工作树锁（`worktree_locked`）、基于归属汇总及跨所有受管运行时的 `countLiveSessionsIn()` 活跃会话检查（`worktree_session_active`、`worktree_session_unknown`）、工作目录进程占用探测（Linux 读取 `/proc/<pid>/cwd`，macOS 调用 `lsof`，探测不可用时 fail-closed 为 `worktree_process_unknown`；检测到进程占用时返回 `worktree_process_running`）。
   - 通过 `listGitWorktrees()` 与目标检出内非空工作树目录检查嵌套工作树（`nested_worktree`、`nested_worktree_unknown`），并复用 `worktreeAdminHoldsModules()` 与 `worktreeHoldsSubmodules()` 检查已填充子模块（`populated_submodule`、`submodule_status_unknown`）。
   - 复用 `probeExistingGitIndexLock()` 检查 index lock（`worktree_git_locked`），并结合校验过的 `gitDir` 标记与 `worktreeHasPendingGitOperation()` 检查未完成 Git 操作（`worktree_operation_in_progress`、`worktree_operation_unknown`）。
3. **只读快照资格校验（对齐 `worktree-snapshot-service.ts`）**：
   - 显式传递 `--git-dir`、`--work-tree`、`NO_EXEC_CONFIG` 与 `--no-optional-locks`，在 `InventoryBudget` 约束下执行 `status` 与流式 `git ls-files --stage -v -z`。
   - 干净检出返回 `snapshot: { required: false, dirty: false, eligible: true, estimatedSourceBytes: 0 }`。
   - 仅含未跟踪文件、工作区修改、已跟踪删除或不可丢弃忽略文件的脏检出，在满足全部快照捕获不变式时具备资格（`snapshot.required: true`、`snapshot.eligible: true`）。
   - 拒绝无 HEAD（`worktree_head_missing`）、hidden index bit（`assume-unchanged` 或非法 `skip-worktree`，复用 `hasHiddenIndexBit()`，原因码 `snapshot_hidden_index_bit`）、staged 与工作树内容分离（`snapshot_staged_worktree_mismatch`）、`skip-worktree` 路径暂存修改（`snapshot_staged_skip_worktree`）、未解决合并冲突（`snapshot_unmerged_conflict`）、非 UTF-8 删除路径或符号链接目标（`snapshot_non_utf8_path`）、大小写变体受保护路径（`.GIT`、`.QWEN-SESSION`，原因码 `snapshot_protected_path`）、非普通文件条目（`snapshot_non_regular_entry`）、嵌套 Git 仓库（`nested_repository`），以及超出 `DEFAULT_SNAPSHOT_MAX_FILES` / `DEFAULT_SNAPSHOT_MAX_BYTES` 上限（`snapshot_bounds_exceeded`）。
   - 快照文件系统不变式与 `planDeltaSnapshotCapture` 的整树遍历（`walkWorktreeTree`）对齐：在单一共享 `InventoryBudget` 下遍历所有未被排除的目录——包括普通已跟踪目录与无需快照的干净检出——拒绝嵌套 FIFO/套接字/设备（`snapshot_non_regular_entry`）以及已跟踪干净符号链接的非 UTF-8 目标（`snapshot_non_utf8_path`）。可丢弃忽略树（`node_modules`、`dist`、各类缓存、嵌套工作树）按计划器一致跳过，非可丢弃忽略目录由既有增量字节遍历覆盖；该校验遍历与计划器一致不额外施加目录深度上限，但访问条目总数与耗时仍受 `DEFAULT_STORAGE_INVENTORY_MAX_ENTRIES` 与 `DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS` 全局预算约束。
   - 整树遍历逐个检查子目录，识别 Git 的 `.git` 文件或目录，以及裸仓库同时存在的 `HEAD`、`objects` 和 `refs` 标记。即使 Git 状态没有单独列出目录，也能识别已跟踪目录中的仓库和未跟踪的裸仓库。
   - 快照条目包括普通文件、符号链接和空目录，空目录也包括被 Git 忽略但需要保留的目录。快照源文件按逻辑大小计量，同一 inode 只计一次。预览复用快照序列化逻辑，检查包含删除路径和重命名源路径的 UTF-8 元数据是否超过 64 KiB。两个提交 ID 的长度均按登记的 HEAD 计算，未知会话按 UUID 预留空间，无法获得托管工作树标识时使用工作树目录名。实际捕获时会再次检查完整元数据。元数据或源文件超限均返回 `snapshot_bounds_exceeded`，快照和恢复空间估算均为 `null`。
4. **依赖与锁文件一致性校验（`dependencies`）**：
   - 使用不跟随符号链接的同设备有界读取（`openNoFollow`）读取 `package.json`、`.nvmrc`、`pnpm-lock.yaml`、`node_modules/.modules.yaml`（同时兼容 pnpm v11 JSON 与 pnpm v9/v10 YAML）以及 `node_modules/.pnpm/lock.yaml`。
   - 输出 `present`、`rootKind`（`directory` | `symlink` | `missing` | `unsupported`）、`packageManagerDeclared`、`packageManagerInstalled`、`lockfileMatchesInstalled`（`boolean | null`）与 `estimatedBytes`（`number | null`）。
   - 比较声明与已安装的 `packageManager` 前会归一化去除 corepack 完整性哈希后缀（如 `pnpm@11.24.0+sha512...` 与 `pnpm@11.24.0` 视为一致），版本不一致时记录 `package_manager_mismatch`。
   - 验证 `node_modules` 为同设备普通目录、经 Git 忽略且无已跟踪文件、包含与 `.modules.yaml#virtualStoreDir` 一致的 `.pnpm` 虚拟存储目录，且 `pnpm-lock.yaml` 与 `node_modules/.pnpm/lock.yaml` 逐字节一致（不一致记为 `lockfile_mismatch`）。遍历 `node_modules` 时跳过 pnpm 内部正常符号链接而不跟随。
5. **有界字节估算、保守部分诊断与实际限制**：
   - 复用 `daemon-storage-inventory.ts` 的**单一全局 `InventoryBudget`**（`DEFAULT_STORAGE_INVENTORY_MAX_ENTRIES = 100,000`、`DEFAULT_STORAGE_INVENTORY_MAX_DEPTH = 8`、`DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS = 3,000`）与 `previewFileBytes()`——绝不把三阶段预算累加放大，不跟随符号链接、不跨设备、不跨嵌套仓库，并对 `dependencies.estimatedBytes` 与 `buildOutputs.estimatedBytes`（已忽略且未跟踪的 `dist` 与 `packages/*/dist`）仅计量单链接文件（`stat.nlink === 1`）。
   - **诊断顺序（`snapshot → buildOutputs → dependencies`）**：在挂载边界核验通过后，H1 在同一全局预算内优先完成快照资格与构建产物诊断，再在剩余预算内执行依赖元数据与 `node_modules` 递归扫描。由于 `measureContainedDirectory()` 同时承担 `trackNestedRepoMarkers()` 嵌套仓库检查，依赖未扫完可能遗漏未检查的嵌套仓库，因此截断后**仍严格保持** `eligible: false`、`inventory_budget_exhausted`、`dependencies.estimatedBytes: null` 与 `restoreRequirements.estimatedRestoreFreeBytes: null`，同时保留此前已独立完成的 `snapshot` 与 `buildOutputs` 诊断结果。
   - **保守 fail-closed 边界**：未知挂载或跨挂载（`worktree_mount_unknown` / `worktree_cross_mount`）仍在任意阶段立即阻断并令全部估算返回 `null`；全局预算在 `snapshot` 前/中耗尽、请求取消或快照元数据不完整时保持全量保守（`snapshot.eligible: null`、`buildOutputs.estimatedBytes: null`、`dependencies.estimatedBytes: null`、`estimatedRestoreFreeBytes: null`）。
   - **H1 对大型 pnpm monorepo 的实际限制**：若目标检出的 `node_modules` 目录超过 8 层、10 万条目或 3 秒扫描上限（例如含深层嵌套 `node_modules` 或超 10 万条目的大型 monorepo），H1 将确定性返回 `eligible: false`、`inventory_budget_exhausted` 及 `null` 依赖/恢复字节估算，但仍可输出已完成的 `snapshot` 与 `buildOutputs` 诊断；面向超大型依赖树的完整资格判定留待 H1 之后评估。
   - `restoreRequirements` 仅声明恢复所需命令（如 `corepack pnpm install --frozen-lockfile`，存在 `build` 脚本且有可再生构建产物时追加 `corepack pnpm run build`）、`packageManager`、`lockfileDigest`（`sha256:<hex>`）、`nodeVersion` 以及 `estimatedRestoreFreeBytes`（`number | null`，仅当依赖、构建产物与快照诊断全部完成时计算），绝不实际执行。所有字节数均为有界只读估算，由于硬链接、写时复制 reflink、全局内容寻址存储共享及文件系统块分配等因素，**绝不宣称为保证可释放的物理磁盘空间**。

### 响应契约（`v: 1`）

```ts
{
  v: 1,
  path: string,
  eligible: boolean,
  reasons: string[],
  dependencies: {
    present: boolean,
    rootKind: 'directory' | 'symlink' | 'missing' | 'unsupported',
    packageManagerDeclared?: string,
    packageManagerInstalled?: string,
    lockfileMatchesInstalled: boolean | null,
    estimatedBytes: number | null,
  },
  buildOutputs: {
    estimatedBytes: number | null,
  },
  snapshot: {
    required: boolean,
    dirty: boolean | null,
    eligible: boolean | null,
    estimatedSourceBytes: number | null,
  },
  restoreRequirements: {
    commands: string[],
    packageManager?: string,
    lockfileDigest?: string,
    nodeVersion?: string,
    estimatedRestoreFreeBytes: number | null,
  },
}
```

## 验证与验收标准

- Serve 单元测试（`packages/serve/src/routes/workspace-git-worktrees-hibernate-preview.test.ts`）按平台边界清晰分层：
  - 跨平台契约套件在所有操作系统（Linux、macOS、Windows）上无条件运行，验证 `isHibernatePreviewPlatformSupported()`、`parseDarwinLsofCwds()`、`400 invalid_path` / `404 worktree_not_found` / `503 workspace_runtime_unavailable`、不支持平台的稳定 `platform_unsupported` fail-closed 响应（全 `null` 字节估算与磁盘零改动），以及 macOS 上 `lsof` 不可用时的 `worktree_process_unknown` 兜底。
  - 支持平台全路径套件在 Linux 上必全量运行（macOS 上当 `lsof` 可探测当前用户 cwd 时全量运行；Windows 等不支持平台通过 `describe.skipIf` 跳过以避免误红），覆盖合格干净检出、合格未跟踪/修改检出、缺 `node_modules`、symlink `node_modules`、缺 `.modules.yaml`、`packageManager` 不匹配、`pnpm-lock.yaml` 与安装副本不一致、staged 与工作树分离、hidden index bit（`assume-unchanged` 与 `skip-worktree`）、populated submodule、nested worktree、活跃会话、运行进程占用、兄弟 workspace、主检出、locked/operation-in-progress/`index.lock`、generation 关闭、预算与深度耗尽返回 `null`，以及预览前后磁盘完全无变化断言。
- 快照文件系统测试覆盖已跟踪目录中的嵌套仓库、裸仓库、排除可丢弃文件后的空目录、逻辑大小恰好达到和超过 512 MiB 的稀疏文件硬链接，以及经 JSON 序列化后超过 64 KiB 的批量删除和重命名。
- SDK 单元测试（`packages/sdk-typescript/test/unit/DaemonClient.worktree-hibernate-preview.test.ts`）覆盖 URL/body 构造、eligible 与 blocked 诊断响应、类型导出以及旧 daemon 404 透传。
- 在临时 Git 仓库与隔离随机端口 daemon 上完成 shipped HTTP 冒烟验证，不触碰 `4170` 或任何真实用户 worktree。
- 验收标准：
  1. H1 预览路由与现有 C1、R1 及 remove 路由并列注册，不改变任何已有接口行为。
  2. 任一关键检查未知均 fail-closed，并返回稳定机器可读原因码。
  3. 预算耗尽或出错时字节估算返回 `null`，绝不把未知报成 `0`。
  4. 预览过程对目标检出与 Git 管理目录零写入、零删除。
  5. `DaemonClient.ts` 净增行数 ≤ 15 行，且全部源文件与测试文件体积门禁通过。

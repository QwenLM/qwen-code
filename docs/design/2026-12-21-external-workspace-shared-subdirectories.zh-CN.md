# 共享外部工作区子目录按需初始化设计

[English](2026-12-21-external-workspace-shared-subdirectories.md) | [简体中文](2026-12-21-external-workspace-shared-subdirectories.zh-CN.md)

状态：已实现增量改动，待 CI 验收。跟踪 [issue #21793](https://github.com/QwenLM/qwen-code/issues/21793)，并承接 [issue #18544](https://github.com/QwenLM/qwen-code/issues/18544) 剩余的子目录生命周期缺口。

## 问题陈述与背景

在 `provisioner=external-workspace` 下将多工作区或多助手宿主应用迁移到 Managed Agent 时，需要在单个共享外部存储挂载与 Worker 上承载多个相互隔离的逻辑工作区。

在当前 `main` 分支上，[PR #18545](https://github.com/QwenLM/qwen-code/pull/18545) 已允许登记为 `isolationClass: "workspace"` 的外部存储接受不同规范化 `cwdRelative` 的会话，并复用以 `mountRoot` 为键的同一运行绑定（`ExternalWorkspaceEligibility.registrationCurrent` 与 `WorkspaceRuntimeResolver.resolve`）。但当宿主创建会话并指定一个远端外部挂载上尚未存在的 `cwdRelative` 子目录时，Worker 侧的上下文安装会失败：

- `POST /internal/managed-runtime/v3/context`（位于 `packages/cli/src/serve/managed-context-worker.ts` 的 `registerManagedContextRoutes`）通过 `ManagedContextMount.resolve(cwdRelative)` 校验目录，要求子目录已预先存在于磁盘。
- 缺失的 `cwdRelative` 返回 `409 managed_context_unavailable`，导致 Broker 在 `WorkspaceRuntimeTransport.acquire` 的外部路径（此时已完成存储占用声明）将轮次失败为 `503 runtime_session_acquire_failed`。

## 设计决策：选择方案 2 而非方案 1

Issue #21793 评估了两条架构路径：

1. **方案 1（不在本期范围）：** 允许多个逻辑 `ma_workspace` 记录共享同一个外部 `storage_id`，将 `ma_storage_owner` / `ma_runtime_slot` 与 1:1 `workspace_id` 解耦。
2. **方案 2（本期选定）：** 正式以单一已登记 `workspace_id`（`isolationClass: "workspace"`）配合共享外部 `mountRoot` 下的受校验 `cwdRelative` 子目录作为标准模式，并在 Worker 侧补齐缺失子目录的初始化能力。

### 决策依据

- 方案 2 直接建立在 #18545 已发布的放置模型与兄弟目录围栏之上，无需重构控制面所有权模型，也无需修改数据库 Schema。
- `ExternalWorkspaceMaterializationStore`（1:1 `workspace_id == storage_id == registeredAliasId`）、`ExternalWorkspaceProvisioner`（`canonicalCwd == mountRoot`）以及 `V1__managed_schema.sql` 均保持原样与稳定。

## 范围边界

### 本期范围

1. **`installContext` 期间的 Worker 侧子目录初始化：** 在以 `isolationClass: "workspace"` 启动且未启用 `privateRoot` 的 `external-workspace` Worker 上，按需创建 `mountRoot` 下缺失且已通过校验的 `cwdRelative` 子目录。
2. **严格的目录围栏与禁止符号链接穿越：** 绝不经由符号链接（内部链接、越界链接或悬空链接）、非目录路径段、非规范化路径或被替换的挂载根创建目录。
3. **保留既有注册围栏与运维指引：** 不削弱 `external_storage_registration_mismatch` 或不可变 `mountRoot` 校验；明确说明新建多工作区外部实例应将共享父目录登记为 `mountRoot`。
4. **明确隔离边界文档：** 明确说明共享外部存储仅提供目录级软隔离。

### 非本期范围（后续按需拆分）

- 方案 1 中多个 `ma_workspace` 共享同一外部 `storage_id` / runtime slot 的控制面改造。
- 任何数据库 Schema 变更（不改动 `V1__managed_schema.sql`）。
- 工作区级 `ma_memory_store` 隔离（当前约束为 `UNIQUE (tenant_id, owner_actor_key)`）。
- 将 `ma_workspace` 发现/列表、`instructions_text`、`ma_workspace_access`、`ma_channel_binding`、`ma_schedule` 重新按子目录划分的 Managed Agent 原生能力。
- 就地放宽或迁移已登记为子目录的旧 `mountRoot` 注册记录。
- 改变 `local-process`（`WorkspaceRuntimeResolver.requireDirectory` 与本地 Worker）、`ssh-process`、CSI、`privateRoot` 或 `session` 隔离外部 Worker 对缺失目录的拒绝语义。

## 方案设计

### 控制面核验（无需修改生产代码）

`external-workspace` 的控制面准入与获取路径本身不检查远端文件系统：

- `WorkspaceSelection` / `WorkspaceRelativePath.normalize` 在持久化会话前完成 `cwdRelative` 的词法校验与规范化。
- `ExternalWorkspaceEligibility.registrationCurrent` 已对 `isolationClass: "workspace"` 的外部 Files 及外部公开 Shell/扩展配置放行任意规范化 `cwdRelative`，同时保持 `session` 或省略 `isolationClass` 的注册仅允许 `.`。
- `WorkspaceRuntimeTransport.acquire` 对 `external(context)` 直接执行 `verifyExternalAcquisition` -> `ownership.claim` -> `delegate.installContext`，不会调用 `WorkspaceRuntimeResolver.requireDirectory`（该检查仅作用于 `LOCAL_PROCESS` 分支）。

### Worker 侧 `ManagedContextMount.ensureDirectory`

在 `packages/cli/src/serve/managed-context-worker.ts` 中为 `ManagedContextMount` 新增 `ensureDirectory(cwdRelative)`，并仅在 `POST /internal/managed-runtime/v3/context` 路由中满足以下条件时调用：

```ts
transport === 'external' &&
  boot.isolationClass === 'workspace' &&
  !boot.privateRoot;
```

`ensureDirectory(cwdRelative)` 的执行步骤如下：

1. **复核词法规范形式：** 校验 `normalizeWorkspaceRelativePath(cwdRelative) === cwdRelative`，拒绝任何非法或非规范化输入，不触碰磁盘。
2. **根目录 `.` 处理：** 直接委托 `this.resolve('.')`。`ensureDirectory` 绝不自行创建 `mountRoot`（挂载根由 `activateManagedExternalStorage` 负责创建与校验）。
3. **只读快路径：** 先调用 `this.resolve(cwdRelative)`；若目录已存在且通过存储校验、固定根校验、规范路径与 `R_OK | X_OK` 权限校验，则直接返回，不产生任何写系统调用。
4. **写入前的挂载与固定根校验：** 确认 `isHostAbsolute(mountRoot)`，执行 `verifyStorage()`（核验 `privateDirectory(mountRoot)` 及 `R_OK | W_OK | X_OK`），解析 `root = realpath(mountRoot)`，确认 `stat(root)` 为目录，并在 `#root` 已固定时核对 `{ dev, ino }` 一致。任一检查失败即返回 `undefined`，不创建任何目录。
5. **逐段校验并单层创建（不使用 `mkdir -p`）：** 从 `current = root` 开始遍历 `cwdRelative.split('/')`：
   - 校验 `path.relative(root, next)` 非空且满足 `isContainedRelative`。
   - 调用 `fs.lstat(next)`（不跟随符号链接）：
     - 若 `next` 已存在，只要满足 `isSymbolicLink()`、`!isDirectory()` 或 `realpath(next) !== next` 立即拒绝。
     - 若 `lstat` 返回 `ENOENT`，再次核对 `realpath(mountRoot) === root`、`mountRoot` 的 `{ dev, ino }` 未变化且 `realpath(current) === current`，随后单层调用 `fs.mkdir(next, { mode: 0o700 })`。若并发 `installContext` 触发 `EEXIST`，重新执行 `fs.lstat(next)` 并复核非符号链接、目录类型及 `realpath(next) === next`。
     - 其他错误一律 fail-closed 返回 `undefined`。
6. **最终核验：** 返回 `this.resolve(cwdRelative)`，确保新建目录满足与既有目录完全一致的存储连续性、固定根、规范路径与访问权限不变量。

### `installContext` 之外的只读不变量

- 工具执行、MCP、Hooks、Provider 路由、扩展 `bindContext`/探针以及兄弟会话目录隔离检查继续只调用只读的 `mount.resolve(cwdRelative)`。
- 若已安装会话的目录在 `installContext` 之后被删除或替换，工具调用将 fail-closed（返回 `409`），绝不静默重建目录。
- `session` 隔离的外部 Worker 以及所有非外部 Worker（`local-process`、`ssh-process`、CSI、`privateRoot`）在 `installContext` 时继续调用 `mount.resolve(cwdRelative)`，对缺失目录返回 `409 managed_context_unavailable`。

## 运维指引与注册围栏

- **不削弱 `external_storage_registration_mismatch`：** `ExternalStorageRegistrationStore` 与 `ExternalWorkspaceProvisioner` 继续强制不可变别名注册与 `canonicalCwd == mountRoot`。此前将子目录登记为 `mountRoot` 的旧注册不支持就地放宽。
- **多工作区注册方式：** 对于新的多工作区外部实例，应将共享父目录登记为 `mountRoot` 并显式设置 `isolationClass: "workspace"`，完成物化后在创建会话时传入各自的规范化 `cwdRelative`（例如 `projects/alpha` 与 `projects/bravo`）。Worker 将在首次 `installContext` 时以 `0o700` 权限初始化缺失子目录。

## 安全与隔离边界

- **仅提供目录级软隔离：** 在同一外部存储挂载与 Worker 上按 `cwdRelative` 划分逻辑工作区仅提供目录级软隔离（会话工作目录分离配合 Worker 侧文件工具的兄弟目录围栏）。
- **硬隔离保持独立：** 跨不可信负载的强多租户或安全边界隔离（文件系统/进程/凭据硬隔离）不属于共享卷工作区范围，应继续按 [issue #15081](https://github.com/QwenLM/qwen-code/issues/15081) 使用独立的 Worker 与存储卷。
- **已知边界说明：** 由于多个逻辑工作区共用同一个 `workspace_id`，工作区级控制面元数据（`ma_workspace` 列表、`instructions_text`、`ma_workspace_access`、`ma_channel_binding`、`ma_schedule`）以及用户级全局 `ma_memory_store` 仍按现有范围共享，如需细粒度拆分将由后续专题跟进。

## 验证计划与验收标准

### 自动化验证

在 `packages/cli/src/serve/managed-external-workspace-subdir.test.ts` 中新增单元测试与回环外部 Worker 集成测试，并复跑邻近测试套件（`managed-external-publication.test.ts`、`managed-context-worker.test.ts`）：

1. 在 `workspace` 隔离的外部 Worker 上，首次 `installContext` 自动以 `0o700` 创建缺失的多级子目录（`projects/alpha/nested`、`projects/bravo/nested`）；两会话同名相对文件读写互不串扰，跨兄弟目录读取被拒绝，释放一个会话后另一个会话不受影响。
2. 并发 `installContext` 请求指向同一缺失多级子目录时均成功返回 `200`，不会因 `EEXIST` 失败。
3. 路径中存在越界符号链接、内部符号链接、悬空符号链接或普通文件时，均返回 `409 managed_context_unavailable`，且不在目标或外部目录中创建任何内容。
4. 已创建的会话目录在 `installContext` 之后被删除时，后续工具执行 fail-closed（`409`）且不会重建目录。
5. `session` 隔离的外部 Worker 与非外部 `workspace` 隔离 Worker 仍对缺失子目录返回 `409 managed_context_unavailable`，且不写磁盘。
6. `ManagedContextMount.ensureDirectory` 拒绝非规范化/越界路径，在固定 `mountRoot` 的 `(dev, ino)` 被替换后拒绝写入，且对 `.` 绝不创建缺失的 `mountRoot`。
7. 类型检查、Lint、格式化与 CI 门禁全部通过，且 `V1__managed_schema.sql` 未被修改。

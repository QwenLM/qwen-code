# Hosted Session 的层级 Workspace 指令

[English](2026-12-23-hosted-hierarchical-instructions.md) | [简体中文](2026-12-23-hosted-hierarchical-instructions.zh-CN.md)

- **日期：** 2026-12-23
- **状态：** 提议中
- **扩展：** [从 Managed 存储读取 Hosted 指令](2026-12-10-hosted-managed-instructions.zh-CN.md)，取代其非目标“按工作目录的指令、层级发现”以及“一条 Workspace 记录，在根目录读取”这一决策
- **相关：** [Managed Workspace 绑定契约](2026-09-25-managed-workspace-binding-contract.zh-CN.md)、[External Hosted Workspace](2026-10-25-external-hosted-workspace.zh-CN.md)

## 1. 问题陈述

本地 CLI 和 `qwen serve` 会加载从工作目录一直到项目根目录的所有 `QWEN.md` 和
`AGENTS.md`。因此在 `packages/payments` 中工作的 Session 既能看到仓库规则，也
能看到 payments 模块的规则。

Hosted Session 只能看到 Workspace 根目录。它的 Workspace 层来自 `ma_workspace`
中的一条记录（`instructions_revision`、`instructions_source`、
`instructions_text`）。一次性导入只读取 Workspace 根目录的 `QWEN.md` 和
`AGENTS.md`，而 `JdbcManagedSessionInstructions.pin` 无论 Session 的
`cwd_relative` 是什么都发布这段文本。把模块规则放在模块旁边的 monorepo 在
Managed Agent 中会丢失这些规则，同一仓库在 CLI 与 Hosted Session 中表现不一致。

有三项约束决定了改动方式：

- 导入 worker 每次调用最多返回 64 KiB stdout，最长运行 15 秒
  （`WorkspaceFileProcess`）。当前 `instructions` 操作把两个根文件放进 56 KiB
  的回复中。整棵目录树的回复放不下。
- `InstructionTexts.assemble` 只截断尾部。层级变多后，排在最后、最具体的文件会
  最先被截掉。
- 基础设计的目标仍然成立：Session 的文本在首个模型请求之前确定，在 Session 内
  不变，任何 turn 路径都不为它发起 Runtime 往返。

## 2. 目标与非目标

目标：

- Hosted Session 获得从 Workspace 根目录到其逻辑工作目录路径上的每个
  `QWEN.md` 和 `AGENTS.md`，顺序与 CLI 一致。
- 一条 Workspace 记录、一个 revision、一个 source。`expectedRevision`、运维侧
  丢失回复重试和一次性导入保持现有语义。
- `LOCAL`、`SSH_LOCAL` 和 `EXTERNAL` Workspace 都支持嵌套文件。
- Hosted Harness、`managed-instructions/1` 能力和 `workspaceInstructionsRef`
  契约不变。
- 只有根文件且总长不超过 64 KiB 上限的 Workspace 生成与现在逐字节相同的文本
  （当根文件超过 56 KiB 单页 worker 上限或 64 KiB 上下文上限时，分页与 pin 时
  公平截断会尽量保留各文件更多内容，而不再在 worker 侧提前截断或丢弃尾部）。

非目标：

- 跟随仓库文件的实时编辑，与基础设计相同。
- Session 切换工作目录时重新 pin。
- `@import`、`.qwen/rules`、`.qwen/QWEN.local.md` 以及 `context.fileName` 覆盖。
- 感知 `.gitignore` 的扫描。
- Web Shell UI 以及上传用户本地文件。

## 3. 方案

### 3.1 语义与顺序

每个指令文件用其相对 Workspace 根目录的规范化路径标识，例如 `QWEN.md` 或
`packages/payments/QWEN.md`。文件名为 `QWEN.md` 或 `AGENTS.md`。

对于逻辑工作目录为 `d` 的 Session，选中的文件是父目录为 `.` 或 `d` 的祖先
（包括 `d` 本身）的那些文件。查找从不越过 Workspace 根目录。顺序与 CLI 一致
（`getMemoryFilePathsInternalForEachDir` 先按文件名循环，再从根目录向下按目录
循环）：

1. 所有选中的 `QWEN.md`，从根目录向下到 `d`；
2. 所有选中的 `AGENTS.md`，从根目录向下到 `d`。

示例 Workspace：

```text
QWEN.md
AGENTS.md
packages/payments/QWEN.md
packages/payments/refunds/AGENTS.md
packages/web/QWEN.md
```

位于 `packages/payments/refunds` 的 Session 依次 pin `QWEN.md`、
`packages/payments/QWEN.md`、`AGENTS.md` 和
`packages/payments/refunds/AGENTS.md`。位于 `.` 的 Session pin `QWEN.md` 和
`AGENTS.md`，与现在完全相同。`packages/web/QWEN.md` 只对 `packages/web` 及其下
级目录中的 Session 生效。

每个文件沿用现有的分段格式。标签为其相对路径，因此根文件的标签保持不变：

```text
--- Context from: packages/payments/QWEN.md ---
...
--- End of Context from: packages/payments/QWEN.md ---
```

### 3.2 存储

通过新的兼容增量迁移 `V11__compat_workspace_instruction_files.sql` 为
`ma_workspace` 增加一个可空列：

| 列                   | 含义                                                                                                              |
| -------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `instructions_files` | `MEDIUMTEXT` JSON `{"revision":1,"files":[{"name":"<path>","text":"..."}],"truncated":false}`；仅 `IMPORTED` 设置 |

规则：

- 该迁移仅新增一个可空列（不对已有列新增 `CHECK` 约束），满足 `compat_` 契约，
  旧版本构建无需迁移即可继续启动并读取 `instructions_text`。
- `ManagedInstructionStore` 保证 `instructions_files` 仅在 `IMPORTED` 记录上写
  入（并记录所属的 `instructions_revision`），在 `API` 写入时清空为 `NULL`。
  旧版本写入的 `instructions_files = NULL` 行，以及滚升/回滚期间旧版本更新了
  `instructions_revision` 却未更新 `instructions_files` 导致的过期列，都会在
  revision 校验不匹配时平滑回退到 `instructions_text`。
- `files` 按 `name` 排序，路径唯一，最多 64 项，每个 `text` 最多 64 KiB UTF-8 且
  不含 NUL，合计最多 512 KiB。
- `truncated` 记录导入触及扫描或大小上限（§3.3）。
- 对 `IMPORTED` 记录，`instructions_text` 存储 `d = .` 时的拼装结果。公开的
  `text` 字段和根目录 Session 的快速路径保持不变。
- 对 `API` 记录，`instructions_files` 为 `NULL`，`instructions_text` 适用于所有
  工作目录，与现在相同。

每次写入仍在一条以 `instructions_revision` 为条件的 `UPDATE` 中替换整条记录。
`writeWorkspace` 保持单行比较并设置，丢失回复重试会比较包括
`instructions_files` 在内的已存记录。

### 3.3 从 `LOCAL` 和 `SSH_LOCAL` 导入

worker 的 `instructions` 操作增加两个可选请求字段：

```json
{
  "protocolVersion": 1,
  "operation": "instructions",
  "recursive": true,
  "after": "packages/a/QWEN.md"
}
```

不带 `recursive` 时，该操作行为与现在完全相同。带上后，worker 会：

1. **遍历**：用 `fs.opendir` 按排序顺序遍历 Workspace 根目录，不跟随符号链接
   目录。跳过 `.git`、`node_modules`、`.qwen-child-workspaces` 以及所有以
   `.qwen-managed-` 开头的名称（包括 Session worktree）。上限：深度 32、扫描
   20,000 个条目、8 秒截止、64 个候选文件。触及任一上限时设置
   `truncated: true`。
2. **读取**：按现有 `readInstructionFile` 规则读取每个候选文件：真实路径必须
   位于根目录内且不得经过私有路径段（`.git`、`.qwen-child-workspaces`、
   `.qwen-managed-*`）、只读普通文件、非阻塞打开、最多 64 KiB 并带现有截断
   提示。物理文件去重按祖先链生效（最浅目录优先，同目录内规范文件优先于符号链
   接）：仅当同一物理文件已在相同目录或祖先目录输出时才跳过。这样既保留更宽的
   根/祖先符号链接作用域（如 `QWEN.md -> pkg/QWEN.md`）与独立兄弟目录的符号链
   接，又避免任一 Session 在祖先链上重复注入同一文件。
3. **分页**：按路径顺序返回 `after` 之后的候选文件，直到回复将超过现有 56 KiB
   预算；还有剩余时把最后一个返回的路径设为 `next`。单个文件即使放入空回复也
   放不下时，按现有提示截断。

回复：

```json
{
  "protocolVersion": 1,
  "files": [{ "name": "packages/a/QWEN.md", "text": "..." }],
  "next": "packages/a/QWEN.md",
  "truncated": false
}
```

`WorkspaceFileStore.instructionFiles` 在整个导入期间持有读取许可，反复调用该
操作直到没有 `next`。调用满 12 次、累计 30 秒或已收集 512 KiB 文本时提前停止，
并记录 `truncated: true`。基础设计的失败规则不变：临时失败不记录任何内容，下一
次 admission 重试；无法访问文件的存储只记录一次空导入。存储拒绝其文本的单个文件（例如含 NUL）
会被跳过并记录日志，而不是丢弃整次导入。

### 3.4 `EXTERNAL` 物化与运维同步

`workspace:materialize-external` 和
`POST /internal/managed-workspaces/v1/workspaces/{workspaceId}/instructions`
中的 `instructionFiles` 保持 `{name, text}` 结构。`name` 现在接受相对路径：

- 必须是 `WorkspaceRelativePath.normalize` 下的规范形式，文件名为 `QWEN.md` 或
  `AGENTS.md`。
- 任一路径段不得为 `.git`、`node_modules`、`.qwen-child-workspaces`，也不得以
  `.qwen-managed-` 开头。
- 路径唯一，顺序任意。服务端在存储或计算摘要前排序，因此物化的幂等摘要与顺序
  无关。新回执对规范文件目录 JSON 做摘要；重放时，仅包含根目录文件的请求也兼
  容升级前（V10）按拼装根文本计算的摘要，从而保留既有根目录回执的幂等重放，
  而新增嵌套文件或修改内容仍报 `idempotency_conflict`。
- 适用 §3.2 的数量和大小上限，超出的请求以 `instructions_too_large` 拒绝。
  `workspace:materialize-external` 与运维同步 Workspace 指令的封闭请求体上限从
  160 KiB 提高到 640 KiB（`/default-user-instructions` 保持 160 KiB）。
- 空列表仍记录 `''` 且不含文件。

现有发送 `QWEN.md` 和 `AGENTS.md` 的调用方保持有效。基础设计中“顺序错误即拒绝”
的规则被移除，因为顺序不再有意义。

### 3.5 API

不新增也不删除路由。

- 公开和运维的 Workspace 指令 `GET` 路由，对带有已存文件的 `IMPORTED` 记录增加
  `files`（`[{name, text}]`）和 `filesTruncated`。`text` 仍是 `.` 的拼装结果。
- 带 `text` 的 `POST` 设置 source 为 `API` 并清空 `instructions_files`，与现在
  一样覆盖所有目录。
- 带 `importFromWorkspace: true` 的 `POST` 执行 §3.3 的递归导入。
- OpenAPI 契约和 `WorkspaceInstructions` 响应模型在同一变更中更新。

### 3.6 Session pin

`JdbcManagedSessionInstructions.resolve` 随 Session 行一起读取 `cwd_relative`，
并推导逻辑工作目录：

- 没有 worktree 的 Session 使用 `cwd_relative`。
- 使用 Session worktree 的 Session，其 `cwd_relative` 位于
  `.qwen-managed-worktrees/<id>` 之下。worktree 镜像仓库顶层，所以逻辑目录是
  worktree plan 的 `repositoryRelative` 与 `worktreeRoot` 之后剩余部分的拼接。
- 子 Session 仍复制父 Session 的文本，与其自身 `cwd_relative` 无关。

`ManagedInstructionStore.workspaceTextForSession` 接收逻辑目录。当 `d = .` 或
记录没有文件时，直接返回 `instructions_text`，根目录 Session 不读取 JSON。否则
按 §3.1 选择文件，并用公平截断拼装：

- 选中内容超过 64 KiB 时，每个文件按同一个共享长度截断（通过二分查找确定），
  且仅当附带截断提示后的 UTF-8 字节数严格小于原文时才截断，否则保留原文。这
  保证总字节数随上限单调非降，接近上限的较短文件保持完整，任何一层都不会因另
  一层而失去全部文本。
- 若仅分段标签就放不下，则回退到现有的尾部截断。

公平截断从 worker 移到 `InstructionTexts`，使导入和运维同步遵循同一规则。资源
发布、首次 pin 生效以及 64 KiB 资源上限不变。

### 3.7 Harness 与诊断

没有任何变化。Harness 仍然收到一个最多 64 KiB 的 `workspaceInstructionsRef`，
context usage 仍只报告一个 `Workspace instructions` 条目。

### 3.8 兼容性与版本偏差

- `V11__compat_workspace_instruction_files.sql` 是 `compat_` 增量迁移：现有 H2
  和 MySQL 目录可原地升级无需重建，支持 `compat_` 的旧版本构建仍可直接在 V11 目
  录上运行并读取根目录的 `instructions_text`。
- 本地 worker 随服务端一起发布。
- 运行旧 worker 的 `SSH_LOCAL` 节点会忽略 `recursive` 和 `after`。它在同一个
  `name` 字段下返回根文件且不带 `next`，导入退化为现在的仅根目录结果。
- 位于旧服务端之后的新 worker 收不到 `recursive`，行为与现在相同。

## 4. 设计决策与理由

| 决策                                                             | 被否决的方案                          | 理由                                                                                                                                      |
| ---------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 一条记录以一个 revision 保存 Workspace 的完整文件集合。          | 每个目录一条记录，按祖先链懒导入。    | `expectedRevision`、运维同步和一次性导入保持不变。`EXTERNAL` 运维方本就持有整个仓库。pin 只是数据库读取。一个 revision 不会混合新旧文件。 |
| 在 `ma_workspace` 上使用 JSON 列。                               | 文件子表。                            | 写入仍是一条条件单行 `UPDATE`。子表需要加锁后删除再插入，并处理孤儿行。文件数量有界，在 Java 中按路径选择无需索引。                       |
| 带 `recursive` 标志的分页 `instructions` 操作。                  | 提高 64 KiB worker 上限，或新增操作。 | 该上限保护所有文件操作。标志让旧 worker 以根文件作答；未知操作会让所有针对旧 `SSH_LOCAL` 节点的导入失败。                                 |
| 保留 `name` 并让其承载相对路径。                                 | 新增 `path` 字段。                    | 旧 worker 和现有运维负载无需改变结构即保持有效。                                                                                          |
| 文件名优先顺序：先所有 `QWEN.md`，再所有 `AGENTS.md`，均根在前。 | 目录优先顺序。                        | 与 CLI 一致，同一仓库在各处得到相同顺序。                                                                                                 |
| 在 pin 时公平截断。                                              | 保留尾部截断。                        | 尾部截断会先丢掉最具体的文件。                                                                                                            |
| 止于 Workspace 根目录。                                          | 像 CLI 一样止于 Git 根目录。          | Workspace 根目录是租户边界，其上方的文件不是 Workspace 内容。                                                                             |
| 在 Session 创建时 pin；切换 cwd 保留已 pin 的文本。              | 切换 cwd 时重新 pin。                 | 稳定的 system instruction 能保留 provider 前缀缓存，重新 pin 需要新的 Harness 协议和恢复规则。                                            |
| 触及上限时以 `truncated: true` 停止。                            | 让导入失败。                          | 大型 monorepo 仍能获得大部分规则，上限可通过 `filesTruncated` 看到，运维方可以同步或设置文本。                                            |

## 5. 约束、风险与缓解

- **导入延迟。** `LOCAL` 或 `SSH_LOCAL` 上的首次 admission 通常与现在一样只调用
  一次 worker。最坏情况上限为 30 秒而非 15 秒。之后的 admission 只读数据库。
- **大型仓库。** 上限可能截断导入，`filesTruncated` 会报告这一点。API `text` 和
  运维同步仍是兜底手段。
- **不需要的文件。** 除 `node_modules` 外，vendored 或生成目录中的指令文件也会
  被导入。它们只对在这些目录中工作的 Session 生效。
- **可见性。** Workspace 读者可以通过 `GET` 读取每个已存文件，与现在可以读取
  `text` 一样。
- **过期。** 编辑嵌套文件在重新导入或同步前不生效，与现在的根文件相同。切换工作
  目录的 Session 保留其已 pin 的文本。
- **符号链接。** 物理去重沿祖先链从最浅目录向下执行（同目录内规范文件优先）。
  根或祖先符号链接（如 `QWEN.md -> pkg/QWEN.md`）保留其更宽的作用域并跳过较深
  的重复项，彼此独立的兄弟目录符号链接各自生效，且任何 Session 都不会在祖先链
  上重复收到同一物理文件。
- **大小。** 每个 Workspace 的存储上限为 512 KiB 文本。pin 的层仍最多 64 KiB。

## 6. 验证计划与验收标准

Java（含 MySQL IT）：

- `InstructionTexts`：路径校验、唯一性、数量和大小上限；嵌套目录的选择与顺序；
  单调公平截断保持短文件（含接近上限的较短文件）完整并保留每一层；64 KiB 以内
  的仅根目录选择与现在的拼装逐字节相同；存储 JSON 带 revision 绑定往返校验。
- `ManagedInstructionStore`：导入存储文件、根文本和 revision 1；并发 admission
  只导入一次；被拒绝的单个文件被跳过而其余文件照常存储；`text` 清空文件；混版
  滚升/回滚残留的过期 `instructions_files` 回退到 `instructions_text`；带嵌套
  路径的运维同步、过期 revision、拆分后的请求体上限（160 KiB / 640 KiB）和丢
  失回复重试；`filesTruncated` 能往返。
- `JdbcManagedSessionInstructions`：位于 `packages/a/b` 的 Session pin 整条链；
  worktree 路径映射到逻辑目录；子 Session 复制父 Session；位于 `.` 的 Session
  pin 现在的文本。
- `ExternalWorkspaceMaterializationTest`：嵌套 `instructionFiles`、与顺序无关的
  摘要、新的请求体上限以及被拒绝的路径。
- `WorkspaceFileStoreTest`：分页直到没有 `next`、旧 worker 的回复，以及 12 次、
  30 秒和 512 KiB 的停止条件。
- 针对更新后 OpenAPI 的 API 契约测试。

TypeScript（`managed-workspace-files.test.ts`）：

- 不带 `recursive` 的请求保持现有结果。
- 递归遍历跳过所列目录、不跟随符号链接目录、忽略离开根目录的链接、同一物理文件
  只存一次、在 56 KiB 内用 `after` 和 `next` 分页，并在每个上限处报告
  `truncated`。

E2E：

- 含 `QWEN.md` 和 `packages/a/QWEN.md` 的 `LOCAL` Workspace：位于 `packages/a`
  的 Session 在首个请求的 context usage 中显示两者；位于 `.` 的 Session 只显示
  根文件。
- 编辑 `packages/a/QWEN.md` 后，新 Session 在 `importFromWorkspace` 之前保持
  不变。
- 用嵌套文件同步的 `EXTERNAL` Workspace：该模块中的下一个 Session 能看到它们，
  运行中的 Session 保留其快照。

验收条件：

- 基础设计中的每种 Session 都从首个请求起获得其逻辑目录对应的链。
- 仅含根文件的 Workspace 生成的文本不变。
- 没有 Hosted turn 为指令发起 Runtime 读取。
- Harness 及其协议不变。

## 7. 未决问题

- 64 个文件、512 KiB 和 30 秒是否是合适的上限？
- `LOCAL` 和 `SSH_LOCAL` 注册时是否应提前执行导入（基础设计已提出该问题）？
- `GET` 是否应接受 `cwd_relative`，以预览该目录中的 Session 将 pin 的文本，供
  未来的设置 UI 使用？

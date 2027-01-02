# D73：只读 `switchBranch` 计划契约与 `workspaceGitSwitchPlan` 能力信号

[English](managed-git-d73-switch-plan.md) | [简体中文](managed-git-d73-switch-plan.zh-CN.md)

## 问题与范围

[D12b](managed-git-d12b-refs.zh-CN.md) 在 `packages/serve/src/managed-git/refs/refs.ts` 中实现了 `switchBranch` 的直接执行，但未将其纳入 `plan(ctx, { phase: 'prepare' | 'actual', input })` 预演契约。受监督的 LOCAL Git 写操作编排（D28/D29b）要求在写入准入前完成严格只读的 `prepare` 预测，并在执行后通过独立 `actual` 观测比对全部六个快照字段（`head`、`symbolicRef`、`index`、`files`、`refs`、`config`）。

D73 补齐引用工作器的 `switchBranch` 预演与观测契约，并使探针派发边界与所宣告能力保持一致，但不开放服务端 Java 调度或前端写控件：

- 在 `packages/serve/src/managed-git/refs/refs.ts` 中为 `switchBranch` 补齐只读 `prepare` 与独立 `actual` 六字段快照支持。
- 在 `packages/serve/src/managed-runtime-bootstrap.ts` 中新增独立能力信号 `workspaceGitSwitchPlan: 1`，同时原样保留 `workspaceGitRefs: 1` 与 `workspaceGitRefsPlan: 1` 以保持向后兼容。
- 同步对齐 `packages/serve/src/managed-workspace-git.ts`（`runGitProbe`）：允许工作区级（`!scope`，无 `sessionFileScope`）的 `switchBranch` 经由 `gitPlan`（`prepare`/`actual`）和 `gitRefs`（`run`）路由到 `refs.ts`，同时严格保留带 `sessionFileScope`（`scope != null`）的会话链接工作区拒绝（返回 `workspace_git_unsupported`）。
- 在 `packages/serve/src/managed-git/refs/refs.test.ts`、`refs.switch-plan.test.ts`、`managed-runtime-bootstrap.capability.test.ts`、`managed-workspace-upload.process.test.ts` 和 `managed-runtime-bootstrap.git-worker.test.ts` 中覆盖树投影、忽略文件冲突预检、`actual.files` 失败封闭观测、能力握手以及工作区放行/会话工作区拒绝的探针路由测试。
- D73 明确不涉及（留待 D74+）：`packages/managed-agent-server` 中的 Java 运行器/服务/投影改动，以及 `packages/web-shell` 前端改动。

## 六字段快照契约

`plan(ctx, { phase, input })` 现支持引用工作器的全部五种写操作（`createBranch`、`switchBranch`、`addRemote`、`setRemote`、`removeRemote`），对只读查询 `operation: 'refs'` 仍返回 `400`。

### `before` 与 `actual`

`prepare.before` 与 `actual` 均通过 `--no-optional-locks` 从实时仓库状态计算六个 `Evidence` 字段（绝不修改 `.git/index` 或任何仓库字节）：

| 字段          | 计算口径                                                                                                                                                                                                                                                                               |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `head`        | `git rev-parse --verify HEAD^{commit}`（40 或 64 位小写十六进制 OID）                                                                                                                                                                                                                  |
| `symbolicRef` | `sha256(symbolic-ref --quiet HEAD)`（detached 时为 `HEAD`，不受同名 `HEAD` 引用干扰）                                                                                                                                                                                                  |
| `index`       | 流式计算 `git ls-files -svz` 输出的 `sha256`                                                                                                                                                                                                                                           |
| `files`       | 流式执行 `git status --porcelain=v1 -z --untracked-files=all --ignore-submodules=none`，并套用共享 `statusScope` pathspec（`.git`、`.qwen-child-workspaces`、`.qwen-managed-*`，各自含目录形式与递归形式）：输出为空时为 `sha256('[]')`；非空时为原始 NUL 分隔 UTF-8 状态流的 `sha256` |
| `refs`        | 对 `for-each-ref --format=%(refname)%00%(objectname)%00%(symref)` 排序后计算 `sha256(JSON.stringify(allRefs.sort()))`，列表上限 `1 MiB`                                                                                                                                                |
| `config`      | 原始 `<common>/config` 字节的 `sha256`，上限 `1 MiB`                                                                                                                                                                                                                                   |

在 `before` 与 `actual` 中统一按真实状态计算 `files` 具备两条关键性质：

1. 对 `switchBranch`，`prepare` 要求工作区完全干净（`before.files === sha256('[]')`，`intended.files === sha256('[]')`）。若真实 `git switch` 中断或异常退出导致工作区残留修改、删除、暂存或未跟踪文件（即使同时遗留陈旧 `.git/index.lock`），`actual` 仍可通过 `--no-optional-locks` 正常观测并对真实脏状态流哈希，使 `actual.files !== intended.files`，触发 fail-closed 捕获。
2. 对 `createBranch` 与远端写入，干净工作区场景仍返回 `sha256('[]')`（兼容全部既有断言）；脏工作区场景下 `before.files === intended.files === actual.files` 保持一致，同时能够捕获 `prepare` 与 `actual` 之间的外部工作区漂移。

### `switchBranch` 的 `intended`

当 `switchBranch` 的 `phase === 'prepare'` 通过全部守卫时，`intended` 六字段精确定义为：

- `head`：目标分支尖端剥离为 commit（`rev-parse --verify <oid>^{commit}`）
- `symbolicRef`：`sha256('refs/heads/' + name)`（确保与 `before.symbolicRef` 不同）
- `index`：由剥离后的目标 commit 树流式投影为 `git ls-files -svz` 逐字节格式的 SHA-256 摘要
- `files`：`sha256('[]')`
- `refs`：与 `before.refs` 保持不变。工作器逐跳检查解析到当前分支的符号引用链。经由 `HEAD` 的链会随切换改变 `%(symref)`，即使两个分支指向同一提交也会被拒绝。直接指向分支的稳定别名仍可使用。
- `config`：与 `before.config` 保持不变

## 只读 `prepare` 守卫与索引投影

`switchBranch` 在 `prepare` 与直接 `run` 中执行完全一致的前置守卫，任何不满足条件的状态均在写入前返回 `409`，且 `prepare` 严禁写入工作区或 `.git/`：

1. **通用守卫**：严格普通对象与分支名语法校验（`400`）；规范 `.git` / 工作树 / 防符号链接校验；禁用敏感配置键（`include*`、`extensions.worktreeconfig`、`url.*`、`filter.*`、`credential.*`、`submodule.*`、`core.worktree`、`core.attributesfile`、`core.excludesfile`、`core.sparsecheckout`、`core.fsmonitor`、`core.hookspath`、`core.ignorestat`、`extensions.partialclone`）；`1 MiB` 引用证据上限（统一覆盖含 `switchBranch` 在内的全部五种计划写操作）；附加分支检出（`current.oid === head`）；`expectedHead` 与 `refsVersion` CAS 匹配；禁止存在 `MERGE_HEAD`、`CHERRY_PICK_HEAD`、`REVERT_HEAD`、`REBASE_HEAD`、`rebase-apply`、`rebase-merge`、`sequencer`、`BISECT_LOG`、`index.lock`、`HEAD.lock`；`ls-files -u` 为空；`checkBranchPaths()` 校验分支引用与 reflog 路径防符号链接及 macOS/Windows 大小写冲突。
2. **目标与索引守卫**：目标分支存在、非当前分支且未被其他 worktree 占用；目标尖端必须本身即为 commit，因此指向 annotated tag 对象的松散分支引用被拒绝（`rev-parse <oid>^{commit}` 必须等于 `<oid>`）；当前 `git ls-files -svz` 仅允许正常 stage-0 的 `H` 条目且模式为 `100644` 或 `100755`（拒绝 assume-unchanged `[a-z]`、skip-worktree `S`/`s`、未合并 `M`、子模块 gitlink `160000` 与符号链接 `120000`），且任一路径段不得为运行时私有（`.git`、`.qwen-child-workspaces`、任意 `.qwen-managed-*`，按不区分大小写匹配）。
3. **`ls-tree -rz` 到 `ls-files -svz` 精确投影**：流式读取 `git ls-tree -rz <目标 commit>`，无需将整棵树缓冲进内存。由于 Git 树排序对子树名附加虚拟尾部 `/` 比较，与索引 `cache_name_compare` 的逐字节序完全等价，`ls-tree -rz` 输出顺序与 `ls-files -svz` 逐字节一致。每条记录必须匹配 `^(100644|100755) blob <oid>\t<path>$`（拒绝 `120000` 符号链接、`160000` 子模块和非规范模式）、OID 长度与仓库一致、UTF-8 合法且无 `\uFFFD`、路径段不含空段、`.`、`..`、`.git`、`.qwen-child-workspaces` 或 `.qwen-managed-*`。运行时自有名称在任何平台上都以任意别名形态被拒绝（大小写、尾随点/空格、`:` 数据流），因为卷或服务端可能把它们规范化；`GIT~1` 这类 8.3 短名在 Windows 上拒绝。通过校验的条目按 `H <mode> <oid> 0\t<path>\0` 顺序喂入 SHA-256（空树对应空输入哈希，与空索引 `ls-files -svz` 一致）。当 `core.ignorecase` 为 `true`（或在 `darwin`/`win32` 平台）时，前置拒绝目标树内存在大小写或 NFD 归一化碰撞的文件/文件或文件/目录路径，避免切换后留下脏工作区。符号链接在目标树与当前索引两侧均被拒绝，因为托管工作区访问层拒绝任何符号链接；运行时私有路径段同样被拒绝，因为它们会写入兄弟检出，而状态探测却把它们隐藏。目标路径和当前索引路径均不得达到 128 段，最多为 126 层目录加一个文件。工作器遍历整个检出目录，计入根目录、`.git`、被忽略的文件和运行时私有路径。用目标文件数替换当前干净索引的文件数，只增加尚不存在的目标目录，并为新增元数据预留空间。即使 Git 可能清除空目录，预演也会保守地将其计入。预计总数超过 `WorkspaceGitAccess.checkTree` 的 100,000 项上限时，写入前返回 `409`。

   工作区探针另有 20,000 项 Git 元数据上限。预演和直接执行都会为缺失的索引、HEAD 引用日志及其目录、可能新增的共享索引或 reftable 文件预留空间。容量不足时返回 `503`（`workspace_git_unavailable`）。`actual` 仍能读取原检出状态。

   为避免 Git 在文件未落盘时仍报告干净，工作器要求目标绝对路径的 UTF-8 字节数小于 1024（macOS）或 4096（Linux）。对新增路径中超过 255 字节的路径段，工作器在已存在的检出根目录下用 `lstat` 检查名称长度。这样缺失的上级目录不会掩盖 `ENAMETOOLONG`，同时 APFS 仍能接受合法的多字节名称。

4. **工作区干净检查与 `--no-overwrite-ignore` 冲突预检**：先确认 `observeFiles().clean` 为 `true`——状态探测与忽略探测均套用共享 `statusScope` pathspec，使运行时托管目录永不视为工作区内容。再执行 `git diff-tree -r --no-commit-id --no-renames --raw --no-abbrev -z <head> <目标 commit>` 收集新增路径（`A`）与删除路径（`D`）。使用 `git cat-file --batch-check` 批量确认需要检出的每个不同对象都存在且类型为 blob，包括没有转换属性的文件。缺少对象或对象类型不符时，预演和直接执行在写入前返回 `409`。对每个新增路径：
   - 自顶向下使用 `lstat` 检查严格祖先目录前缀（带记忆化、永不跟随符号链接）。祖先不存在或命中 `D` 中即将删除的已跟踪非目录项时短路跳过深层检查；祖先命中未跟踪/忽略的文件或符号链接则立即返回 `409`。
   - 使用 `lstat` 检查目标路径本身。若存在未跟踪/忽略的文件或符号链接则返回 `409`（在大小写不敏感平台上，通过 NFD 折叠路径与 `(dev, ino)` 核对区分 `D` 中的合法纯大小写重命名）。若目标路径当前为目录，则使用 `opendir` 遍历（永不跟随符号链接，拒绝 `.git` 子目录），仅当内部所有非目录条目均属于 `D` 时放行（允许空目录及干净的已跟踪目录转文件替换，拒绝目录内存在被忽略文件或子仓库）。
   - 与新增目标路径无冲突的无害忽略文件与目录（如 `.env`、`node_modules/` 或同目录下不同名的被忽略文件）保持不动且正常放行。
5. **忽略规则与属性规则守卫**：目标树新增、删除或修改任意 `.gitignore`（含嵌套）且工作区存在被忽略文件时返回 `409`，因为切换会把该文件暴露为未跟踪项；目标树新增、删除或修改任意 `.gitattributes` 时无条件返回 `409`，因为 `text`/EOL 归一化可能在检出后弄脏已跟踪文件。当仓库大小写不敏感（macOS/Windows 或 `core.ignorecase=true`）时，规则文件名先折叠为小写，并同时剥离尾随点/空格与 `:` 数据流后缀，因为大小写不敏感的卷或服务端可能把这些写法映射到真正的规则文件。仅持有无害忽略文件的仓库仍可正常切换。
6. **既有转换规则**：当仓库已存在（本次切换未修改的）`.gitattributes` 且把路径标记为文本——`text` 显式设置、`text=auto`，或同样隐含文本的裸 `eol`——或设置 `filter`/`working-tree-encoding`，或开启 `core.autocrlf`（Git 接受的全部布尔拼写：`true`/`yes`/`on`/`1`）或 `input` 时，先用一次只读 `git cat-file --batch` 扫描本次新增/修改的目标 blob，逐路径记录是否含 CR 字节、以及是否与 Git 自身的启发式一致地视为二进制（前 8 KiB 内出现 NUL）。文本标记的 blob 里存 CR 正是检出与 clean 过滤器不一致的根因。只有 auto 语义（`text=auto`，或因 `core.autocrlf` 回落到 auto 的无属性路径）才采信二进制启发式，因此标记了 `text` 或裸 `eol` 的含 NUL blob 仍会被拒绝；普通 LF blob 不产生逐路径探测，大量文件的切换依然轻量。含换行的路径无法走这种按行分批的通道，改为直接探测。这些风险路径，以及任何带 `filter`、`working-tree-encoding`、`ident` 或遗留 `crlf` 属性的路径，才做只读往返核对：`git cat-file --filters <target>:<path>` 的输出经 `git hash-object --stdin --path=<path>` 必须复现目标 blob OID，否则该路径检出即脏，切换返回 `409`。普通 LF blob、二进制（`text=unset`）路径以及只配置了 `text=auto eol=lf` 的仓库不产生逐路径探测，因此大量文件的切换依然轻量。该探测不写任何内容（不带 `-w`，不改工作区），真正需要转换的路径每次切换上限 64 条，超出即失败封闭而不放行未校验 blob。
7. **最终复检**：执行 `recheck()` 与 `checkBranchPaths()`；在 `prepare` 阶段再次确认实时索引摘要仍等于 `before.index`、工作区仍干净且 `intended.symbolicRef !== before.symbolicRef`。执行阶段 `run` 另加一道 best-effort 竞态守卫：`git switch` 之后 `git status` 仍能看到的改动会以失败而非成功上报。该守卫看不到被 Git stat 缓存信任的内容，因此转换预测（上一条）才是主要防线；`core.ignorestat` 因会让二者同时失明而被拒绝。

## 能力信号与暴露给 D74 的精确契约

`managed-runtime-bootstrap.ts --help` 现输出：

```json
{
  "protocolVersion": 1,
  "capabilities": {
    "workspaceFiles": 1,
    "workspaceFileUpload": 1,
    "workspaceGitHub": 1,
    "workspaceGit": 1,
    "workspaceGitInspect": 1,
    "workspaceGitIndex": 1,
    "workspaceGitPlan": 1,
    "workspaceGitRefs": 1,
    "workspaceGitRefsPlan": 1,
    "workspaceGitSwitchPlan": 1,
    "workspaceGitHubCiPreview": 1,
    "workspaceFileSave": 1
  }
}
```

暴露给 D74 的精确边界：

- **引用工作器（`packages/serve/src/managed-git/refs/refs.ts`）**：`plan(ctx, { phase: 'prepare' | 'actual', input })` 与 `run(ctx, input)` 均已支持 `{ operation: 'switchBranch', name, expectedHead, refsVersion }` 及上述六字段 `Evidence` 契约，与 Java 侧 `WorkspaceGitMutationsWire.checkPlan`（要求 `!before.symbolicRef.equals(intended.symbolicRef)`）和 `checkActual` 完全对齐。
- **Bootstrap 能力信号（`packages/serve/src/managed-runtime-bootstrap.ts`）**：在保留原有 `workspaceGitRefs: 1` 与 `workspaceGitRefsPlan: 1` 的基础上独立宣告 `workspaceGitSwitchPlan: 1`。
- **探针路由边界（`packages/serve/src/managed-workspace-git.ts`）**：`runGitProbe` 已对工作区级（`!scope`，无 `sessionFileScope`）放开 `switchBranch` 路由到 `gitPlan`（`prepare`/`actual`，保持 `workspaceFileDirectories(..., readOnly = true)` 并强制校验 `after.identity === before.identity` 与 `after.binding === before.binding`）和 `gitRefs`（`run`，对 `workspaceFileDirectories` 传入 `readOnly = false` 以允许 `git switch` 合法刷新工作区根目录 `mtime`，同时仍强绑定 `dev:ino:birthtimeNs` + `realpath` 及 `after.binding === before.binding`），并对任何携带 `sessionFileScope`（`scope != null`）的会话链接工作区 `switchBranch` 请求在检出探测之前就返回 `workspace_git_unsupported`，使过期会话工作区保持稳定的错误码。D74 仅需在 Java `WorkspaceGitLocalRunner` / `WorkspaceGitService` / `WorkspaceGitCapabilities` 中将 `workspaceGitSwitchPlan === 1` 与 `workspaceGitRefs === 1`、`workspaceGitRefsPlan === 1` 一并纳入能力门禁并接入编排。

## 风险与约束

- **引用证据上限统一**：将 `switchBranch` 纳入 `plan` 契约后，直接调用 `run` 执行 `switchBranch` 也与 `createBranch` 及远端写入一致受 `1 MiB` 引用证据上限约束，保证 `prepare`、`run`、`actual` 三者准入语义一致。
- **非事务边界**：与 D12b 相同，`prepare` 与 `recheck` 无法消除非合作外部进程恰在 `git switch` 瞬间并发改写的竞态；受监督调用方（D74）仍须持有独占检出围栏，并通过 `actual` 完成结果对账。
- **内存与遍历开销**：工作器流式计算摘要，保留不同的目标目录、变更路径和对象 ID，并遍历检出目录以核对条目总数。`darwin`、`win32` 或 `core.ignorecase=true` 下还会记录折叠后的目标路径。
- **无符号链接检出**：`switchBranch` 拒绝目标树与当前索引中任何模式为 `120000` 的条目，与托管工作区访问层拒绝全部符号链接的规则一致。跟踪符号链接的仓库仍可读取，仅分支切换被拒绝。
- **忽略与属性规则变更**：存在被忽略文件时新增、删除或修改 `.gitignore` 的切换，以及任何触及 `.gitattributes` 的切换，都会被拒绝，确保预测为干净的切换不会留下脏检出。仅持有无害忽略文件本身不会阻止切换。
- **运行时私有路径**：目标树或当前索引跟踪 `.git`、`.qwen-child-workspaces` 或任意 `.qwen-managed-*` 路径段时一律拒绝，因为状态探测会隐藏这些路径，而检出仍会把它们写入工作区（包括兄弟链接工作树）。
- **blob 转换有界**：既有规则的往返核对对每条受影响路径产生两次只读 Git 调用，且每次切换上限 64 条路径，因此在 `text` 属性下的大批量重命名会失败封闭，而不是无界运行。

## 验收与验证

- 真实临时 Git 仓库用例验证 `prepare` 严格只读（`.git/HEAD`、`.git/index` 与工作区零改动），并验证 `prepare.intended` 与真实 `run` 后 `actual` 在 `100644` 普通文件、`100755` 可执行文件、中文与特殊字符路径、树/索引排序边界、空孤儿树、同 commit 不同分支切换以及关联工作树下逐字节一致。
- 前置守卫与冲突矩阵用例验证 detached `HEAD`、目标缺失/为当前分支/被其他工作树占用、`160000` 子模块、目标树或当前索引中的 `120000` 符号链接、目标树或当前索引中的运行时私有路径段、指向 annotated tag 对象的分支引用、`--assume-unchanged`/`--skip-worktree`、脏工作区、进行中状态与锁文件（含 `HEAD.lock`）、过期 CAS 令牌、并发脏写、涉及被忽略文件的 `.gitignore` 规则变更（含大小写折叠的 `.GitIgnore`）、任意 `.gitattributes` 变更（含大小写折叠的 `.GitAttributes`）、在既有 `.gitattributes` 或 `core.autocrlf` 下检出即脏的目标 blob，以及各类 `--no-overwrite-ignore` 冲突均在 `prepare` 阶段返回 `409`，同时放行无害忽略文件及干净的已跟踪目录/文件互换。
- 私有路径用例验证 `.qwen-managed-worktrees`、`.qwen-child-workspaces` 与 `.qwen-managed-*` 条目不会污染切换预测或 `createBranch` 基线。
- 异常观测用例验证切换残缺或工作区漂移（含残留 `.git/index.lock`）时 `actual.files !== intended.files` 能 fail-closed 捕获，同时 `createBranch` 与远端写入在干净和脏工作区下均保持自洽。
- 回归测试覆盖目标 blob 缺失、新目录下超长的文件名和完整路径、经由 `HEAD` 的符号引用与稳定别名、引用日志和分离索引增长，以及保留忽略文件后恰好达到或超出工作区上限的情况。
- 能力与探针测试验证打包及进程握手均宣告 `workspaceGitSwitchPlan: 1` 且保留 `workspaceGitRefs: 1` 与 `workspaceGitRefsPlan: 1`，验证经由 `runGitProbe` 的工作区级 `gitPlan(prepare)` → `gitRefs(switchBranch)` → `gitPlan(actual)` 闭环，并验证会话链接工作区持续以 `workspace_git_unsupported` 拒绝。
- 完整本地及 CI vitest 验收清单见 `.qwen/e2e-tests/managed-git-d73-switch-plan.md`。

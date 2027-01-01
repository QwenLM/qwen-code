# 托管 Git D12a：索引操作与观测

[English](managed-git-d12-index.md) | [简体中文](managed-git-d12-index.zh-CN.md)

## 问题与范围

只读 Worker 无法预测或证明索引写入，仅凭 HEAD 也无法证明暂存或提交的结果。本变更仅落地 `packages/serve/src/managed-git/index/` 下的独立引擎及其测试，源自 Phase 2C G8 索引引擎及其后续加固修复（开发于 Phase 2C 分支，尚非本分支祖先提交）。仓库内尚无任何源码 import 它：不包含能力声明、bootstrap、HTTP、UI 或环境白名单变更。在后续接线 PR 提供集成契约前它空落地。

集成调用方（而非本模块）必须授权访问、钉住精确的规范化检出、在整条 `prepare` → `run` → `actual` 期间持有独占写访问（checkout lease，检出租约），在 `actual` 前证实进程停止，并通过 `plan('actual')` 对未知或不一致的结果结算，而不是重试 `run`。本层在文件系统上额外施加纵深防御：

- `root` 必须是包含普通 `.git` **目录**的绝对规范化目录，并用 `managed-workspace-github-repo.ts`（本树内已有）中的 `findGitRootWithin(root, root)` 验证（拒绝符号链接 `config` 或 `config.worktree` 及外部 gitdir/commondir）。链接工作树（`.git` 文件）和 Session 工作树被拒绝。
- 配置严格按白名单准入：**白名单以外的任何本地配置键按策略一律返回 409**，而不只是可执行键。准入键为 `core.{repositoryformatversion,filemode,bare,logallrefupdates,ignorecase,precomposeunicode,autocrlf,eol,hookspath,untrackedcache,quotepath}`、`extensions.objectformat`、`gc.auto`、`index.version`、`feature.manyFiles`、`commit.gpgsign`、`color.ui`、`remote.*.{url,fetch}`、`branch.*.{remote,merge}` 和 `user.{name,email}`。准入集合内，可执行或可覆盖的行为全部由命令行参数固定：`core.hooksPath`（`-c core.hooksPath=/dev/null`，同时阻断 `reference-transaction` 等钩子）、`commit.gpgsign`（`-c commit.gpgsign=false`）、`core.untrackedCache`（`-c core.untrackedCache=false`）、`core.quotePath`（`-c core.quotePath=false`）、`color.ui`（`-c color.ui=false`）；`gc.auto` 是惰性的（plumbing `commit-tree`/`update-ref` 不触发 auto-gc），`index.version`/`feature.manyFiles` 只影响索引容器编码或已被覆盖的未跟踪缓存（逻辑 `ls-files` 条目不变并由索引摘要绑定）。`filter.*`（含 `filter.lfs.*`）、`diff.*` textconv/command、`core.fsmonitor`、`core.attributesFile`、`include*`/`includeIf*`、`extensions.worktreeConfig` 和 `gpg.*` 等可执行或重定向键从不准入。命令行还传入 `core.safecrlf=false` 与 core `utils/gitUtils.js` 的 `NO_EXEC_CONFIG`。拆分索引、进行中的 merge/rebase/cherry-pick/revert/bisect 状态、索引锁、游离 HEAD、未合并或非零 stage 条目、非 `HhSs` 索引标签（只接受已解析 stage-0 标签 `H/h/S/s`；`assume-unchanged` 与 `skip-worktree` 通过标签检查且不会出现在 `status` 中）、gitlink/子模块和被跟踪符号链接均以全仓级 409 拒绝。
- 每次操作都在不跟随符号链接的前提下读取普通文件 `.git/config`（上限 64 MiB），禁用配置包含并校验私有副本。读取内容或修改索引的 Git 命令使用该副本、分离的 HEAD、显式指定的索引和对象路径，并通过检出目录的 `info` 读取属性和排除规则。仅 `rev-parse`、`symbolic-ref`、`for-each-ref` 和 `update-ref` 使用原 Git 目录。不支持存在 `commondir` 文件的仓库。Worker 在返回预览或计划、写入索引或更新引用前按字节核对原始配置，发现变化则返回 409。调用方仍须持有独占检出租约。
- 客户端请求中的路径由 `pathSchema` 校验（违规返回 400，包括 `.git`、`.qwen-managed-*`、`.qwen-child-workspaces`、`..`、反斜杠、控制字符、U+FFFD 替换字符、Windows 盘符前缀和超过 1024 字符）。Git 报告的路径若不符合此客户端语法（含反斜杠、控制字符或非 UTF-8 原始字节、尾斜杠、嵌套内嵌仓路径），则从可选列表中**跳过**而不阻塞无关的 preview、stage 和 unstage 操作，**但**包含私有段（`.git`、`.qwen-managed-*`、`.qwen-child-workspaces`）或无法识别状态码的路径仍为致命 409。未跟踪符号链接和位于嵌套 `.git` 目录下的未跟踪项被跳过（显式选择会被拒绝）；路径变成目录或符号链接（` T`）的已跟踪行按缺失列出（`hash('missing')`），使 `stage` 可移除其索引项且绝不会把符号链接模式写入索引。若已暂存的删除与未跟踪的符号链接同名，预览仅显示删除记录（`staged: true`、`unstaged: false`）。提交或取消暂存均不改变工作区的符号链接。**隐藏暂存例外：** 若被跳过的行处于**已暂存**状态，`git diff --cached` 会包含未在 `files`/`stagedPatch` 中展示的路径，因此 `stagedPatch` 留为 `''`，`commit`（及 commit 的 `plan('prepare')`）以 409 拒绝，绝不提交未展示内容；commit 的 `plan('actual')` 仍返回快照（在 `files` 选择摘要中略去不可表示路径），供调用方比对状态。`preview` 响应线协议形状固定（不新增原因字段）；由于不可表示的已暂存路径无法通过 `pathSchema` 命名，需用普通 git 在 API 外清理其索引项。
- 本模块仅支持 **Linux 监督式执行**（`/usr/bin/git` 和 `PATH=/usr/bin:/bin`，与位于本分支之外的 Phase 2C 监督式 bwrap 镜像契约一致）。它有意识地不像本树只读引擎 `workspace-git-read.ts`（以及 `main` 上晚于 merge-base 合入的 `managed-git/changes/changes.ts`）那样继承 `process.env.PATH`：固定干净的 POSIX 环境可避免环境 `PATH` 重定向，也避免触发需修改公共环境守卫清单的 `process.env` 读取。调用方不得为 Windows 传 `gitExecutable`：`win32` 返回 503，本层在 Windows 无负责人也不提供支持契约。只有可信调用方（绝不是请求数据）才能在 `Context` 传绝对路径 `gitExecutable`，用于受控测试或非标准监督镜像。

## 审阅与执行

`run(ctx, input)` 的 `ctx = {root, signal, gitExecutable?}`，返回 `{operation, data}`，其中 `data.v = 1`，且只返回 `preview`、`stage`、`unstage` 或 `commit`（绝不返回 `prepare` 或 `actual`）。

`preview` 返回 `{v, head, previewId, files, stagedPatch, identity?}`。每行包含 `{path, version, staged, unstaged}`；`version` 对原始文件字节和 Git 逻辑模式（由可执行位得出 `100644` 或 `100755`）求哈希，因此非执行权限变化（如 `chmod 600`）不会造成假冲突。重命名两端分开保留（`--no-renames`）。intent-to-add（` A`）行作为未暂存项列出，可像普通文件一样暂存；`write-tree` 会忽略未暂存的 intent-to-add 条目，使其绝不会未经展示进入提交。`previewId` 绑定符号分支、HEAD、下文所述的逻辑索引摘要、全部白名单本地配置、本地身份建议、已暂存行（版本与标志）及完整暂存补丁。因此选择集之外的无关未跟踪或纯未暂存文件变化不会让 stage/unstage 确认失效，同时所选文件版本和索引项仍逐项单独校验。

所有变更在调用方租约下重算预览并要求 `expectedHead` 和 `previewId`：

- `stage` 接收 1–256 个不重复的 `{path, version}`（重复或非法路径/版本返回 400 而非 409）。用 `hash-object -w --no-filters --stdin` 哈希**精确快照字节**——写入时不重新打开路径、不应用 clean 过滤器或 CRLF 转换（`.git/info/attributes` 或 `.gitattributes` 无法改变暂存 blob）——并在一次 `update-index --index-info` 事务写入模式、OID 和删除（模式 `0`、全零 OID）。`core.filemode=false`（含 `false`、`off`、`no`、`0` 或空值；无 `=` 的裸 `filemode` 为 `true`）时已有项保留原索引模式、新文件默认 `100644`，与 `git add` 一致。绝不修改工作文件，良性 git stderr 警告也不会把已完成的写入误报为 409。
- `unstage` 用 `git ls-tree -rz` 读取 `expectedHead` 对应的树，仅恢复路径完全匹配的普通文件。树中没有对应文件时移除索引项。符号链接替换为普通文件并暂存后可以审阅，但恢复符号链接或 gitlink 会返回 409。超大补丁仍可取消暂存，工作区文件保持不变。
- 两种操作都会在写入前检查选择范围。如果插入文件会移除未选中的父路径或子路径，`prepare` 和 `run` 均返回 409。选中所有受影响的路径后，引擎在一次 `update-index --index-info` 事务中先删除再添加。普通文件替换目录后，预览将已跟踪的子项视为缺失，仍会列出其他文件的变更。
- `commit` 接收 `identity`（`name`、`email`）、`message`（非空白，≤8192 字符）和 `commitTime`（整数 UTC 纪元秒）。预先校验姓名（400）拒绝 Git 会首尾剥离的字符集合（`"`、`'`、`,`、`.`、`:`、`;`、`<`、`>`、`\`、空白）。首尾 `.` 在所有平台保守拒绝，因为 Debian Git 2.39 会剥离它而 Apple Git 2.54 会保留——若放行 `.`，在 Git 2.39 上会在写入对象后才触发提交对象回读不一致。提交树从**私有临时索引副本**（`GIT_INDEX_FILE`）构建，副本经 `lstat` 后用 `O_NOFOLLOW` 句柄复制并校验大小 ≤64 MiB（绝不跟随运行中被换成符号链接的索引文件），在 `write-tree --ignore-cache-tree` 前后都验证该副本的逻辑索引摘要与扫描时一致（伪造的 `TREE` 缓存扩展无法替换未审阅的树），用 `commit-tree` 创建提交并回读校验 author/committer 身份。绝不提交实时工作树。移动分支前复查实时索引摘要、`symbolic-ref` 和 `HEAD` OID，再执行 `update-ref --no-deref <显式分支ref> <新值> <旧值>`（对显式 `refs/heads/...` 引用带 `--no-deref` 做 CAS，绝不传符号名 `HEAD`，也不会在分支 ref 被换成 symref 时解引用写到别的 ref）。提交不改动未暂存工作区修改、本地配置或 intent-to-add 占位项；同一 `commitTime` 在 `prepare` 和 `run` 中生成相同提交 OID。私有临时目录的 `finally` 清理（`rm`）为尽力而为，清理失败绝不掩盖已落盘写入或覆盖主错误。

## 预计算与结算

`plan(ctx, {phase, input, commitTime?})` 的 `input` **不含** `commitTime`；仅 commit 在信封顶层要求 `commitTime`，stage/unstage 省略。调用 `run` 时在其 `input` 内传同一个 `commitTime`。

`prepare` 返回 `{v: 1, before, intended}`，集成层必须在派发 `run` 前持久化。模拟在私有索引和私有对象目录上进行，原对象目录作为只读备用源（含 `:` 的对象路径被拒绝以保护 alternates 分隔符），绝不推进引用。无变化的计划被拒绝（409）。证实进程停止后，`actual` 用原请求重新观测 `{v: 1, actual}`，不要求 `previewId` 仍然有效。

`Snapshot` 有六个字段：`head`（提交 OID）加五个 SHA-256 摘要：`symbolicRef`、`index`（逻辑条目而非索引 stat/缓存字节）、`files`（按字典序排序后的所选路径——与输入 `files` 顺序无关——commit 的选择集取自 `diff --cached expectedHead` 文件名）、`refs`（全部引用，分支值映射为快照 `head`）和 `config`（解析后的白名单配置）。调用方必须对全部六个字段比较 `actual` 与持久化的 `intended`：

- 按协议设计，`files` 只覆盖**所选文件**（所选工作文件效果的结算契约）；非所选文件未暂存修改、未跟踪文件变化、`ORIG_HEAD`、reflog 和索引 stat 元数据不在 `files` 范围内，不能从 `actual === intended` 推断它们未变。索引摘要合并两份以 NUL 分隔的原始清单的 SHA-256 摘要。`ls-files -svz` 绑定标签、模式、OID、stage 和路径字节。以空树为基准的 `diff --cached --ita-invisible-in-index --name-only -z` 列出实际会进入提交的路径。因此，即使 `ls-files -svz` 的输出完全相同，也能区分 intent-to-add 占位项和已暂存的空文件。两份清单在计算摘要前均不解码路径。
- 若观测时仓库变成不支持状态（游离 HEAD、新 `index.lock`、非普通索引项），`actual` 抛 409 而不是返回残缺快照；集成层必须把任何拒绝或摘要不一致当作非成功/blocked，绝不能当作成功证明。仅凭 HEAD 永远不能证明结果。

## 上限、截止时间与错误状态

上限：≤256 条变更/列出项，客户端提供路径 ≤1024 字符，工作文件快照总计 ≤16 MiB，**全仓库存类读取（`ls-files`、`ls-tree`、`for-each-ref` 和空树对比的路径清单）的 `maxBuffer` 为 64 MiB**（保证像本仓库这样 2.9 万文件、`ls-files -svz` 约 3.36 MiB 的大检出也能预览），**补丁/变更流为 2 MiB**（含决定是否可提交的暂存 `diff`），单条 Git 命令 ≤5 秒，内部总截止 22 秒（在 Git 调用前后和文件哈希循环中检查；为外层 25 秒 / Java 30 秒强杀留出余量），并响应调用方 `signal` 的中止。

面向调用方的产品限制：仅当完整暂存差异是非空、非二进制、无 NUL 的有效 UTF-8 补丁且不超过 2 MiB 输出上限时才允许 `commit`。补丁文本超 2 MiB、含二进制内容或仅产生空文本补丁的暂存集仍可预览和 **unstage**，但**不能通过本引擎提交**——调用方必须显式告知这一点并引导用户拆小批次（先取消暂存部分暂存集，再提交剩余部分），绝不能退化为提交实时工作树。`stage` 本身可在 16 MiB 快照预算内暂存任意大小的所选整文件。

错误是全仓级且有意不包含具体条目信息：错误对象只带 `status` 和错误码 `message`，不带路径/原因字段。这是本引擎抛出的 `IndexError` 契约（`status` 为 `{400, 409, 503}`，`message` 对应 `invalid_request`、`workspace_git_conflict` 或 `workspace_git_unavailable`）；位于本分支之外的 Phase 2C 接线层把 `status` 映射为 worker 错误码字符串。因此被跟踪符号链接/gitlink、拆分索引或不支持的配置在通过 API 外部清理前会阻塞整个检出的预览；调用方应呈现冲突/不可用状态而不是猜测具体路径。常规 Git 输出解码采用非致命 UTF-8（`ls-files`/`status`），文件名含非 UTF-8 字节不会在解码时抛错；含解码后 U+FFFD 替换字符的行从列表中跳过（commit 规则见上文隐藏暂存例外），客户端路径含 U+FFFD 返回 400。仅暂存补丁 `diff` 使用严格 UTF-8 解码，使非 UTF-8 补丁内容仍禁用提交（`stagedPatch = ''`）。`realpath` 比较使用 NFC 规范化，使 macOS 磁盘 NFD 文件名可用，而大小写不敏感文件系统上的纯大小写不一致仍失败关闭。

错误信封：抛出的 `Error` 带 `status`（`message` 为错误码字符串）：

- **400** `invalid_request`：schema/严格键校验失败，包括 `commitTime` 位置错误或格式非法、`files` 路径重复、姓名首尾含 Git 会剥离的字符（含任一端 `.`），或客户端路径语法非法（`.git`、`.qwen-managed-*`、`..`、反斜杠、控制字符、U+FFFD、盘符前缀）。
- **409** `workspace_git_conflict`：`expectedHead`/`previewId`/文件版本不匹配、分支/HEAD/索引漂移、锁文件或进行中操作、游离 HEAD、符号链接配置、链接工作树/拆分索引、不支持的配置或非 stage-0/非普通索引项、Git 报告的私有段路径、无变化计划，或数字非零 Git 退出码（如游离 HEAD 上的 `symbolic-ref`）。变更前的 409 表示未应用任何修改；集成层对结果不明确的写入仍须用 `actual` 结算。
- **503** `workspace_git_unavailable`：调用方 `signal` 中止、超过内部截止时间、单命令超时被 kill（`err.killed`）或子进程信号死亡（`err.signal`，如 SIGKILL/SIGSEGV）、git 二进制缺失或不可执行（`spawn` 错误）、非暂存补丁探测路径的 `maxBuffer` 超限、`ENOENT`/`EACCES`/`EPERM`/`EIO`/`EMFILE`/`ENFILE`/`ENOSPC`/`EROFS` 系统错误、Git 子进程 stderr 含 `No space left on device`、`Permission denied`、`Read-only file system`、`Disk quota exceeded`、`Input/output error` 或 `Too many open files`（`LC_ALL=C` 下匹配）、非退出码类的内部非 Git 异常，以及 `win32` 平台。注意 `execFile` 的 timeout 只发一次 SIGTERM，无法强制结束忽略 SIGTERM 的子进程；硬边界由外层监督（`signal` / Java worker 强杀）提供。

## 验收与后续工作

验收在 POSIX/Linux 的一次性真实 Git 仓库进行（测试在 `win32` 跳过）：预演纯净性（索引字节、对象清单、引用和 reflog 不变）、`prepare` ↔ `run` ↔ `actual` 相等、过期确认、九类漂移矩阵、CRLF/`autocrlf` 与 `.git/info/attributes` 隔离、`core.filemode=false`、空文件和非空文件的 intent-to-add、文件和目录互换时的部分与完整选择、拒绝恢复符号链接、带 stderr 警告的写入、模拟 `write-tree` 期间索引投毒、分支切换后 `update-ref`、拆分索引与符号链接配置拒绝、超时/ENOENT/重复输入分类以及顺序无关快照。本地验证还包括 Linux 容器（`node:22-bookworm`，Git 2.39.5）矩阵和真实外部进程替换 `.git/index`、`.git/HEAD` 的竞争测试。

后续接线 PR 负责：在位于本分支之外的 Phase 2C 集成层接入 worker 键（`gitIndex`、`gitPlan`）与检出分发、能力声明（`workspaceGitIndex`、`workspaceGitPlan`）、checkout lease 与日志结算、普通目录范围执行（监督式索引变更拒绝 Session scope，或若走宿主侧调度则显式重定范围契约），以及接线 PR 自身的安全审阅。大小写不敏感文件系统上的纯大小写改名及仓库根路径含 `:` 按已知限制失败关闭（409）。

开放问题：本独立层无；调用方授权/租约与端到端安全签核归接线 PR 负责。

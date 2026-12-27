# Phase 2D D4 · Session 净变更

[English](managed-workspace-git-d4.md) | [简体中文](managed-workspace-git-d4.zh-CN.md)

## 范围与实现计划

[Workspace Git 读取](managed-workspace-git.zh-CN.md) 以 HEAD 为基准，看不到 Session 已提交的编辑。D4 只增加独立的 G6 模块。不注册、不加控制器、不挂载宿主、不写仓库、不修改读取协议。

1. 从 `4a894adc1e6` 和 `74f45287129` 提取 `changes.ts`、`SessionChanges.tsx` 及测试。复用 #22691 的检出检查、有界私有索引副本和重命名双侧 `workspaceFilePath` 校验。源索引和引用保持不变。
2. 使用临时 Git 仓库和组件挂载测试验证，再构建、类型检查和打包。等 D2/D3 确定后再集成。

## Worker 与组件

`run(ctx, input)` 需要已验证的绝对路径 `root`、`signal`、不可变的干净起点 `baseCommit` 和仅由服务端提供的 `scopeVersion`（64 位小写十六进制）。不得以 HEAD、首次查看或合并基点替代。起点缺失、无关、尚未提交或未验证时拒绝。`changes` 返回 v1 的 `baseCommit`、`head`、`snapshot`、`files`，每行有 `path`、可选 `oldPath` 和 `status`。直接比较起点树与当前文件，覆盖已提交、已暂存、未暂存以及安全且未被忽略的未跟踪文件，以及文件与目录之间的替换。不按操作者归因。重命名检测前排除保留路径段。

`patch` 除操作名外只接收当前展示的 `snapshot`。净树候选来自 Git 枚举的已跟踪（`index`）和未忽略未跟踪（`--others`）路径，保留 Git 规范 Unicode 名称和忽略规则；独立的合批遍历配合 `git check-ignore`（路径加 `./` 前缀，仅在 macOS 启用 `core.precomposeunicode` 时将名称转为 NFC）只负责拒绝非忽略特殊文件和嵌套 `.git`，并在忽略判定之后才执行 `safe`。每轮采集通过带 `O_NOFOLLOW` 校验句柄的文件句柄（核对 `ino`/`dev`/`size` 并完整读取字节）把存在的普通候选文件读入每轮独立的私有目录 `workDir` 并放入祖先 `.gitattributes`，仅在 `workDir` 内以临时 `GIT_OBJECT_DIRECTORY` 在仅含 `HEAD` 与空 `objects`/`refs` 目录（无配置文件）的 `miniGitDir` 下运行 `hash-object -w --stdin-paths` 且写入时不带 alternates（原子隔绝哈希期间的本地 `filter.*`/include 配置同时保留内建属性转换，并防止源松散对象被 `utime` freshen）。随后用 `update-index --index-info` 把精确模式与 OID 写入全新的私有 `GIT_INDEX_FILE`，并由原生 `git diff`（只读查询开启 alternates）以 `--src-prefix=a/` 和 `--dst-prefix=b/` 比较可见起点树与净树。公共 gitdir 的 `info/attributes` 也经句柄校验读入 `miniGitDir` 以匹配 info 级 `text`/`eol` 规则；所有 git 子进程环境把 `HOME`/`XDG_CONFIG_HOME` 设为 `devNull` 并以 `-c core.excludesFile` 和 `-c core.attributesFile` 指向 `devNull`，阻断外部 ignore/attribute 文件 TOCTOU。每轮采集重新读取 `core.filemode`。开启时用属主执行位，关闭时沿用当前索引模式（未跟踪文件用 `100644`）。跟踪判定基于已校验源索引副本上的 `git check-ignore`，因此已暂存后被忽略的条目仍可见，而取消跟踪并忽略的原有起点文件导出为删除。快照绑定作用域、起点、身份、`filemode`、源索引条目、索引 `flags` 和净树；返回前重新采集。非忽略符号链接、FIFO、特殊文件、硬链接、根外 `.git`、不安全路径、漂移或冲突均失败关闭。二进制由 clean blob（双侧完整 NUL/UTF-8）或 `numstat` 属性规则共同判定，拒绝二进制或空导出，导出拒绝大小写冲突。对于大小写折叠后可能相同的新增和删除路径，还要核对磁盘上的设备号和 inode，避免导出无法在同一文件系统应用的补丁。在私有起点索引上用 `git apply --check --cached` 校验。序列化 Worker `Output` JSON 超过 2 MiB（2,097,152 字节）时拒绝，绝不截断；适配器还必须分别在完整进程 stdout 和 HTTP 信封（含转义和换行）上执行 2 MiB 限制。每次 Git 输出和非忽略当前文件总量各限 16 MiB，起点树和当前可见候选路径各限 10,000 条，使用 30 秒中止信号限制请求时间。

限制与隔离：刻意隐藏全局 Git 配置（`GIT_CONFIG_GLOBAL` 设为 `/dev/null`）。对于仅依赖全局 `core.autocrlf` 或 `core.eol` 而非 `.gitattributes` 规则检出的工作区，比较基于起点 blob 字节，干净检出文件可能被显示为已修改；属性级 `text/eol/working-tree-encoding` 规则受支持。

`SessionChanges` 接收 `locator: {sessionId}` 和注入的 `call`。每次请求携带定位信息，中止并忽略过期响应，显示通用错误，下载 `session.patch` 而不渲染内容。通过 ref 读取最新的 `call`，使父组件以内联回调重渲染时不会重启列表或中止在途下载。Download 使用带点击守卫和令牌锁的 `aria-disabled`，使键盘焦点保持在按钮上且同一 tick 重复触发只发一个请求；仅导出失败时保留已加载列表并显示针对补丁的提示。只接受 `v === 1`、完整十六进制 `baseCommit` 和 `head` OID 以及 64 位小写十六进制 `snapshot` 的响应；畸形或版本不符的适配器响应按通用错误处理（补丁版本不符时保留列表并显示补丁提示）。

## 验收与延后集成

向干净起点应用补丁并比较树，覆盖回退抵消、删除和重命名。核对源索引和 HEAD 不变、相同文件下作用域失效、精确大小和超限、取消、禁用下载、刷新焦点和 Session 迟到响应。

- `710cd14019c`：根据已验证的租户、Session、Workspace 代次、存储、工作树 ID/修订和物理身份派生稳定作用域。持有保护期间和派发后复核。拒绝客户端提供的上下文。
- `0897e59037f`：后续按 `workspaceGitInspect:1` 准入，通过 `inspect` 协议 v1 传入 `baseCommit` 和 `scopeVersion` 并映射错误。包含信封、转义和换行再次校验 2 MiB 限制。证实等价前保持 SSH 关闭。最终适配器和能力门禁由 D2/D3 确定。

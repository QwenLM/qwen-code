# D9：LOCAL Worker 的 Session Git 检查

[English](managed-git-d9.md) | [简体中文](managed-git-d9.zh-CN.md)

## 缺口与范围

changes 引擎尚无 bootstrap 入口。仅在 Worker 帮助中增加 `workspaceGitInspect: 1`。不改 D8 清单、Java 或写操作。允许针对该入口暴露出的进程生命周期和快照完整性问题做窄范围引擎修复。可信调用方提供 Session 绑定并计算 `scopeVersion`；Worker 无法独立确认控制面的版本是否最新。

## 分发与检查

`managed-runtime-bootstrap.ts` 仅在不带 SSH 身份或标记的 `local-files` 独占 probe 中接受 `inspect`。未知顶层或 `localRootIdentity` 字段以及格式错误的 `sessionFileScope` 返回 `invalid_request`；运行期身份不符和缺失绑定返回 `workspace_git_scope_invalid`。`managed-workspace-git.ts` 要求 protocolVersion 为 1，`baseCommit` 为非全零的 40/64 位小写十六进制，`scopeVersion` 为 64 位小写十六进制。仅 `patch` 要求且接受 64 位小写十六进制 `snapshot`。

inspect 在引擎执行前和执行成功后复核目录锚点（dev、inode、birthtime）和私有检出元数据（`HEAD`、index、config、指针），共享 22 秒截止时间。不哈希共享 `objects`、`refs` 和兄弟工作树的时间戳，因为 Git 读取自身就会刷新对象 mtime；内容与 HEAD 一致性由引擎前后的快照比对约束。`target.verify()` 只在引擎成功时执行，事后复核错误不会覆盖原始失败。非 mtime 目录锚点的威胁模型残余风险：若本地行为者能把共享祖先目录改名移走并放回替换目录，且替换同时跨越两次引擎采集与事后复核窗口，结果可能描述替换后的树；刻意省略共享祖先目录 mtime 是为了避免正常会话文件写入导致有效读取误失败，当前 Session 绑定新鲜度仍由调用方契约保证。属性文件仅在完整 realpath 等于其在 worktree 下的路径（父目录无符号链接）时读取；公共 git 目录下的 `info` 与 `info/attributes` 也必须是真实非链接项，并计入采集字节预算。

## 快照与进程边界

快照哈希 `scopeVersion`、`baseCommit`、HEAD/index 身份、`filemode`、索引项与标志、净树及经过校验的属性输入（磁盘上所有 `.gitattributes` 加 `info/attributes`）；全局与系统属性文件被禁用。`StaleSnapshot` 对 `patch` 映射为 `workspace_git_conflict`、对 `changes` 映射为 `workspace_git_unavailable`；`PatchTooLarge` 映射为 `workspace_git_too_large`；其余引擎失败映射为 `workspace_git_unavailable`。`checkedGitDirectory` 错误保留 `not_repository`，把 `unavailable` 与暂时性 errno 映射为 `unavailable`，无 code 的绑定失败保留 `scope_invalid`。

每次采集使用同一个私有 Git 目录计算文件哈希、生成差异并校验补丁。该目录采用已校验 HEAD 的对象格式（SHA-1 或 SHA-256），并使用已校验的 `info/attributes` 字节。当受跟踪的 `.gitattributes` 在磁盘上缺失且删除尚未暂存时，Git 仍使用索引版本。Worker 把该版本计入属性字节预算和快照，同时保留净树中的删除。

对于 `text=auto`（显式设置，或由 `core.autocrlf=true`/`input` 隐式启用），当索引已有 CRLF 或混合换行时，Git 会保留 CRLF。Worker 对索引副本执行 `git ls-files --eol` 识别这些路径，仅对该批文件禁用文本换行转换，并在生成差异前恢复私有属性。计算文件哈希时禁用备用对象库，写入临时对象库。快照也绑定 Git 规范化后的 `diff.<driver>.binary` 布尔值。`diff.*.binary` 直接纳入快照，规范化后的 `core.autocrlf` 值（`true`、`input` 或 `false`）进入私有配置用于 clean 哈希并通过生成的 `netTree` 绑定到快照。驱动名不匹配 `[A-Za-z0-9_.+-]+` 时拒绝检查。

在 POSIX 上，inspect 为每个 Git 子进程建立独立进程组，涵盖初始检查和每次采集时的配置与目录检查。中止或超时会终止进程组并关闭管道，即使孙进程仍持有 stdout。每条命令受 Worker 的 22 秒总时限约束，预检查单条命令上限为 5 秒，其他命令为 10 秒。索引拷贝接收同一中止信号。按序列化后的 UTF-8 成功响应整体计算 2 MiB 限制，包含转义和末尾 LF。超限时拒绝响应，禁止截断。混合 probe 操作继续使用外层 `ok:false` 拒绝通道。

## 验收与后续

验证 `info/attributes` 覆盖属性时，Git 可见的换行修改会使旧快照失效。应用补丁并对比真实 `git add` 后的树。检查尚未暂存的属性文件删除，以及仅改变二进制标记的情况。存在二进制文件时必须拒绝导出补丁。分别测试各个含符号链接的属性来源。检查 SHA-256 工作树的干净、编辑、仅删除三种状态，并验证预检查中止或超时后没有仍在运行的 Git 后代进程。

通过进程内和子进程真实 stdin/stdout bootstrap 验证带跟踪文件的干净工作树和编辑场景、内容/作用域/属性漂移、绑定无效、混合消息、SSH、进程组中止清理及精确 2 MiB 边界。回归已有 Git 读取、changes 引擎测试套件和帮助输出。LOCAL 调用方接线与能力清单启用另行处理；#22802 直接消费上述错误码。Worker 协议无待决问题。

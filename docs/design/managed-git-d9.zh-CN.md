# D9：LOCAL Worker 的 Session Git 检查

[English](managed-git-d9.md) | [简体中文](managed-git-d9.zh-CN.md)

## 缺口与范围

changes 引擎尚无 bootstrap 入口。仅在 Worker 帮助中增加 `workspaceGitInspect: 1`。不改 D8 清单、Java 或写操作。允许针对该入口暴露出的进程生命周期和快照完整性问题做窄范围引擎修复。可信调用方提供 Session 绑定并计算 `scopeVersion`；Worker 无法独立确认控制面的版本是否最新。

## 分发与检查

`managed-runtime-bootstrap.ts` 仅在不带 SSH 身份或标记的 `local-files` 独占 probe 中接受 `inspect`。未知顶层或 `localRootIdentity` 字段以及格式错误的 `sessionFileScope` 返回 `invalid_request`；运行期身份不符和缺失绑定返回 `workspace_git_scope_invalid`。`managed-workspace-git.ts` 要求 protocolVersion 为 1，`baseCommit` 为非全零的 40/64 位小写十六进制，`scopeVersion` 为 64 位小写十六进制。仅 `patch` 要求且接受 64 位小写十六进制 `snapshot`。

inspect 在引擎执行前和执行成功后复核目录锚点（dev、inode、birthtime）和私有检出元数据（`HEAD`、index、config、指针），共享 22 秒截止时间。不哈希共享 `objects`、`refs` 和兄弟工作树的时间戳，因为 Git 读取自身就会刷新对象 mtime；内容与 HEAD 一致性由引擎前后的快照比对约束。`target.verify()` 只在引擎成功时执行，事后复核错误不会覆盖原始失败。

## 快照与进程边界

快照哈希 `scopeVersion`、`baseCommit`、HEAD/index 身份、`filemode`、索引项与标志、净树及经过校验的属性输入（磁盘上所有 `.gitattributes` 加 `info/attributes`）；全局与系统属性文件被禁用。`StaleSnapshot` 对 `patch` 映射为 `workspace_git_conflict`、对 `changes` 映射为 `workspace_git_unavailable`；`PatchTooLarge` 映射为 `workspace_git_too_large`；其余引擎失败映射为 `workspace_git_unavailable`。`checkedGitDirectory` 错误保留 `not_repository`，把 `unavailable` 与暂时性 errno 映射为 `unavailable`，无 code 的绑定失败保留 `scope_invalid`。

引擎 Git 子进程在 POSIX 上以独立进程组分离运行。中止或有界截止时间（共享外层 22 秒与单命令 10 秒上限）会杀掉进程组、销毁管道并拒绝，即使孙进程仍持有 stdout。引擎内部 `checkedGitDirectory` 和索引拷贝接收共享截止时间/信号。按序列化后的 UTF-8 成功响应整体计算 2 MiB 限制，包含转义和末尾 LF；超限拒绝而非截断。混合 probe 操作继续使用外层 `ok:false` 拒绝通道。

## 验收与后续

通过进程内和子进程真实 stdin/stdout bootstrap 验证带跟踪文件的干净工作树和编辑场景、内容/作用域/属性漂移、绑定无效、混合消息、SSH、进程组中止清理及精确 2 MiB 边界。回归已有 Git 读取、changes 引擎测试套件和帮助输出。LOCAL 调用方接线与能力清单启用另行处理；#22802 直接消费上述错误码。Worker 协议无待决问题。

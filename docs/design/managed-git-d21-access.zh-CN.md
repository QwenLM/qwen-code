# D21：托管 Git 检出授权

[English](managed-git-d21-access.md) | [简体中文](managed-git-d21-access.zh-CN.md)

## 边界

读取文件或创建会话不代表有权更改共享 Git 元数据。`WorkspaceGitAccess` 是持久层内部校验，不是写入口。它不获取 D20 围栏、不派发任务、不开启能力、不改数据库结构，也不授权重试。`exclusiveWriters` 是运行器/监督器的进程独占谓词（后续接线为 `supervisor::exclusive`），绝不能检查 `holder_id IS NULL`，因为合法持有者的持锁复核也会执行它。调用方必须原样抛出可重试的 broker 失败，而不是折叠成通用冲突，以便派发层区分重试与拒绝。遍历中拒绝所有符号链接（含被仓库跟踪的符号链接）是 v1 有意的失败关闭边界。遍历包含未跟踪与被忽略的内容：包安装产生的符号链接（如 `node_modules/.bin`）或超过 100000 项，会使该工作区的托管 Git 被拒绝，且本切片将其报成与“检出失效”无法区分；收窄到被跟踪路径或改用独立错误码属于后续工作。普通校验会在遍历期间持有会话、工作区、存储与所有者锁；把遍历移出事务会让校验与绑定之间出现竞态，因此元数据预过滤属于启用写入前的后续工作。本类校验磁盘形状，不读取 `.git/config` 内容；派发方必须在执行目标前使用加固配置（`ChildWorktreeGit.requireSafeConfig` 或等价的按键拒绝 `core.worktree`、promisor remote、外部命令、textconv 与合并驱动），同时保留 `addRemote`、`setRemote`、`removeRemote` 的合法配置写入。

## 解析与身份

在新 `READ_COMMITTED` 事务中执行（`requireFreshTransaction` 拒绝嵌套调用）。按会话定位时，先对 `ma_session` 加共享锁并核对所有者，再读取绑定。已完成的会话删除会使目标失效。如果复核先获得锁，并发删除就必须等待。解析作用域时不提前锁定存储，随后按 D20 的顺序先锁 ROOT OWNER 所在的工作区，再锁存储。普通校验通过 `verifiedRoot` 锁定 `ma_storage` 和 `ma_storage_owner`。持锁复核在验证持有者时锁定 `ma_storage_owner`。对于会话工作树，最后对 `ma_session_worktree` 做 `FOR UPDATE` 当前读，核对 `READY`、存储、物理标识及哈希目标中的修订，使复核与阻断或清理操作串行化。

要求写入者受独占管理，唯一托管 LOCAL 存储具备完成创建回执且注册挂载匹配，拒绝导入、外部存储与复用。与 D20 一致，统计共用存储的工作区时，仅忽略已标为 `discarded` 的 `CHILD_GIT` 行。禁止父目录查找、嵌套仓库、符号链接和元数据硬链接。每次遍历最多 100000 项、深度小于 128。

创建回执中的操作标识必须始终与 `registration_json.operationId` 一致。挂载修订为 1 时，它还必须匹配最近完成的操作。恢复经过验证的原挂载会递增修订，并将本次恢复的 UUID 记为最近完成的操作。旧目标随之失效，可以重新签发目标。注册数据格式错误或 READY 工作树缺失持久化身份时，返回 `409 workspace_git_scope_invalid`。

目标绑定操作者对应的作用域修订、上下文摘要、操作族、物理存储、公共目录、检出以及托管工作树标识和修订。三项物理引用均使用账本要求的 `LocalStorageOwners.physicalKey`。READY 会话工作树必须精确匹配计划且不能切换分支；目标绑定操作**族**而非单个操作，调用方须在同一族内 resolve 并以该族的操作复核，会话工作树在所有路径都拒绝 `switchBranch`。索引与引用目标不可混用。HEAD 不属于授权身份。

## 持锁复核

重新授权并比较已签发目标。普通校验拒绝 Git 占用。仅持锁路径使用 `verifiedRootForRead` 并锁定 READY 所有者行核对由上下文摘要、三项物理引用、操作标识、正代次和执行标识派生的 D20 持有者。拒绝运行时成员与在途挂载。对于围栏正忙等 broker 标记为可重试的失败，保留原有重试提示；瞬时的文件系统 I/O 失败返回可重试的 `workspace_unavailable`。在途挂载与结构性失败映射为作用域失效错误，并保留原始异常。写后复核失败不能证明操作未执行。

## 验收

运行 `WorkspaceGitAccessTest`、`WorkspaceGitAccessHeldTest` 及各自的 MySQL 8.4 版本。覆盖过期注册、挂载、会话、工作区代次、目录替换、撤权、持锁时 `exclusiveWriters` 返回 false、以及复核期间确定性的并发工作树阻断/修订变更。包含 MySQL 双连接锁顺序检查，证明 `recheck` 等待 `ma_workspace` 时不持有 `ma_storage`。验证精确持有者通过、元组不符或释放后拒绝、重新获取后旧代次不能复核。验证复核期间第二个连接无法锁定会话执行删除，删除完成后旧目标失效。验证未清理的子工作区阻止父仓库准入，丢弃后父仓库恢复可用。增加 MySQL 双连接用例：未提交的工作树阻断使持锁复核等待行锁，提交后复核失败；并补充硬链接元数据、alternates、commondir、外部事务与所有者成员变化等守卫见证。

用新的维护 UUID 执行挂载围栏和原挂载恢复，确认旧目标失效，两个操作族的新目标均能通过复核。验证注册数据格式错误时的错误码和原始异常。Git 围栏持有期间和释放后都应拒绝缺失持久化身份的工作树。瞬时身份读取失败与不可读遍历应返回可重试的 `workspace_unavailable`。

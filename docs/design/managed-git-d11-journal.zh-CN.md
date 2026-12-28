# D11：Workspace Git 账本

[English](managed-git-d11-journal.md) | [简体中文](managed-git-d11-journal.zh-CN.md)

## 范围与上线

[只读接口](managed-workspace-git.zh-CN.md)不能判定写请求丢失应答后的结果。D11 仅迁移 W3 持久层。在 `ManagedSchemaContract` 增加 `ma_workspace_git_journal`，不扩展封闭的操作类型。不引入路由、Bean、派发、授权、W1/W2/W4 或兜底验证器。集成层即使重放也必须重新授权，并提供真实围栏、观测和独立停止验证。

分支基点止于 V13。main 此后已合入 V14（`V14__session_ask_user_question_enabled.sql`，#22794）并合并进本分支，因此 V15 紧跟 V14 连续落地。此前的 V14 提案（#22497 和 #22383）若继续推进必须改编号到 V15 以上（V16+）。交付后不得回填空号：Flyway 在启动时以 `FlywayValidateException` 拒绝已解析但未应用的低版本迁移，`outOfOrder` CI 也会拦截。不标 `compat_`：旧恢复路径不能安全忽略 Git 所有权。升级前排空旧实例，不改已交付 SQL，不修补历史。

## 受理与审计

`WorkspaceGitJournal.admit` 将 `(tenant, actor, requestId)` 绑定到操作、目标和不含预留随机值的规范请求摘要。插入与 SQL 预留共用事务。完全重复时返回当前记录，不重复执行副作用；不一致则冲突。非法的受理参数、意图、非规范文件或 cwd 路径以及越界 `pending` 限额返回 400 `invalid_request`；重放、状态机与证明冲突保持 409 `workspace_git_conflict`。文件路径复用 `WorkspaceGitProtocol.path`；工作区 `cwdRelative` 必须等于 `WorkspaceRelativePath.normalize` 的结果。租户须满足 `BrokerValues.isTenantId`、操作者须满足 `WorkspaceActor` 规则；克隆 URL 限长 2048 字符。克隆 `receiptKey` 必须使 `"workspace-" + receiptKey` 通过 `WorkspaceValues.isIdentifier`（不超过 118 个字符）。操作 ID 和非空重试来源分别唯一。取消或重试时锁定本人来源任务；只有失败或已取消的任务允许一个使用全新（来源任务及重试链任一祖先均未使用）回执和注册 ID 的后继。

`Entry` 包含 `operation` 与 `cloneJob()`。存储有序 JSON 意图、累积证据和脱敏结果或错误，不存提交消息、凭据或进程输出。物理目录、公共目录、工作树及父目录 ID 必须是规范 `local-storage/1` 或 `local-storage/2` 引用，不能用普通键。格式合法不代表拥有权限。

## 结算与恢复

`move` 锁行比对完整记录并原子提交 SQL 副作用。只有认领递增代次。`verifyStop` 与结算将操作、代次、执行、主机和启动身份绑定到独立核验的隔离域退出、启动身份变化或尚无隔离 ID 的派发前拒绝。超时不是证明。对照两份快照比较实际 HEAD、符号引用、索引、文件、引用和配置；仅唯一匹配可结算。任务派发后须有发布证据。结果未知时保持占用，记录 `blocked`，不释放、不重试、不接受迟到完成。即便重启，`WorkspaceMaintenanceRecovery` 也拒绝 Git ID。

`pending(1..256)` 只列候选。每个副本按行 ID 扫描至固定高水位再回绕。重启可能重复扫描，只有锁定的当前记录可推进。

## 验收

在新建及升级的 H2 和 MySQL 8.4 上验证 V13 数据保留、表键和时间戳、并发重放只预留一次、回滚、物理 ID 拒绝、持续新增时仍扫描第 257 条、拒绝无效证明和持久阻塞。真实监督器和进程恢复仍是集成门禁，本层不能开启写入。

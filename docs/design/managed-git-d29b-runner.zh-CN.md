# D29b：受监督的 LOCAL Git 执行器

[English](managed-git-d29b-runner.md) | [简体中文](managed-git-d29b-runner.zh-CN.md)

## 范围

`WorkspaceGitLocalRunner` 将 D28 写操作日志与 D29 见证器、#22925 Worker 对接。不新增路由、提供方注册、克隆或自动恢复；`switchBranch` 仅经 D76 opt-in 路径派发（`reserveSwitchBranch`，由 `workspaceGitSwitchPlan: 1` 门控）。执行器和日志验证器必须在调用线程上共享同一见证器。

LOCAL 监督器要求普通检出拥有自己的 `.git` 目录。服务完成授权和目标校验后，对会话链接工作树返回 `409 workspace_git_unsupported`，不调用 Worker，不写入操作日志，也不把请求转到主检出。使用普通检出的会话仍可正常使用。

## 协议与生命周期

检查前和预留隔离域前均要求 `workspaceGitIndex` 与 `workspaceGitPlan` 为版本 1。引用操作还要求 `workspaceGitRefs` 与 `workspaceGitRefsPlan` 为版本 1。`stage` 与 `unstage` 的准入仍允许最多 256 个文件条目，而 Worker 对单次 bootstrap 请求限制 64 KiB；已准入但超限的输入会在 `prepare` fail-closed（日志 `failed`、客户端 409），不会截断。每次请求复核检出目录和 `.git` 身份。`Target` 键可以是 `LocalStorageOwners.identity` 接受的当前身份或 legacy 存储身份；两者必须对应同一 inode、主机与出生时间。发给 Worker 的 `localRootIdentity` 始终使用 `readLegacy` 的数字 device 和 inode，因为 Worker 会将其与 `stat` 比较。请求上限 64 KiB，响应上限 2 MiB。

准备和实际观测都使用 `gitPlan`。仅在隔离域 ID 记入日志后，通过 `gitIndex` 或 `gitRefs` 派发一次。复用同一提交时间戳，使预测与执行一致。只有在派发前取消且日志无隔离域 ID 时，才能证明 `notDispatched`。响应不能证明退出：必须核验隔离域已封闭，再观测实际状态并与预期快照比较。

## 认领归属

提交 `running` 前，D28 必须记录见证器新生成的 `executionId`，而不是复核与释放围栏所用的独立令牌。执行上下文只属于认领线程，即使认领失败也要在 `finally` 中结束。其他线程不能根据日志字段重建权限。预留前的拒绝必须先在同一线程显式取消执行，再取得证明；`proof` 只读取见证状态，绝不取消。因此 `notDispatched` 证明要求执行已取消且没有隔离域 ID，派发后再取消必须失败。派发使用准备时深拷贝的输入（包含嵌套字段），`run` 只在该私有映射的浅拷贝上附加 `commitTime`。输入变化或身份丢失均不得导致写操作转向其他目标。关闭隔离域不代表已证明退出。

## 验收与后续

执行器和写操作测试须区分预留前能力丢失与派发后响应丢失、Worker 冲突、隔离域未封闭及观测无效。后四者保留围栏，不重试。结束执行必须使证明失效并允许线程复用。重启不能重建见证。MySQL 8.4 和真实 Linux 进程恢复验证待做。

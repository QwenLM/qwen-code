# A2：LOCAL 同工作区委派

[English](2027-01-01-a2-local-delegation.md) | [简体中文](2027-01-01-a2-local-delegation.zh-CN.md)

## 范围

[A1](2027-01-01-a1-delegation-policy.zh-CN.md) 拒绝所有同区启动，直接放行会共享目录。仅接受可证明项目绑定的普通 LOCAL 公开根会话。已有私有检出的来源在能同时证明私有 HEAD 和共同仓库前拒绝。不支持堆叠、续接、自选引用、递归或共享降级。D9 和公开 `worktree: {}` 保持独立。

## 协议

`qwen.managed-agent.harness.same-workspace-worktree-delegation-enabled` 默认关闭。创建和每次加载均要求 `same-workspace-worktree-delegation/1` 和 `sameWorkspaceWorktreeDelegation`。Hosted `create_sub_session` 接受显式 `isolation: "worktree"`、非空白 `prompt`、可选的本区 `workspace` 和可选 `completion: "sent"`。managed-input 仅存 `schemaVersion: 1`、`targetWorkspaceId`、`sourcePromptId` 和 `worktree: { isolation: "worktree", prompt }`。旧端读不到顶层 prompt。重放比较完整信封。

## 准入与验收

先查账本，再读 Git。使用来源会话绑定而非工作区默认目录。要求 session 隔离、持久 local-process、已注册的 LOCAL 根工作区，且项目仓库在存储根目录下而非根本身。缺少新能力时本区请求永久拒绝（含暂时无法证明能力），不改变 D9 的重试。SQL 锁外预检固化已提交 HEAD 和仓身份。锁内复核绑定、A1 参与者和策略，实际检出、首轮与账本同时准入。沿用工作树准备流程在使用前核验身份。失证拒绝。验证 Hosted 重载及审批、H2 和 MySQL 8.4，覆盖丢回执、HEAD 变化、来源脏文件及撤权。真实桥接与恢复仍为验收门。

## Managed-local 启动器

启动器会过滤独立服务端变量。对 `QWEN_MANAGED_LOCAL_SAME_WORKSPACE_WORKTREE_DELEGATION_ENABLED` 单独沿用 [D12](managed-local-cross-workspace-delegation.zh-CN.md) 的规则：加载渠道前仅操作者的精确 `true` 可开启 Spring JSON 属性。在 daemon 两次交接时删除文件来源的值，更新与回滚固定沿用原始决定。两个子进程均不接收本地开关。在创建子进程的边界验证两种 serve 模式、独立授权、继承来源和 Spring 别名。

managed-local 配置已启用持久 `local-process`，绑定隔离默认 `session`，启动器在非 Windows 平台开启会话工作树。不修改这些默认值、D9、外部 Shell 或终端权限。

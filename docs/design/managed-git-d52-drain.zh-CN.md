# D52：LOCAL Clone 冷启动排空

[English](managed-git-d52-drain.md) | [简体中文](managed-git-d52-drain.zh-CN.md)

## 边界

[D51](managed-git-d51-ownership.zh-CN.md) 消费许可但不能证明静止。现有发布者不锁该闸门。仅支持 Clone 专库、单租户和 actor、离线交接、已发布注册未变。不提供在线截止、生产 Bean、清理、重试或新公开协议。

## SQL 前的证据

CloneRestartFence 适配 [D48](managed-git-d48-wiring.zh-CN.md)。D54 须提供绑定同一防回滚权威库和物理域的独立可信见证。返回监视句柄前须冻结准入和重连、停止全部写者、子进程及中继 FD、排空包括发布提交在内的数据库会话，再在事务外检查所有目录、身份、标记及注册。须认证新鲜一次性交接，精确绑定前任认领（首次显式零代）、后继清单及完整作业清单。未发布任务不得有残留。保持独占直至消费，即使失联也永久隔绝旧写者；持续监视所有权并立即通知 revoke。关闭仅退订。不提供生产见证；不能满足则保持禁用。超时、进程消失或空扫描均不足为证。

## 原子决策

CloneColdDrain 锁域 1，核对前任及历史，锁全部 Clone 作业至多 1024 条（超限拒绝），比对清单、预留、重试链、发布及独占存储所有权。未知、running、cancelling 或 blocked 均拒绝；终态任务只接受前任运行期记录的 `notDispatched` 或 `exited` 证据（跨启动 `reboot` 证明拒绝，失败关闭）。只有原始零代队列可经 WorkspaceGitJournal 转为 cancelled。保留回执和历史。同一事务内写精确许可并用 CloneOwnership 消费，避免崩溃遗留许可。失败回滚，提交不明不返回授权。即使后续启动失败也须重新交接。

## 验收与待办

在 H2 和 MySQL 8.4 覆盖后继竞争、过时证据、队列回滚、孤儿存储、发布回包丢失和监视失联。真实 Linux 停写、磁盘及事务排空证明和有界见证生命周期仍是 D54 集成前提；尚未运行验收。

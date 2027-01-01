# D69：Linux LOCAL Clone 专属单元

[English](managed-git-d69-systemd.md) | [简体中文](managed-git-d69-systemd.zh-CN.md)

## 状态与范围

**仅供参考，Clone 保持关闭。** [clone-systemd](../../packages/managed-agent-server/clone-systemd/) 的三个 `*.service.example` 位于 `distribution/` 之外，没有安装目标或套接字激活。拒绝直接启动，`Type=notify` 仅配 `/usr/bin/false`，即使依赖拉起也无法报告就绪。不提供生产可执行入口、激活目标或守卫单元。不要安装、改名或修改示例投入运行。

现有服务端用 `KillMode=process` 让持久 Broker 接管存活的 Runtime Worker。Harness 使用 `mixed`。不改两者、升级路径或参考发行包。旁观共享 JVM 的边车不能隔离写者。必须由专属 SERVER 掌握派发、写入及发布，不能使用现有服务端或实验程序。

## 前提与顺序

1. 可信启动器须核验不可变镜像、宿主、启动、实例、完整绑定与新代次（`%i` 只是标签）。要求专库、单租户和 actor、私有 [D47](managed-git-d47-capacity.zh-CN.md) 分区，排除其他写者。`qwenclone.slice` 外的独立见证与默认拒绝的强制机制必须已运行。`qwen-clone-guard@%i.service` 只命名这一**缺失**依赖，不是实现。入口初始关闭。永久隔绝旧写者和重连，排空包括发布提交在内的数据库会话，经 [D52](managed-git-d52-drain.zh-CN.md) 对账磁盘与 SQL 后才能授予所有权。即使启动失败也不允许重叠或复用。
2. 按 MANAGER、RELAY、SERVER 顺序启动。`Requisite` 检查前置单元但不拉起，`After` 排序并发作业。两者均不持续监督健康。root 管理器必须亲自为不同非 root 身份和专属主组新绑两个受保护的 [D53](managed-git-d53-management.zh-CN.md) 套接字。未来管理器就绪只表示监听准备好，不能等待订阅完成。中继就绪不得等待 SERVER。两条订阅须满足 D53 的 5 秒启动截止，否则锁闭。单元状态或通知不是租约。
3. 管理监听关闭后仍要独立跟踪进程和已连接 FD 归属。要求独占所有权和仅允许 `github.com:443` 的实际出口。按 [D54](managed-git-d54-coordination.zh-CN.md) 在服务签发前观察中继采纳及循环推进，再确认服务采纳、复核中继。只有闸门能在复核双角色、策略、所有权、截止和永久冻结后原子准入。缺证拒绝。

## 冻结与停止

计划停止、失联、超时或漂移时先永久冻结签发、工作、发布和重连。撤销双端授权，双向切断新旧流量，覆盖监听副本和排队工作。管理器死亡或监督者停摆时也须独立到期强制关闭。停止钩子或排序关系均无法保证这一点。

冻结后逆序请求 SERVER、RELAY、MANAGER 停止。`KillMode=control-group` 只针对各专属服务子树，绝不涉及普通 Worker。要求持续掌控 cgroup v2 及全部 Clone 写者，禁止迁出或再填充，见证递归清空。主 PID 退出、单元 inactive 或空组均不能单独排除域外 FD 副本。双角色须各自取得新鲜 `CUT_OFF` 和 `EXITED`，另行隔绝管理器。外部守卫须在拆除后继续生效。缺证即未确认，保持隔离，不清理、不接管。四项齐全也不证明 SQL 排空。`Restart=no` 不是代次围栏；替换、回滚和重启均须重新认证交接。

## 验收与待办

`node --test scripts/tests/managed-clone-systemd.test.mjs` 检查静态契约及与发行单元的分离，不运行 systemd。生产启动器、就绪协议、独立断流截止与持续归属均未证实。集成前须在隔离 Linux 验证缺前提拒启、角色卡死、带流量时管理器死亡、FD 和子孙进程残留、冻结后迟到准入、在途提交及同代重启拒绝。普通 Broker 重启仍须保留其 Worker。

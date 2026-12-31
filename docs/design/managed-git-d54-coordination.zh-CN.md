# D54：LOCAL Clone 协调

[English](managed-git-d54-coordination.md) | [简体中文](managed-git-d54-coordination.zh-CN.md)

## 缺口与信任

[D53](managed-git-d53-management.zh-CN.md) 认证对端，不证明采纳或退出。`CloneCoordination` 是每进程每代独立的包私有适配器，不注册。受保护代码独立固定完整绑定与角色端点。未提供可信宿主实现，保持关闭。不新增线上协议、设置、SQL 或 Spring 导入。

监督者须独立观测固定进程、代次、实际租约和选择器循环，不信客户端自报。每次探测使用绑定、角色和事实限定的新本地对象。证据必须引用该探测对象，独立匹配绑定、角色和事实，并带本次调用窗口内且在「顺序与失权」对应入口预算内的本 JVM 本地时钟 `System.nanoTime()` 采样（`sampledNanos`）。禁止以回显输入授权。这只关联证据，不认证。要求持续监督、初始冻结接入，失联或卡死时独立停止，管理器死亡亦如此。本地锁闭和本地租约撤销在首个 `lost()` 调用线程上同步完成；通道关闭和外部监督者停止信号各自在独立虚拟线程派发，通道回调线程绝不等待另一通道的关闭闩锁，任一信号阻塞也不会饿死其余信号。显式 `close()` 还会同步关闭两条通道，并等待本地租约撤销最多 5 秒。永久冻结跨进程压过并发或延迟接入。

## 顺序与失权

管理器使用成对监听，每轮复用 D53 授权方。中继签发只取决于本地未锁闭和正剩余授权，因此中继第 2 轮可在数据循环启动前续租。只有服务签发才要求已签发中继且独立核对中继采纳与循环就绪；服务签发失败会锁闭本代。[D48](managed-git-d48-wiring.zh-CN.md) 服务适配器要求同步交付与本地租约接受、独立确认服务采纳、重新检查中继并通过有条件 `ADMITTED` 后才返回句柄。就绪探测在 `issue` 或订阅前 `relayReady` 中各共享 2 秒预算，`subscribe` 采纳与 `ADMITTED` 探测共享交付后 3 秒预算，`hostStopped()` 探测共享 5 秒预算。监督者开放时须原子复查双端存活和所有权，拒绝排队客户并围住全部工作和数据入口。启动须在 D53 截止内完成，不原地重试。

失权在本地锁闭签发，在首个调用线程上同步执行本地租约撤销后才返回，同时将管理通道关闭、宿主 `freeze`、两端 `revoke` 与 `cutOff` 各自独立派发到不同虚拟线程，回调线程不做闩锁等待。显式 `close()` 同步关闭两条管理通道，本地租约撤销等待有界为 5 秒。D48 锁内摘取句柄、锁外释放，`subscription.close()` 在释放 ownership 前同步关闭管理套接字。不假设原子广播。迟到注册不能复活已关闭租约；登记与锁闭互斥，已登记的本地撤销回调绝不丢失。外部断流覆盖双向流、新拨号及监听副本。逐角色分开观测断流及含写者在内的执行域退出。计时、回调完成和句柄释放均不证明这两项事实；`hostStopped()` 只报告宿主断流与退出，不代表 SQL 排空或许可升代。

## 进程接线

每进程每代一个实例。管理器进程亲自绑定两个管理套接字，在两个独立线程并发调用 `serve(RELAY, managementListener, authority)` 和 `serve(SERVER, managementListener, authority)`。每个 `serve` 在该链路生命周期内阻塞，返回时锁闭整对通道。管理监听绑定 `Endpoint.path`；`runRelay(target, dataListener)` 接收的是绑定在 `binding.socket()` 的中继数据监听。中继进程实例只调用一次 `runRelay`；服务进程实例作为 `AuthenticatedManager` 传给 D48 `CloneAuthorization`，只承担 `subscribe`/`close`。同一实例不得混用多个角色入口；第二次 `attach` 会锁闭并拒绝。

## 验收与交接

`CloneCoordinationTest` 覆盖循环就绪前的中继续租、拒绝陈旧/不匹配/不完整证据、授权回调期间失联、断流与退出事实独立核对、`freeze` 阻塞时同步本地关通道与撤租约、`attach` 完成后与 `close()` 并发、区分服务交付与采纳、以及 `close()` 同步关闭底层通道。本机与隔离 Linux 聚焦测试均通过。宿主证据齐全也不解锁。D52 负责独占、SQL 事务排空和对账，不假设接口。部署方须在集成前提供监督者、真实 FD 和进程观测及崩溃隔离。

上游交接：D54 合入了父层 D53 `36721c34a47`（`closed` 完成闩锁、先关通道后回调、并发 close 等待），不再改动 `CloneManagement.close()`。D54 对父层 D53 `CloneManagement.java` 唯一保留的改动是 `serve` 中在 `authority.remainingNanos(pin)` 之后采样 `tick`，避免就绪探测耗时被重复扣减；后续再合父层更新时请保留父层的 `close()` 实现。

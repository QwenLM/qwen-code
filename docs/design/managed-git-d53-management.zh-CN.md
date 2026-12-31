# D53：LOCAL Clone 管理订阅

[English](managed-git-d53-management.md) | [简体中文](managed-git-d53-management.zh-CN.md)

## 信任边界

[D48](managed-git-d48-wiring.zh-CN.md) 要求同步首租。数据套接字不能证明管理器或策略。server config 包私有 `CloneManagement` 每端每角色（服务或[中继](managed-git-d46-relay.zh-CN.md)）仅用一次，不注册、不改 API。管理器必须亲自新绑定 Linux 文件系统专用监听，在同进程内交给 `serve`，禁止继承、转交或复用。启动器确认停止后负责清理路径。双方独立固定 root 管理器、使用专属主组的非 root 客户端、root 所有的 0660 套接字、设备号和 inode 及受保护的 root 祖先目录。应用通信前检查 JDK `SO_PEERCRED`。要求本地账户映射唯一、身份独占，无额外 ACL、命名空间歧义、排队客户、FD 副本、Worker 访问或休眠。

凭据不能识别进程镜像或实例。可信部署必须独立证明两个进程和端点归属。管理器必需的授权方每轮独立核验精确清单、已对账的有效独占所有权和代次、中继状态、真实监听 FD、不可变 Worker 及默认拒绝且只通 github.com:443 的实际策略。仅返回剩余授权纳秒数；未知即拒绝。不得从报文字段推导授权。本片不提供实现，保持关闭。

## 交换与终止

单飞：逐字节核对双方独立构造的有界二进制模板（版本、角色、按记录顺序以 Java modified UTF 和 long 代次编码全部 D45 字段、连续正 long 序号），随后是新 UUID 挑战。响应重复请求并附 long TTL（正数，至多 30 秒）。不按线上长度分配。关联不等于认证。从本地发送前 nanoTime 计时，不传刻度。剩余时间过半或 1 秒内续租，取较早者。管理端对 `SO_PEERCRED` 与固定客户端不符的候选连接直接关闭跳过，保持监听直到已认证客户端到达或 5 秒启动截止到期；认证成功后关闭监听，不再接受第二个连接。独立看门狗为每端设定 5 秒的启动截止，包含首轮交换。后续每轮交换最多 5 秒，空闲期间仍受上一轮截止约束。截止缩短或会话关闭时，看门狗立即唤醒。`close` 先关闭监听和所有已接收或已连接的套接字，再撤权一次。并发调用方等待同一次清理完成。EOF、超时、漂移、撤销或异常永久关闭通道。要求有界本地回调与本地文件系统；JVM 调度及原生操作卡死仍需独立宿主监督。

## 验收与交接

已在隔离离线 Linux 容器（JDK 21、Maven、`--network=none`）本地验证：`CloneManagementTest`、`CloneAuthorizationTest`、`CloneEgressLeaseTest` 与 `CloneRelayTest` 通过（57/57，其中 `CloneManagementTest` 12/12），两套 Checkstyle 均通过，Prettier 通过。真实双账号验收（root 管理器 JVM 亲自绑定监听，非 root 客户端 JVM 在独立 OS 进程以固定 UID 和主组运行，`check` 与 `authenticate` 均不 stub）29/29 通过：同步首租、跨 30 秒上限的空闲续租、错误 UID 及错误主 GID（即使附加组含客户端组）被拒且不阻断随后的合法客户端、启动截止失败锁闭、`kill -9` 杀管理器后客户端撤权且不复活、零授权拒绝、中继角色、代次不符及文件系统/固定参数负例。生产可信 Authority/启动器集成、D54 协调以及真实部署的 ACL/命名空间验收仍在外部完成。D54 负责中继先就绪、含本地租约失败的双端终止、外部断流和排空确认。句柄关闭不是排空证明；D48 回调不确认采纳。D51 SQL 围栏与可信部署另行交付。禁止同代重启。

# D66a：Linux 跨进程切断

[English](managed-git-d66a.md) | [简体中文](managed-git-d66a.zh-CN.md)

## 缺口与范围

D62 观察子进程；D63 在同一进程内冻结 socketpair。两者都未证明应用停止且持有活动端点时可以切断。运行时代码只涉及 `packages/managed-agent-server/host-supervisor`。不接受外部目标，不监听网络，不接入发行包或生产授权。

## 设计

将 process 的 pidfd 和 cutoff 的门控、观察器提取为本地 Rust 库。supervision 二进制持有门控、控制通道和对端，把已接入的一端作为标准输入传给清空环境后执行自身的固定子进程。交换字节后子进程自行停止。切断前后要求内核停止证据、套接字身份一致、pidfd 未就绪且其 fdinfo 指向该子进程。使用观察器的冻结时间戳而非 join 时间：EOF 必须在 2 秒期限前完成冻结，静默到期不得提前开始冻结。之后才恢复并检查继承端点。成功时回收，失败时杀死并回收。

## 验收与限制

三个 crate 均离线运行 `cargo test --frozen` 和 `cargo run --frozen`。覆盖控制 EOF、控制写半关闭、静默到期和反向仍能传输的数据写半关闭。要求状态冻结、拒绝重新授权与接入、已排空的两端均读到 EOF 且写入遇到断管，随后 pidfd 报退出并成功等待。证据缺失则验证失败。半关闭和单进程退出均不能证明执行域清空，始终报告 `domain=unconfirmed`。排队字节、硬时限与独立执行域证明仍待解决。

# S4.3a：Managed Runtime 分配身份

[English](2026-12-27-managed-allocation-identity.md) | [简体中文](2026-12-27-managed-allocation-identity.zh-CN.md)

## 范围

仅补测试。[准入提案](2026-12-26-managed-provider-admission.zh-CN.md)区分复用与重新分配。`ensureBinding` 保存句柄和已核验的租约，复用时确认存活绑定。`acquire` 可直接复用会话。对共享外部工作区，`retryFirstLease` 观察原受阻资源，首租约已发布则直接返回。现有受阻重试测试核对了身份和 Provider 调用，但未跟踪正常获取时从 Provider 到存储再到传输层的身份。

## 验收

复用 `RuntimeExternalWorkspaceDrainTest` 的合成 Provider 和 H2 仓库。同一 Runtime Session 获取两次，同一共享工作区的另一会话再获取一次，最后重试已发布的首租约。预期确保资源、分配、核验各一次，传输层两次获取均使用原租约。对照 Provider 句柄和种子与存储值，核对两个会话均指向同一绑定 ID 和代际。复用后重新读取活动绑定。

替换资源是另一次分配，不要求退役前后身份不变。本测试不改变共享、恢复或归属规则，不证明物理隔离或 Provider 准入。证明策略仍待决定。

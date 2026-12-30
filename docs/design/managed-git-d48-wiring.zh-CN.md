# D48：可选的 LOCAL Clone 授权

[English](managed-git-d48-wiring.md) | [简体中文](managed-git-d48-wiring.zh-CN.md)

## 缺口与决策

[D45](managed-git-d45-egress.zh-CN.md) 校验本地租约，[D47](managed-git-d47-capacity.zh-CN.md) 检查固定分区。两者都不认证输入来源。只允许可信服务端代码显式导入 `CloneAuthorizationConfiguration`。[D30b 配置](managed-git-d30b-clone.zh-CN.md) 只用于选择，不是证据。`ManagedGitCloneConfiguration` 的两项生产检查只接受同一个 `CloneAuthorization` 实例，不接受任意独立 Bean。不默认导入，不新增属性，不改 API、SQL、Worker 或中继。

## 归属与生命周期

受保护的启动器独立提供 Binding 和 Expected。要求 boot 一致，并与实际监督器核对 host 和 boot。订阅可信管理通道前，先为该清单、实例和代次取得独占重启许可。外部持久化所有者必须清算旧工作，并原子拒绝重用、回退或重叠。两个订阅都必须返回有效句柄，失权立即通知；管理订阅返回前必须收到首次 D45 续租。若 `subscribe` 在部分注册完成后抛异常，适配器必须自行清理该部分注册。授权时不访问管理通道。`WorkspaceGitCloneJobs.Grant` 先查监督器可用性再查授权，以捕获探测期间的撤权。有界容量读取后再查租约。任一证明失败即锁闭。通道 Bean 未创建时，实例在释放句柄前关闭授权。启动失败或销毁时先撤权再释放订阅。关闭句柄不授权下一代。

## 验收与待办

`CloneAuthorizationTest` 覆盖缺依赖、获取失败、续租、漂移和清理。按[运维指南](../../packages/managed-agent-server/README.md#optional-local-clone-authorization) 准备隔离 Linux、合成 TLS、真实分区与 MySQL 8.4 联验。观察到失权后不得派发或发布。取消不是退出，保留 Journal、HEAD 和事务检查。确认撤权完成前排空在途提交。可信启动器、持久化围栏、认证管理适配器及 D46 断流仍靠外部提供，未经验证。保持关闭。

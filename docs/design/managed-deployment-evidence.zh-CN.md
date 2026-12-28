# Managed Broker 部署证明（S4.3b）

[English](managed-deployment-evidence.md) | [简体中文](managed-deployment-evidence.zh-CN.md)

## 边界

存活租约不能替代 [Provider 证明](2026-12-27-managed-provider-evidence.zh-CN.md)。接收流量前，可信 Java 宿主可为 `RuntimeBrokerService` 明确选用单一固定部署。宿主必须保证**全部**路由和可复用绑定对应实际 Provisioner、资源池、部署版本、批准的策略版本及负载信任要求。请求字段和 Provider 类型均不能证明这些事实。路由不确定时不可选用。变更范围前先排空。原构造方式与 Spring 默认行为不变。

## 决策与限制

宿主核验签发方和更新，跨重启恢复版本下限并协调副本。`DeploymentEvidence` 初始拒绝。发布严格递增的正版本和不可变快照。版本号非严格递增的任何更新（空值、同版、旧版或无效更新）都会撤销当前快照且不降低版本下限；重发当前版本会关闭准入直到出现更高版本。宿主已扣时钟偏差的有效截止时间和撤销可信截止时间均不含端点。`RuntimeBindingRegistry` 与 `RuntimeBindingProvisioning` 在分配和复用时检查本地证明。对已有资源的观察、停止和释放（包括回收停放的 MCP 连接）仍豁免；任何可能创建或启动资源的恢复步骤仍须检查。首次启动前的证明拒绝会保留带种子和句柄的 `PROVISIONING`，在提供方支持启动恢复时允许重试。已有终端的结果登记与清理回调只绕过部署证明门禁，仍保留 `ma_session_head` 的 Harness Session 生命周期围栏。维护恢复与观察、清理不授权新流量；传输交接检查仍属 S4.3c。不新增 I/O，不缓存决定。

## 验收与后续

用可控时钟和计数夹具验证：精确匹配允许分配，不匹配零创建，两种到期和撤销均拒绝复用，迟到版本不能恢复权限，默认行为和释放仍正常。本片不认证隔离、不启用共享等级、不证明物理落位，也不覆盖传输交接门禁（S4.3c）。真实部署仍待验证。

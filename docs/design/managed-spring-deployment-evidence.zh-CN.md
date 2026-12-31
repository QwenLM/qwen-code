# Spring 宿主部署证明（S4.5）

[English](managed-spring-deployment-evidence.md) | [简体中文](managed-spring-deployment-evidence.zh-CN.md)

## 缺口与信任边界

在此装配之前，Spring 没有将[分配](managed-deployment-evidence.zh-CN.md)、[派发](managed-dispatch-evidence.zh-CN.md)和[恢复](managed-recovery-evidence.zh-CN.md)校验绑定到具体部署的显式契约。只有可信 Java 宿主可注册显式类型的单例 `DeploymentEvidenceHost`。宿主保证所有路由与可复用绑定的提供方、资源池、部署版本、策略版本和工作负载信任要求固定且一致。提供方种类和配置都不是证明。混合部署不得选用，变更范围前须排空。

## 装配

`RuntimeBrokerConfiguration` 在发布内嵌 Broker 前拒绝共享安全等级，随后在其自身服务上一次性绑定范围，把初始关闭的准入对象交给宿主回调。标准 Spring Boot Starter 未导入 `BrokerSecurity` 时也执行此检查。宿主核验签发方、按时钟偏差调整期限、跨重启恢复版本下限、协调副本，并持续通过 `replace` 发布或撤销。缺省保持原行为。多义（即使指定主 Bean）、输入无效或接入失败均拒启；失败时关闭未发布的 Broker。此宿主装配不新增服务、轮询或逐请求 I/O，也不改 schema；外部 Shell 孤儿通道清理按[外部容器发布](2026-10-25-external-container-publication.zh-CN.md)扩展发布协议。

## 验收与限制

合成 Spring 测试须证明缺省可预热、初始拒绝、发布后放行、撤销后拒绝且仍可清理。拒绝重复或错误装配。保留未配置和 `trusted-local` 的启动校验；即使有宿主也不开放 `enterprise` 和 `untrusted-saas`。真实部署验证与隔离认证另行进行。

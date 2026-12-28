# Managed 启动准入（S1）

[English](2026-12-26-managed-s1-admission.md) | [简体中文](2026-12-26-managed-s1-admission.zh-CN.md)

## 问题与决策

即使外层监听远程地址，Java 看到的仍是回环代理。选择 `trusted-local` 是部署方对单一可信主机及信任域的声明，不证明隔离。未设置 `qwen.managed-agent.security.profile` 时保留既有检查。空值、未知值、`enterprise` 和 `untrusted-saas` 均拒启，不回显输入。共享部署所需的隔离和认证保障不在本片提供。

## 启动边界

两种 Managed 模式下，`packages/serve` 在准备运行环境前读取 `QWEN_MANAGED_AGENT_SECURITY_PROFILE`。只允许回环地址字面量，拒绝 Channels 或 Worker Gateway 额外入口，报告就绪前核对已绑定套接字。向 Java 传递固定的启动器声明与等级，强制导入随包提供的 Spring 配置，使旧运行时拒启。共享 Harness 保持不变。

`packages/managed-agent-server` 要求启动器声明、managed-local Spring 环境、无不安全覆盖的签名认证、回环监听且无独立管理端口。保留原有密钥校验。运维方控制进程环境并须防止外部转发。本片不验证启动器身份，不提供沙箱，不改 API、身份或 Provider。

## 验收与后续

用合成启动夹具覆盖两种模式、未设及非法配置、脱敏、绑定地址不符、Java 配置绑定和缺失声明拒启。核验生成的配置参考。独立证明和共享等级留待后续。

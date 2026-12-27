# Managed Web Shell 升级

[English](2026-12-12-managed-web-upgrade.md) | [简体中文](2026-12-12-managed-web-upgrade.zh-CN.md)

状态：已随 #20226 落地；跟进 #20377 集中中止 kill/teardown 与套件 process.kill guard。

## 范围

面向单机 Linux systemd 部署。Daemon 更新器指向不同的进程。Managed Web Shell 控件检查运维已批准并预置的最高版本，确认所有租户的停机影响。不涉及远程下载、Kubernetes、自动降级或租户授权。

只有可信宿主在 `ManagedAgentWebShell` 或 `WebShell` 设置 `enableDeploymentUpgrade={true}`，或同源 `/managed/boot` 响应中该字段为布尔值 `true`，才启用升级。只要开关开启且未开启 `hostSessionOnly`，两种布局都会挂载控件，非交互视图也不例外：瞬时的面板切换不得卸载进行中的升级而丢失完成报告。非交互视图传 `actionsEnabled={false}`，禁用检查与升级按钮，但轮询与结果报告继续。否则均不挂载控件、不查询升级状态。关闭时停止轮询，不取消已受理的任务。开关不替代鉴权。

## 边界与恢复

反向代理独立于会话身份鉴别部署管理员，只把状态和执行请求转发到控制面以外的专用 systemd Unix 套接字。分发包执行器调用固定钩子和原升级命令。预检必须在排空前拒绝不兼容的数据库结构、配置和 Harness。维护时保留管理路径可达。在发行目录之外持久化进度；中断需运维恢复，不自动重放。

## 验收

测试缺少授权、目标过期、并发点击、控制面重启期间轮询及验证失败阻止恢复流量。在一次性主机上验证备份、历史会话以及恢复流量前的真实回合。部署步骤见分发包 systemd 指南。站点钩子由运维提供。

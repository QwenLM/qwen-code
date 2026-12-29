# Legacy Daemon 进程归属（D3）

[English](d3-process-ownership.md) | [简体中文](d3-process-ownership.zh-CN.md)

## 问题与范围

子进程 RSS 汇总和任务探针不能确定归属：ACP 工作进程可共享，持久化任务 PID 可复用，逐任务扫描进程树会重叠。Daemon Status 诊断只显示观测到的 Legacy ACP 和 `run_shell_command` 根进程。不增加控制、端点或 Managed 宿主改动，不依赖任务列表或工作树。

## 数据流与限制

- Core Shell 执行在启动时捕获会话 Config、Agent 上下文与可选调用 ID。Linux 在创建时通过 procfs 固定子进程身份，退出时释放，每个工作进程只读最多 32 个根进程的状态。不读命令、环境、记录，不扫描进程表或后代。身份缺失则省略，RSS 缺失不当作零。其他平台仅保留 ACP。
- CLI 按 Config 实例映射到在线 ACP 会话 ID。扩展既有 `workspaceResource` 采样。ACP bridge 校验有界字段及在线公开通道成员，排除 managed 通道，观测值 30 秒后过期。工作进程 PID 来自通道，内存不分摊给会话。
- Serve 在所有可见会话旁新增可选 `full.processOwnership`，排除内部工作区和冲突 PID。SDK 同步。Web Shell 诊断展示带时间戳的样本、观测数量及每个根进程 RSS；快照不是实时总量。不扩展健康或摘要。

## 验收与开放问题

验证真实子进程退出与 PID 身份、指标缺失、共享和私有通道、过期样本、重复 PID、字段白名单及旧报告。隔离验证 CLI 和 Web Shell，包括 managed-host 边界。短任务可能落在采样间隔内。非 Linux 工具身份及后代覆盖不在本次范围。

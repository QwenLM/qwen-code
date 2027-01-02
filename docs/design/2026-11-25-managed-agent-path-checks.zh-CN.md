# 按变更路径选择 Managed Agent 检查

[English](2026-11-25-managed-agent-path-checks.md) | [简体中文](2026-11-25-managed-agent-path-checks.zh-CN.md)

## 问题

[原门禁设计](2026-10-16-managed-agent-gate.zh-CN.md)对所有命中路径的改动
同时运行 Java 和 daemon 快检。#18281 修改了旧版 GitHub channel，触发了两组
检查。PR 在作为参考项的门禁结束前合入。#18307 中，main 上的 Java daemon
测试在创建会话时全部出错，因为 daemon 在 runner 负载过高时拒绝了新会话。

## 分流

每个指向 main 的 PR、main push 和 merge group 都会报告
`Managed Agent gate`。工作流内部按变更路径选择快检任务。

| 改动                                                                               | 快检（`Managed Agent gate`） | 全量套件（`sdk-java.yml`）                 |
| ---------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------ |
| SDK 或 Managed Agent Server Java 包、Java CI 脚本                                  | Java                         | 夜间定时、`release-sdk-java.yml`、手动触发 |
| Daemon 和 CLI serve 代码、ACP bridge、managed runtime 或 daemon E2E 测试夹具       | 无                           | 夜间定时、`release-sdk-java.yml`、手动触发 |
| Java daemon SDK 客户端、共用门禁或 SDK Java 工作流，或同时涉及 Java 和 daemon 路径 | Java                         | 夜间定时、`release-sdk-java.yml`、手动触发 |
| Managed channel 适配器或 Hosted 集成测试夹具                                       | 无                           | 夜间定时、`release-sdk-java.yml`、手动触发 |
| 文档及无关路径，包括旧版 GitHub 适配器                                             | 无                           | 夜间定时、`release-sdk-java.yml`、手动触发 |

Java 快检使用 Linux Java 21 跑 SDK 单测，编译到 Server 的 verification 模块，
并检查类大小约束、SDK 与 Server 的 Checkstyle 以及 Flyway 迁移版本。全量套件
保留完整的 Server、MySQL、RocketMQ 和 Hosted 跨平台（Linux/macOS/Windows）覆盖。

PR 审批（`pull_request_review`）不再自动拉起约 60 分钟的参考性
`SDK Java (full)` 套件：已批准的 PR 通常会在几分钟内合入，后台全量任务反而
持续消耗共享 ECS runner，且自动协作账号（`qwen-code-dev-bot`）的批准也会触发
该全量运行。全量回归统一由 `sdk-java.yml` 每日夜间定时任务、Java SDK 发布前
的 `release-sdk-java.yml` 以及按需手动 `workflow_dispatch` 承担。

## 上线与验收

- 验证文档或旧版 GitHub 适配器改动会报告门禁，并跳过 SDK Java 工作流。
- 验证涉及 Java 和共享路径的 PR 运行快检，失败时由 `Managed Agent gate` 报告。
- 验证 `pull_request_review` 事件不再触发 `managed-agent-gate.yml` 或在 PR 批准
  时拉起参考性 `SDK Java (full)`。
- 在 GitHub Actions 上观察有代表性的快检，稳定后再将 `Managed Agent gate`
  加入 main ruleset 的必需项。路径判断失败或取消时门禁必须失败。全量集成与跨模块
  回归由夜间定时、手动触发和 `release-sdk-java.yml` 兜底。

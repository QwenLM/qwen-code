# Java CI 中的 Runtime Broker 测试去重

[English](2026-12-01-runtime-broker-ci-deduplication.md) | [简体中文](2026-12-01-runtime-broker-ci-deduplication.zh-CN.md)

## 重复执行

全量 Java 工作流的 Linux Java 21 SDK 任务会运行 Runtime Broker 的 Surefire 测试套件。MySQL 任务执行 Maven `verify` 时，也会在集成测试之前运行这些单元测试。近期一次全量运行中，两个任务共有 114 个测试类。其中 112 个类的用例数和跳过数一致，共执行了 1,175 个用例，在 MySQL 任务的测试报告中累计耗时 14 分钟。另外两个类在 MySQL 任务构建 Node 生产端后多执行了 4 个用例。[基线运行](https://github.com/QwenLM/qwen-code/actions/runs/46597954861)

## 测试归属

在 SDK 矩阵中保留现有 Runtime Broker 测试套件，包括 macOS 和 Windows 任务。在 MySQL 工作流的调用中排除重复的 Surefire 测试类，并保留 `HttpRuntimeTransportTest` 和 `ExternalWorkspaceBootContractTest`，继续运行依赖原生生产端的用例。保留默认的内部类排除规则。

MySQL 命令启用一个仅在 CI 使用的 Maven profile，缩小 Surefire 默认执行的范围，再用单独的 Surefire 执行来运行两个依赖生产端的测试类。本地 Maven profile、Failsafe 集成测试的选择、打包测试、报告覆盖检查和 Hosted 任务继续保留各自的覆盖。

## 验证

检查 Linux Java 21 SDK 任务仍执行 Runtime Broker 测试套件。验证 MySQL 任务运行两个依赖生产端的测试类和完整的非 Hosted 集成测试，且没有重复运行 Broker 单元测试类。在同一源码版本和 runner 上对比测试报告，实测节省的时间。历史耗时为 14 分钟。整轮工作流的耗时仍可能取决于并行运行的 Hosted 任务。

# Java CI 中的 Runtime Broker 测试去重

[English](2026-12-01-runtime-broker-ci-deduplication.md) | [简体中文](2026-12-01-runtime-broker-ci-deduplication.zh-CN.md)

## 重复执行

全量 Java 工作流的 Linux Java 21 SDK 任务会运行 Runtime Broker 的 Surefire 测试套件。MySQL 任务执行 Maven `verify` 时，也会在集成测试之前运行这些单元测试。近期一次全量运行中，两个任务共有 114 个测试类。其中 112 个类的用例数和跳过数一致，共执行了 1,175 个用例，在 MySQL 任务的测试报告中累计耗时 14 分钟。另外两个类在 MySQL 任务构建 Node 生产端后多执行了 4 个用例。[基线运行](https://github.com/QwenLM/qwen-code/actions/runs/46597954861)

## 测试归属

在 SDK 矩阵中保留现有 Runtime Broker 测试套件，包括 macOS 和 Windows 任务。Managed Agent 单元测试 job 使用 CI 去重 profile，排除重复的 Broker 测试类。它会先构建 Node 生产端，再单独执行 Surefire 的 `HttpRuntimeTransportTest` 和 `ExternalWorkspaceBootContractTest`。保留默认的内部类排除规则。

## CI 阶段并行

在[成功基线](https://github.com/QwenLM/qwen-code/actions/runs/47022279235/job/143966697946)中，Surefire 默认阶段耗时 63 分钟，Failsafe 耗时 44 分钟，两者在同一个 job 中。全量 Java 工作流改用两个独立的矩阵 runner 并行执行这两个阶段。两边都构建 Node 前置产物，并使用各自的 Maven 依赖仓库。单元测试 job 执行 Maven 到 `test` 阶段，无需 MySQL。

在 CI 去重 profile 中，仅 Surefire 的 `default-test` 最多同时运行两个测试类。每个类使用独立的新 JVM，堆上限为可用内存的 25%。各类的 H2 数据库保持隔离，两个依赖原生生产端的类仍单独串行执行。

MySQL job 启用仅在 CI 使用的 profile，跳过 verification 模块的 Surefire `default-test` 执行，并保持单独的 `artifact-packaging` Surefire 执行。MySQL job 保留完整的非 Hosted Failsafe 用例、两个独立 MySQL 实例、报告覆盖检查、Checkstyle、SpotBugs、打包和两种 embedding 检查。默认 Maven 调用和 Hosted profile 保持原有覆盖。

矩阵保留既有的全量触发条件和缓存回写锁。失败的 job 分别上传报告。两个 job 均成功时，全量 Java 工作流才通过。对于早于新 profile 的不可变发布 ref，MySQL job 按原方式合并执行。

## 验证

检查 Linux Java 21 SDK 任务仍执行 Runtime Broker 测试套件。验证单元测试 job 执行原有单元、H2 用例以及两个依赖生产端的测试类，MySQL job 执行完整的非 Hosted 集成用例和打包、embedding 检查。在同一源码版本上比较两个 job 的用例和跳过项与原合并套件，并记录整轮耗时、排队时间及 runner 分钟数。

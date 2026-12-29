# S5.4c — Runtime Broker 执行证据

[English](managed-tenant-broker.md) | [简体中文](managed-tenant-broker.zh-CN.md)

## 范围与决策

S5.1 的准入重试和排空强制确认用例不走[单元分片](managed-tenant-surefire.zh-CN.md)。[Java 21 测试任务](../../.github/workflows/sdk-java.yml)的两种 runner 在非 fast 档均已执行 Broker `clean test`。成功后、下次构建前只检查一次 `verification/target/surefire-reports`，报告新鲜度依赖本轮清理。复用[同一解析器](../../.github/scripts/managed-agent-gate-unit-shards.mjs)，不再执行 Maven。选择条件、批准去重、权限和 fast 不变。只证明夹具执行，不证明部署就绪。

## 历史发布

只有 [main 发布预检](../../.github/workflows/release-sdk-java.yml)能确认恢复发布的附注标签 `sdk-java-v0.1.0-alpha` 所指提交同时属于 main 历史和截至 `df604f8edcbbf71ad1bfbf0f954ff793282433ea` 的历史。不得前移截止点。要求上游 main 发布工作流手动触发，非当前 SHA 同时匹配输入与检出提交，并警告 Broker 证据未验证。原检查仍然有效。来源不明走严格路径。

## 验收

运行[工作流元测试](../../scripts/tests/sdk-java-workflow.broker.test.js)，用 `node .github/scripts/managed-agent-gate-unit-shards.mjs verify-broker packages/managed-agent-server` 回放两份真实报告。每份指定报告的精确类名和方法名必须且只能成功一次。除历史例外外，脚本缺失、命令不支持、用例缺失或被过滤、重复、跳过、失败及错误均须失败。

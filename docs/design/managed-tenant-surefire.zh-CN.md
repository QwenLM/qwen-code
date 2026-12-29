# S5.4 — Managed 租户契约执行证据

[English](managed-tenant-surefire.md) | [简体中文](managed-tenant-surefire.zh-CN.md)

## 缺口与范围

同类其他测试或跳过的用例也能满足类计数。只锁定 S5.1 盘点（`aba22792d870`）中的七个现有 Java 单元/H2 方法：签名身份、工作区可见性、会话与事件隔离、投递重试、内联资源、写入者隔离和连接器注册（四次调用）。这不证明 Vitest、独立 Broker 或 MySQL 套件、未合入分支测试或部署资格。

## 决策与验收

保持 [SDK Java](../../.github/workflows/sdk-java.yml) 不变。full 分片在 Surefire 前执行 `clean`；[verify](../../.github/scripts/managed-agent-gate-unit-shards.mjs) 只读取本次本地报告目录，不汇集历史证据。新鲜性依赖这次清理，而非 XML 内嵌 SHA。四个类均须可发现，但只在动态分配到的分片校验结果。fast、选择器、原生生产者和其他测试的类级检查不变。

每项预期用例必须在对应报告中按 `classname` 和 Surefire `name` 精确匹配一次。缺失、过滤、重复、跳过或失败须报出名称并失败。锁定调用序号而非参数值；测试或 Surefire 命名变化时按真实 XML 复核清单。用 `node --test .github/scripts/managed-agent-gate-unit-shards.test.mjs` 验证两个分片，再回放定向 Java 报告并变异验证反例。

# S5.4b — Managed 租户 Vitest 执行证据

[English](managed-tenant-vitest.md) | [简体中文](managed-tenant-vitest.zh-CN.md)

## 范围

工作区通过或旧 JUnit 文件不能证明[驻留与冷加载契约](managed-tenant-contract-coverage.zh-CN.md)实际执行。复用 Linux 测试任务已有的[分片器](../../scripts/ci/linux-unit-sequencer.ts)与进程内 Vitest 报告。不新增任务、构建、权限，不改 Java 门禁或产品。

## 选择与判定

serve/core 未限定文件时，在加权分片前检查是否发现目标文件。文件过滤可以有意排除契约。分片后的 `sort` 也能看到流水线已预分片、去掉 `--shard` 的 PR 精选文件。仅在 `onClose` 检查本片分到的测试规格；其他分片、缓存命中工作区和未选文件均不提供证据。不拼接重试结果，不读之前检出留下的 XML。

要求模块通过，且每个完整名称恰有一个通过结果：header session 和 initial workspace 各覆盖 epoch 1、2，initial tenant 覆盖 epoch 1；冷回放覆盖 matching、tenantId、workspaceId、sessionId。缺失、重复、失败、未完成或跳过均使归属运行失败。保留已有失败。仅验证夹具执行，不证明部署隔离。

## 验证

对照两个文件的真实 `test:ci` 输出与 JUnit，核对三片归属和预选运行，过滤必需用例验证非零退出。脚本测试覆盖缺报告与非归属片。升级 Vitest 时复核挂点顺序。

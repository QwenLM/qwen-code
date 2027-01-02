# 备份逻辑空间

[English](backup-space-stats.md) | [简体中文](backup-space-stats.zh-CN.md)

## 契约

`qwen backup list` 展示数量而非大小。保留其数组和警告。只有 `backup.ts` 的 `list --stats` 选择严格报告：`snapshotCount`、`totalLogicalBytes`、`dataBlocksVerified: false` 和 `snapshots`。每行在原字段之外增加 `logicalBytes` 和带符号的 `growthBytes`。按创建时间（UTC 毫秒）、ID 升序排列。增长比较相邻全量快照，首项为 `null`。空库数量和字节均为零，无明细行。

## 实现与边界

`engine.ts` 枚举去重 ID，每份清单只认证一次。累加明文文件长度（v1 ≤ 256 MiB，v2 ≤ 1 TiB）；`space-stats.ts` 在每份快照中重复计入相同内容，总量超过 `Number.MAX_SAFE_INTEGER` 则拒绝。已列清单损坏或缺失、分页失败均中止，不输出部分报告。枚举不是原子盘点。未发布对象不可见，无法发现缺块。不读数据块、不写入、不清理，不估算物理占用或 OSS 费用。

## 验收

使用合成目录、模拟 OSS 测试和离线 CLI 包验证默认兼容性、空库、缩减、同时间排序、安全整数边界、严格失败和只用 GET 读取元数据。无待决事项。

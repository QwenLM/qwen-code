# 只读备份状态

[English](backup-status.md) | [简体中文](backup-status.zh-CN.md)

## 目标与边界

`list` 列出各快照，`doctor` 还检查数据块。仅在 CLI 汇总已发布清单，不读块、不写文件、不估算空间、不保证可恢复。没有守护进程通道，不提供运行状态、下次执行或失败历史。

## 契约

`qwen backup status --from <directory|oss://bucket/prefix> --repository-id <id> --key-file <file>` 复用 list 校验，包括 OSS 的 `--oss-region` 和 `--oss-credentials-file`；直接模式在查询目标前就会拒绝无效命令行参数（如非法 `--repository-id`、非绝对路径目录 `--from`、非法 `oss://` 目标、冲突或缺失/无效的 OSS 选项）与共享根检查失败，而私有文件、打开、认证与传输失败报告 `unavailable`，清单不可读报告 `incomplete`（全部不可读时为 `unavailable`）。另一种用法是 `qwen backup status --backup-config <file>`，复用所有者私有配置加载器。配置和共享根检查必须先通过。按配置顺序串行查询，仅用位置标识目标。状态报告与各类失败均不输出解析后的路径、凭据、标签或底层解析/存储错误。

`backup.ts` 处理参数和打开仓库；`backup-status.ts` 用 `BackupService.list()` 汇总为 JSON `targets`，标明只认证清单。只统计认证成功的快照。选取最大 `createdAt`（创建而非完成时间），报告快照 ID 和距今秒数。未来时间戳表示年龄未知、状态不完整。直接查询返回 `available`；配置周期有效时，仅超过一个周期才算 `stale`，否则为 `fresh`。这是包含手动快照在内的估算。

`empty` 表示成功枚举且无快照。已认证清单与不可读清单并存时为 `incomplete`。打开失败、清单全部不可读或扫描中断为 `unavailable`，不虚构数量，继续查询其他目标。仅全部 available/fresh 时退出 0，否则为 1。

## 验收

覆盖本地仓库和模拟 OSS（直接模式与 `--backup-config`）、直接模式参数校验报错、错误密钥、混合目标、时间边界和损坏清单。验证脱敏（含 OSS 失败时 stderr 静默）、不写入、不读块及 doctor 行为不变。不改引擎，无待决设计问题。

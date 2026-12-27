# 备份 CLI 的停机 Managed H2 模式

[English](backup-cli-managed.md) | [简体中文](backup-cli-managed.zh-CN.md)

## 范围

现有目录 CLI 处理普通数据。接入[停机 H2 适配器](backup-managed-h2.zh-CN.md)，不混合来源。不支持在线备份、MySQL、OSS 或原地恢复。

## 决策

- 两条命令都需传入 `--repository-id ID --key-file KEY`，与[目录 CLI](2026-12-26-backup-cli-directory.zh-CN.md) 一致。创建 Managed 快照时，`excluded` 列出配置的上下文文件名（默认 `QWEN.md` 和 `AGENTS.md`）、`memories` 和 `sessions`。
- 两种创建模式共用目录 CLI 的上下文校验：去除首尾空白后对 `.md` 裸文件名去重（扩展名不区分大小写，不限数量），忽略空白和非字符串项，发布前拒绝不支持的名称。恢复不依赖当前上下文文件名。
- 导出、导入均校验 Managed 状态，包括运行时凭据密钥。该密钥随状态加密备份，不是单独保存的私有 32 字节恢复密钥。POSIX 下恢复目录权限为 `0700`，状态文件为 `0600`。
- 先停止 Managed。随后 `backup create --to REPO --managed-data-dir SOURCE` 在启动锁下仅流式导出 Managed 数据。使用绝对路径，仓库和恢复密钥须在 SOURCE 外。拒绝 `--include-sessions`。
- `backup restore ID --from REPO` 必须二选一：普通数据用 `--to NEW`，H2 用 `--managed-data-dir NEW`。仅后者将完整流交给带锁导入器校验和回滚。NEW 必须为 Git、Qwen 数据根和仓库外的新绝对目录，最终目录名在内的完整路径不能含 `;`。
- 在 NEW 同级私有暂存，不覆盖发布。无法原子发布时，独占创建 NEW 并从快照重新带锁导入。为两次导入留足空间，保护含密钥的临时副本。中断后检查残留并换目录重试，切勿用不完整输出启动。

## 验收

用打包 CLI 往返比对数据库字节和状态。拒绝忙碌源、跨模式恢复和已有目标。两种发布路径均只统计一次，返回 `snapshotId`、`publication`、`sources` 和 `fileCount`，不含 `excluded`。服务重启和业务记录检查另行跟进。

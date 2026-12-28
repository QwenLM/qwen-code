# 手动备份的 OSS 仓库

[English](2026-12-27-backup-cli-oss.md) | [简体中文](2026-12-27-backup-cli-oss.zh-CN.md)

## 范围

为普通数据和离线 Managed H2 的 `init/create --to` 和 `list/restore --from` 增加 `oss://bucket/prefix`。创建和恢复 Managed 快照使用 `--managed-data-dir`。恢复到本地新目录时，`--to`（仅普通数据）和 `--managed-data-dir` 必须二选一。不支持在线数据库、MySQL 和调度。本文扩展此前的备份设计；早期文档中 OSS 不在范围内的说明仅对应当时的增量。

## 契约

仅 OSS 必须提供 `--oss-region cn-hangzhou`（或其他地域 ID）和 `--oss-credentials-file`。只传路径，不传秘密。使用包含 `accessKeyId`、`accessKeySecret` 和 `securityToken` 的私有 JSON 文件绝对路径，与 32 字节的 `--key-file` 分离，均置于数据根之外。OSS 要求 POSIX 属主及私有权限；两次运行之间可替换过期 STS 凭据。OSS 失败只报告阶段，避免泄露文件内容或传输错误。

复用存储适配器校验位置、使用标准阿里云 HTTPS 端点、V4 签名、限长读取和条件写入。不允许覆盖端点。CLI 仅使用默认公网地域端点：北京时间 2025-03-20 起，新开通阿里云 OSS 的用户在默认公网域名访问中国内地桶的 `PutObject`、`GetObject` 或 `ListObjectsV2` 时，若未允许默认公网数据访问可能收到 `PublicEndpointForbidden`；OSS 失败仍只报告阶段。最长块对象名（相对前缀增加 117 字节）不得超过 OSS 的 1,023 字节对象名上限；超限前缀须在读取凭据、生成密钥和发送请求前拒绝。使用从未启用版本控制的私有桶，写入前须有查询版本控制的权限。保留既有加密格式和目录行为。

STS JSON 上限为 64 KiB。每个私有文件最多读取初始大小加一个字节，并在 EOF 后通过同一句柄复查大小，拒绝任何大小变化。保护范围包括链接指向的记忆根。普通备份校验自定义上下文文件名。创建 Managed 快照时忽略这些文件名，在 `excluded` 中列出 `context`、`memories` 和 `sessions`。两种恢复模式均保留既有路径和内容校验。

## 验收

用合成文件和模拟 fetch 跑通四个命令，核对签名目标与恢复内容，混用参数、不安全文件及非法位置须在传输前拒绝。906 字节 ASCII 前缀须允许，907 字节前缀须在生成密钥和传输前拒绝。私有密钥读满后被截短须在传输前拒绝。将离线 Managed H2 经模拟 OSS 备份再恢复，逐字节比对数据库和状态文件，拒绝用普通模式恢复 Managed 快照，并在传输前拒绝位于 Managed 源目录内的恢复密钥或 STS 文件。检查错误脱敏与目录回归。真实 OSS 互操作仍未验证。

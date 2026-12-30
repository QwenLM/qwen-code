# 手动备份的 OSS 仓库

[English](2026-12-27-backup-cli-oss.md) | [简体中文](2026-12-27-backup-cli-oss.zh-CN.md)

## 范围

为普通数据和离线 Managed H2 的 `init/create --to` 和 `list/restore --from` 增加 `oss://bucket/prefix`。创建和恢复 Managed 快照使用 `--managed-data-dir`。恢复到本地新目录时，`--to`（仅普通数据）和 `--managed-data-dir` 必须二选一。不支持在线数据库、MySQL 和调度。本文扩展此前的备份设计；早期文档中 OSS 不在范围内的说明仅对应当时的增量。

## 契约

在解析仓库目标或恢复目标路径、探测数据根或发起网络请求之前拒绝重复的 `--key-file`。密钥长度校验与私有文件读取分阶段报告。恢复时仍可能读取远端块，因此仍只报告阶段。适配器、守护进程与 CLI 共用按最长块对象名推导的前缀判定与字节上限，并共用去除首尾空白后非空的 STS 凭据 schema。OSS 恢复密钥与 STS 文件还要求祖先目录归当前用户或 root 所有（组或其他用户可写时须有 sticky 位），且打开前后文件身份一致；目录密钥保留原有检查。

仅 OSS 必须提供 `--oss-region cn-hangzhou`（或其他地域 ID）和 `--oss-credentials-file`。只传路径，不传秘密。使用包含 `accessKeyId`、`accessKeySecret` 和 `securityToken` 的私有 JSON 文件绝对路径，与 32 字节的 `--key-file` 分离，均置于数据根之外。OSS 要求 POSIX 属主及私有权限；两次运行之间可替换过期 STS 凭据。OSS 失败只报告阶段，避免泄露文件内容或传输错误。固定阶段名分别标识缺失、为空或重复的 `--oss-region`、缺失、为空或重复的 `--oss-credentials-file`、凭据与密钥文件重合以及超过 906 字节的前缀。`--managed-data-dir` 参数错误使用阶段 `validate --managed-data-dir`。`oss://bucket/prefix` 的前缀须非空且不以斜杠结尾；桶根、非法 `oss://` 或带尾斜杠目标在进入按阶段脱敏之前以不含目标值的固定前缀提示失败。

复用存储适配器校验位置、使用标准阿里云 HTTPS 端点、V4 签名、限长读取和条件写入。不允许覆盖端点。使用从未启用版本控制的私有桶，写入前须有查询版本控制的权限。保留既有加密格式和目录行为。

CLI 要求允许通过默认公网域名访问数据。根据[阿里云的域名策略](https://www.alibabacloud.com/zh/notice/oss_update_notice_policy_change_in_calling_data_api_operations_via_the_default_public_domain_name_45a?_p_lc=1)，自北京时间 2025-03-20 00:00 起新开通 OSS 的账号，通过默认公网域名对中国内地的桶调用 `PutObject`、`GetObject` 和 `ListObjectsV2` 会收到 `PublicEndpointForbidden`。受影响的账号无法通过本 CLI 使用这些桶。

最长的数据块对象名比前缀多 117 字节。为满足[对象名最多 1,023 字节的限制](https://help.aliyun.com/zh/oss/user-guide/object-overview)，在读取凭据、生成恢复密钥或发送请求前拒绝超过 906 字节的前缀。

STS JSON 上限为 64 KiB。每个私有文件最多读取初始大小加一个字节，到达文件末尾时通过同一句柄复查大小。已读字节数或最终大小与初始大小不符时拒绝。保护范围包括链接指向的记忆根。普通备份校验自定义上下文文件名。创建 Managed 快照时忽略这些文件名，在 `excluded` 中列出 `context`、`memories` 和 `sessions`。两种恢复模式均保留既有路径和内容校验。

## 验收

用合成文件和模拟 fetch 跑通四个命令，核对签名目标与恢复内容，混用参数、不安全文件及非法位置须在传输前拒绝。桶根和带尾斜杠的前缀须以固定前缀指引拒绝。906 字节 ASCII 前缀须允许，907 字节前缀须在生成密钥和传输前以前缀长度阶段拒绝；缺失、空串、无值或重复的参数及文件重合须呈现各自固定阶段，重复或首尾空白的 Managed 目录须以 `validate --managed-data-dir` 阶段且零请求失败。恢复密钥或 STS 文件在读满后、到达文件末尾前被截短时，须在传输前拒绝。将离线 Managed H2 经模拟 OSS 备份再恢复，逐字节比对数据库和状态文件，拒绝用普通模式恢复 Managed 快照，并在传输前拒绝位于 Managed 源目录内的恢复密钥或 STS 文件。检查错误脱敏与目录回归。真实 OSS 互操作仍未验证。

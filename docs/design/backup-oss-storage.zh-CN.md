# 备份仓库的阿里云 OSS 存储

[English](backup-oss-storage.md) | [简体中文](backup-oss-storage.zh-CN.md)

## 范围与状态

只保存在源磁盘上的备份可能随磁盘一起丢失。本次增加异机存储适配器，实现引擎的 `BackupStorage`（来自 `./storage.js`，已在 #22560 落地），不提供备份命令。它使用 Node.js 和已有的 `saxes` 依赖。本次不接入调用方；加密、快照发布顺序、恢复和凭据续期由其他层负责。

## 仓库边界

默认由 `bucket` 和 `region` 构造公网 HTTPS 源站 `https://<bucket>.oss-<region>.aliyuncs.com`。可选 `endpoint` 可将源站覆盖为纯 HTTPS origin（VPC 内网源站如 `https://<bucket>.oss-<region>-internal.aliyuncs.com`，或绑定桶的自定义 HTTPS 域名），拒绝 HTTP、内嵌凭据、路径、query 或 fragment。签名 scope 始终使用 `region`，因此选择 endpoint 不会改变签名地域。遇到 `PublicEndpointForbidden` 时显式报错并提示配置 `endpoint`。在 `[prefix/]qwen-code/<repositoryId>/` 下只接受 `repository.json`、`objects/<snapshotId>/<blockId>` 和 `snapshots/<snapshotId>.enc`。每个 ID 均为 32 位小写十六进制字符。无效位置、非法键和缺失 STS 字段在传输前拒绝。请求使用 OSS V4 签名，带 STS 令牌，拒绝重定向，每个请求超时 60 秒。

## 存储契约

- `putIfAbsent`：先查对象是否存在再写入会与其他写入者竞争。因此每次 PUT 前检查桶版本控制，要求 `VersioningConfiguration` 为空。将 `Content-MD5` 和 `x-oss-forbid-overwrite: true` 纳入签名。仅 `409 FileAlreadyExists` 返回 `false`。即使 HTTP 200，出现意外的 `x-oss-version-id` 也报错。XML 响应通过 4 MiB 上限的 `readBounded` 读取并取消流，超限直接拒绝。
- `get`：流式读取最多 `maxBytes` 字节，达到长度即取消响应流（调用方传 `limit + 1` 以识别超限）。`maxBytes` 必须是非负安全整数。仅 `404 NoSuchKey` 返回 `undefined`。空对象读取成功；桶不存在或部分响应则报错。
- `list`：只用 ListObjectsV2 列举 `snapshots/`，返回相对键并保留不透明游标。每个 `Contents` 必须恰有一个直接子元素 `Key`，可选 `KeyCount` 必须唯一且与实际数量一致，截断页必须给出不同于当前游标的非空令牌。拒绝仓库外的键、`IsTruncated`/`NextContinuationToken`/`Key`/`Error` 字段内嵌套子元素、子元素后混入字段文本、超过 32 层（含根元素共 32 个元素以内允许）的 XML 嵌套以及不一致的分页信息。非 200 响应的失败消息包含限长读取的 OSS 错误码（覆盖 4xx 与 5xx）与经校验的 `x-oss-request-id`。

## 运行约束

使用从未启用版本控制的私有桶。版本控制启用或暂停都可能使禁止覆盖失效。2025-03-20 00:00（UTC+8）之后开通 OSS 的账号，其中国内地桶在默认公网域名上的 `PutObject`、`GetObject` 和 `ListObjectsV2` 可能被拦截；这类部署必须把 `endpoint` 设为桶的 VPC 内网或自定义 HTTPS origin。每次写入多一次版本检查往返，且无法在两次请求之间锁定桶配置。应保持配置稳定，将 STS 权限限制为读取桶版本控制、按前缀列举及仓库读写，不授予删除权限。PUT 后超时或返回意外版本并不能证明写入没有发生。

## 验收与后续

离线测试用合成 STS 值和注入的假传输核对签名请求，确认并发写入仅一个成功且回读字节一致、版本状态不确定时不发 PUT、区分键缺失与故障、按 `maxBytes` 限长读取、使用 `endpoint` 同时按 `region` 签名，并拒绝异常分页、嵌套字段内容与跨仓库键。除此之外，已用官方 `ali-oss` SDK 的 `authorizationV4` 签名器及 `aliyun-oss-go-sdk` 测试向量交叉核对适配器请求，并在回环 HTTPS 真实环境（默认 `fetch`、TLS、真实 HTTP 服务端与原子文件系统存储）下用独立的 `ali-oss` 服务端验签与真实备份引擎跑通端到端流程。以上检查均在 Linux 通过，仍不证明阿里云线上服务互操作性。在依赖云备份前，需另行授权，在隔离的真实 OSS 桶上验证签名、权限、域名策略、并发条件写入、分页和恢复。

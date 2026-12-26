# 备份仓库的阿里云 OSS 存储

[English](backup-oss-storage.md) | [简体中文](backup-oss-storage.zh-CN.md)

## 范围与状态

只保存在源磁盘上的备份可能随磁盘一起丢失。本次增加异机存储适配器，不提供备份命令。适配器在结构上满足引擎的 `BackupStorage`，无需导入该接口。它使用 Node.js 和已有的 `saxes` 依赖，可独立评审和测试。本次不接入调用方；加密、快照发布顺序、恢复和凭据续期由其他层负责。

## 仓库边界

适配器根据桶名和地域构造 HTTPS 端点。在 `[prefix/]qwen-code/<repositoryId>/` 下只接受 `repository.json`、`objects/<snapshotId>/<blockId>` 和 `snapshots/<snapshotId>.enc`。每个 ID 均为 32 位小写十六进制字符。发送请求前拒绝无效位置、非法键和缺少 STS 字段的配置。使用 OSS V4 签名，带上 STS 令牌，拒绝重定向，每个请求超时为 60 秒。

## 存储契约

- `putIfAbsent`：先查对象是否存在再写入会与其他写入者竞争。因此每次 PUT 前检查桶版本控制，要求 `VersioningConfiguration` 为空。将 `Content-MD5` 和 `x-oss-forbid-overwrite: true` 纳入签名。仅 `409 FileAlreadyExists` 返回 `false`。即使 HTTP 200，出现意外的 `x-oss-version-id` 也报错。
- `get`：仅 `404 NoSuchKey` 返回 `undefined`。空对象是读取成功；桶不存在或响应只有部分内容则报错。
- `list`：只用 ListObjectsV2 列举 `snapshots/`，返回相对键并保留不透明游标。每个 `Contents` 必须恰有一个直接子元素 `Key`，可选的 `KeyCount` 必须唯一且与实际数量一致，截断页必须给出不同于当前游标的非空令牌。拒绝仓库外的键和不一致的分页信息。

## 运行约束

使用从未启用版本控制的私有桶。版本控制启用或暂停都可能使禁止覆盖失效。每次写入多一次检查往返，且无法在两次请求之间锁定桶配置。应保持配置稳定，将 STS 权限限制为读取桶版本控制、按前缀列举及仓库读写，不授予删除权限。PUT 后超时或返回意外版本并不能证明写入没有发生。

## 验收与后续

离线测试用合成 STS 值和注入的假传输核对签名请求，确认并发写入仅一个成功且回读字节一致、版本状态不确定时不发 PUT、区分键缺失与故障，并拒绝异常分页和跨仓库键。除此之外，已用官方 `ali-oss` SDK 的 `authorizationV4` 签名器及 `aliyun-oss-go-sdk` 测试向量交叉核对适配器请求，并在回环 HTTPS 真实环境（默认 `fetch`、TLS、真实 HTTP 服务端与原子文件系统存储）下用独立的 `ali-oss` 服务端验签跑通端到端流程。以上检查均在 Linux 通过，仍不证明阿里云线上服务互操作性。在依赖云备份前，需另行授权，在隔离的真实 OSS 桶上验证签名、权限、并发条件写入、分页和恢复。

# OSS repositories for manual backups

[English](2026-12-27-backup-cli-oss.md) | [简体中文](2026-12-27-backup-cli-oss.zh-CN.md)

## Scope

Add `oss://bucket/prefix` to `init/create --to` and `list/restore --from` for ordinary data and offline Managed H2. Use `--managed-data-dir` for Managed creation and restoration. Restore to a new local directory with either `--to` (ordinary data only) or `--managed-data-dir`, never both. Live databases, MySQL and scheduling are out of scope. This document extends the earlier backup designs; their OSS out-of-scope notes described those earlier increments.

## Contract

Reject repeated `--key-file` arguments before repository target or destination path resolution, data-root discovery or network access. Report key length validation separately from private file reads. Restore can still fetch remote blocks, so retain stage-only errors there. The adapter, daemon and CLI share the prefix predicate and byte limit derived from the longest block name, and share the trimmed non-blank STS credential schema. OSS recovery keys and STS files also require ancestors owned by the current user or root (group/other write requires the sticky bit) and matching file identity before and after opening; directory keys keep their existing checks.

Require `--oss-region cn-hangzhou` (or another region ID) and `--oss-credentials-file` only for OSS. Pass only paths, never secrets. Use a private absolute JSON file containing `accessKeyId`, `accessKeySecret` and `securityToken`, separate from the 32-byte `--key-file` and outside data roots. Require POSIX ownership and private permissions for OSS; replace expired STS credentials between runs. Report only the failure stage for OSS to avoid disclosing file contents or transport errors. Fixed stage names separately identify a missing, empty or repeated `--oss-region`, a missing, empty or repeated `--oss-credentials-file`, credential and key file overlap, and prefixes over 906 bytes. `--managed-data-dir` argument failures use the stage `validate --managed-data-dir`. Require a non-empty prefix without a trailing slash in `oss://bucket/prefix`; bucket-root, malformed `oss://` or trailing-slash targets fail before stage-only handling with a fixed prefix message that contains no target value.

Reuse the storage adapter for location validation, standard Alibaba Cloud HTTPS endpoints, V4 signing, bounded reads and conditional writes. No endpoint override. Use a private bucket with versioning never enabled and permission to check versioning before writes. Keep the existing encrypted format and directory behavior.

The CLI requires data access through the default public endpoint. Under [Alibaba Cloud's endpoint policy](https://www.alibabacloud.com/zh/notice/oss_update_notice_policy_change_in_calling_data_api_operations_via_the_default_public_domain_name_45a?_p_lc=1), accounts that activated OSS on or after 2025-03-20 00:00 UTC+8 receive `PublicEndpointForbidden` for `PutObject`, `GetObject` and `ListObjectsV2` on mainland China buckets through that endpoint. These buckets cannot be used with this CLI on affected accounts.

The longest block name adds 117 bytes to the prefix. To meet the [1,023-byte object name limit](https://help.aliyun.com/zh/oss/user-guide/object-overview), reject prefixes over 906 bytes before reading credentials, generating a recovery key or sending requests.

Limit STS JSON to 64 KiB. Read each private file up to its initial size plus one byte and check its size again on the same handle at EOF. Reject a mismatch in either the byte count or the final size. Protect linked memory roots too. Ordinary backups validate configured context names. Managed creation ignores those names and lists `context`, `memories` and `sessions` in `excluded`. Both restore modes retain their existing path and content checks.

## Acceptance

With synthetic files and mocked fetch, round-trip all four commands, verify the signed destination and restored content, and reject mixed options, unsafe files and invalid locations before transport. Reject bucket-root and trailing-slash prefixes with the fixed prefix remedy. Allow a 906-byte ASCII prefix and reject a 907-byte prefix with the prefix-length stage before key generation and transport; assert distinct fixed stages for missing, empty, valueless or repeated flags and shared files, and the `validate --managed-data-dir` stage for duplicate or whitespace-padded managed directories with zero requests. If the recovery key or STS file shrinks between a full read and EOF, fail before transport. Round-trip offline Managed H2 through mocked OSS, compare database and state bytes, reject ordinary restore of Managed snapshots and reject either private file inside the Managed source before transport. Check error redaction and directory regressions. Live OSS interoperability remains unverified.

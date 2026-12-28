# OSS repositories for manual backups

[English](2026-12-27-backup-cli-oss.md) | [简体中文](2026-12-27-backup-cli-oss.zh-CN.md)

## Scope

Add `oss://bucket/prefix` to `init/create --to` and `list/restore --from` for ordinary data and offline Managed H2. Use `--managed-data-dir` for Managed creation and restoration. Restore to a new local directory with either `--to` (ordinary data only) or `--managed-data-dir`, never both. Live databases, MySQL and scheduling are out of scope. This document extends the earlier backup designs; their OSS out-of-scope notes described those earlier increments.

## Contract

Require `--oss-region cn-hangzhou` (or another region ID) and `--oss-credentials-file` only for OSS. Pass only paths, never secrets. Use a private absolute JSON file containing `accessKeyId`, `accessKeySecret` and `securityToken`, separate from the 32-byte `--key-file` and outside data roots. Require POSIX ownership and private permissions for OSS; replace expired STS credentials between runs. Report only the failure stage for OSS to avoid disclosing file contents or transport errors.

Reuse the storage adapter for location validation, standard Alibaba Cloud HTTPS endpoints, V4 signing, bounded reads and conditional writes. No endpoint override. The CLI uses only the default public regional endpoint: since 2025-03-20 (Beijing time), new Alibaba Cloud OSS users may receive `PublicEndpointForbidden` when using the default public domain for `PutObject`, `GetObject` or `ListObjectsV2` on mainland China buckets unless default-public data access is allowed. Keep OSS failures stage-only. The longest block object name (117 bytes beyond the prefix) must not exceed OSS's 1,023-byte object-name limit; reject longer prefixes before reading credentials, generating keys or sending requests. Use a private bucket with versioning never enabled and permission to check versioning before writes. Keep the existing encrypted format and directory behavior.

Limit STS JSON to 64 KiB. Read each private file up to its initial size plus one byte and recheck its size via the same handle after EOF, rejecting any size change. Protect linked memory roots too. Ordinary backups validate configured context names. Managed creation ignores those names and lists `context`, `memories` and `sessions` in `excluded`. Both restore modes retain their existing path and content checks.

## Acceptance

With synthetic files and mocked fetch, round-trip all four commands, verify the signed destination and restored content, and reject mixed options, unsafe files and invalid locations before transport. Allow a 906-byte ASCII prefix and reject a 907-byte prefix before key generation and transport. Reject a private key truncated after a full read before transport. Round-trip offline Managed H2 through mocked OSS, compare database and state bytes, reject ordinary restore of Managed snapshots and reject either private file inside the Managed source before transport. Check error redaction and directory regressions. Live OSS interoperability remains unverified.

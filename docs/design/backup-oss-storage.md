# Aliyun OSS storage for backup repositories

[English](backup-oss-storage.md) | [简体中文](backup-oss-storage.zh-CN.md)

## Scope and status

A backup stored only on the source disk can disappear with that disk. This change adds an off-host storage adapter, not a backup command. It matches the engine's `BackupStorage` structurally without importing it. It uses Node.js and the existing `saxes` dependency. The adapter can be reviewed and tested independently. No caller is wired here; encryption, snapshot publication order, recovery and credential renewal belong to other layers.

## Repository boundary

The adapter constructs an HTTPS endpoint from the bucket and region. Under `[prefix/]qwen-code/<repositoryId>/` it accepts only `repository.json`, `objects/<snapshotId>/<blockId>` and `snapshots/<snapshotId>.enc`. Each ID is 32 lowercase hexadecimal characters. Reject invalid locations, keys and missing STS fields before transport. Sign requests with OSS V4, include the STS token, reject redirects and set a 60 s timeout per request.

## Storage contract

- `putIfAbsent`: checking object existence before writing would race another writer. Instead, check bucket versioning before every PUT and require an empty `VersioningConfiguration`. Sign `Content-MD5` and `x-oss-forbid-overwrite: true`. Only `409 FileAlreadyExists` returns `false`. Reject an unexpected `x-oss-version-id` even on HTTP 200.
- `get`: only `404 NoSuchKey` returns `undefined`. An empty object is a successful read; a missing bucket or partial response is an error.
- `list`: use ListObjectsV2 only for `snapshots/`. Return relative keys and preserve opaque cursors. Require one direct `Key` per `Contents`, a unique matching `KeyCount` if present and a new nonempty token on truncated pages. Reject keys outside the repository and inconsistent pagination.

## Operational constraints

Use a private bucket that has never had versioning enabled. Enabled or suspended versioning can defeat overwrite prevention. The extra check costs a round trip per write and cannot lock the bucket configuration between requests. Keep configuration stable and scope STS access to bucket versioning reads, prefix listing and repository reads/writes, without deletion. A timeout or unexpected version after PUT does not prove that nothing was written.

## Acceptance and follow-up

Offline tests with synthetic STS values and an injected transport must pin signed requests, allow one winner for concurrent writes with byte-exact readback, prevent PUT on uncertain versioning, distinguish missing keys from failures and reject malformed pages and foreign keys. Beyond those fixtures, the adapter's requests have been cross-checked with the official `ali-oss` SDK `authorizationV4` signer and an `aliyun-oss-go-sdk` test vector, and exercised end-to-end over loopback HTTPS (default `fetch`, TLS, real HTTP server and atomic filesystem storage) against an independent `ali-oss` server-side verifier. All of these checks passed on Linux. They still do not prove Aliyun cloud service interoperability. Before relying on cloud backups, verify signatures, permissions, concurrent conditional PUTs, pagination and restore against an isolated real OSS bucket in a separately authorized exercise.

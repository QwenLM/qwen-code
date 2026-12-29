# Aliyun OSS storage for backup repositories

[English](backup-oss-storage.md) | [简体中文](backup-oss-storage.zh-CN.md)

## Scope and status

A backup stored only on the source disk can disappear with that disk. This change adds an off-host storage adapter implementing the engine's `BackupStorage` from `./storage.js` (landed in #22560), not a backup command. It uses Node.js and the existing `saxes` dependency. No caller is wired here; encryption, snapshot publication order, recovery and credential renewal belong to other layers.

## Repository boundary

By default the adapter constructs the public HTTPS origin `https://<bucket>.oss-<region>.aliyuncs.com` from `bucket` and `region`. Optional `endpoint` overrides that origin with an HTTPS origin only (VPC internal origin such as `https://<bucket>.oss-<region>-internal.aliyuncs.com` or a bucket-bound custom HTTPS domain), never HTTP, embedded credentials, a path, query or fragment. Signing scope still uses `region`, so endpoint choice does not change signing region. A `PublicEndpointForbidden` response is surfaced explicitly with guidance to set `endpoint`. Under `[prefix/]qwen-code/<repositoryId>/` only `repository.json`, `objects/<snapshotId>/<blockId>` and `snapshots/<snapshotId>.enc` are accepted. Each ID is 32 lowercase hexadecimal characters. Invalid locations, keys and missing STS fields are rejected before transport. Requests use OSS V4, carry the STS token, reject redirects and set a 60 s timeout per request.

## Storage contract

- `putIfAbsent`: checking object existence before writing would race another writer. Instead, check bucket versioning before every PUT and require an empty `VersioningConfiguration`. Sign `Content-MD5` and `x-oss-forbid-overwrite: true`. Only `409 FileAlreadyExists` returns `false`. Reject an unexpected `x-oss-version-id` even on HTTP 200. XML responses are read with a 4 MiB bound (`readBounded` cancels the stream) and oversize bodies are rejected.
- `get`: read at most `maxBytes` bytes by streaming and cancelling the response body once enough bytes arrive (the caller passes `limit + 1` to detect oversized values). `maxBytes` must be a non-negative safe integer. Only `404 NoSuchKey` returns `undefined`. An empty object is a successful read; a missing bucket or partial response is an error.
- `list`: use ListObjectsV2 only for `snapshots/`. Return relative keys and preserve opaque cursors. Require one direct `Key` per `Contents`, a unique matching `KeyCount` if present and a new nonempty token on truncated pages. Reject keys outside the repository, nested elements inside `IsTruncated`, `NextContinuationToken`, `Key` or `Error` fields, mixed field text after children, XML nesting deeper than 32 levels (32 elements allowed including root) and inconsistent pagination. Non-200 responses include the bounded OSS error code (for 4xx and 5xx) and validated `x-oss-request-id` in failure messages.

## Operational constraints

Use a private bucket that has never had versioning enabled. Enabled or suspended versioning can defeat overwrite prevention. Accounts activated after 2025-03-20 00:00 UTC+8 may have `PutObject`, `GetObject` and `ListObjectsV2` blocked on mainland China default public endpoints; such deployments must set `endpoint` to an internal VPC or custom HTTPS origin for the bucket. The versioning check costs a round trip per write and cannot lock bucket configuration between requests. Keep configuration stable and scope STS access to bucket versioning reads, prefix listing and repository reads/writes, without deletion. A timeout or unexpected version after PUT does not prove that nothing was written.

## Acceptance and follow-up

Offline tests with synthetic STS values and an injected transport must pin signed requests, allow one winner for concurrent writes with byte-exact readback, prevent PUT on uncertain versioning, distinguish missing keys from failures, bound reads by `maxBytes`, honor `endpoint` while signing with `region` and reject malformed pages, nested field content and foreign keys. Beyond those fixtures, the adapter's requests have been cross-checked with the official `ali-oss` SDK `authorizationV4` signer and an `aliyun-oss-go-sdk` test vector, and exercised end-to-end over loopback HTTPS (default `fetch`, TLS, real HTTP server and atomic filesystem storage) against an independent `ali-oss` server-side verifier and the real backup engine. All of these checks passed on Linux. They still do not prove Aliyun cloud service interoperability. Before relying on cloud backups, verify signatures, permissions, endpoint policy, concurrent conditional PUTs, pagination and restore against an isolated real OSS bucket in a separately authorized exercise.

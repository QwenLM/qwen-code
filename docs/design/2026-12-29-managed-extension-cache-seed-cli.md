# Managed Extension Cache Seeding CLI

[English](2026-12-29-managed-extension-cache-seed-cli.md) | [简体中文](2026-12-29-managed-extension-cache-seed-cli.zh-CN.md)

Status: Implemented  
Issue: #23122

## Problem Statement

Managed runtime workers persist extension archives and pre-materialized snapshots under `ManagedExtensionCache` (`<packagesDir>/<digest>.tar.gz`, `materialized/<digest>/`, and `materialized/<digest>.integrity`). External bootstrap hooks and container image builders that need to pre-populate or verify this cache previously had to replicate the cache's archive validation, directory layout, and `treeDigest` integrity calculation, risking format drift when cache internals change.

## Goals and Scope

### Goals

- Expose an offline CLI subcommand under `qwen managed-runtime-worker` that reuses `ManagedExtensionCache` directly to seed, verify, and repair cached extension packages on disk.
- Support both direct package-cache directories (`--cache-dir <packages-dir>`) and worker-scoped cache derivation (`--cache-dir <cache-root> --tenant-id <id> --workspace-id <id> --workspace-generation <id>`) through a single helper shared with `setupManagedExtensionContext`.
- Emit machine-readable JSON summaries with explicit exit codes (`0`, `1`, `2`) and fail-closed security validation.
- Skip full worker/CLI startup so seeding executes quickly in container startup or build steps.

### Non-Goals

- Changing managed extension wire protocols, manifest compilation, or runtime activation semantics.
- Fetching extension archives from remote registries or network endpoints.

## CLI and Manifest Contract

### Command Syntax

```bash
qwen managed-runtime-worker seed-extension-cache \
  --cache-dir <abs-path> \
  [--tenant-id <id> --workspace-id <id> --workspace-generation <id>] \
  (--manifest <file> | --stdin)
```

- `--cache-dir <abs-path>`: Required non-empty absolute path without NUL bytes.
  - When binding-scope flags are omitted (direct packages-dir mode), `--cache-dir` names a `ManagedExtensionCache` packages directory directly (for example, a pre-seeded base/image packages directory that the container runtime copies or mounts into a claimed workspace's scoped `packages/` directory at claim time, or an already-derived packages path). Passing `extensionConfiguration.cacheDirectory` without scope flags does not make `ManagedExtensionRuntime` probe an unscoped cross-tenant root, because worker caches remain strictly isolated per `(tenantId, workspaceId, workspaceGeneration)`.
  - When `--tenant-id`, `--workspace-id`, and `--workspace-generation` are provided (worker-scoped mode), all three must be supplied together (all-or-none) and match the worker boot parser rules without trimming: `--tenant-id` and `--workspace-id` must satisfy `isManagedIdentifier` (`/^[A-Za-z0-9._:-]{1,128}$/`), and `--workspace-generation` must satisfy `isCanonicalDecimalText` (canonical positive 64-bit decimal text, `1`..`9223372036854775807`). `--cache-dir` is treated as `extensionConfiguration.cacheDirectory`, and the target packages directory is derived via `resolveManagedExtensionPackagesCacheDir(cacheRoot, scope)`.
- `--manifest <file>` or `--stdin`: Exactly one manifest input source must be supplied.
- `--help` / `-h`: Must be passed alone; prints usage to stdout and exits `0`.

### Manifest Schema

```json
{
  "packages": [
    {
      "digest": "<64-lowercase-hex-sha256>",
      "archivePath": "/absolute/path/to/package.tar.gz"
    },
    {
      "digest": "<64-lowercase-hex-sha256>"
    }
  ]
}
```

- Maximum manifest payload: `2 MiB` (`MAX_SEED_MANIFEST_BYTES = 2 * 1024 * 1024`).
- Maximum entries: `256` (`MAX_SEED_PACKAGES = 256`).
- Top-level JSON object must contain only the `packages` array; each entry may contain only `digest` and optional `archivePath`.
- `digest` must be 64 lowercase hexadecimal characters and unique within the manifest.
- When `archivePath` is present, it must be a non-empty absolute path without NUL bytes pointing to a regular non-symlink `.tar.gz` file up to `100 MiB` (`MANAGED_EXTENSION_ARCHIVE_MAX_BYTES`).
- When `archivePath` is omitted, the entry runs in check/repair mode: if `<digest>.tar.gz` is valid and `materialized/<digest>` passes `verifyMaterialized`, it is reported in `reused`; if the archive is valid but the materialized template is missing or drifted, it is repaired via `prematerialize` and reported in `seeded`; if the archive is absent or invalid, it is reported in `missing` (and an absent `--cache-dir` is not created).

### Output and Exit Codes

When seeding runs, stdout receives a single JSON object:

```json
{
  "cacheDir": "/resolved/target/packages",
  "seeded": ["<digest>"],
  "reused": ["<digest>"],
  "missing": ["<digest>"],
  "failed": [{ "digest": "<digest>", "error": "<message>" }]
}
```

- `0`: All packages were `seeded` or `reused`, with empty `missing` and `failed`.
- `1`: Either any entry is in `failed` (`failed` takes precedence over `missing`; JSON summary is written to stdout), or an argument error, manifest error, or unsafe cache directory occurred (diagnostic text is written to stderr and stdout is empty).
- `2` (`SEED_EXTENSION_CACHE_EXIT_MISSING`): `failed` is empty and one or more digest-only entries are in `missing`.

## Cache Layout and Worker Derivation

`setupManagedExtensionContext`, `ManagedExtensionRuntime`, and `seed-extension-cache` share `resolveManagedExtensionConfigurationDirectory` and `resolveManagedExtensionPackagesDirectory` (wrapped by `resolveManagedExtensionPackagesCacheDir`) in `packages/serve/src/managed-extension-cache.ts`:

```text
<cacheRoot>/<sha256(tenantId + "\0" + workspaceId + "\0" + workspaceGeneration)>/packages/
  <digest>.tar.gz
  materialized/<digest>/
  materialized/<digest>.integrity
```

Sharing this derivation ensures post-claim seeding writes directly into the exact directory probed by `ManagedExtensionRuntime`.

## Concurrency and Security Hardening

- **No-follow file reads**: Manifest files, source archives, and cached archive verification use `openNoFollowRegularFileForRead`, refusing symlinks, FIFOs, directories, and unverifiable file identities across platforms (including environments where `O_NOFOLLOW` is unavailable).
- **Safe cache directory**: `ensureSafeCacheDir` requires an absolute path without NUL bytes and verifies via `lstat` that the target—and, in binding-scope mode, every segment from `--cache-dir` through `<sha256>` and `packages`—is a non-symlink directory before writing.
- **Concurrent archive publication**: `ManagedExtensionCache.publishArchive` publishes staging files via `fs.link(temporary, target)` followed by removing the temporary link so already-valid archive inodes are never replaced underneath concurrent verifiers. On filesystems that reject hard links (`EPERM`/`EXDEV`/`ENOTSUP`/`ENOSYS`), existing targets are validated before replacement. Corrupt or non-regular entries are replaced atomically via `fs.rename(temporary, target)` (falling back to exclusive-lock-serialized recursive quarantine cleanup only when replacing an occupying directory), and `statArchive` returns `null` on `ENOENT`.
- **Resource cleanup**: Bounded manifest streams call `stream.destroy()` on overflow, and archive upload streams are always destroyed in a `finally` block.
- **Startup bypass**: `worker-roles.ts` registers `managed-runtime-worker seed-extension-cache` with `skipsStartup: true` so the subcommand runs without starting daemon servers or loading full CLI runtime state.

## Validation Plan and Acceptance Criteria

- Unit tests in `packages/serve/src/managed-extension-cache.test.ts`, `packages/serve/src/managed-extension-cache-seed.test.ts`, and `packages/serve/src/worker-roles.test.ts` cover:
  - Direct `--cache-dir` seeding, idempotent reuse, drift repair, and worker-scoped derivation verified against `ManagedExtensionRuntime`.
  - All CLI argument, manifest schema, boundary (`256` packages, `2 MiB` manifest), and exit-code (`0`/`1`/`2`, `failed` precedence over `missing`) contracts.
  - Fail-closed handling for symlinked caches/manifests/archives, non-regular entries (symlinks, FIFOs, directories), oversize inputs, stream cleanup, and `EPERM` hard-link fallback.
  - Concurrent seeding of overlapping digests and concurrent corrupt-archive repair leaving no `.upload-*`, `.replace-*`, `.stage-*`, or `.stale-*` leftovers.

# Shared Immutable Extension Package Snapshots for Pinned Turns

[English](turn-extension-package-snapshots.md) | [简体中文](turn-extension-package-snapshots.zh-CN.md)

## Problem

When turn pinning is enabled (`pinSkills` and `pinExtensions`), copying only each enabled Skill directory into a private per-turn directory breaks extension Skills whose scripts resolve package-relative dependencies outside their own Skill directory (for example, `skills/report/run.py` resolving `../../common/format.py`).

Copying an entire extension package on every prompt is not viable: a 100 MiB extension would exceed the 64 MiB per-turn Skill snapshot budget and multiply disk I/O across concurrent turns. Limiting resolution to a single hard-coded or manifest-configured library directory name also forces extensions to restructure or duplicate shared files.

## Goals and Scope

- Preserve arbitrary package-relative lookups from pinned managed extension Skills (`../../common/format.py`, `../../assets/...`, etc.) without requiring a special directory name or manifest opt-in.
- Share immutable package files across concurrent turns that use the same verified extension installation, without copying the whole package per prompt.
- Preserve isolation across workspace versions and upgrades: a turn started on v1 keeps reading v1 while another workspace uses v2 or after an upgrade.
- Keep disabled Skills disabled during pinned turns (not exposed to Skill discovery, invocation, activation, or permission aliasing).
- Protect active turns against direct file writes to the live installation directory (which an Extension Store lease alone cannot block), preserve digest checks and TOCTOU guarantees, keep older `pinSkills`-only clients unchanged, and handle mutable or non-sealable sources safely.

## Design

### Discovery Eligibility

During extension store activation (`ExtensionManager.applyStoreActivation`) and extension Skill collection (`SkillManager`), only managed, non-linked extensions that carry both `installMetadata` (`type !== 'link'`) and a store `artifactGeneration` attach `extensionPackageRoot` to their discovered `SkillConfig` entries.

Mutable sources (`link` installs or unmanaged directories without `installMetadata` / `artifactGeneration`) omit `extensionPackageRoot`. Under `pinExtensions: true`, `ExtensionManager.acquireTurnExtensionLease` continues to reject mutable active extensions with `UnsupportedTurnExtensionComponentError`.

### Content-Addressed Shared Package Cache

When `prepareTurnSkillSnapshot` runs with `pinExtensionPackages: true` (set by ACP turn admission when `pinExtensions: true` and `expectedExtensionGeneration` are supplied), eligible extension Skills are backed by a shared read-only package cache under `<runtimeBaseDir>/tmp/turn-extension-packages`:

- **Cold seal**: The package root is streamed once (1 MiB chunks, `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, read-only `0o400 | exec` target files) into `<cacheRoot>/staging-<uuid>`, hashed into a deterministic `packageDigest`, TOCTOU-checked against recorded source `lstat` stamps, and atomically renamed into `<cacheRoot>/packages/<packageDigest>`. Host-local root entries (`.env`, `.qwen-extension-install.json`, `.qwen-extension-git-credentials.json`, `.git`) are excluded.
- **Concurrent & warm hits**: In-flight seals are deduplicated per `(cacheRoot, realSourceRoot)`. Subsequent turns verify source and cached target `lstat` stamps (with a short racy-clean hash check for files written within the same coarse filesystem timestamp tick) and reuse `<cacheRoot>/packages/<packageDigest>` directly with zero package bytes copied.
- **Separate budget**: Shared package sealing uses a package-level ceiling (512 MiB, 65,536 entries, depth 32) independent of the 64 MiB per-turn flat Skill snapshot budget, so 100+ MiB extensions succeed without inflating per-turn copies.
- **Direct-write immunity**: Cached packages live in separate directories and inodes outside the live extension root. Direct writes to the live directory after admission never affect active turns; direct writes before admission change the verified stamps, produce a new `packageDigest` and turn `digest`, and fail stale `expectedSkillDigest` checks.
- **Leases and retention**: Each active turn holds an in-process reference count and a lightweight cross-process lease marker under `<cacheRoot>/leases/<packageDigest>.<pid>.<uuid>`. Unreferenced entries beyond the retention limit (default 16) are pruned LRU-first without touching leased packages.

### Snapshot Digest, Disabled Skills, and Permissions

- **Digest binding**: For each enabled Skill backed by a shared package, the turn snapshot digest binds the Skill's package-relative path, `packageDigest`, and Skill file hashes. Any edit to a package-relative dependency invalidates an earlier `expectedSkillDigest`.
- **Disabled Skills**: Only enabled Skills enter `TurnSkillSnapshot.skills`, so disabled Skills stay invisible to `SkillTool`, `getTurnSkillActivation`, and model prompts. In `getTurnSkillSourcePath`, shared package roots alias back to the source extension root for package files (such as `common/format.py`) while explicitly excluding candidate Skill directories under `skills/` that are not enabled for the turn and rejecting any tampered symlinks.
- **Backwards compatibility and safe fallback**: Older clients that pass only `pinSkills: true` (without `pinExtensions: true`) run with `pinExtensionPackages: false` and preserve the exact existing flat layout and digest. If an extension tree contains symlinks or special files outside the Skill, has a symlinked `skills/` directory, or exceeds the package ceiling, snapshotting falls back safely to the existing flat per-Skill copy (which still rejects symlinks inside the Skill itself and fails closed on TOCTOU changes).

## Risks and Tradeoffs

- **Whole-package digest scope**: Because `packageDigest` hashes all non-excluded files in the package, editing an unrelated file inside the installed extension changes the turn digest. This is conservative and ensures no unhashed sibling dependency can drift silently.
- **Cold-start cost**: The first pinned turn after installing or modifying a large extension streams the package once into the shared cache; subsequent and concurrent turns pay only metadata verification.
- **Fallback on external symlinks**: Extensions containing symlinks anywhere in the package (for example, `node_modules/.bin/*`) fall back to the flat per-Skill snapshot rather than following symlinks or failing unrelated Skills. Supporting validated package-internal symlinks can be considered in a follow-up if needed.

## Verification

- Unit tests in `packages/core/src/skills/turn-skill-snapshot.extension-package.test.ts` cover: package-relative script execution (`skills/report/run.cjs` -> `../../common/format.cjs`), concurrent turn sharing with zero duplicate copies, >64 MiB extension packages exceeding the flat Skill budget, direct live-file writes during and before turns, disabled Skill isolation (invocation and permission aliasing), host metadata exclusion (`.env`, `.qwen-extension-install.json`), legacy `pinSkills`-only compatibility, symlink/TOCTOU handling, and lease-protected cache pruning.
- Integration-level unit tests in `packages/core/src/extension/extensionManager.package-snapshot.test.ts` cover: multi-workspace v1/v2 versioned isolation, upgrade safety while v1 holds an active turn, `link` install rejection/fallback, and `SkillManager` propagation of `extensionPackageRoot`.

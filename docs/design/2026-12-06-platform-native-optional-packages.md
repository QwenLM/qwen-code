# Platform-Specific Optional Packages for Vendored Native Binaries

[English](2026-12-06-platform-native-optional-packages.md) | [简体中文](2026-12-06-platform-native-optional-packages.zh-CN.md)

Status: Proposed / Implementing (2026-12-06)

## Problem Statement

The published `@qwen-code/qwen-code` npm tarball bundles every supported platform's native executables from `packages/core/vendor/` into a single archive:

- `vendor/ripgrep/` (~24.0 MiB across 5 platforms: `x64-linux`, `arm64-linux`, `arm64-darwin`, `x64-darwin`, `x64-win32`)
- `vendor/session-scan/` (~1.91 MiB across 3 platforms at split time: `x64-linux`, `arm64-linux`, `arm64-darwin`; expanded to 4 platforms / ~2.56 MiB total with `riscv64-linux` in the follow-up package)
- `vendor/landlock-run/` (~77 KiB across 2 Linux platforms: `x64-linux`, `arm64-linux`, plus ~14 KiB of C sources under `src/`)

Every user installs 75%–80% foreign-platform executables they can never run, and the combined unpacked size of `@qwen-code/qwen-code` crossed the `160 MiB` (`167,772,160` bytes) release gate in `scripts/prepare-package.js` (`167,995,783` bytes on release run `47546941740`, `167,996,084` bytes on `dce687714a5`). Even after PR #19206 excluded `vendor/session-scan/src`, headroom before #19163 was only `~14.7 KiB`.

## Goals

1. Move platform-specific vendored native executables (`ripgrep`, `session-scan`, `landlock-run`) out of the universal `@qwen-code/qwen-code` npm tarball into per-platform npm `optionalDependencies` packages so each user downloads only their own OS/CPU binaries.
2. Cut `~26 MiB` from the `@qwen-code/qwen-code` unpacked package size, restoring comfortable headroom under the `160 MiB` budget without raising the ratchet.
3. Preserve `--ignore-scripts` compatibility, npm registry/mirror/offline-cache behavior, POSIX `0755` executable bits (#12668), and clean fallback when optional dependencies are omitted (`--omit=optional`).
4. Keep local development (`npm run dev`, `node dist/cli.js`), `--host-runtime` builds (Desktop and VS Code extension), standalone archives, and Docker sandbox images working without duplicating binary files in Git.

## Non-Goals

- Splitting `opentui-assets/@opentui/core-*` (~22 MiB): OpenTUI 0.5.10 resolves every asset key through one `OTUI_ASSET_ROOT` directory (`docs/design/2026-10-21-opentui-npm-distribution.md`); that stays a separate follow-up.
- Runtime HTTP downloading from GitHub Releases or CDN: fragile behind corporate/China firewalls and requires custom integrity/mirror/atomic-write machinery.
- Moving committed binary source-of-truth paths out of `packages/core/vendor/`: existing build scripts (`scripts/build_session_scan.mjs`, `scripts/build_landlock_run.mjs`) and helper verification workflows keep their paths unchanged.

## Proposed Solution

### 1. Six Unified Per-Platform Packages

Generate six thin distribution packages under `dist-native/<id>/` during `scripts/prepare-package.js` (mirroring how `dist/` itself is generated for `@qwen-code/qwen-code`, without adding workspace entries or touching `pnpm-lock.yaml`):

| Package name                      | `os`         | `cpu`         | Vendor dir      | Bundled binaries                                                                                                     |
| --------------------------------- | ------------ | ------------- | --------------- | -------------------------------------------------------------------------------------------------------------------- |
| `@qwen-code/native-linux-x64`     | `["linux"]`  | `["x64"]`     | `x64-linux`     | `ripgrep/x64-linux/rg`, `session-scan/x64-linux/qwen-session-scan`, `landlock-run/x64-linux/qwen-landlock-run`       |
| `@qwen-code/native-linux-arm64`   | `["linux"]`  | `["arm64"]`   | `arm64-linux`   | `ripgrep/arm64-linux/rg`, `session-scan/arm64-linux/qwen-session-scan`, `landlock-run/arm64-linux/qwen-landlock-run` |
| `@qwen-code/native-linux-riscv64` | `["linux"]`  | `["riscv64"]` | `riscv64-linux` | `session-scan/riscv64-linux/qwen-session-scan` (static `riscv64gc-unknown-linux-musl` binary via `rust-lld`)         |
| `@qwen-code/native-darwin-arm64`  | `["darwin"]` | `["arm64"]`   | `arm64-darwin`  | `ripgrep/arm64-darwin/rg`, `session-scan/arm64-darwin/qwen-session-scan`                                             |
| `@qwen-code/native-darwin-x64`    | `["darwin"]` | `["x64"]`     | `x64-darwin`    | `ripgrep/x64-darwin/rg` (plus `session-scan` automatically when added)                                               |
| `@qwen-code/native-win32-x64`     | `["win32"]`  | `["x64"]`     | `x64-win32`     | `ripgrep/x64-win32/rg.exe` (plus `session-scan` automatically when added)                                            |

Each generated package:

- Uses the exact same version as the root `package.json` (`rootPackageJson.version`).
- Carries `"files": ["vendor", "LICENSE", "README.md"]`, `"os"`, `"cpu"`, `"license"`, `"repository"`, and `"engines"`, plus `vendor/ripgrep/COPYING` alongside `rg`.
- Explicitly enforces `0755` on all non-Windows executables during staging.
- Keeps the shared package specification in `scripts/release-packages.mjs` (`NATIVE_PLATFORM_SPECS` and `NATIVE_PLATFORM_PACKAGES`) so `prepare-package.js`, `assert-release-version.mjs`, `check-release-tarball-exec-bits.mjs`, and `run-release-step.sh` share one source of truth without changing `.github/workflows/release.yml` sparse-checkout paths.

### 2. Main npm Package (`dist/`) & `--host-runtime` Separation

- `scripts/copy_bundle_assets.js` generalizes the helper source skip to exclude any `packages/core/vendor/<helper>/src` directory (catching both `session-scan/src` and `landlock-run/src`), while continuing to populate `dist/vendor/` during `npm run bundle` for local execution and `--host-runtime` consumers.
- `scripts/prepare-package.js`:
  - When `npmDistribution: true` (default release / Docker packaging):
    - Stages all six platform packages into `<root>/dist-native/<id>/` from `packages/core/vendor/` (with fallback to `dist/vendor/` for synthetic unit fixtures), keeping `prepare:package` idempotent across repeated invocations.
    - Removes `dist/vendor/ripgrep`, `dist/vendor/session-scan`, and `dist/vendor/landlock-run` from `dist/`, leaving only cross-platform `dist/vendor/tree-sitter/`.
    - Adds all six `@qwen-code/native-<id>: rootPackageJson.version` entries to `dist/package.json`'s `optionalDependencies`.
    - Keeps `dist/` clean so `npm pack` contains no stray untracked files (preserving the strict `preparedMap` vs `tarMap` invariant in `integration-tests/installed/npm-opentui.test.ts`).
  - When `npmDistribution: false` (`--host-runtime`, used by Desktop and VS Code extension):
    - Leaves `dist/vendor/` untouched and omits `@qwen-code/native-*` from `optionalDependencies`.
- `scripts/create-standalone-package.js`:
  - Populates `lib/vendor/{ripgrep,session-scan,landlock-run}` for the target archive platform only (preferring `dist-native/<platform>/vendor/`, falling back to `packages/core/vendor/`), pruning any foreign-platform directories from `lib/vendor/` so standalone archives stay self-contained and ~20 MiB leaner even when built after `prepare:package`.
- `packages/desktop/scripts/prepare-runtime.js` & `packages/vscode-ide-companion/scripts/copy-bundled-cli.js`:
  - When `QWEN_DESKTOP_SKIP_BUILD=1` reuses an npm-prepared `dist/`, Desktop restores the selected target's vendored native binaries from `dist-native/<target>/vendor/` (falling back to `packages/core/vendor/`), prunes foreign-platform binaries, hashes the target binaries into `checksums.json`, and fails loudly if a required binary is missing.
  - `copy-bundled-cli.js` similarly restores split native tools from `packages/core/vendor/` (skipping `*/src`) if the reused `dist/` was stripped by `prepare:package`.
- `packages/sdk-typescript/scripts/bundle-cli.js`, `packages/sdk-typescript/scripts/bundle-cli-from-npm.js`, `.github/workflows/release-sdk.yml`, and `.github/scripts/sdk-release-package.mjs`:
  - `bundle-cli.js` (`build_from_source`) restores all six platforms' required native tools from `dist-native/<id>/vendor/` or `packages/core/vendor/` even after `build:sandbox`/`prepare:package` strips `dist/vendor/`.
  - `release-sdk.yml` (`npm_latest`) downloads and extracts every `@qwen-code/native-*` optionalDependency declared by the CLI tarball into `${CLI_TMP_DIR}/native/<id>/package`, and `bundle-cli-from-npm.js` merges them (or sibling `dist-native/<id>/`) into `packages/sdk-typescript/dist/cli/vendor/` with exact version verification and fail-closed checks (staying backward-compatible with earlier 5-package split CLI manifests that predate `@qwen-code/native-linux-riscv64`, and forward-compatible via `{ strict: false }` when an older SDK commit bundles a newer CLI whose workflow-pre-merged platform packages are unknown to that SDK commit).
  - `validateSdkTarball` verifies all required multi-platform native binaries are present in `sdk.tgz` and retain POSIX exec bits.

### 3. Secure Runtime Resolution

Add `packages/core/src/utils/native-platform-package.ts`:

- Resolves `@qwen-code/native-<platform>-<arch>` **anchored strictly to the running CLI installation directory** (`createRequire(realpathSync(join(bundleDir, 'package.json')))`), never to `process.cwd()`.
- Mirrors `packages/cli/src/utils/npm-runtime.ts`'s ownership and pin checks:
  1. Reads `<bundleDir>/package.json` and requires an exact version pin under `optionalDependencies[packageName]`.
  2. Resolves `${packageName}/package.json` via `createRequire` and requires `installed.name === packageName` and `installed.version === expectedVersion`.
  3. Verifies ownership: accepts `<bundleDir>/node_modules/<packageName>` plus enclosing `node_modules/<packageName>` directories within the same npm install tree (climbing only across genuine package hops inside enclosing `node_modules`, e.g. `app/node_modules/<tool>/node_modules/@qwen-code/qwen-code` -> `app/node_modules`, while stopping at the first non-`node_modules` ancestor so unrelated outer `node_modules` and pnpm virtual stores outside the install tree stay rejected).
  4. Verifies the target binary exists, is a regular file, and its `realpathSync` stays inside the package root (blocking symlink escapes).
- Wire the three consumers to check `resolveNativePlatformBinary(...)` first in bundled mode and fall back cleanly to the existing local `vendor/` path:
  - `packages/core/src/utils/ripgrepUtils.ts` (`getBuiltinRipgrep`)
  - `packages/core/src/services/session-scanner.ts` (`sessionScannerPath`)
  - `packages/core/src/sandbox/landlock-runner-path.ts` (`landlockRunnerPath`)
- Update `packages/cli/src/utils/managed-npm-update.ts` (`restoreVendoredRipgrepExecBits`) to also heal `0755` exec bits on the installed `@qwen-code/native-<platform>-<arch>/vendor/{ripgrep,session-scan,landlock-run}` binaries.

### 4. Release Pipeline, Exec-Bit Gate, and Docker Image

- **`.github/scripts/run-release-step.sh`**:
  - `pack-build`: includes `dist-native` in `release-build.tar.xz` whenever `dist-native` exists so `Publish Release` receives all staged platform packages with preserved POSIX modes.
  - `publish-packages`: resolves the required native package IDs from `dist/package.json` via the shared `scripts/release-packages.mjs --native-ids dist/package.json` selector (always requiring the five core ripgrep-bearing platforms for split releases and including additive platforms such as `linux-riscv64` whenever declared in `dist/package.json`), pre-flights that every selected `dist-native/<id>/package.json` exists before publishing anything, and publishes them via `publish_package` (`npm publish --provenance`, preserving `0755` exec bits instead of `pnpm publish`'s `0644` #12668 bug, with idempotent already-published version skips) **before** `publish_package 'dist'`. This preserves manual releases from older 5-package commits while still failing closed if a 6-package build omits `dist-native/linux-riscv64`.
- **`scripts/assert-release-version.mjs`**: adds `NATIVE_PLATFORM_PACKAGES` to `PUBLISHED_PACKAGES` so `--assert-unreleased` and `--assert-channel-resumable` protect all six platform packages.
- **`scripts/check-release-tarball-exec-bits.mjs`**: uses the same manifest-driven `selectNativePlatformSpecsForManifest` selector to verify all expected Unix binaries inside every selected platform package in `dist-native/` keep `0111` after `npm pack`, refuses to pass vacuously, rejects unknown `@qwen-code/native-*` keys or missing core platforms, and rejects any leftover `vendor/{ripgrep,landlock-run,session-scan}` inside the main `dist` tarball when `dist` declares `@qwen-code/native-*` optional dependencies.
- **`Dockerfile` & Kubernetes harness `Dockerfile`**: in the builder stage, pack both `dist` and the matching `dist-native/linux-${arch}` tarball into `dist/*.tgz` so `npm install -g /tmp/*.tgz` installs both locally inside the container image without hitting npm for an unpublished version.

## Constraints & Operational Prerequisites

1. **npm OIDC Trusted Publishing Bootstrap (Required Before First Release)**:
   `release.yml` publishes via npm OIDC Trusted Publishing (`id-token: write`, no `NPM_TOKEN`). Because npm requires each package to exist before Trusted Publishing can be configured, a maintainer with `@qwen-code` npm organization access must complete a **one-time bootstrap publish** for the six new package names (`@qwen-code/native-linux-x64`, `@qwen-code/native-linux-arm64`, `@qwen-code/native-linux-riscv64`, `@qwen-code/native-darwin-arm64`, `@qwen-code/native-darwin-x64`, `@qwen-code/native-win32-x64`) and bind each package on npmjs.com to `QwenLM/qwen-code` / `.github/workflows/release.yml` / `production-release` environment before the next release run executes `publish-packages`.
2. **Musl Linux**:
   No separate `-musl` package is added in this change; `os: ["linux"]` packages ship static musl binaries where needed (`rg`, `landlock-run`, and `riscv64-linux` `session-scan`) while `x64-linux`/`arm64-linux` `session-scan` keep their existing glibc builds and JS fallback if incompatible.
3. **`--omit=optional`**:
   Users who install with `--omit=optional` skip the native platform package; `ripgrepUtils` falls back to system `rg` / JS grep, `session-scanner` falls back to JS scanning, and `landlock-runner-path` reports unavailability cleanly.

## Risks & Mitigations

| Risk                                                                                    | Mitigation                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Release publish fails with 404/403 before Trusted Publishing is configured on npmjs.com | Documented prominently as a pre-release bootstrap step; `publish_package` skips already-published packages on retry so partial publishes resume cleanly                                                                         |
| `pnpm publish` stripping `0755` exec bits (#12668)                                      | Platform packages are outside `RELEASE_WORKSPACES` and published strictly through `publish_package` (`npm publish --provenance`), gated by `check-release-tarball-exec-bits.mjs`                                                |
| Malicious project `node_modules/@qwen-code/native-*` hijacking binary execution         | `resolveNativePlatformBinary` anchors `createRequire` to `bundleDir/package.json`, enforces exact `optionalDependencies` version pin, verifies installation ownership via `realpathSync`, and enforces package-root containment |
| Breaking VS Code / Desktop / Standalone / Docker builds                                 | `--host-runtime` keeps `dist/vendor/` intact; `create-standalone-package.js` copies target-only binaries into `lib/vendor/`; `Dockerfile` packs and installs the matching `dist-native/linux-${arch}` tarball locally           |

## Validation Plan & Acceptance Criteria

1. Unit tests pass for:
   - `packages/core/src/utils/native-platform-package.test.ts` (hoisted, nested, nested-CLI hoisted via real `npm install`, pnpm symlink ownership, version/name mismatch and range refusal, unowned outer/`cwd`/dot-dir refusal, symlink escape refusal, missing package fallback)
   - `packages/core/src/utils/ripgrepUtils.test.ts`, `packages/core/src/services/session-scanner.test.ts`, `packages/core/src/sandbox/landlock-execution.test.ts`
   - `packages/cli/src/utils/managed-npm-update.test.ts`
   - `packages/desktop/scripts/test-release.js`
   - `scripts/tests/package-assets.test.js`, `scripts/tests/package-scripts.test.js`, `scripts/tests/release-workflow.test.js`, `scripts/tests/release-handoff.test.js`, `scripts/tests/get-release-version.test.js`, `scripts/tests/install-script.test.js`, `scripts/tests/sdk-release-package.test.js`, `scripts/tests/release-sdk-workflow.test.js`
2. Full local `npm run build && npm run bundle && npm run prepare:package` succeeds with `dist/` unpacked size well below `160 MiB` (target `< 145 MiB`, saving `~26 MiB`) and all six `dist-native/<id>/` packages staged.
3. `node scripts/check-release-tarball-exec-bits.mjs dist` passes on the real built output, confirming all Unix platform tarballs keep `0111` exec bits and `dist` ships no vendored native executables.
4. Real `npm pack` + `npm install --prefix <tmp> --ignore-scripts <main.tgz> <native-linux-x64.tgz>` end-to-end test confirms the installed CLI resolves `rg`, `qwen-session-scan`, and `qwen-landlock-run` from `node_modules/@qwen-code/native-linux-x64/vendor/...` and executes them cleanly.
5. `npm run typecheck` and `npm run lint` pass with zero errors.

# Desktop Release Signing & Publication Isolation (Batch 4 — Slice 4)

[English](2026-12-30-batch4-desktop-release-isolation.md) | [简体中文](2026-12-30-batch4-desktop-release-isolation.zh-CN.md)

Status: Implemented (Batch 4 Slice 4 of #19346; follows #22242, #23312, and #23315; tracks #20564)
Date: 2026-12-30

## Problem statement

`.github/workflows/desktop-release.yml` previously ran dry-run packaging, full `qwen-code` runtime builds (`pnpm install` + CLI compilation/bundling), Rust/JS unit tests, and packaged smoke tests inside the same `build` job that held all macOS Developer ID, Apple notarization, Windows Authenticode, and Tauri updater signing secrets without a `production-release` environment gate:

1. Signing certificates and notarization keys (`.p12`, `.p8`, `.pfx`, unlocked macOS keychain, Windows `Cert:\CurrentUser\My`) were imported **before** `npm run build:runtime`, `npm test`, `npm run test:release`, `npm run smoke:runtime`, and `npm run smoke:packaged` executed, and were never scrubbed afterwards.
2. Dry-run dispatches and daily scheduled `desktop-packaging-check.yml` runs shared the same secret-bearing job definition, relying only on step-level `if:` filters.
3. `publish` checked out the full candidate repository tree instead of trusted workflow scripts, published assets without verifying per-target SHA-256 manifests, and passed `--target "$GITHUB_SHA"` instead of the resolved candidate commit.
4. `sync-desktop-to-oss.yml` performed an unrestricted checkout and mirrored artifact-sourced builds without verifying digest manifests before Aliyun OIDC authentication.

## Goals and scope boundaries

### In scope

- **Extract read-only `build_runtime` (`permissions: contents: read`, zero signing secrets)** across the five unique runtime targets (`darwin-arm64`, `darwin-x64`, `win32-x64`, `linux-x64`, `linux-arm64`):
  - Runs `pnpm install`, `npm run build:runtime`, `npm run test:release`, and `npm run smoke:runtime` with zero signing credentials on the runner.
  - Verifies `manifest.json` and `checksums.json`, packs `runtime/qwen-code` into a `.tar.gz` archive with `COPYFILE_DISABLE=1`, and uploads a digest-bound `qwen-desktop-runtime-<target>` artifact (shared across Ubuntu x64, Fedora 44 RPM, and RHEL 10 RPM legs).
- **Expand read-only `desktop_shell` (`permissions: contents: read`, zero signing secrets)** to cover `ubuntu-22.04`, `windows-2022`, and `macos-latest` so Rust crate tests run completely outside signing VMs.
- **Split unsigned dry-run packaging (`build_dry_run`) from protected signed packaging (`build`)**:
  - `build_dry_run` runs only on dry runs (`github.event_name != 'release' && inputs.dry_run != false`), holds zero signing secrets, enters no GitHub Environment, and always passes `--no-sign`.
  - `build` runs only on real `QwenLM/qwen-code` releases (including `verify_only` signed verification) behind `environment: { name: production-release, deployment: false }`, waits for `desktop_shell` and `build_runtime` to pass, downloads and fail-closed verifies `qwen-desktop-runtime-<target>` (both archive SHA-256 and unpacked `manifest.json`/`checksums.json`), executes zero `qwen-code` checkout/pnpm/CLI builds or unit tests, installs `@tauri-apps/cli` with `npm ci --ignore-scripts`, preserves pre-signing RPM compilation (`--no-bundle --no-sign`) and macOS DMG notarization, deletes `.p12`/`.pfx` immediately after OS keystore import, scrubs macOS keychains/`.p8` keys and Windows `Cert:\CurrentUser\My` certificates under `if: always()` immediately after signature/DMG notarization verification and **before** `Smoke packaged application`, and uploads sibling `qwen-desktop-manifest-<suffix>` artifacts alongside `desktop-<suffix>` (for non-`verify_only` releases).
- **Harden `publish` and `sync-desktop-to-oss.yml` behind fail-closed digest verification**:
  - `publish` replaces full candidate checkout with sparse checkout of `/.github/scripts` at trusted `github.workflow_sha` (`persist-credentials: false`), verifies all seven `qwen-desktop-manifest-*` targets against `qwen_code_sha`, `version`, and `tag` (rejecting tampered digests, size mismatches, missing targets, symlinks, and extra files), sets `GH_REPO` + isolated `GH_CONFIG_DIR`, and anchors `gh release create` to `--target "$RELEASE_SHA"`.
  - `sync-desktop-to-oss.yml` uses sparse checkout pinned to `github.workflow_sha` with `persist-credentials: false` and verifies all seven `qwen-desktop-manifest-*` targets on the `source == 'artifact'` path before Aliyun OIDC authentication.
- Add `.github/scripts/desktop-artifact-manifest.mjs`, add `scripts/tests/release-desktop-credential-isolation.test.js`, update affected workflow tests (`desktop-isolation.test.js`, `desktop-oss-workflow.test.js`, `downstream-release-runners.test.js`), and update `.github/workflows/.size-baseline`.

### Out of scope

- Splitting Tauri's internal macOS notarization / Windows NSIS Authenticode signing out of `npm run tauri -- build`: Tauri invokes `codesign`, `notarytool`, `signtool`, and updater `.sig` generation directly during bundle assembly. Isolating `qwen-code` builds, unit tests, dry runs, and post-build smoke tests from the signing window captures the untrusted execution surface without re-implementing Tauri's multi-OS bundler.
- External provisioning of a separate `preview-release` GitHub Environment, preview signing credentials, and preview Aliyun RAM OIDC role: tracked in #23313 (`status/ready-for-human`), alongside follow-up `release.yml` preview-environment wiring.

## Design decisions and rationale

1. **Disjoint artifact prefixes (`qwen-desktop-runtime-*`, `qwen-desktop-manifest-*`) preserve `desktop-*` consumers unchanged**: `sync-desktop-to-oss.yml` and `verify_rpm_install` consume `desktop-*` directly. Keeping handoff tarballs and manifest artifacts under `qwen-desktop-*` avoids leaking non-installer files into OSS mirrors or GitHub release assets.
2. **Cross-platform Node.js manifest verifier (`.github/scripts/desktop-artifact-manifest.mjs`)**: Using pure Node built-ins (`node:crypto`, `node:fs`, `node:path`) avoids macOS `sha256sum` vs `shasum` drift, Windows CRLF/drive-letter quoting bugs, and large-file memory spikes (streaming 64 KB chunks), while remaining executable from trusted `github.workflow_sha` even when releasing historical `qwen_code_ref` commits.
3. **Relative-path `tar` packing/unpacking with `COPYFILE_DISABLE=1`**: Works identically across macOS bsdtar, Ubuntu/Fedora/RHEL GNU tar, and Windows Git Bash GNU tar without drive-letter remote-host errors or AppleDouble `._*` metadata pollution.

## Constraints and residual risks

- `build` still runs `npm run tauri -- build` (Rust compilation + Tauri bundler) inside the `production-release` runner for macOS, Windows, and Linux signing, because Tauri signs and notarizes inside its bundle command. Untrusted `qwen-code` dependency installation, CLI bundling, Rust/JS test suites, dry runs, and packaged smoke tests no longer run while signing material is present.
- Live signed macOS notarization and Windows Authenticode paths are exercised on the next real Desktop release run rather than locally.

## Validation and acceptance criteria

- `scripts/tests/release-desktop-credential-isolation.test.js` passes, covering both structural isolation invariants and live fail-closed `create` / `verify` / `verify-runtime` + `tar` round-trip tests (tampered files, wrong SHA, missing targets, extra files, symlinks).
- Updated suites (`desktop-isolation.test.js`, `desktop-oss-workflow.test.js`, `downstream-release-runners.test.js`, `qwen-runner-checkout-workflow.test.js`, `release-workflow.test.js`, `workflow-size.test.js`) pass.
- `yamllint`, `.github/scripts/check-workflow-size.sh`, `.github/scripts/check-ci-budget.mjs`, and `.github/scripts/check-reusable-workflow-permissions.test.mjs` pass cleanly.

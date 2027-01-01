# Live Host, VS Code Companion & Chrome Extension Release Isolation (Batch 4 — Slice 3)

[English](2026-12-30-batch4-live-host-and-extension-isolation.md) | [简体中文](2026-12-30-batch4-live-host-and-extension-isolation.zh-CN.md)

Status: Implemented (Batch 4 Slice 3 of #19346; follows #22242 and #23312; tracks #20564)
Date: 2026-12-30

## Problem statement

Across three downstream distribution workflows, publication jobs still executed workspace builds or consumed unverified build artifacts without SHA-256 manifest checks or candidate-commit pinning:

1. **`.github/workflows/live-host-release.yml`** ran `npm test` inside the same macOS `build` job that imported Apple Developer ID certificates and notarization keys, ran `actions/checkout` + `pnpm install` + six workspace builds inside the `publish` job that held `NPM_TOKEN` and `id-token: write`, had no `production-release` environment guard on `publish`, and uploaded artifacts without manifest digest verification.
2. **`.github/workflows/release-vscode-companion.yml`** entered `environment: production-release` even on dry runs, checked out the mutable release ref inside `publish` (with `issues: write`), and published VSIX artifacts to Microsoft Marketplace and OpenVSX without verifying candidate SHAs or per-target SHA-256 digests.
3. **`.github/workflows/release-chrome-extension.yml`** uploaded `chrome-extension-store.zip` to the Chrome Web Store without pinning `release_sha` or verifying a SHA-256 manifest and symlink/file allowlist before minting Google OAuth tokens.

## Goals and scope boundaries

### In scope

- **`.github/workflows/live-host-release.yml`**:
  - Pin immutable `release_sha` in `prepare` and verify `HEAD == release_sha` across downstream checkouts.
  - Extract `test_live_host` (`permissions: contents: read`, zero Apple signing or notarization credentials) ahead of `build` so typecheck and unit tests never execute inside the signing VM.
  - Extract `build_qwen_live` (`permissions: contents: read`, hosted `ubuntu-latest`, zero `NPM_TOKEN`, zero `id-token`) to install dependencies, build the six-package workspace chain, pack `qwen-live.tgz`, and emit a SHA-256 manifest (`qwen-live-npm`).
  - Keep `qwen-live-host-macos` containing only the five macOS assets expected by `sync-live-host-to-oss.yml` while emitting `SHA256SUMS` in a sibling `qwen-live-host-macos-manifest` artifact.
  - Move `publish` into `environment: production-release` with zero `actions/checkout`, zero `pnpm install`, and zero workspace builds; download each named artifact explicitly, verify both macOS and `qwen-live` `SHA256SUMS` digests fail-closed (no unexpected files or symlinks), create the GitHub Release anchored to `release_sha`, and publish `qwen-live.tgz` via `npm publish --ignore-scripts`.
- **`.github/workflows/release-vscode-companion.yml`**:
  - Pin immutable `release_sha` in `prepare` and check out exact `release_sha` with `persist-credentials: false` across the `build` matrix.
  - Record per-target `SHA256SUMS-<target>.txt` digests alongside each VSIX artifact.
  - Route dry-run aggregation into a read-only `collect-dry-run` job without `production-release`, gate `publish` on `is_dry_run == 'false'`, remove `actions/checkout` and `issues: write` from `publish`, and verify exact five-target VSIX filenames, non-symlink regular files, and SHA-256 digests before touching `VSCE_PAT` or `OVSX_TOKEN`.
- **`.github/workflows/release-chrome-extension.yml`**:
  - Pin `release_sha` and emit `SHA256SUMS` + `artifact_sha256` alongside `chrome-extension-store.zip` in `build`.
  - Add fail-closed candidate SHA, file allowlist, symlink, and SHA-256 digest verification in `publish` before minting Google OAuth tokens.
- Add dedicated structural and live bash fail-closed verification tests in `scripts/tests/release-live-host-and-extension-isolation.test.js`, update affected workflow tests (`live-host-oss-workflow.test.js`, `browser-use-assets.test.js`), and update `.github/workflows/.size-baseline`.

### Out of scope

- Desktop multi-OS signing separation (`desktop-release.yml`): tracked as a dedicated follow-up slice under #20564.
- External provisioning of a separate `preview-release` GitHub Environment, preview credentials, and preview Aliyun RAM OIDC role: tracked in #23313 (`status/ready-for-human`).

## Design decisions and rationale

1. **Separate `qwen-live-host-macos-manifest` preserves `sync-live-host-to-oss.yml` unchanged**: `sync-live-host-to-oss.yml` downloads `qwen-live-host-macos` directly for Aliyun OSS upload. Placing `SHA256SUMS` in a sibling manifest artifact avoids altering OSS upload contents while giving `publish` full fail-closed digest verification.
2. **Pre-packed `qwen-live.tgz` removes all workspace builds from `publish`**: Moving `pnpm install` and the six-workspace build chain into read-only `build_qwen_live` eliminates repo code execution from the `production-release` job holding `NPM_TOKEN` and `id-token: write`.
3. **Read-only `collect-dry-run` keeps VS Code companion dry runs out of `production-release`**: Splitting dry-run artifact aggregation out of `publish` ensures dry-run dispatches never request `production-release` approvals or secrets while keeping `report-failure` and `reconcile-failure` contracts intact.

## Constraints and residual risks

- Live Host macOS `build` still invokes `npm run dist:mac:no-publish` (electron-builder packaging + codesign/notarization) on the macOS runner because electron-builder signs and notarizes inside its bundle pipeline; unit tests and typechecking are now isolated in `test_live_host`, and `publish` executes zero repository builds.
- Preview vs. production environment separation awaits external provisioning tracked in #23313.

## Validation and acceptance criteria

- `scripts/tests/release-live-host-and-extension-isolation.test.js` passes for all three workflows, including live bash fail-closed tests on tampered archives, extra files, and symlinks.
- Existing suites (`live-host-oss-workflow.test.js`, `browser-use-assets.test.js`, `release-fanout-workflows.test.js`, `release-concurrency-groups.test.js`, `downstream-release-runners.test.js`, `release-workflow.test.js`, `workflow-size.test.js`) pass.
- `actionlint`, `yamllint`, `.github/scripts/check-workflow-size.sh`, `.github/scripts/check-ci-budget.mjs`, and `.github/scripts/check-reusable-workflow-permissions.test.mjs` pass cleanly.
